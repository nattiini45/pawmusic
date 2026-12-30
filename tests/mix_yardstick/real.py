#!/usr/bin/env python3
"""The tool on real finished mixes, beside the yardstick and without a bar.

The yardstick's reference balance is a table written by hand, so a good score
there shows that the tool matches our own table. Here the reference is what the
people who made each song released: their stems, at their levels. Faults are
planted in them, and two jobs are measured apart. A, "check this mix": whether an
untouched original is left alone, and whether a mix with a planted fault is nearer
to the released balance after the proposal is kept. B, a first balance that is
asked for: how much nearer to the released balance it comes from stems at one
loudness and, with --raw, from the stems as they were recorded. No model was
trained on these songs; the check's limits were set on the nine AlbumDB ones.

    python tests/mix_yardstick/real.py --data <folder> [--raw <folder>] [--tool new|<git revision>] [--published] [--originals] [--out results.json]

With --originals only the untouched songs are judged. With --published every case is judged twice from the same measurements: with the
tool's own ranges and with the ranges of the study.

<folder>/<id>/ holds stems/<name>.wav (48 kHz stereo) and meta.json with the
fields of real.json, which lists the songs, their licences and their sources.
The audio is never committed.
"""

from __future__ import annotations

import argparse
import json
import math
from multiprocessing import get_context
from pathlib import Path
import subprocess
import sys
import zlib

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import generate as G
import tools

# One excerpt of this length from each song, starting a fifth of the way in.
SECONDS = 150
LEVEL_FAULTS, BURIED_FAULTS = 8, 2
# A track is one a fault can be planted on when it is within this of the mix and plays this often.
AUDIBLE_DB, AUDIBLE_SHARE = 25.0, 0.15

# Jobs and their spread from a mixing study, in place of the hand-written ones:
# B. De Man, B. Leonard, R. King, J. D. Reiss, "An analysis and evaluation of audio
# features for multitrack music mixtures", ISMIR 2014, Table 2 (CC BY 4.0), 8 songs
# mixed by 8 engineers each, loudness in LU against the whole mix, mean and SD between
# engineers. The printed table has bass and lead vocal the other way round from the
# paper's own text (vocal about -3 LU and far the loudest); the text is followed.
STUDY = {"lead_vocal": (-2.65, 1.52), "bass": (-9.50, 3.51), "kick": (-13.15, 4.05), "snare": (-16.78, 6.17), "drums": (-12.68, 5.46)}
# The usual range reaches this many of the study's standard deviations either side.
STUDY_SPREADS = 1.5


def published_ranges(ranges: dict) -> dict:
    voice = STUDY["lead_vocal"][0]
    out = dict(ranges)
    for job, (mean, spread) in STUDY.items():
        if job != "lead_vocal":
            out[job] = (round(mean - voice, 2), round(STUDY_SPREADS * spread, 2), round(STUDY_SPREADS * spread, 2))
    return out


def load(tool: str):
    """The mix actions of this tree, or of a git revision."""
    if tool == "new":
        return tools.load("new")
    node = Path.home() / ".cache" / "pawmusic-yardstick" / ("rules-" + tool) / tools.NODE
    if not (node / "pawmusic_helper.py").exists():
        root = node.parents[len(Path(tools.NODE).parts) - 1]
        root.mkdir(parents=True, exist_ok=True)
        archive = subprocess.run(["git", "-C", str(tools.REPO), "archive", tool, tools.NODE], check=True, capture_output=True).stdout
        subprocess.run(["tar", "-x", "-C", str(root)], input=archive, check=True)
    return tools._helper(node, "real_" + tool)


def read_song(folder: Path, delivered: Path | None = None) -> tuple:
    """The excerpt of one song. With `delivered` the same excerpt of its stems as recorded."""
    import soundfile as sf

    meta = json.loads((folder / "meta.json").read_text(encoding="utf-8"))
    paths = sorted(((delivered or folder) / "stems").glob("*.wav"))
    frames = max(sf.info(str(p)).frames for p in paths)
    length = min(frames, SECONDS * G.RATE)
    start = min(frames // 5, frames - length)
    stems = {}
    for path in paths:
        x, rate = sf.read(str(path), dtype="float32", always_2d=True, start=min(start, sf.info(str(path)).frames), frames=length)
        if rate != G.RATE:
            raise SystemExit(f"{path}: {rate} Hz, expected {G.RATE}")
        x = np.pad(x, ((0, length - len(x)), (0, 0)))
        if x.shape[1] == 1:
            x = np.repeat(x, 2, axis=1)
        if np.abs(x).max() > 1e-4:
            stems[path.stem] = x[:, :2]
    return meta, stems, length


class Song:
    """What tools.Session needs of a song."""

    def __init__(self, stems: dict, frames: int):
        self.bpm, self.beats, self.frames, self.give_sections, self.sections = 120.0, 4, frames, False, []
        self.bars = max(1, math.ceil(frames / G.RATE / 2.0))
        self.tracks = [G.Track(name, "", True, [], audio) for name, audio in stems.items()]


def loudness(powers: np.ndarray) -> float:
    value = G.gated(powers)
    return -90.0 if value is None else value


def applied(powers: dict, gains: dict, lanes: dict, bar_s: float) -> dict:
    out = {}
    for name, p in powers.items():
        if lanes.get(name):
            at = (np.arange(len(p)) + 0.5) * 0.1 / bar_s
            db = np.interp(at, [x[0] for x in lanes[name]], [x[1] for x in lanes[name]])
            out[name] = loudness(p * 10 ** (db / 10))
        else:
            out[name] = loudness(p) + gains.get(name, 0.0)
    return out


def error(levels: dict, released: dict, names: list) -> float:
    """Mean distance from the released balance in LU, the overall level aside."""
    off = np.array([levels[n] - released[n] for n in names])
    return float(np.mean(np.abs(off - np.median(off))))


def faults(name: str, powers: dict, total: np.ndarray) -> list:
    """The planted faults of one song: the same for every tool, drawn from its name."""
    rng = np.random.default_rng(zlib.crc32(name.encode()))
    mix = loudness(total)
    audible = [n for n, p in powers.items()
               if loudness(p) > mix - AUDIBLE_DB and float(np.mean(p > 10 ** ((mix - AUDIBLE_DB - 10) / 10))) >= AUDIBLE_SHARE]
    out = [{"type": "level", "track": audible[int(rng.integers(len(audible)))], "db": float(rng.choice([-1, 1]) * rng.uniform(7, 12))}
           for _ in range(LEVEL_FAULTS)]
    voices = [n for n in audible if any(w in n.lower().replace("_", " ") for w in ("vox lead", "vox_lead", "lead vox", "lead vocal", "voxlead"))]
    if voices:
        steps = len(total)
        for _ in range(BURIED_FAULTS):
            a = int(rng.integers(0, int(steps * 0.7)))
            out.append({"type": "section", "track": voices[0], "db": -float(rng.uniform(8, 12)), "from": a, "to": a + int(steps * 0.25)})
    return out


def equal_loudness(stems: dict, released: dict) -> None:
    """Brings every audible stem to one loudness, the middle one of the released song.
    In place: a second copy of thirty stems does not fit in memory."""
    common = float(np.median([v for v in released.values() if v > -70]))
    for name, x in stems.items():
        if released[name] > -70:
            x *= np.float32(10 ** ((common - released[name]) / 20))


def first_balance(helper, stems: dict, frames: int, released: dict) -> dict:
    """Job B from one start: a first balance, asked for, and how near the released one it comes."""
    session = tools.Session(helper, Song(stems, frames))
    session.doc.pop("sections", None)
    answer = session.suggest("levels", first=True)
    gains, lanes, _stages = session.applied(answer.get("ops"))
    powers = {n: G.k_powers(x) for n, x in stems.items()}
    names = [n for n in stems if released.get(n, -90.0) > -70]
    before = {n: loudness(p) for n, p in powers.items()}
    after = applied(powers, gains, lanes, 2.0)
    return {"tracks": len(names), "d0": error(before, released, names), "d1": error(after, released, names),
            "moves": len(answer.get("moves") or []), "lead": answer.get("lead")}


def one_song(helper, folder: Path, tables: dict, originals: bool = False, delivered: Path | None = None) -> dict:
    judge = helper.mix_tools.mix_suggest.mix_judge
    meta, stems, frames = read_song(folder)
    hop = G.RATE // 10
    clean = {n: G.k_powers(x) for n, x in stems.items()}
    released = {n: loudness(p) for n, p in clean.items()}
    total = G.k_powers(sum(x.astype(np.float64) for x in stems.values()))
    rows = {table: [] for table in tables}
    for fault in [None, *([] if originals else faults(meta["id"], clean, total))]:
        audio, powers = dict(stems), dict(clean)
        if fault:
            curve = np.full(frames, fault["db"], np.float32)
            if fault["type"] == "section":
                curve[:] = 0.0
                curve[fault["from"] * hop : fault["to"] * hop] = fault["db"]
                curve = np.convolve(curve, np.ones(2400, np.float32) / 2400, mode="same").astype(np.float32)
            name = fault["track"]
            audio[name] = stems[name] * (10 ** (curve / 20))[:, None].astype(np.float32)
            powers[name] = G.k_powers(audio[name])
        for table, ranges in tables.items():
            judge.RANGES = ranges
            session = tools.Session(helper, Song(audio, frames))
            session.doc.pop("sections", None)
            check = session.suggest("check")
            gains, lanes, _stages = session.applied(check.get("ops"))
            before = {n: loudness(p) for n, p in powers.items()}
            after = applied(powers, gains, lanes, 2.0)
            names = [n for n in stems if released[n] > -70]
            claims = [p for p in check["problems"] if p["kind"] in ("level", "buried")]
            row = {"fault": fault, "tracks": len(names), "d0": error(before, released, names), "d1": error(after, released, names),
                   "moved": sum(abs(after[n] - before[n] - float(np.median([after[m] - before[m] for m in names]))) >= 0.5 for n in names),
                   "claims": len(claims), "lead": check.get("lead"), "questions": len(check.get("questions") or []),
                   # What "check this mix" would change besides volume: EQ and other tools.
                   "tools": sum(op.get("op") in ("add", "set") for op in check.get("ops") or [])}
            if fault:
                name = fault["track"]
                row["named"] = any(p["track"] == name and (p["kind"] == "buried" or p["direction"] == ("loud" if fault["db"] > 0 else "quiet")) for p in claims)
                others = float(np.median([after[m] - before[m] for m in names if m != name]))
                if fault["type"] == "level":
                    back = -(after[name] - before[name] - others) / fault["db"]
                else:
                    lane = lanes.get(name)
                    at = [p[1] for p in lane] if lane else [gains.get(name, 0.0)]
                    middle = (fault["from"] + fault["to"]) / 2 * 0.1 / 2.0
                    inside = float(np.interp(middle, [p[0] for p in lane], at)) if lane else at[0]
                    back = (inside - float(np.median(at))) / -fault["db"]
                row["put_back"] = float(back)
            rows[table].append(row)
    starts = {table: {} for table in tables}
    if not originals:
        del audio, session
        equal_loudness(stems, released)
        for table, ranges in tables.items():
            judge.RANGES = ranges
            starts[table]["equal loudness"] = first_balance(helper, stems, frames, released)
        del stems
        if delivered and (delivered / meta["id"] / "stems").is_dir():
            _meta, recorded, frames = read_song(folder, delivered / meta["id"])
            for table, ranges in tables.items():
                judge.RANGES = ranges
                starts[table]["as recorded"] = first_balance(helper, recorded, frames, released)
    return {"id": meta["id"], "group": meta["group"], "rows": rows, "starts": starts}


def in_its_own_process(job: tuple) -> dict:
    """One song, measured once and judged with each table. A song with thirty stems
    takes gigabytes, so the process ends with it."""
    tool, published, originals, folder, delivered = job
    helper = load(tool)
    own = helper.mix_tools.mix_suggest.mix_judge.RANGES
    tables = {"hand-written": own, **({"study": published_ranges(own)} if published else {})}
    return one_song(helper, folder, tables, originals, delivered)


def first_balances(songs: list, table: str) -> dict:
    """Job B per start: each song's distance from the released balance before and after."""
    out = {}
    for start in ("equal loudness", "as recorded"):
        rows = [(s["id"], s["starts"][table][start]) for s in songs if start in s["starts"][table]]
        if rows:
            out[start] = {
                "songs": len(rows), "mean error, LU, before → after": [round(float(np.mean([r[k] for _, r in rows])), 3) for k in ("d0", "d1")],
                "songs nearer": sum(r["d1"] < r["d0"] - 0.01 for _, r in rows),
                "songs farther": sum(r["d1"] > r["d0"] + 0.01 for _, r in rows),
                "per song, LU, before → after": {name: [round(r["d0"], 2), round(r["d1"], 2)] for name, r in rows},
            }
    return out


def table_of(songs: list, table: str) -> dict:
    picked = [s | {"rows": s["rows"][table]} for s in songs]
    groups = sorted({s["group"] for s in songs})
    return {"all": summary(picked), **{group: summary([s for s in picked if s["group"] == group]) for group in groups},
            "first balance": first_balances(songs, table)}


def summary(songs: list) -> dict:
    planted = [r for s in songs for r in s["rows"] if r["fault"]]
    untouched = [r for s in songs for r in s["rows"] if not r["fault"]]
    pct = lambda items, test: round(100.0 * sum(map(test, items)) / len(items), 1) if items else None
    mean = lambda values: round(float(np.mean(values)), 3) if values else None
    added = [(r["d1"] - r["d0"], s["id"]) for s in songs for r in s["rows"] if not r["fault"]]
    return {
        "songs": len(songs), "planted": len(planted),
        "planted: nearer the released balance %": pct(planted, lambda r: r["d1"] < r["d0"] - 0.01),
        "planted: clearly nearer %": pct(planted, lambda r: r["d0"] - r["d1"] >= 0.1 and r["d1"] <= 0.6 * r["d0"]),
        "planted: mean error, LU, before → after": [mean([r["d0"] for r in planted]), mean([r["d1"] for r in planted])],
        "planted: repaired": sum(r["d1"] < r["d0"] - 0.01 for r in planted),
        "planted: made worse": sum(r["d1"] > r["d0"] + 0.01 for r in planted),
        "planted: the track moved at least half way back %": pct(planted, lambda r: r["put_back"] >= 0.5),
        "planted: the fault named %": pct(planted, lambda r: r["named"]),
        "originals left alone %": pct(untouched, lambda r: r["moved"] == 0),
        "originals left alone": sum(r["moved"] == 0 for r in untouched),
        "originals more than 0.5 LU worse": sum(x > 0.5 for x, _ in added),
        "originals: worst error added, LU": [round(max(added)[0], 2), max(added)[1]],
        "originals: other tools proposed per song": mean([r["tools"] for r in untouched]),
        "originals: tracks moved per song": mean([r["moved"] for r in untouched]),
        "originals: tracks moved, share %": round(100.0 * sum(r["moved"] for r in untouched) / max(1, sum(r["tracks"] for r in untouched)), 1),
        "originals: error added, LU": mean([r["d1"] - r["d0"] for r in untouched]),
        "originals: level claims per song": mean([r["claims"] for r in untouched]),
        "originals: questions per song": mean([r["questions"] for r in untouched]),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--raw", type=Path, help="<id>/stems/ as recorded, named like the released stems, for job B")
    parser.add_argument("--tool", default="new")
    parser.add_argument("--published", action="store_true", help="also judge with the ranges of the study for the jobs it covers")
    parser.add_argument("--originals", action="store_true", help="judge only the untouched songs")
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    load(args.tool)
    jobs = [(args.tool, args.published, args.originals, folder, args.raw) for folder in sorted(args.data.iterdir()) if (folder / "meta.json").exists()]
    songs = []
    with get_context("spawn").Pool(1, maxtasksperchild=1) as pool:
        for song in pool.imap(in_its_own_process, jobs):
            songs.append(song)
            print(song["id"], "done", flush=True)
    report = {"tool": args.tool, **{table: table_of(songs, table) for table in songs[0]["rows"]}}
    print(json.dumps(report, indent=1, ensure_ascii=False))
    if args.out:
        args.out.write_text(json.dumps({"summary": report, "songs": songs}, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
