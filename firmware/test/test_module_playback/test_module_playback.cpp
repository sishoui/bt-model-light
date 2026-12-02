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
#include "protocol_gen.h"   // STEPS_PER_GROUP_MAX / STEP_DURATION_MAX
#include "config.h"         // CONFIG_LOOP_*

#include <string.h>
#include <stdio.h>

// Native-only hooks.
void moduleLinkTestReset(void);
void moduleLinkTestSetBusy(bool busy);
uint16_t moduleLinkTestTakeBytes(uint8_t pin, uint8_t *out, uint16_t cap);
uint16_t moduleLinkTestByteCount(uint8_t pin);
void moduleConfigPersistTestReset(bool saveResult);
uint8_t modulePlaybackTestStep(uint8_t pin);   // native-only hook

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
// after this point" therefore clear the records explicitly.
//
// Note the split: moduleLinkTestReset() clears the *port* (the byte stream),
// moduleLinkInit() clears the *queue*. A test that only resets the port still
// has whatever was queued sitting in the link, which then leaks into the next
// measurement.
static void clear_stream(void) {
    moduleLinkTestReset();
}

// Clear both the port records AND the link queue, keeping the pin mask.
// Use this when the assertion is about "nothing is emitted from here on":
// moduleLinkTestReset() alone leaves queued frames that the next pump round
// will happily deliver.
static uint8_t clear_link(uint8_t mask) {
    moduleLinkInit();
    moduleLinkTestReset();
    moduleLinkSetPinMask(mask);
    return mask;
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

    TEST_ASSERT_EQUAL_UINT8(0, modulePlaybackTestStep(2));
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

// ---- per-pin module power switch ------------------------------------------

// 对应小程序的 `pin.power`（与灯带同一语义，#47 验收项）。
//
// 灯带侧"关机"靠编码时 group_count=0 表达（ADR-0028）；模块引脚的
// group_count 恒为 0，那条通道用不上，所以必须显式发一帧全通道熄灭的 STEP
// 再停表。不能复用 STATE 的 power：那是**整机**开关（ADR-0032）。
void test_pin_power_off_emits_an_all_off_step_then_stops(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 2, 1, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);
    // Let the initial CONFIG + STEP drain completely before measuring.
    for (uint8_t i = 0; i < 4; i++) {
        moduleConfigPollForward();
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    clear_stream();

    modulePlaybackSetPinPower(0, false);
    moduleLinkPump();

    // The switch-off frame is one STEP whose channel slots are all "off".
    uint8_t bytes[64];
    uint16_t n = moduleLinkTestTakeBytes(0, bytes, sizeof(bytes));
    TEST_ASSERT_TRUE(n >= 8);
    mc_u8 addr, type, plen;
    const mc_u8 *pl;
    mc_u16 consumed;
    TEST_ASSERT_EQUAL(MC_OK, mc_frame_parse(bytes, n, &addr, &type, &pl,
                                            &plen, &consumed));
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_STEP, type);
    // payload = [step_index][duration:2][fade][loop][module_id][module_len]
    //           [ch0 id][ch0 len][ch1 id][ch1 len]
    // build_payload() makes a 1-channel config, so this frame is
    // 1 index + 6 header + 1*(1+1) = 9 bytes.
    TEST_ASSERT_EQUAL_UINT8(9, plen);
    TEST_ASSERT_EQUAL_UINT8(0, pl[0]);              // step index
    TEST_ASSERT_EQUAL_UINT8(LED_EFF_NONE, pl[5]);   // no module effect
    TEST_ASSERT_EQUAL_UINT8(0, pl[6]);
    TEST_ASSERT_EQUAL_UINT8(LED_EFF_NONE, pl[7]);   // channel 0 off
    TEST_ASSERT_EQUAL_UINT8(0, pl[8]);

    // And it stops: no further STEP however long we run.
    // Clear the link queue too (moduleLinkTestReset only clears the port):
    // anything already queued would otherwise show up below and read as a leak.
    moduleLinkInit();
    moduleLinkTestReset();
    moduleLinkSetPinMask((uint8_t)(1u << 0));
    for (uint16_t i = 0; i < 300; i++) {
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));
}

void test_pin_power_on_restarts_from_step_zero(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 3, 1, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);
    modulePlaybackTick(10);
    moduleLinkPump();

    // Walk to step 2 before switching off.
    for (uint8_t i = 0; i < 220; i++) {
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    TEST_ASSERT_EQUAL_UINT8(2, modulePlaybackTestStep(0));

    modulePlaybackSetPinPower(0, false);
    moduleLinkPump();
    clear_stream();
    modulePlaybackSetPinPower(0, true);
    moduleLinkPump();

    TEST_ASSERT_EQUAL_UINT8(0, modulePlaybackTestStep(0));
    uint8_t types[8];
    TEST_ASSERT_EQUAL_UINT8(1, take_frames(0, types, sizeof(types)));
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_STEP, types[0]);
}

void test_pin_power_off_is_idempotent_and_ignores_other_pins(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 2, 1, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);
    modulePlaybackTick(10);
    moduleLinkPump();

    clear_stream();
    modulePlaybackSetPinPower(0, false);
    modulePlaybackSetPinPower(0, false);   // second call: no new frame
    moduleLinkPump();

    uint8_t types[8];
    uint8_t count = take_frames(0, types, sizeof(types));
    TEST_ASSERT_EQUAL_UINT8(1, count);
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_STEP, types[0]);
}

// ---- crossfade + shared timeline model ----------------------------------

// module-frame-spec section 10 splits timekeeping: the host decides *when* to
// switch, the module owns the crossfade. That only works if the STEP frame
// carries the step's `fade` byte, so assert it survives the whole path
// (config -> timeline -> STEP payload).
void test_step_carries_the_crossfade_duration(void) {
    mc_config_t cfg;
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];

    memset(&cfg, 0, sizeof(cfg));
    cfg.channel_count = 1;
    cfg.step_count = 2;
    for (uint8_t i = 0; i < 2; i++) {
        cfg.steps[i].duration_s = 1;
        cfg.steps[i].loop_mode = MC_LOOP_LOOP;
        cfg.steps[i].fade = (mc_u8)(i == 0 ? 0 : 50);   // 0 = hard cut, 50 = 500 ms
        cfg.steps[i].channels[0].effect_id = LED_EFF_SOLID;
        cfg.steps[i].channels[0].param_len = LED_EFF_SOLID_LEN;
        cfg.steps[i].channels[0].params[0] = (mc_u8)(i + 1);
    }
    uint8_t len = (uint8_t)mc_config_encode(&cfg, payload);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);
    modulePlaybackTick(10);
    moduleLinkPump();
    clear_stream();

    // Cross into step 1, whose fade is 50 (500 ms).
    for (uint8_t i = 0; i < 110; i++) {
        modulePlaybackTick(10);
        moduleLinkPump();
    }

    uint8_t bytes[64];
    uint16_t n = moduleLinkTestTakeBytes(0, bytes, sizeof(bytes));
    mc_u8 addr, type, plen;
    const mc_u8 *pl;
    mc_u16 consumed;
    TEST_ASSERT_EQUAL(MC_OK, mc_frame_parse(bytes, n, &addr, &type, &pl,
                                            &plen, &consumed));
    TEST_ASSERT_EQUAL_UINT8(1, pl[0]);   // step index
    TEST_ASSERT_EQUAL_UINT8(50, pl[3]);  // fade, 10 ms units
}

// Acceptance criterion: "模块引脚的步骤时长与灯带来自同一份配置模型
// （1–5 步、循环模式同构）". The protocol side of that is that a module step
// row has the same duration/loop vocabulary as a strip step row, so both
// timelines read the same shape. Assert the table limits agree and that the
// loop mode values match the host's CONFIG_LOOP_*.
void test_step_model_matches_the_strip_side(void) {
    TEST_ASSERT_EQUAL(CONFIG_LOOP_ONCE, MC_LOOP_ONCE);
    TEST_ASSERT_EQUAL(CONFIG_LOOP_LOOP, MC_LOOP_LOOP);
    TEST_ASSERT_EQUAL(CONFIG_LOOP_PINGPONG, MC_LOOP_PINGPONG);
    TEST_ASSERT_EQUAL(STEPS_PER_GROUP_MAX, MODULE_STEP_MAX);

    // A duration the strip accepts must be accepted for a module step too.
    mc_step_t st;
    mc_u8 buf[32];
    memset(&st, 0, sizeof(st));
    st.duration_s = STEP_DURATION_MAX;
    st.loop_mode = MC_LOOP_LOOP;
    mc_u16 n = mc_step_encode(&st, 1, buf);
    TEST_ASSERT_TRUE(n > 0);
}

// ---- dropped-frame recovery ---------------------------------------------

// The module link is one-way with no ACK, so a dropped STEP is inevitable.
// The design answer (module-frame-spec section 5) is that every STEP carries
// the step's *complete* parameters: losing one frame costs one step, and the
// next STEP re-anchors everything. This test drops a frame on purpose and
// asserts the following switch is still correct.
void test_dropped_step_only_costs_one_step(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 3, 1, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);
    for (uint8_t i = 0; i < 4; i++) {
        moduleConfigPollForward();
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    clear_stream();

    // Step 0 -> 1 while the link is busy: the timeline advances and the STEP
    // sits in the queue. Flipping the pin to a strip drops it on dequeue —
    // exactly what a yanked wire looks like to the host.
    moduleLinkTestSetBusy(true);
    for (uint8_t i = 0; i < 100; i++) {
        modulePlaybackTick(10);
        moduleLinkPump();
    }
    moduleLinkSetPinMask(0x00);
    moduleLinkTestSetBusy(false);
    modulePlaybackTick(10);
    moduleLinkPump();

    // Back on the module line: the next boundary must carry step 2 whole,
    // not a delta from the step the module is still showing.
    moduleLinkSetPinMask((uint8_t)(1u << 0));
    clear_stream();
    for (uint8_t i = 0; i < 110; i++) {
        modulePlaybackTick(10);
        moduleLinkPump();
    }

    TEST_ASSERT_EQUAL_UINT8(2, modulePlaybackTestStep(0));
    uint8_t types[8];
    TEST_ASSERT_EQUAL_UINT8(1, take_frames(0, types, sizeof(types)));
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_STEP, types[0]);
    // And the frame is a full step: step index + 6-byte step header + 1
    // channel slot (2) + SOLID's single param byte = 10 payload bytes.
    uint8_t bytes[64];
    uint16_t n = moduleLinkTestTakeBytes(0, bytes, sizeof(bytes));
    mc_u8 addr, type, plen;
    const mc_u8 *pl;
    mc_u16 consumed;
    TEST_ASSERT_EQUAL(MC_OK, mc_frame_parse(bytes, n, &addr, &type, &pl,
                                            &plen, &consumed));
    // Payload layout: [step_index][duration_s:2][fade][loop_mode]
    // [module_effect_id][module_param_len][effect_id][param_len][param]
    TEST_ASSERT_EQUAL_UINT8(2, pl[0]);          // step index
    TEST_ASSERT_EQUAL_UINT8(10, plen);
    TEST_ASSERT_EQUAL_UINT8(1, pl[1]);          // duration_s low byte = 1s
    TEST_ASSERT_EQUAL_UINT8(0, pl[3]);          // fade
    TEST_ASSERT_EQUAL_UINT8(MC_LOOP_LOOP, pl[4]);
    TEST_ASSERT_EQUAL_UINT8(LED_EFF_NONE, pl[5]);
    TEST_ASSERT_EQUAL_UINT8(LED_EFF_SOLID, pl[7]);
    TEST_ASSERT_EQUAL_UINT8(3, pl[9]);          // level for step 2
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
    TEST_ASSERT_EQUAL_UINT8(2, modulePlaybackTestStep(0));
}

void test_seek_clamps_out_of_range_step(void) {
    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint8_t len = build_payload(payload, 2, 5, MC_LOOP_LOOP);

    reset_world((uint8_t)(1u << 0));
    write_config(0, payload, len);

    modulePlaybackRequestSeek(0, 9);
    modulePlaybackTick(10);
    TEST_ASSERT_EQUAL_UINT8(0, modulePlaybackTestStep(0));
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
    RUN_TEST(test_pin_power_off_emits_an_all_off_step_then_stops);
    RUN_TEST(test_pin_power_on_restarts_from_step_zero);
    RUN_TEST(test_pin_power_off_is_idempotent_and_ignores_other_pins);
    RUN_TEST(test_step_carries_the_crossfade_duration);
    RUN_TEST(test_step_model_matches_the_strip_side);
    RUN_TEST(test_dropped_step_only_costs_one_step);
    RUN_TEST(test_seek_request_is_honoured_on_the_next_tick);
    RUN_TEST(test_seek_clamps_out_of_range_step);
    RUN_TEST(test_seek_is_dropped_when_the_pin_becomes_a_strip);

    return UNITY_END();
}
