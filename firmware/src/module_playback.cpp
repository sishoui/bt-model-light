// 主控侧模块编排驱动实现。契约见 module_playback.h。
//
// 这里最关键的一条约定：**STEP 只在换步时刻发，不是每轮发**。
// module-frame-spec §10 已经把职责划清：主控决定"什么时候换"，模块自己推进
// 步内相位。每轮都发 STEP 会让模块把每帧都当成一次换步，交叉淡入永远走不完
// ——表现就是"模块灯在抖"。所以时间轴的返回值是"要不要发"，不是"发什么"。

#include "module_playback.h"

#include <string.h>

#include "module_config.h"
#include "module_link.h"
#include "module_protocol_gen.h"
#include "module_timeline.h"
#include "master_output.h"

// STEP 负载上限：1 字节步号 + 一步的结构（6 字节头 + 最长 5 B 模块级参数
// + 4 通道 × (2 + 5 B 参数) = 39）。比 CONFIG 的一整张表小一个数量级，
// 但同样不该放栈上反复算——给一个够用的固定值即可。
#define STEP_PAYLOAD_MAX 40

static module_pin_state_t sState[MODULE_LINK_PIN_COUNT];

// 重连补发 STATE 的请求位（modulePlaybackRequestStateResend 置，帧任务消费）。
// volatile：两个任务都碰它，且它只是一个人工标志，没有别的同步需求。
static volatile bool sResendState;

// 引脚是否仍是模块线：由 module_link 的掩码说了算（main 每轮同步它）。
static bool is_module_pin(uint8_t pin) {
    return (moduleLinkGetPinMask() & (uint8_t)(1u << pin)) != 0;
}

// 把某一步编码成 STEP 负载并发出去。`step` 已确认在 cfg 内。
// 只在帧任务里调用（见头文件对 seek/request 的说明）。
static void send_step(uint8_t pin, const mc_config_t *cfg, uint8_t step) {
    mc_u8 payload[STEP_PAYLOAD_MAX];
    mc_u16 n = mc_step_encode(&cfg->steps[step], cfg->channel_count,
                              &payload[1]);
    payload[0] = step;
    (void)moduleLinkSend(pin, MODULE_FRAME_STEP, payload, (size_t)(1u + n));
}

// 确保该引脚的 cfg 缓存与 module_config 里的版本一致。
// 返回 true 表示"配置刚刚换了"——调用方要决定补发哪一步。
static bool refresh_config(uint8_t pin) {
    module_pin_state_t *s = &sState[pin];
    uint8_t gen = moduleConfigGen(pin);

    if (s->have_cfg && s->gen == gen) return false;

    s->gen = gen;
    s->have_cfg = moduleConfigGet(pin, &s->cfg);
    if (!s->have_cfg) {
        moduleTimelineReset(&s->tl);
        return false;
    }

    // 新配置：旧步号在新表里可能越界，回到第 0 步。
    moduleTimelineSeek(&s->tl, 0);
    return true;
}

// 帧任务里兑现 seek：对齐时间轴并发一帧 STEP。
static void apply_seek(uint8_t pin, uint8_t step) {
    module_pin_state_t *s = &sState[pin];
    (void)refresh_config(pin);

    if (!s->have_cfg) return;
    if (step >= s->cfg.step_count) step = 0;
    moduleTimelineSeek(&s->tl, step);
    send_step(pin, &s->cfg, step);
}

void modulePlaybackInit(void) {
    memset(sState, 0, sizeof(sState));
    sResendState = false;
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        moduleTimelineReset(&sState[pin].tl);
        sState[pin].powered = true;
    }
}

// 发一帧"全通道熄灭"的 STEP。effect_id = 0 表示该通道本步熄灭
// （module-frame-spec §4.1），所以不需要新增帧类型。
static void send_all_off_step(uint8_t pin, const mc_config_t *cfg) {
    mc_u8 payload[STEP_PAYLOAD_MAX];
    mc_u16 pos;

    payload[0] = 0;                       // step_index：内容无关，填 0
    pos = 1;
    payload[pos++] = 0;                   // duration_s 低：占位，模块不靠它推进
    payload[pos++] = 0;
    payload[pos++] = 0;                   // fade：0 = 立即生效
    payload[pos++] = (mc_u8)MC_LOOP_LOOP; // 循环模式（占位，模块不推进步号）
    payload[pos++] = (mc_u8)LED_EFF_NONE; // 无模块级效果
    payload[pos++] = 0;                   // module_param_len
    for (mc_u8 ch = 0; ch < cfg->channel_count; ch++) {
        payload[pos++] = (mc_u8)LED_EFF_NONE;   // 该通道熄灭
        payload[pos++] = 0;
    }
    (void)moduleLinkSend(pin, MODULE_FRAME_STEP, payload, (size_t)pos);
}

void modulePlaybackSetPinPower(uint8_t pin, bool on) {
    if (pin >= MODULE_LINK_PIN_COUNT) return;

    module_pin_state_t *s = &sState[pin];
    if (s->powered == on) return;
    s->powered = on;

    if (!is_module_pin(pin)) return;

    if (on) {
        // 重新打开：回到第 0 步（与灯带"重新打开即恢复原样"同口径，
        // 但模块没有本地持久化，只能从表的起点重新开始）。
        (void)refresh_config(pin);
        if (!s->have_cfg) return;
        moduleTimelineSeek(&s->tl, 0);
        send_step(pin, &s->cfg, 0);
        return;
    }

    // 关闭：先让模块真正熄灭，再停表。停表后 Tick 不再推进这一脚，
    // 所以不会每轮重发（那会把队列占满、挤掉其它引脚的帧）。
    //
    // 这里直接问 module_config 要配置，不用缓存：关闭动作独立于配置动作，
    // 缓存可能因为别的引脚写入而失效。
    bool have = moduleConfigGet(pin, &s->cfg);
    if (have) send_all_off_step(pin, &s->cfg);
    // 记下取到的配置代：否则 Tick 的 refresh_config() 会认为"配置变了"而
    // 补发一帧 STEP，把刚发的熄灭帧盖掉。
    s->gen = moduleConfigGen(pin);
    moduleTimelineReset(&s->tl);
    s->have_cfg = false;   // 停表；powered=false 让 Tick 彻底跳过这一脚
}

void modulePlaybackRequestStateResend(void) {
    sResendState = true;
}

// 帧任务每轮兑现一次补发请求。整机开关/亮度的真值以 master_output 为准，
// 但那一层不在这条链路里（它是输出级的），所以由调用方传进来。
// 这里改成在 Tick 里直接读 master_output：它是纯 C++、native 可测，
// 不需要 main 再转一手。
static void service_state_resend(void) {
    if (!sResendState) return;
    sResendState = false;
    moduleLinkSendState(masterGetPower() ? 1 : 0, masterGetBrightness());
}

void modulePlaybackForwardState(uint8_t power, uint8_t brightness) {
    moduleLinkSendState(power, brightness);
}

void modulePlaybackRequestSeek(uint8_t pin, uint8_t step) {
    if (pin >= MODULE_LINK_PIN_COUNT) return;
    // 只登记，不动队列：本函数来自 BLE 回调（BTC 任务），而链路队列归
    // frame task 独占（ADR-0039 §8）。
    //
    // 写入顺序：先写步号再置标志，帧任务看到标志时步号一定已经是新值。
    // seek_step 是单字节写，在 RISC-V 上原子，不需要额外同步。
    sState[pin].seek_step = step;
    sState[pin].seek_pending = true;
}

void modulePlaybackPinAppeared(uint8_t pin) {
    if (pin >= MODULE_LINK_PIN_COUNT) return;
    // 引脚刚变成模块线：配置由 module_config 的待发位补发；这里把时间轴
    // 拉回起点，下一轮 Tick 会因"配置刚换"补发第 0 步。模块上电后要等
    // STEP 才开播（§13.3）。
    moduleTimelineReset(&sState[pin].tl);
    sState[pin].have_cfg = false;
    sState[pin].seek_pending = false;
    // 引脚归属变了，开关状态由 main 在下一轮重新推入（它从设备配置读
    // pin.power）。这里不复位 powered：那是**硬件**开关，不该被改类型重置。
}

void modulePlaybackPinRemoved(uint8_t pin) {
    if (pin >= MODULE_LINK_PIN_COUNT) return;
    moduleTimelineReset(&sState[pin].tl);
    sState[pin].have_cfg = false;
    // 丢弃在途的 seek：引脚已经不是模块线了，补发只会在出队时被门控丢掉。
    sState[pin].seek_pending = false;
}

void modulePlaybackTick(uint32_t dt_ms) {
    service_state_resend();

    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        // 单独关掉的引脚：彻底不碰（连 is_module_pin 的清理都跳过——
        // 它的 have_cfg 已经清了，没有在途请求需要作废）。
        if (!sState[pin].powered) continue;

        if (!is_module_pin(pin)) {
            // 引脚在请求之后、兑现之前被改回灯带：请求作废（不留下"回来时
            // 突然跳一步"的余味）。
            sState[pin].seek_pending = false;
            continue;
        }

        module_pin_state_t *s = &sState[pin];

        // BLE 回调登记的 seek 优先于换步：那是一次显式的"跳到这一步"。
        if (s->seek_pending) {
            s->seek_pending = false;
            apply_seek(pin, s->seek_step);
            continue;
        }

        if (refresh_config(pin)) {
            // 配置刚落地：模块收到 CONFIG 后不会自己开播，必须补一帧 STEP。
            // 这一步只在配置变化时发生，不是周期行为。
            send_step(pin, &s->cfg, s->tl.step_index);
            continue;
        }
        if (!s->have_cfg) continue;

        uint8_t step = 0;
        if (moduleTimelineAdvance(&s->tl, &s->cfg, dt_ms, &step)) {
            send_step(pin, &s->cfg, step);
        }
    }
}

#ifndef ARDUINO
// Native-only test hook. Not declared in the public header on purpose: the
// step index is internal bookkeeping, and giving production code a getter for
// it invites coupling to "which step are we on" instead of to the STEP frames
// actually emitted. Tests that care about timing read the wire, not the state.
uint8_t modulePlaybackTestStep(uint8_t pin) {
    if (pin >= MODULE_LINK_PIN_COUNT) return 0;
    return sState[pin].tl.step_index;
}
#endif
