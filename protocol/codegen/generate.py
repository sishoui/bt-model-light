#!/usr/bin/env python3
"""Codegen: read protocol/*.csv -> emit C header + JS constants.

Single source of truth = CSV files in protocol/ (see ADR-0011). Frame-level
constants and config limits are declared in `frame-spec.md`; this script
mirrors them into generated output so both ends share one numeric contract.

Effect tables are split by target (ADR-0039 §5): `effects.csv` holds the
WS2812 strip set (segment 0x01-0x1F), `effects-led.csv` holds the peripheral
LED module set (segment 0x20-0x3F). IDs never overlap, so a preset carrying an
`effect_id` can be rejected up front instead of silently playing a different
effect on the other target.

Outputs (three consumers):
  - firmware/include/protocol_gen.h            main firmware
  - firmware-module/include/module_protocol_gen.h  sub-MCU (Keil C51, C89)
  - miniprogram/utils/protocol_gen.js          miniprogram

Run from repo root:
    python protocol/codegen/generate.py [--check]

--check: instead of writing files, compare regenerated output against
checked-in files. Exit 1 if any differ. Used by CI.
"""
from __future__ import annotations

import argparse
import csv
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PROTOCOL_DIR = ROOT / "protocol"
OUT_C = ROOT / "firmware" / "include" / "protocol_gen.h"
OUT_MODULE_C = ROOT / "firmware-module" / "include" / "module_protocol_gen.h"
OUT_JS = ROOT / "miniprogram" / "utils" / "protocol_gen.js"

PROTOCOL_REPO = "sishoui/bt-model-light"

# Frame + config constants. Numeric contract defined in protocol/frame-spec.md.
FRAME_HEADER_BYTE = 0xAA
FRAME_LEN_MAX = 1500
FRAME_OVERHEAD = 7  # header(1) + len(2) + cmd(1) + seq(1) + crc16(2)
FRAME_TOTAL_MAX = FRAME_LEN_MAX + FRAME_OVERHEAD
CRC16_CCITT_INIT = 0xFFFF
CRC16_CCITT_POLY = 0x1021

PIN_COUNT = 8
LEDS_PER_PIN_MAX = 100
GROUPS_PER_PIN_MAX = 5
LED_RANGE_MAX = LEDS_PER_PIN_MAX - 1
STEPS_PER_GROUP_MAX = 5
LAYERS_PER_STEP_MAX = 2
STEP_DURATION_MIN = 1
STEP_DURATION_MAX = 60

# Effect ID segments (ADR-0039 §5). Strip effects and LED module effects are
# separate tables on separate MCUs; the segments must never overlap so a
# preset carrying an id meant for the other target is rejected up front.
EFFECT_SEG_STRIP_MIN = 0x01
EFFECT_SEG_STRIP_MAX = 0x1F
EFFECT_SEG_LED_MIN = 0x20
EFFECT_SEG_LED_MAX = 0x3F

# LED effect scope (effects-led.csv): channel = one PWM channel, module = the
# whole module (takes over per-channel config).
EFFECT_SCOPES = ("channel", "module")


# --- CSV loading ----------------------------------------------------------

def read_csv(name: str) -> list[dict[str, str]]:
    with (PROTOCOL_DIR / name).open(newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def load_versions() -> dict[str, dict]:
    out: dict[str, dict] = {}
    for row in read_csv("versions.csv"):
        out[row["name"].strip()] = {
            "major": int(row["major"]),
            "minor": int(row["minor"]),
            "released": row["released"].strip(),
            "notes": row["notes"].strip(),
        }
    return out


def load_commands() -> list[dict]:
    return [
        {
            "id": int(row["id"]),
            "name": row["name"].strip(),
            "code": row["code"].strip(),
            "direction": row["direction"].strip(),
            "description": row["description"].strip(),
        }
        for row in read_csv("commands.csv")
    ]


def load_errors() -> list[dict]:
    return [
        {
            "code": row["code"].strip(),
            "name": row["name"].strip(),
            "description": row["description"].strip(),
        }
        for row in read_csv("errors.csv")
    ]


def load_effects() -> list[dict]:
    """WS2812 strip effects (effects.csv), segment 0x01-0x1F."""
    return [
        {
            "id": int(row["id"]),
            "code": row["code"].strip(),
            "name": row["name"].strip(),
            "description": row["description"].strip(),
            "params": row["params"].strip(),
        }
        for row in read_csv("effects.csv")
    ]


def load_led_effects() -> list[dict]:
    """Peripheral LED module effects (effects-led.csv), segment 0x20-0x3F.

    `scope` and `param_bytes` are authored in the CSV so the host firmware can
    half-structure-validate a module config (~20 B of constants) without
    parsing parameter semantics, which stays on the module (ADR-0039 §7).
    """
    out: list[dict] = []
    for row in read_csv("effects-led.csv"):
        out.append({
            "id": int(row["id"]),
            "code": row["code"].strip(),
            "name": row["name"].strip(),
            "description": row["description"].strip(),
            "params": row["params"].strip(),
            "scope": row["scope"].strip(),
            "param_bytes": int(row["param_bytes"]),
        })
    return out


def load_ble() -> list[dict]:
    return [
        {
            "key": row["key"].strip(),
            "value": row["value"].strip(),
            "description": row["description"].strip(),
        }
        for row in read_csv("ble.csv")
    ]


def load_notify() -> list[dict]:
    """STATUS_NOTIFY status codes (notify.csv).

    Byte-level payload layout defined in protocol/frame-spec.md
    ("STATUS_NOTIFY（0x81）负载"); mirrored into both outputs so the two
    ends can never disagree, like the frame constants above.
    """
    return [
        {
            "status": int(row["status"]),
            "code": row["code"].strip(),
            "name": row["name"].strip(),
            "description": row["description"].strip(),
        }
        for row in read_csv("notify.csv")
    ]


def load_ota() -> list[dict]:
    """OTA (0xF0) sub-commands (ota.csv).

    Byte-level payload layouts defined in protocol/frame-spec.md
    ("OTA（0xF0）负载"); mirrored into both outputs like notify.csv.
    """
    return [
        {
            "sub": int(row["sub"]),
            "code": row["code"].strip(),
            "name": row["name"].strip(),
            "direction": row["direction"].strip(),
            "description": row["description"].strip(),
        }
        for row in read_csv("ota.csv")
    ]


# --- shared helpers -------------------------------------------------------

def to_c_hex(value: str) -> str:
    """0xNN -> 0xNN (uppercased); decimal -> 0xNN."""
    s = value.strip()
    if s.lower().startswith("0x"):
        return s.upper().replace("0X", "0x")
    return f"0x{int(s):02X}"


def to_js_hex(value: str) -> str:
    s = value.strip()
    n = int(s, 16) if s.lower().startswith("0x") else int(s)
    return f"0x{n:02X}"


def to_camel_case(key: str) -> str:
    """'service_uuid' -> 'serviceUuid' (JS object key for BLE entries)."""
    parts = key.split("_")
    return parts[0] + "".join(p.capitalize() for p in parts[1:])


def parse_effect_params(raw: str) -> list[dict]:
    """Parse 'name:type:min-max;...' into structured param dicts.

    Shared by both C and JS emitters so the two outputs can never disagree.
    """
    out: list[dict] = []
    for spec in (s.strip() for s in raw.split(";")):
        if not spec:
            continue
        name, typ, rng = spec.split(":")
        if typ == "rgb":
            out.append({"name": name, "type": "rgb", "size": 3, "min": 0, "max": 255})
        elif typ in ("u8", "u16", "u32"):
            lo, hi = rng.split("-")
            size = {"u8": 1, "u16": 2, "u32": 4}[typ]
            out.append({"name": name, "type": typ, "size": size, "min": int(lo), "max": int(hi)})
        else:
            raise ValueError(f"unknown param type: {typ}")
    return out


def effect_param_bytes(effect: dict) -> int:
    """Sum of the effect's parameter sizes, from its `params` schema."""
    return sum(p["size"] for p in parse_effect_params(effect["params"]))


def led_scope_c_name(scope: str, prefix: str = "LED_SCOPE") -> str:
    """CSV scope token -> C name. Shared by the host and module headers.

    The two headers use different prefixes: the host header declares an enum
    (`LED_SCOPE_*`), while the module header needs object-like macros because
    it is C89 and carries no enum dependency. Same names would break any TU
    that includes both (the host firmware now does, to validate module configs
    with the module's own decoder), so the module side is `MC_SCOPE_*`.
    """
    return f"{prefix}_MODULE" if scope == "module" else f"{prefix}_CHANNEL"


def validate_effect_segment(rows: list[dict], source: str,
                            seg_min: int, seg_max: int) -> None:
    """Reject an effect table that would break the ID contract.

    Checks ids stay inside their segment and are unique within it. For tables
    carrying `scope`/`param_bytes` (the LED set) it also checks the scope is
    known and the declared byte count equals the schema sum, so the host's
    length table can be trusted.
    """
    seen: set[int] = set()
    for row in rows:
        code = int(row["code"], 16)
        name = row["name"]
        if not seg_min <= code <= seg_max:
            raise ValueError(
                f"{source}: effect {name} id {row['code']} outside segment "
                f"0x{seg_min:02X}-0x{seg_max:02X}"
            )
        if code in seen:
            raise ValueError(f"{source}: duplicate effect id {row['code']} ({name})")
        seen.add(code)
        if "scope" in row and row["scope"] not in EFFECT_SCOPES:
            raise ValueError(f"{source}: effect {name} has unknown scope {row['scope']!r}")
        if "param_bytes" in row:
            actual = effect_param_bytes(row)
            if row["param_bytes"] != actual:
                raise ValueError(
                    f"{source}: effect {name} declares {row['param_bytes']} param "
                    f"bytes but its schema sums to {actual}"
                )


def load_effect_tables() -> tuple[list[dict], list[dict]]:
    """Load and validate both effect tables -> (strip, led).

    Validation happens at load time so every emitter and `--check` sees only
    consistent tables; a bad CSV row fails generation instead of producing a
    header that compiles but disagrees with the spec.
    """
    strip = load_effects()
    led = load_led_effects()
    validate_effect_segment(strip, "effects.csv",
                            EFFECT_SEG_STRIP_MIN, EFFECT_SEG_STRIP_MAX)
    validate_effect_segment(led, "effects-led.csv",
                            EFFECT_SEG_LED_MIN, EFFECT_SEG_LED_MAX)
    overlap = {int(e["code"], 16) for e in strip} & {int(e["code"], 16) for e in led}
    if overlap:
        ids = ", ".join(f"0x{i:02X}" for i in sorted(overlap))
        raise ValueError(f"effect segments overlap: {ids}")
    return strip, led


def direction_value(direction: str) -> str:
    """Map a CSV direction token to a C enum member or JS string literal."""
    mapping = {
        "app_to_fw": "CMD_DIR_APP_TO_FW",
        "fw_to_app": "CMD_DIR_FW_TO_APP",
        "bidirectional": "CMD_DIR_BIDIRECTIONAL",
    }
    if direction not in mapping:
        raise ValueError(f"unknown direction: {direction}")
    return mapping[direction]


# --- C header -------------------------------------------------------------

def gen_c_header() -> str:
    versions = load_versions()
    commands = load_commands()
    errors = load_errors()
    effects, led_effects = load_effect_tables()

    pv, fv, av = versions["protocol_version"], versions["firmware_version"], versions["app_version"]
    lines: list[str] = []
    a = lines.append

    a("// AUTO-GENERATED by protocol/codegen/generate.py — DO NOT EDIT BY HAND.")
    a("// Source of truth: protocol/*.csv + protocol/frame-spec.md. Regenerate: python protocol/codegen/generate.py")
    a(f"// Project: {PROTOCOL_REPO}")
    a("//")
    a(f"// protocol_version {pv['major']}.{pv['minor']} (released {pv['released']})")
    a(f"// firmware_version {fv['major']}.{fv['minor']} (released {fv['released']})")
    a(f"// app_version     {av['major']}.{av['minor']} (released {av['released']})")
    a("")
    a("#ifndef BT_MODEL_LIGHT_PROTOCOL_GEN_H")
    a("#define BT_MODEL_LIGHT_PROTOCOL_GEN_H")
    a("")
    a("#include <stdint.h>")
    a("#include <stddef.h>")
    a("")
    a("#ifdef __cplusplus")
    a('extern "C" {')
    a("#endif")
    a("")

    a("/* ---- versions (versions.csv) ---- */")
    a(f"#define PROTOCOL_VERSION_MAJOR {pv['major']}")
    a(f"#define PROTOCOL_VERSION_MINOR {pv['minor']}")
    a(f'#define PROTOCOL_VERSION_STRING "{pv["major"]}.{pv["minor"]}"')
    a(f"#define FIRMWARE_VERSION_MAJOR {fv['major']}")
    a(f"#define FIRMWARE_VERSION_MINOR {fv['minor']}")
    a(f'#define FIRMWARE_VERSION_STRING "{fv["major"]}.{fv["minor"]}"')
    a(f"#define APP_VERSION_MAJOR {av['major']}")
    a(f"#define APP_VERSION_MINOR {av['minor']}")
    a(f'#define APP_VERSION_STRING "{av["major"]}.{av["minor"]}"')
    a("")

    a("/* ---- frame (frame-spec.md) ---- */")
    a(f"#define FRAME_HEADER_BYTE {to_c_hex(f'{FRAME_HEADER_BYTE:#x}')}")
    a(f"#define FRAME_LEN_MAX {FRAME_LEN_MAX}")
    a(f"#define FRAME_OVERHEAD {FRAME_OVERHEAD}")
    a(f"#define FRAME_TOTAL_MAX (FRAME_LEN_MAX + FRAME_OVERHEAD)")
    a(f"#define CRC16_CCITT_INIT 0x{CRC16_CCITT_INIT:04X}")
    a(f"#define CRC16_CCITT_POLY 0x{CRC16_CCITT_POLY:04X}")
    a("")

    a("/* ---- ble (ble.csv) ---- */")
    for row in load_ble():
        macro = "BLE_" + row["key"].upper()
        a(f'#define {macro} "{row["value"]}"  /* {row["description"]} */')
    a("")
    a("/* ---- STATUS_NOTIFY status codes (notify.csv) ---- */")
    for n in load_notify():
        a(f"#define NOTIFY_STATUS_{n['name']} {n['code']}  /* {n['description']} */")
    a("")

    a("/* ---- commands (commands.csv) ---- */")
    for c in commands:
        a(f"#define CMD_{c['name']:<16} {to_c_hex(c['code'])}  /* {c['description']} */")
    a("")
    a(f"#define CMD_COUNT {len(commands)}")
    a("")

    a("/* ---- command direction ---- */")
    a("typedef enum {")
    a("    CMD_DIR_APP_TO_FW = 0,")
    a("    CMD_DIR_FW_TO_APP = 1,")
    a("    CMD_DIR_BIDIRECTIONAL = 2,")
    a("} cmd_direction_t;")
    a("")
    a("typedef struct {")
    a("    uint8_t code;")
    a("    const char *name;")
    a("    cmd_direction_t direction;")
    a("} cmd_entry_t;")
    a("")
    a("static const cmd_entry_t CMD_TABLE[] = {")
    for c in commands:
        a(f'    {{ {to_c_hex(c["code"])}, "{c["name"]}", {direction_value(c["direction"])} }},')
    a("};")
    a("")

    a("/* ---- errors (errors.csv) ---- */")
    for e in errors:
        a(f"#define ERR_{e['name']:<32} {to_c_hex(e['code'])}  /* {e['description']} */")
    a("")
    a(f"#define ERR_COUNT {len(errors)}")
    a("")

    a("/* ---- OTA (0xF0) sub-commands (ota.csv) ---- */")
    a("/* Payload layouts: protocol/frame-spec.md \"OTA（0xF0）负载\" */")
    for s in load_ota():
        a(f"#define OTA_SUB_{s['name']:<10} {to_c_hex(s['code'])}  /* {s['description']} */")
    a("")
    a(f"#define OTA_SUB_COUNT {len(load_ota())}")
    a("")

    a("/* ---- effects (effects.csv) ---- */")
    a(f"/* WS2812 strip effects. Segment 0x{EFFECT_SEG_STRIP_MIN:02X}-0x{EFFECT_SEG_STRIP_MAX:02X};")
    a(f"   LED module effects live in 0x{EFFECT_SEG_LED_MIN:02X}-0x{EFFECT_SEG_LED_MAX:02X} and are")
    a("   never implemented on this MCU (ADR-0039). */")
    a(f"#define EFF_SEG_MIN 0x{EFFECT_SEG_STRIP_MIN:02X}")
    a(f"#define EFF_SEG_MAX 0x{EFFECT_SEG_STRIP_MAX:02X}")
    a("")
    for e in effects:
        a(f"#define EFF_{e['name']:<16} {to_c_hex(e['code'])}  /* {e['description']} */")
    a("")
    a(f"#define EFFECT_COUNT {len(effects)}")
    a("")

    a("/* ---- effect parameter schema (effects.csv) ---- */")
    a("/* param type codes: u8, u16le, u32le, rgb (3 bytes R,G,B) */")
    a("typedef enum {")
    a("    PARAM_END = 0,")
    a("    PARAM_U8 = 1,")
    a("    PARAM_U16 = 2,")
    a("    PARAM_U32 = 3,")
    a("    PARAM_RGB = 4,")
    a("} param_type_t;")
    a("")
    a("typedef struct {")
    a("    uint8_t type;        /* param_type_t */")
    a("    uint8_t size;        /* bytes */")
    a("    uint16_t min;        /* for u8/u16/u32; rgb min=0 */")
    a("    uint16_t max;        /* for u8/u16/u32; rgb max=255 */")
    a("    const char *name;")
    a("} effect_param_t;")
    a("")
    a("typedef struct {")
    a("    uint8_t effect_id;")
    a("    const char *name;")
    a("    const effect_param_t *params;  /* terminated by PARAM_END */")
    a("} effect_entry_t;")
    a("")

    for e in effects:
        a(f"static const effect_param_t EFF_PARAMS_{e['name']}[] = {{")
        for p in parse_effect_params(e["params"]):
            a(f'    {{ PARAM_{p["type"].upper()}, {p["size"]}, {p["min"]}, {p["max"]}, "{p["name"]}" }},')
        a("    { PARAM_END, 0, 0, 0, NULL },")
        a("};")
        a("")

    a("static const effect_entry_t EFFECT_TABLE[] = {")
    for e in effects:
        a(f'    {{ {to_c_hex(e["code"])}, "{e["name"]}", EFF_PARAMS_{e["name"]} }},')
    a("};")
    a("")

    a("/* ---- LED module effects (effects-led.csv, segment "
      f"0x{EFFECT_SEG_LED_MIN:02X}-0x{EFFECT_SEG_LED_MAX:02X}) ---- */")
    a("/* Not implemented on this MCU: the module's own firmware renders them.")
    a("   The host only needs the ids and the parameter byte counts to reject a")
    a("   bad WRITE_MODULE_CONFIG up front (half-structure validation, ADR-0039 §7). */")
    a(f"#define LED_EFF_SEG_MIN 0x{EFFECT_SEG_LED_MIN:02X}")
    a(f"#define LED_EFF_SEG_MAX 0x{EFFECT_SEG_LED_MAX:02X}")
    a("")
    for e in led_effects:
        a(f"#define LED_EFF_{e['name']:<8} {to_c_hex(e['code'])}  /* {e['description']} */")
    a("")
    a(f"#define LED_EFFECT_COUNT {len(led_effects)}")
    a("")
    a("/* LED effect scope: which shape of config the effect drives. */")
    a("typedef enum {")
    a("    LED_SCOPE_CHANNEL = 0,  /* one PWM channel */")
    a("    LED_SCOPE_MODULE = 1,   /* whole module; per-channel entries are ignored */")
    a("} led_effect_scope_t;")
    a("")
    a("typedef struct {")
    a("    uint8_t effect_id;")
    a("    uint8_t param_len;        /* must equal the params[] byte count */")
    a("    led_effect_scope_t scope;")
    a("} led_effect_entry_t;")
    a("")
    a("static const led_effect_entry_t LED_EFFECT_TABLE[] = {")
    for e in led_effects:
        a(f'    {{ {to_c_hex(e["code"])}, {e["param_bytes"]}, {led_scope_c_name(e["scope"])} }},')
    a("};")
    a("")

    a("/* ---- crc (impl: firmware/src/protocol_parser.c) ---- */")
    a("uint16_t crc16_ccitt(const uint8_t *data, size_t len);")
    a("")

    a("/* ---- config limits (frame-spec.md) ---- */")
    a(f"#define PIN_COUNT {PIN_COUNT}")
    a(f"#define LEDS_PER_PIN_MAX {LEDS_PER_PIN_MAX}")
    a(f"#define GROUPS_PER_PIN_MAX {GROUPS_PER_PIN_MAX}")
    a(f"#define LED_RANGE_MAX {LED_RANGE_MAX}")
    a(f"#define STEPS_PER_GROUP_MAX {STEPS_PER_GROUP_MAX}")
    a(f"#define LAYERS_PER_STEP_MAX {LAYERS_PER_STEP_MAX}")
    a(f"#define STEP_DURATION_MIN {STEP_DURATION_MIN}")
    a(f"#define STEP_DURATION_MAX {STEP_DURATION_MAX}")
    a("")

    a("#ifdef __cplusplus")
    a("}")
    a("#endif")
    a("")
    a("#endif /* BT_MODEL_LIGHT_PROTOCOL_GEN_H */")
    a("")

    return "\n".join(lines)


# --- JS constants ---------------------------------------------------------

def gen_js_constants() -> str:
    versions = load_versions()
    commands = load_commands()
    errors = load_errors()
    effects, led_effects = load_effect_tables()

    pv, fv, av = versions["protocol_version"], versions["firmware_version"], versions["app_version"]
    lines: list[str] = []
    a = lines.append

    a("// AUTO-GENERATED by protocol/codegen/generate.py — DO NOT EDIT BY HAND.")
    a("// Source of truth: protocol/*.csv + protocol/frame-spec.md. Regenerate: python protocol/codegen/generate.py")
    a(f"// Project: {PROTOCOL_REPO}")
    a("//")
    a(f"// protocol_version {pv['major']}.{pv['minor']} (released {pv['released']})")
    a(f"// firmware_version {fv['major']}.{fv['minor']} (released {fv['released']})")
    a(f"// app_version     {av['major']}.{av['minor']} (released {av['released']})")
    a("")
    a("'use strict'")
    a("")

    a("/* ---- versions (versions.csv) ---- */")
    a(f"const PROTOCOL_VERSION = {{ major: {pv['major']}, minor: {pv['minor']}, string: '{pv["major"]}.{pv["minor"]}' }};")
    a(f"const FIRMWARE_VERSION = {{ major: {fv['major']}, minor: {fv['minor']}, string: '{fv["major"]}.{fv["minor"]}' }};")
    a(f"const APP_VERSION = {{ major: {av['major']}, minor: {av['minor']}, string: '{av["major"]}.{av["minor"]}' }};")
    a("")

    a("/* ---- frame (frame-spec.md) ---- */")
    a("const FRAME = {")
    a(f"  header: 0x{FRAME_HEADER_BYTE:02X},")
    a(f"  lenMax: {FRAME_LEN_MAX},")
    a(f"  overhead: {FRAME_OVERHEAD},")
    a(f"  totalMax: {FRAME_LEN_MAX} + {FRAME_OVERHEAD},")
    a(f"  crc16Init: 0x{CRC16_CCITT_INIT:04X},")
    a(f"  crc16Poly: 0x{CRC16_CCITT_POLY:04X},")
    a("};")
    a("")

    a("/* ---- ble (ble.csv) ---- */")
    a("const BLE = {")
    for row in load_ble():
        a(f"  {to_camel_case(row['key'])}: '{row['value']}',  // {row['description']}")
    a("};")
    a("")
    a("/* STATUS_NOTIFY status codes (notify.csv) */")
    a("const NOTIFY = {")
    for n in load_notify():
        a(f"  {n['name']}: {to_js_hex(n['code'])},  // {n['description']}")
    a("};")
    a("")

    a("/* ---- commands (commands.csv) ---- */")
    a("const CMD = {")
    for c in commands:
        a(f"  {c['name']}: {to_js_hex(c['code'])},  // {c['description']}")
    a("};")
    a("")
    a("const CMD_DIRECTION = {")
    for c in commands:
        d = c["direction"]
        a(f"  {c['name']}: '{d}',")
    a("};")
    a("")

    a("/* ---- errors (errors.csv) ---- */")
    a("const ERR = {")
    for e in errors:
        a(f"  {e['name']}: {to_js_hex(e['code'])},  // {e['description']}")
    a("};")
    a("")

    a("/* OTA (0xF0) sub-commands (ota.csv) */")
    a("const OTA_SUB = {")
    for s in load_ota():
        a(f"  {s['name']}: {to_js_hex(s['code'])},  // {s['description']}")
    a("};")
    a("")

    a("/* ---- effects (effects.csv, segment 0x01-0x1F) ---- */")
    a(f"const EFF_SEG = {{ min: 0x{EFFECT_SEG_STRIP_MIN:02X}, max: 0x{EFFECT_SEG_STRIP_MAX:02X} }};")
    a("")
    a("const EFF = {")
    for e in effects:
        a(f"  {e['name']}: {to_js_hex(e['code'])},  // {e['description']}")
    a("};")
    a("")
    a("/* effect param schema: list of { name, type, size, min, max } */")
    a("const EFFECT_PARAMS = {")
    for e in effects:
        a(f"  {e['name']}: [")
        for p in parse_effect_params(e["params"]):
            a(f"    {{ name: '{p['name']}', type: '{p['type']}', size: {p['size']}, min: {p['min']}, max: {p['max']} }},")
        a("  ],")
    a("};")
    a("")
    a("/* ---- LED module effects (effects-led.csv, segment 0x20-0x3F) ---- */")
    a("/* Separate id space from EFF: a strip effect id and a module effect id")
    a("   never collide, so cross-target preset application can be rejected. */")
    a(f"const LED_EFF_SEG = {{ min: 0x{EFFECT_SEG_LED_MIN:02X}, max: 0x{EFFECT_SEG_LED_MAX:02X} }};")
    a("")
    a("/* ---- module config (module-frame-spec.md section 4) ---- */")
    a("const MODULE_CONFIG = {")
    a("  version: 2,  // v2: step carries loop_mode after fade (issue #46)")
    a("  typeLed: 0x01,")
    a("  channelMax: 4,")
    a("  stepMax: 5,")
    a("  loopModes: { ONCE: 0, LOOP: 1, PINGPONG: 2 },")
    a("};")
    a("")
    a("const LED_EFF = {")
    for e in led_effects:
        a(f"  {e['name']}: {to_js_hex(e['code'])},  // {e['description']}")
    a("};")
    a("")
    a("/* LED effect schema: { name, scope, paramBytes, params[] } */")
    a("const LED_EFFECT_PARAMS = {")
    for e in led_effects:
        a(f"  {e['name']}: {{")
        a(f"    scope: '{e['scope']}',")
        a(f"    paramBytes: {e['param_bytes']},")
        a("    params: [")
        for p in parse_effect_params(e["params"]):
            a(f"      {{ name: '{p['name']}', type: '{p['type']}', size: {p['size']}, min: {p['min']}, max: {p['max']} }},")
        a("    ],")
        a("  },")
    a("};")
    a("")

    a("/* ---- config limits (frame-spec.md) ---- */")
    a("const LIMITS = {")
    a(f"  pinCount: {PIN_COUNT},")
    a(f"  ledsPerPinMax: {LEDS_PER_PIN_MAX},")
    a(f"  groupsPerPinMax: {GROUPS_PER_PIN_MAX},")
    a(f"  ledRangeMax: {LED_RANGE_MAX},")
    a(f"  stepsPerGroupMax: {STEPS_PER_GROUP_MAX},")
    a(f"  layersPerStepMax: {LAYERS_PER_STEP_MAX},")
    a(f"  stepDurationMin: {STEP_DURATION_MIN},")
    a(f"  stepDurationMax: {STEP_DURATION_MAX},")
    a("};")
    a("")

    a("module.exports = {")
    a("  PROTOCOL_VERSION,")
    a("  FIRMWARE_VERSION,")
    a("  APP_VERSION,")
    a("  FRAME,")
    a("  BLE,")
    a("  NOTIFY,")
    a("  CMD,")
    a("  CMD_DIRECTION,")
    a("  ERR,")
    a("  OTA_SUB,")
    a("  EFF,")
    a("  EFFECT_PARAMS,")
    a("  EFF_SEG,")
    a("  LED_EFF_SEG,")
    a("  LED_EFF,")
    a("  LED_EFFECT_PARAMS,")
    a("  MODULE_CONFIG,")
    a("  LIMITS,")
    a("};")
    a("")

    return "\n".join(lines)


# --- module (STC8G1K08A / Keil C51) header --------------------------------

def gen_module_c_header() -> str:
    """Header for the peripheral LED module's firmware (Keil C51).

    Kept to C89 and ASCII only: the module side is built outside PlatformIO
    and must not depend on anything beyond its own generated constants. No
    per-parameter schema here -- the module renders from the same ids and
    byte layout it is compiled against, and a mismatch is a compile-time
    conversation between the two generated tables, not a runtime parse.
    """
    versions = load_versions()
    _, led_effects = load_effect_tables()

    pv = versions["protocol_version"]
    lines: list[str] = []
    a = lines.append

    a("/* AUTO-GENERATED by protocol/codegen/generate.py -- DO NOT EDIT BY HAND.")
    a(" * Source of truth: protocol/effects-led.csv + protocol/module-frame-spec.md.")
    a(f" * Project: {PROTOCOL_REPO}")
    a(" *")
    a(f" * protocol_version {pv['major']}.{pv['minor']} (released {pv['released']})")
    a(" *")
    a(" * Target: STC8G1K08A (Keil C51, C89, ASCII-only source).")
    a(" * The module renders ONLY these effects; strip effects (0x01-0x1F) are")
    a(" * not compiled into this firmware at all (ADR-0039 section 5).")
    a(" */")
    a("")
    a("#ifndef BT_MODEL_LIGHT_MODULE_PROTOCOL_GEN_H")
    a("#define BT_MODEL_LIGHT_MODULE_PROTOCOL_GEN_H")
    a("")
    a("/* ---- frame (module-frame-spec.md section 2) ---- */")
    a("#define MODULE_FRAME_HEADER 0xAA")
    a("#define MODULE_FRAME_OVERHEAD 5  /* header+addr+type+len+crc8 */")
    a("#define MODULE_PAYLOAD_MAX 255")
    a("")
    a("/* ---- frame types (module-frame-spec.md section 3) ---- */")
    a("#define MODULE_FRAME_CONFIG 0x01")
    a("#define MODULE_FRAME_STEP   0x02")
    a("#define MODULE_FRAME_STATE  0x03")
    a("")
    a("/* ---- config payload (module-frame-spec.md section 4) ---- */")
    a("/* v2: the step structure carries loop_mode after fade, so the host")
    a("   timeline can mirror the strip's step routing (issue #46). */")
    a("#define MODULE_CONFIG_VERSION 2")
    a("#define MODULE_LOOP_ONCE 0")
    a("#define MODULE_LOOP_LOOP 1")
    a("#define MODULE_LOOP_PINGPONG 2")
    a("#define MODULE_TYPE_LED 0x01")
    a("#define MODULE_CHANNEL_MAX 4")
    a("#define MODULE_STEP_MAX 5")
    a("")
    a("/* ---- LED effect ids (effects-led.csv) ---- */")
    a(f"/* Segment 0x{EFFECT_SEG_LED_MIN:02X}-0x{EFFECT_SEG_LED_MAX:02X}; ids below 0x{EFFECT_SEG_LED_MIN:02X}")
    a("   belong to the strip firmware and must be rejected. */")
    a(f"#define LED_EFF_SEG_MIN 0x{EFFECT_SEG_LED_MIN:02X}")
    a(f"#define LED_EFF_SEG_MAX 0x{EFFECT_SEG_LED_MAX:02X}")
    a("#define LED_EFF_NONE 0x00  /* channel off / no module effect */")
    a("")
    for e in led_effects:
        a(f"#define LED_EFF_{e['name']:<8} {to_c_hex(e['code'])}")
    a("")
    a(f"#define LED_EFFECT_COUNT {len(led_effects)}")
    a("")
    a("/* ---- effect scope: 0 = one channel, 1 = whole module ---- */")
    a("/* MC_SCOPE_*, not LED_SCOPE_*: the host header declares those as enum")
    a("   members, and the host firmware includes both headers to validate")
    a("   module configs with this side's decoder (ADR-0039 section 7). */")
    a("#define MC_SCOPE_CHANNEL 0")
    a("#define MC_SCOPE_MODULE  1")
    a("")
    a("/* ---- param byte count per effect (must match the CSV) ---- */")
    for e in led_effects:
        a(f"#define LED_EFF_{e['name']}_LEN {e['param_bytes']}")
        a(f"#define LED_EFF_{e['name']}_SCOPE {led_scope_c_name(e['scope'], 'MC_SCOPE')}")
    a("")
    a("/* ---- param layout: machine-readable schema for each effect ---- */")
    a("/* Type codes mirror the host header's param_type_t; the module has no")
    a("   uintN_t typedefs yet, so these stay plain macros with no dependency. */")
    a("#define LED_PARAM_U8  1")
    a("#define LED_PARAM_U16 2")
    a("#define LED_PARAM_U32 3")
    a("#define LED_PARAM_RGB 4")
    a("")
    a("/* Macros, not tables: on an 8 KB part a string/struct table costs flash for")
    a("   nothing, while type/offset/size/range are all the decoder needs. */")
    for e in led_effects:
        a(f"/* {e['name']}: {e['param_bytes']} bytes */")
        offset = 0
        for p in parse_effect_params(e["params"]):
            field = p["name"].upper()
            a(f"#define LED_EFF_{e['name']}_{field}_TYPE LED_PARAM_{p['type'].upper()}")
            a(f"#define LED_EFF_{e['name']}_{field}_OFF {offset}")
            a(f"#define LED_EFF_{e['name']}_{field}_SIZE {p['size']}")
            a(f"#define LED_EFF_{e['name']}_{field}_MIN {p['min']}")
            a(f"#define LED_EFF_{e['name']}_{field}_MAX {p['max']}")
            offset += p["size"]
        a("")
    a("/* Longest param block, for fixed-size buffers. */")
    a(f"#define LED_EFFECT_PARAM_MAX {max(e['param_bytes'] for e in led_effects)}")
    a("")
    a("#endif /* BT_MODEL_LIGHT_MODULE_PROTOCOL_GEN_H */")
    a("")

    return "\n".join(lines)


# --- main -----------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(description="Protocol codegen")
    parser.add_argument("--check", action="store_true",
                        help="Compare output against checked-in files; exit 1 on diff")
    args = parser.parse_args()

    targets = [
        (OUT_C, gen_c_header()),
        (OUT_MODULE_C, gen_module_c_header()),
        (OUT_JS, gen_js_constants()),
    ]

    if args.check:
        rc = 0
        for path, content in targets:
            if not path.exists():
                print(f"MISSING: {path.relative_to(ROOT)}", file=sys.stderr)
                rc = 1
                continue
            existing = path.read_text(encoding="utf-8")
            if existing != content:
                print(f"DIFF: {path.relative_to(ROOT)}", file=sys.stderr)
                rc = 1
            else:
                print(f"OK: {path.relative_to(ROOT)}")
        return rc

    for path, content in targets:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8", newline="\n")
        print(f"WROTE: {path.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())