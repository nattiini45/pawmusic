#!/usr/bin/env python3
"""Run the yardstick. See README.md.

    python tests/mix_yardstick/run.py --tool new --split tune
    python tests/mix_yardstick/run.py --tool present --baseline-repo ../reference --split held --out held-present.json
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
from multiprocessing import get_context
import os
from pathlib import Path
import pickle
import time
import traceback

HERE = Path(__file__).resolve().parent
# Tune on the first, report on the second. Never read single songs of the second while tuning.
SPLITS = {"tune": range(100, 148), "held": range(9000, 9100), "dev2": range(20000, 20160), "held2": range(31000, 31100),
          "third": range(40000, 40100)}
FROZEN_FILES = ("sounds.py", "generate.py", "score.py", "other.py")
# The second yardstick: the same scores over songs from generate2.py.
FROZEN_FILES2 = ("sounds.py", "generate.py", "score.py", "generate2.py", "material.py", "scores.py", "fetch.py", "fetch2.py")


# The third: the same scores over songs from generate3.py, whose sources nothing has met.
FROZEN_FILES3 = FROZEN_FILES2 + ("generate3.py", "fetch3.py")


def frozen_state(second: bool = False, third: bool = False) -> dict:
    files = FROZEN_FILES3 if third else FROZEN_FILES2 if second else FROZEN_FILES
    names = ("third",) if third else ("dev2", "held2") if second else ("tune", "held")
    return {name: hashlib.sha256((HERE / name).read_bytes()).hexdigest()[:16] for name in files} | {
        "splits": {k: [SPLITS[k].start, SPLITS[k].stop] for k in names}}


def is_second(seed: int) -> bool:
    return 20000 <= seed < 40000


def is_third(seed: int) -> bool:
    return 40000 <= seed < 41000


def built(seed: int):
    """The song, kept on disk between runs while the generator is unchanged."""
    import numpy as np

    import generate as G
    import sounds

    if is_third(seed):
        import generate3

        state, builder = frozen_state(third=True), generate3.build
        folder = sounds.DATA / "songs" / ("3-" + state["generate3.py"][:8] + state["material.py"][:8])
    elif is_second(seed):
        import generate2

        state, builder = frozen_state(True), generate2.build
        folder = sounds.DATA / "songs" / ("2-" + state["generate2.py"][:8] + state["material.py"][:8])
    else:
        state, builder = frozen_state(), G.build
        folder = sounds.DATA / "songs" / (state["sounds.py"][:8] + state["generate.py"][:8])
    path = folder / f"{seed}.pkl"
    if path.exists():
        song = pickle.loads(path.read_bytes())
        for track in song.tracks:
            track.audio = track.audio.astype(np.float32)
        return song
    song = builder(seed)
    folder.mkdir(parents=True, exist_ok=True)
    kept = copy.copy(song)
    kept.tracks = [copy.copy(t) for t in song.tracks]
    for track in kept.tracks:
        track.audio = track.audio.astype(np.float16)
    temp = path.with_suffix(f".{os.getpid()}")
    temp.write_bytes(pickle.dumps(kept, protocol=5))
    os.replace(temp, path)
    for track in song.tracks:
        track.audio = track.audio.astype(np.float16).astype(np.float32)
    return song


def one(job: tuple) -> dict:
    tool, seed, baseline = job
    import score
    import tools

    try:
        helper = tools.load(tool, baseline)
        if isinstance(seed, str):
            import other

            song = other.SONGS[seed]()
        else:
            song = built(seed)
        started = time.time()
        result = tools.TOOLS[tool](song, helper)
        row = score.score(song, result)
        row["tool_s"] = round(time.time() - started, 2)
        return row
    except Exception:
        return {"seed": seed, "error": traceback.format_exc()[-2000:]}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--tool", required=True)
    parser.add_argument("--baseline-repo", type=Path, help="trusted local reference checkout for present")
    parser.add_argument("--split", choices=[*SPLITS, "other"], default="tune")
    parser.add_argument("--seeds", help="comma-separated seeds instead of a split")
    parser.add_argument("--jobs", type=int, default=2)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--rows", action="store_true", help="print one line per song")
    args = parser.parse_args()
    if args.tool == "present":
        if args.baseline_repo is None:
            parser.error("--tool present requires --baseline-repo with trusted local code")
        if not (args.baseline_repo / "integrations/minimax-code/miniapp/node/pawmusic_helper.py").is_file():
            parser.error("reference tree has no mix helper")
    elif args.baseline_repo is not None:
        parser.error("--baseline-repo is only used with --tool present")
    if args.split == "other" and not args.seeds:
        import other

        seeds = list(other.SONGS)
    else:
        seeds = [int(s) if s.isdigit() else s for s in args.seeds.split(",")] if args.seeds else list(SPLITS[args.split])
    second = any(isinstance(s, int) and is_second(s) for s in seeds)
    third = any(isinstance(s, int) and is_third(s) for s in seeds)
    frozen = HERE / ("frozen3.json" if third else "frozen2.json" if second else "frozen.json")
    changed = frozen.exists() and json.loads(frozen.read_text(encoding="utf-8")) != frozen_state(second, third)
    import score

    with get_context("spawn").Pool(args.jobs, maxtasksperchild=4) as pool:
        rows = []
        for row in pool.imap(one, [(args.tool, s, args.baseline_repo) for s in seeds]):
            rows.append(row)
            if "error" in row:
                print(row["seed"], row["error"], flush=True)
            elif args.rows:
                print(f"{row['seed']} tracks {row['tracks']:2d} d {row['d0']:.2f} → {row['d1']:.2f} / {row['d2']:.2f} moved {row['moved1']:d} "
                      f"named {sum(f['found'] for f in row['faults'])}/{len(row['faults'])} false {row['false_alarms']}", flush=True)
    good = [r for r in rows if "error" not in r]
    report = {"tool": args.tool, "split": args.seeds or args.split, "yardstick": "CHANGED since it was frozen" if changed else "as frozen",
              "errors": len(rows) - len(good), **score.summary(good)}
    print(json.dumps(report, indent=1, ensure_ascii=False))
    if args.out:
        args.out.write_text(json.dumps({"summary": report, "rows": rows}, ensure_ascii=False), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
