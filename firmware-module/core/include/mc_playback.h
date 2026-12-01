/* Step playback: step clock, in-step phase and crossfade.
 *
 * The module link splits timekeeping by design (module-frame-spec.md section
 * 10): the host decides *when* to change steps and sends STEP, the module owns
 * the phase *inside* a step and the crossfade between them. This file is the
 * module half.
 *
 * The phase advances from a millisecond tick the shell feeds in, never from a
 * free-running counter, so the same sequence replays identically in a test and
 * a dropped STEP cannot desynchronise anything (the next STEP re-anchors both
 * the step index and the crossfade).
 *
 * State is a plain struct the caller owns; no globals, no timers, no SFR.
 */
#ifndef MC_PLAYBACK_H
#define MC_PLAYBACK_H

#include "mc_types.h"
#include "mc_step.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Per-channel crossfade bookkeeping. `from` is the composite level of the
 * *previous* step at the moment of the switch, `elapsed_ms`/`fade_ms` drive the
 * interpolation. Interpolating composite levels (not gamma duty) is what keeps
 * a fade linear in the same space the effects work in.
 */
typedef struct {
    mc_u16 from_level[MODULE_CHANNEL_MAX];
    mc_u16 elapsed_ms;
    mc_u16 fade_ms;
} mc_fade_t;

typedef struct {
    mc_u8   has_config;
    mc_u8   step_index;
    mc_u16 step_elapsed_ms;   /* ms since the current step started */
    mc_config_t config;
    mc_state_t  state;
    mc_fade_t   fade;
} mc_playback_t;

/* Zero everything: all channels dark, no config, power on at full brightness.
 * Power starts at 1 so the first STATE frame does not need to be present for
 * CONFIG+STEP to render, matching section 13.3's "CONFIG then STEP" start-up.
 */
void mc_playback_init(mc_playback_t *pb);

/* Install a new step table. Clears any fade and starts at step 0, phase 0.
 * The caller has already decoded and validated `cfg`.
 */
void mc_playback_set_config(mc_playback_t *pb, const mc_config_t *cfg);

/* Switch to `step_index` of the installed table, starting a crossfade whose
 * length comes from that step's `fade` field. `current_levels` is the set of
 * composite levels the channels are showing right now, so the fade has a
 * starting point; pass NULL to start from the new step's own levels (a hard
 * cut, correct when there is nothing to fade from).
 */
void mc_playback_set_step(mc_playback_t *pb, mc_u8 step_index,
                          const mc_u8 *current_levels);

/* Replace power/brightness. Takes effect on the next tick; does not disturb
 * the step clock or any fade in progress.
 */
void mc_playback_set_state(mc_playback_t *pb, const mc_state_t *state);

/* Advance the step clock by `dt_ms` and compute the composite level of every
 * channel into `out_levels[MODULE_CHANNEL_MAX]`.
 *
 * Does not wrap at the end of the last step: the host owns step progression
 * (section 10) and will send the next STEP. Holding the last step is the
 * documented behaviour for a dropped frame.
 */
void mc_playback_tick(mc_playback_t *pb, mc_u16 dt_ms,
                      mc_u8 *out_levels);

/* Turn a set of composite levels into PWM duties, applying gamma. Separate so
 * the shell can tick at 1 ms but hand the PWM peripheral a fresh duty only
 * when it actually changed.
 */
void mc_playback_duty(const mc_u8 *levels, mc_u8 *out_duty, mc_u8 channel_count);
#ifdef __cplusplus
}
#endif

#endif /* MC_PLAYBACK_H */
