#!/usr/bin/env python3
"""Repeatability + effect-table invariant tests for protocol codegen.

Verifies (without mutating the working tree):
  1. Generating twice yields byte-identical output (determinism), per target.
  2. The checked-in files match fresh generation (consistency).
  3. Effect-table invariants: IDs sit in their segment, no duplicate IDs,
     segments do not overlap, and each LED effect's declared `param_bytes`
     equals the sum of its parameter sizes.
  4. The segment validator rejects out-of-segment ids, duplicates, wrong
     declared lengths and unknown scopes (so a bad CSV row cannot pass CI).
  5. The module header is ASCII-only and compiles as C89 with a host
     compiler (skipped when none is installed).

Calls the generator's pure functions in-process so no files are written.
Exit 0 on success, 1 on failure.
"""
from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))

import generate  # noqa: E402

C89_COMPILERS = ("gcc", "cc", "clang")


def fail(errors: list[str], msg: str) -> None:
    print(f"FAIL: {msg}", file=sys.stderr)
    errors.append(msg)


def define_value(text: str, macro: str) -> str | None:
    """Value of a `#define MACRO value` line, ignoring whitespace alignment.

    Handles both `#define M 1` and enum-style `M = 1,` so the same helper can
    read the module header's macros and the host header's param_type_t enum.
    """
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith(f"#define {macro} "):
            return line[len(f"#define {macro} "):].split()[0]
        if line.startswith(f"{macro} = "):
            return line[len(f"{macro} = "):].split(",")[0].strip()
    return None


def check_determinism(errors: list[str]) -> None:
    targets = (
        ("C header", generate.gen_c_header),
        ("module header", generate.gen_module_c_header),
        ("JS constants", generate.gen_js_constants),
    )
    for label, gen in targets:
        if gen() != gen():
            fail(errors, f"{label} is not deterministic")


def check_checked_in(errors: list[str]) -> None:
    targets = (
        (generate.OUT_C, generate.gen_c_header),
        (generate.OUT_MODULE_C, generate.gen_module_c_header),
        (generate.OUT_JS, generate.gen_js_constants),
    )
    for path, gen in targets:
        rel = path.relative_to(ROOT)
        if not path.exists():
            fail(errors, f"MISSING: {rel}")
            continue
        if path.read_text(encoding="utf-8") != gen():
            fail(errors, f"DIFF: {rel} (checked-in != fresh generation)")


def check_effect_tables(errors: list[str]) -> None:
    strip, led = generate.load_effect_tables()

    strip_ids = {int(e["code"], 16) for e in strip}
    led_ids = {int(e["code"], 16) for e in led}
    overlap = strip_ids & led_ids
    if overlap:
        fail(errors, f"effect segments overlap: {sorted(hex(i) for i in overlap)}")

    for e in strip:
        code = int(e["code"], 16)
        if not generate.EFFECT_SEG_STRIP_MIN <= code <= generate.EFFECT_SEG_STRIP_MAX:
            fail(errors, f"strip effect {e['name']} id {e['code']} outside strip segment")

    for e in led:
        code = int(e["code"], 16)
        if not generate.EFFECT_SEG_LED_MIN <= code <= generate.EFFECT_SEG_LED_MAX:
            fail(errors, f"LED effect {e['name']} id {e['code']} outside LED segment")
        declared = e["param_bytes"]
        actual = generate.effect_param_bytes(e)
        if declared != actual:
            fail(errors, f"LED effect {e['name']} declares {declared} param bytes, schema sums to {actual}")
        if e["scope"] not in generate.EFFECT_SCOPES:
            fail(errors, f"LED effect {e['name']} has unknown scope {e['scope']!r}")

        # The module header emits one OFF/SIZE pair per param. Those must tile
        # [0, param_bytes) exactly: an emitted offset past the declared length
        # would make the module read past the payload it was validated against.
        offset = 0
        for p in generate.parse_effect_params(e["params"]):
            if offset + p["size"] > declared:
                fail(errors, f"LED effect {e['name']} param {p['name']} overruns "
                             f"declared {declared} bytes")
            offset += p["size"]


def check_validator_rejects_bad_rows(errors: list[str]) -> None:
    def row(**over: object) -> dict:
        base = {
            "code": "0x20",
            "name": "SOLID",
            "description": "",
            "params": "level:u8:0-255",
            "scope": "channel",
            "param_bytes": 1,
        }
        base.update(over)
        return base

    bad_cases = {
        "out-of-segment id": [row(code="0x01")],
        "duplicate id": [row(), row(name="SOLID2")],
        "wrong param_bytes": [row(param_bytes=2)],
        "unknown scope": [row(scope="strip")],
    }
    for label, rows in bad_cases.items():
        try:
            generate.validate_effect_segment(
                rows, "fake.csv", generate.EFFECT_SEG_LED_MIN, generate.EFFECT_SEG_LED_MAX
            )
        except ValueError:
            continue
        fail(errors, f"validator accepted a row with {label}")


def check_module_header_c89(errors: list[str]) -> None:
    text = generate.OUT_MODULE_C.read_text(encoding="utf-8")
    if not text.isascii():
        fail(errors, "module header must be ASCII-only (Keil C51 encoding)")

    # Every param must expose a machine-readable type next to its offset/size;
    # "type only in a comment" is not a schema the module firmware can key off.
    _, led_effects = generate.load_effect_tables()
    for e in led_effects:
        if e["scope"] not in generate.EFFECT_SCOPES:
            continue
        for p in generate.parse_effect_params(e["params"]):
            macro = f"LED_EFF_{e['name']}_{p['name'].upper()}"
            for suffix in ("_TYPE", "_OFF", "_SIZE"):
                if f"#define {macro}{suffix}" not in text:
                    fail(errors, f"module header missing {macro}{suffix}")

    host = generate.OUT_C.read_text(encoding="utf-8")
    for code, name in (("1", "U8"), ("2", "U16"), ("3", "U32"), ("4", "RGB")):
        if not define_value(host, f"PARAM_{name}") == code:
            fail(errors, f"host header PARAM_{name} != {code} (type codes drifted)")
        if not define_value(text, f"LED_PARAM_{name}") == code:
            fail(errors, f"module header LED_PARAM_{name} != {code} (type codes drifted)")

    compiler = next((c for c in C89_COMPILERS if shutil.which(c)), None)
    if compiler is None:
        print("SKIP: module header C89 compile (no gcc/cc/clang found)")
        return

    probe = (
        '#include "module_protocol_gen.h"\n'
        "\n"
        "static unsigned char probe[LED_EFFECT_COUNT];\n"
        "\n"
        "int main(void)\n"
        "{\n"
        "    probe[0] = (unsigned char)LED_EFF_SOLID;\n"
        "    probe[1] = (unsigned char)(LED_EFF_BREATH_LEN\n"
        "                               + LED_EFF_BREATH_WAVEFORM_OFF\n"
        "                               + LED_EFF_BREATH_WAVEFORM_SIZE\n"
        "                               + LED_EFF_BREATH_PERIOD_MS_TYPE\n"
        "                               + LED_EFF_BLINK_ON_MS_MAX / 1000);\n"
        "    return (int)probe[0] + (int)probe[1];\n"
        "}\n"
    )
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "probe.c"
        src.write_text(probe, encoding="ascii")
        proc = subprocess.run(
            [compiler, "-std=c89", "-pedantic-errors", "-fsyntax-only",
             "-I", str(generate.OUT_MODULE_C.parent), str(src)],
            capture_output=True,
            text=True,
        )
    if proc.returncode != 0:
        fail(errors, f"module header does not compile as C89:\n{proc.stderr.strip()}")


def main() -> int:
    errors: list[str] = []

    check_determinism(errors)
    check_checked_in(errors)
    check_effect_tables(errors)
    check_validator_rejects_bad_rows(errors)
    check_module_header_c89(errors)

    if errors:
        return 1
    print("OK: codegen is deterministic, checked-in files are up to date, effect tables are consistent")
    return 0


if __name__ == "__main__":
    sys.exit(main())
