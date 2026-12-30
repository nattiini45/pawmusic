"""Measurements and the built-in rules behind tools/measure and tools/suggest.

Everything here is plain signal processing and fixed rules on arrays; no trained
model is involved. Loudness follows ITU-R BS.1770 (K weighting, 400 ms blocks,
-70 LUFS absolute and -10 LU relative gates). Audio is (frames, 2) at 48 kHz.
"""

from __future__ import annotations

import math
import re

import numpy as np
from scipy import signal

RATE = 48000
HOP = RATE // 10
FLOOR = -120.0

# Level of each role against the lead, in LU. Fixed rules, not a learned balance.
ROLE_LU = {
    "lead_vocal": 0.0,
    "lead": -2.0,
    "kick": -3.0,
    "bass": -4.0,
    "snare": -5.0,
    "drums": -4.0,
    "backing_vocal": -8.0,
    "guitar": -8.0,
    "brass": -8.0,
    "keys": -9.0,
    "other": -9.0,
    "strings": -11.0,
    "pad": -12.0,
    "percussion": -12.0,
    "hats": -14.0,
    "fx": -14.0,
}

# Checked in this order; the first word that fits names the role.
_NAME_RULES = (
    ("backing_vocal", ("backing", "bgv", "bvox", "harmony", "harmonies", "choir", "double", "adlib")),
    ("lead_vocal", ("vocal", "vocals", "vox", "voice", "singer")),
    ("kick", ("kick", "kik", "bd", "bassdrum")),
    ("snare", ("snare", "snr", "clap", "rim")),
    ("hats", ("hat", "hats", "hihat", "hh", "cymbal", "cymbals", "ride", "crash", "shaker", "tambourine", "tamb")),
    ("percussion", ("perc", "percussion", "conga", "bongo", "cowbell")),
    ("drums", ("drum", "drums", "beat", "kit", "tom", "toms")),
    ("bass", ("bass", "sub", "808")),
    ("pad", ("pad", "pads", "atmos", "atmosphere", "drone", "ambient", "texture")),
    ("strings", ("strings", "string", "violin", "viola", "cello", "orchestra")),
    ("brass", ("brass", "horn", "horns", "trumpet", "trombone", "sax")),
    ("fx", ("fx", "sfx", "riser", "impact", "sweep", "noise")),
    ("lead", ("lead", "solo", "melody", "hook")),
    ("guitar", ("guitar", "guitars", "gtr", "git")),
    ("keys", ("keys", "piano", "rhodes", "organ", "wurli", "clav", "chords")),
)


def db(value: float) -> float:
    return 20.0 * math.log10(max(float(value), 1e-9))


def power_db(value: float) -> float:
    return 10.0 * math.log10(max(float(value), 1e-12))


def name_words(name: str) -> list[str]:
    spaced = re.sub(r"([a-z])([A-Z])", r"\1 \2", name)
    return [w for w in re.split(r"[^a-z0-9]+|(?<=[a-z])(?=[0-9])", spaced.lower()) if w]


def role_from_name(name: str) -> str | None:
    words = name_words(name)
    joined = "".join(words)
    if "bass" in words and "drum" in words:
        return "kick"
    if "vocal" in joined or "vox" in words:
        if any(w in words or w in joined for w in ("backing", "bgv", "harmony", "double", "choir")):
            return "backing_vocal"
        return "lead_vocal"
    for role, keys in _NAME_RULES:
        if any(word in keys for word in words):
            return role
    return None


def k_weight(audio: np.ndarray) -> np.ndarray:
    x = np.asarray(audio, dtype=np.float64)
    x = signal.lfilter([1.53512485958697, -2.69169618940638, 1.19839281085285], [1.0, -1.69065929318241, 0.73248077421585], x, axis=0)
    return signal.lfilter([1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621], x, axis=0)


def powers(audio: np.ndarray) -> np.ndarray:
    """K-weighted mean square (both channels summed) of every 100 ms step."""
    weighted = k_weight(audio)
    steps = max(1, -(-len(weighted) // HOP))
    padded = np.zeros((steps * HOP, 2))
    padded[: len(weighted)] = weighted
    return np.square(padded).reshape(steps, HOP, 2).mean(axis=1).sum(axis=1)


def momentary(step_powers: np.ndarray) -> np.ndarray:
    """400 ms loudness centred on each step, in LUFS."""
    padded = np.pad(step_powers, (1, 2))
    window = np.convolve(padded, np.ones(4) / 4.0, mode="valid")
    return -0.691 + 10.0 * np.log10(np.maximum(window[: len(step_powers)], 1e-12))


def gated(step_powers: np.ndarray) -> float | None:
    """Gated loudness in LUFS, or None for silence."""
    if len(step_powers) < 4:
        step_powers = np.pad(step_powers, (0, 4 - len(step_powers)))
    blocks = np.convolve(step_powers, np.ones(4) / 4.0, mode="valid")
    loud = -0.691 + 10.0 * np.log10(np.maximum(blocks, 1e-12))
    keep = blocks[loud > -70.0]
    if not len(keep):
        return None
    relative = -0.691 + 10.0 * math.log10(float(keep.mean())) - 10.0
    keep = blocks[(loud > -70.0) & (loud > relative)]
    return -0.691 + 10.0 * math.log10(float(keep.mean()))


def loudness(audio: np.ndarray) -> float | None:
    return gated(powers(audio))


def features(audio: np.ndarray) -> dict:
    """What a track sounds like, for guessing its role."""
    mono = np.asarray(audio, dtype=np.float64).mean(axis=1)
    level = momentary(powers(audio))
    active = level > max(-60.0, float(level.max()) - 30.0)
    size = 4096
    f, p = signal.welch(mono, RATE, nperseg=min(size, len(mono)), nfft=size)
    total = float(p.sum()) or 1e-20
    peaks = np.abs(mono)
    rms = math.sqrt(float(np.mean(np.square(mono[np.repeat(active, HOP)[: len(mono)]]))) if active.any() else 1e-20)
    return {
        "low_share": float(p[f < 150].sum() / total),
        "centroid_hz": float((f * p).sum() / total),
        "crest_db": db(float(peaks.max())) - db(rms),
        "active_share": float(active.mean()),
    }


def role_from_sound(audio: np.ndarray) -> str:
    feel = features(audio)
    if feel["low_share"] > 0.55:
        return "kick" if feel["crest_db"] > 12 and feel["active_share"] < 0.6 else "bass"
    if feel["centroid_hz"] > 6000:
        return "hats"
    if feel["crest_db"] > 18 and feel["active_share"] < 0.5:
        return "percussion"
    if feel["active_share"] > 0.85 and feel["crest_db"] < 10:
        return "pad"
    return "other"


def phrases(audio: np.ndarray) -> tuple[list[tuple[int, int]], list[tuple[int, int]]]:
    """Phrases as (first step, step after last), and the stretches ignored as
    breaths or noise. Gaps up to 400 ms stay inside a phrase."""
    step_powers = powers(audio)
    # 100 ms steps, not the 400 ms reading, so a breath between two phrases stays visible.
    level = -0.691 + 10.0 * np.log10(np.maximum(step_powers, 1e-12))
    if not (level > -70).any():
        return [], []
    top = float(np.percentile(level[level > -70], 95))
    active = level > max(-60.0, top - 24.0)
    runs: list[list[int]] = []
    for i, on in enumerate(active):
        if not on:
            continue
        if runs and i - runs[-1][1] <= 2:
            runs[-1][1] = i + 1
        else:
            runs.append([i, i + 1])
    if not runs:
        return [], []
    loud = [gated(step_powers[a:b]) or -120.0 for a, b in runs]
    typical = float(np.median(loud))
    mono = np.asarray(audio, dtype=np.float64).mean(axis=1)
    kept, ignored = [], []
    for (a, b), value in zip(runs, loud):
        piece = mono[a * HOP : b * HOP]
        noisy = False
        if len(piece) >= 512:
            _f, p = signal.welch(piece, RATE, nperseg=min(2048, len(piece)))
            p = p[1:] + 1e-20
            noisy = float(np.exp(np.mean(np.log(p))) / np.mean(p)) > 0.25
        if b - a < 3 or value < typical - 12.0 or (noisy and value < typical - 6.0):
            ignored.append((a, b))
        else:
            kept.append((a, b))
    return kept, ignored


def ride(target: np.ndarray, rest: np.ndarray, *, target_db: float | None = None, range_db: float = 6.0) -> dict:
    """A gain per phrase that holds a track at one level against the rest of the
    mix. `target_db` is how far above the rest the track should sit; without it,
    where it sits now in the phrases that are clear."""
    kept, ignored = phrases(target)
    own, other = powers(target), powers(rest)
    length = min(len(own), len(other))
    rows = []
    for a, b in kept:
        b = min(b, length)
        if b <= a:
            continue
        level = gated(own[a:b])
        behind = gated(other[a:b])
        if level is None:
            continue
        rows.append({"from": a, "to": b, "level": level, "rest": behind if behind is not None and behind > -50.0 else None})
    if not rows:
        return {"phrases": [], "ignored": ignored, "target_db": None}
    paired = [r["level"] - r["rest"] for r in rows if r["rest"] is not None]
    # The level where the track is clear: passages that have fallen far under it are not the norm.
    clear = [v for v in paired if v >= np.percentile(paired, 75) - 6.0] if paired else []
    wanted = target_db if target_db is not None else (float(np.median(clear)) if clear else None)
    typical = float(np.median([r["level"] for r in rows]))
    for row in rows:
        if row["rest"] is not None and wanted is not None:
            gain = wanted - (row["level"] - row["rest"])
        else:
            gain = typical - row["level"]
        row["gain_db"] = round(float(max(-range_db, min(range_db, gain))), 2)
    return {"phrases": rows, "ignored": ignored, "target_db": wanted}


def ride_points(rows: list[dict], base_db: float, bar_s: float, limit: int = 256) -> list[list[float]]:
    """Volume automation for the phrases: level within a phrase, moves in the gaps."""
    rows = [dict(row) for row in rows]
    while 2 * len(rows) > limit:
        # Join the two neighbours that differ least.
        i = min(range(len(rows) - 1), key=lambda k: abs(rows[k]["gain_db"] - rows[k + 1]["gain_db"]))
        first, second = rows[i], rows.pop(i + 1)
        spans = (first["to"] - first["from"], second["to"] - second["from"])
        first["gain_db"] = round((first["gain_db"] * spans[0] + second["gain_db"] * spans[1]) / sum(spans), 2)
        first["to"] = second["to"]
    points: list[list[float]] = []
    previous_end = 0.0
    previous = None
    for row in rows:
        start, end = row["from"] * HOP / RATE, row["to"] * HOP / RATE
        value = round(min(12.0, max(-60.0, base_db + row["gain_db"])), 2)
        move_to = max(0.0, start - 0.02)
        move_from = max(previous_end, move_to - 0.08)
        if previous is None:
            points.append([0.0, value])
        elif previous != value:
            points.append([round(move_from / bar_s, 5), previous])
            points.append([round(move_to / bar_s, 5), value])
        previous, previous_end = value, end
    return points


def third_octaves(audio: np.ndarray) -> list[tuple[float, float]]:
    mono = np.asarray(audio, dtype=np.float64).mean(axis=1)
    size = 16384
    if len(mono) < size:
        mono = np.pad(mono, (0, size - len(mono)))
    f, p = signal.welch(mono, RATE, nperseg=size, noverlap=size // 2)
    out = []
    for k in range(-16, 13):
        centre = 1000.0 * 2 ** (k / 3)
        chosen = (f >= centre * 2 ** (-1 / 6)) & (f < centre * 2 ** (1 / 6))
        out.append((round(centre, 1), power_db(float(p[chosen].sum() * (f[1] - f[0])))))
    return out


def sounding(audio: np.ndarray) -> np.ndarray:
    """Only the stretches that are heard, so silence does not thin a spectrum."""
    level = momentary(powers(audio))
    if not (level > -70).any():
        return audio[:0]
    active = np.repeat(level > max(-60.0, float(level.max()) - 30.0), HOP)[: len(audio)]
    return audio[: len(active)][active]


def _band_power(audio: np.ndarray, low: float, high: float) -> np.ndarray:
    """Mean square per 100 ms step between two frequencies."""
    sos = signal.butter(4, [low, high], btype="band", fs=RATE, output="sos")
    x = signal.sosfilt(sos, np.asarray(audio, dtype=np.float64).mean(axis=1))
    steps = max(1, -(-len(x) // HOP))
    padded = np.zeros(steps * HOP)
    padded[: len(x)] = x
    return np.square(padded).reshape(steps, HOP).mean(axis=1)


def clash(front: np.ndarray, behind: np.ndarray, low: float, high: float) -> dict | None:
    """How often two tracks sound at once in a range, and their levels there then."""
    a, b = _band_power(front, low, high), _band_power(behind, low, high)
    n = min(len(a), len(b))
    a, b = a[:n], b[:n]
    if not n or a.max() < 1e-7 or b.max() < 1e-7:
        return None
    on_a, on_b = a > a.max() * 0.01, b > b.max() * 0.01
    both = on_a & on_b
    if not on_a.any() or not both.any():
        return None
    return {
        "range_hz": [low, high],
        "overlap_share": round(float(both.sum() / on_a.sum()), 3),
        "front_db": round(power_db(float(a[both].mean())), 2),
        "behind_db": round(power_db(float(b[both].mean())), 2),
    }


def tone_findings(audio: np.ndarray, role: str) -> list[dict]:
    """Rumble, boxiness, harshness and ringing by fixed thresholds."""
    heard = sounding(audio)
    if len(heard) < RATE // 2:
        return []
    found: list[dict] = []
    bands = third_octaves(heard)
    total = power_db(sum(10 ** (v / 10) for _hz, v in bands))
    rumble = power_db(sum(10 ** (v / 10) for hz, v in bands if hz < 50)) - total
    if role not in ("kick", "bass", "drums") and rumble > -20.0:
        found.append({"problem": "rumble", "hz": 60.0, "measured_db": round(rumble, 1), "limit_db": -20.0,
                      "text": f"{rumble:.1f} dB of the track's energy sits under 50 Hz"})
    values = np.array([v for _hz, v in bands])
    centres = [hz for hz, _v in bands]
    # A few held tones stand out of their neighbours by nature; only material with a
    # spread spectrum can be judged for a lump or a resonance.
    if int((values > values.max() - 30.0).sum()) < 12:
        return found
    for problem, low, high, limit in (("boxiness", 200.0, 650.0, 8.0), ("harshness", 1900.0, 6500.0, 8.0)):
        best = None
        for i, hz in enumerate(centres):
            if not low <= hz <= high or i < 3 or i + 3 >= len(values):
                continue
            # Against the line between one octave below and one octave above.
            excess = float(values[i] - (values[i - 3] + values[i + 3]) / 2.0)
            if excess > limit and values[i] > total - 20.0 and (best is None or excess > best[0]):
                best = (excess, hz)
        if best:
            found.append({"problem": problem, "hz": best[1], "measured_db": round(best[0], 1), "limit_db": limit,
                          "text": f"the third octave at {best[1]:.0f} Hz stands {best[0]:.1f} dB above its neighbours an octave away"})
    ringing = _ringing(heard)
    if ringing:
        found.append(ringing)
    return found


def _ringing(heard: np.ndarray) -> dict | None:
    """A narrow peak that stays at one frequency whatever is being played."""
    mono = np.asarray(heard, dtype=np.float64).mean(axis=1)
    size = 8192
    if len(mono) < size * 8:
        return None
    f, _t, z = signal.stft(mono, RATE, nperseg=size, noverlap=size // 2, boundary=None)
    spectrum = 20.0 * np.log10(np.abs(z) + 1e-9)
    loud = spectrum.max(axis=0) > spectrum.max() - 30.0
    spectrum = spectrum[:, loud]
    if spectrum.shape[1] < 8:
        return None
    if spectrum.shape[1] > 160:
        spectrum = spectrum[:, np.linspace(0, spectrum.shape[1] - 1, 160).astype(int)]
    local = spectrum.copy()
    for i in np.nonzero((f >= 200) & (f <= 8000))[0]:
        lo, hi = np.searchsorted(f, [f[i] / 1.26, f[i] * 1.26 + 1.0])
        hi = max(hi, lo + 3)
        # A spread of the surrounding third of an octave each way is enough for its middle value.
        local[i] = np.median(spectrum[lo : hi : max(1, (hi - lo) // 48)], axis=0)
    peak = (spectrum - local > 18.0) & (spectrum > spectrum.max() - 45.0)
    share = peak.mean(axis=1)
    mask = (f >= 200) & (f <= 8000) & (share > 0.9)
    if not mask.any():
        return None
    candidates = np.nonzero(mask)[0]
    # A held note or chord keeps many partials still; a resonance keeps one or two.
    if 1 + int((np.diff(candidates) > 3).sum()) > 2:
        return None
    best = max(candidates, key=lambda i: float(np.median(spectrum[i] - local[i])))
    height = float(np.median(spectrum[best] - local[best]))
    return {"problem": "ringing", "hz": round(float(f[best]), 1), "measured_db": round(height, 1), "limit_db": 18.0,
            "text": f"a narrow peak at {f[best]:.0f} Hz stands {height:.1f} dB above its surroundings in {share[best] * 100:.0f}% of the sounding frames"}


def bar_beat(frame: int, bar_s: float, beats: float) -> dict:
    bars = frame / RATE / bar_s
    bar = int(bars)
    return {"bar": bar + 1, "beat": round((bars - bar) * beats + 1, 2)}


def space(audio: np.ndarray) -> dict:
    left, right = audio[:, 0].astype(np.float64), audio[:, 1].astype(np.float64)
    mid, side = (left + right) / 2.0, (left - right) / 2.0
    stereo = float(np.mean(left * left) + np.mean(right * right)) / 2.0
    mono = float(np.mean(mid * mid))
    return {
        "side_minus_mid_db": round(db(math.sqrt(float(np.mean(side * side)))) - db(math.sqrt(mono)), 2),
        "mono_loss_db": round(power_db(stereo) - power_db(mono), 2) if stereo > 1e-12 else 0.0,
    }


def events(audio: np.ndarray, offset: int, bar_s: float, beats: float) -> dict:
    """Clipping, clicks, sharp sounds, silence and the loudest moment, by bar and beat."""
    x = np.asarray(audio, dtype=np.float64)
    where = lambda i: bar_beat(offset + int(i), bar_s, beats)
    clipped = np.nonzero((np.abs(x) >= 0.999).any(axis=1))[0]
    mono = x.mean(axis=1)
    # One place for each stretch of clipping, not one for each sample of it.
    stretches = clipped[np.concatenate(([True], np.diff(clipped) > RATE // 10))] if len(clipped) else clipped
    out = {"clipping": {"samples": int(len(clipped)), "places": int(len(stretches)), "at": [where(i) for i in stretches[:5]]}}
    jumps = []
    if len(mono) > 512:
        bend = np.abs(np.diff(mono, 2))
        size = 256
        blocks = len(bend) // size
        cut = bend[: blocks * size].reshape(blocks, size)
        usual = np.maximum(np.median(cut, axis=1), 1e-4)
        for i in np.nonzero((cut.max(axis=1) > usual * 40.0) & (cut.max(axis=1) > 0.15))[0]:
            jumps.append(i * size + int(np.argmax(cut[i])))
    out["clicks"] = {"count": len(jumps), "at": [where(i) for i in jumps[:10]]}
    sharp = []
    if len(mono) > HOP * 4:
        high = signal.sosfilt(signal.butter(4, 5000.0, btype="high", fs=RATE, output="sos"), mono)
        step = RATE // 100
        n = len(high) // step
        energy = np.square(high[: n * step]).reshape(n, step).mean(axis=1)
        usual = max(float(np.percentile(energy, 75)), 1e-9)
        last = -100
        for i in np.nonzero(energy > usual * 30.0)[0]:
            if i - last > 10 and energy[i] > 1e-5:
                sharp.append(i * step)
            last = i
    out["sharp_sounds"] = {"count": len(sharp), "at": [where(i) for i in sharp[:10]]}
    step_powers = powers(x)
    level = momentary(step_powers)
    quiet = level < -60.0
    stretches, start = [], None
    for i, silent in enumerate(np.append(quiet, False)):
        if silent and start is None:
            start = i
        elif not silent and start is not None:
            if i - start >= 5:
                stretches.append({"from": where(start * HOP), "to": where(min(i * HOP, len(x)))})
            start = None
    out["silence"] = stretches[:10]
    loudest = int(np.argmax(level))
    out["loudest"] = dict(where(loudest * HOP), momentary_lufs=round(float(level[loudest]), 2))
    return out
