"""Built-in analysis for finishing a mix: matching the tone of a reference, a
guide for the low end taken from references, and three proposed masters.

Everything here is rules over measured numbers, not a trained model. Its result
is ordinary tools with ordinary settings (the `ops` take the agent's edit
format), so every value can be heard, changed and undone."""

from __future__ import annotations

import math
import os
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from scipy import optimize, signal

import finishing

RATE = finishing.RATE
_FRAME = 16384
# The points the curves are drawn and fitted on: 24 to an octave.
_GRID = 1000 * 2.0 ** (np.arange(-129, 101) / 24)  # 24 Hz to 18 kHz
_REGIONS = (("low", 0.0, 200.0), ("mid", 200.0, 2500.0), ("high", 2500.0, math.inf))
_BANDS = {"low": (30, 120), "low_mid": (120, 500), "mid": (500, 2000), "presence": (2000, 6000), "air": (8000, 16000)}


def _passage(audio, passage) -> np.ndarray:
    x = finishing._stereo(audio)
    if passage is None:
        return x
    start, end = passage
    piece = x[max(int(start * RATE), 0) : int(end * RATE)]
    if len(piece) < RATE // 2:
        raise ValueError("The passage must hold at least half a second of the sound.")
    return piece


def _starts(x: np.ndarray) -> np.ndarray:
    """Where the frames of the long-term spectrum start, silent ones left out."""
    starts = np.arange(0, len(x) - _FRAME + 1, _FRAME // 4)
    total = np.concatenate([[0.0], np.cumsum(np.sum(x * x, axis=1))])
    levels = (total[starts + _FRAME] - total[starts]) / (2 * _FRAME)
    keep = starts[levels > max(levels.max() * 1e-4, 1e-10)]
    if not len(keep):
        raise ValueError("The sound is silent, so there is no tone to measure.")
    return keep


def _power(x: np.ndarray, turn=None, most: int | None = None) -> tuple[np.ndarray, np.ndarray]:
    """Long-term power per Hz, the silent stretches left out: of both sides
    together, as (bins,), or with `turn` of each of the two signals it makes of
    them, as (bins, 2). `most` reads that many frames spread over the sound."""
    x = x.astype(np.float64)
    if len(x) < _FRAME:
        x = np.pad(x, ((0, _FRAME - len(x)), (0, 0)))
    keep = _starts(x)
    if most is not None and len(keep) > most:
        keep = keep[(np.arange(most) * len(keep)) // most]
    if turn is not None:
        x = turn(x)
    window = np.hanning(_FRAME)
    total = 0.0
    for at in range(0, len(keep), 32):
        frames = x[keep[at : at + 32, None] + np.arange(_FRAME)] * window[None, :, None]
        total = total + (np.abs(np.fft.rfft(frames, axis=1)) ** 2).sum(axis=0)
    if turn is None:
        total = total.sum(axis=1)
    return np.fft.rfftfreq(_FRAME, 1 / RATE), total / len(keep) / np.sum(window**2)


def _smoothed(f: np.ndarray, p: np.ndarray, smoothing: float) -> np.ndarray:
    total = np.concatenate([[0.0], np.cumsum(p)])
    half = 2.0 ** (smoothing / 2)
    lo = np.searchsorted(f, _GRID / half)
    hi = np.maximum(np.searchsorted(f, _GRID * half, side="right"), lo + 1)
    return 10 * np.log10((total[hi] - total[lo]) / (hi - lo) + 1e-20)


def spectrum(audio, smoothing: float = 1 / 6, passage=None) -> np.ndarray:
    """The long-term spectrum in dB on the grid, each point averaged over
    `smoothing` octaves."""
    return _smoothed(*_power(_passage(audio, passage)), smoothing)


def _section(kind: str, hz: float, db: float, q: float) -> np.ndarray:
    """The analog curve of one EQ band on the grid, in dB (the shapes paw:eq matches)."""
    a = 10 ** (db / 40)
    s = 1j * _GRID / hz
    if kind == "bell":
        h = (s * s + s * a / q + 1) / (s * s + s / (a * q) + 1)
    elif kind == "low_shelf":
        h = a * (s * s + math.sqrt(a) / q * s + a) / (a * s * s + math.sqrt(a) / q * s + 1)
    else:
        h = a * (a * s * s + math.sqrt(a) / q * s + 1) / (s * s + math.sqrt(a) / q * s + a)
    return 20 * np.log10(np.abs(h))


def _fit(wanted: np.ndarray, weight: np.ndarray, most: int, range_db: float) -> list[dict]:
    """EQ bands whose sum follows `wanted`: placed one by one where the miss is
    largest, then tuned together."""
    shelf_q = math.sqrt(0.5)
    bands = []
    for kind, hz, side in (("low_shelf", 90.0, _GRID < 90), ("high_shelf", 9000.0, _GRID > 9000)):
        level = float(np.average(wanted[side], weights=weight[side] + 1e-9))
        bands.append([kind, hz, level, shelf_q])
    model = lambda items: sum((_section(*b) for b in items), np.zeros(len(_GRID)))
    for _ in range(most):
        miss = (wanted - model(bands)) * weight
        at = int(np.argmax(np.abs(miss)))
        if abs(miss[at]) < 0.5:
            break
        same = miss * np.sign(miss[at]) > abs(miss[at]) / 2
        left, right = at, at
        while left > 0 and same[left - 1]:
            left -= 1
        while right < len(_GRID) - 1 and same[right + 1]:
            right += 1
        octaves = max((right - left + 1) / 24, 0.08)
        q = math.sqrt(2**octaves) / (2**octaves - 1)
        bands.append(["bell", float(_GRID[at]), float(wanted[at] - model(bands)[at]), min(max(q, 0.3), 16.0)])
        bands = _tune(bands, wanted, weight, range_db)
    return [{"type": k, "hz": float(hz), "db": float(db), "q": float(q)} for k, hz, db, q in bands if abs(db) >= 0.3]


def _tune(bands: list, wanted: np.ndarray, weight: np.ndarray, range_db: float) -> list:
    start, low, high = [], [], []
    for kind, hz, db, q in bands:
        if kind == "bell":
            floor, ceiling, qs = 25.0, 17000.0, (0.3, 16.0)
        elif kind == "low_shelf":
            floor, ceiling, qs = 40.0, 250.0, (0.5, 1.0)
        else:
            floor, ceiling, qs = 4000.0, 14000.0, (0.5, 1.0)
        for value, a, b in ((math.log2(hz), math.log2(floor), math.log2(ceiling)), (db, -range_db, range_db), (math.log(q), math.log(qs[0]), math.log(qs[1]))):
            start.append(min(max(value, a), b))
            low.append(a)
            high.append(b)
    unpack = lambda v: [[b[0], 2 ** v[3 * i], v[3 * i + 1], math.exp(v[3 * i + 2])] for i, b in enumerate(bands)]

    def residual(v):
        return (sum(_section(*b) for b in unpack(v)) - wanted) * weight

    found = optimize.least_squares(residual, start, bounds=(low, high), max_nfev=60)
    return unpack(found.x)


def match(current, reference, amount: float = 0.4, smoothing: float = 1 / 6, range_db: float = 6.0, regions: dict | None = None, bands: int = 12, phase: str = "minimum", passage=None, reference_passage=None, target: str = "master") -> dict:
    """An EQ that moves the tone of `current` towards `reference`.

    `amount` 0..1 is how far to go, `smoothing` the width in octaves both
    spectra are averaged over, `range_db` the most any point moves, `regions`
    a factor per "low", "mid" and "high". Loudness is left out: only the shape
    is matched. Returns the curve wanted, the curve the bands give, and the
    edit that adds them as an ordinary paw:eq."""
    if not 0.0 <= amount <= 1.0:
        raise ValueError("amount must be between 0 and 1.")
    if not 1 / 24 <= smoothing <= 2.0:
        raise ValueError("smoothing must be between 1/24 and 2 octaves.")
    if not 0.5 <= range_db <= 18.0:
        raise ValueError("range_db must be between 0.5 and 18.")
    if not 1 <= int(bands) <= 22:
        raise ValueError("bands must be between 1 and 22.")
    if phase not in ("minimum", "linear"):
        raise ValueError('phase must be "minimum" or "linear".')
    regions = regions or {}
    if set(regions) - {name for name, _, _ in _REGIONS}:
        raise ValueError('regions takes "low", "mid" and "high".')
    now = spectrum(current, smoothing, passage)
    goal = spectrum(reference, smoothing, reference_passage)
    # Where either sound has next to nothing, a difference means nothing.
    weight = np.clip((np.minimum(now - now.max(), goal - goal.max()) + 70) / 20, 0.0, 1.0)
    difference = goal - now
    difference -= np.average(difference, weights=weight + 1e-9)
    factor = np.ones(len(_GRID))
    for name, lo, hi in _REGIONS:
        factor[(_GRID >= lo) & (_GRID < hi)] = float(regions.get(name, 1.0))
    factor = np.convolve(np.pad(factor, 12, mode="edge"), np.ones(25) / 25, mode="valid")
    wanted = np.clip(difference * amount * factor, -range_db, range_db) * weight
    found = _fit(wanted, weight, int(bands), float(range_db)) if amount > 0 else []
    fitted = sum((_section(b["type"], b["hz"], b["db"], b["q"]) for b in found), np.zeros(len(_GRID)))
    items = [{"id": f"match{i + 1}", "type": b["type"], "hz": round(b["hz"], 1), "db": round(b["db"], 2), "q": round(b["q"], 3)} for i, b in enumerate(found)]
    moves = [
        {"tool": "paw:eq", "reason": f"{'Lift' if b['db'] > 0 else 'Cut'} {b['type'].replace('_', ' ')} at {b['hz']:.0f} Hz towards the reference.", "measured": {"hz": b["hz"], "difference_db": round(float(np.interp(math.log2(b["hz"]), np.log2(_GRID), difference)), 2)}}
        for b in items
    ]
    ops = [{"op": "add", "target": target, "tool": "paw:eq", "id": "match_eq", "params": {"phase": phase, "bands": items}}] if items else []
    return {
        "by": "rules",
        "curve": {"hz": [round(float(v), 1) for v in _GRID], "wanted_db": [round(float(v), 2) for v in wanted], "fitted_db": [round(float(v), 2) for v in fitted]},
        "ops": ops,
        "moves": moves,
        "worst_miss_db": round(float(np.max(np.abs((fitted - wanted) * weight))), 2),
    }


def _side_db(f: np.ndarray, p: np.ndarray, lo: float, hi: float) -> float:
    """Sides against the middle between lo and hi, from their power (bins, 2)."""
    mid, side = p[(f >= lo) & (f < hi)].sum(axis=0)
    return float(10 * np.log10((side + 1e-20) / (mid + 1e-20)))


def _mid_side(x: np.ndarray) -> np.ndarray:
    return np.stack([x[:, 0] + x[:, 1], x[:, 0] - x[:, 1]], axis=1) / 2


def _peak(x: np.ndarray) -> float:
    """True peak in dBTP, read only where it can be: in the tenths of a second
    with the highest samples."""
    hop = RATE // 10
    if len(x) <= 30 * hop:
        return finishing.true_peak(x)
    peaks = np.abs(x[: len(x) // hop * hop]).reshape(-1, hop, 2).max(axis=(1, 2))
    top = [x[max(k * hop - 64, 0) : (k + 1) * hop + 64] for k in sorted(np.argsort(peaks)[-20:])]
    return finishing.true_peak(np.concatenate(top))


def _measure(x: np.ndarray) -> dict:
    """`finishing.measure`, reading the true peak only where it can be: in the
    tenths of a second with the highest samples."""
    hop = RATE // 10
    if len(x) <= 30 * hop:
        return finishing.measure(x)
    lufs, peak = finishing.loudness(x), _peak(x)
    return {"lufs": round(lufs, 2) if math.isfinite(lufs) else None, "true_peak_dbtp": round(peak, 2) if math.isfinite(peak) else None}


def _levels(x: np.ndarray) -> np.ndarray:
    """K-weighted energy of each tenth of a second."""
    y = x.astype(np.float64)
    for b, a in (finishing._SHELF, finishing._HIGH_PASS):
        y = signal.lfilter(b, a, y, axis=0)
    hop = RATE // 10
    power = np.sum(y * y, axis=1)
    return power[: len(power) // hop * hop].reshape(-1, hop).mean(axis=1)


def _gated(energy: np.ndarray) -> float:
    """Integrated loudness from the energy of each tenth of a second."""
    blocks = np.convolve(energy, np.ones(4) / 4, mode="valid")
    level = -0.691 + 10 * np.log10(blocks + 1e-30)
    loud = blocks[level > -70.0]
    if not len(loud):
        return -math.inf
    return float(-0.691 + 10 * np.log10(blocks[(level > -70.0) & (level > -10.691 + 10 * math.log10(loud.mean()))].mean()))


def digest(audio, energy: np.ndarray | None = None) -> tuple[np.ndarray, dict]:
    """A short stand-in for a song, to hear a chain on before rendering it all:
    its loudest six seconds, its quietest four that still play, and four single
    seconds spread over its levels. Returns the audio and where "loudest" and
    "quietest" sit in it and in the song (samples)."""
    x = finishing._stereo(audio)
    energy = _levels(x) if energy is None else energy
    if len(energy) <= 200:
        whole = {"at": 0, "frames": len(x), "song": 0}
        return x, {"loudest": whole, "quietest": whole}
    hop = RATE // 10
    total = np.concatenate([[0.0], np.cumsum(energy)])
    mean = lambda n: (total[n:] - total[:-n]) / n
    six, four, one = mean(60), mean(40), mean(10)
    loud = int(np.argmax(six))
    playing = np.flatnonzero(four > max(six[loud] * 10 ** -2.5, 1e-7))
    quiet = int(playing[np.argmin(four[playing])]) if len(playing) else loud
    seconds = one[::10]
    ordered = np.argsort(seconds)
    ordered = ordered[seconds[ordered] > max(seconds.max() * 10 ** -2.5, 1e-7)]
    picked = sorted(int(ordered[int((k + 0.5) / 4 * len(ordered))]) * 10 for k in range(4)) if len(ordered) else []
    pieces, parts, at = [], {}, 0
    fade = np.linspace(0.0, 1.0, RATE // 200, dtype=np.float32)[:, None]
    for name, start, length in [("loudest", loud, 60), ("quietest", quiet, 40), *[("", k, 10) for k in picked]]:
        piece = x[start * hop : (start + length) * hop].copy()
        piece[: len(fade)] *= fade
        piece[-len(fade) :] *= fade[::-1]
        if name:
            parts[name] = {"at": at, "frames": len(piece), "song": start * hop}
        pieces.append(piece)
        at += len(piece)
    return np.concatenate(pieces), parts


def _blocks(x: np.ndarray, energy: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray]:
    """K-weighted energy and sample peak in dB of each tenth of a second."""
    energy = _levels(x) if energy is None else energy
    peak = np.abs(x[: len(energy) * (RATE // 10)]).reshape(len(energy), -1).max(axis=1)
    return energy, 20 * np.log10(peak + 1e-9)


def _limited(blocks: tuple, gain_db: float) -> float:
    """Roughly how loud a limiter driven by gain_db leaves a sound: each tenth
    of a second loses most of what its peak stands over the ceiling."""
    energy, peak = blocks
    return _gated(energy * 10 ** ((gain_db - 0.7 * np.maximum(peak + gain_db + 1.4, 0.0)) / 10))


def _offset(song: tuple, short: tuple, target: float) -> float:
    """How many LU louder the stand-in comes out than the song under the drive
    that brings the song to `target`."""
    low, high = -24.0, 36.0
    for _ in range(24):
        middle = (low + high) / 2
        low, high = (middle, high) if _limited(song, middle) < target else (low, middle)
    return _limited(short, low) - _limited(song, low)


def analyze(audio, passage=None) -> dict:
    """The numbers the proposals are made from."""
    x = _passage(audio, passage)
    with ThreadPoolExecutor(max_workers=max(1, min(3, os.cpu_count() or 1))) as pool:
        tone = pool.submit(_power, x, most=400)
        spread = pool.submit(_power, x, turn=_mid_side, most=400)
        meter = pool.submit(_measure, x)
    shape = _smoothed(*tone.result(), 1 / 3)
    fit = (_GRID >= 100) & (_GRID <= 10000)
    slope = float(np.polyfit(np.log2(_GRID[fit]), shape[fit], 1)[0])
    line = shape - slope * np.log2(_GRID / 1000)
    centre = float(np.mean(line[fit]))
    balance = {name: round(float(np.mean(line[(_GRID >= lo) & (_GRID <= hi)]) - centre), 2) for name, (lo, hi) in _BANDS.items()}
    hop = RATE // 100
    frames = x[: len(x) // hop * hop].reshape(-1, hop, 2).astype(np.float64)
    peaks = np.abs(frames).max(axis=(1, 2))
    live = peaks[peaks > peaks.max() * 0.01]
    rms = np.sqrt(np.mean(frames**2, axis=(1, 2)))
    low = signal.sosfilt(signal.butter(4, 120, fs=RATE, output="sos"), x.astype(np.float64), axis=0)
    low_peak = float(np.abs(low).max())
    low_rms = float(np.sqrt(np.mean(low**2)))
    f, sides = spread.result()
    values = meter.result()
    if values["lufs"] is None:
        raise ValueError("The sound is silent, so there is nothing to finish.")
    db = lambda v: round(float(20 * math.log10(max(v, 1e-9))), 2)
    return {
        **values,
        "peak_to_loudness_db": round(values["true_peak_dbtp"] - values["lufs"], 2),
        "slope_db_per_octave": round(slope, 2),
        "balance_db": balance,
        "peak_dbfs": db(peaks.max()),
        "loud_peak_dbfs": db(float(np.percentile(live, 90))),
        "clip_point_dbfs": db(float(np.percentile(live, 99))),
        "loud_rms_dbfs": db(float(np.percentile(rms, 90))),
        "low_crest_db": round(db(low_peak) - db(low_rms), 2),
        "side_db": {name: round(_side_db(f, sides, lo, hi), 2) for name, lo, hi in (("low", 30, 150), ("mid", 150, 4000), ("high", 4000, 16000))},
    }


def low_guide(references: list) -> dict:
    """The range your own references keep their low end in, for the low-end
    tool to be read against: level against the rest and peak over average."""
    if not references:
        raise ValueError("Give at least one reference.")
    found = [analyze(r) for r in references]
    level = [a["balance_db"]["low"] for a in found]
    crest = [a["low_crest_db"] for a in found]
    return {"low_level_db": [min(level), max(level)], "low_crest_db": [min(crest), max(crest)], "references": len(found)}


TOOLS = ("paw:eq", "paw:comp", "paw:low", "paw:tape", "paw:width", "paw:clip", "paw:limit")
# Three ways to finish: what each one is allowed to reach for.
_WAYS = (
    {"key": "clean", "name": "Open and clean", "why": "Balances the tone and reaches the loudness with as little else as possible.", "tools": ("paw:eq", "paw:limit"), "tilt": 0.0, "character": "clean"},
    {"key": "warm", "name": "Glued and warm", "why": "Holds the mix together with gentle compression and tape, a little softer on top.", "tools": ("paw:eq", "paw:comp", "paw:tape", "paw:limit"), "tilt": -0.5, "character": "dense"},
    {"key": "punch", "name": "Punchy and forward", "why": "Keeps the hits in front: firmer lows, peaks shaved before the limiter.", "tools": ("paw:eq", "paw:low", "paw:width", "paw:clip", "paw:limit"), "tilt": 0.3, "character": "punch"},
)


def _clamp(value: float, low: float, high: float) -> float:
    return round(float(min(max(value, low), high)), 2)


def _tone(a: dict, way: dict, strength: float) -> tuple[list, list]:
    """Broad corrective bands from the measured balance."""
    bands, moves = [], []

    def add(kind, hz, db, q, reason, measured):
        db = _clamp(db * strength, -4.0, 4.0)
        if abs(db) >= 0.3:
            bands.append({"id": f"tone{len(bands) + 1}", "type": kind, "hz": hz, "db": db, "q": q})
            moves.append({"tool": "paw:eq", "reason": reason, "measured": measured})

    # Finished mixes mostly fall by about 4.5 dB an octave.
    slope = a["slope_db_per_octave"]
    top = (-4.5 - slope) * 1.5 if abs(slope + 4.5) > 0.6 else 0.0
    add("high_shelf", 4000.0, top + way["tilt"], 0.707, "The top falls away steeply." if top > 0 else "The top is strong for the rest." if top < 0 else "A touch of colour on top.", {"slope_db_per_octave": slope})
    b = a["balance_db"]
    for name, kind, hz, q, limit, over, under in (
        ("low", "low_shelf", 90.0, 0.707, 4.0, "The low end is heavy.", "The low end is thin."),
        ("low_mid", "bell", 260.0, 0.8, 2.5, "Build-up in the low middle clouds the mix.", "The low middle is hollow."),
        ("presence", "bell", 3200.0, 0.9, 2.5, "The presence range sticks out and can tire the ear.", "The presence range is recessed."),
    ):
        miss = b[name] - (3.0 if name == "low" else 0.0)
        if abs(miss) > limit:
            add(kind, hz, -(miss - math.copysign(limit, miss)) * 0.6, q, over if miss > 0 else under, {f"{name}_against_rest_db": b[name]})
    return bands, moves


def _chain(a: dict, way: dict, allowed: set, strength: float, target_lufs: float, matched: list | None) -> tuple[list, list]:
    stages, moves = [], []

    def add(kind, params, reason, measured, **stage):
        stages.append({"fx": kind, "id": f"suggest_{kind[4:]}", "params": params, **stage})
        if reason:
            moves.append({"tool": kind, "reason": reason, "measured": measured})

    for kind in way["tools"]:
        if kind not in allowed:
            continue
        if kind == "paw:eq":
            if matched is None:
                bands, why = _tone(a, way, strength)
            else:
                bands, why = matched
            if bands:
                add(kind, {"bands": bands}, None, None)
                moves.extend(why)
        elif kind == "paw:comp":
            threshold = _clamp(a["loud_peak_dbfs"] - 4.0, -60.0, 0.0)
            params = {"threshold_db": threshold, "ratio": _clamp(1.0 + 0.6 * strength, 1.0, 3.0), "knee_db": 12.0, "attack_ms": 30.0, "release_ms": 200.0, "auto_release": True, "key_hp_hz": 90.0}
            add(kind, params, "A few dB of slow, gentle compression on the loud parts holds the mix together.", {"loud_peak_dbfs": a["loud_peak_dbfs"]}, auto_level=True)
        elif kind == "paw:tape":
            drive = _clamp(3.0 * strength + min(max(-18.0 - a["loud_rms_dbfs"], -6.0), 6.0), -6.0, 12.0)
            add(kind, {"drive_db": drive, "speed": "15"}, "Tape rounds the peaks and thickens the middle.", {"loud_rms_dbfs": a["loud_rms_dbfs"]})
        elif kind == "paw:low":
            params, why = {}, []
            if a["low_crest_db"] < 11.0:
                params["punch"] = _clamp(0.3 * strength, -1.0, 1.0)
                why.append("the low hits are flat, so their attack is lifted")
            elif a["low_crest_db"] > 17.0:
                params["peaks_db"] = _clamp(3.0 * strength, 0.0, 12.0)
                why.append("single low peaks stand far out and would drive the limiter")
            if a["side_db"]["low"] > -18.0:
                params["mono_below_hz"] = 120.0
                why.append("the lows are wide, which weakens them in mono")
            if params:
                add(kind, params, "Low end: " + "; ".join(why) + ".", {"low_crest_db": a["low_crest_db"], "low_side_db": a["side_db"]["low"]})
        elif kind == "paw:width":
            if a["side_db"]["high"] < -12.0:
                add(kind, {"high_pct": _clamp(100 + 30 * strength, 0.0, 200.0)}, "The highs sit close to the middle and can open up.", {"high_side_db": a["side_db"]["high"]})
        elif kind == "paw:clip":
            threshold = _clamp(a["clip_point_dbfs"] - 0.5 * strength, -24.0, 0.0)
            add(kind, {"threshold_db": threshold, "knee_db": 2.0}, "Shaves only the tallest peaks, so the limiter works less.", {"clip_point_dbfs": a["clip_point_dbfs"], "peak_dbfs": a["peak_dbfs"]})
    params = {"mode": "loudness", "target_lufs": float(target_lufs), "character": way["character"]}
    add("paw:limit", params, f"Brings the song to {target_lufs:g} LUFS with the true peak under -1 dB.", {"lufs": a["lufs"], "true_peak_dbtp": a["true_peak_dbtp"]})
    return stages, moves


def propose(audio, target_lufs: float = -14.0, strength: float = 1.0, tools: list | None = None, reference=None, passage=None, render=None, core=None, preview: bool = False, analysis: dict | None = None) -> list[dict]:
    """Three different masters of `audio` (the mix before the master tools) at the
    same loudness. Each holds its `ops`, a reason and measured numbers per move,
    and `result`, the measures of what it renders.

    `reference` shapes the tone instead of the built-in balance; `passage` is
    (start, end) in seconds for the measuring; `render(chain)` overrides how a
    chain is heard. The loudness tool is always used.

    With `preview` each chain is heard on a `digest` of the sound instead of
    all of it: `result` is then an estimate, and `audio` holds what it makes
    of the loudest and the quietest passage. `analysis` is a stored
    `analyze(audio, passage)`."""
    if not -36.0 <= target_lufs <= -5.0:
        raise ValueError("target_lufs must be between -36 and -5.")
    if not 0.0 <= strength <= 2.0:
        raise ValueError("strength must be between 0 and 2.")
    allowed = set(TOOLS if tools is None else tools)
    if allowed - set(TOOLS):
        raise ValueError(f"tools takes {', '.join(TOOLS)}.")
    allowed.add("paw:limit")
    a = analysis or analyze(audio, passage)
    render = render or (lambda chain: finishing.through(chain, audio, core=core))
    matched = None
    if reference is not None:
        found = match(audio, reference, amount=min(0.4 * strength, 1.0), passage=passage)
        matched = (found["ops"][0]["params"]["bands"] if found["ops"] else [], found["moves"])
    chains = [(way, *_chain(a, way, allowed, strength, target_lufs, matched)) for way in _WAYS]
    if preview:
        whole = _passage(audio, passage)
        energy = _levels(whole)
        piece, parts = digest(whole, energy)
        offset = 0.0 if len(piece) == len(whole) else _offset(_blocks(whole, energy), _blocks(piece), float(target_lufs))
        # The core lets go of the interpreter while it runs, so the three play side by side.
        with ThreadPoolExecutor(max_workers=max(1, min(len(chains), os.cpu_count() or 1))) as pool:
            made = list(pool.map(lambda c: _previewed(c[1], piece, float(target_lufs), offset), chains))
    out = []
    for n, (way, chain, moves) in enumerate(chains):
        if preview:
            heard, result = made[n]
        else:
            result = finishing.measure(finishing.land(chain, render, float(target_lufs))[0])
        ops = [{"op": "add", "target": "master", "tool": s["fx"], "id": s["id"], "params": s["params"], **({"auto_level": s["auto_level"]} if "auto_level" in s else {})} for s in chain]
        item = {"by": "rules", "name": way["name"], "why": way["why"], "ops": ops, "moves": moves, "measured": a, "result": result}
        if preview:
            item["audio"] = {name: heard[p["at"] : p["at"] + p["frames"]] for name, p in parts.items()}
            item["at_s"] = {name: p["song"] / RATE for name, p in parts.items()}
        out.append(item)
    return out


def _previewed(chain: list, piece: np.ndarray, target: float, offset: float) -> tuple[np.ndarray, dict]:
    """One chain on the stand-in, asked for what gives it the drive the whole
    song will get."""
    params = chain[-1]["params"]
    params["target_lufs"] = round(min(max(target + offset, -36.0), -5.0), 2)
    heard = finishing.once(chain, piece)
    params["target_lufs"] = float(target)
    got = finishing.loudness(heard)
    peak = _peak(heard)
    return heard, {"lufs": round(got - offset, 2), "true_peak_dbtp": round(peak, 2) if math.isfinite(peak) else None, "measured_on": "preview"}
