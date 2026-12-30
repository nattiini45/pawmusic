"""Inspect the portable sample sets. Use studio install to add or repair them."""

import json
import sys
from layout import ROOT, D
from studio_dist import verify_files

SETS = {
    "acoustic-v1": ["Guitar/Meta-Nylon-Guitar", "Bass/FreePats-ElectricBass-YR", "Willow/Source"],
}


def lock_of(name):
    if name not in SETS:
        raise ValueError("Unknown sample set")
    return ROOT / "locks" / (name + ".lock.json")


if __name__ == "__main__":
    cmd, *args = sys.argv[1:] or ["list"]
    if cmd == "list" and not args:
        for name, folders in SETS.items():
            print(name, folders, "locked" if lock_of(name).is_file() else "missing lock")
    elif cmd == "check" and len(args) == 1:
        files = json.loads(lock_of(args[0]).read_text(encoding="utf-8"))["files"]
        verify_files(D, files)
        print("verified", len(files), "files")
    else:
        raise SystemExit("Use samples list or samples check NAME. For installation use setup.cmd.")
