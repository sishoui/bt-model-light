// Unity tests for the firmware config module (T6 / #26).
//
// Coverage:
//   - Factory default: build, validate, encode, decode round-trip.
//   - Empty config: validate, encode (small blob), decode round-trip.
//   - All pins off (group_count = 0 body, ADR-0028): validate / encode / decode OK.
//   - Encode -> decode preserves every field (8 pins, groups, steps,
//     layers, params) for a hand-built config.
//   - Corruption detection: flip a byte in the body -> CRC error (0x01).
//   - Corruption: bad magic -> ERR_INTERNAL_ERROR (0x07).
//   - Corruption: version mismatch -> ERR_INVALID_PARAMETER (0x04).
//   - Validation: led_end < led_start -> 0x04; unknown effect -> 0x04;
//     duration out of range -> 0x04; layer_count 0 -> 0x03.
//   - param_len mismatch -> 0x04.
//   - effectRenderPixel / config_decode_params basic sanity.

#include <unity.h>
#include "config.h"
#include "effects.h"

#include <string.h>

extern "C" void setUp(void) {}
extern "C" void tearDown(void) {}

// Recompute the trailing CRC after a test patches a byte (mirrors config_encode).
static void fix_crc(uint8_t *buf, size_t total) {
    uint16_t crc = crc16_ccitt(buf, total - 2);
    buf[total - 2] = (uint8_t)(crc & 0xFF);
    buf[total - 1] = (uint8_t)((crc >> 8) & 0xFF);
}

// Build a minimal valid config: one pin, one group, one step, one SOLID layer.
static void build_minimal(device_config_t *c) {
    config_init_empty(c);
    config_pin_t *p = &c->pins[0];
    p->group_count = 1;
    config_group_t *g = &p->groups[0];
    g->led_start = 0;
    g->led_end = 9;
    g->step_count = 1;
    config_step_t *s = &g->steps[0];
    s->duration = 5;
    s->transition = CONFIG_TRANSITION_NONE;
    s->loop_mode = CONFIG_LOOP_LOOP;
    s->layer_count = 1;
    config_layer_t *l = &s->layers[0];
    l->effect_id = EFF_SOLID;
    l->param_len = (uint8_t)config_effect_param_size(EFF_SOLID);
    // SOLID params: color(R,G,B) + brightness
    l->params[0] = 0x12; l->params[1] = 0x34; l->params[2] = 0x56;
    l->params[3] = 200;
}

// ---- factory default -----------------------------------------------------

void test_factory_default_validates(void) {
    device_config_t c;
    config_load_factory_default(&c);
    TEST_ASSERT_EQUAL_UINT8(0, config_validate(&c));
    TEST_ASSERT_EQUAL_UINT8(CONFIG_VERSION, c.version);
    for (int pin = 0; pin < PIN_COUNT; pin++) {
        TEST_ASSERT_EQUAL_UINT8(1, c.pins[pin].group_count);
        TEST_ASSERT_EQUAL_UINT8(1, c.pins[pin].groups[0].step_count);
        TEST_ASSERT_EQUAL_UINT8(EFF_BREATH, c.pins[pin].groups[0].steps[0].layers[0].effect_id);
    }
}

void test_factory_default_roundtrip(void) {
    device_config_t c, d;
    config_load_factory_default(&c);
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    TEST_ASSERT_TRUE(n > 0);
    TEST_ASSERT_EQUAL_UINT8(0, err);
    uint8_t rc = config_decode(buf, n, &d);
    TEST_ASSERT_EQUAL_UINT8(0, rc);
    // Spot-check a field deep in the config.
    TEST_ASSERT_EQUAL_UINT8(c.pins[7].groups[0].steps[0].layers[0].effect_id,
                            d.pins[7].groups[0].steps[0].layers[0].effect_id);
    TEST_ASSERT_EQUAL_UINT8(c.pins[7].groups[0].led_end,
                            d.pins[7].groups[0].led_end);
    TEST_ASSERT_EQUAL_UINT16(c.pins[0].groups[0].steps[0].duration,
                             d.pins[0].groups[0].steps[0].duration);
    TEST_ASSERT_EQUAL_UINT8(c.pins[3].groups[0].steps[0].layers[0].params[6],
                            d.pins[3].groups[0].steps[0].layers[0].params[6]);
}

// ---- minimal roundtrip ---------------------------------------------------

void test_minimal_roundtrip(void) {
    device_config_t c, d;
    build_minimal(&c);
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    TEST_ASSERT_TRUE(n > 0);
    TEST_ASSERT_EQUAL_UINT8(0, config_decode(buf, n, &d));
    TEST_ASSERT_EQUAL_UINT8(1, d.pins[0].group_count);
    TEST_ASSERT_EQUAL_UINT8(0, d.pins[0].groups[0].led_start);
    TEST_ASSERT_EQUAL_UINT8(9, d.pins[0].groups[0].led_end);
    TEST_ASSERT_EQUAL_UINT8(1, d.pins[0].groups[0].step_count);
    TEST_ASSERT_EQUAL_UINT8(5, d.pins[0].groups[0].steps[0].duration);
    TEST_ASSERT_EQUAL_UINT8(1, d.pins[0].groups[0].steps[0].layer_count);
    TEST_ASSERT_EQUAL_UINT8(EFF_SOLID, d.pins[0].groups[0].steps[0].layers[0].effect_id);
    TEST_ASSERT_EQUAL_UINT8(0x12, d.pins[0].groups[0].steps[0].layers[0].params[0]);
    TEST_ASSERT_EQUAL_UINT8(0x56, d.pins[0].groups[0].steps[0].layers[0].params[2]);
    TEST_ASSERT_EQUAL_UINT8(200, d.pins[0].groups[0].steps[0].layers[0].params[3]);
}

// ---- pin type (config v2, ADR-0039) --------------------------------------

// Every pin block starts with a type byte. A plain strip config decodes with
// every pin typed "strip" — the encoder must not leave the field implicit.
void test_pin_type_defaults_to_strip(void) {
    device_config_t c, d;
    build_minimal(&c);
    TEST_ASSERT_EQUAL_UINT8(CONFIG_PIN_STRIP, c.pins[0].type);
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    TEST_ASSERT_TRUE(n > 0);
    TEST_ASSERT_EQUAL_UINT8(0, config_decode(buf, n, &d));
    for (uint8_t pin = 0; pin < PIN_COUNT; pin++) {
        TEST_ASSERT_EQUAL_UINT8(CONFIG_PIN_STRIP, d.pins[pin].type);
    }
}

// encode -> decode keeps a module pin's type. Module pins carry no groups;
// the type is what the renderer uses to skip the strip.
void test_pin_type_module_roundtrip(void) {
    device_config_t c, d;
    build_minimal(&c);
    c.pins[3].type = CONFIG_PIN_MODULE;
    c.pins[3].group_count = 0;
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    TEST_ASSERT_TRUE(n > 0);
    TEST_ASSERT_EQUAL_UINT8(0, err);
    TEST_ASSERT_EQUAL_UINT8(0, config_decode(buf, n, &d));
    TEST_ASSERT_EQUAL_UINT8(CONFIG_PIN_MODULE, d.pins[3].type);
    TEST_ASSERT_EQUAL_UINT8(0, d.pins[3].group_count);
    // Neighbouring pins keep their own type: the field is per pin, not global.
    TEST_ASSERT_EQUAL_UINT8(CONFIG_PIN_STRIP, d.pins[0].type);
    TEST_ASSERT_EQUAL_UINT8(1, d.pins[0].group_count);
}

// "Module pin that still carries light groups" is a contradictory config:
// reject it instead of silently rendering half of it.
void test_module_pin_with_groups_rejected(void) {
    device_config_t c;
    build_minimal(&c);
    c.pins[0].type = CONFIG_PIN_MODULE; // groups[0] still present
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_validate(&c));
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    TEST_ASSERT_EQUAL_size_t(0, n);          // not persisted
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, err);
}

// Same contradiction arriving over the wire: the decoder refuses it too, so a
// hand-crafted (CRC-valid) blob can't sneak past validation.
void test_module_pin_with_groups_wire_rejected(void) {
    device_config_t c;
    build_minimal(&c);
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    TEST_ASSERT_TRUE(n > 0);
    buf[8] = CONFIG_PIN_MODULE; // pin 0 type byte, groups follow
    fix_crc(buf, n);
    device_config_t d;
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_decode(buf, n, &d));
}

// Unknown type values are meaningless; reject rather than coerce.
void test_unknown_pin_type_rejected(void) {
    device_config_t c;
    build_minimal(&c);
    c.pins[0].type = 2;
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_validate(&c));

    build_minimal(&c);
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    TEST_ASSERT_TRUE(n > 0);
    buf[8] = 2;
    fix_crc(buf, n);
    device_config_t d;
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_decode(buf, n, &d));
}

// A version-1 blob (pre-type) must be rejected even with a valid CRC: the
// on-device config from the previous firmware has a different body layout,
// and reading it as v2 would shift every field by one byte.
void test_version_1_blob_rejected(void) {
    device_config_t c;
    build_minimal(&c);
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    TEST_ASSERT_TRUE(n > 0);
    buf[4] = 1; // config v1
    fix_crc(buf, n);
    device_config_t d;
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_decode(buf, n, &d));
}

// ---- corruption detection ------------------------------------------------

void test_crc_error_on_body_flip(void) {
    device_config_t c;
    config_load_factory_default(&c);
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    TEST_ASSERT_TRUE(n > 0);
    // Flip a byte in the body (offset 10, well inside body).
    buf[12] ^= 0xFF;
    device_config_t d;
    uint8_t rc = config_decode(buf, n, &d);
    TEST_ASSERT_EQUAL_UINT8(ERR_CRC_ERROR, rc);
}

void test_bad_magic(void) {
    device_config_t c;
    config_load_factory_default(&c);
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    buf[0] = 0x00; // corrupt magic
    device_config_t d;
    TEST_ASSERT_EQUAL_UINT8(ERR_INTERNAL_ERROR, config_decode(buf, n, &d));
}

void test_version_mismatch(void) {
    device_config_t c;
    config_load_factory_default(&c);
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    buf[4] = 0xFF; // bad version (and crc will also fail, but version
                  // is checked before crc in config_decode).
    device_config_t d;
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_decode(buf, n, &d));
}

void test_truncated_blob(void) {
    device_config_t c;
    config_load_factory_default(&c);
    uint8_t buf[FRAME_LEN_MAX];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    // Pass fewer bytes than the blob claims.
    device_config_t d;
    TEST_ASSERT_EQUAL_UINT8(ERR_BUFFER_OVERFLOW, config_decode(buf, n - 3, &d));
}

void test_empty_blob(void) {
    device_config_t d;
    TEST_ASSERT_EQUAL_UINT8(ERR_INTERNAL_ERROR, config_decode(NULL, 0, &d));
}

// 小程序把"引脚灯带开关关闭"编码成该引脚 group_count=0（ADR-0028）：
// 全部引脚关闭的 blob 必须 validate / encode / decode 全通过 ——
// 关灯是合法配置，不是损坏配置。固件渲染侧见 test_composition 的 0 灯组用例。
void test_all_pins_off_blob_roundtrip(void) {
    device_config_t c;
    config_init_empty(&c);
    TEST_ASSERT_EQUAL_UINT8(0, config_validate(&c));
    uint8_t buf[64];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    // body = 8 个引脚各自的 (type, group_count) 字节（group_count 都为 0）。
    TEST_ASSERT_EQUAL_size_t(CONFIG_BLOB_OVERHEAD + PIN_COUNT * 2, n);
    device_config_t d;
    TEST_ASSERT_EQUAL_UINT8(0, config_decode(buf, n, &d));
    for (uint8_t pin = 0; pin < PIN_COUNT; pin++) {
        TEST_ASSERT_EQUAL_UINT8(0, d.pins[pin].group_count);
    }
}

// ---- validation rejections ----------------------------------------------

void test_validate_led_end_lt_start(void) {
    device_config_t c;
    build_minimal(&c);
    c.pins[0].groups[0].led_end = 0; // < led_start (0) -> actually equal;
    c.pins[0].groups[0].led_start = 5;
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_validate(&c));
}

// 255 哨兵：led_start == led_end == 0xFF 表示空组，validate 通过。
void test_validate_led_sentinel_empty_group(void) {
    device_config_t c;
    build_minimal(&c);
    c.pins[0].groups[0].led_start = 0xFF;
    c.pins[0].groups[0].led_end = 0xFF;
    TEST_ASSERT_EQUAL_UINT8(0, config_validate(&c));
}

// 255 哨兵 round-trip：encode -> decode 保留 0xFF。
void test_sentinel_roundtrip(void) {
    device_config_t c;
    build_minimal(&c);
    c.pins[0].groups[0].led_start = 0xFF;
    c.pins[0].groups[0].led_end = 0xFF;
    uint8_t buf[512];
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    TEST_ASSERT_TRUE(n > 0);
    device_config_t d;
    TEST_ASSERT_EQUAL_UINT8(0, config_decode(buf, n, &d));
    TEST_ASSERT_EQUAL_UINT8(0xFF, d.pins[0].groups[0].led_start);
    TEST_ASSERT_EQUAL_UINT8(0xFF, d.pins[0].groups[0].led_end);
}

void test_validate_unknown_effect(void) {
    device_config_t c;
    build_minimal(&c);
    c.pins[0].groups[0].steps[0].layers[0].effect_id = 0x7F;
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_validate(&c));
}

void test_validate_duration_out_of_range(void) {
    device_config_t c;
    build_minimal(&c);
    c.pins[0].groups[0].steps[0].duration = 0; // < STEP_DURATION_MIN
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_validate(&c));
    c.pins[0].groups[0].steps[0].duration = 61; // > STEP_DURATION_MAX
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_validate(&c));
}

void test_validate_layer_count_zero(void) {
    device_config_t c;
    build_minimal(&c);
    c.pins[0].groups[0].steps[0].layer_count = 0;
    TEST_ASSERT_EQUAL_UINT8(ERR_CONFIG_LIMIT_EXCEEDED, config_validate(&c));
}

void test_validate_param_len_mismatch(void) {
    device_config_t c;
    build_minimal(&c);
    // SOLID expects 4 bytes (color3 + brightness1). Set 3 -> mismatch.
    c.pins[0].groups[0].steps[0].layers[0].param_len = 3;
    TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_validate(&c));
}

// ---- param decode --------------------------------------------------------

void test_decode_params_solid(void) {
    device_config_t c;
    build_minimal(&c);
    effect_params_t ep;
    memset(&ep, 0, sizeof(ep));
    bool ok = config_decode_params(&c.pins[0].groups[0].steps[0].layers[0], &ep);
    TEST_ASSERT_TRUE(ok);
    TEST_ASSERT_EQUAL_UINT8(0x12, ep.color.r);
    TEST_ASSERT_EQUAL_UINT8(0x34, ep.color.g);
    TEST_ASSERT_EQUAL_UINT8(0x56, ep.color.b);
    TEST_ASSERT_EQUAL_UINT8(200, ep.brightness);
}

void test_decode_params_breath_u16(void) {
    device_config_t c;
    config_load_factory_default(&c);
    effect_params_t ep;
    memset(&ep, 0, sizeof(ep));
    bool ok = config_decode_params(&c.pins[0].groups[0].steps[0].layers[0], &ep);
    TEST_ASSERT_TRUE(ok);
    TEST_ASSERT_EQUAL_UINT16(3000, ep.period);
    TEST_ASSERT_EQUAL_UINT8(50, ep.speed);
    TEST_ASSERT_EQUAL_UINT8(255, ep.brightness);
}

// ---- effect param size helper -------------------------------------------

void test_effect_param_size(void) {
    TEST_ASSERT_EQUAL_UINT8(4, config_effect_param_size(EFF_SOLID));    // 3+1
    TEST_ASSERT_EQUAL_UINT8(9, config_effect_param_size(EFF_BREATH));   // 3+1+1+1+2+1
    TEST_ASSERT_EQUAL_UINT8(9, config_effect_param_size(EFF_BLINK));    // 3+1+1+2+2
    TEST_ASSERT_EQUAL_UINT8(8, config_effect_param_size(EFF_MARQUEE));  // 3+1+1+1+1+1
    TEST_ASSERT_EQUAL_UINT8(4, config_effect_param_size(EFF_RAINBOW));  // 1+1+1+1
    TEST_ASSERT_EQUAL_UINT8(8, config_effect_param_size(EFF_METEOR));   // 3+1+1+1+1+1
    TEST_ASSERT_EQUAL_UINT8(9, config_effect_param_size(EFF_DUAL_GRADIENT)); // 3+3+1+1+1
    TEST_ASSERT_EQUAL_UINT8(7, config_effect_param_size(EFF_RHYTHM));   // 3+1+1+1+1
    TEST_ASSERT_EQUAL_UINT8(0, config_effect_param_size(0x7F));         // unknown
}

// ---- LED effect table (effects-led.csv, ADR-0039 §7) --------------------
//
// The host never renders these effects; it only half-structure-validates a
// module config. These tests pin the generated constants #44 will consume.

static const led_effect_entry_t *led_entry(uint8_t id) {
    for (uint32_t i = 0; i < LED_EFFECT_COUNT; i++) {
        if (LED_EFFECT_TABLE[i].effect_id == id) return &LED_EFFECT_TABLE[i];
    }
    return NULL;
}

void test_led_table_covers_all_effects(void) {
    TEST_ASSERT_EQUAL_UINT32(8, LED_EFFECT_COUNT);
    for (uint8_t id = LED_EFF_SEG_MIN; id <= LED_EFF_SEG_MAX; id++) {
        if (id <= LED_EFF_NAV) {
            TEST_ASSERT_NOT_NULL(led_entry(id));
        } else {
            TEST_ASSERT_NULL(led_entry(id));   // no holes past the last effect
        }
    }
}

void test_led_param_lengths_match_declared(void) {
    // Independent of the table: the CSV's param_bytes column.
    TEST_ASSERT_EQUAL_UINT8(1, led_entry(LED_EFF_SOLID)->param_len);
    TEST_ASSERT_EQUAL_UINT8(5, led_entry(LED_EFF_BLINK)->param_len);   // 1+2+2
    TEST_ASSERT_EQUAL_UINT8(3, led_entry(LED_EFF_FADE)->param_len);    // 1+2
    TEST_ASSERT_EQUAL_UINT8(5, led_entry(LED_EFF_BREATH)->param_len);  // 1+1+2+1
    TEST_ASSERT_EQUAL_UINT8(4, led_entry(LED_EFF_STROBE)->param_len);  // 1+1+2
    TEST_ASSERT_EQUAL_UINT8(3, led_entry(LED_EFF_CANDLE)->param_len);  // 1+1+1
    TEST_ASSERT_EQUAL_UINT8(5, led_entry(LED_EFF_CHASE)->param_len);   // 1+2+1+1
    TEST_ASSERT_EQUAL_UINT8(4, led_entry(LED_EFF_NAV)->param_len);     // 2+1+1
}

void test_led_effect_scopes(void) {
    TEST_ASSERT_EQUAL(LED_SCOPE_CHANNEL, led_entry(LED_EFF_SOLID)->scope);
    TEST_ASSERT_EQUAL(LED_SCOPE_CHANNEL, led_entry(LED_EFF_CANDLE)->scope);
    TEST_ASSERT_EQUAL(LED_SCOPE_MODULE, led_entry(LED_EFF_CHASE)->scope);
    TEST_ASSERT_EQUAL(LED_SCOPE_MODULE, led_entry(LED_EFF_NAV)->scope);
}

void test_effect_segments_do_not_overlap(void) {
    // Every strip id must sit below the LED segment and never be in the table.
    TEST_ASSERT_EQUAL_UINT8(0x01, EFF_SEG_MIN);
    TEST_ASSERT_EQUAL_UINT8(0x1F, EFF_SEG_MAX);
    TEST_ASSERT_TRUE(EFF_SEG_MAX < LED_EFF_SEG_MIN);
    for (uint32_t i = 0; i < EFFECT_COUNT; i++) {
        uint8_t id = EFFECT_TABLE[i].effect_id;
        TEST_ASSERT_TRUE(id >= EFF_SEG_MIN && id <= EFF_SEG_MAX);
        TEST_ASSERT_NULL(led_entry(id));
    }
}

void test_strip_config_rejects_led_effect_id(void) {
    // The point of the split: an LED effect id in a strip config is an error,
    // not "some other effect". Validate the whole segment, not just one id.
    for (uint8_t id = LED_EFF_SEG_MIN; id <= LED_EFF_NAV; id++) {
        device_config_t c;
        build_minimal(&c);
        c.pins[0].groups[0].steps[0].layers[0].effect_id = id;
        TEST_ASSERT_EQUAL_UINT8(ERR_INVALID_PARAMETER, config_validate(&c));
    }
}

// ---- encode cap enforcement ---------------------------------------------

void test_encode_cap_too_small(void) {
    device_config_t c;
    config_load_factory_default(&c);
    uint8_t buf[8]; // way too small
    uint8_t err = 0;
    size_t n = config_encode(&c, buf, sizeof(buf), &err);
    TEST_ASSERT_EQUAL_size_t(0, n);
    // err is either LIMIT (body too big for cap) — we accept any non-zero.
    TEST_ASSERT_TRUE(err != 0);
}

// ---- main ----------------------------------------------------------------

int main(int argc, char **argv) {
    UNITY_BEGIN();
    RUN_TEST(test_factory_default_validates);
    RUN_TEST(test_factory_default_roundtrip);
    RUN_TEST(test_minimal_roundtrip);
    RUN_TEST(test_crc_error_on_body_flip);
    RUN_TEST(test_bad_magic);
    RUN_TEST(test_version_mismatch);
    RUN_TEST(test_truncated_blob);
    RUN_TEST(test_empty_blob);
    RUN_TEST(test_all_pins_off_blob_roundtrip);
    RUN_TEST(test_pin_type_defaults_to_strip);
    RUN_TEST(test_pin_type_module_roundtrip);
    RUN_TEST(test_module_pin_with_groups_rejected);
    RUN_TEST(test_module_pin_with_groups_wire_rejected);
    RUN_TEST(test_unknown_pin_type_rejected);
    RUN_TEST(test_version_1_blob_rejected);
    RUN_TEST(test_validate_led_end_lt_start);
    RUN_TEST(test_validate_led_sentinel_empty_group);
    RUN_TEST(test_sentinel_roundtrip);
    RUN_TEST(test_validate_unknown_effect);
    RUN_TEST(test_validate_duration_out_of_range);
    RUN_TEST(test_validate_layer_count_zero);
    RUN_TEST(test_validate_param_len_mismatch);
    RUN_TEST(test_decode_params_solid);
    RUN_TEST(test_decode_params_breath_u16);
    RUN_TEST(test_effect_param_size);
    RUN_TEST(test_led_table_covers_all_effects);
    RUN_TEST(test_led_param_lengths_match_declared);
    RUN_TEST(test_led_effect_scopes);
    RUN_TEST(test_effect_segments_do_not_overlap);
    RUN_TEST(test_strip_config_rejects_led_effect_id);
    RUN_TEST(test_encode_cap_too_small);
    return UNITY_END();
}