/* LED effect evaluation, brightness composition and gamma.
 *
 * Pure math: given an effect's parameters and a phase in milliseconds, return
 * an 8-bit level. No timers, no PWM registers, no globals -- the module shell
 * owns all three. That is what makes the breathing curve and the gamma order
 * testable on the host (ADR-0039 section 9).
 *
 * Composition order is fixed and must stay that way (module-frame-spec.md
 * section 8):
 *
 *   level = effect_level * master_brightness / 255     <- composite first
 *   if (power == 0) level = 0
 *   duty  = (level * level + level) >> 8               <- gamma second
 *   if (level > 0 && duty == 0) duty = 1               <- clamp, candle needs it
 *
 * Gamma second because human perception is roughly a power law: scaling an
 * already-gamma-corrected value over-darkens everything below full brightness.
 * mc_render_duty() and mc_render_level() are split precisely so a test can
 * show they differ from the reversed order.
 */
#ifndef MC_EFFECT_H
#define MC_EFFECT_H

#include "mc_types.h"
#include "mc_step.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Phase wrap helper: ms into [0, period). period 0 returns 0 so a degenerate
 * parameter cannot divide by zero.
 */
mc_u16 mc_phase_wrap(mc_u16 ms, mc_u16 period);

/* Composite + gamma for one channel, in the order fixed above. `effect_level`
 * is what the effect function returned, `state` carries power/brightness.
 * Returns the 0..255 duty to hand the PWM peripheral.
 */
mc_u8 mc_render_duty(mc_u8 effect_level, const mc_state_t *state);

/* The composite step alone: effect level scaled by master brightness, zeroed
 * when the device is off. Exposed because the crossfade interpolates here --
 * interpolating gamma-corrected duty makes fades ease wrongly.
 */
mc_u8 mc_render_level(mc_u8 effect_level, const mc_state_t *state);

/* Gamma only: 0..255 level to 0..255 duty, with the >=1 clamp for levels
 * above zero. Exposed so the order test can name the other half.
 */
mc_u8 mc_gamma_duty(mc_u8 level);

/* Level of one channel running channel-scope effect `e` at phase `phase_ms`.
 *
 * Returns 0 for effect id 0 (channel off) and for any id this build does not
 * know, matching the "never blank the model on a bad frame" rule. Phase is
 * taken modulo the effect's own period internally, so the caller can pass a
 * free-running counter. `channel_index` only de-synchronises CANDLE's jitter
 * across channels; every other effect ignores it.
 */
mc_u8 mc_effect_level(const mc_effect_t *e, mc_u16 phase_ms,
                      mc_u8 channel_index);

/* Module-scope effects (CHASE / NAV) produce a level per channel rather than
 * one per call chain. `params` is the raw module_param block and
 * `channel_count` comes from the active CONFIG.
 *
 * Both degrade when channel_count == 1 (module-frame-spec.md section 7):
 * CHASE to BLINK at half-period, NAV to BLINK at period*duty/100 on.
 */
mc_u8 mc_module_effect_level(const mc_u8 *params, mc_u8 effect_id,
                             mc_u16 phase_ms, mc_u8 channel_index,
                             mc_u8 channel_count);

/* Little-endian param reads. These clamp nothing: each effect clamps its own
 * values into the documented range, so a hostile param block changes
 * brightness instead of dividing by zero.
 */
mc_u8  mc_param_u8(const mc_u8 *p, mc_u8 off);
mc_u16 mc_param_u16(const mc_u8 *p, mc_u8 off);

/* Clamp helper, shared by the effects above and useful to the shell. */
mc_u16 mc_clamp_u16(mc_u16 v, mc_u16 lo, mc_u16 hi);
#ifdef __cplusplus
}
#endif

#endif /* MC_EFFECT_H */
