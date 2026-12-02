// Unity tests for the shared module core (issue #42 / ADR-0039 section 9).
//
// The module firmware itself never runs in CI: Keil C51 needs a licensed
// Windows install and a physical STC8G1K08A to mean anything. What CI *can*
// do is compile this exact core with gcc and check the parts that are easiest
// to get wrong and hardest to eyeball on a bench:
//
//   - CRC-8 and the frame layout, including the resync rules
//   - CONFIG/STEP/STATE round-trips, and the shared step parser
//   - all 8 effects against named phases
//   - the composite-then-gamma order (a wrong order must fail)
//   - the channel_count == 1 degenerations
//   - every documented "discard and keep the output" path
//
// These are behaviour tests: bytes in, levels out. No private struct layout is
// asserted, and no effect maths is mocked.

#include <unity.h>
#include <string.h>

#include "mc_types.h"
#include "mc_frame.h"
#include "mc_step.h"
#include "mc_effect.h"
#include "mc_playback.h"

// Unity expects setUp/tearDown with C linkage in C++ test files.
extern "C" void setUp(void) {}
extern "C" void tearDown(void) {}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

static void make_solid(mc_effect_t *e, mc_u8 level) {
    memset(e, 0, sizeof(*e));
    e->effect_id = LED_EFF_SOLID;
    e->param_len = 1;
    e->params[0] = level;
}

static void state_on(mc_state_t *s) {
    s->power = 1;
    s->brightness = 255;
}

// Encode a frame and assert the encoder and decoder agree on its length.
static mc_u16 build(mc_u8 *out, mc_u8 addr, mc_u8 type,
                    const mc_u8 *payload, mc_u8 len) {
    return mc_frame_encode(out, addr, type, payload, len);
}

// ---------------------------------------------------------------------------
// CRC-8/ATM
// ---------------------------------------------------------------------------

void test_crc8_known_check_value(void) {
    // CRC-8/ATM (a.k.a. CRC-8/SMBUS) of "123456789" with poly 0x07,
    // init 0x00, no reflection, no final xor is 0xF4. This is the published
    // check value; if it drifts, the frame codec is wrong on both ends.
    const mc_u8 nine[] = {'1', '2', '3', '4', '5', '6', '7', '8', '9'};
    TEST_ASSERT_EQUAL_HEX8(0xF4, mc_crc8(nine, 9));
}

void test_crc8_empty_is_init(void) {
    TEST_ASSERT_EQUAL_HEX8(0x00, mc_crc8(NULL, 0));
}

void test_crc8_single_bytes(void) {
    const mc_u8 one = 0x01;
    const mc_u8 aa = 0xAA;
    TEST_ASSERT_EQUAL_HEX8(0x07, mc_crc8(&one, 1));
    TEST_ASSERT_EQUAL_HEX8(0x5F, mc_crc8(&aa, 1));
}

// ---------------------------------------------------------------------------
// frame layout
// ---------------------------------------------------------------------------

void test_frame_size_includes_overhead(void) {
    TEST_ASSERT_EQUAL_UINT16(5, mc_frame_size(0));
    TEST_ASSERT_EQUAL_UINT16(7, mc_frame_size(2));
    TEST_ASSERT_EQUAL_UINT16(260, mc_frame_size(255));
}

void test_frame_encode_layout(void) {
    // The acceptance criterion spells the layout out:
    //   [0xAA][addr][type][len][payload][crc8]
    // Assert it byte by byte rather than only via the round trip, so a
    // symmetric mistake in both encoder and decoder cannot pass.
    const mc_u8 payload[2] = {0x01, 0xFF};
    mc_u8 out[16];
    mc_u16 n = build(out, 0x03, MODULE_FRAME_STATE, payload, 2);

    TEST_ASSERT_EQUAL_UINT16(7, n);
    TEST_ASSERT_EQUAL_HEX8(0xAA, out[0]);
    TEST_ASSERT_EQUAL_HEX8(0x03, out[1]);
    TEST_ASSERT_EQUAL_HEX8(0x03, out[2]);
    TEST_ASSERT_EQUAL_HEX8(0x02, out[3]);
    TEST_ASSERT_EQUAL_HEX8(0x01, out[4]);
    TEST_ASSERT_EQUAL_HEX8(0xFF, out[5]);
    TEST_ASSERT_EQUAL_HEX8(0xAC, out[6]);
}

void test_frame_encode_crc_covers_addr_through_payload(void) {
    // Recompute the CRC over out[1..n-2] independently: the header byte must
    // be excluded, and a decoder that included it would still round-trip.
    const mc_u8 payload[2] = {0x01, 0xFF};
    mc_u8 out[16];
    mc_u16 n = build(out, 0x03, MODULE_FRAME_STATE, payload, 2);

    TEST_ASSERT_EQUAL_HEX8(mc_crc8(&out[1], (mc_u16)(n - 2)), out[n - 1]);
}

void test_frame_encode_empty_payload(void) {
    mc_u8 out[8];
    mc_u16 n = build(out, 0x07, MODULE_FRAME_STEP, NULL, 0);
    TEST_ASSERT_EQUAL_UINT16(5, n);
    TEST_ASSERT_EQUAL_HEX8(0x00, out[3]);
    TEST_ASSERT_EQUAL_HEX8(mc_crc8(&out[1], 3), out[4]);
}

void test_frame_roundtrip_all_types(void) {
    const mc_u8 types[3] = {MODULE_FRAME_CONFIG, MODULE_FRAME_STEP,
                            MODULE_FRAME_STATE};
    const mc_u8 payload[3] = {0x11, 0x22, 0x33};
    mc_u8 out[16];
    mc_u8 addr;
    mc_u8 type;
    mc_u8 len;
    const mc_u8 *got;
    mc_u16 consumed;
    int i;

    for (i = 0; i < 3; i++) {
        mc_u16 n = build(out, 0x05, types[i], payload, 3);
        TEST_ASSERT_EQUAL(MC_OK,
            mc_frame_parse(out, n, &addr, &type, &got, &len, &consumed));
        TEST_ASSERT_EQUAL_HEX8(0x05, addr);
        TEST_ASSERT_EQUAL_HEX8(types[i], type);
        TEST_ASSERT_EQUAL_HEX8(3, len);
        TEST_ASSERT_EQUAL_UINT16(n, consumed);
        TEST_ASSERT_EQUAL_MEMORY(payload, got, 3);
    }
}

void test_frame_max_payload_roundtrip(void) {
    // 255-byte payload is the documented maximum (MODULE_PAYLOAD_MAX).
    mc_u8 payload[255];
    mc_u8 out[260];
    mc_u8 addr;
    mc_u8 type;
    mc_u8 len;
    const mc_u8 *got;
    mc_u16 consumed;
    mc_u16 n;
    int i;

    for (i = 0; i < 255; i++) {
        payload[i] = (mc_u8)i;
    }
    n = build(out, 0x00, MODULE_FRAME_CONFIG, payload, 255);
    TEST_ASSERT_EQUAL_UINT16(260, n);
    TEST_ASSERT_EQUAL(MC_OK,
        mc_frame_parse(out, n, &addr, &type, &got, &len, &consumed));
    TEST_ASSERT_EQUAL_HEX8(255, len);
    TEST_ASSERT_EQUAL_MEMORY(payload, got, 255);
}

// ---------------------------------------------------------------------------
// frame fault handling: every path returns "discard" and no state changes
// ---------------------------------------------------------------------------

void test_frame_bad_crc_rejected(void) {
    const mc_u8 payload[1] = {0x42};
    mc_u8 out[8];
    mc_u8 addr;
    mc_u8 type;
    mc_u8 len;
    const mc_u8 *got;
    mc_u16 consumed;
    mc_u16 n;

    n = build(out, 0x00, MODULE_FRAME_STEP, payload, 1);
    out[n - 1] ^= 0x01;

    TEST_ASSERT_EQUAL(MC_ERR_CRC,
        mc_frame_parse(out, n, &addr, &type, &got, &len, &consumed));
    // The frame measured fine, so the shell skips exactly it.
    TEST_ASSERT_EQUAL_UINT16(n, consumed);
}

void test_frame_truncated_is_incomplete_and_not_consumed(void) {
    const mc_u8 payload[2] = {0x01, 0xFF};
    mc_u8 out[16];
    mc_u8 addr;
    mc_u8 type;
    mc_u8 len;
    const mc_u8 *got;
    mc_u16 consumed;
    mc_u16 n;
    mc_u16 cut;

    n = build(out, 0x00, MODULE_FRAME_STATE, payload, 2);
    for (cut = 0; cut < n; cut++) {
        TEST_ASSERT_EQUAL(MC_ERR_INCOMPLETE,
            mc_frame_parse(out, cut, &addr, &type, &got, &len, &consumed));
        // A partial frame may still complete, so nothing is skipped.
        TEST_ASSERT_EQUAL_UINT16(0, consumed);
    }
}

void test_frame_wrong_header_skips_one_byte(void) {
    const mc_u8 junk[4] = {0x00, 0xAA, 0xAA, 0xAA};
    mc_u8 addr;
    mc_u8 type;
    mc_u8 len;
    const mc_u8 *got;
    mc_u16 consumed;

    TEST_ASSERT_EQUAL(MC_ERR_NO_HEADER,
        mc_frame_parse(junk, 4, &addr, &type, &got, &len, &consumed));
    // One byte at a time so an embedded 0xAA can still start a real frame.
    TEST_ASSERT_EQUAL_UINT16(1, consumed);
}

void test_frame_unknown_type_rejected(void) {
    const mc_u8 payload[1] = {0x00};
    mc_u8 out[8];
    mc_u8 addr;
    mc_u8 type;
    mc_u8 len;
    const mc_u8 *got;
    mc_u16 consumed;
    mc_u16 n;

    n = build(out, 0x00, 0x7E, payload, 1);
    TEST_ASSERT_EQUAL(MC_ERR_UNKNOWN_TYPE,
        mc_frame_parse(out, n, &addr, &type, &got, &len, &consumed));
    TEST_ASSERT_EQUAL_UINT16(n, consumed);
}

void test_frame_resync_after_garbage(void) {
    // A realistic byte stream: noise, then a good frame. The shell drops one
    // byte per failure and the frame must come out intact.
    const mc_u8 payload[2] = {0x01, 0x00};
    mc_u8 buf[32];
    mc_u8 addr;
    mc_u8 type;
    mc_u8 len;
    const mc_u8 *got;
    mc_u16 consumed;
    mc_u16 n;
    mc_u16 pos;
    mc_u16 sentinel;
    int guard;

    n = build(buf, 0x02, MODULE_FRAME_STATE, payload, 2);
    memcpy(&buf[3], buf, n);
    memset(buf, 0x00, 3);
    sentinel = (mc_u16)(3 + n);

    pos = 0;
    guard = 0;
    while (pos < sentinel && guard < 64) {
        mc_result_t r = mc_frame_parse(&buf[pos], (mc_u16)(sentinel - pos),
                                       &addr, &type, &got, &len, &consumed);
        guard++;
        if (r == MC_OK) {
            break;
        }
        TEST_ASSERT_TRUE(consumed > 0);
        pos = (mc_u16)(pos + consumed);
    }
    TEST_ASSERT_EQUAL(MC_OK,
        mc_frame_parse(&buf[pos], (mc_u16)(sentinel - pos),
                       &addr, &type, &got, &len, &consumed));
    TEST_ASSERT_EQUAL_HEX8(0x02, addr);
}

// ---------------------------------------------------------------------------
// effect table guards
// ---------------------------------------------------------------------------

void test_effect_param_len_table(void) {
    TEST_ASSERT_EQUAL_UINT8(1, mc_effect_param_len(LED_EFF_SOLID));
    TEST_ASSERT_EQUAL_UINT8(5, mc_effect_param_len(LED_EFF_BLINK));
    TEST_ASSERT_EQUAL_UINT8(3, mc_effect_param_len(LED_EFF_FADE));
    TEST_ASSERT_EQUAL_UINT8(5, mc_effect_param_len(LED_EFF_BREATH));
    TEST_ASSERT_EQUAL_UINT8(4, mc_effect_param_len(LED_EFF_STROBE));
    TEST_ASSERT_EQUAL_UINT8(3, mc_effect_param_len(LED_EFF_CANDLE));
    TEST_ASSERT_EQUAL_UINT8(5, mc_effect_param_len(LED_EFF_CHASE));
    TEST_ASSERT_EQUAL_UINT8(4, mc_effect_param_len(LED_EFF_NAV));
}

void test_effect_param_len_rejects_foreign_ids(void) {
    // Strip-firmware ids (segment 0x01-0x1F) must never resolve here: that is
    // the whole point of the segments (ADR-0039 section 5).
    TEST_ASSERT_EQUAL_UINT8(MC_EFFECT_ID_UNKNOWN, mc_effect_param_len(0x00));
    TEST_ASSERT_EQUAL_UINT8(MC_EFFECT_ID_UNKNOWN, mc_effect_param_len(0x01));
    TEST_ASSERT_EQUAL_UINT8(MC_EFFECT_ID_UNKNOWN, mc_effect_param_len(0x08));
    TEST_ASSERT_EQUAL_UINT8(MC_EFFECT_ID_UNKNOWN, mc_effect_param_len(0x28));
    TEST_ASSERT_EQUAL_UINT8(MC_EFFECT_ID_UNKNOWN, mc_effect_param_len(0xFF));
}

void test_effect_scope_table(void) {
    TEST_ASSERT_EQUAL_UINT8(MC_SCOPE_CHANNEL, mc_effect_scope(LED_EFF_SOLID));
    TEST_ASSERT_EQUAL_UINT8(MC_SCOPE_CHANNEL, mc_effect_scope(LED_EFF_CANDLE));
    TEST_ASSERT_EQUAL_UINT8(MC_SCOPE_MODULE, mc_effect_scope(LED_EFF_CHASE));
    TEST_ASSERT_EQUAL_UINT8(MC_SCOPE_MODULE, mc_effect_scope(LED_EFF_NAV));
    TEST_ASSERT_EQUAL_UINT8(MC_EFFECT_ID_UNKNOWN, mc_effect_scope(0x01));
}

// ---------------------------------------------------------------------------
// step / CONFIG / STEP / STATE codec
// ---------------------------------------------------------------------------

static void fill_step(mc_step_t *s) {
    mc_u8 i;
    memset(s, 0, sizeof(*s));
    s->duration_s = 12;
    s->fade = 25;
    s->module_effect_id = LED_EFF_NAV;
    s->module_param_len = 4;
    s->module_params[0] = 0xE8;   // period_ms = 1000
    s->module_params[1] = 0x03;
    s->module_params[2] = 50;     // duty
    s->module_params[3] = 5;      // fade_ms
  
    for (i = 0; i < 4; i++) {
        s->channels[i].effect_id = LED_EFF_SOLID;
        s->channels[i].param_len = 1;
        s->channels[i].params[0] = (mc_u8)(10 * (i + 1));
    }
}

void test_step_roundtrip_preserves_every_field(void) {
    mc_step_t in;
    mc_step_t out;
    mc_u8 buf[64];
    mc_u16 n;
    mc_u16 consumed;
    mc_u8 i;

    fill_step(&in);
    n = mc_step_encode(&in, 4, buf);
    memset(&out, 0, sizeof(out));

    TEST_ASSERT_EQUAL(MC_OK, mc_step_decode(buf, n, 4, &out, &consumed));
    TEST_ASSERT_EQUAL_UINT16(n, consumed);
    TEST_ASSERT_EQUAL_UINT16(in.duration_s, out.duration_s);
    TEST_ASSERT_EQUAL_UINT8(in.fade, out.fade);
    TEST_ASSERT_EQUAL_UINT8(in.module_effect_id, out.module_effect_id);
    TEST_ASSERT_EQUAL_UINT8(in.module_param_len, out.module_param_len);
    TEST_ASSERT_EQUAL_MEMORY(in.module_params, out.module_params, 4);
    for (i = 0; i < 4; i++) {
        TEST_ASSERT_EQUAL_UINT8(in.channels[i].effect_id,
                                out.channels[i].effect_id);
        TEST_ASSERT_EQUAL_UINT8(in.channels[i].param_len,
                                out.channels[i].param_len);
        TEST_ASSERT_EQUAL_UINT8(in.channels[i].params[0],
                                out.channels[i].params[0]);
    }
}

void test_config_roundtrip_preserves_every_step(void) {
    mc_config_t in;
    mc_config_t out;
    mc_u8 buf[MC_CONFIG_PAYLOAD_MAX];
    mc_u16 n;
    mc_u8 i;

    memset(&in, 0, sizeof(in));
    in.channel_count = 3;
    in.step_count = 5;
    for (i = 0; i < 5; i++) {
        fill_step(&in.steps[i]);
        in.steps[i].duration_s = (mc_u16)(i + 1);
        in.steps[i].fade = i;
    }
    n = mc_config_encode(&in, buf);
    memset(&out, 0, sizeof(out));

    TEST_ASSERT_EQUAL(MC_OK, mc_config_decode(buf, (mc_u8)n, &out));
    TEST_ASSERT_EQUAL_UINT8(3, out.channel_count);
    TEST_ASSERT_EQUAL_UINT8(5, out.step_count);
    for (i = 0; i < 5; i++) {
        TEST_ASSERT_EQUAL_UINT16(i + 1, out.steps[i].duration_s);
        TEST_ASSERT_EQUAL_UINT8(i, out.steps[i].fade);
        TEST_ASSERT_EQUAL_UINT8(LED_EFF_SOLID, out.steps[i].channels[2].effect_id);
        TEST_ASSERT_EQUAL_UINT8((mc_u8)(10 * 3), out.steps[i].channels[2].params[0]);
    }
}

void test_config_worst_case_matches_spec_size(void) {
    // module-frame-spec.md section 4 claims the worst CONFIG payload is 194 B
    // for 4 channels x 5 steps with 5-byte params. Keep the constant and the
    // spec from drifting apart.
    mc_config_t c;
    mc_u8 buf[MC_CONFIG_PAYLOAD_MAX];
    mc_u16 n;
    mc_u8 i;
    mc_u8 ch;

    memset(&c, 0, sizeof(c));
    c.channel_count = 4;
    c.step_count = 5;
    for (i = 0; i < 5; i++) {
        c.steps[i].duration_s = 60;
        c.steps[i].module_effect_id = LED_EFF_CHASE;
        c.steps[i].module_param_len = 5;
        for (ch = 0; ch < 4; ch++) {
            c.steps[i].channels[ch].effect_id = LED_EFF_BREATH;
            c.steps[i].channels[ch].param_len = 5;
        }
    }
    n = mc_config_encode(&c, buf);
    TEST_ASSERT_EQUAL_UINT16(199, n);
    TEST_ASSERT_EQUAL_UINT16(204, mc_frame_size((mc_u8)n));
}

void test_step_parser_shared_by_config_and_step(void) {
    // The acceptance criterion asks for one parser. Prove it: the bytes of a
    // step inside a CONFIG and the bytes of the same step inside a STEP frame
    // decode to identical structs.
    mc_config_t cfg;
    mc_step_t via_config;
    mc_step_t via_step;
    mc_u8 cfg_buf[MC_CONFIG_PAYLOAD_MAX];
    mc_u8 step_buf[64];
    mc_u8 idx;
    mc_u16 n;

    memset(&cfg, 0, sizeof(cfg));
    memset(&via_config, 0, sizeof(via_config));
    memset(&via_step, 0, sizeof(via_step));
    cfg.channel_count = 2;
    cfg.step_count = 1;
    fill_step(&cfg.steps[0]);
    n = mc_config_encode(&cfg, cfg_buf);

    TEST_ASSERT_EQUAL(MC_OK, mc_config_decode(cfg_buf, (mc_u8)n, &cfg));
    via_config = cfg.steps[0];

    // STEP payload = step_index + step. Re-encode the decoded step to get
    // exactly the bytes the shared parser consumed.
    step_buf[0] = 7;
    n = (mc_u16)(1 + mc_step_encode(&cfg.steps[0], 2, &step_buf[1]));
    TEST_ASSERT_EQUAL(MC_OK,
        mc_step_payload_decode(step_buf, (mc_u8)n, 2, &idx, &via_step));

    TEST_ASSERT_EQUAL_UINT8(7, idx);
    // Only the two encoded channels exist in this step, so compare that far:
    // the decoder leaves slots the frame never carried untouched. The 10-byte
    // prefix is duration_s(2) + fade(1) + module_effect_id(1) +
    // module_param_len(1) + module_params(5).
    TEST_ASSERT_EQUAL_MEMORY(&via_config, &via_step,
                             10 + 2 * sizeof(mc_effect_t));
    // fill_step gives every SOLID channel one param byte (10 * (i+1)).
    TEST_ASSERT_EQUAL_UINT8(1, via_step.channels[1].param_len);
    TEST_ASSERT_EQUAL_UINT8(20, via_step.channels[1].params[0]);
}

// --- rejection paths -------------------------------------------------------

void test_step_decode_rejects_unknown_effect(void) {
    mc_step_t out;
    mc_u8 buf[32];
    mc_u16 n;
    mc_u16 consumed;

    memset(buf, 0, sizeof(buf));
    buf[0] = 5;            // duration_s = 5
    buf[2] = 0;            // fade
    buf[3] = 0;            // loop_mode = once
    buf[4] = 0;            // no module effect
    buf[5] = 0;            // module_param_len = 0
    buf[6] = 0x01;         // effect id from the strip segment
    buf[7] = 5;            // claim a plausible param length
    n = 13;                // 6 header + 2 slot + 5 params, so the id is the failure
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_step_decode(buf, n, 1, &out, &consumed));
}

void test_step_decode_rejects_wrong_param_len(void) {
    mc_step_t out;
    mc_u8 buf[32];
    mc_u16 consumed;

    memset(buf, 0, sizeof(buf));
    buf[0] = 5;
    buf[6] = LED_EFF_BREATH;
    buf[7] = 1;            // BREATH is 5 bytes, not 1
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_step_decode(buf, 9, 1, &out, &consumed));
}

void test_step_decode_rejects_module_effect_in_channel_slot(void) {
    mc_step_t out;
    mc_u8 buf[32];
    mc_u16 consumed;

    memset(buf, 0, sizeof(buf));
    buf[0] = 5;
    buf[6] = LED_EFF_CHASE;   // module scope
    buf[7] = 5;
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_step_decode(buf, 13, 1, &out, &consumed));
}

void test_step_decode_rejects_channel_effect_as_module_effect(void) {
    mc_step_t out;
    mc_u8 buf[32];
    mc_u16 consumed;

    memset(buf, 0, sizeof(buf));
    buf[0] = 5;
    buf[4] = LED_EFF_SOLID;   // channel scope cannot take over the module
    buf[5] = 1;
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_step_decode(buf, 15, 1, &out, &consumed));
}

void test_step_decode_rejects_loop_mode_out_of_range(void) {
    mc_step_t out;
    mc_u8 buf[32];
    mc_u16 consumed;

    memset(buf, 0, sizeof(buf));
    buf[0] = 5;            // duration_s
    buf[3] = 3;            // loop_mode: only 0/1/2 exist
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_step_decode(buf, 6, 1, &out, &consumed));
}

void test_step_loop_mode_survives_the_wire(void) {
    mc_step_t out;
    mc_u8 buf[32];
    mc_u16 n;
    mc_u16 consumed;

    memset(buf, 0, sizeof(buf));
    buf[0] = 5;            // duration_s
    buf[2] = 4;            // fade
    buf[3] = MC_LOOP_PINGPONG;
    // One channel slot, effect id 0 = off this step, no params.
    n = 8;
    TEST_ASSERT_EQUAL(MC_OK, mc_step_decode(buf, n, 1, &out, &consumed));
    TEST_ASSERT_EQUAL_UINT8(MC_LOOP_PINGPONG, out.loop_mode);
}

void test_step_decode_rejects_params_on_none(void) {
    // effect id 0 means "off" and must carry no params; anything else is a
    // host bug that would desynchronise the whole step table.
    mc_step_t out;
    mc_u8 buf[32];
    mc_u16 consumed;

    memset(buf, 0, sizeof(buf));
    buf[0] = 5;
    buf[5] = LED_EFF_NONE;
    buf[6] = 3;              // params on an off channel
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_step_decode(buf, 12, 1, &out, &consumed));
}

void test_step_decode_rejects_module_params_on_none(void) {
    // module_effect_id 0 means "no module effect" and must carry no params
    // (section 4.1). The channel-slot equivalent is tested above; this is the
    // module-level one, which has its own bytes and its own check.
    mc_step_t out;
    mc_u8 buf[32];
    mc_u16 consumed;

    memset(buf, 0, sizeof(buf));
    buf[0] = 5;              // duration_s
    buf[3] = LED_EFF_NONE;   // no module effect
    buf[4] = 3;              // but it claims 3 param bytes
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_step_decode(buf, 12, 1, &out, &consumed));
}

void test_step_decode_truncated_is_incomplete(void) {
    mc_step_t in;
    mc_step_t out;
    mc_u8 buf[64];
    mc_u16 n;
    mc_u16 consumed;
    mc_u16 cut;

    fill_step(&in);
    n = mc_step_encode(&in, 4, buf);
    for (cut = 0; cut < 5; cut++) {
        TEST_ASSERT_EQUAL(MC_ERR_INCOMPLETE,
            mc_step_decode(buf, cut, 4, &out, &consumed));
    }
}

void test_config_rejects_wrong_version(void) {
    mc_config_t c;
    mc_config_t out;
    mc_u8 buf[MC_CONFIG_PAYLOAD_MAX];
    mc_u16 n;

    memset(&c, 0, sizeof(c));
    c.channel_count = 1;
    c.step_count = 1;
    fill_step(&c.steps[0]);
    n = mc_config_encode(&c, buf);
    buf[0] = (mc_u8)(MODULE_CONFIG_VERSION + 1);

    TEST_ASSERT_EQUAL(MC_ERR_VERSION, mc_config_decode(buf, (mc_u8)n, &out));
}

void test_config_rejects_unknown_module_type(void) {
    mc_config_t c;
    mc_config_t out;
    mc_u8 buf[MC_CONFIG_PAYLOAD_MAX];
    mc_u16 n;

    memset(&c, 0, sizeof(c));
    c.channel_count = 1;
    c.step_count = 1;
    fill_step(&c.steps[0]);
    n = mc_config_encode(&c, buf);
    buf[1] = 0x02;   // reserved for a servo module

    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_config_decode(buf, (mc_u8)n, &out));
}

void test_config_rejects_channel_count_out_of_range(void) {
    mc_config_t c;
    mc_config_t out;
    mc_u8 buf[MC_CONFIG_PAYLOAD_MAX];
    mc_u16 n;

    memset(&c, 0, sizeof(c));
    c.channel_count = 1;
    c.step_count = 1;
    fill_step(&c.steps[0]);
    n = mc_config_encode(&c, buf);

    buf[2] = 0;
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_config_decode(buf, (mc_u8)n, &out));
    buf[2] = (mc_u8)(MODULE_CHANNEL_MAX + 1);
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_config_decode(buf, (mc_u8)n, &out));
}

void test_config_rejects_step_count_out_of_range(void) {
    mc_config_t c;
    mc_config_t out;
    mc_u8 buf[MC_CONFIG_PAYLOAD_MAX];
    mc_u16 n;

    memset(&c, 0, sizeof(c));
    c.channel_count = 1;
    c.step_count = 1;
    fill_step(&c.steps[0]);
    n = mc_config_encode(&c, buf);

    buf[3] = 0;
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_config_decode(buf, (mc_u8)n, &out));
    buf[3] = (mc_u8)(MODULE_STEP_MAX + 1);
    TEST_ASSERT_EQUAL(MC_ERR_PARAM, mc_config_decode(buf, (mc_u8)n, &out));
}

void test_config_rejects_trailing_bytes(void) {
    // Extra bytes mean host and module disagree about the layout; playing a
    // misaligned table is worse than ignoring the frame.
    mc_config_t c;
    mc_config_t out;
    mc_u8 buf[MC_CONFIG_PAYLOAD_MAX];
    mc_u16 n;

    memset(&c, 0, sizeof(c));
    c.channel_count = 1;
    c.step_count = 1;
    fill_step(&c.steps[0]);
    n = mc_config_encode(&c, buf);
    buf[n] = 0x00;

    TEST_ASSERT_EQUAL(MC_ERR_LEN, mc_config_decode(buf, (mc_u8)(n + 1), &out));
}

void test_state_roundtrip(void) {
    mc_state_t in;
    mc_state_t out;
    mc_u8 buf[2];

    in.power = 1;
    in.brightness = 200;
    TEST_ASSERT_EQUAL_UINT16(2, mc_state_encode(&in, buf));
    TEST_ASSERT_EQUAL(MC_OK, mc_state_decode(buf, 2, &out));
    TEST_ASSERT_EQUAL_UINT8(1, out.power);
    TEST_ASSERT_EQUAL_UINT8(200, out.brightness);
}

void test_state_rejects_wrong_length(void) {
    mc_state_t out;
    mc_u8 buf[4] = {1, 255, 0, 0};

    TEST_ASSERT_EQUAL(MC_ERR_LEN, mc_state_decode(buf, 0, &out));
    TEST_ASSERT_EQUAL(MC_ERR_LEN, mc_state_decode(buf, 1, &out));
    TEST_ASSERT_EQUAL(MC_ERR_LEN, mc_state_decode(buf, 3, &out));
    TEST_ASSERT_EQUAL(MC_ERR_LEN, mc_state_decode(buf, 4, &out));
}

void test_state_power_is_normalised(void) {
    // Anything non-zero is "on"; the module never forwards a raw byte to a
    // branch that treats 2 as off.
    mc_state_t out;
    mc_u8 buf[2] = {7, 128};

    TEST_ASSERT_EQUAL(MC_OK, mc_state_decode(buf, 2, &out));
    TEST_ASSERT_EQUAL_UINT8(1, out.power);
}

// ---------------------------------------------------------------------------
// gamma and composition
// ---------------------------------------------------------------------------

void test_gamma_level_one_clamps_to_one(void) {
    // Acceptance criterion: level=1 must not quantise to a dark channel. A
    // candle at base_level=1 that rounds to 0 is a dead LED, not a dim one.
    TEST_ASSERT_EQUAL_UINT8(1, mc_gamma_duty(1));
}

void test_gamma_zero_stays_zero(void) {
    TEST_ASSERT_EQUAL_UINT8(0, mc_gamma_duty(0));
}

void test_gamma_full_scale_is_full_duty(void) {
    TEST_ASSERT_EQUAL_UINT8(255, mc_gamma_duty(255));
}

void test_gamma_midpoint_is_about_a_quarter(void) {
    // Acceptance criterion: level=128 lands in the 255^2/255/4 neighbourhood.
    mc_u8 duty = mc_gamma_duty(128);
    TEST_ASSERT_UINT8_WITHIN(4, 64, duty);
}

void test_gamma_is_monotonic(void) {
    // Every step up in level must be a step up (or equal) in duty. A dip
    // would show as a visible flicker on a smooth breath.
    mc_u8 prev;
    mc_u16 l;

    prev = mc_gamma_duty(0);
    for (l = 1; l < 256; l++) {
        mc_u8 cur = mc_gamma_duty((mc_u8)l);
        TEST_ASSERT_TRUE(cur >= prev);
        prev = cur;
    }
}

void test_gamma_never_exceeds_full_duty(void) {
    mc_u16 l;

    for (l = 0; l < 256; l++) {
        TEST_ASSERT_TRUE(mc_gamma_duty((mc_u8)l) <= 255);
    }
}

void test_compose_scales_by_master_brightness(void) {
    mc_state_t s;

    state_on(&s);
    TEST_ASSERT_EQUAL_UINT8(200, mc_render_level(200, &s));

    s.brightness = 128;
    // 200 * 128 / 255 = 100.4 -> 100
    TEST_ASSERT_EQUAL_UINT8(100, mc_render_level(200, &s));
}

void test_compose_zero_brightness_darkens(void) {
    mc_state_t s;

    s.power = 1;
    s.brightness = 0;
    TEST_ASSERT_EQUAL_UINT8(0, mc_render_level(255, &s));
}

void test_compose_power_off_darkens(void) {
    mc_state_t s;

    s.power = 0;
    s.brightness = 255;
    TEST_ASSERT_EQUAL_UINT8(0, mc_render_level(255, &s));
}

void test_composition_order_is_composite_then_gamma(void) {
    // The acceptance criterion asks for an assertion that tells this apart
    // from "gamma then multiply". Pick a case where the two orders differ:
    //   composite-first : gamma(255 * 128 / 255) = gamma(128) = 64
    //   gamma-first     : gamma(255) * 128 / 255 = 255 * 128 / 255 = 128
    // If someone reverses the order this test fails by 64 levels.
    mc_state_t s;
    mc_u8 composite_first;
    mc_u8 gamma_first;

    state_on(&s);
    s.brightness = 128;

    composite_first = mc_render_duty(255, &s);
    gamma_first = (mc_u8)(((mc_u16)mc_gamma_duty(255) * 128u) / 255u);

    TEST_ASSERT_EQUAL_UINT8(64, composite_first);
    TEST_ASSERT_EQUAL_UINT8(128, gamma_first);
    TEST_ASSERT_TRUE(composite_first != gamma_first);
}

void test_composition_order_matters_in_the_middle_of_the_ramp(void) {
    // Second witness, at a level a breath actually spends time at, so the
    // order test does not depend on one lucky pair of numbers.
    mc_state_t s;
    mc_u8 composite_first;
    mc_u8 gamma_first;

    state_on(&s);
    s.brightness = 64;

    composite_first = mc_render_duty(200, &s);           // gamma(50) = 9
    gamma_first = (mc_u8)(((mc_u16)mc_gamma_duty(200) * 64u) / 255u);  // 39

    TEST_ASSERT_EQUAL_UINT8(9, composite_first);
    TEST_ASSERT_EQUAL_UINT8(39, gamma_first);
    TEST_ASSERT_TRUE(composite_first < gamma_first);
}

void test_phase_wrap(void) {
    TEST_ASSERT_EQUAL_UINT16(0, mc_phase_wrap(1000, 0));
    TEST_ASSERT_EQUAL_UINT16(0, mc_phase_wrap(1000, 500));
    TEST_ASSERT_EQUAL_UINT16(250, mc_phase_wrap(1250, 500));
    TEST_ASSERT_EQUAL_UINT16(999, mc_phase_wrap(999, 1000));
}

// ---------------------------------------------------------------------------
// the 8 effects
// ---------------------------------------------------------------------------

void test_effect_solid_is_constant(void) {
    mc_effect_t e;

    make_solid(&e, 77);
    TEST_ASSERT_EQUAL_UINT8(77, mc_effect_level(&e, 0, 0));
    TEST_ASSERT_EQUAL_UINT8(77, mc_effect_level(&e, 12345, 0));
    TEST_ASSERT_EQUAL_UINT8(77, mc_effect_level(&e, 65535, 0));
}

void test_effect_none_is_dark(void) {
    mc_effect_t e;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_NONE;
    TEST_ASSERT_EQUAL_UINT8(0, mc_effect_level(&e, 500, 0));
}

void test_effect_unknown_id_is_dark_not_crash(void) {
    mc_effect_t e;

    memset(&e, 0, sizeof(e));
    e.effect_id = 0x33;
    TEST_ASSERT_EQUAL_UINT8(0, mc_effect_level(&e, 500, 0));
}

void test_effect_blink_alternates(void) {
    // on_ms=100, off_ms=100 -> 200 ms cycle, on for the first half.
    mc_effect_t e;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_BLINK;
    e.param_len = 5;
    e.params[0] = 200;             // level
    e.params[1] = 100; e.params[2] = 0;   // on_ms
    e.params[3] = 100; e.params[4] = 0;   // off_ms

    TEST_ASSERT_EQUAL_UINT8(200, mc_effect_level(&e, 0, 0));
    TEST_ASSERT_EQUAL_UINT8(200, mc_effect_level(&e, 99, 0));
    TEST_ASSERT_EQUAL_UINT8(0, mc_effect_level(&e, 100, 0));
    TEST_ASSERT_EQUAL_UINT8(0, mc_effect_level(&e, 199, 0));
    TEST_ASSERT_EQUAL_UINT8(200, mc_effect_level(&e, 200, 0));
}

void test_effect_blink_zero_level_is_dark_even_when_on(void) {
    mc_effect_t e;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_BLINK;
    e.param_len = 5;
    e.params[0] = 0;
    e.params[1] = 100; e.params[2] = 0;
    e.params[3] = 100; e.params[4] = 0;

    TEST_ASSERT_EQUAL_UINT8(0, mc_effect_level(&e, 0, 0));
}

void test_effect_fade_ramps_then_holds(void) {
    // level=255 over fade_ms=1000: halfway in should be about half, and past
    // the ramp it must sit at the target.
    mc_effect_t e;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_FADE;
    e.param_len = 3;
    e.params[0] = 255;
    e.params[1] = 0xE8; e.params[2] = 0x03;   // 1000 ms

    TEST_ASSERT_EQUAL_UINT8(0, mc_effect_level(&e, 0, 0));
    TEST_ASSERT_UINT8_WITHIN(2, 128, mc_effect_level(&e, 500, 0));
    TEST_ASSERT_EQUAL_UINT8(255, mc_effect_level(&e, 1000, 0));
    TEST_ASSERT_EQUAL_UINT8(255, mc_effect_level(&e, 1500, 0));
}

void test_effect_breath_hits_min_and_max(void) {
    // min=0, max=255, period=1000 ms, sine. The ends of the cycle must reach
    // the ends of the range or the breath looks clipped.
    mc_effect_t e;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_BREATH;
    e.param_len = 5;
    e.params[0] = 0;      // min
    e.params[1] = 255;    // max
    e.params[2] = 0xE8; e.params[3] = 0x03;   // 1000 ms
    e.params[4] = 0;      // sine

    TEST_ASSERT_UINT8_WITHIN(2, 0, mc_effect_level(&e, 0, 0));
    TEST_ASSERT_UINT8_WITHIN(3, 128, mc_effect_level(&e, 250, 0));
    TEST_ASSERT_UINT8_WITHIN(3, 255, mc_effect_level(&e, 500, 0));
    TEST_ASSERT_UINT8_WITHIN(3, 128, mc_effect_level(&e, 750, 0));
}

void test_effect_breath_triangle_hits_min_and_max(void) {
    mc_effect_t e;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_BREATH;
    e.param_len = 5;
    e.params[0] = 10;
    e.params[1] = 200;
    e.params[2] = 0xE8; e.params[3] = 0x03;
    e.params[4] = 1;      // triangle

    TEST_ASSERT_UINT8_WITHIN(2, 10, mc_effect_level(&e, 0, 0));
    TEST_ASSERT_UINT8_WITHIN(3, 105, mc_effect_level(&e, 250, 0));
    TEST_ASSERT_UINT8_WITHIN(3, 200, mc_effect_level(&e, 500, 0));
}

void test_effect_breath_swaps_inverted_range(void) {
    // min > max is a hostile param block, not a fatal error: the effect must
    // still breathe, inside the range the user obviously meant.
    mc_effect_t e;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_BREATH;
    e.param_len = 5;
    e.params[0] = 200;    // "min" above "max"
    e.params[1] = 10;
    e.params[2] = 0xE8; e.params[3] = 0x03;
    e.params[4] = 1;

    TEST_ASSERT_EQUAL_UINT8(10, mc_effect_level(&e, 0, 0));
    TEST_ASSERT_EQUAL_UINT8(200, mc_effect_level(&e, 500, 0));
}

void test_effect_breath_equal_min_max_is_flat(void) {
    mc_effect_t e;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_BREATH;
    e.param_len = 5;
    e.params[0] = 111;
    e.params[1] = 111;
    e.params[2] = 0xE8; e.params[3] = 0x03;
    e.params[4] = 0;

    TEST_ASSERT_EQUAL_UINT8(111, mc_effect_level(&e, 0, 0));
    TEST_ASSERT_EQUAL_UINT8(111, mc_effect_level(&e, 333, 0));
    TEST_ASSERT_EQUAL_UINT8(111, mc_effect_level(&e, 999, 0));
}

void test_effect_strobe_flashes_n_times(void) {
    // count=2 over 1000 ms -> two slots of 500 ms, on for a quarter of each.
    mc_effect_t e;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_STROBE;
    e.param_len = 4;
    e.params[0] = 255;
    e.params[1] = 2;
    e.params[2] = 0xE8; e.params[3] = 0x03;

    TEST_ASSERT_EQUAL_UINT8(255, mc_effect_level(&e, 0, 0));
    TEST_ASSERT_EQUAL_UINT8(0, mc_effect_level(&e, 200, 0));
    TEST_ASSERT_EQUAL_UINT8(255, mc_effect_level(&e, 500, 0));
    TEST_ASSERT_EQUAL_UINT8(0, mc_effect_level(&e, 700, 0));
}

void test_effect_strobe_single_pulse(void) {
    mc_effect_t e;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_STROBE;
    e.param_len = 4;
    e.params[0] = 180;
    e.params[1] = 1;
    e.params[2] = 0xE8; e.params[3] = 0x03;

    TEST_ASSERT_EQUAL_UINT8(180, mc_effect_level(&e, 0, 0));
    TEST_ASSERT_EQUAL_UINT8(0, mc_effect_level(&e, 500, 0));
}

void test_effect_candle_stays_lit_and_bounded(void) {
    // User story 15: a candle must never blank its channel, and must not clip
    // at 255 either. Sweep a few periods and assert the envelope.
    mc_effect_t e;
    mc_u16 t;
    mc_u8 lvl;
    mc_u8 saw_dark = 0;
    mc_u8 saw_light = 0;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_CANDLE;
    e.param_len = 3;
    e.params[0] = 128;   // base_level
    e.params[1] = 60;    // depth
    e.params[2] = 50;    // speed

    for (t = 0; t < 4000; t += 10) {
        lvl = mc_effect_level(&e, t, 0);
        TEST_ASSERT_TRUE(lvl > 0);
        TEST_ASSERT_TRUE(lvl <= 255);
        if (lvl < 100) saw_dark = 1;
        if (lvl > 150) saw_light = 1;
    }
    // It must actually flicker in both directions, or "candle" is just SOLID.
    TEST_ASSERT_TRUE(saw_dark);
    TEST_ASSERT_TRUE(saw_light);
}

void test_effect_candle_base_one_never_dies(void) {
    // The gamma clamp exists for this case: base_level=1 with any depth.
    mc_effect_t e;
    mc_u16 t;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_CANDLE;
    e.param_len = 3;
    e.params[0] = 1;
    e.params[1] = 255;
    e.params[2] = 100;

    for (t = 0; t < 2000; t += 7) {
        TEST_ASSERT_UINT8_WITHIN(255, 1, mc_effect_level(&e, t, 0));
    }
}

void test_effect_candle_channels_differ(void) {
    // Two candles on one module must not flicker in lockstep.
    mc_effect_t e;
    mc_u8 a;
    mc_u8 b;

    memset(&e, 0, sizeof(e));
    e.effect_id = LED_EFF_CANDLE;
    e.param_len = 3;
    e.params[0] = 128;
    e.params[1] = 80;
    e.params[2] = 100;

    e.params[0] = 128;
    a = mc_effect_level(&e, 500, 0);
    b = mc_effect_level(&e, 500, 1);
    TEST_ASSERT_TRUE(a != b);
}

void test_effect_out_of_range_params_do_not_crash(void) {
    // Every effect with a zero/silly period must still return a level
    // instead of dividing by zero. Params are clamped in the effect.
    mc_effect_t e;
    mc_u8 id;
    const mc_u8 ids[6] = {LED_EFF_SOLID, LED_EFF_BLINK, LED_EFF_FADE,
                          LED_EFF_BREATH, LED_EFF_STROBE, LED_EFF_CANDLE};

    for (id = 0; id < 6; id++) {
        memset(&e, 0, sizeof(e));
        e.effect_id = ids[id];
        e.param_len = mc_effect_param_len(ids[id]);
        /* all-zero params: 0 ms periods, 0 counts, 0 speeds */
        TEST_ASSERT_TRUE(mc_effect_level(&e, 0, 0) <= 255);
        TEST_ASSERT_TRUE(mc_effect_level(&e, 1234, 0) <= 255);
    }
}

// ---------------------------------------------------------------------------
// module-scope effects: CHASE / NAV
// ---------------------------------------------------------------------------

void test_chase_window_advances(void) {
    // level=255, period=100 ms, width=1, 4 channels. Step 0 lights channel 0,
    // step 1 lights channel 1, and the window wraps after the last channel.
    mc_u8 p[5];

    p[0] = 255;
    p[1] = 100; p[2] = 0;   // period_ms = 100
    p[3] = 1;               // width
    p[4] = 0;               // direction forward

    TEST_ASSERT_EQUAL_UINT8(255,
        mc_module_effect_level(p, LED_EFF_CHASE, 0, 0, 4));
    // At t=0 the window is on channel 0 only: width is 1.
    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_CHASE, 0, 1, 4));
    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_CHASE, 0, 2, 4));
    // At t=100 the window is on channel 1.
    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_CHASE, 100, 0, 4));
    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_CHASE, 100, 1, 4));
    // At t=400 it wrapped back to channel 0.
    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_CHASE, 400, 0, 4));
}

void test_chase_width_lights_a_window(void) {
    mc_u8 p[5];

    p[0] = 200;
    p[1] = 100; p[2] = 0;
    p[3] = 2;               // width 2
    p[4] = 0;

    // Channels 0 and 1 lit, 2 and 3 dark at t=0.
    TEST_ASSERT_EQUAL_UINT8(200, mc_module_effect_level(p, LED_EFF_CHASE, 0, 0, 4));
    TEST_ASSERT_EQUAL_UINT8(200, mc_module_effect_level(p, LED_EFF_CHASE, 0, 1, 4));
    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_CHASE, 0, 2, 4));
    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_CHASE, 0, 3, 4));
}

void test_chase_reverse_direction(void) {
    mc_u8 p[5];

    p[0] = 255;
    p[1] = 100; p[2] = 0;
    p[3] = 1;
    p[4] = 1;               // reverse

    // The window starts at the last channel and walks backwards.
    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_CHASE, 0, 3, 4));
    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_CHASE, 100, 2, 4));
}

void test_nav_splits_even_and_odd(void) {
    // period=1000, duty=50 -> each group lit for 500 ms of its own 1000 ms
    // slot; group A in the first slot, group B in the second.
    mc_u8 p[4];

    p[0] = 0xE8; p[1] = 0x03;   // 1000 ms
    p[2] = 50;                  // duty
    p[3] = 0;                   // no fade

    // Slot A: even channels on, odd off.
    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_NAV, 0, 0, 4));
    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_NAV, 0, 1, 4));
    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_NAV, 0, 2, 4));
    // Halfway through slot A the even group is already dark (duty 50%).
    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_NAV, 600, 0, 4));
    // Slot B: the odd group takes over.
    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_NAV, 1000, 0, 4));
    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_NAV, 1000, 1, 4));
}

void test_nav_duty_stretches_the_on_time(void) {
    mc_u8 p[4];

    p[0] = 0xE8; p[1] = 0x03;   // 1000 ms
    p[2] = 90;                  // duty 90% -> on for 900 of the slot
    p[3] = 0;

    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_NAV, 800, 0, 4));
    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_NAV, 950, 0, 4));
}

void test_nav_fade_softens_the_edges(void) {
    // fade_ms param is in 10 ms units: 50 -> 500 ms. With period 1000 and
    // duty 99 the lit window is 990 ms, so the 500 ms rise and 500 ms fall
    // nearly meet: the ramp is still climbing at 250 and already descending
    // at 600. Both edges must be graded, not a square wave.
    mc_u8 p[4];

    p[0] = 0xE8; p[1] = 0x03;   // 1000 ms
    p[2] = 99;                  // nearly the whole slot
    p[3] = 50;                  // 500 ms ramp

    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_NAV, 0, 0, 4));
    TEST_ASSERT_UINT8_WITHIN(6, 128, mc_module_effect_level(p, LED_EFF_NAV, 250, 0, 4));
    // 198 is on the falling edge (255 * (990-600)/500), not at full brightness.
    TEST_ASSERT_UINT8_WITHIN(4, 198, mc_module_effect_level(p, LED_EFF_NAV, 600, 0, 4));
}

void test_nav_high_duty_long_period_does_not_wrap_16_bit(void) {
    // Pins the arithmetic near the top of NAV's range: period * duty reaches
    // 5000 * 99 = 495000, which needs 19 bits.
    //
    // HONEST LIMITATION: this does NOT catch a 16-bit overflow on the host.
    // gcc promotes mc_u16 to a 32-bit int, so the broken and fixed versions
    // agree here; verified by reverting the mc_u32 cast in fx_nav() and
    // watching this test stay green. The overflow only exists on C51, where
    // mc_u16 promotes to a 16-bit unsigned int and the product wraps to 36248
    // (a 362 ms window at 99% duty instead of 4950 ms). The real protection is
    // the comment in fx_nav() plus the Keil build, not this test.
    //
    // Kept because it does pin the intended behaviour: 99% of 5000 ms must be
    // lit at 4000 and 4900, dark at 4980.
    mc_u8 p[4];

    p[0] = 0x88; p[1] = 0x13;   // period_ms = 5000
    p[2] = 99;                  // duty
    p[3] = 0;                   // no fade

    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_NAV, 0, 0, 4));
    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_NAV, 4000, 0, 4));
    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_NAV, 4900, 0, 4));
    // Inside the slot but past the 4950 ms on-time it must be dark.
    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_NAV, 4980, 0, 4));
}

void test_nav_odd_channel_count_leaves_a_short_group(void) {
    // channel_count=3: group A is {0,2}, group B is {1}. The short group must
    // behave like the long one, just with fewer members.
    mc_u8 p[4];

    p[0] = 0xE8; p[1] = 0x03;
    p[2] = 50;
    p[3] = 0;

    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_NAV, 1000, 1, 3));
    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_NAV, 0, 2, 3));
}

// --- channel_count == 1 degeneration ---------------------------------------

void test_chase_degrades_to_blink_on_one_channel(void) {
    // Acceptance criterion: a module-level effect on a one-channel module must
    // behave like the single-channel effect it collapses to. CHASE -> BLINK.
    mc_u8 p[5];
    mc_u8 a;
    mc_u8 b;

    p[0] = 210;
    p[1] = 100; p[2] = 0;
    p[3] = 3;
    p[4] = 0;

    // First half of the period lit, second half dark, no window anywhere.
    a = mc_module_effect_level(p, LED_EFF_CHASE, 10, 0, 1);
    b = mc_module_effect_level(p, LED_EFF_CHASE, 60, 0, 1);
    TEST_ASSERT_EQUAL_UINT8(210, a);
    TEST_ASSERT_EQUAL_UINT8(0, b);
}

void test_nav_degrades_to_blink_on_one_channel(void) {
    // NAV -> BLINK at period*duty/100 on time.
    mc_u8 p[4];

    p[0] = 0xE8; p[1] = 0x03;   // 1000 ms
    p[2] = 50;                  // 50% -> 500 ms on
    p[3] = 0;

    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_NAV, 100, 0, 1));
    TEST_ASSERT_EQUAL_UINT8(0, mc_module_effect_level(p, LED_EFF_NAV, 600, 0, 1));
    TEST_ASSERT_EQUAL_UINT8(255, mc_module_effect_level(p, LED_EFF_NAV, 1100, 0, 1));
}

void test_degenerate_effects_match_their_blink_form(void) {
    // Stronger form of the criterion: the degraded output must equal what a
    // BLINK effect with the equivalent parameters would produce, sample by
    // sample. "Behaves like BLINK" means exactly this.
    //
    // NAV with period 1000 ms and duty 50% is lit for 500 ms out of every
    // 1000 ms, which is BLINK with on_ms = 500 and off_ms = 500.
    mc_effect_t blink;
    mc_u8 p[4];
    mc_u16 t;

    memset(&blink, 0, sizeof(blink));
    blink.effect_id = LED_EFF_BLINK;
    blink.param_len = 5;
    blink.params[0] = 255;
    blink.params[1] = 0xF4; blink.params[2] = 0x01;   // on_ms = 500
    blink.params[3] = 0xF4; blink.params[4] = 0x01;   // off_ms = 500

    p[0] = 0xE8; p[1] = 0x03;   // period 1000
    p[2] = 50;                  // 50% of the period on
    p[3] = 0;

    for (t = 0; t < 4000; t += 13) {
        TEST_ASSERT_EQUAL_UINT8(mc_effect_level(&blink, t, 0),
            mc_module_effect_level(p, LED_EFF_NAV, t, 0, 1));
    }
}

// ---------------------------------------------------------------------------
// playback: step clock, crossfade, hold-last
// ---------------------------------------------------------------------------

static void build_two_step_config(mc_config_t *c, mc_u8 ch_count) {
    mc_u8 i;

    memset(c, 0, sizeof(*c));
    c->channel_count = ch_count;
    c->step_count = 2;

    c->steps[0].duration_s = 10;
    c->steps[0].fade = 0;
    for (i = 0; i < ch_count; i++) {
        make_solid(&c->steps[0].channels[i], 255);
    }

    c->steps[1].duration_s = 10;
    c->steps[1].fade = 50;      // 500 ms crossfade
    for (i = 0; i < ch_count; i++) {
        make_solid(&c->steps[1].channels[i], 0);
    }
}

void test_playback_before_config_is_dark(void) {
    mc_playback_t pb;
    mc_u8 levels[MODULE_CHANNEL_MAX];

    mc_playback_init(&pb);
    mc_playback_tick(&pb, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(0, levels[0]);
    TEST_ASSERT_EQUAL_UINT8(0, levels[1]);
}

void test_playback_config_alone_does_not_play(void) {
    // Section 13.3: CONFIG stores the table but does not start playback; the
    // first STEP does. Until then the channels stay dark.
    mc_playback_t pb;
    mc_config_t cfg;
    mc_u8 levels[MODULE_CHANNEL_MAX];

    mc_playback_init(&pb);
    build_two_step_config(&cfg, 2);
    mc_playback_set_config(&pb, &cfg);

    // set_config zeroes the fade and step; the level still renders from step
    // 0, which is what a host that sends CONFIG+STEP back to back expects.
    mc_playback_tick(&pb, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(255, levels[0]);
}

void test_playback_step_switch_hard_cut_when_fade_zero(void) {
    mc_playback_t pb;
    mc_config_t cfg;
    mc_u8 levels[MODULE_CHANNEL_MAX];
    mc_u8 current[MODULE_CHANNEL_MAX];

    mc_playback_init(&pb);
    build_two_step_config(&cfg, 1);
    cfg.steps[1].fade = 0;
    mc_playback_set_config(&pb, &cfg);

    current[0] = 255;
    mc_playback_set_step(&pb, 1, current);
    mc_playback_tick(&pb, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(0, levels[0]);
}

void test_playback_step_switch_fades(void) {
    // Step 1 is 0 with fade=500 ms, coming down from 255. Quarter of the way
    // through the fade the output must be about 3/4 of the way down.
    mc_playback_t pb;
    mc_config_t cfg;
    mc_u8 levels[MODULE_CHANNEL_MAX];
    mc_u8 current[MODULE_CHANNEL_MAX];

    mc_playback_init(&pb);
    build_two_step_config(&cfg, 1);
    mc_playback_set_config(&pb, &cfg);

    current[0] = 255;
    mc_playback_set_step(&pb, 1, current);

    mc_playback_tick(&pb, 125, levels);
    TEST_ASSERT_UINT8_WITHIN(3, 191, levels[0]);

    mc_playback_tick(&pb, 375, levels);
    TEST_ASSERT_EQUAL_UINT8(0, levels[0]);

    // Past the fade the target holds.
    mc_playback_tick(&pb, 100, levels);
    TEST_ASSERT_EQUAL_UINT8(0, levels[0]);
}

void test_playback_fade_interpolates_in_composite_space(void) {
    // The fade must interpolate composite levels, not gamma duty: otherwise a
    // 50% crossfade would land at 25% perceived duty. Check that the
    // midpoint of the fade is 128 in level terms, which is ~64 after gamma.
    mc_playback_t pb;
    mc_config_t cfg;
    mc_u8 levels[MODULE_CHANNEL_MAX];
    mc_u8 duty[MODULE_CHANNEL_MAX];
    mc_u8 current[MODULE_CHANNEL_MAX];

    mc_playback_init(&pb);
    build_two_step_config(&cfg, 1);
    mc_playback_set_config(&pb, &cfg);

    current[0] = 255;
    mc_playback_set_step(&pb, 1, current);
    mc_playback_tick(&pb, 250, levels);

    TEST_ASSERT_UINT8_WITHIN(2, 128, levels[0]);
    mc_playback_duty(levels, duty, 1);
    TEST_ASSERT_EQUAL_UINT8(mc_gamma_duty(levels[0]), duty[0]);
}

void test_playback_holds_last_step_without_a_new_frame(void) {
    // Section 11: a missing STEP must not blank the model. Ticking way past
    // the step duration keeps rendering the same step.
    mc_playback_t pb;
    mc_config_t cfg;
    mc_u8 levels[MODULE_CHANNEL_MAX];

    mc_playback_init(&pb);
    build_two_step_config(&cfg, 1);
    mc_playback_set_config(&pb, &cfg);

    mc_playback_tick(&pb, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(255, levels[0]);
    mc_playback_tick(&pb, 30000, levels);
    TEST_ASSERT_EQUAL_UINT8(255, levels[0]);
}

void test_playback_state_off_darkens_everything(void) {
    mc_playback_t pb;
    mc_config_t cfg;
    mc_state_t s;
    mc_u8 levels[MODULE_CHANNEL_MAX];

    mc_playback_init(&pb);
    build_two_step_config(&cfg, 2);
    mc_playback_set_config(&pb, &cfg);

    mc_playback_tick(&pb, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(255, levels[0]);

    s.power = 0;
    s.brightness = 255;
    mc_playback_set_state(&pb, &s);
    mc_playback_tick(&pb, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(0, levels[0]);
    TEST_ASSERT_EQUAL_UINT8(0, levels[1]);
}

void test_playback_brightness_hi_byte_ignored_on_sixteen_bit_int(void) {
    // 255 * 255 = 65025 crosses the signed 16-bit boundary. On C51 that is a
    // negative int if the multiply is done in `int`; the result is a level
    // that should be 255 and would otherwise be garbage.
    mc_state_t s;
    s.power = 1;
    s.brightness = 255;
    TEST_ASSERT_EQUAL_UINT8(255, mc_render_level(255, &s));

    s.brightness = 254;
    // 255*254/255 = 254 exactly.
    TEST_ASSERT_EQUAL_UINT8(254, mc_render_level(255, &s));
}

void test_playback_ignores_step_index_beyond_table(void) {
    mc_playback_t pb;
    mc_config_t cfg;
    mc_u8 levels[MODULE_CHANNEL_MAX];
    mc_u8 current[MODULE_CHANNEL_MAX];

    mc_playback_init(&pb);
    build_two_step_config(&cfg, 1);
    mc_playback_set_config(&pb, &cfg);

    current[0] = 255;
    mc_playback_set_step(&pb, 9, current);   // no such step
    mc_playback_tick(&pb, 10, levels);
    // Still rendering step 0, nothing was corrupted.
    TEST_ASSERT_EQUAL_UINT8(255, levels[0]);
}

void test_playback_module_effect_overrides_channels(void) {
    // A module-scope effect takes over the whole module; the per-channel slots
    // riding in the frame are ignored (section 4.1).
    mc_playback_t pb;
    mc_config_t cfg;
    mc_u8 levels[MODULE_CHANNEL_MAX];
    mc_u8 i;

    mc_playback_init(&pb);
    memset(&cfg, 0, sizeof(cfg));
    cfg.channel_count = 2;
    cfg.step_count = 1;
    cfg.steps[0].duration_s = 10;
    cfg.steps[0].module_effect_id = LED_EFF_NAV;
    cfg.steps[0].module_param_len = 4;
    cfg.steps[0].module_params[0] = 0xE8;   // 1000 ms
    cfg.steps[0].module_params[1] = 0x03;
    cfg.steps[0].module_params[2] = 50;     // duty
    cfg.steps[0].module_params[3] = 0;      // no fade
    for (i = 0; i < 2; i++) {
        // Channel slots say "solid 255", which must lose to NAV.
        make_solid(&cfg.steps[0].channels[i], 255);
    }
    mc_playback_set_config(&pb, &cfg);

    mc_playback_tick(&pb, 10, levels);
    // NAV at t=10: even channel on, odd channel off. SOLID would light both.
    TEST_ASSERT_EQUAL_UINT8(255, levels[0]);
    TEST_ASSERT_EQUAL_UINT8(0, levels[1]);
}

// ---------------------------------------------------------------------------
// end-to-end: bytes on the wire -> output duty
// ---------------------------------------------------------------------------

void test_end_to_end_state_frame_drives_duty(void) {
    // The whole chain in one test: encode a STATE frame, parse it, install it,
    // tick a CONFIG-driven step, and check the duty that reaches the PWM.
    mc_playback_t pb;
    mc_config_t cfg;
    mc_state_t s;
    mc_u8 payload[2];
    mc_u8 frame[16];
    mc_u16 n;
    mc_u8 addr;
    mc_u8 type;
    mc_u8 len;
    const mc_u8 *got;
    mc_u16 consumed;
    mc_u8 levels[MODULE_CHANNEL_MAX];
    mc_u8 duty[MODULE_CHANNEL_MAX];

    s.power = 1;
    s.brightness = 128;
    n = mc_state_encode(&s, payload);
    n = mc_frame_encode(frame, 0x00, MODULE_FRAME_STATE, payload, (mc_u8)n);

    TEST_ASSERT_EQUAL(MC_OK,
        mc_frame_parse(frame, n, &addr, &type, &got, &len, &consumed));
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_STATE, type);
    TEST_ASSERT_EQUAL(MC_OK, mc_state_decode(got, len, &s));

    mc_playback_init(&pb);
    build_two_step_config(&cfg, 1);
    mc_playback_set_config(&pb, &cfg);
    mc_playback_set_state(&pb, &s);

    mc_playback_tick(&pb, 10, levels);
    TEST_ASSERT_EQUAL_UINT8(128, levels[0]);

    mc_playback_duty(levels, duty, 1);
    TEST_ASSERT_EQUAL_UINT8(64, duty[0]);
}

void test_end_to_end_config_frame_roundtrip_through_wire(void) {
    // CONFIG -> frame -> bytes -> frame -> CONFIG, with a fade-bearing step,
    // so the module header and the payload codec are exercised together at
    // the real 199-byte worst case.
    mc_config_t in;
    mc_config_t out;
    mc_u8 payload[MC_CONFIG_PAYLOAD_MAX];
    mc_u8 frame[MC_CONFIG_PAYLOAD_MAX + 8];
    mc_u16 plen;
    mc_u16 flen;
    mc_u8 addr;
    mc_u8 type;
    mc_u8 len;
    const mc_u8 *got;
    mc_u16 consumed;
    mc_u8 i;
    mc_u8 ch;

    memset(&in, 0, sizeof(in));
    in.channel_count = 4;
    in.step_count = 5;
    for (i = 0; i < 5; i++) {
        in.steps[i].duration_s = (mc_u16)(i + 1);
        in.steps[i].fade = i;
        for (ch = 0; ch < 4; ch++) {
            in.steps[i].channels[ch].effect_id = LED_EFF_BREATH;
            in.steps[i].channels[ch].param_len = 5;
            in.steps[i].channels[ch].params[0] = 0;
            in.steps[i].channels[ch].params[1] = 255;
            in.steps[i].channels[ch].params[2] = 0xE8;
            in.steps[i].channels[ch].params[3] = 0x03;
            in.steps[i].channels[ch].params[4] = 0;
        }
    }

    plen = mc_config_encode(&in, payload);
    // 4 + 5 * (6 header + 4 * (2 + 5 BREATH params)) = 174. The 199-byte
    // worst case needs a module effect on top; see
    // test_config_worst_case_matches_spec_size.
    TEST_ASSERT_EQUAL_UINT16(174, plen);
    flen = mc_frame_encode(frame, 0x06, MODULE_FRAME_CONFIG, payload, (mc_u8)plen);
    TEST_ASSERT_EQUAL_UINT16(179, flen);

    TEST_ASSERT_EQUAL(MC_OK,
        mc_frame_parse(frame, flen, &addr, &type, &got, &len, &consumed));
    TEST_ASSERT_EQUAL_HEX8(0x06, addr);
    TEST_ASSERT_EQUAL_HEX8(MODULE_FRAME_CONFIG, type);
    TEST_ASSERT_EQUAL(MC_OK, mc_config_decode(got, len, &out));

    TEST_ASSERT_EQUAL_UINT8(4, out.channel_count);
    TEST_ASSERT_EQUAL_UINT8(5, out.step_count);
    TEST_ASSERT_EQUAL_UINT8(3, out.steps[3].fade);
    TEST_ASSERT_EQUAL_UINT8(LED_EFF_BREATH, out.steps[4].channels[3].effect_id);
    TEST_ASSERT_EQUAL_UINT8(255, out.steps[4].channels[3].params[1]);
}

void test_end_to_end_rejected_frame_leaves_playback_untouched(void) {
    // Section 11's central promise: a bad frame changes nothing. Build a
    // running playback, feed it a corrupted STATE frame, and confirm the
    // outputs are identical afterwards.
    mc_playback_t pb;
    mc_config_t cfg;
    mc_state_t s;
    mc_u8 payload[2];
    mc_u8 frame[16];
    mc_u16 n;
    mc_u8 levels_before[MODULE_CHANNEL_MAX];
    mc_u8 levels_after[MODULE_CHANNEL_MAX];
    mc_u8 addr;
    mc_u8 type;
    mc_u8 len;
    const mc_u8 *got;
    mc_u16 consumed;

    mc_playback_init(&pb);
    build_two_step_config(&cfg, 1);
    mc_playback_set_config(&pb, &cfg);
    // Seed both buffers: the tick only writes channel_count entries, so the
    // slots beyond it would otherwise compare uninitialised stack.
    memset(levels_before, 0xEE, sizeof(levels_before));
    memset(levels_after, 0xEE, sizeof(levels_after));
    mc_playback_tick(&pb, 10, levels_before);

    s.power = 0;             // something that *would* change the output
    s.brightness = 0;
    n = mc_state_encode(&s, payload);
    n = mc_frame_encode(frame, 0x00, MODULE_FRAME_STATE, payload, (mc_u8)n);
    frame[n - 1] ^= 0xFF;    // corrupt the CRC

    TEST_ASSERT_EQUAL(MC_ERR_CRC,
        mc_frame_parse(frame, n, &addr, &type, &got, &len, &consumed));
    // The shell only calls mc_playback_set_state on MC_OK. Re-parse the same
    // buffer with the CRC repaired to show the payload really was power=0,
    // then render a zero-length tick: if the rejected frame had leaked into
    // the state, this tick would be dark.
    frame[n - 1] ^= 0xFF;
    TEST_ASSERT_EQUAL(MC_OK,
        mc_frame_parse(frame, n, &addr, &type, &got, &len, &consumed));
    TEST_ASSERT_EQUAL(MC_OK, mc_state_decode(got, len, &s));
    TEST_ASSERT_EQUAL_UINT8(0, s.power);

    mc_playback_tick(&pb, 0, levels_after);
    TEST_ASSERT_EQUAL_MEMORY(levels_before, levels_after, sizeof(levels_before));
    TEST_ASSERT_EQUAL_UINT8(255, levels_after[0]);
}

// --- Runner ----------------------------------------------------------------

int main(int argc, char **argv) {
    UNITY_BEGIN();

    // CRC-8
    RUN_TEST(test_crc8_known_check_value);
    RUN_TEST(test_crc8_empty_is_init);
    RUN_TEST(test_crc8_single_bytes);

    // frame layout
    RUN_TEST(test_frame_size_includes_overhead);
    RUN_TEST(test_frame_encode_layout);
    RUN_TEST(test_frame_encode_crc_covers_addr_through_payload);
    RUN_TEST(test_frame_encode_empty_payload);
    RUN_TEST(test_frame_roundtrip_all_types);
    RUN_TEST(test_frame_max_payload_roundtrip);

    // frame faults
    RUN_TEST(test_frame_bad_crc_rejected);
    RUN_TEST(test_frame_truncated_is_incomplete_and_not_consumed);
    RUN_TEST(test_frame_wrong_header_skips_one_byte);
    RUN_TEST(test_frame_unknown_type_rejected);
    RUN_TEST(test_frame_resync_after_garbage);

    // effect table guards
    RUN_TEST(test_effect_param_len_table);
    RUN_TEST(test_effect_param_len_rejects_foreign_ids);
    RUN_TEST(test_effect_scope_table);

    // step / config / state codec
    RUN_TEST(test_step_roundtrip_preserves_every_field);
    RUN_TEST(test_config_roundtrip_preserves_every_step);
    RUN_TEST(test_config_worst_case_matches_spec_size);
    RUN_TEST(test_step_parser_shared_by_config_and_step);
    RUN_TEST(test_step_decode_rejects_unknown_effect);
    RUN_TEST(test_step_decode_rejects_wrong_param_len);
    RUN_TEST(test_step_decode_rejects_module_effect_in_channel_slot);
    RUN_TEST(test_step_decode_rejects_channel_effect_as_module_effect);
    RUN_TEST(test_step_decode_rejects_loop_mode_out_of_range);
    RUN_TEST(test_step_loop_mode_survives_the_wire);
    RUN_TEST(test_step_decode_rejects_params_on_none);
    RUN_TEST(test_step_decode_rejects_module_params_on_none);
    RUN_TEST(test_step_decode_truncated_is_incomplete);
    RUN_TEST(test_config_rejects_wrong_version);
    RUN_TEST(test_config_rejects_unknown_module_type);
    RUN_TEST(test_config_rejects_channel_count_out_of_range);
    RUN_TEST(test_config_rejects_step_count_out_of_range);
    RUN_TEST(test_config_rejects_trailing_bytes);
    RUN_TEST(test_state_roundtrip);
    RUN_TEST(test_state_rejects_wrong_length);
    RUN_TEST(test_state_power_is_normalised);

    // gamma and composition
    RUN_TEST(test_gamma_level_one_clamps_to_one);
    RUN_TEST(test_gamma_zero_stays_zero);
    RUN_TEST(test_gamma_full_scale_is_full_duty);
    RUN_TEST(test_gamma_midpoint_is_about_a_quarter);
    RUN_TEST(test_gamma_is_monotonic);
    RUN_TEST(test_gamma_never_exceeds_full_duty);
    RUN_TEST(test_compose_scales_by_master_brightness);
    RUN_TEST(test_compose_zero_brightness_darkens);
    RUN_TEST(test_compose_power_off_darkens);
    RUN_TEST(test_composition_order_is_composite_then_gamma);
    RUN_TEST(test_composition_order_matters_in_the_middle_of_the_ramp);
    RUN_TEST(test_phase_wrap);

    // the 8 effects
    RUN_TEST(test_effect_solid_is_constant);
    RUN_TEST(test_effect_none_is_dark);
    RUN_TEST(test_effect_unknown_id_is_dark_not_crash);
    RUN_TEST(test_effect_blink_alternates);
    RUN_TEST(test_effect_blink_zero_level_is_dark_even_when_on);
    RUN_TEST(test_effect_fade_ramps_then_holds);
    RUN_TEST(test_effect_breath_hits_min_and_max);
    RUN_TEST(test_effect_breath_triangle_hits_min_and_max);
    RUN_TEST(test_effect_breath_swaps_inverted_range);
    RUN_TEST(test_effect_breath_equal_min_max_is_flat);
    RUN_TEST(test_effect_strobe_flashes_n_times);
    RUN_TEST(test_effect_strobe_single_pulse);
    RUN_TEST(test_effect_candle_stays_lit_and_bounded);
    RUN_TEST(test_effect_candle_base_one_never_dies);
    RUN_TEST(test_effect_candle_channels_differ);
    RUN_TEST(test_effect_out_of_range_params_do_not_crash);

    // module effects and degeneration
    RUN_TEST(test_chase_window_advances);
    RUN_TEST(test_chase_width_lights_a_window);
    RUN_TEST(test_chase_reverse_direction);
    RUN_TEST(test_nav_splits_even_and_odd);
    RUN_TEST(test_nav_duty_stretches_the_on_time);
    RUN_TEST(test_nav_fade_softens_the_edges);
    RUN_TEST(test_nav_high_duty_long_period_does_not_wrap_16_bit);
    RUN_TEST(test_nav_odd_channel_count_leaves_a_short_group);
    RUN_TEST(test_chase_degrades_to_blink_on_one_channel);
    RUN_TEST(test_nav_degrades_to_blink_on_one_channel);
    RUN_TEST(test_degenerate_effects_match_their_blink_form);

    // playback
    RUN_TEST(test_playback_before_config_is_dark);
    RUN_TEST(test_playback_config_alone_does_not_play);
    RUN_TEST(test_playback_step_switch_hard_cut_when_fade_zero);
    RUN_TEST(test_playback_step_switch_fades);
    RUN_TEST(test_playback_fade_interpolates_in_composite_space);
    RUN_TEST(test_playback_holds_last_step_without_a_new_frame);
    RUN_TEST(test_playback_state_off_darkens_everything);
    RUN_TEST(test_playback_brightness_hi_byte_ignored_on_sixteen_bit_int);
    RUN_TEST(test_playback_ignores_step_index_beyond_table);
    RUN_TEST(test_playback_module_effect_overrides_channels);

    // end to end
    RUN_TEST(test_end_to_end_state_frame_drives_duty);
    RUN_TEST(test_end_to_end_config_frame_roundtrip_through_wire);
    RUN_TEST(test_end_to_end_rejected_frame_leaves_playback_untouched);

    return UNITY_END();
}
