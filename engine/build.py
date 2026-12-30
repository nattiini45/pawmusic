"""Build engine/paw-core.wasm and engine/tools.json from engine/core, and record what the core offers for
Studio's page and Python to compare at start.

python engine/build.py           build and write the files
python engine/build.py --check   rebuild elsewhere and fail unless all match byte for byte
python engine/build.py --record  write the record of the committed core without building
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ENGINE = Path(__file__).resolve().parent
CORE = ENGINE / "core"
WASM = ENGINE / "paw-core.wasm"
TABLE = ENGINE / "tools.json"
TARGET = "wasm32-unknown-unknown"
INTERFACE = ENGINE / "interface.txt"
# The Studio page and Python must agree on the sound interface.
PAGE = ENGINE.parent / "integrations/minimax-code/miniapp/client/core-version.js"


def build(target_dir: Path) -> bytes:
    cargo_home = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")).resolve()
    remap = [f"--remap-path-prefix={cargo_home}=/cargo", f"--remap-path-prefix={ENGINE.parent}=/paw"]
    env = dict(os.environ, CARGO_TARGET_DIR=str(target_dir), RUSTFLAGS=" ".join(["-C target-feature=+simd128,+bulk-memory", *remap]))
    env.pop("CARGO_ENCODED_RUSTFLAGS", None)
    subprocess.run(["cargo", "build", "--release", "--locked", "--target", TARGET], cwd=CORE, env=env, check=True)
    return (target_dir / TARGET / "release" / "paw_core.wasm").read_bytes()


def _core(wasm: Path):
    sys.path.insert(0, str(ENGINE.parent / "Tools"))
    import core_host

    return core_host.Core(wasm, check=False)


def table(wasm: Path) -> str:
    return json.dumps(_core(wasm).describe(), indent=1) + "\n"


def records(wasm: Path) -> dict[Path, str]:
    """The files that say what this core offers."""
    value = _core(wasm).interface()
    files = {INTERFACE: value + "\n"}
    if PAGE.parent.is_dir():
        files[PAGE] = ("// Written by engine/build.py: what the sound core this page was written with offers.\n"
                       f"export const CORE_INTERFACE = '{value}';\n")
    return files


def write_records() -> None:
    for path, text in records(WASM).items():
        path.write_text(text, encoding="utf-8", newline="\n")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail unless the committed files match a fresh build")
    parser.add_argument("--record", action="store_true", help="record what the committed core offers")
    args = parser.parse_args()
    if args.record:
        write_records()
        return 0
    if args.check:
        with tempfile.TemporaryDirectory() as tmp:
            fresh = build(Path(tmp) / "target")
            path = Path(tmp) / "paw-core.wasm"
            path.write_bytes(fresh)
            problems = []
            if not WASM.is_file() or WASM.read_bytes() != fresh:
                problems.append("engine/paw-core.wasm does not match the source")
            if not TABLE.is_file() or TABLE.read_text(encoding="utf-8") != table(path):
                problems.append("engine/tools.json does not match the source")
            for record, text in records(path).items():
                if not record.is_file() or record.read_text(encoding="utf-8") != text:
                    problems.append(f"{record.relative_to(ENGINE.parent).as_posix()} does not match the source")
        for problem in problems:
            print(problem)
        if not problems:
            print("engine matches its source")
        return 1 if problems else 0
    data = build(CORE / "target")
    WASM.write_bytes(data)
    TABLE.write_text(table(WASM), encoding="utf-8", newline="\n")
    write_records()
    print(f"wrote {WASM.relative_to(ENGINE.parent)} ({len(data)} bytes) and {TABLE.relative_to(ENGINE.parent)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
