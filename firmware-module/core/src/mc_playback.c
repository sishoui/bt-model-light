/* Step playback. See mc_playback.h.
 *
 * C89: locals declared at block top.
 */
#include "mc_playback.h"
#include "mc_effect.h"

void mc_playback_init(mc_playback_t *pb)
{
    mc_u8 i;

    pb->has_config = 0;
    pb->step_index = 0;
    pb->step_elapsed_ms = 0;
    pb->config.channel_count = 0;
    pb->config.step_count = 0;
    pb->state.power = 1;
    pb->state.brightness = 255;
    pb->fade.elapsed_ms = 0;
    pb->fade.fade_ms = 0;
    for (i = 0; i < (mc_u8)MODULE_CHANNEL_MAX; i++) {
        pb->fade.from_level[i] = 0;
    }
}

void mc_playback_set_config(mc_playback_t *pb, const mc_config_t *cfg)
{
    mc_u8 i;

    pb->config = *cfg;
    pb->has_config = 1;
    pb->step_index = 0;
    pb->step_elapsed_ms = 0;
    pb->fade.elapsed_ms = 0;
    pb->fade.fade_ms = 0;
    for (i = 0; i < (mc_u8)MODULE_CHANNEL_MAX; i++) {
        pb->fade.from_level[i] = 0;
    }
}

void mc_playback_set_state(mc_playback_t *pb, const mc_state_t *state)
{
    pb->state = *state;
}

/* Composite level of one channel in the step currently installed, before any
 * fade. `levels` is filled for `channel_count` channels.
 */
static void step_levels(const mc_playback_t *pb, mc_u8 *levels)
{
    const mc_step_t *st;
    mc_u8 ch;
    mc_u8 lvl;

    st = &pb->config.steps[pb->step_index];

    if (st->module_effect_id != (mc_u8)LED_EFF_NONE) {
        for (ch = 0; ch < pb->config.channel_count; ch++) {
            lvl = mc_module_effect_level(st->module_params,
                                         st->module_effect_id,
                                         pb->step_elapsed_ms, ch,
                                         pb->config.channel_count);
            levels[ch] = mc_render_level(lvl, &pb->state);
        }
        return;
    }

    for (ch = 0; ch < pb->config.channel_count; ch++) {
        lvl = mc_effect_level(&st->channels[ch], pb->step_elapsed_ms, ch);
        levels[ch] = mc_render_level(lvl, &pb->state);
    }
}

void mc_playback_set_step(mc_playback_t *pb, mc_u8 step_index,
                          const mc_u8 *current_levels)
{
    mc_u8 i;
    mc_u8 target[MODULE_CHANNEL_MAX];

    if (!pb->has_config || step_index >= pb->config.step_count) {
        return;
    }

    pb->step_index = step_index;
    pb->step_elapsed_ms = 0;
    pb->fade.elapsed_ms = 0;
    pb->fade.fade_ms = (mc_u16)((mc_u16)pb->config.steps[step_index].fade
                                * 10u);

    if (current_levels != 0) {
        for (i = 0; i < (mc_u8)MODULE_CHANNEL_MAX; i++) {
            pb->fade.from_level[i] = (mc_u16)current_levels[i];
        }
    } else {
        /* Nothing to fade from: land directly on the new step. */
        step_levels(pb, target);
        for (i = 0; i < (mc_u8)MODULE_CHANNEL_MAX; i++) {
            pb->fade.from_level[i] = (mc_u16)target[i];
        }
        pb->fade.fade_ms = 0;
    }
}

void mc_playback_tick(mc_playback_t *pb, mc_u16 dt_ms, mc_u8 *out_levels)
{
    mc_u8 target[MODULE_CHANNEL_MAX];
    mc_u8 i;
    mc_u16 from;
    mc_u16 to;

    if (!pb->has_config) {
        /* Before CONFIG: all channels dark (section 13.3). */
        for (i = 0; i < (mc_u8)MODULE_CHANNEL_MAX; i++) {
            out_levels[i] = 0;
        }
        return;
    }

    pb->step_elapsed_ms = (mc_u16)(pb->step_elapsed_ms + dt_ms);

    step_levels(pb, target);

    if (pb->fade.elapsed_ms < pb->fade.fade_ms) {
        pb->fade.elapsed_ms = (mc_u16)(pb->fade.elapsed_ms + dt_ms);
        if (pb->fade.elapsed_ms >= pb->fade.fade_ms) {
            pb->fade.elapsed_ms = pb->fade.fade_ms;
        }
        for (i = 0; i < pb->config.channel_count; i++) {
            from = pb->fade.from_level[i];
            to = (mc_u16)target[i];
            /* from + (to-from)*elapsed/fade, signed difference in 16 bits. */
            if (to >= from) {
                out_levels[i] = (mc_u8)((mc_u16)(from
                    + (mc_u16)(((mc_u32)(to - from) * pb->fade.elapsed_ms)
                               / pb->fade.fade_ms)));
            } else {
                out_levels[i] = (mc_u8)((mc_u16)(from
                    - (mc_u16)(((mc_u32)(from - to) * pb->fade.elapsed_ms)
                               / pb->fade.fade_ms)));
            }
        }
        return;
    }

    for (i = 0; i < pb->config.channel_count; i++) {
        out_levels[i] = target[i];
    }
}

void mc_playback_duty(const mc_u8 *levels, mc_u8 *out_duty, mc_u8 channel_count)
{
    mc_u8 i;

    for (i = 0; i < channel_count; i++) {
        out_duty[i] = mc_gamma_duty(levels[i]);
    }
}
