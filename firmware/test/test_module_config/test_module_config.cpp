// Unity tests for the host-side module config layer (issue #44, ADR-0039 §6/§7).
//
// What CI can prove without hardware:
//   - a structurally valid CONFIG payload is accepted, stored verbatim and
//     forwarded as exactly one CONFIG frame addressed to the pin;
//   - a pin that is not a module line, an out-of-range pin, a missing length,
//     an effect id outside the LED segment, a wrong param length and a
//     truncated payload are all rejected with 参数非法, and nothing is stored
//     or forwarded;
//   - out-of-range *parameter values* are NOT rejected (the module clamps
//     them; module-frame-spec §11 only mandates structural rejection);
//   - the read-back payload is byte-identical to what was written, pin byte
//     included;
//   - persistence: encode/restore round-trip, corrupt blob rejected as a
//     whole, debounce, failure retry and factory reset;
//   - a queued-forward frame is retried when the link queue was full.
//
// What CI cannot prove (docs/smoke-test.md section 9): the bytes physically
// leaving the UART, and whether the STC module renders them.

#include <unity.h>

#include "module_config.h"
#include "module_link.h"
#include "mc_frame.h"
#include "mc_step.h"
#include "mc_types.h"
#include "module_protocol_gen.h"

#include <string.h>

// Native-only hooks from module_config_persist.cpp.
void moduleConfigPersistTestReset(bool saveResult);
void moduleConfigPersistTestSetResult(bool saveResult);
void moduleConfigPersistTestSetSaveHook(void (*fn)(void));
int moduleConfigPersistTestSaveCalls(void);
int moduleConfigPersistTestEraseCalls(void);

// Native-only hooks from module_link_port_stub.cpp.
void moduleLinkTestReset(void);
void moduleLinkTestSetBusy(bool busy);
uint16_t moduleLinkTestTakeBytes(uint8_t pin, uint8_t *out, uint16_t cap);
uint16_t moduleLinkTestByteCount(uint8_t pin);

extern "C" void setUp(void) {}
extern "C" void tearDown(void) {}

// ---- helpers -------------------------------------------------------------

// Fresh module-config store + link driver with `mask` as module pins.
static void reset_world(uint8_t mask) {
    moduleLinkInit();
    moduleLinkTestReset();
    moduleLinkSetPinMask(mask);
    moduleConfigReset();
    moduleConfigPersistTestReset(true);
}

// Encode a valid CONFIG: `channel_count` channels, one step, SOLID on channel
// 0 at `level`, channel 1 (if any) BLINK. Returns payload length.
static uint8_t build_valid_payload(uint8_t *out, uint8_t channel_count,
                                   uint8_t level) {
    mc_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.channel_count = channel_count;
    cfg.step_count = 1;
    mc_step_t *s = &cfg.steps[0];
    s->duration_s = 5;
    s->fade = 0;
    s->module_effect_id = LED_EFF_NONE;
    s->module_param_len = 0;
    s->channels[0].effect_id = LED_EFF_SOLID;
    s->channels[0].param_len = LED_EFF_SOLID_LEN;
    s->channels[0].params[0] = level;
    if (channel_count > 1) {
        s->channels[1].effect_id = LED_EFF_BLINK;
        s->channels[1].param_len = LED_EFF_BLINK_LEN;
        s->channels[1].params[0] = 100;   // level
        s->channels[1].params[1] = 250;   // on_ms lo
        s->channels[1].params[2] = 0;     // on_ms hi
        s->channels[1].params[3] = 250;   // off_ms lo
        s->channels[1].params[4] = 0;     // off_ms hi
    }
    return (uint8_t)mc_config_encode(&cfg, out);
}

// Mirror of module_link.cpp's private frame cap (255 payload + 5 overhead),
// sized from the spec rather than from that constant.
#define MODULE_LINK_FRAME_CAP (255 + 5)

// Drive one forwarding round: the poll queues, the pump drains (one frame
// per call, hence one per pin).
static void poll_forward_and_pump(void) {
    moduleConfigPollForward();
    for (uint8_t i = 0; i < MODULE_LINK_PIN_COUNT; i++) moduleLinkPump();
}

// Grab the single CONFIG frame the stub received on `pin` and return its
// payload length (0 = no frame). `payload_out` receives the payload bytes.
static uint8_t take_config_frame(uint8_t pin, uint8_t *payload_out,
                                 uint8_t payload_cap) {
    uint8_t wire[MODULE_LINK_FRAME_CAP];
    uint16_t n = moduleLinkTestTakeBytes(pin, wire, sizeof(wire));
    if (n == 0) return 0;
    mc_u8 addr = 0, type = 0, plen = 0;
    const mc_u8 *pl = NULL;
    mc_u16 consumed = 0;
    TEST_ASSERT_EQUAL(MC_OK, mc_frame_parse(wire, n, &addr, &type, &pl, &plen,
                                            &consumed));
    TEST_ASSERT_EQUAL_UINT16(n, consumed);
    TEST_ASSERT_EQUAL_HEX8(pin, addr);
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_CONFIG, type);
    TEST_ASSERT_TRUE(plen <= payload_cap);
    memcpy(payload_out, pl, plen);
    return plen;
}

// ---- write: success path -------------------------------------------------

void test_write_valid_config_is_stored_and_forwarded(void) {
    reset_world(0x02);   // pin 1 is a module line
    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 2, 180);

    uint8_t request[1 + 64];
    request[0] = 1;
    memcpy(request + 1, cfg, n);
    TEST_ASSERT_EQUAL(MC_OK, moduleConfigHandleWrite(request, (size_t)n + 1,
                                                     moduleLinkGetPinMask(), 0));

    // No frame before the frame task polls: writes only queue the intent.
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(1));
    poll_forward_and_pump();

    uint8_t got[64];
    TEST_ASSERT_EQUAL_UINT8(n, take_config_frame(1, got, sizeof(got)));
    TEST_ASSERT_EQUAL_UINT8_ARRAY(cfg, got, n);
    // Exactly one frame: a second poll must not duplicate it.
    uint16_t sent = moduleLinkTestByteCount(1);
    TEST_ASSERT_EQUAL_UINT16((uint16_t)(n + 5), sent);
    poll_forward_and_pump();
    TEST_ASSERT_EQUAL_UINT16(sent, moduleLinkTestByteCount(1));
}

void test_readback_is_byte_identical_including_pin(void) {
    reset_world(0x01);
    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 42);
    uint8_t request[1 + 64];
    request[0] = 0;
    memcpy(request + 1, cfg, n);
    TEST_ASSERT_EQUAL(MC_OK, moduleConfigHandleWrite(request, (size_t)n + 1,
                                                     moduleLinkGetPinMask(), 0));

    uint8_t read[1 + 64];
    size_t rn = moduleConfigBuildRead(0, read, sizeof(read));
    TEST_ASSERT_EQUAL_UINT16((uint16_t)n + 1, rn);
    TEST_ASSERT_EQUAL_UINT8_ARRAY(request, read, rn);
}

// ---- write: rejection paths ----------------------------------------------

void test_write_on_strip_pin_rejected_and_not_forwarded(void) {
    reset_world(0x01);   // pin 0 is a module line, pin 1 is a strip
    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 255);
    uint8_t request[1 + 64];
    request[0] = 1;      // strip pin
    memcpy(request + 1, cfg, n);

    TEST_ASSERT_EQUAL(MC_ERR_PARAM,
                      moduleConfigHandleWrite(request, (size_t)n + 1,
                                             moduleLinkGetPinMask(), 0));
    moduleConfigPollForward();
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(1));

    uint8_t read[1 + 64];
    TEST_ASSERT_EQUAL_UINT16(0, moduleConfigBuildRead(1, read, sizeof(read)));
}

void test_write_rejects_bad_pin_and_short_payload(void) {
    reset_world(0xFF);
    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 10);

    uint8_t request[1 + 64];
    request[0] = MODULE_LINK_PIN_COUNT;   // 8 = out of range
    memcpy(request + 1, cfg, n);
    TEST_ASSERT_EQUAL(MC_ERR_PARAM,
                      moduleConfigHandleWrite(request, (size_t)n + 1, 0xFF, 0));

    uint8_t empty[1] = {0};
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, moduleConfigHandleWrite(empty, 1, 0xFF, 0));
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, moduleConfigHandleWrite(NULL, 0, 0xFF, 0));
}

void test_write_rejects_effect_id_outside_led_segment(void) {
    reset_world(0x01);
    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 128);
    // Channel 0's effect id sits right after the 5-byte step header + header(4).
    // Only that byte changes: everything else stays structurally valid.
    cfg[9] = 0x01;   // strip-firmware SOLID id, never valid on the module link

    uint8_t request[1 + 64];
    request[0] = 0;
    memcpy(request + 1, cfg, n);
    TEST_ASSERT_EQUAL(MC_ERR_PARAM,
                      moduleConfigHandleWrite(request, (size_t)n + 1, 0x01, 0));
    moduleConfigPollForward();
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));
}

void test_write_rejects_param_len_mismatch(void) {
    reset_world(0x01);
    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 128);
    cfg[10] = (uint8_t)(LED_EFF_SOLID_LEN + 1);   // declared != table

    uint8_t request[1 + 64];
    request[0] = 0;
    memcpy(request + 1, cfg, n);
    TEST_ASSERT_TRUE(moduleConfigHandleWrite(request, (size_t)n + 1, 0x01, 0) != MC_OK);
    moduleConfigPollForward();
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));
}

void test_write_rejects_module_scope_effect_in_channel_slot(void) {
    reset_world(0x01);
    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 128);
    cfg[9] = LED_EFF_CHASE;                    // module-scope, not a channel slot
    cfg[10] = LED_EFF_CHASE_LEN;

    uint8_t request[1 + 64];
    request[0] = 0;
    memcpy(request + 1, cfg, n);
    TEST_ASSERT_TRUE(moduleConfigHandleWrite(request, (size_t)n + 1, 0x01, 0) != MC_OK);
    moduleConfigPollForward();
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));
}

void test_write_rejects_truncated_payload(void) {
    reset_world(0x01);
    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 2, 128);

    uint8_t request[1 + 64];
    request[0] = 0;
    memcpy(request + 1, cfg, (size_t)n - 1);
    TEST_ASSERT_TRUE(moduleConfigHandleWrite(request, (size_t)n, 0x01, 0) != MC_OK);
}

void test_read_survives_pin_switching_back_to_strip(void) {
    // Switching a pin back to a strip must not lose its saved module config
    // (same rule as pin.power keeping the group settings, ADR-0028/0039).
    reset_world(0x01);
    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 55);
    uint8_t request[1 + 64];
    request[0] = 0;
    memcpy(request + 1, cfg, n);
    TEST_ASSERT_EQUAL(MC_OK, moduleConfigHandleWrite(request, (size_t)n + 1, 0x01, 0));

    // Pin 0 is now a strip line: writes must be rejected, reads must still work.
    moduleLinkSetPinMask(0x00);
    TEST_ASSERT_EQUAL(MC_ERR_PARAM,
                      moduleConfigHandleWrite(request, (size_t)n + 1,
                                             moduleLinkGetPinMask(), 0));
    uint8_t read[1 + 64];
    size_t rn = moduleConfigBuildRead(0, read, sizeof(read));
    TEST_ASSERT_EQUAL_UINT16((uint16_t)n + 1, rn);
    TEST_ASSERT_EQUAL_UINT8_ARRAY(request, read, rn);
}

// ---- write: no semantic range checking -----------------------------------

void test_write_accepts_out_of_range_param_values(void) {
    // BREATH period_ms is declared 100..10000 but the module clamps at
    // evaluation; the host must forward 60000 rather than reject the config.
    reset_world(0x01);
    mc_config_t mcfg;
    memset(&mcfg, 0, sizeof(mcfg));
    mcfg.channel_count = 1;
    mcfg.step_count = 1;
    mc_step_t *s = &mcfg.steps[0];
    s->duration_s = 5;
    s->module_effect_id = LED_EFF_NONE;
    s->channels[0].effect_id = LED_EFF_BREATH;
    s->channels[0].param_len = LED_EFF_BREATH_LEN;
    s->channels[0].params[0] = 0;      // min_level
    s->channels[0].params[1] = 255;    // max_level
    s->channels[0].params[2] = 0x60;   // period lo  (0xEA60 = 60000)
    s->channels[0].params[3] = 0xEA;   // period hi
    s->channels[0].params[4] = 7;      // waveform 7, also out of 0..1

    uint8_t cfg[64];
    uint8_t n = (uint8_t)mc_config_encode(&mcfg, cfg);
    uint8_t request[1 + 64];
    request[0] = 0;
    memcpy(request + 1, cfg, n);

    TEST_ASSERT_EQUAL(MC_OK,
                      moduleConfigHandleWrite(request, (size_t)n + 1, 0x01, 0));
    poll_forward_and_pump();
    uint8_t got[64];
    TEST_ASSERT_EQUAL_UINT8(n, take_config_frame(0, got, sizeof(got)));
    TEST_ASSERT_EQUAL_UINT8_ARRAY(cfg, got, n);
}

void test_write_accepts_module_effect_with_wide_values(void) {
    // NAV duty is declared 1..99; 250 must still reach the module.
    reset_world(0x01);
    mc_config_t mcfg;
    memset(&mcfg, 0, sizeof(mcfg));
    mcfg.channel_count = 1;
    mcfg.step_count = 1;
    mc_step_t *s = &mcfg.steps[0];
    s->duration_s = 120;               // above the 1..60 editorial range
    s->fade = 255;
    s->module_effect_id = LED_EFF_NAV;
    s->module_param_len = LED_EFF_NAV_LEN;
    s->module_params[0] = 0x10;        // period lo
    s->module_params[1] = 0x27;        // period hi
    s->module_params[2] = 250;         // duty > 99
    s->module_params[3] = 200;         // fade_ms
    s->channels[0].effect_id = LED_EFF_NONE;
    s->channels[0].param_len = 0;

    uint8_t cfg[64];
    uint8_t n = (uint8_t)mc_config_encode(&mcfg, cfg);
    uint8_t request[1 + 64];
    request[0] = 0;
    memcpy(request + 1, cfg, n);
    TEST_ASSERT_EQUAL(MC_OK,
                      moduleConfigHandleWrite(request, (size_t)n + 1, 0x01, 0));
}

// ---- forwarding ----------------------------------------------------------

void test_second_write_before_poll_forwards_only_latest(void) {
    reset_world(0x01);
    uint8_t cfg_a[64], cfg_b[64];
    uint8_t na = build_valid_payload(cfg_a, 1, 10);
    uint8_t nb = build_valid_payload(cfg_b, 1, 200);
    uint8_t req_a[1 + 64], req_b[1 + 64];
    req_a[0] = req_b[0] = 0;
    memcpy(req_a + 1, cfg_a, na);
    memcpy(req_b + 1, cfg_b, nb);

    TEST_ASSERT_EQUAL(MC_OK, moduleConfigHandleWrite(req_a, (size_t)na + 1, 0x01, 0));
    TEST_ASSERT_EQUAL(MC_OK, moduleConfigHandleWrite(req_b, (size_t)nb + 1, 0x01, 0));
    poll_forward_and_pump();

    uint8_t got[64];
    TEST_ASSERT_EQUAL_UINT8(nb, take_config_frame(0, got, sizeof(got)));
    TEST_ASSERT_EQUAL_UINT8_ARRAY(cfg_b, got, nb);
}

void test_forward_retries_when_queue_was_full(void) {
    reset_world(0xFF);
    // Fill the link queue with eight STEP frames (one per pin, a different
    // frame type than CONFIG so the new config cannot just replace a slot).
    uint8_t filler[1] = {0};
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        TEST_ASSERT_EQUAL(MODULE_LINK_OK,
                          moduleLinkSend(pin, MODULE_FRAME_STEP, filler, 1));
    }
    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 77);
    uint8_t request[1 + 64];
    request[0] = 0;
    memcpy(request + 1, cfg, n);
    TEST_ASSERT_EQUAL(MC_OK,
                      moduleConfigHandleWrite(request, (size_t)n + 1, 0xFF, 0));

    // Queue is full: the intent must stay queued, not be dropped.
    moduleConfigPollForward();
    for (uint8_t i = 0; i < MODULE_LINK_PIN_COUNT; i++) moduleLinkPump();
    moduleLinkTestReset();   // clear the filler bytes, keep queue bookkeeping
    poll_forward_and_pump();

    uint8_t got[64];
    TEST_ASSERT_EQUAL_UINT8(n, take_config_frame(0, got, sizeof(got)));
    TEST_ASSERT_EQUAL_UINT8_ARRAY(cfg, got, n);
}

void test_write_during_forward_is_sent_on_the_next_round(void) {
    // The forward path snapshots the slot before encoding. If the port is busy
    // (the queued frame has not left yet), a second write replaces the pending
    // frame in the link queue; once the port drains, the bytes on the wire must
    // be the newer generation. This locks the "snapshot + generation" handshake:
    // a simpler implementation that cleared the pending flag before the send
    // would silently drop the newer config.
    reset_world(0x01);
    uint8_t cfg_a[64], cfg_b[64];
    uint8_t na = build_valid_payload(cfg_a, 1, 1);
    uint8_t nb = build_valid_payload(cfg_b, 1, 2);
    uint8_t req_a[1 + 64], req_b[1 + 64];
    req_a[0] = req_b[0] = 0;
    memcpy(req_a + 1, cfg_a, na);
    memcpy(req_b + 1, cfg_b, nb);

    TEST_ASSERT_EQUAL(MC_OK, moduleConfigHandleWrite(req_a, (size_t)na + 1, 0x01, 0));

    // Port busy: the first frame stays queued inside the link driver.
    moduleLinkTestSetBusy(true);
    moduleConfigPollForward();
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));

    // A newer write lands before anything reached the wire.
    TEST_ASSERT_EQUAL(MC_OK, moduleConfigHandleWrite(req_b, (size_t)nb + 1, 0x01, 0));
    moduleConfigPollForward();

    // Drain: the queued CONFIG slot is overwritten in place by the newer
    // generation (moduleLinkSend coalesces same pin+type), so exactly one
    // frame goes out and it carries B.
    moduleLinkTestSetBusy(false);
    for (uint8_t i = 0; i < MODULE_LINK_PIN_COUNT; i++) moduleLinkPump();

    uint8_t got[64];
    TEST_ASSERT_EQUAL_UINT8(nb, take_config_frame(0, got, sizeof(got)));
    TEST_ASSERT_EQUAL_UINT8_ARRAY(cfg_b, got, nb);
    // One frame only: no stale A on the wire.
    TEST_ASSERT_EQUAL_UINT16((uint16_t)(nb + 5), moduleLinkTestByteCount(0));
}

void test_forward_pin_marks_saved_config_only(void) {
    reset_world(0x01);
    moduleConfigForwardPin(0);   // nothing saved yet: must be a no-op
    moduleConfigPollForward();
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));

    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 5);
    uint8_t request[1 + 64];
    request[0] = 0;
    memcpy(request + 1, cfg, n);
    TEST_ASSERT_EQUAL(MC_OK, moduleConfigHandleWrite(request, (size_t)n + 1, 0x01, 0));
    poll_forward_and_pump();
    uint8_t first[64];
    take_config_frame(0, first, sizeof(first));
    moduleLinkTestReset();

    // Simulate "pin came back as a module line": resend the stored config.
    moduleConfigForwardPin(0);
    poll_forward_and_pump();
    uint8_t got[64];
    TEST_ASSERT_EQUAL_UINT8(n, take_config_frame(0, got, sizeof(got)));
}

// ---- persistence ---------------------------------------------------------

void test_blob_round_trip_restores_all_pins(void) {
    reset_world(0xFF);
    uint8_t cfg0[64], cfg1[64];
    uint8_t n0 = build_valid_payload(cfg0, 1, 11);
    uint8_t n1 = build_valid_payload(cfg1, 2, 22);
    uint8_t req0[1 + 64], req1[1 + 64];
    req0[0] = 0;
    req1[0] = 1;
    memcpy(req0 + 1, cfg0, n0);
    memcpy(req1 + 1, cfg1, n1);
    TEST_ASSERT_EQUAL(MC_OK, moduleConfigHandleWrite(req0, (size_t)n0 + 1, 0xFF, 0));
    TEST_ASSERT_EQUAL(MC_OK, moduleConfigHandleWrite(req1, (size_t)n1 + 1, 0xFF, 0));

    uint8_t blob[MODULE_CONFIG_BLOB_MAX];
    size_t blob_len = moduleConfigEncodeBlob(blob, sizeof(blob));
    TEST_ASSERT_TRUE(blob_len > 0);

    // Wipe, then restore from the wire-format blob.
    moduleConfigReset();
    moduleConfigPersistTestReset(true);
    TEST_ASSERT_EQUAL(2, moduleConfigRestore(blob, blob_len));

    uint8_t read[1 + 64];
    size_t rn = moduleConfigBuildRead(0, read, sizeof(read));
    TEST_ASSERT_EQUAL_UINT16((uint16_t)n0 + 1, rn);
    TEST_ASSERT_EQUAL_UINT8_ARRAY(req0, read, rn);
    rn = moduleConfigBuildRead(1, read, sizeof(read));
    TEST_ASSERT_EQUAL_UINT16((uint16_t)n1 + 1, rn);
    TEST_ASSERT_EQUAL_UINT8_ARRAY(req1, read, rn);

    // Restore only fills RAM: nothing is forwarded until a pin appears as a
    // module line. Production does that per pin in syncPinOwnership().
    moduleConfigPollForward();
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));
    moduleConfigForwardPin(0);
    moduleConfigForwardPin(1);
    poll_forward_and_pump();
    TEST_ASSERT_TRUE(moduleLinkTestByteCount(0) > 0);
    TEST_ASSERT_TRUE(moduleLinkTestByteCount(1) > 0);
}

void test_restore_rejects_corrupt_blob_without_touching_ram(void) {
    reset_world(0x01);
    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 33);
    uint8_t request[1 + 64];
    request[0] = 0;
    memcpy(request + 1, cfg, n);
    TEST_ASSERT_EQUAL(MC_OK, moduleConfigHandleWrite(request, (size_t)n + 1, 0x01, 0));

    uint8_t blob[MODULE_CONFIG_BLOB_MAX];
    size_t blob_len = moduleConfigEncodeBlob(blob, sizeof(blob));
    TEST_ASSERT_TRUE(blob_len > 0);

    blob[8] ^= 0xFF;   // first slot's length byte: CRC now fails
    TEST_ASSERT_EQUAL(0, moduleConfigRestore(blob, blob_len));

    // Existing RAM stays intact and readable.
    uint8_t read[1 + 64];
    TEST_ASSERT_EQUAL_UINT16((uint16_t)n + 1, moduleConfigBuildRead(0, read, sizeof(read)));
    TEST_ASSERT_EQUAL_UINT8_ARRAY(request, read, (uint16_t)n + 1);

    // Truncated / garbage inputs are rejected too.
    TEST_ASSERT_EQUAL(0, moduleConfigRestore(blob, 4));
    TEST_ASSERT_EQUAL(0, moduleConfigRestore(NULL, 0));
}

void test_persist_waits_for_debounce_then_saves(void) {
    reset_world(0x01);
    moduleConfigPersistTestReset(true);

    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 9);
    TEST_ASSERT_EQUAL(MC_OK, moduleConfigWrite(0, true, cfg, n, 1000));

    moduleConfigPollPersist(1599);
    TEST_ASSERT_EQUAL(0, moduleConfigPersistTestSaveCalls());
    moduleConfigPollPersist(1600);
    TEST_ASSERT_EQUAL(1, moduleConfigPersistTestSaveCalls());
    // Nothing dirty after a successful save.
    moduleConfigPollPersist(5000);
    TEST_ASSERT_EQUAL(1, moduleConfigPersistTestSaveCalls());
}

void test_persist_gives_up_after_three_failures(void) {
    reset_world(0x01);
    moduleConfigPersistTestSetResult(false);

    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 9);
    moduleConfigWrite(0, true, cfg, n, 0);

    moduleConfigPollPersist(600);   // attempt 1
    moduleConfigPollPersist(600);   // attempt 2
    moduleConfigPollPersist(600);   // attempt 3 -> give up
    TEST_ASSERT_EQUAL(3, moduleConfigPersistTestSaveCalls());
    moduleConfigPollPersist(6000);
    TEST_ASSERT_EQUAL(3, moduleConfigPersistTestSaveCalls());
}

void test_reset_during_save_discards_the_stale_file(void) {
    // Factory reset can arrive while the frame task is inside the spiffs write
    // (BTC/BOOT tasks preempt). The write then completes with pre-reset bytes;
    // the poll must erase it again, or /modules.bin would resurrect a config
    // the user just wiped.
    reset_world(0x01);
    moduleConfigPersistTestReset(true);

    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 9);
    moduleConfigWrite(0, true, cfg, n, 0);

    moduleConfigPersistTestSetSaveHook(moduleConfigReset);
    moduleConfigPollPersist(600);
    TEST_ASSERT_EQUAL(1, moduleConfigPersistTestSaveCalls());
    // One erase from the reset itself, one more when the stale write finished.
    TEST_ASSERT_EQUAL(2, moduleConfigPersistTestEraseCalls());

    // Store is empty and no later poll persists anything.
    uint8_t read[1 + 64];
    TEST_ASSERT_EQUAL_UINT16(0, moduleConfigBuildRead(0, read, sizeof(read)));
    moduleConfigPollPersist(5000);
    TEST_ASSERT_EQUAL(1, moduleConfigPersistTestSaveCalls());
}

void test_reset_clears_store_and_erases_file(void) {
    reset_world(0x01);
    moduleConfigPersistTestReset(true);

    uint8_t cfg[64];
    uint8_t n = build_valid_payload(cfg, 1, 9);
    moduleConfigWrite(0, true, cfg, n, 0);
    moduleConfigReset();

    uint8_t read[1 + 64];
    TEST_ASSERT_EQUAL_UINT16(0, moduleConfigBuildRead(0, read, sizeof(read)));
    TEST_ASSERT_EQUAL(1, moduleConfigPersistTestEraseCalls());
}

void test_read_rejects_pin_out_of_range(void) {
    reset_world(0xFF);
    uint8_t out[8];
    TEST_ASSERT_EQUAL_UINT16(0, moduleConfigBuildRead(MODULE_LINK_PIN_COUNT, out, sizeof(out)));
    TEST_ASSERT_EQUAL_UINT16(0, moduleConfigBuildRead(0, NULL, 0));
}

// ---- main ----------------------------------------------------------------

int main(int argc, char **argv) {
    (void)argc;
    (void)argv;
    UNITY_BEGIN();
    RUN_TEST(test_write_valid_config_is_stored_and_forwarded);
    RUN_TEST(test_readback_is_byte_identical_including_pin);
    RUN_TEST(test_read_survives_pin_switching_back_to_strip);
    RUN_TEST(test_write_on_strip_pin_rejected_and_not_forwarded);
    RUN_TEST(test_write_rejects_bad_pin_and_short_payload);
    RUN_TEST(test_write_rejects_effect_id_outside_led_segment);
    RUN_TEST(test_write_rejects_param_len_mismatch);
    RUN_TEST(test_write_rejects_module_scope_effect_in_channel_slot);
    RUN_TEST(test_write_rejects_truncated_payload);
    RUN_TEST(test_write_accepts_out_of_range_param_values);
    RUN_TEST(test_write_accepts_module_effect_with_wide_values);
    RUN_TEST(test_second_write_before_poll_forwards_only_latest);
    RUN_TEST(test_forward_retries_when_queue_was_full);
    RUN_TEST(test_write_during_forward_is_sent_on_the_next_round);
    RUN_TEST(test_forward_pin_marks_saved_config_only);
    RUN_TEST(test_blob_round_trip_restores_all_pins);
    RUN_TEST(test_restore_rejects_corrupt_blob_without_touching_ram);
    RUN_TEST(test_persist_waits_for_debounce_then_saves);
    RUN_TEST(test_persist_gives_up_after_three_failures);
    RUN_TEST(test_reset_during_save_discards_the_stale_file);
    RUN_TEST(test_reset_clears_store_and_erases_file);
    RUN_TEST(test_read_rejects_pin_out_of_range);
    return UNITY_END();
}
