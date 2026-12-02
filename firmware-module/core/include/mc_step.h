/* Step / CONFIG / STEP / STATE payload codec for the module link.
 *
 * The wire layout is module-frame-spec.md sections 4-6. The step structure is
 * shared by CONFIG and STEP by design: on an 8 KB part every duplicated parser
 * is flash that could have been an effect. mc_step_decode() is that one
 * parser, and both mc_config_decode() and mc_step_payload_decode() call it.
 *
 * Decoding validates structure only -- frame integrity, effect ids inside the
 * LED segment, and param lengths against the generated table. Parameter *values*
 * are clamped when the effect is evaluated, not rejected here, so one silly
 * period_ms cannot cost the user a whole step (module-frame-spec.md section 11
 * only mandates rejection for structural failures).
 *
 * Pure C89, no globals, no SFR, no float -- see mc_types.h.
 */
#ifndef MC_STEP_H
#define MC_STEP_H

#include "mc_types.h"
#include "module_protocol_gen.h"

#ifdef __cplusplus
extern "C" {
#endif

#define MC_EFFECT_ID_UNKNOWN 0xFF

/* One channel's effect slot. params holds the raw bytes exactly as they came
 * off the wire; the evaluator decodes them, so a param layout change never
 * touches this struct.
 */
typedef struct {
    mc_u8 effect_id;                    /* 0 = channel off this step */
    mc_u8 param_len;
    mc_u8 params[LED_EFFECT_PARAM_MAX];
} mc_effect_t;

/* One step. CONFIG carries all of them; STEP carries one (section 5). */
typedef struct {
    mc_u16 duration_s;
    mc_u8  fade;                        /* crossfade, 10 ms units */
    mc_u8  loop_mode;                   /* 0 once / 1 loop / 2 pingpong */
    mc_u8  module_effect_id;            /* 0 = no module effect */
    mc_u8  module_param_len;
    mc_u8  module_params[LED_EFFECT_PARAM_MAX];
    mc_effect_t channels[MODULE_CHANNEL_MAX];
} mc_step_t;

/* Step-end behaviour, same values as the host's CONFIG_LOOP_* (section 4.1).
 * The module never advances the step index itself -- the host owns that -- so
 * this field exists for the host's timeline, not for the module's renderer. It
 * is still validated on the way in: a step table the host and the module
 * disagree about is not worth playing, and a bad value is a structural error.
 */
#define MC_LOOP_ONCE     0
#define MC_LOOP_LOOP     1
#define MC_LOOP_PINGPONG 2

typedef struct {
    mc_u8 channel_count;
    mc_u8 step_count;
    mc_step_t steps[MODULE_STEP_MAX];
} mc_config_t;

/* Whole-device output state (section 6). Always both bytes, never flags. */
typedef struct {
    mc_u8 power;      /* 0 = all off, 1 = normal */
    mc_u8 brightness; /* 0..255, 255 = no scaling */
} mc_state_t;

/* Declared param byte count for an effect id, or MC_EFFECT_ID_UNKNOWN if the
 * id is outside the LED segment / not in the table.
 */
mc_u8 mc_effect_param_len(mc_u8 effect_id);

/* MC_SCOPE_CHANNEL or MC_SCOPE_MODULE, or MC_EFFECT_ID_UNKNOWN. */
mc_u8 mc_effect_scope(mc_u8 effect_id);

/* Decode one step from `in` (n bytes available). `channel_count` sizes the
 * channel array that follows the module-effect header. On MC_OK *consumed gets
 * the byte count this step occupied. Nothing is written on failure.
 */
mc_result_t mc_step_decode(const mc_u8 *in, mc_u16 n, mc_u8 channel_count,
                           mc_step_t *out, mc_u16 *consumed);

/* Decode a complete CONFIG payload (section 4). Checks version and module type.
 */
mc_result_t mc_config_decode(const mc_u8 *in, mc_u8 n, mc_config_t *out);

/* Decode a STEP payload (section 5): step_index + one step. `channel_count`
 * must come from the CONFIG currently in force.
 */
mc_result_t mc_step_payload_decode(const mc_u8 *in, mc_u8 n, mc_u8 channel_count,
                                   mc_u8 *step_index, mc_step_t *out);

/* Decode a STATE payload (section 6). `n` must be exactly 2. */
mc_result_t mc_state_decode(const mc_u8 *in, mc_u8 n, mc_state_t *out);

/* Encoders, used by the host firmware and by round-trip tests. Each writes to
 * `out` and returns the byte count. They assume a valid struct; they are not a
 * validator, so a host bug shows up as a rejected frame rather than silence.
 */
mc_u16 mc_step_encode(const mc_step_t *s, mc_u8 channel_count, mc_u8 *out);
mc_u16 mc_config_encode(const mc_config_t *c, mc_u8 *out);
mc_u16 mc_state_encode(const mc_state_t *s, mc_u8 *out);

/* Upper bound on an encoded CONFIG payload, for sizing host buffers. */
#define MC_CONFIG_PAYLOAD_MAX \
    (4 + MODULE_STEP_MAX * (5 + LED_EFFECT_PARAM_MAX \
        + MODULE_CHANNEL_MAX * (2 + LED_EFFECT_PARAM_MAX)))
#ifdef __cplusplus
}
#endif

#endif /* MC_STEP_H */
