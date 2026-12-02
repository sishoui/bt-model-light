// 主控侧模块链路发送驱动实现。契约见 module_link.h。
//
// 为什么复用 firmware-module/core 的编码器：模块侧就是用同一份 mc_frame.c
// 解帧的。主控若另写一份，两侧的 CRC 覆盖范围或长度字段一旦有一处不一致，
// 表现只是"模块偶尔不亮"，而两个编码器各自的行内测试都自洽、永远抓不到。
// 共用一份让"主控发什么 = 模块期望什么"成为编译期事实。
//
// 本 TU 只 include 模块侧的生成头（module_protocol_gen.h）。主控的
// protocol_gen.h 与它在 LED_SCOPE_CHANNEL/LED_SCOPE_MODULE 上有重名
// （前者是 enum 成员、后者是 #define），两个头不能进同一个 TU；本文件用
// module_link.h 的 MODULE_LINK_PIN_COUNT 就够，不需要 PIN_COUNT。

#include "module_link.h"

#include <string.h>

#include "mc_frame.h"
#include "mc_step.h"
#include "mc_types.h"
#include "module_protocol_gen.h"

// ---------------------------------------------------------------------------
// 待发队列
// ---------------------------------------------------------------------------

// 深度取 8：一次配置变更刚好让 8 个模块引脚各排一帧 CONFIG 而不丢。再深就
// 意味着调用方在无节制刷帧，而排队到几秒之后才发出的旧参数只会覆盖新参数，
// 丢掉反而更正确。
#define MODULE_LINK_QUEUE_DEPTH 8

// 帧长上限：issue 要求的 1 字节长度字段，规格 §2 的最大帧为 260 B。
#define MODULE_LINK_FRAME_MAX 260

typedef struct {
    uint8_t  pin;
    uint8_t  type;
    uint16_t len;
    uint8_t  frame[MODULE_LINK_FRAME_MAX];
} module_link_entry_t;

static module_link_entry_t sQueue[MODULE_LINK_QUEUE_DEPTH];
static uint8_t sHead;   // 出队位置
static uint8_t sCount;  // 已排队帧数
static uint8_t sPinMask;
static module_link_stats_t sStats;

// ---------------------------------------------------------------------------
// 内部
// ---------------------------------------------------------------------------

static bool is_module_pin(uint8_t pin) {
    return pin < MODULE_LINK_PIN_COUNT && (sPinMask & (uint8_t)(1u << pin)) != 0;
}

static bool known_type(uint8_t type) {
    return type == MODULE_FRAME_CONFIG || type == MODULE_FRAME_STEP ||
           type == MODULE_FRAME_STATE;
}

// 覆盖同一引脚同一类型的待发帧。STATE 与 CONFIG 描述的是"当前应当是什么"，
// 不是事件：拖亮度条时每秒可能入队几十帧 STATE，覆盖让队列占用只取决于引脚
// 数。STEP 也覆盖——同一引脚的旧步号已经没有意义（换步丢了下一帧就补回来）。
static bool replace_pending(uint8_t pin, uint8_t type,
                            const uint8_t *payload, uint8_t len) {
    for (uint8_t i = 0; i < sCount; i++) {
        uint8_t slot = (uint8_t)((sHead + i) % MODULE_LINK_QUEUE_DEPTH);
        module_link_entry_t *e = &sQueue[slot];
        if (e->pin != pin || e->type != type) continue;
        e->len = mc_frame_encode(e->frame, pin, type, payload, len);
        return e->len != 0;
    }
    return false;
}

// ---------------------------------------------------------------------------
// 生命周期 / 门控
// ---------------------------------------------------------------------------

void moduleLinkInit(void) {
    sHead = 0;
    sCount = 0;
    sPinMask = 0;
    memset(&sStats, 0, sizeof(sStats));
    moduleLinkPortInit();
}

void moduleLinkSetPinMask(uint8_t mask) {
    uint8_t removed = (uint8_t)(sPinMask & ~mask);
    sPinMask = mask;
    // 不再属于模块线的引脚：通知端口忘掉它的 TX 路由。灯带侧已经把那个
    // GPIO 改接到 RMT，端口若继续以为"UART 还挂在这脚上"，下次切回来时会
    // 跳过 uart_set_pin，字节直接丢掉。
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        if (removed & (uint8_t)(1u << pin)) moduleLinkPortForget(pin);
    }
}

uint8_t moduleLinkGetPinMask(void) {
    return sPinMask;
}

// ---------------------------------------------------------------------------
// 入队
// ---------------------------------------------------------------------------

module_link_result_t moduleLinkSend(uint8_t pin, uint8_t type,
                                    const uint8_t *payload, size_t len) {
    module_link_entry_t *e;
    uint8_t slot;

    if (pin >= MODULE_LINK_PIN_COUNT) return MODULE_LINK_ERR_PIN;
    if (!is_module_pin(pin)) return MODULE_LINK_ERR_PIN_TYPE;
    if (len > 255) return MODULE_LINK_ERR_LEN;
    if (!known_type(type)) return MODULE_LINK_ERR_TYPE;

    if (replace_pending(pin, type, payload, (uint8_t)len)) return MODULE_LINK_OK;

    if (sCount >= MODULE_LINK_QUEUE_DEPTH) {
        sStats.dropped++;
        return MODULE_LINK_ERR_QUEUE_FULL;
    }

    slot = (uint8_t)((sHead + sCount) % MODULE_LINK_QUEUE_DEPTH);
    e = &sQueue[slot];
    e->len = mc_frame_encode(e->frame, pin, type, payload, (uint8_t)len);
    if (e->len == 0) {
        sStats.dropped++;
        return MODULE_LINK_ERR_LEN;
    }
    e->pin = pin;
    e->type = type;
    sCount++;
    return MODULE_LINK_OK;
}

void moduleLinkSendState(uint8_t power, uint8_t brightness) {
    mc_state_t st;
    uint8_t payload[2];
    uint8_t n;
    uint8_t pin;

    st.power = power;
    st.brightness = brightness;
    n = (uint8_t)mc_state_encode(&st, payload);
    for (pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        if (!is_module_pin(pin)) continue;
        (void)moduleLinkSend(pin, MODULE_FRAME_STATE, payload, n);
    }
}

// ---------------------------------------------------------------------------
// 出队（每轮至多一帧）
// ---------------------------------------------------------------------------

// 只允许从 frame task 调用：模块链路的"单一上下文串行"就是这条约定。
// 编解码本身无共享状态，但队列是；两个上下文同时 pump 就会交错出帧。
void moduleLinkPump(void) {
    module_link_entry_t e;

    if (sCount == 0) return;
    // 上一帧还没出完就等下一轮：UART 的字节流必须一帧连续接一帧。
    if (!moduleLinkPortIdle()) return;

    e = sQueue[sHead];
    // 排队期间引脚被改回灯带：这一帧作废。灯带引脚上不能出现 UART 字节，
    // 否则 WS2812 会把它当数据帧锁存，表现为整条灯带乱闪。
    if (!is_module_pin(e.pin)) {
        sHead = (uint8_t)((sHead + 1) % MODULE_LINK_QUEUE_DEPTH);
        sCount--;
        sStats.dropped++;
        return;
    }
    // 缓冲装不下就一帧都不写，下一轮再来——写半个帧进去，模块要在后续字节
    // 里重新找 0xAA 才能恢复，代价比晚 10 ms 大得多。
    if (!moduleLinkPortWrite(e.pin, e.frame, e.len)) return;

    sHead = (uint8_t)((sHead + 1) % MODULE_LINK_QUEUE_DEPTH);
    sCount--;
    sStats.sent++;
}

void moduleLinkStats(module_link_stats_t *out) {
    if (out) *out = sStats;
}
