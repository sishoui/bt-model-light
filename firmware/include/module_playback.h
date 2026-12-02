// 主控侧的模块编排驱动（#46）：把时间轴、模块配置和链路队列接起来。
//
// 分工：
//   module_timeline  纯算术：到点该发哪一步
//   module_config    配置的存取 / 校验 / 转发
//   module_link      编码与串行发送
//   本文件           按 frame task 的节奏把三者串起来，并在正确的时机补发
//
// 为什么单独一层而不直接写进 main.cpp：本轮要保证的两件事都需要在 native
// 里断言——
//   1. "到点发 STEP，不是每轮都发"。main.cpp 里是 RTOS 任务，CI 里跑不了；
//   2. "亮度变了只发 STATE，但位图不进模块配置"。
// 把编排逻辑放到这里、把副作用收进可替换的入口，两条都能测。
//
// 不负责：模块配置的落盘（module_config 的防抖）、灯带的渲染。

#pragma once

#include <stdint.h>

#include "mc_step.h"
#include "module_link.h"
#include "module_timeline.h"

#ifdef __cplusplus
extern "C" {
#endif

// 每引脚的时间轴 + 缓存。缓存解码后的配置，只在世代号变化时重取。
typedef struct {
    module_timeline_t tl;
    mc_config_t       cfg;       // 有效的步骤表（gen 有效时）
    uint8_t           gen;       // cfg 对应的配置世代
    bool              have_cfg;
    // BLE 回调登记的"请把这一脚对齐到这一步"，由帧任务兑现。
    bool              seek_pending;
    uint8_t           seek_step;
    // 该引脚是否被单独关掉（模块输出开关）。关掉时时间轴停表，模块保留
    // 最后一帧（全通道熄灭），不再收 STEP。
    bool              powered;
} module_pin_state_t;

// 初始化（清零每引脚状态）。
void modulePlaybackInit(void);

// 整机开关/亮度变化时调用：向模块引脚发 STATE（7 B/引脚）。
//
// **只发 STATE，不重发配置**：拖亮度条是连续操作，重发 204 B 的 CONFIG 会让
// 滑块明显发涩（module-frame-spec §6 已经算过账：STATE 便宜两个数量级）。
void modulePlaybackForwardState(uint8_t power, uint8_t brightness);

// 请求"下一轮把当前 STATE 补发给所有模块引脚"（重连后恢复模块的亮度/开关）。
//
// 为什么不在 BLE 回调里直接发：链路队列只允许 frame task 一个上下文操作
// （ADR-0039 §8），BT 回调里入队会与 frame task 的 pump 交错。这里只置一个
// 标志，由 modulePlaybackTick 在帧任务里兑现。
void modulePlaybackRequestStateResend(void);

// 把某引脚的时间轴对齐到指定步，并在下一轮补发一帧 STEP。
// APPLY / TRIGGER_STEP / 引脚重新变成模块线 / 重连补发都走这里。
//
// **只登记请求，不直接入队**：链路队列只允许 frame task 一个上下文操作
// （ADR-0039 §8），而 APPLY/TRIGGER_STEP 来自 BLE 回调（BTC 任务）。在这里
// 直接 moduleLinkSend 会与 frame task 的 pump 交错，出现"两个上下文同时动
// 队列头"的竞态。请求由 modulePlaybackTick 在帧任务里兑现。
void modulePlaybackRequestSeek(uint8_t pin, uint8_t step);

// 引脚类型变化：由 main 的 syncPinOwnership 在掩码变化时调用。
// 新成为模块线的引脚会 seek 到 0 步并补发配置（配置由 module_config 的
// 待发位负责）。
void modulePlaybackPinAppeared(uint8_t pin);
void modulePlaybackPinRemoved(uint8_t pin);

// 单引脚的模块输出开关（对应小程序的 `pin.power`，与灯带同一语义）。
//
// 灯带侧"关机"是靠编码时 `group_count = 0` 表达的（ADR-0028）；模块引脚的
// `group_count` 恒为 0，那个编码通道用不上，所以必须走这里：关 = 发一帧
// 全通道熄灭的 STEP 并停表，开 = 回到第 0 步重新开始。
//
// 不能复用 STATE 帧：STATE 的 power 是**整机**开关（ADR-0032），拿它表达
// 单引脚关机会连带关掉其它模块引脚。
//
// 只在帧任务里调用（provider 传该引脚当前的 power）。
void modulePlaybackSetPinPower(uint8_t pin, bool on);

// frame task 每轮调用：推进时间轴，到点发 STEP。`dt_ms` 是墙钟增量。
void modulePlaybackTick(uint32_t dt_ms);

// 读取某引脚的当前步（测试与调试用）。
uint8_t modulePlaybackStep(uint8_t pin);

#ifdef __cplusplus
}
#endif
