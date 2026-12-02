// Unity tests for the host-side module link sender (issue #43, ADR-0039 §8).
//
// What CI can prove without hardware:
//   - a frame is encoded as [0xAA][addr=pin][type][len][payload][crc8];
//   - the byte stream equals the spec's layout, checked independently of the
//     encoder (CRC recomputed over addr..payload, not over the whole frame);
//   - a pin that is not a module line never emits a byte;
//   - two queued pins are emitted strictly one after the other, never mixed;
//   - a busy port or a full port buffer holds the frame instead of writing half;
//   - STATE broadcast covers exactly the module pins.
//
// What CI cannot prove (docs/smoke-test.md section 9): the GPIO matrix really
// moves the UART TX signal, the actual baud rate error, and whether the STC
// module accepts the bytes. Those need a scope and a module.

#include <unity.h>

#include "module_link.h"
#include "mc_frame.h"
#include "mc_step.h"
#include "mc_types.h"
#include "module_protocol_gen.h"

#include <string.h>

// Native-only hooks from module_link_port_stub.cpp.
void moduleLinkTestReset(void);
void moduleLinkTestSetBusy(bool busy);
uint16_t moduleLinkTestTakeBytes(uint8_t pin, uint8_t *out, uint16_t cap);
uint16_t moduleLinkTestByteCount(uint8_t pin);
uint8_t moduleLinkTestAttached(void);

extern "C" void setUp(void) {}
extern "C" void tearDown(void) {}

// ---- helpers -------------------------------------------------------------

// Fresh driver state: no port bytes, no queue, given module pin mask.
static void reset_with_mask(uint8_t mask) {
    moduleLinkInit();
    moduleLinkTestReset();
    moduleLinkSetPinMask(mask);
}

static void build_state_payload(uint8_t *out, uint8_t power, uint8_t brightness) {
    mc_state_t st;
    st.power = power;
    st.brightness = brightness;
    mc_state_encode(&st, out);
}

static void build_solid_step(mc_step_t *s, uint8_t level) {
    memset(s, 0, sizeof(*s));
    s->duration_s = 5;
    s->fade = 0;
    s->channels[0].effect_id = LED_EFF_SOLID;
    s->channels[0].param_len = LED_EFF_SOLID_LEN;
    s->channels[0].params[0] = level;
}

// Mirror of module_link.cpp's MODULE_LINK_FRAME_MAX (260 = 255 payload + 5
// overhead), sized from the spec rather than from that private constant.
#define MODULE_LINK_FRAME_CAP (255 + 5)

// ---- frame layout --------------------------------------------------------

void test_send_encodes_spec_layout(void) {
    reset_with_mask(0x01); // pin 0 is a module line
    uint8_t payload[2];
    build_state_payload(payload, 0x01, 0x7F);

    TEST_ASSERT_EQUAL(MODULE_LINK_OK,
                      moduleLinkSend(0, MODULE_FRAME_STATE, payload, 2));
    moduleLinkPump();

    uint8_t got[8];
    uint16_t n = moduleLinkTestTakeBytes(0, got, sizeof(got));
    TEST_ASSERT_EQUAL_UINT16(7, n);
    TEST_ASSERT_EQUAL_HEX8(0xAA, got[0]);            // header
    TEST_ASSERT_EQUAL_HEX8(0x00, got[1]);            // addr == pin index
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_STATE, got[2]);
    TEST_ASSERT_EQUAL_HEX8(0x02, got[3]);            // len
    TEST_ASSERT_EQUAL_HEX8(0x01, got[4]);            // power
    TEST_ASSERT_EQUAL_HEX8(0x7F, got[5]);            // brightness
    // CRC-8/ATM over addr..payload: recompute independently so an encoder and
    // decoder that agree with each other on the wrong range cannot pass.
    TEST_ASSERT_EQUAL_HEX8(mc_crc8(&got[1], (mc_u16)(n - 2)), got[n - 1]);
}

void test_frame_address_is_the_pin_index(void) {
    reset_with_mask(0xFF);
    uint8_t payload[1] = {0x00};
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        TEST_ASSERT_EQUAL(MODULE_LINK_OK,
                          moduleLinkSend(pin, MODULE_FRAME_STEP, payload, 1));
    }
    for (uint8_t i = 0; i < MODULE_LINK_PIN_COUNT; i++) moduleLinkPump();

    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        uint8_t got[8];
        uint16_t n = moduleLinkTestTakeBytes(pin, got, sizeof(got));
        TEST_ASSERT_EQUAL_UINT16(6, n);
        TEST_ASSERT_EQUAL_HEX8(pin, got[1]);
    }
}

void test_state_frame_matches_module_decoder(void) {
    // The host uses the module's own encoder, so decoding its bytes with the
    // module's decoder must give back exactly what was asked for. This is the
    // "what the host sends is what the module expects" guarantee in one test.
    reset_with_mask(0x02);
    uint8_t payload[2];
    build_state_payload(payload, 0x01, 0x40);
    moduleLinkSend(1, MODULE_FRAME_STATE, payload, 2);
    moduleLinkPump();

    uint8_t wire[16];
    uint16_t n = moduleLinkTestTakeBytes(1, wire, sizeof(wire));
    TEST_ASSERT_TRUE(n > 0);

    mc_u8 addr = 0, type = 0, plen = 0;
    const mc_u8 *pl = NULL;
    mc_u16 consumed = 0;
    mc_result_t rc = mc_frame_parse(wire, (mc_u16)n, &addr, &type,
                                    &pl, &plen, &consumed);
    TEST_ASSERT_EQUAL(MC_OK, rc);
    TEST_ASSERT_EQUAL_UINT16(n, consumed);
    TEST_ASSERT_EQUAL_HEX8(0x01, addr);
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_STATE, type);

    mc_state_t st;
    TEST_ASSERT_EQUAL(MC_OK, mc_state_decode(pl, plen, &st));
    TEST_ASSERT_EQUAL_HEX8(0x01, st.power);
    TEST_ASSERT_EQUAL_HEX8(0x40, st.brightness);
}

void test_config_frame_matches_module_decoder(void) {
    // Same round trip for the longest payload class: a full CONFIG frame.
    // This is where a length-field mistake would hide, because the frame is
    // big enough that a truncated len still leaves a plausible-looking stream.
    reset_with_mask(0x04);
    mc_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.channel_count = MODULE_CHANNEL_MAX;
    cfg.step_count = 1;
    build_solid_step(&cfg.steps[0], 0x80);

    uint8_t payload[MC_CONFIG_PAYLOAD_MAX];
    uint16_t plen = mc_config_encode(&cfg, payload);
    TEST_ASSERT_TRUE(plen > 0);

    TEST_ASSERT_EQUAL(MODULE_LINK_OK,
                      moduleLinkSend(2, MODULE_FRAME_CONFIG, payload, plen));
    moduleLinkPump();

    uint8_t wire[MODULE_LINK_FRAME_CAP];
    uint16_t n = moduleLinkTestTakeBytes(2, wire, sizeof(wire));
    TEST_ASSERT_EQUAL_UINT16((uint16_t)(plen + 5), n);

    mc_u8 addr = 0, type = 0, got_len = 0;
    const mc_u8 *pl = NULL;
    mc_u16 consumed = 0;
    TEST_ASSERT_EQUAL(MC_OK, mc_frame_parse(wire, (mc_u16)n, &addr, &type,
                                            &pl, &got_len, &consumed));
    TEST_ASSERT_EQUAL_HEX8(2, addr);
    TEST_ASSERT_EQUAL_UINT8((uint8_t)plen, got_len);

    mc_config_t back;
    TEST_ASSERT_EQUAL(MC_OK, mc_config_decode(pl, got_len, &back));
    TEST_ASSERT_EQUAL_UINT8(cfg.channel_count, back.channel_count);
    TEST_ASSERT_EQUAL_UINT8(cfg.step_count, back.step_count);
    TEST_ASSERT_EQUAL_UINT16(cfg.steps[0].duration_s, back.steps[0].duration_s);
    TEST_ASSERT_EQUAL_HEX8(LED_EFF_SOLID, back.steps[0].channels[0].effect_id);
    TEST_ASSERT_EQUAL_HEX8(0x80, back.steps[0].channels[0].params[0]);
}

// ---- pin-type gate -------------------------------------------------------

void test_strip_pin_never_emits(void) {
    reset_with_mask(0x02); // only pin 1 is a module line
    uint8_t payload[1] = {0x00};
    TEST_ASSERT_EQUAL(MODULE_LINK_ERR_PIN_TYPE,
                      moduleLinkSend(0, MODULE_FRAME_STEP, payload, 1));
    // Nothing queued -> pump is a no-op and pin 0 stays silent.
    moduleLinkPump();
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(1));
}

void test_out_of_range_pin_rejected(void) {
    reset_with_mask(0xFF);
    uint8_t payload[1] = {0x00};
    TEST_ASSERT_EQUAL(MODULE_LINK_ERR_PIN,
                      moduleLinkSend(MODULE_LINK_PIN_COUNT, MODULE_FRAME_STEP,
                                     payload, 1));
}

void test_unknown_frame_type_rejected(void) {
    reset_with_mask(0x01);
    uint8_t payload[1] = {0x00};
    TEST_ASSERT_EQUAL(MODULE_LINK_ERR_TYPE,
                      moduleLinkSend(0, 0x7E, payload, 1));
}

void test_pin_flipped_to_strip_drops_queued_frame(void) {
    // A config rewrite can turn a module pin back into a strip pin while its
    // CONFIG frame is still queued. The frame must be dropped, not written:
    // WS2812 latching would turn those bytes into random colours.
    reset_with_mask(0x01);
    uint8_t payload[1] = {0x00};
    TEST_ASSERT_EQUAL(MODULE_LINK_OK,
                      moduleLinkSend(0, MODULE_FRAME_CONFIG, payload, 1));
    moduleLinkSetPinMask(0x00);
    moduleLinkPump();

    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));
    module_link_stats_t st;
    moduleLinkStats(&st);
    TEST_ASSERT_EQUAL_UINT16(1, st.dropped);
    TEST_ASSERT_EQUAL_UINT16(0, st.sent);
}

// ---- serialisation -------------------------------------------------------

void test_two_pins_do_not_interleave(void) {
    // Pin 0 then pin 1: the captured stream on each pin must be exactly one
    // whole frame. If the pump ever wrote a second frame before the first
    // finished, the port stub would append it to the same pin's stream and the
    // byte counts below would show it.
    reset_with_mask(0x03);
    uint8_t a[2], b[2];
    build_state_payload(a, 0x01, 0x10);
    build_state_payload(b, 0x01, 0x20);
    TEST_ASSERT_EQUAL(MODULE_LINK_OK,
                      moduleLinkSend(0, MODULE_FRAME_STATE, a, 2));
    TEST_ASSERT_EQUAL(MODULE_LINK_OK,
                      moduleLinkSend(1, MODULE_FRAME_STATE, b, 2));

    moduleLinkPump();
    // Port busy: the second frame must wait, not appear on any pin yet.
    moduleLinkTestSetBusy(true);
    moduleLinkPump();
    TEST_ASSERT_EQUAL_UINT16(7, moduleLinkTestByteCount(0));
    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(1));

    moduleLinkTestSetBusy(false);
    moduleLinkPump();
    TEST_ASSERT_EQUAL_UINT16(7, moduleLinkTestByteCount(0));
    TEST_ASSERT_EQUAL_UINT16(7, moduleLinkTestByteCount(1));

    module_link_stats_t st;
    moduleLinkStats(&st);
    TEST_ASSERT_EQUAL_UINT16(2, st.sent);
}

void test_busy_port_holds_queue(void) {
    reset_with_mask(0x01);
    uint8_t payload[1] = {0x00};
    moduleLinkSend(0, MODULE_FRAME_STEP, payload, 1);
    moduleLinkTestSetBusy(true);
    for (uint8_t i = 0; i < 10; i++) moduleLinkPump();

    TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(0));
    moduleLinkTestSetBusy(false);
    moduleLinkPump();
    TEST_ASSERT_EQUAL_UINT16(6, moduleLinkTestByteCount(0));

    module_link_stats_t st;
    moduleLinkStats(&st);
    TEST_ASSERT_EQUAL_UINT16(1, st.sent);
    TEST_ASSERT_EQUAL_UINT16(0, st.dropped);
}

void test_queue_overflow_is_reported(void) {
    reset_with_mask(0xFF);
    // Each pin may hold at most one CONFIG frame (later sends replace the
    // pending one), so 8 pins fill the queue exactly. A ninth distinct frame
    // has nowhere to go and must be reported rather than silently dropped.
    uint8_t payload[1] = {0x00};
    for (uint8_t pin = 0; pin < MODULE_LINK_PIN_COUNT; pin++) {
        TEST_ASSERT_EQUAL(MODULE_LINK_OK,
                          moduleLinkSend(pin, MODULE_FRAME_CONFIG, payload, 1));
    }
    // Heartbeat frame on pin 0 is a different type -> needs its own slot; the
    // queue is full, so it is refused with a visible result.
    TEST_ASSERT_EQUAL(MODULE_LINK_ERR_QUEUE_FULL,
                      moduleLinkSend(0, MODULE_FRAME_STEP, payload, 1));

    module_link_stats_t st;
    moduleLinkStats(&st);
    TEST_ASSERT_EQUAL_UINT16(1, st.dropped);
}

// ---- STATE broadcast -----------------------------------------------------

void test_state_broadcast_covers_module_pins_only(void) {
    reset_with_mask(0x05); // pins 0 and 2
    moduleLinkSendState(1, 200);
    for (uint8_t i = 0; i < MODULE_LINK_PIN_COUNT; i++) moduleLinkPump();

    uint8_t got0[8], got2[8];
    TEST_ASSERT_EQUAL_UINT16(7, moduleLinkTestTakeBytes(0, got0, sizeof(got0)));
    TEST_ASSERT_EQUAL_UINT16(7, moduleLinkTestTakeBytes(2, got2, sizeof(got2)));
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_STATE, got0[2]);
    TEST_ASSERT_EQUAL_HEX8(200, got0[5]);
    TEST_ASSERT_EQUAL_HEX8(200, got2[5]);

    for (uint8_t pin = 1; pin < MODULE_LINK_PIN_COUNT; pin++) {
        if (pin == 2) continue;
        TEST_ASSERT_EQUAL_UINT16(0, moduleLinkTestByteCount(pin));
    }
}

void test_repeated_state_coalesces(void) {
    // Dragging the brightness slider must not grow the queue: the newest
    // STATE replaces the pending one per pin.
    reset_with_mask(0x01);
    for (uint8_t b = 0; b < 100; b++) moduleLinkSendState(1, b);
    moduleLinkPump();

    uint8_t got[8];
    uint16_t n = moduleLinkTestTakeBytes(0, got, sizeof(got));
    TEST_ASSERT_EQUAL_UINT16(7, n);
    TEST_ASSERT_EQUAL_HEX8(99, got[5]);  // the last value, not the first

    module_link_stats_t st;
    moduleLinkStats(&st);
    TEST_ASSERT_EQUAL_UINT16(1, st.sent);
    TEST_ASSERT_EQUAL_UINT16(0, st.dropped);
}

// ---- pin ownership churn ------------------------------------------------

void test_pin_reacquired_after_strip_round_trip(void) {
    // module -> strip -> module on the same pin. The port must forget the
    // route when the pin leaves (the strip driver rebinds that GPIO to RMT),
    // then route it again when it comes back. Without the forget the port
    // would still believe the route is live, skip uart_set_pin, and the
    // bytes would go to a GPIO now owned by RMT — silently lost.
    reset_with_mask(0x01);
    uint8_t payload[1] = {0x00};
    moduleLinkSend(0, MODULE_FRAME_STEP, payload, 1);
    moduleLinkPump();
    TEST_ASSERT_EQUAL_HEX8(0x01, moduleLinkTestAttached());

    // Config turns pin 0 into a strip pin: led driver rebinds it to RMT.
    moduleLinkSetPinMask(0x00);
    TEST_ASSERT_EQUAL_HEX8(0x00, moduleLinkTestAttached());

    // Back to a module line: the next frame must route it again.
    moduleLinkSetPinMask(0x01);
    moduleLinkSend(0, MODULE_FRAME_STEP, payload, 1);
    moduleLinkPump();
    TEST_ASSERT_EQUAL_HEX8(0x01, moduleLinkTestAttached());
    TEST_ASSERT_EQUAL_UINT16(12, moduleLinkTestByteCount(0)); // two 6-byte frames
}

void test_unaffected_pin_keeps_its_route(void) {
    // Dropping one pin must not disturb the route bookkeeping of the others.
    reset_with_mask(0x03);
    uint8_t payload[1] = {0x00};
    moduleLinkSend(0, MODULE_FRAME_STEP, payload, 1);
    moduleLinkSend(1, MODULE_FRAME_STEP, payload, 1);
    moduleLinkPump();
    moduleLinkPump();
    TEST_ASSERT_EQUAL_HEX8(0x03, moduleLinkTestAttached());

    moduleLinkSetPinMask(0x02);   // pin 0 back to strip, pin 1 stays
    TEST_ASSERT_EQUAL_HEX8(0x02, moduleLinkTestAttached());
}

// ---- main ----------------------------------------------------------------

int main(int argc, char **argv) {
    UNITY_BEGIN();
    RUN_TEST(test_send_encodes_spec_layout);
    RUN_TEST(test_frame_address_is_the_pin_index);
    RUN_TEST(test_state_frame_matches_module_decoder);
    RUN_TEST(test_config_frame_matches_module_decoder);
    RUN_TEST(test_strip_pin_never_emits);
    RUN_TEST(test_out_of_range_pin_rejected);
    RUN_TEST(test_unknown_frame_type_rejected);
    RUN_TEST(test_pin_flipped_to_strip_drops_queued_frame);
    RUN_TEST(test_two_pins_do_not_interleave);
    RUN_TEST(test_busy_port_holds_queue);
    RUN_TEST(test_queue_overflow_is_reported);
    RUN_TEST(test_state_broadcast_covers_module_pins_only);
    RUN_TEST(test_repeated_state_coalesces);
    RUN_TEST(test_pin_reacquired_after_strip_round_trip);
    RUN_TEST(test_unaffected_pin_keeps_its_route);
    return UNITY_END();
}
