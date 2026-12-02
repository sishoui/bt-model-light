/* LED effect evaluation, brightness composition and gamma. See mc_effect.h.
 *
 * Two portability rules govern this file, and breaking either is silent:
 *
 * 1. Integer promotion. On C51 `int` is 16 bit signed, so a product of two
 *    unsigned chars promotes to a signed 16-bit int and 255*255 = 65025
 *    overflows to negative. Every multiply here casts its operands to mc_u16
 *    first; two mc_u16 promote to *unsigned* int on C51, which holds 65025.
 *
 * 2. Explicit truncation. On gcc mc_u16 promotes to a 32-bit int, so an
 *    overflowing multiply would wrap only on C51 and the candle would flicker
 *    differently on the module than in the test. Every multiply that is meant
 *    to wrap is cast back to mc_u16 at that point.
 *
 * Ratios of the form (value * 512) / period or (level * t) / fade cannot be
 * kept in 16 bits -- 10000 * 512 alone is 20 bits -- so those few go through
 * mc_u32. They run once per channel per tick, which section 13.4's cycle
 * budget absorbs; the alternative is a 24-bit long division by hand.
 *
 * C89: locals declared at block top, no float, no printf, no SFR.
 */
#include "mc_effect.h"

/* Half-wave sine, 32 steps over 0..pi, 0..255. Walked backwards for the
 * falling half. 33 bytes beats a sinf call and beats 256 entries of flash.
 */
static const mc_u8 MC_SINE[33] = {
      0,   1,   2,   5,  10,  15,  21,  29,
     37,  47,  57,  67,  79,  90, 103, 115,
    127, 140, 152, 165, 176, 188, 198, 208,
    218, 226, 234, 240, 245, 250, 253, 254,
    255
};

mc_u8 mc_param_u8(const mc_u8 *p, mc_u8 off)
{
    return p[off];
}

mc_u16 mc_param_u16(const mc_u8 *p, mc_u8 off)
{
    return (mc_u16)((mc_u16)p[off] | (mc_u16)((mc_u16)p[off + 1] << 8));
}

mc_u16 mc_clamp_u16(mc_u16 v, mc_u16 lo, mc_u16 hi)
{
    if (v < lo) {
        return lo;
    }
    if (v > hi) {
        return hi;
    }
    return v;
}

mc_u16 mc_phase_wrap(mc_u16 ms, mc_u16 period)
{
    if (period == 0) {
        return 0;
    }
    return (mc_u16)(ms % period);
}

/* --- gamma and composition ---------------------------------------------- */

mc_u8 mc_gamma_duty(mc_u8 level)
{
    mc_u16 duty;

    /* (l*l + l) >> 8 ~= l*l/255: monotonic, no division.
     * l=0 -> 0, l=1 -> 0 (clamped to 1), l=128 -> 64, l=255 -> 255.
     */
    duty = (mc_u16)((mc_u16)((mc_u16)level * (mc_u16)level) + (mc_u16)level);
    duty = (mc_u16)(duty >> 8);
    if (level > 0 && duty == 0) {
        duty = 1;
    }
    return (mc_u8)duty;
}

mc_u8 mc_render_level(mc_u8 effect_level, const mc_state_t *state)
{
    mc_u16 level;

    level = (mc_u16)(((mc_u16)effect_level * (mc_u16)state->brightness) / 255u);
    if (!state->power) {
        level = 0;
    }
    if (level > 255u) {
        level = 255u;
    }
    return (mc_u8)level;
}

mc_u8 mc_render_duty(mc_u8 effect_level, const mc_state_t *state)
{
    return mc_gamma_duty(mc_render_level(effect_level, state));
}

/* --- pseudo-random for CANDLE ------------------------------------------- */

/* Deterministic hash: same phase and channel give the same value on the module
 * and in the test, which is the only way the candle is testable at all. Every
 * wrap is explicit so C51's 16-bit unsigned multiply and gcc's 32-bit promote
 * agree.
 */
static mc_u8 mc_hash8(mc_u16 x)
{
    mc_u16 h;

    h = (mc_u16)((mc_u16)(x * 251u) + 137u);
    h = (mc_u16)(h ^ (mc_u16)(h >> 7));
    h = (mc_u16)(h * 251u);
    h = (mc_u16)(h ^ (mc_u16)(h >> 9));
    return (mc_u8)(h >> 8);
}

/* --- channel-scope effects ---------------------------------------------- */

static mc_u8 fx_solid(const mc_u8 *p)
{
    return mc_param_u8(p, LED_EFF_SOLID_LEVEL_OFF);
}

static mc_u8 fx_blink(const mc_u8 *p, mc_u16 phase)
{
    mc_u16 on_ms;
    mc_u16 off_ms;
    mc_u16 cycle;
    mc_u16 t;

    on_ms = mc_clamp_u16(mc_param_u16(p, LED_EFF_BLINK_ON_MS_OFF),
                         (mc_u16)LED_EFF_BLINK_ON_MS_MIN,
                         (mc_u16)LED_EFF_BLINK_ON_MS_MAX);
    off_ms = mc_clamp_u16(mc_param_u16(p, LED_EFF_BLINK_OFF_MS_OFF),
                          (mc_u16)LED_EFF_BLINK_OFF_MS_MIN,
                          (mc_u16)LED_EFF_BLINK_OFF_MS_MAX);
    cycle = (mc_u16)(on_ms + off_ms);
    t = mc_phase_wrap(phase, cycle);
    if (t < on_ms) {
        return mc_param_u8(p, LED_EFF_BLINK_LEVEL_OFF);
    }
    return 0;
}

/* FADE: ramp 0 -> level over fade_ms, then hold at level for the same span.
 * A ramp-and-hold rather than a triangle: the between-step crossfade is the
 * module's own business, this effect is the shape *within* a step.
 */
static mc_u8 fx_fade(const mc_u8 *p, mc_u16 phase)
{
    mc_u16 fade_ms;
    mc_u16 t;
    mc_u16 level;
    mc_u32 scaled;

    fade_ms = mc_clamp_u16(mc_param_u16(p, LED_EFF_FADE_FADE_MS_OFF),
                           (mc_u16)LED_EFF_FADE_FADE_MS_MIN,
                           (mc_u16)LED_EFF_FADE_FADE_MS_MAX);
    level = (mc_u16)mc_param_u8(p, LED_EFF_FADE_LEVEL_OFF);
    t = mc_phase_wrap(phase, (mc_u16)(fade_ms + fade_ms));
    if (t >= fade_ms) {
        return (mc_u8)level;
    }
    scaled = ((mc_u32)level * (mc_u32)t) / (mc_u32)fade_ms;
    return (mc_u8)scaled;
}

/* BREATH: min..max over period_ms, sine or triangle.
 * Position runs 0..511 over one cycle; the waveform maps it to 0..255 and the
 * result is interpolated between min and max.
 */
static mc_u8 fx_breath(const mc_u8 *p, mc_u16 phase)
{
    mc_u16 period_ms;
    mc_u16 lo;
    mc_u16 hi;
    mc_u16 t;
    mc_u16 pos;
    mc_u16 w;
    mc_u8 waveform;
    mc_u8 idx;
    mc_u32 scaled;

    period_ms = mc_clamp_u16(mc_param_u16(p, LED_EFF_BREATH_PERIOD_MS_OFF),
                             (mc_u16)LED_EFF_BREATH_PERIOD_MS_MIN,
                             (mc_u16)LED_EFF_BREATH_PERIOD_MS_MAX);
    lo = (mc_u16)mc_param_u8(p, LED_EFF_BREATH_MIN_LEVEL_OFF);
    hi = (mc_u16)mc_param_u8(p, LED_EFF_BREATH_MAX_LEVEL_OFF);
    if (lo > hi) {
        mc_u16 tmp;
        tmp = lo;
        lo = hi;
        hi = tmp;
    }
    waveform = mc_param_u8(p, LED_EFF_BREATH_WAVEFORM_OFF);

    t = mc_phase_wrap(phase, period_ms);
    scaled = ((mc_u32)t << 9) / (mc_u32)period_ms;   /* 0..511 */
    pos = (mc_u16)scaled;

    if (waveform == 0) {
        /* Rising half walks the table forward, falling half walks it back.
         * The mirror is about pos == 256, so the falling index is
         * (512 - pos) >> 3: 32 at the peak (255), 16 at pos 384 (the mirror
         * of 128), 0 at pos 511. Using 511 here skews the whole fall by one
         * table step and the breath visibly lurches after the peak.
         */
        if (pos <= 256u) {
            idx = (mc_u8)(pos >> 3);
        } else {
            idx = (mc_u8)(((mc_u16)512u - pos) >> 3);
        }
        w = (mc_u16)MC_SINE[idx];
    } else {
        w = (pos <= 255u) ? pos : (mc_u16)((mc_u16)511u - pos);
    }

    /* lo + (hi-lo)*w/255, in 16 bits: (hi-lo)<=255, w<=255 -> 65025 fits. */
    scaled = ((mc_u32)(hi - lo) * (mc_u32)w) / 255u;
    return (mc_u8)(lo + (mc_u16)scaled);
}

/* STROBE: `count` pulses per period_ms, each pulse a quarter of its slot.
 * The clamp to >= 1 ms keeps a 20-pulse 5000 ms period from a zero slot.
 */
static mc_u8 fx_strobe(const mc_u8 *p, mc_u16 phase)
{
    mc_u16 period_ms;
    mc_u8 count;
    mc_u16 slot;
    mc_u16 on_ms;
    mc_u16 t;

    period_ms = mc_clamp_u16(mc_param_u16(p, LED_EFF_STROBE_PERIOD_MS_OFF),
                             (mc_u16)LED_EFF_STROBE_PERIOD_MS_MIN,
                             (mc_u16)LED_EFF_STROBE_PERIOD_MS_MAX);
    count = mc_param_u8(p, LED_EFF_STROBE_COUNT_OFF);
    if (count < 1u) {
        count = 1u;
    }
    if (count > (mc_u8)LED_EFF_STROBE_COUNT_MAX) {
        count = (mc_u8)LED_EFF_STROBE_COUNT_MAX;
    }

    slot = (mc_u16)(period_ms / (mc_u16)count);
    if (slot == 0u) {
        slot = 1u;
    }
    on_ms = (mc_u16)(slot >> 2);
    if (on_ms == 0u) {
        on_ms = 1u;
    }

    t = mc_phase_wrap(phase, period_ms);
    if ((mc_u16)(t % slot) < on_ms) {
        return mc_param_u8(p, LED_EFF_STROBE_LEVEL_OFF);
    }
    return 0;
}

/* CANDLE: base_level with a bounded jitter, re-drawn every 1000/speed ms.
 * Depth caps the excursion, and a lit candle never reaches 0: user story 15
 * is explicit that dark candle segments read as "broken", not as "flame".
 */
static mc_u8 fx_candle(const mc_u8 *p, mc_u16 phase, mc_u8 channel_index)
{
    mc_u8 base;
    mc_u8 depth;
    mc_u8 speed;
    mc_u16 step_ms;
    mc_u16 slot;
    mc_u8 r;
    mc_u16 delta;
    mc_u32 level;

    base = mc_param_u8(p, LED_EFF_CANDLE_BASE_LEVEL_OFF);
    depth = mc_param_u8(p, LED_EFF_CANDLE_DEPTH_OFF);
    speed = mc_param_u8(p, LED_EFF_CANDLE_SPEED_OFF);

    if (speed < 1u) {
        speed = 1u;
    }
    if (speed > (mc_u8)LED_EFF_CANDLE_SPEED_MAX) {
        speed = (mc_u8)LED_EFF_CANDLE_SPEED_MAX;
    }
    if (depth < 1u) {
        depth = 1u;
    }

    step_ms = (mc_u16)(1000u / (mc_u16)speed);
    if (step_ms == 0u) {
        step_ms = 1u;
    }
    slot = (mc_u16)(phase / step_ms);

    /* Mix the channel in so four candles do not flicker in lockstep. */
    r = mc_hash8((mc_u16)((mc_u16)((mc_u16)slot * 7u) + (mc_u16)channel_index));

    delta = (mc_u16)(((mc_u16)r * (mc_u16)depth) / 256u);
    if (r & 0x80u) {
        level = ((mc_u16)base > delta) ? (mc_u32)((mc_u16)base - delta) : 0u;
    } else {
        level = (mc_u32)((mc_u16)base + delta);
    }
    if (level > 255u) {
        level = 255u;
    }
    if (level == 0u && base > 0u) {
        level = 1u;
    }
    return (mc_u8)level;
}

mc_u8 mc_effect_level(const mc_effect_t *e, mc_u16 phase_ms,
                      mc_u8 channel_index)
{
    switch (e->effect_id) {
    case LED_EFF_NONE:
        return 0;
    case LED_EFF_SOLID:
        return fx_solid(e->params);
    case LED_EFF_BLINK:
        return fx_blink(e->params, phase_ms);
    case LED_EFF_FADE:
        return fx_fade(e->params, phase_ms);
    case LED_EFF_BREATH:
        return fx_breath(e->params, phase_ms);
    case LED_EFF_STROBE:
        return fx_strobe(e->params, phase_ms);
    case LED_EFF_CANDLE:
        return fx_candle(e->params, phase_ms, channel_index);
    default:
        /* A module-scope id here, or an id from a future spec: output stays 0
         * rather than a guess. The decoder rejects these before they reach
         * here, so this is belt and braces. */
        return 0;
    }
}

/* --- module-scope effects ----------------------------------------------- */

/* CHASE: a window `width` channels wide advances one channel per period_ms.
 * One channel degenerates to BLINK at half period (section 7).
 */
static mc_u8 fx_chase(const mc_u8 *p, mc_u16 phase_ms, mc_u8 channel_index,
                      mc_u8 channel_count)
{
    mc_u8 level;
    mc_u16 period_ms;
    mc_u16 width;
    mc_u8 direction;
    mc_u16 pos;
    mc_u8 idx;
    mc_u16 lit;

    level = mc_param_u8(p, LED_EFF_CHASE_LEVEL_OFF);
    period_ms = mc_clamp_u16(mc_param_u16(p, LED_EFF_CHASE_PERIOD_MS_OFF),
                             (mc_u16)LED_EFF_CHASE_PERIOD_MS_MIN,
                             (mc_u16)LED_EFF_CHASE_PERIOD_MS_MAX);

    if (channel_count <= 1u) {
        /* Degenerate: half on, half off, same level and period. */
        if (mc_phase_wrap(phase_ms, period_ms) < (mc_u16)(period_ms >> 1)) {
            return level;
        }
        return 0;
    }

    width = (mc_u16)mc_clamp_u16(mc_param_u8(p, LED_EFF_CHASE_WIDTH_OFF),
                                 (mc_u16)LED_EFF_CHASE_WIDTH_MIN,
                                 (mc_u16)LED_EFF_CHASE_WIDTH_MAX);
    direction = mc_param_u8(p, LED_EFF_CHASE_DIRECTION_OFF);

    if (channel_index >= channel_count) {
        return 0;
    }
    idx = channel_index;
    if (direction & 1u) {
        idx = (mc_u8)((mc_u8)(channel_count - 1u) - channel_index);
    }

    pos = (mc_u16)((mc_u16)(phase_ms / period_ms) % (mc_u16)channel_count);
    lit = (mc_u16)(((mc_u16)idx + (mc_u16)channel_count - pos)
                   % (mc_u16)channel_count);
    if (lit < width) {
        return level;
    }
    return 0;
}

/* NAV: channels split by parity into group A (even) and B (odd). The cycle is
 * two slots of period_ms each; a group is lit for duty% of its own slot and
 * dark for the rest, with a fade_ms ramp on both edges.
 *
 * duty 99 => nearly continuously lit (slow alternation), duty 1 => a brief
 * flash per slot. That is the knob user story 12 asks for.
 * One channel degenerates to BLINK at the same on-time (section 7).
 */
static mc_u8 fx_nav(const mc_u8 *p, mc_u16 phase_ms, mc_u8 channel_index,
                    mc_u8 channel_count)
{
    mc_u16 period_ms;
    mc_u16 duty;
    mc_u16 on_ms;
    mc_u16 fade_ms;
    mc_u16 t;
    mc_u16 start;
    mc_u8 group;
    mc_u32 scaled;

    period_ms = mc_clamp_u16(mc_param_u16(p, LED_EFF_NAV_PERIOD_MS_OFF),
                             (mc_u16)LED_EFF_NAV_PERIOD_MS_MIN,
                             (mc_u16)LED_EFF_NAV_PERIOD_MS_MAX);
    duty = mc_clamp_u16((mc_u16)mc_param_u8(p, LED_EFF_NAV_DUTY_OFF),
                        (mc_u16)LED_EFF_NAV_DUTY_MIN,
                        (mc_u16)LED_EFF_NAV_DUTY_MAX);
    fade_ms = (mc_u16)((mc_u16)mc_param_u8(p, LED_EFF_NAV_FADE_MS_OFF) * 10u);

    /* period*duty reaches 5000*99 = 495000, which needs 19 bits. On C51
     * mc_u16 promotes to a 16-bit *unsigned int*, so this multiply silently
     * wraps there while gcc's 32-bit int gets it right -- a bug that passes
     * every native test and only shows up on the module. Hence mc_u32. */
    on_ms = (mc_u16)(((mc_u32)period_ms * (mc_u32)duty) / 100u);
    if (on_ms == 0u) {
        on_ms = 1u;
    }

    if (channel_count <= 1u) {
        /* Degenerate: BLINK at this duty. No fade -- there is nothing to
         * alternate against, so an edge ramp would just dim the whole
         * channel periodically. */
        if (mc_phase_wrap(phase_ms, period_ms) < on_ms) {
            return 255;
        }
        return 0;
    }

    t = mc_phase_wrap(phase_ms, (mc_u16)(period_ms << 1));
    group = (mc_u8)(channel_index & 1u);
    start = (group == 0u) ? 0u : period_ms;

    if (t < start || t >= (mc_u16)(start + on_ms)) {
        return 0;
    }
    t = (mc_u16)(t - start);

    if (fade_ms > 0u) {
        if (t < fade_ms) {
            return (mc_u8)(((mc_u32)255u * (mc_u32)t) / (mc_u32)fade_ms);
        }
        if ((mc_u16)(on_ms - t) < fade_ms) {
            scaled = ((mc_u32)255u * (mc_u32)(on_ms - t)) / (mc_u32)fade_ms;
            return (mc_u8)scaled;
        }
    }
    return 255;
}

mc_u8 mc_module_effect_level(const mc_u8 *params, mc_u8 effect_id,
                             mc_u16 phase_ms, mc_u8 channel_index,
                             mc_u8 channel_count)
{
    if (effect_id == (mc_u8)LED_EFF_CHASE) {
        return fx_chase(params, phase_ms, channel_index, channel_count);
    }
    if (effect_id == (mc_u8)LED_EFF_NAV) {
        return fx_nav(params, phase_ms, channel_index, channel_count);
    }
    /* Not a module effect: the caller should use mc_effect_level(). */
    return 0;
}
