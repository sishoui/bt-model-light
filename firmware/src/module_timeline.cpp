// 模块步骤时间轴实现。契约见 module_timeline.h。
//
// 这里的算术只有一个容易出错的地方，值得写下来：
//
//   步骤时长在配置里是**秒**（1..60），而这里按**毫秒**推进。若每轮把
//   duration*1000 再和 elapsed 比，60 秒 = 60000 仍能装进 u32，没问题；
//   但如果按 tick 计数（灯带侧的老做法），满配渲染时一帧超过 10 ms，
//   5 秒的步骤会跑成 15 秒。按毫秒推进就没有这个偏差。
//
//   跨步时 elapsed 只减掉**这一整步**的时长，余下的时间留给下一步继续用。
//   这样长跑时误差不随时间累积（每步只丢一次亚毫秒取整），也是"30 分钟不
//   漂移"这条验收项的落点。

#include "module_timeline.h"

#include <string.h>

void moduleTimelineReset(module_timeline_t *tl) {
    if (!tl) return;
    memset(tl, 0, sizeof(*tl));
    tl->dir = 1;
}

bool moduleTimelineNextStep(uint8_t loop_mode, uint8_t step_count,
                            uint8_t *step_index, uint8_t *dir) {
    if (!step_index || !dir || step_count == 0) return false;

    uint8_t idx = *step_index;
    int8_t d = (int8_t)*dir;
    if (d == 0) d = 1;

    if (step_count <= 1) {
        // 单步：没有"下一步"可换。返回 false 让调用方停在这里——否则每秒
        // 一次重发同一份 STEP，白占链路带宽，模块还要重来一次交叉淡入。
        // 灯带侧的 composition_advance_group 同样把单步当作"永不换步"。
        *step_index = 0;
        *dir = 1;
        return false;
    }

    switch (loop_mode) {
        case MC_LOOP_ONCE:
            if (idx + 1 < step_count) {
                *step_index = (uint8_t)(idx + 1);
                *dir = 1;
                return true;
            }
            // 走到底：停住，不再换步。
            return false;

        case MC_LOOP_PINGPONG:
            if (d > 0) {
                if (idx + 1 < step_count) {
                    *step_index = (uint8_t)(idx + 1);
                } else {
                    d = -1;
                    *step_index = (uint8_t)(idx > 0 ? idx - 1 : 0);
                }
            } else {
                if (idx > 0) {
                    *step_index = (uint8_t)(idx - 1);
                } else {
                    d = 1;
                    *step_index = (uint8_t)(idx + 1 < step_count ? idx + 1 : idx);
                }
            }
            *dir = (uint8_t)d;
            return true;

        case MC_LOOP_LOOP:
        default:
            *step_index = (uint8_t)((idx + 1) % step_count);
            *dir = 1;
            return true;
    }
}

void moduleTimelineSeek(module_timeline_t *tl, uint8_t step) {
    if (!tl) return;
    tl->step_index = step;
    tl->dir = 1;
    tl->elapsed_ms = 0;
    tl->armed = true;
}

uint8_t moduleTimelineAdvance(module_timeline_t *tl, const mc_config_t *cfg,
                              uint32_t dt_ms, uint8_t *out_step) {
    if (!tl || !cfg || !out_step) return 0;
    if (!tl->armed) return 0;
    if (cfg->step_count == 0) return 0;
    if (tl->step_index >= cfg->step_count) {
        // 配置缩水了（步骤表变短）：夹回最后一步，别越界读。
        tl->step_index = (uint8_t)(cfg->step_count - 1);
    }

    // 时长缓存：配置一变，duration_ms 可能落后；每次从表里重算一遍才是真相。
    // 两步查表 + 一次乘法，相对一帧渲染可以忽略。
    uint32_t dur_ms = (uint32_t)cfg->steps[tl->step_index].duration_s * 1000u;
    if (dur_ms == 0) dur_ms = 1000u;
    tl->duration_ms = dur_ms;

    tl->elapsed_ms += dt_ms;

    // 一轮最多换一步：跨两步意味着两帧 STEP 挤在同一轮里，模块根本来不及
    // 渲染第一步，等于白丢一帧。多出来的时间留在 elapsed 里，下一步继续算，
    // 因此长期平均速率仍然准确。
    if (tl->elapsed_ms < dur_ms) return 0;

    tl->elapsed_ms -= dur_ms;

    uint8_t next = tl->step_index;
    uint8_t dir = tl->dir;
    if (!moduleTimelineNextStep(cfg->steps[tl->step_index].loop_mode,
                                cfg->step_count, &next, &dir)) {
        // 单次模式走到底：把它当"停在这一步"，不要再发 STEP。
        tl->elapsed_ms = 0;
        return 0;
    }

    tl->step_index = next;
    tl->dir = dir;
    *out_step = next;
    return 1;
}
