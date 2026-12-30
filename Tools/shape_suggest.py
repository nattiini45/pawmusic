"""Suggestions for `paw:smooth`, `paw:deess`, `paw:transient`, `paw:align` and
`paw:breath`, each from a measurement, with its reason in plain words.

Every function takes `stems` ({track: audio (frames, 2) at 48 kHz}, all from the
same song position) and returns {"findings": [...], "ops": [...]} in the shape
the mix actions use: each finding has "track", "problem", numbers and "reason",
each op can be tried and kept as it is. Nothing is found where nothing sticks
out: an empty list is an answer. Where a tool can hear it itself, the number is
read from the tool in the real core, so a suggestion matches what it then does.
Fixed rules; no trained model.
"""

from __future__ import annotations

import numpy as np

import align_search

RATE = 48000
FRAME = 480


def _stereo(audio) -> np.ndarray:
    audio = np.asarray(audio, dtype=np.float32)
    return np.stack([audio, audio], axis=1) if audio.ndim == 1 else audio


def _db(x) -> np.ndarray:
    return 10 * np.log10(np.maximum(x, 1e-20))


def _frames(audio: np.ndarray) -> np.ndarray:
    """Mean square per 10 ms."""
    mono = np.asarray(audio, dtype=np.float64).mean(axis=1)
    n = len(mono) // FRAME
    return np.mean(mono[: n * FRAME].reshape(n, FRAME) ** 2, axis=1)


def _through(audio: np.ndarray, kind: str, params: dict, core_path=None) -> np.ndarray:
    """`audio` through one tool without auto level, as the export computes it."""
    import core_host

    core = core_host.Core(core_path) if core_path else core_host.Core()
    stage = {"fx": kind, "id": "x", "params": params}
    if kind != "paw:align":
        stage["auto_level"] = False
    out, _ = core_host.render({"bpm": 120, "tracks": {"T": {"fx": [stage]}}}, {("track", "T"): audio}, 0, len(audio), kinds=("post",), core=core)
    return next(iter(out.values()))


def _add(track: str, kind: str, params: dict) -> dict:
    return {"op": "add", "target": "track:" + track, "tool": kind, "params": params}


def _band(audio: np.ndarray, hz: float) -> np.ndarray:
    """Mean square per 10 ms of a third of an octave around `hz`."""
    from scipy.signal import butter, sosfilt

    sos = butter(3, [hz / 2 ** (1 / 6), min(hz * 2 ** (1 / 6), 23000)], "bandpass", fs=RATE, output="sos")
    return _frames(sosfilt(sos, np.asarray(audio, dtype=np.float64), axis=0))


def smooth(stems: dict, *, core_path=None) -> dict:
    """Frequencies that stick out of their neighbourhood again and again."""
    findings, ops = [], []
    for name, audio in stems.items():
        audio = _stereo(audio)
        loud = _frames(audio)
        if not (loud > 1e-7).any():
            continue
        heard = loud > max(1e-7, np.percentile(loud[loud > 1e-7], 75) * 0.03)
        removed = _through(audio, "paw:smooth", {"listen": "difference", "amount": 50, "keep_attacks": 0}, core_path)
        best = None
        for hz in 63.0 * 2.0 ** (np.arange(3, 25) / 3.0):
            whole, cut = _band(audio, hz)[heard], _band(removed, hz)[heard]
            # The share of the band's power taken away, where the band has something.
            there = whole > 0.01 * loud[heard]
            if there.sum() < 10:
                continue
            # What was taken is (1 - gain) of the sound, so its level gives the gain.
            gain = np.clip(1.0 - np.sqrt(cut[there] / whole[there]), 0.1, 1.0)
            lowered = -20.0 * np.log10(gain)
            share, typical = float(np.mean(lowered > 2.0)), float(np.percentile(lowered, 90))
            if share >= 0.15 and (best is None or share * typical > best[0]):
                best = (share * typical, hz, share, typical)
        if best is None:
            continue
        _score, hz, share, typical = best
        findings.append({"track": name, "problem": "sticks_out", "hz": round(float(hz)), "cut_db": round(typical, 1), "share": round(share, 2),
                         "reason": f"{name} sticks out around {hz:.0f} Hz: the smoother would lower it by up to {typical:.1f} dB during {100 * share:.0f}% of the time it plays."})
        ops.append(_add(name, "paw:smooth", {"amount": 50, "sharpness": 60}))
    return {"findings": findings, "ops": ops}


def deess(stems: dict, *, core_path=None) -> dict:
    """Sharp sounds that come close to, or above, the whole voice."""
    findings, ops = [], []
    for name, audio in stems.items():
        audio = _stereo(audio)
        removed = _through(audio, "paw:deess", {"listen": "removed", "mode": "whole", "threshold_db": -6, "range_db": 6}, core_path)
        whole, cut = _frames(audio), _frames(removed)
        heard = whole > 1e-7
        sharp = heard & (cut > 0.04 * whole)
        runs = np.flatnonzero(np.diff(np.concatenate([[0], sharp.astype(int), [0]])))
        events = [(a, b) for a, b in zip(runs[::2], runs[1::2]) if b - a >= 3]
        if len(events) < 3 or not (heard & ~sharp).any():
            continue
        level = float(np.median([_db(whole[a:b].mean()) for a, b in events]) - np.median(_db(whole[heard & ~sharp])))
        if level < -12.0:
            continue
        findings.append({"track": name, "problem": "sharp_sounds", "count": len(events), "against_voice_db": round(level, 1), "at_s": [round(a * FRAME / RATE, 2) for a, _b in events[:20]],
                         "reason": f"{name} has {len(events)} sharp sounds that fill the range above 4.5 kHz; they are {level:+.1f} dB against the rest of the voice."})
        ops.append(_add(name, "paw:deess", {"amount": 50}))
    return {"findings": findings, "ops": ops}


def _hits(audio: np.ndarray) -> list[int]:
    """10 ms frames where the level jumps by 9 dB or more."""
    level = _db(_frames(audio))
    top = level.max(initial=-200.0)
    out, last = [], -100
    for k in range(1, len(level)):
        if level[k] - level[max(0, k - 3) : k].min() >= 9.0 and level[k] > top - 24.0 and k - last >= 10:
            out.append(k)
            last = k
    return out


def transient(stems: dict, *, core_path=None) -> dict:
    """Hits that barely stand above their own ring, or ring long and loud."""
    findings, ops = [], []
    for name, audio in stems.items():
        audio = _stereo(audio)
        level = _db(_frames(audio))
        hits = [k for k in _hits(audio) if k + 25 < len(level)]
        if len(hits) < 4 or len(hits) > len(level) / 12:
            continue
        stand = float(np.median([level[k : k + 3].max() - np.mean(level[k + 8 : k + 25]) for k in hits]))
        if stand < 8.0:
            params, problem = {"punch": 40}, "soft_hits"
            reason = f"{name}: its {len(hits)} hits stand only {stand:.1f} dB above what rings after them; more attack and less tail would make them clearer."
        elif stand > 30.0:
            params, problem = {"sustain_db": 4.0}, "thin_hits"
            reason = f"{name}: its hits are {stand:.1f} dB above their ring, so they sound short; more sustain would give them body."
        else:
            continue
        findings.append({"track": name, "problem": problem, "hits": len(hits), "stand_db": round(stand, 1), "reason": reason})
        ops.append(_add(name, "paw:transient", params))
    return {"findings": findings, "ops": ops}


def align(stems: dict, *, reference: str | None = None, search_ms: float = 10.0, core_path=None) -> dict:
    """Tracks that carry the same source and do not line up."""
    stems = {name: _stereo(a) for name, a in stems.items()}
    mono = {name: a.mean(axis=1).astype(np.float64) for name, a in stems.items() if np.any(a)}
    if len(mono) < 2:
        return {"findings": [], "ops": []}
    reference = reference or max(mono, key=lambda n: float(np.sum(mono[n] ** 2)))
    reach = int(search_ms * RATE / 1000)
    same = {reference: stems[reference]}
    for name, other in mono.items():
        if name == reference:
            continue
        length = min(len(other), len(mono[reference]))
        a, b = mono[reference][:length], other[:length]
        match = align_search._Match(a, b, reach)
        c, _ = match.everywhere()
        peak = np.max(np.abs(np.concatenate([c[: reach + 1], c[-reach:]])))
        # Two recordings of one source correlate; two parts of a song hardly do.
        if peak / np.sqrt(np.sum(a * a) * np.sum(b * b) + 1e-30) >= 0.4:
            same[name] = stems[name]
    if len(same) < 2:
        return {"findings": [], "ops": []}
    result = align_search.search(same, reference, search_ms=search_ms, core_path=core_path)
    moves = [m for m in result["moves"] if m["gain_db"] >= 0.5]
    findings = [{"track": m["track"], "problem": "out_of_step", "against": reference, "delay_ms": m["delay_ms"], "polarity": m["polarity"], "rotate_deg": m["rotate_deg"], "gain_db": m["gain_db"], "reason": m["reason"]} for m in moves]
    wanted = {"track:" + m["track"] for m in moves}
    return {"findings": findings, "ops": [op for op in result["ops"] if op["target"] in wanted]}


def breath_marks(audio, params: dict | None = None, *, core_path=None) -> list[dict]:
    """Where `paw:breath` finds breaths and pops, read from the tool itself:
    [{"kind": "breath" | "pop", "from_s", "to_s"}] counted from the first sample."""
    marks = _through(_stereo(audio), "paw:breath", dict(params or {}, listen="marks"), core_path)
    out = []
    for kind, channel in (("breath", 0), ("pop", 1)):
        on = np.concatenate([[0], (marks[:, channel] > 0.5).astype(int), [0]])
        edges = np.flatnonzero(np.diff(on))
        out += [{"kind": kind, "from_s": round(float(a) / RATE, 3), "to_s": round(float(b) / RATE, 3)} for a, b in zip(edges[::2], edges[1::2])]
    return sorted(out, key=lambda m: m["from_s"])


def breath(stems: dict, *, core_path=None) -> dict:
    """Breaths and pops that are loud enough to be noticed."""
    findings, ops = [], []
    for name, audio in stems.items():
        audio = _stereo(audio)
        level = _frames(audio)
        if not (level > 1e-7).any():
            continue
        voice = float(np.percentile(_db(level[level > 1e-7]), 75))
        marks = breath_marks(audio, core_path=core_path)
        loudness = lambda m: float(_db(level[int(m["from_s"] * 100) : max(int(m["from_s"] * 100) + 1, int(m["to_s"] * 100))].mean())) - voice
        breaths = [m for m in marks if m["kind"] == "breath" and loudness(m) > -30.0]
        pops = [m for m in marks if m["kind"] == "pop"]
        if len(breaths) < 2 and not pops:
            continue
        said = []
        if len(breaths) >= 2:
            typical = float(np.median([loudness(m) for m in breaths]))
            said.append(f"{len(breaths)} breaths at {typical:+.0f} dB against the voice")
        if pops:
            said.append(f"{len(pops)} pop{'s' if len(pops) > 1 else ''}")
        findings.append({"track": name, "problem": "breaths_and_pops", "breaths": len(breaths), "pops": len(pops), "marks": marks[:200], "reason": f"{name} has {' and '.join(said)}."})
        ops.append(_add(name, "paw:breath", {"breath_db": 9 if len(breaths) >= 2 else 0, "pop_db": 12}))
    return {"findings": findings, "ops": ops}


RULES = {"smooth": smooth, "deess": deess, "transient": transient, "align": align, "breath": breath}
