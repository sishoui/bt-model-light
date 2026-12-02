// Unity tests for the host-side module playback driver (issue #46).
//
// What CI can prove:
//   - STEP is emitted on the step boundary only, never once per frame
//     (a per-frame STEP would restart the module's crossfade forever —
//     visible as flicker, invisible to a bytes-in-buffer test);
//   - a config change is followed by CONFIG and an immediate STEP, because
//     the module does not start playing on CONFIG alone (§13.3);
//   - master brightness/power changes emit STATE frames only — never a
//     CONFIG resend, which is what makes the slider feel smooth (§6);
//   - a pin that just became a module line starts at step 0;
//   - a strip pin receives nothing at all.
//
// What CI cannot prove (docs/smoke-test.md 9.3): that the module and the
// strips visibly switch on the same beat.

#include <unity.h>

#include "module_playback.h"
#include "module_config.h"
#include "module_link.h"
#include "module_timeline.h"
#include "mc_frame.h"
#include "mc_step.h"
#include "mc_types.h"
#include "module_protocol_gen.h"

#include <string.h>

// Native-only hooks.
void moduleLinkTestReset(void);
void moduleLinkTestSetBusy(bool busy);
uint16_t moduleLinkTestTakeBytes(uint8_t pin, uint8_t *out, uint16_t cap);
uint16_t moduleLinkTestByteCount(uint8_t pin);
void moduleConfigPersistTestReset(bool saveResult);

extern "C" void setUp(void) {}
extern "C" void tearDown(void) {}

// ---- helpers -------------------------------------------------------------

// One CONFIG payload with `n` steps of `dur_s` seconds. Every step is SOLID
// on channel 0 with a distinct level so a wrong step is visible in the bytes.
static uint8_t build_payload(uint8_t *out, uint8_t n, uint16_t dur_s,
                             uint8_t loop_mode) {
    mc_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.channel_count = 1;
    cfg.step_count = n;
    for (uint8_t i = 0; i < n; i++) {
        mc_step_t *s = &cfg.steps[i];
        s->duration_s = dur_s;
        s->loop_mode = loop_mode;
        s->module_effect_id = LED_EFF_NONE;
        s->module_param_len = 0;
        s->channels[0].effect_id = LED_EFF_SOLID;
        s->channels[0].param_len = LED_EFF_SOLID_LEN;
        s->channels[0].params[0] = (mc_u8)(i + 1);
    }
    return (uint8_t)mc_config_encode(&cfg, out);
}

static void reset_world(uint8_t mask) {
    moduleLinkInit();
    moduleLinkTestReset();
    moduleLinkSetPinMask(mask);
    moduleConfigReset();
    moduleConfigPersistTestReset(true);
    modulePlaybackInit();
}

static void write_config(uint8_t pin, uint8_t *payload, uint8_t len) {
    TEST_ASSERT_EQUAL(MC_OK, moduleConfigWrite(pin, true, payload, len, 0));
}

// The stub records bytes but does not consume them: TakeBytes always returns
// the whole stream from the beginning. Tests that measure "what happened
// after this point" therefore clear the stream explicitly.
static void clear_stream(void) {
    moduleLinkTestReset();
}

// Drain and parse everything the stub collected for `pin`. Returns the number
// of frames; fills `types[]` with the frame type of each.
static uint8_t take_frames(uint8_t pin, uint8_t *types, uint8_t cap) {
    uint8_t bytes[2048];
    uint16_t n = moduleLinkTestTakeBytes(pin, bytes, sizeof(bytes));
    uint16_t off = 0;
    uint8_t count = 0;
    while (off < n) {
        mc_u8 addr, type, plen;
        const mc_u8 *pl;
        mc_u16 consumed;
        mc_result_t r = mc_frame_parse(bytes + off, (mc_u16)(n - off),
                                       &addr, &type, &pl, &plen, &consumed);
        if (r != MC_OK) break;
        if (count < cap) types[count] = type;
        count++;
        off = (uint16_t)(off + consumed);
    }
    return count;
}

// Count frames of `type` in the stub stream for `pin` (consumes the stream).
static uint8_t count_frames(uint8_t pin, uint8_t type) {
    uint8_t types[64];
    uint8_t n = take_frames(pin, types, sizeof(types));
    uint8_t c = 0;
    for (uint8_t i = 0; i < n; i++) {
        if (types[i] == type) c++;
    }
    return c;
}

// ---- config handling -----------------------------------------------------

void test_config_change_emits_config_then_one_step(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 2, 5, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);

    // First tick: module_config queues CONFIG, playback sees a new config and
    // sends STEP 0. One link frame per pump round, so pump a few times.
    for (uint8_t i = 0; i < 4; i++) {
        moduleConfigPollForward();
        modulePlaybackTick(10);
        moduleLinkPump();
    }

    TEST_ASSERT_EQUAL_UINT8(1, count_frames(0, MODULE_FRAME_CONFIG));
    TEST_ASSERT_EQUAL_UINT8(1, count_frames(0, MODULE_FRAME_STEP));
}

void test_step_is_sent_on_the_boundary_not_every_tick(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 2, 1, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);
    for (uint8_t i = 0; i < 4; i++) {
        moduleConfigPollForward();
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    clear_stream();   // the stub does not consume; start measuring here

    // 90 ticks of 10 ms = 900 ms: still inside the 1 s step, so no STEP.
    for (uint8_t i = 0; i < 90; i++) {
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    TEST_ASSERT_EQUAL_UINT8(0, count_frames(0, MODULE_FRAME_STEP));

    // Cross the boundary: exactly one STEP.
    for (uint8_t i = 0; i < 20; i++) {
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    TEST_ASSERT_EQUAL_UINT8(1, count_frames(0, MODULE_FRAME_STEP));
}

// ---- STATE-only brightness changes --------------------------------------

void test_brightness_change_sends_state_only(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 2, 5, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);
    for (uint8_t i = 0; i < 4; i++) {
        moduleConfigPollForward();
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    clear_stream();

    // Drag the brightness slider: many changes, one STATE per change, and
    // crucially zero CONFIG frames (a CONFIG resend is what makes it stutter).
    for (uint8_t v = 0; v < 10; v++) {
        modulePlaybackForwardState(1, (uint8_t)(10 + v * 10));
        moduleLinkPump();
    }

    // Same-pin same-type pending STATE frames are collapsed by the link
    // queue, so at least one STATE survives; what matters is that no CONFIG
    // is resent.
    TEST_ASSERT_TRUE(count_frames(0, MODULE_FRAME_STATE) >= 1);
    TEST_ASSERT_EQUAL_UINT8(0, count_frames(0, MODULE_FRAME_CONFIG));
    TEST_ASSERT_EQUAL_UINT8(0, count_frames(0, MODULE_FRAME_STEP));
}

void test_power_off_is_carried_in_the_state_frame(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 1, 5, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);
    for (uint8_t i = 0; i < 4; i++) {
        moduleConfigPollForward();
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    clear_stream();

    modulePlaybackForwardState(0, 200);
    moduleLinkPump();

    uint8_t bytes[64];
    uint16_t n = moduleLinkTestTakeBytes(0, bytes, sizeof(bytes));
    TEST_ASSERT_TRUE(n >= 7);
    mc_u8 addr, type, plen;
    const mc_u8 *pl;
    mc_u16 consumed;
    TEST_ASSERT_EQUAL(MC_OK, mc_frame_parse(bytes, n, &addr, &type, &pl,
                                            &plen, &consumed));
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_STATE, type);
    TEST_ASSERT_EQUAL_UINT8(2, plen);
    TEST_ASSERT_EQUAL_UINT8(0, pl[0]);     // power off
    TEST_ASSERT_EQUAL_UINT8(200, pl[1]);   // brightness preserved
}

// ---- pin ownership -------------------------------------------------------

void test_strip_pin_receives_nothing(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 2, 1, MC_LOOP_LOOP);

    reset_world(0x00);   // no module pins at all
    // A write on a strip pin is rejected by module_config; nothing to forward.
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, moduleConfigWrite(0, false, payload, len, 0));

    for (uint8_t i = 0; i < 100; i++) {
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));
}

void test_new_module_pin_starts_at_step_zero(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 3, 5, MC_LOOP_LOOP);

    reset_world(0x00);
    // Config is written while the pin is a strip? No: it has to be a module
    // pin for the write. So: promote the pin first, then write.
    moduleLinkSetPinMask((uint8_t)(1u << 2));
    write_config(2, payload, len);
    modulePlaybackPinAppeared(2);

    for (uint8_t i = 0; i < 6; i++) {
        moduleConfigPollForward();
        modulePlaybackTick(10);
        moduleLinkPump();
    }

    TEST_ASSERT_EQUAL_UINT8(0, modulePlaybackStep(2));
    TEST_ASSERT_EQUAL_UINT8(1, count_frames(2, MODULE_FRAME_CONFIG));
    TEST_ASSERT_EQUAL_UINT8(1, count_frames(2, MODULE_FRAME_STEP));
}

void test_pin_removed_stops_advancing(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 2, 1, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 1));
    write_config(1, payload, len);
    modulePlaybackPinAppeared(1);
    for (uint8_t i = 0; i < 4; i++) {
        moduleConfigPollForward();
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    clear_stream();

    modulePlaybackPinRemoved(1);
    moduleLinkSetPinMask(0x00);
    for (uint8_t i = 0; i < 200; i++) {
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(1));
}

// ---- seek ----------------------------------------------------------------

void test_seek_request_is_honoured_on_the_next_tick(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 3, 5, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);
    clear_stream();

    // The BLE callback only registers the request; the frame task performs it.
    modulePlaybackRequestSeek(0, 2);
    TEST_ASSERT_EQUAL_UINT8(0, moduleLinkTestByteCount(0));   // nothing yet
    modulePlaybackTick(10);
    moduleLinkPump();

    uint8_t bytes[64];
    uint16_t n = moduleLinkTestTakeBytes(0, bytes, sizeof(bytes));
    TEST_ASSERT_TRUE(n >= 8);
    mc_u8 addr, type, plen;
    const mc_u8 *pl;
    mc_u16 consumed;
    TEST_ASSERT_EQUAL(MC_OK, mc_frame_parse(bytes, n, &addr, &type, &pl,
                                            &plen, &consumed));
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_STEP, type);
    TEST_ASSERT_EQUAL_UINT8(2, pl[0]);   // step index
    TEST_ASSERT_EQUAL_UINT8(2, modulePlaybackStep(0));
}

void test_seek_clamps_out_of_range_step(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 2, 5, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);

    modulePlaybackRequestSeek(0, 9);
    modulePlaybackTick(10);
    TEST_ASSERT_EQUAL_UINT8(0, modulePlaybackStep(0));
}

void test_seek_is_dropped_when_the_pin_becomes_a_strip(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 3, 5, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);
    modulePlaybackTick(10);          // settle: config loaded, step 0 sent
    moduleLinkPump();
    clear_stream();

    // A seek arrives, then the pin is switched back to a strip before the
    // frame task can honour it. The stale request must not fire later.
    modulePlaybackRequestSeek(0, 2);
    moduleLinkSetPinMask(0x00);
    modulePlaybackTick(10);
    modulePlaybackTick(10);
    moduleLinkPump();
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));
}

// ---- runner --------------------------------------------------------------

int main(int, char **) {
    UNITY_BEGIN();

    RUN_TEST(test_config_change_emits_config_then_one_step);
    RUN_TEST(test_step_is_sent_on_the_boundary_not_every_tick);
    RUN_TEST(test_brightness_change_sends_state_only);
    RUN_TEST(test_power_off_is_carried_in_the_state_frame);
    RUN_TEST(test_strip_pin_receives_nothing);
    RUN_TEST(test_new_module_pin_starts_at_step_zero);
    RUN_TEST(test_pin_removed_stops_advancing);
    RUN_TEST(test_seek_request_is_honoured_on_the_next_tick);
    RUN_TEST(test_seek_clamps_out_of_range_step);
    RUN_TEST(test_seek_is_dropped_when_the_pin_becomes_a_strip);

    return UNITY_END();
}
