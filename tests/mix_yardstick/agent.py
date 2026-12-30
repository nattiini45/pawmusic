#!/usr/bin/env python3
"""The yardstick for an agent that has only the connector.

    python tests/mix_yardstick/agent.py make --seeds 20000,20001 --kit <folder> --truth <file>
    python tests/mix_yardstick/agent.py score --truth <file> --answers <folder>

`make` writes songs as ordinary pawmusic projects with nothing that says what is
wrong; the truth stays in its own file. The agent saves its changes in the
projects and lists what it found in <answers>/<song>/claims.json:

    [{"kind": "level|buried|masking|resonance|harsh|sibilance|wide_low|pumping",
      "track": "...", "direction": "loud|quiet", "bars": [first, last], "hz": 0}]

`score` reads <answers>/<song>/song.json and claims.json and gives the same
numbers run.py does.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import shutil
import sys

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(REPO / "Tools"))


def make(seeds: list, kit: Path, truth: Path) -> None:
    import soundfile as sf

    import project
    import run

    names = {}
    (kit / "songs").mkdir(parents=True, exist_ok=True)
    start = len(json.loads(truth.read_text(encoding="utf-8"))) if truth.exists() else 0
    for n, seed in enumerate(seeds, start + 1):
        song = run.built(seed)
        name = f"mix-{n:02d}"
        names[name] = seed
        root = kit / "songs" / name
        project.init_song(root, name, bpm=song.bpm, bars=song.bars)
        for track in song.tracks:
            sf.write(root / "stems" / (track.name + ".wav"), track.audio, 48000, subtype="PCM_24")
            project.add_track(root, track.name, "stem", f"stems/{track.name}.wav")
        doc = json.loads((root / "song.json").read_text(encoding="utf-8"))
        if song.beats != 4:
            doc["time_signature"] = [song.beats, 4]
        if song.give_sections:
            doc["sections"] = [{"id": f"s{i}", "name": label, "start_bar": float(a), "end_bar": float(b), "color": None}
                               for i, (label, a, b) in enumerate(song.sections)]
        (root / "song.json").write_text(json.dumps(doc, indent=2) + "\n", newline="\n", encoding="utf-8")
        print(name, len(song.tracks), "tracks", flush=True)
    shutil.copy(HERE / "agent_kit" / "connect.py", kit / "connect.py")
    before = json.loads(truth.read_text(encoding="utf-8")) if truth.exists() else {}
    truth.write_text(json.dumps(before | names), encoding="utf-8")


def _result(song, answers: Path) -> dict:
    doc = json.loads((answers / "song.json").read_text(encoding="utf-8"))
    gains, lanes, stages = {}, {}, {}
    for name, track in doc["tracks"].items():
        if track.get("mute"):
            gains[name] = -90.0
        elif track.get("gain_db"):
            gains[name] = float(track["gain_db"])
        lane = (track.get("automation") or {}).get("gain_db")
        if lane and not track.get("mute"):
            lanes[name] = lane
        if track.get("fx"):
            stages[name] = track["fx"]
    claims = []
    said = json.loads((answers / "claims.json").read_text(encoding="utf-8")) if (answers / "claims.json").exists() else []
    for c in said:
        claim = {"kind": c.get("kind"), "track": c.get("track"), "hz": c.get("hz"), "direction": c.get("direction"), "sections": None}
        if claim["kind"] == "buried":
            claim["direction"] = "quiet"
        if c.get("bars"):
            a, b = float(c["bars"][0]) - 1, float(c["bars"][-1])
            claim["sections"] = [i for i, (_n, x, y) in enumerate(song.sections) if min(b, y) - max(a, x) >= 0.5 * (y - x)] or None
        claims.append(claim)
    ops = (gains, lanes, stages)
    return {"claims": claims, "level_ops": ops, "all_ops": ops}


def score(truth: Path, answers: Path, out: Path | None) -> None:
    import run
    import score as scoring

    rows = []
    for name, seed in sorted(json.loads(truth.read_text(encoding="utf-8")).items()):
        if not (answers / name / "song.json").exists():
            continue
        song = run.built(seed)
        rows.append(scoring.score(song, _result(song, answers / name)) | {"name": name})
    report = {"songs_answered": len(rows), **scoring.summary(rows)}
    print(json.dumps(report, indent=1, ensure_ascii=False))
    if out:
        out.write_text(json.dumps({"summary": report, "rows": rows}, ensure_ascii=False), encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("step", choices=["make", "score"])
    parser.add_argument("--seeds")
    parser.add_argument("--kit", type=Path)
    parser.add_argument("--truth", type=Path, required=True)
    parser.add_argument("--answers", type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    if args.step == "make":
        make([int(s) for s in args.seeds.split(",")], args.kit, args.truth)
    else:
        score(args.truth, args.answers, args.out)


if __name__ == "__main__":
    main()
