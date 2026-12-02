// Unity tests for the module step timeline (issue #46).
//
// What CI can prove about "the module and the strips share one timeline":
//   - the step sequence follows loop_mode (once / loop / pingpong) exactly
//     like the strip side's composition_advance_group;
//   - a step switch happens on the millisecond the step expires, and the
//     leftover milliseconds carry into the next step, so a 30-minute run
//     does not drift;
//   - one advance call never emits two STEP frames (the module could not
//     render the first one in time anyway);
//   - a config that shrank under a running timeline clamps instead of
//     reading past the table.
//
// What CI cannot prove (docs/smoke-test.md 9.3): that the STEP frames
// actually reach the module on time, and that the eye sees the module and
// the strip switch together.

#include <unity.h>

#include "module_timeline.h"
#include "mc_step.h"
#include "module_protocol_gen.h"

#include <string.h>

extern "C" void setUp(void) {}
extern "C" void tearDown(void) {}

// ---- helpers -------------------------------------------------------------

// A config with `n` steps of `dur_s` seconds each, all with `loop_mode`.
// Step i turns channel 0 on with SOLID at level i+1 so the payload differs
// per step and a wrong step index is visible in the bytes.
// `n` must be <= MODULE_STEP_MAX: mc_config_t.steps is a fixed array, and
// overrunning it silently corrupts the stack instead of failing loudly.
static void build_config(mc_config_t *cfg, uint8_t n, uint16_t dur_s,
                         uint8_t loop_mode) {
    if (n > (uint8_t)MODULE_STEP_MAX) n = (uint8_t)MODULE_STEP_MAX;
    memset(cfg, 0, sizeof(*cfg));
    cfg->channel_count = 1;
    cfg->step_count = n;
    for (uint8_t i = 0; i < n; i++) {
        mc_step_t *s = &cfg->steps[i];
        s->duration_s = dur_s;
        s->loop_mode = loop_mode;
        s->module_effect_id = LED_EFF_NONE;
        s->module_param_len = 0;
        s->channels[0].effect_id = LED_EFF_SOLID;
        s->channels[0].param_len = LED_EFF_SOLID_LEN;
        s->channels[0].params[0] = (mc_u8)(i + 1);
    }
}

// Advance `total_ms` in `chunk_ms` slices, collecting every step switch.
// Returns how many switches happened (capped at `seq_cap`); `seq` receives
// the step indices. The count is 16-bit because a minute-long run can switch
// more than 255 times when the slices are short.
static uint16_t run(module_timeline_t *tl, const mc_config_t *cfg,
                    uint32_t total_ms, uint32_t chunk_ms,
                    uint8_t *seq, uint16_t seq_cap) {
    uint16_t n = 0;
    for (uint32_t t = 0; t < total_ms; t += chunk_ms) {
        uint8_t step = 0xFF;
        uint8_t switched = moduleTimelineAdvance(tl, cfg, chunk_ms, &step);
        if (switched) {
            if (n < seq_cap) seq[n] = step;
            n++;
        }
    }
    return n;
}

// ---- loop_mode routing ---------------------------------------------------

void test_timeline_loop_cycles_through_every_step(void) {
    mc_config_t cfg;
    module_timeline_t tl;
    uint8_t seq[16];

    build_config(&cfg, 3, 1, MC_LOOP_LOOP);
    moduleTimelineReset(&tl);
    moduleTimelineSeek(&tl, 0);

    // 3 steps x 1 s, driven for 5 s: 0->1, 1->2, 2->0, 0->1, 1->2
    uint16_t n = run(&tl, &cfg, 5000, 10, seq, sizeof(seq));
    TEST_ASSERT_EQUAL_UINT16(5, n);
    TEST_ASSERT_EQUAL_UINT8(1, seq[0]);
    TEST_ASSERT_EQUAL_UINT8(2, seq[1]);
    TEST_ASSERT_EQUAL_UINT8(0, seq[2]);
    TEST_ASSERT_EQUAL_UINT8(1, seq[3]);
    TEST_ASSERT_EQUAL_UINT8(2, seq[4]);
}

void test_timeline_once_holds_the_last_step(void) {
    mc_config_t cfg;
    module_timeline_t tl;
    uint8_t seq[8];

    build_config(&cfg, 3, 1, MC_LOOP_ONCE);
    moduleTimelineReset(&tl);
    moduleTimelineSeek(&tl, 0);

    // 10 s on 3 one-second steps: two switches, then nothing forever.
    uint16_t n = run(&tl, &cfg, 10000, 10, seq, sizeof(seq));
    TEST_ASSERT_EQUAL_UINT16(2, n);
    TEST_ASSERT_EQUAL_UINT8(1, seq[0]);
    TEST_ASSERT_EQUAL_UINT8(2, seq[1]);
    TEST_ASSERT_EQUAL_UINT8(2, tl.step_index);
}

void test_timeline_pingpong_bounces_at_both_ends(void) {
    mc_config_t cfg;
    module_timeline_t tl;
    uint8_t seq[16];

    build_config(&cfg, 3, 1, MC_LOOP_PINGPONG);
    moduleTimelineReset(&tl);
    moduleTimelineSeek(&tl, 0);

    // 0 -> 1 -> 2 -> 1 -> 0 -> 1 -> 2 ...
    uint16_t n = run(&tl, &cfg, 7000, 10, seq, sizeof(seq));
    TEST_ASSERT_EQUAL_UINT16(7, n);
    TEST_ASSERT_EQUAL_UINT8(1, seq[0]);
    TEST_ASSERT_EQUAL_UINT8(2, seq[1]);
    TEST_ASSERT_EQUAL_UINT8(1, seq[2]);
    TEST_ASSERT_EQUAL_UINT8(0, seq[3]);
    TEST_ASSERT_EQUAL_UINT8(1, seq[4]);
    TEST_ASSERT_EQUAL_UINT8(2, seq[5]);
    TEST_ASSERT_EQUAL_UINT8(1, seq[6]);
}

void test_timeline_single_step_never_switches(void) {
    mc_config_t cfg;
    module_timeline_t tl;
    uint8_t seq[4];

    build_config(&cfg, 1, 1, MC_LOOP_LOOP);
    moduleTimelineReset(&tl);
    moduleTimelineSeek(&tl, 0);

    uint16_t n = run(&tl, &cfg, 10000, 10, seq, sizeof(seq));
    TEST_ASSERT_EQUAL_UINT16(0, n);
    TEST_ASSERT_EQUAL_UINT8(0, tl.step_index);
}

// ---- timing / drift ------------------------------------------------------

void test_timeline_switches_on_the_exact_boundary(void) {
    mc_config_t cfg;
    module_timeline_t tl;
    uint8_t step = 0xFF;

    build_config(&cfg, 2, 1, MC_LOOP_LOOP);
    moduleTimelineReset(&tl);
    moduleTimelineSeek(&tl, 0);

    // 999 ms: still step 0. One more millisecond: switch.
    TEST_ASSERT_EQUAL_UINT8(0, moduleTimelineAdvance(&tl, &cfg, 999, &step));
    TEST_ASSERT_EQUAL_UINT8(1, moduleTimelineAdvance(&tl, &cfg, 1, &step));
    TEST_ASSERT_EQUAL_UINT8(1, step);
}

void test_timeline_leftover_carries_so_long_runs_do_not_drift(void) {
    mc_config_t cfg;
    module_timeline_t tl;
    uint8_t seq[64];

    // The protocol caps a module table at 5 steps, so the long-run test uses
    // the widest legal table and a 1 s step, driven for a full minute in 7 ms
    // slices (a deliberately ugly chunk that never divides 1000). At 5 steps
    // per loop that is 60 switches; dropping the leftover on every slice would
    // give roughly 1000/7 * ... — in any case far more than 60.
    build_config(&cfg, MODULE_STEP_MAX, 1, MC_LOOP_LOOP);
    moduleTimelineReset(&tl);
    moduleTimelineSeek(&tl, 0);

    uint16_t n = run(&tl, &cfg, 60000, 7, seq, sizeof(seq) / sizeof(seq[0]));
    // 60 000 ms / 1 000 ms = exactly 60 boundaries. The final 7 ms slice can
    // land just past the last boundary, producing at most one extra switch.
    TEST_ASSERT_TRUE(n >= 60 && n <= 61);
    // 60 switches around a 5-step loop lands back on step 0.
    TEST_ASSERT_EQUAL_UINT8(0, tl.step_index);
}

void test_timeline_one_call_emits_at_most_one_step(void) {
    mc_config_t cfg;
    module_timeline_t tl;
    uint8_t step = 0xFF;

    build_config(&cfg, 3, 1, MC_LOOP_LOOP);
    moduleTimelineReset(&tl);
    moduleTimelineSeek(&tl, 0);

    // A 5-second stall must not queue up five STEP frames: one switch, and
    // the remaining 4 s stays on the clock for later rounds.
    TEST_ASSERT_EQUAL_UINT8(1, moduleTimelineAdvance(&tl, &cfg, 5000, &step));
    TEST_ASSERT_EQUAL_UINT8(1, step);
    TEST_ASSERT_EQUAL_UINT32(4000, tl.elapsed_ms);
}

void test_timeline_duration_comes_from_the_current_step(void) {
    mc_config_t cfg;
    module_timeline_t tl;
    uint8_t step = 0xFF;

    build_config(&cfg, 2, 1, MC_LOOP_LOOP);
    cfg.steps[1].duration_s = 2;
    moduleTimelineReset(&tl);
    moduleTimelineSeek(&tl, 0);

    TEST_ASSERT_EQUAL_UINT8(1, moduleTimelineAdvance(&tl, &cfg, 1000, &step));
    TEST_ASSERT_EQUAL_UINT8(1, step);
    // Step 1 lasts 2 s, so 1.5 s in it must not switch.
    TEST_ASSERT_EQUAL_UINT8(0, moduleTimelineAdvance(&tl, &cfg, 1500, &step));
    TEST_ASSERT_EQUAL_UINT8(1, moduleTimelineAdvance(&tl, &cfg, 500, &step));
    TEST_ASSERT_EQUAL_UINT8(0, step);
}

// ---- guards --------------------------------------------------------------

void test_timeline_is_idle_until_armed(void) {
    mc_config_t cfg;
    module_timeline_t tl;
    uint8_t step = 0xFF;

    build_config(&cfg, 2, 1, MC_LOOP_LOOP);
    moduleTimelineReset(&tl);
    TEST_ASSERT_FALSE(tl.armed);
    TEST_ASSERT_EQUAL_UINT8(0, moduleTimelineAdvance(&tl, &cfg, 5000, &step));
}

void test_timeline_clamps_when_the_config_shrank(void) {
    mc_config_t cfg;
    module_timeline_t tl;
    uint8_t step = 0xFF;

    build_config(&cfg, 3, 1, MC_LOOP_LOOP);
    moduleTimelineReset(&tl);
    moduleTimelineSeek(&tl, 2);
    TEST_ASSERT_EQUAL_UINT8(2, tl.step_index);

    // Operator rewrote the config with two steps. Step 2 no longer exists.
    build_config(&cfg, 2, 1, MC_LOOP_LOOP);
    (void)moduleTimelineAdvance(&tl, &cfg, 10, &step);
    TEST_ASSERT_EQUAL_UINT8(1, tl.step_index);
}

void test_timeline_seek_restarts_the_clock(void) {
    mc_config_t cfg;
    module_timeline_t tl;
    uint8_t step = 0xFF;

    build_config(&cfg, 3, 1, MC_LOOP_LOOP);
    moduleTimelineReset(&tl);
    moduleTimelineSeek(&tl, 0);
    (void)moduleTimelineAdvance(&tl, &cfg, 900, &step);
    TEST_ASSERT_EQUAL_UINT32(900, tl.elapsed_ms);

    moduleTimelineSeek(&tl, 2);
    TEST_ASSERT_EQUAL_UINT32(0, tl.elapsed_ms);
    TEST_ASSERT_EQUAL_UINT8(2, tl.step_index);
    TEST_ASSERT_EQUAL_UINT8(1, tl.dir);
}

void test_timeline_next_step_is_a_pure_function(void) {
    uint8_t idx, dir;

    idx = 0; dir = 1;
    TEST_ASSERT_TRUE(moduleTimelineNextStep(MC_LOOP_LOOP, 3, &idx, &dir));
    TEST_ASSERT_EQUAL_UINT8(1, idx);

    idx = 2; dir = 1;
    TEST_ASSERT_FALSE(moduleTimelineNextStep(MC_LOOP_ONCE, 3, &idx, &dir));

    idx = 2; dir = 1;
    TEST_ASSERT_TRUE(moduleTimelineNextStep(MC_LOOP_PINGPONG, 3, &idx, &dir));
    TEST_ASSERT_EQUAL_UINT8(1, idx);
    TEST_ASSERT_EQUAL_UINT8(0xFF, dir);   // -1 as uint8

    // Degenerate tables must not divide by zero or spin. A single-step table
    // has no next step at all, so it reports "hold" rather than "switch to
    // the same step" (which would resend STEP every step duration).
    idx = 0; dir = 1;
    TEST_ASSERT_FALSE(moduleTimelineNextStep(MC_LOOP_LOOP, 1, &idx, &dir));
    idx = 0; dir = 1;
    TEST_ASSERT_FALSE(moduleTimelineNextStep(MC_LOOP_LOOP, 0, &idx, &dir));
}

// ---- runner --------------------------------------------------------------

int main(int, char **) {
    UNITY_BEGIN();

    RUN_TEST(test_timeline_loop_cycles_through_every_step);
    RUN_TEST(test_timeline_once_holds_the_last_step);
    RUN_TEST(test_timeline_pingpong_bounces_at_both_ends);
    RUN_TEST(test_timeline_single_step_never_switches);
    RUN_TEST(test_timeline_switches_on_the_exact_boundary);
    RUN_TEST(test_timeline_leftover_carries_so_long_runs_do_not_drift);
    RUN_TEST(test_timeline_one_call_emits_at_most_one_step);
    RUN_TEST(test_timeline_duration_comes_from_the_current_step);
    RUN_TEST(test_timeline_is_idle_until_armed);
    RUN_TEST(test_timeline_clamps_when_the_config_shrank);
    RUN_TEST(test_timeline_seek_restarts_the_clock);
    RUN_TEST(test_timeline_next_step_is_a_pure_function);

    return UNITY_END();
}
