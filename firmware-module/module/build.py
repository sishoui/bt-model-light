#!/usr/bin/env python3
"""Build the Keil C51 module firmware image (issue #45).

Compiles and *links* the shared core (firmware-module/core), the pure-C shell
(firmware-module/shell) and the STC8G1K08A register shell (module/main.c) with
the same Keil toolchain the module firmware uses, producing a directly-flashable
``build/module.hex`` plus a per-object code-size report.

Unlike firmware-module/keil-verify/build.py (which proves the core is C51-clean
with a throw-away shell), this is the real product image: main.c owns the UART
ISR, PWMA init and Timer0 tick, and the shell owns the protocol state machine.

Usage (from the repo root):
    python firmware-module/module/build.py              # build, report sizes
    python firmware-module/module/build.py --keep       # keep intermediates
    python firmware-module/module/build.py --model LARGE --opt 8

Exit codes:
    0  all sources compiled, image linked, within flash/SRAM budget
    1  a compile/link failed or the image exceeds budget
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
SHELL_SRC = MODULE_DIR / "shell" / "src"
SHELL_INC = MODULE_DIR / "shell" / "include"
GEN_INC = MODULE_DIR / "include"
BUILD_DIR = HERE / "build"

CORE_FILES = ("mc_frame", "mc_step", "mc_effect", "mc_playback")
SHELL_FILES = ("mc_shell",)

# Budgets from docs/adr/0039 section 13 / module-frame-spec.md section 13:
# 8 KB flash and 1 KB SRAM on the STC8G1K08A.
FLASH_LIMIT = 8192
SRAM_LIMIT = 1024


def find_keil() -> Path | None:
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

    incdir = f"INCDIR({CORE_INC};{SHELL_INC};{GEN_INC};{keil.parent / 'INC' / 'STC'})"
    failed = False
    sizes: dict[str, dict[str, int]] = {}

    def compile_one(name: str, src: Path) -> None:
        cmd = [str(cc), str(src), incdir, args.model,
               f"OPTIMIZE({args.opt},SIZE)",
               f"OBJECT({name}.obj)", f"PRINT({name}.lst)"]
        code, out = run(cmd, BUILD_DIR)
        ok = re.search(r"0 ERROR\(S\)", out) is not None
        print(f"  {name:<16} {'ok' if ok else 'FAILED'}")
        if not ok:
            print(out)
            failed = True
        sizes[name] = parse_size(BUILD_DIR / f"{name}.lst")

    for name in CORE_FILES:
        compile_one(name, CORE_SRC / f"{name}.c")
    for name in SHELL_FILES:
        compile_one(name, SHELL_SRC / f"{name}.c")
    compile_one("main", HERE / "main.c")

    cmd = [str(asm), str(HERE / "startup.a51"), "OBJECT(startup.obj)"]
    code, out = run(cmd, BUILD_DIR)
    ok = re.search(r"0 ERROR\(S\)", out) is not None
    print(f"  {'startup':<16} {'ok' if ok else 'FAILED'}")
    if not ok:
        print(out)
        failed = True

    if failed:
        print("\nCompilation failed; not linking.")
        return 1

    objs = ",".join([f"{n}.obj" for n in CORE_FILES]
                    + [f"{n}.obj" for n in SHELL_FILES]
                    + ["main.obj", "startup.obj"])
    cmd = [str(linker), objs, "TO", "module.hex"]
    code, out = run(cmd, BUILD_DIR)
    if "0 ERROR(S)" not in out:
        print(out)
        print("\nLink failed.")
        return 1

    link = parse_link_size(out)
    hex_path = BUILD_DIR / "module.hex"

    print()
    print(f"Keil C51 {args.model} model -- module firmware (issue #45)")
    print(f"  {'file':<16}{'code':>8}")
    total_code = 0
    for name in CORE_FILES:
        c = sizes[name].get("CODE SIZE", 0)
        total_code += c
        print(f"  {name:<16}{c:>8}")
    shell_code = 0
    for name in SHELL_FILES:
        c = sizes[name].get("CODE SIZE", 0)
        shell_code += c
        print(f"  {name:<16}{c:>8}")
    main_code = sizes.get("main", {}).get("CODE SIZE", 0)
    print(f"  {'shell subtotal':<16}{shell_code:>8}")
    print(f"  {'main (+startup)':<16}{main_code:>8}")
    print(f"  {'core+shell subtotal':<16}{total_code + shell_code:>8}")
    if link:
        print(f"  {'image':<16}{link['code']:>8}  "
              f"data={link['data']} xdata={link['xdata']}")

    ok = True
    if total_code + shell_code + main_code > FLASH_LIMIT:
        print(f"\n  WARNING: image code is {link['code'] if link else '?'} B, "
              f"over the {FLASH_LIMIT} B flash budget.")
        ok = False
    if link:
        if link["xdata"] > SRAM_LIMIT:
            print(f"\n  WARNING: xdata is {link['xdata']} B, over the "
                  f"{SRAM_LIMIT} B SRAM budget.")
            ok = False
        if link["code"] > FLASH_LIMIT:
            print(f"  Note: whole-image code is {link['code']} B; budget "
                  f"{FLASH_LIMIT} B.")

    if hex_path.is_file():
        print(f"\n  hex: {hex_path}  ({hex_path.stat().st_size} B)")

    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
