#!/usr/bin/env python3
"""Build the Keil C51 verification image for the shared module core.

Why this exists: `firmware-module/` is Keil-only and never enters CI (licence
plus a Windows dependency that cannot be reproduced on a runner). That makes it
easy to believe the module firmware is tested when it is not. This script
closes the smallest useful part of that gap: it compiles and *links* the shared
core (firmware-module/core) with the same Keil toolchain the module firmware
uses, so "the core is C51-clean" is a claim backed by a build rather than an
intention. Everything else about the module is still bench-only -- see
docs/smoke-test.md section 9.

Unlike the Unity suite (firmware/test/test_module_core), which proves the core
is *correct*, this proves it is *buildable* on the target compiler. Neither
replaces the other.

Usage (from the repo root):
    python firmware-module/keil-verify/build.py            # build, report sizes
    python firmware-module/keil-verify/build.py --keep     # keep intermediates

Exit codes:
    0  all core sources compiled and the image linked
    1  a compile or link failed
    2  the Keil toolchain was not found
"""
from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
MODULE_DIR = HERE.parent
REPO_ROOT = MODULE_DIR.parent
CORE_SRC = MODULE_DIR / "core" / "src"
CORE_INC = MODULE_DIR / "core" / "include"
GEN_INC = MODULE_DIR / "include"
BUILD_DIR = HERE / "build"

CORE_FILES = ("mc_frame", "mc_step", "mc_effect", "mc_playback")

# Budgets from docs/adr/0039 section 13.1 / module-frame-spec.md section 13:
# 8 KB flash and 1 KB SRAM on the STC8G1K08A.
FLASH_LIMIT = 8192
SRAM_LIMIT = 1024


def find_keil() -> Path | None:
    """Locate the Keil C51 installation.

    KEIL_C51_DIR wins if set; otherwise probe the default installer locations.
    The bin directory is what we want, so a caller can point KEIL_C51_DIR at
    either the install root or its C51/BIN.
    """
    env = os.environ.get("KEIL_C51_DIR")
    candidates: list[Path] = []
    if env:
        root = Path(env)
        candidates += [root / "C51" / "BIN", root / "BIN", root]
    candidates += [
        Path("C:/Keil_v5/C51/BIN"),
        Path("C:/Keil/C51/BIN"),
        Path("C:/Keil_v4/C51/BIN"),
    ]
    for cand in candidates:
        if (cand / "C51.exe").is_file() and (cand / "BL51.exe").is_file():
            return cand
    return None


def run(cmd: list[str], cwd: Path) -> tuple[int, str]:
    proc = subprocess.run(
        cmd, cwd=str(cwd), capture_output=True, text=True, errors="replace"
    )
    return proc.returncode, (proc.stdout or "") + (proc.stderr or "")


def parse_size(listing: Path) -> dict[str, int]:
    """Pull the code/data/xdata totals out of a C51 .lst file."""
    out: dict[str, int] = {}
    if not listing.is_file():
        return out
    text = listing.read_text(encoding="latin-1")
    for key in ("CODE SIZE", "DATA SIZE", "XDATA SIZE"):
        m = re.search(rf"{key}\s*=\s*([0-9]+)", text)
        if m:
            out[key] = int(m.group(1))
    return out


def parse_link_size(output: str) -> dict[str, int]:
    """Parse BL51's 'Program Size: data=.. xdata=.. code=..' line."""
    out: dict[str, int] = {}
    m = re.search(r"Program Size:\s*data=([0-9.]+)\s+xdata=([0-9.]+)\s+code=([0-9]+)",
                  output)
    if m:
        out["data"] = int(float(m.group(1)))
        out["xdata"] = int(float(m.group(2)))
        out["code"] = int(m.group(3))
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--keep", action="store_true", help="keep build intermediates")
    ap.add_argument("--model", default="LARGE",
                    choices=("SMALL", "COMPACT", "LARGE"),
                    help="C51 memory model (default LARGE; see README)")
    ap.add_argument("--opt", default=8, type=int,
                    help="C51 OPTIMIZE level with SIZE preference "
                         "(default 8; level 2 costs ~40%% more flash)")
    args = ap.parse_args()

    keil = find_keil()
    if keil is None:
        print("Keil C51 not found. Set KEIL_C51_DIR to the install root "
              "(e.g. C:/Keil_v5) or install it at the default path.")
        return 2

    cc = keil / "C51.exe"
    asm = keil / "A51.exe"
    linker = keil / "BL51.exe"

    if BUILD_DIR.exists() and not args.keep:
        shutil.rmtree(BUILD_DIR)
    BUILD_DIR.mkdir(parents=True, exist_ok=True)

    incdir = f"INCDIR({CORE_INC};{GEN_INC})"
    failed = False
    sizes: dict[str, dict[str, int]] = {}

    for name in CORE_FILES:
        src = CORE_SRC / f"{name}.c"
        cmd = [str(cc), str(src), incdir, args.model,
               f"OPTIMIZE({args.opt},SIZE)",
               f"OBJECT({name}.obj)", f"PRINT({name}.lst)"]
        code, out = run(cmd, BUILD_DIR)
        ok = "0 ERROR(S)" in out.replace("0 WARNING(S),  0 ERROR(S)", "0 ERROR(S)")
        ok = re.search(r"0 ERROR\(S\)", out) is not None
        print(f"  {name:<14} {'ok' if ok else 'FAILED'}")
        if not ok:
            print(out)
            failed = True
        sizes[name] = parse_size(BUILD_DIR / f"{name}.lst")

    cmd = [str(cc), str(HERE / "main.c"), incdir, args.model,
           f"OPTIMIZE({args.opt},SIZE)", "OBJECT(main.obj)"]
    code, out = run(cmd, BUILD_DIR)
    ok = re.search(r"0 ERROR\(S\)", out) is not None
    print(f"  {'main':<14} {'ok' if ok else 'FAILED'}")
    if not ok:
        print(out)
        failed = True

    cmd = [str(asm), str(HERE / "startup.a51"), "OBJECT(startup.obj)"]
    code, out = run(cmd, BUILD_DIR)
    ok = re.search(r"0 ERROR\(S\)", out) is not None
    print(f"  {'startup':<14} {'ok' if ok else 'FAILED'}")
    if not ok:
        print(out)
        failed = True

    if failed:
        print("\nCompilation failed; not linking.")
        return 1

    objs = ",".join([f"{n}.obj" for n in CORE_FILES]
                    + ["main.obj", "startup.obj"])
    # BL51 has no FORMAT() directive here; the default output named *.hex in
    # the TO clause is the Keil binary format. That is enough for this check,
    # whose subject is the size report and the absence of link errors.
    cmd = [str(linker), objs, "TO", "verify.hex"]
    code, out = run(cmd, BUILD_DIR)
    if "0 ERROR(S)" not in out:
        print(out)
        print("\nLink failed.")
        return 1

    link = parse_link_size(out)
    hex_path = BUILD_DIR / "verify.hex"

    print()
    print(f"Keil C51 {args.model} model -- shared core + verification shell")
    print(f"  {'file':<16}{'code':>8}")
    total_code = 0
    for name in CORE_FILES:
        c = sizes[name].get("CODE SIZE", 0)
        total_code += c
        print(f"  {name:<16}{c:>8}")
    print(f"  {'core subtotal':<16}{total_code:>8}")
    if link:
        print(f"  {'image':<16}{link['code']:>8}  "
              f"data={link['data']} xdata={link['xdata']}")

    ok = True
    # The number that matters for #45 is the core subtotal: the real firmware
    # adds a UART ISR, PWM setup and a tick loop, but those are small, and the
    # ~2 KB of verification plumbing in the shell is not going to ship. Report
    # both, and warn on whichever exceeds its budget.
    if total_code > FLASH_LIMIT:
        print(f"\n  WARNING: core is {total_code} B, over the "
              f"{FLASH_LIMIT} B flash budget.")
        ok = False
    if link:
        if link["xdata"] > SRAM_LIMIT:
            print(f"\n  WARNING: xdata is {link['xdata']} B, over the "
                  f"{SRAM_LIMIT} B SRAM budget.")
            ok = False
        if link["code"] > FLASH_LIMIT:
            print(f"  Note: whole-image code is {link['code']} B; "
                  f"~{link['code'] - total_code} B of that is the "
                  f"verification shell, which does not ship.")

    if hex_path.is_file():
        print(f"\n  hex: {hex_path}  ({hex_path.stat().st_size} B)")

    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
