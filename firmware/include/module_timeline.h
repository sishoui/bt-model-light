// 模块步骤时间轴（#46；ADR-0039 §4/§10）。
//
// 职责划分已经定死：**步号归主控，步内相位归模块**。模块自己不知道一步该
// 有多长，也不会自己往下走——它只按收到的 STEP 换参数，然后用自己的定时器
// 推进步内效果。所以"模块和灯带同拍"这件事完全落在这里：
//
//   1. 每个模块引脚一份步时钟，按毫秒推进，到时长就按 loop_mode 决定下一步；
//   2. 到点发一帧 STEP，带**该步的完整参数**（丢了也只错一步）；
//   3. 步骤表来自 0x0C 保存的那份模块配置，与灯带读同一份设备配置模型。
//
// 为什么不用 tick 计数：灯带侧原来按 tick 数，实测 8 条灯带满配时一帧渲染
// 超过 10 ms，5 秒的步骤跑成 15 秒，后来改成按墙钟推进（composition.cpp 的
// 注释记录了这件事）。这里直接按毫秒，从一开始就不引入那个偏差。
//
// 漂移：步内相位不归这里，换步由 STEP 强制对齐，所以跨芯片漂移**不累积**。
// 长跑 30 分钟不漂移靠的就是这一点——不是靠把时钟调到多准。
//
// 纯 C++（无 Arduino/FreeRTOS），纳入 native 测试。

#pragma once

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

#include "mc_step.h"
#include "module_link.h"

#ifdef __cplusplus
extern "C" {
#endif

// 每引脚一份播放状态。与 mc_playback_t 同构但职责更窄：这里只管"哪一步、
// 还要多久换"，不渲染、不算亮度。
typedef struct {
    bool     armed;        // 有配置且至少收到过一次 STEP 起点
    uint8_t  step_index;   // 当前步
    uint8_t  dir;          // +1 正走 / -1 反走（往复模式）
    uint32_t elapsed_ms;   // 当前步已过毫秒
    uint32_t duration_ms;  // 当前步时长（由步骤表缓存，省得每轮再查）
} module_timeline_t;

// 时间轴不持有配置副本：每次推进都从 `cfg` 读，避免"改完配置忘了刷新
// 时间轴"的状态不同步。cfg 为 NULL 表示该引脚没有模块配置。

// 复位一条时间轴（配置变更、引脚易主、出厂复位时调用）。
void moduleTimelineReset(module_timeline_t *tl);

// 把时间轴对齐到 `step`，从 0 开始计时。用于 APPLY / TRIGGER_STEP / 重连补发。
// 步号是否在 cfg 里存在由下一次 moduleTimelineAdvance() 夹住（配置可能正在
// 被 BLE 任务替换，这里不去读它）。
void moduleTimelineSeek(module_timeline_t *tl, uint8_t step);

// 推进 `dt_ms`，返回本轮到点的步数（0 或 1——一轮跨越两步没有意义，多出来的
// 时间留在 elapsed 里，下一步继续用，因此不会累积误差）。
//
// `*out_step` 在返回 1 时填写该发 STEP 的步号。内部按 seconds 换算成毫秒，
// 只在整步边界上取整一次，避免每步都丢半毫秒。
uint8_t moduleTimelineAdvance(module_timeline_t *tl, const mc_config_t *cfg,
                              uint32_t dt_ms, uint8_t *out_step);

// loop_mode 走到下一步的纯函数（与灯带 composition_advance_group 同语义）。
// 返回 false 表示"停住，不再换步"（单次模式走到底）。
bool moduleTimelineNextStep(uint8_t loop_mode, uint8_t step_count,
                            uint8_t *step_index, uint8_t *dir);

#ifdef __cplusplus
}
#endif
