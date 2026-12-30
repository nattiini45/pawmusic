"""Scores for one song and one tool under test. Frozen with the generator."""

from __future__ import annotations

import math

import numpy as np

import generate as G

LEVEL_KINDS = ("level", "buried")


def rendered(song: G.Song, gains: dict, lanes: dict, stages: dict) -> dict:
    """Each track after the given fader moves (dB), volume lanes [[bar, dB]] and tools."""
    out = {}
    for t in song.tracks:
        audio = t.audio
        if stages.get(t.name):
            audio = _through(song, t.name, stages)
        lane = lanes.get(t.name)
        if lane:
            bars = np.arange(song.frames) / (G.RATE * song.bar_s)
            db = np.interp(bars, [p[0] for p in lane], [p[1] for p in lane])
            audio = audio * (10 ** (db / 20))[:, None].astype(np.float32)
        elif gains.get(t.name):
            audio = audio * np.float32(10 ** (gains[t.name] / 20))
        out[t.name] = audio
    return out


def _through(song: G.Song, name: str, stages: dict) -> np.ndarray:
    import core_host

    chain = stages[name]
    keys = set()

    def find(value):
        if isinstance(value, dict):
            if isinstance(value.get("key"), dict) and value["key"].get("track"):
                keys.add(value["key"]["track"])
            for v in value.values():
                find(v)
        elif isinstance(value, list):
            for v in value:
                find(v)

    find(chain)
    keys.discard(name)
    tracks = {name: {"fx": chain}, **{k: {} for k in keys}}
    inputs = {("track", t.name): t.audio for t in song.tracks if t.name == name or t.name in keys}
    out, _ = core_host.render({"bpm": song.bpm, "bars": song.bars, "tracks": tracks}, inputs, 0, song.frames, kinds=("track",))
    return out[("track", name)]


def measured(song: G.Song, audio: dict) -> dict:
    """Loudness of every track in every section it plays in."""
    hop = G.RATE // 10
    out = {}
    for t in song.tracks:
        powers = G.k_powers(audio[t.name])
        row = {}
        for i in t.lufs:
            a, b = song.span(i)
            value = G.gated(powers[a // hop : b // hop])
            row[i] = -90.0 if value is None else value
        out[t.name] = row
    return out


def excess(value: float, ref: float, tol: float) -> float:
    return max(0.0, abs(value - ref) - tol)


def fit(song: G.Song, levels: dict) -> float:
    """The one gain for the whole song that brings it nearest to the range."""
    points = sorted({edge - levels[t.name][i] for t in song.tracks for i, ref in t.lufs.items() for edge in (ref - t.tol, ref + t.tol)})
    costs = [distance_at(song, levels, c)[0] for c in points]
    best = min(costs)
    optimal = [c for c, cost in zip(points, costs) if cost <= best + 1e-9]
    return float((optimal[0] + optimal[-1]) / 2)


def distance_at(song: G.Song, levels: dict, c: float) -> tuple:
    cells = {(t.name, i): excess(levels[t.name][i] + c, ref, t.tol) for t in song.tracks for i, ref in t.lufs.items()}
    per_track = [np.mean([cells[t.name, i] for i in t.lufs]) for t in song.tracks]
    return float(np.mean(per_track)), cells


def distance(song: G.Song, levels: dict) -> tuple:
    c = fit(song, levels)
    d, cells = distance_at(song, levels, c)
    return d, cells, c


def reference_error(song: G.Song, levels: dict, c: float) -> tuple:
    errors = [abs(float(np.mean([levels[t.name][i] + c - ref for i, ref in t.lufs.items()]))) for t in song.tracks]
    return float(np.mean(errors)), float(np.max(errors))


def tone_error(track: G.Track, audio: np.ndarray) -> np.ndarray:
    """Third-octave difference from the track's own unharmed sound, level aside."""
    bands = G.thirds(audio)
    heard = track.ref_bands > track.ref_bands.max() - 35
    diff = bands[heard] - track.ref_bands[heard]
    return diff - np.median(diff)


def direction_of(db: float) -> str:
    return "loud" if db > 0 else "quiet"


def matches(claim: dict, fault: dict, song: G.Song) -> bool:
    kind, f = claim["kind"], fault["type"]
    track = claim.get("track")
    if f in ("wide_low", "pumping") and track is None:
        return kind == f
    if track != fault["track"]:
        return False
    if f == "level":
        return kind == "level" and claim.get("direction") == direction_of(fault["db"])
    if f == "section":
        places = claim.get("sections")
        whole = next(t for t in song.tracks if t.name == track)
        return kind in LEVEL_KINDS and claim.get("direction") == "quiet" and bool(places) and fault["section"] in places and len(places) < len(whole.lufs)
    if f == "masking":
        low = claim.get("hz") is not None and claim["hz"] < 180
        return kind == "masking" or (kind == "level" and claim.get("direction") == "loud") or (kind == "resonance" and low)
    if f in ("resonance", "harsh"):
        return kind in ("resonance", "harsh") and claim.get("hz") is not None and abs(math.log2(claim["hz"] / fault["hz"])) <= 0.5
    if f == "sibilance":
        return kind == "sibilance" or (kind == "harsh" and (claim.get("hz") or 0) >= 4500)
    return kind == f


def true_level(claim: dict, song: G.Song, cells_before: dict, levels: dict, c: float) -> bool:
    """A level claim is no false alarm when the audio really is outside the range that way."""
    t = next((t for t in song.tracks if t.name == claim.get("track")), None)
    if t is None:
        return False
    sign = 1 if claim.get("direction") == "loud" else -1
    places = [i for i in (claim.get("sections") or t.lufs) if i in t.lufs]
    return any(cells_before[t.name, i] > .5 and sign * (levels[t.name][i] + c - t.lufs[i]) > 0 for i in places)


def score(song: G.Song, result: dict) -> dict:
    """result: claims, level_ops as (gains, lanes, stages), all_ops likewise."""
    names = [t.name for t in song.tracks]
    before_audio = {t.name: t.audio for t in song.tracks}
    before = measured(song, before_audio)
    d0, cells0, c0 = distance(song, before)
    out = {"seed": song.seed, "clean": not song.faults, "tracks": len(names), "d0": d0, "ref_error0": reference_error(song, before, c0)}
    faulted = {f["track"] for f in song.faults}
    for label, key in (("1", "level_ops"), ("2", "all_ops")):
        gains, lanes, stages = result[key]
        audio = rendered(song, gains, lanes, stages)
        levels = measured(song, audio)
        d, cells, c = distance(song, levels)
        out["d" + label] = d
        out["ref_error" + label] = reference_error(song, levels, c)
        harm = {k: cells[k] - cells0[k] for k in cells if k[0] not in faulted}
        out["harm" + label] = max([0.0, *harm.values()])
        out["harmed_tracks" + label] = len({k[0] for k, v in harm.items() if v > 1.0})
        out["moved" + label] = bool(gains or lanes or stages)
        changed, fixed = [], []
        for t in song.tracks:
            if audio[t.name] is t.audio and t.name not in faulted:
                continue
            was, now = tone_error(t, t.audio), tone_error(t, audio[t.name])
            if t.name not in faulted:
                changed.append(float(np.abs(now - was).max()) if stages.get(t.name) else 0.0)
            elif any(f["track"] == t.name and f["type"] in ("resonance", "harsh", "sibilance", "masking") for f in song.faults):
                fixed.append((float(np.sqrt(np.mean(was ** 2))), float(np.sqrt(np.mean(now ** 2)))))
        out["tone_harm" + label] = max(changed, default=0.0)
        out["tone_fault" + label] = fixed
        for fault in song.faults:
            if fault["type"] == "section":
                t = next(t for t in song.tracks if t.name == fault["track"])
                others = [i for i in t.lufs if i != fault["section"]]
                shift = float(np.median([levels[n][i] - before[n][i] for n in names if n not in faulted for i in before[n]] or [0.0]))
                raised = levels[t.name][fault["section"]] - before[t.name][fault["section"]] - shift
                verse = min(levels[t.name][i] - before[t.name][i] - shift for i in others)
                out["buried" + label] = bool(raised >= 3.0 and verse >= -1.0)
    found, false = set(), []
    for claim in result["claims"]:
        hit = [k for k, fault in enumerate(song.faults) if matches(claim, fault, song)]
        found.update(hit)
        if not hit and not (claim["kind"] in LEVEL_KINDS and true_level(claim, song, cells0, before, c0)):
            false.append(claim["kind"])
    out["faults"] = [{"type": f["type"], "found": k in found} for k, f in enumerate(song.faults)]
    out["false_alarms"] = false
    out["claims"] = len(result["claims"])
    out["questions"] = result.get("questions", 0)
    return out


def summary(rows: list) -> dict:
    faulty = [r for r in rows if not r["clean"]]
    levelled = [r for r in faulty if any(f["type"] in ("level", "section", "masking") for f in r["faults"])]
    clean = [r for r in rows if r["clean"]]
    share = lambda items, test: round(100.0 * sum(1 for r in items if test(r)) / len(items), 1) if items else None
    mean = lambda values: round(float(np.mean(values)), 3) if len(values) else None
    faults = [f for r in faulty for f in r["faults"]]
    by_type = {}
    for f in faults:
        hit, total = by_type.get(f["type"], (0, 0))
        by_type[f["type"]] = (hit + f["found"], total + 1)
    nearer = lambda k: (lambda r: r["d0"] - r["d" + k] >= .1 and r["d" + k] <= .6 * r["d0"])
    tone = [pair for r in faulty for pair in r["tone_fault2"]]
    out = {
        "songs": len(rows), "clean": len(clean), "faulty_in_level": len(levelled),
        "levels: clearly nearer %": share(levelled, nearer("1")),
        "levels: mean distance before → after": [mean([r["d0"] for r in levelled]), mean([r["d1"] for r in levelled])],
        "levels: worst song made worse, LU": round(max([r["d1"] - r["d0"] for r in rows], default=0.0), 3),
        "levels: songs worse by > 0.5": sum(1 for r in rows if r["d1"] - r["d0"] > .5),
        "levels: mean error to the reference, before → after": [mean([r["ref_error0"][0] for r in levelled]), mean([r["ref_error1"][0] for r in levelled])],
        "levels: songs with a healthy track pushed out > 1 LU %": share(rows, lambda r: r["harmed_tracks1"] > 0),
        "levels: worst healthy track pushed out, LU": round(max([r["harm1"] for r in rows], default=0.0), 2),
        "all fixes: clearly nearer %": share(levelled, nearer("2")),
        "all fixes: mean distance after": mean([r["d2"] for r in levelled]),
        "all fixes: worst song made worse, LU": round(max([r["d2"] - r["d0"] for r in rows], default=0.0), 3),
        "all fixes: worst healthy tone change, dB": round(max([r["tone_harm2"] for r in rows], default=0.0), 1),
        "all fixes: tone fault error, dB, before → after": [mean([a for a, _ in tone]), mean([b for _, b in tone])],
        "clean songs with no level move %": share(clean, lambda r: not r["moved1"]),
        "clean songs with no move at all %": share(clean, lambda r: not r["moved2"]),
        "clean songs with no claim %": share(clean, lambda r: not r["claims"]),
        "faults named at the right place %": round(100.0 * sum(f["found"] for f in faults) / len(faults), 1) if faults else None,
        "by type, named/planted": {k: f"{a}/{b}" for k, (a, b) in sorted(by_type.items())},
        "false alarms per song": mean([len(r["false_alarms"]) for r in rows]),
        "songs with ≤ 1 false alarm %": share(rows, lambda r: len(r["false_alarms"]) <= 1),
        "false alarms by kind": {k: sum(r["false_alarms"].count(k) for r in rows) for k in sorted({k for r in rows for k in r["false_alarms"]})},
        "questions per song": mean([r["questions"] for r in rows]),
        "buried section raised, others not lowered (levels)": f"{sum(bool(r.get('buried1')) for r in faulty)}/{sum('buried1' in r for r in faulty)}",
        "buried section raised, others not lowered (all fixes)": f"{sum(bool(r.get('buried2')) for r in faulty)}/{sum('buried2' in r for r in faulty)}",
    }
    return out
