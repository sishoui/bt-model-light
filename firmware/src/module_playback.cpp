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

void modulePlaybackInit(void) {
    memset(sState, 0, sizeof(sState));
    sResendState = false;
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        moduleTimelineReset(&sState[pin].tl);
    }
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

void modulePlaybackSeekPin(uint8_t pin, uint8_t step) {
    if (pin >= MODULE_LINK_PIN_COUNT || !is_module_pin(pin)) return;
    (void)refresh_config(pin);

    module_pin_state_t *s = &sState[pin];
    if (!s->have_cfg) return;
    if (step >= s->cfg.step_count) step = 0;
    moduleTimelineSeek(&s->tl, step);
    send_step(pin, &s->cfg, step);
}

void modulePlaybackPinAppeared(uint8_t pin) {
    if (pin >= MODULE_LINK_PIN_COUNT) return;
    // 引脚刚变成模块线：配置由 module_config 的待发位补发；这里把时间轴
    // 拉回起点，下一轮 Tick 会因"配置刚换"补发第 0 步。模块上电后要等
    // STEP 才开播（§13.3）。
    moduleTimelineReset(&sState[pin].tl);
    sState[pin].have_cfg = false;
}

void modulePlaybackPinRemoved(uint8_t pin) {
    if (pin >= MODULE_LINK_PIN_COUNT) return;
    moduleTimelineReset(&sState[pin].tl);
    sState[pin].have_cfg = false;
}

void modulePlaybackTick(uint32_t dt_ms) {
    service_state_resend();

    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        if (!is_module_pin(pin)) continue;

        module_pin_state_t *s = &sState[pin];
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

uint8_t modulePlaybackStep(uint8_t pin) {
    if (pin >= MODULE_LINK_PIN_COUNT) return 0;
    return sState[pin].tl.step_index;
}
