/* Minimal Keil C51 verification shell for the shared module core.
 *
 * This is NOT the module firmware. Issue #45 builds the real one (UART ISR,
 * PWMA setup, 1 ms Timer0 tick). This file exists to answer one question that
 * CI cannot: does the shared core still compile *and link* with Keil C51?
 *
 * It links every core translation unit and calls at least one function from
 * each. The calls matter twice over: unreferenced functions in an archive are
 * dropped silently, so a file that fails to compile would otherwise "pass";
 * and BL51 only overlays the parameter areas of functions it can prove do not
 * call each other, so the calls are chained through their return values to
 * give it a real call tree.
 *
 * Build (see README.md for the exact commands):
 *   C51   each core .c  INCDIR(..\core\include;..\include)
 *   A51   ..\startup.a51
 *   BL51  *.obj TO verify.hex
 */

#include "mc_types.h"
#include "mc_frame.h"
#include "mc_step.h"
#include "mc_effect.h"
#include "mc_playback.h"

/* State so the compiler cannot fold the calls away.
 *
 * Sizing note for #45: mc_config_t is 192 bytes and mc_playback_t 210, against
 * 128 bytes of DATA in the small model. The two big objects therefore live in
 * xdata. The real firmware will hold one mc_playback_t (which already embeds
 * an mc_config_t of 192), so budget xdata before writing the shell.
 */
static mc_u8 g_frame[32];
static mc_u8 xdata g_levels[MODULE_CHANNEL_MAX];
static mc_playback_t xdata g_playback;
static mc_effect_t g_fx;
static mc_state_t g_state;
static mc_u8 g_sink;

/* Each phase returns a value the next one consumes, so the call graph is a
 * chain and BL51 can overlay across siblings instead of giving every function
 * its own DATA. */

static mc_u8 phase_frame(void)
{
    mc_u8 payload[2];
    mc_u8 addr;
    mc_u8 type;
    mc_u8 len;
    const mc_u8 *got;
    mc_u16 consumed;
    mc_u16 n;

    payload[0] = 1;
    payload[1] = 255;
    n = mc_frame_encode(g_frame, 0, MODULE_FRAME_STATE, payload, 2);
    (void)mc_frame_parse(g_frame, n, &addr, &type, &got, &len, &consumed);
    return (mc_u8)(mc_crc8(g_frame, n) + (mc_u8)mc_frame_size(2));
}

static mc_u8 phase_codec(mc_u8 seed)
{
    mc_u16 n;

    g_fx.effect_id = LED_EFF_SOLID;
    g_fx.param_len = 1;
    g_fx.params[0] = 128;
    n = mc_step_encode(&g_playback.config.steps[0], 1, g_frame);
    n = (mc_u16)(n + mc_config_encode(&g_playback.config, g_frame));
    n = (mc_u16)(n + mc_state_encode(&g_state, g_frame));
    return (mc_u8)(seed + (mc_u8)n
                   + mc_effect_param_len(LED_EFF_SOLID)
                   + mc_effect_scope(LED_EFF_CHASE));
}

static mc_u8 phase_effects(mc_u8 seed)
{
    return (mc_u8)(seed
                   + mc_effect_level(&g_fx, 100, 0)
                   + mc_module_effect_level(g_frame, LED_EFF_NAV, 100, 0, 2)
                   + mc_gamma_duty(128)
                   + mc_render_level(200, &g_state)
                   + mc_render_duty(200, &g_state)
                   + (mc_u8)mc_phase_wrap(1000, 300));
}

static mc_u8 phase_playback(mc_u8 seed)
{
    mc_playback_init(&g_playback);
    mc_playback_set_config(&g_playback, &g_playback.config);
    mc_playback_set_step(&g_playback, 0, g_levels);
    mc_playback_set_state(&g_playback, &g_state);
    mc_playback_tick(&g_playback, 10, g_levels);
    mc_playback_duty(g_levels, g_frame, 1);
    return (mc_u8)(seed + g_levels[0] + g_frame[0]);
}

void main(void)
{
    g_sink = phase_frame();
    g_sink = phase_codec(g_sink);
    g_sink = phase_effects(g_sink);
    g_sink = phase_playback(g_sink);

    while (1) {
        /* Park. On real hardware this would be the UART drain + tick loop. */
    }
}
