"""Build engine/classic-fx.wasm, the older effects as Studio's Live mix runs them.

python Tools/classic/build_wasm.py           build and write the file
python Tools/classic/build_wasm.py --check   rebuild elsewhere and fail unless it matches byte for byte

The source is the one the export compiles. Needs the pinned 'ziglang' package.
"""

from __future__ import annotations

import argparse
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SOURCE = Path(__file__).resolve().parent / "classic_fx.cpp"
WASM = ROOT / "engine" / "classic-fx.wasm"
EXPORTS = ("pawfx_new", "pawfx_free", "pawfx_process", "malloc")


def build(folder: Path) -> bytes:
    out = folder / WASM.name
    command = [sys.executable, "-m", "ziglang", "c++", "-target", "wasm32-wasi", "-mexec-model=reactor", "-std=c++17", "-O2",
               "-ffp-contract=off", "-fno-exceptions", "-s", "-Wl," + ",".join(f"--export={name}" for name in EXPORTS),
               str(SOURCE.relative_to(ROOT)), "-o", str(out)]
    subprocess.run(command, cwd=ROOT, check=True)
    return out.read_bytes()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail unless the committed file matches a fresh build")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        data = build(Path(tmp))
    if args.check:
        if WASM.is_file() and WASM.read_bytes() == data:
            print("classic effects match their source")
            return 0
        print("engine/classic-fx.wasm does not match the source")
        return 1
    WASM.write_bytes(data)
    print(f"wrote {WASM.relative_to(ROOT)} ({len(data)} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
