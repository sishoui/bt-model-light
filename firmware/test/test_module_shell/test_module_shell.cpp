// Unity tests for the module firmware shell (issue #45).
//
// These tests exercise the *pure-C* half of the module shell -- ring buffer,
// frame assembly/resync, and CONFIG/STEP/STATE dispatch to mc_playback_* -- on
// the host, so they need no STC registers, no UART ISR and no PWM hardware.
// The register-level half (ISR, PWMA init, Timer0 tick) stays in module/main.c
// and is verified only on the bench (docs/smoke-test.md section 9).
//
// Seams under test:
//   mc_shell_rx_*     : ring buffer push/pop/overflow
//   mc_shell_assembler_pump : byte-in -> frame-out, incl. resync and CRC reject
//   mc_shell_apply_*  : CONFIG/STEP/STATE -> playback state migration
//   mc_shell_tick     : playback -> duty output
//
// What is NOT tested here (bench-only, deliberately): SFR writes, ISR context,
// Timer0/PWMA register values.

#include <unity.h>
#include <string.h>

#include "mc_types.h"
#include "mc_frame.h"
#include "mc_step.h"
#include "mc_effect.h"
#include "mc_playback.h"
#include "mc_shell.h"

extern "C" void setUp(void) {}
extern "C" void tearDown(void) {}

/* -------------------------------------------------------------------------- */
/* helpers                                                                    */
/* -------------------------------------------------------------------------- */

/* Build the shortest valid CONFIG: 1 channel, 1 step, SOLID 255, hard cut. */
static mc_u16 build_config_frame(mc_u8 *frame, mc_u8 addr)
{
    mc_config_t cfg;
    mc_u8 payload[MC_CONFIG_PAYLOAD_MAX];
    mc_u16 plen;

    memset(&cfg, 0, sizeof(cfg));
    cfg.channel_count = 1;
    cfg.step_count = 1;
    cfg.steps[0].duration_s = 10;
    cfg.steps[0].fade = 0;
    cfg.steps[0].module_effect_id = LED_EFF_NONE;
    cfg.steps[0].channels[0].effect_id = LED_EFF_SOLID;
    cfg.steps[0].channels[0].param_len = 1;
    cfg.steps[0].channels[0].params[0] = 255;

    plen = mc_config_encode(&cfg, payload);
    return mc_frame_encode(frame, addr, MODULE_FRAME_CONFIG, payload,
                           (mc_u8)plen);
}

/* Build a valid STEP: step_index 0, SOLID 128, fade 0. */
static mc_u16 build_step_frame(mc_u8 *frame, mc_u8 addr)
{
    mc_step_t s;
    mc_u8 payload[64];
    mc_u16 plen;

    memset(&s, 0, sizeof(s));
    s.duration_s = 10;
    s.fade = 0;
    s.module_effect_id = LED_EFF_NONE;
    s.channels[0].effect_id = LED_EFF_SOLID;
    s.channels[0].param_len = 1;
    s.channels[0].params[0] = 128;

    plen = mc_step_encode(&s, 1, payload + 1);
    payload[0] = 0; /* step_index */
    plen++;
    return mc_frame_encode(frame, addr, MODULE_FRAME_STEP, payload,
                           (mc_u8)plen);
}

/* Build a valid STATE frame: power=1, brightness=200. */
static mc_u16 build_state_frame(mc_u8 *frame, mc_u8 addr, mc_u8 power,
                                mc_u8 brightness)
{
    mc_state_t st;
    mc_u8 payload[2];
    mc_u16 plen;

    st.power = power;
    st.brightness = brightness;
    plen = mc_state_encode(&st, payload);
    return mc_frame_encode(frame, addr, MODULE_FRAME_STATE, payload,
                           (mc_u8)plen);
}

/* Push every byte of `frame` into the ring buffer. */
static void push_frame(mc_shell_rx_buf_t *rx, const mc_u8 *frame, mc_u16 n)
{
    mc_u16 i;
    for (i = 0; i < n; i++) {
        mc_shell_rx_push(rx, frame[i]);
    }
}

/* -------------------------------------------------------------------------- */
/* ring buffer                                                                */
/* -------------------------------------------------------------------------- */

void test_ring_empty_and_full(void) {
    mc_shell_rx_buf_t rx;
    mc_u8 out;

    mc_shell_rx_init(&rx);
    TEST_ASSERT_EQUAL_UINT16(0, mc_shell_rx_available(&rx));
    TEST_ASSERT_EQUAL_UINT8(0, mc_shell_rx_pop(&rx, &out));

    /* Fill to capacity. */
    for (int i = 0; i < MC_SHELL_RX_BUF_SIZE; i++) {
        TEST_ASSERT_EQUAL_UINT8(1, mc_shell_rx_push(&rx, (mc_u8)i));
    }
    TEST_ASSERT_EQUAL_UINT16(MC_SHELL_RX_BUF_SIZE,
                             mc_shell_rx_available(&rx));
    /* One more: overflow, oldest overwritten. */
    TEST_ASSERT_EQUAL_UINT8(1, mc_shell_rx_push(&rx, 0xFF));
    TEST_ASSERT_EQUAL_UINT16(MC_SHELL_RX_BUF_SIZE,
                             mc_shell_rx_available(&rx));

    /* First pop should now be byte 1 (byte 0 overwritten). */
    TEST_ASSERT_EQUAL_UINT8(1, mc_shell_rx_pop(&rx, &out));
    TEST_ASSERT_EQUAL_HEX8(0x01, out);
}

void test_ring_wrap_around(void) {
    mc_shell_rx_buf_t rx;
    mc_u8 out;

    mc_shell_rx_init(&rx);
    /* Fill, drain half, refill: exercises head/tail wrap. */
    for (int i = 0; i < MC_SHELL_RX_BUF_SIZE; i++) {
        mc_shell_rx_push(&rx, (mc_u8)i);
    }
    for (int i = 0; i < MC_SHELL_RX_BUF_SIZE / 2; i++) {
        mc_shell_rx_pop(&rx, &out);
    }
    for (int i = 0; i < MC_SHELL_RX_BUF_SIZE / 2; i++) {
        mc_shell_rx_push(&rx, (mc_u8)(100 + i));
    }
    TEST_ASSERT_EQUAL_UINT16(MC_SHELL_RX_BUF_SIZE,
                             mc_shell_rx_available(&rx));
    TEST_ASSERT_EQUAL_HEX8(0x20, mc_shell_rx_pop(&rx, &out) ? out : 0);
    /* Drain to the refill region, then the first refill value appears. */
    for (int i = 0; i < MC_SHELL_RX_BUF_SIZE / 2 - 1; i++) {
        mc_shell_rx_pop(&rx, &out);
    }
    TEST_ASSERT_EQUAL_HEX8(100, mc_shell_rx_pop(&rx, &out) ? out : 0);
}

/* -------------------------------------------------------------------------- */
/* frame assembly + resync                                                    */
/* -------------------------------------------------------------------------- */

void test_assembler_emits_parsed_config(void) {
    mc_shell_t sh;
    mc_shell_rx_buf_t rx;
    mc_shell_assembler_t as;
    mc_u8 frame[64];
    mc_u16 n;
    mc_u8 levels[MODULE_CHANNEL_MAX];

    mc_shell_init(&sh);
    mc_shell_rx_init(&rx);
    mc_shell_assembler_init(&as, &rx, &sh);

    n = build_config_frame(frame, 0x00);
    push_frame(&rx, frame, n);
    mc_shell_assembler_pump(&as);

    /* CONFIG installs step 0; ticking renders step 0 (SOLID 255). "不立即开播"
     * 表现在 mc_playback 层：has_config 为 0 才全灭，有 config 后从 step 0 渲染。
     * 真正的"切换"由 STEP 帧驱动。 */
    mc_shell_tick(&sh, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(255, levels[0]);
}

void test_assembler_config_then_step_plays(void) {
    mc_shell_t sh;
    mc_shell_rx_buf_t rx;
    mc_shell_assembler_t as;
    mc_u8 frame[64];
    mc_u16 n;
    mc_u8 levels[MODULE_CHANNEL_MAX];

    mc_shell_init(&sh);
    mc_shell_rx_init(&rx);
    mc_shell_assembler_init(&as, &rx, &sh);

    n = build_config_frame(frame, 0x00);
    push_frame(&rx, frame, n);
    mc_shell_assembler_pump(&as);

    n = build_step_frame(frame, 0x00);
    push_frame(&rx, frame, n);
    mc_shell_assembler_pump(&as);

    mc_shell_tick(&sh, 10, levels);
    /* STEP applied SOLID 128 to channel 0. */
    TEST_ASSERT_EQUAL_UINT8(128, levels[0]);
}

void test_assembler_state_overrides_immediately(void) {
    mc_shell_t sh;
    mc_shell_rx_buf_t rx;
    mc_shell_assembler_t as;
    mc_u8 frame[64];
    mc_u16 n;
    mc_u8 levels[MODULE_CHANNEL_MAX];

    mc_shell_init(&sh);
    mc_shell_rx_init(&rx);
    mc_shell_assembler_init(&as, &rx, &sh);

    n = build_config_frame(frame, 0x00);
    push_frame(&rx, frame, n);
    mc_shell_assembler_pump(&as);

    n = build_step_frame(frame, 0x00);
    push_frame(&rx, frame, n);
    mc_shell_assembler_pump(&as);
    mc_shell_tick(&sh, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(128, levels[0]);

    /* STATE power=0 blacks out everything on the next tick. */
    n = build_state_frame(frame, 0x00, 0, 255);
    push_frame(&rx, frame, n);
    mc_shell_assembler_pump(&as);
    mc_shell_tick(&sh, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(0, levels[0]);
}

void test_assembler_bad_crc_frame_discarded_output_untouched(void) {
    mc_shell_t sh;
    mc_shell_rx_buf_t rx;
    mc_shell_assembler_t as;
    mc_u8 frame[64];
    mc_u16 n;
    mc_u8 levels[MODULE_CHANNEL_MAX];

    mc_shell_init(&sh);
    mc_shell_rx_init(&rx);
    mc_shell_assembler_init(&as, &rx, &sh);

    n = build_config_frame(frame, 0x00);
    push_frame(&rx, frame, n);
    mc_shell_assembler_pump(&as);

    n = build_step_frame(frame, 0x00);
    push_frame(&rx, frame, n);
    mc_shell_assembler_pump(&as);
    mc_shell_tick(&sh, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(128, levels[0]);

    /* Corrupt the CRC of a STATE frame that would turn the output off. */
    n = build_state_frame(frame, 0x00, 0, 255);
    frame[n - 1] ^= 0xFF;
    push_frame(&rx, frame, n);
    mc_shell_assembler_pump(&as);
    mc_shell_tick(&sh, 0, levels);
    /* Output must still be 128: rejected frame changes nothing. */
    TEST_ASSERT_EQUAL_UINT8(128, levels[0]);
}

void test_assembler_unknown_type_frame_discarded(void) {
    mc_shell_t sh;
    mc_shell_rx_buf_t rx;
    mc_shell_assembler_t as;
    mc_u8 buf[16];
    mc_u8 levels[MODULE_CHANNEL_MAX];

    mc_shell_init(&sh);
    mc_shell_rx_init(&rx);
    mc_shell_assembler_init(&as, &rx, &sh);

    /* [0xAA][addr][0x7E][len=0][crc] -- unknown type, valid CRC. */
    buf[0] = 0xAA;
    buf[1] = 0x00;
    buf[2] = 0x7E;
    buf[3] = 0x00;
    buf[4] = mc_crc8(&buf[1], 3);
    push_frame(&rx, buf, 5);
    mc_shell_assembler_pump(&as);

    mc_shell_tick(&sh, 10, levels);
    /* Nothing installed: still dark. */
    TEST_ASSERT_EQUAL_UINT8(0, levels[0]);
}

void test_assembler_resync_after_garbage(void) {
    mc_shell_t sh;
    mc_shell_rx_buf_t rx;
    mc_shell_assembler_t as;
    mc_u8 frame[64];
    mc_u8 garbage[8];
    mc_u16 n;
    mc_u8 levels[MODULE_CHANNEL_MAX];

    mc_shell_init(&sh);
    mc_shell_rx_init(&rx);
    mc_shell_assembler_init(&as, &rx, &sh);

    /* 先装 CONFIG（有 config 后才能播放 step）。 */
    n = build_config_frame(frame, 0x00);
    push_frame(&rx, frame, n);
    mc_shell_assembler_pump(&as);

    /* Noise bytes then a good step frame. */
    memset(garbage, 0x00, sizeof(garbage));
    push_frame(&rx, garbage, sizeof(garbage));
    n = build_step_frame(frame, 0x00);
    push_frame(&rx, frame, n);
    mc_shell_assembler_pump(&as);

    mc_shell_tick(&sh, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(128, levels[0]);
}

void test_assembler_multiple_frames_in_one_pump(void) {
    mc_shell_t sh;
    mc_shell_rx_buf_t rx;
    mc_shell_assembler_t as;
    mc_u8 f1[64], f2[64];
    mc_u16 n1, n2;
    mc_u8 levels[MODULE_CHANNEL_MAX];

    mc_shell_init(&sh);
    mc_shell_rx_init(&rx);
    mc_shell_assembler_init(&as, &rx, &sh);

    /* 前置 CONFIG：没有它 step/state 都不会生效（has_config=0）。 */
    n1 = build_config_frame(f1, 0x00);
    push_frame(&rx, f1, n1);
    mc_shell_assembler_pump(&as);

    n1 = build_step_frame(f1, 0x00);      /* SOLID 128 */
    n2 = build_state_frame(f2, 0x00, 0, 255); /* power off */
    push_frame(&rx, f1, n1);
    push_frame(&rx, f2, n2);
    mc_shell_assembler_pump(&as);

    mc_shell_tick(&sh, 10, levels);
    /* STATE arrived after STEP and wins: power off. */
    TEST_ASSERT_EQUAL_UINT8(0, levels[0]);
}

/* -------------------------------------------------------------------------- */
/* runner                                                                     */
/* -------------------------------------------------------------------------- */

int main(int argc, char **argv) {
    UNITY_BEGIN();

    RUN_TEST(test_ring_empty_and_full);
    RUN_TEST(test_ring_wrap_around);

    RUN_TEST(test_assembler_emits_parsed_config);
    RUN_TEST(test_assembler_config_then_step_plays);
    RUN_TEST(test_assembler_state_overrides_immediately);
    RUN_TEST(test_assembler_bad_crc_frame_discarded_output_untouched);
    RUN_TEST(test_assembler_unknown_type_frame_discarded);
    RUN_TEST(test_assembler_resync_after_garbage);
    RUN_TEST(test_assembler_multiple_frames_in_one_pump);

    return UNITY_END();
}
