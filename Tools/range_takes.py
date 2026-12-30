"""Range takes: rework selected bars of a recorded drum track into alternative takes.

The engine listens to the take itself. It finds the played hits, names the kit
voices, keeps the cleanest one-shots of each voice and measures the groove.
A recipe (written by an agent or proposed from the take) then re-performs only
the selected bars with those sounds. Every recorded sample outside the selection,
including a downbeat played early, stays bit-identical. Tails still ringing at the
entry carry on instead of being gated; the new fill decays into the exit.

Proposals and auditions never edit the song. Accepting swaps the track source
to a new file as one undo step and leaves the original file untouched.

This is sample re-performance from the recording, not trained generative audio.
It needs a percussive take. Pitched and sustained material is refused.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import io
import json
import math
import os
import re
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

import numpy as np
import soundfile as sf
from scipy import fft as sp_fft, ndimage, signal

import project
import recordings
import timing

SCHEMA = 1
TAKES_DIR = ".paw_cache/range_takes"
GRID = 96
MAX_HITS_PER_BEAT = 12
STYLES = ("sparse", "active")
GROOVES = ("take", "straight")
# How the new fill ends before the recording comes back: "Decay" lets its ring die away, "Short fade"
# keeps it at full level until the last 15 ms.
ENDINGS = ("decay", "short_fade")
VARIANTS = ("B", "C", "D")
TOMS = ("tom_high", "tom_mid", "tom_low")
PREROLL_S = 0.0015
GUARD_S = 0.002
XFADE_S = 0.004
SNAP_S = 0.030
LOOKBACK_S = 2.5
ENDING_FADE_S = 0.015
DECAY_HOLD_S = 0.040
DECAY_DB = 30.0
BOUNDARY_LEAD_S = 0.030
INSTANCE_MAX_S = 2.5
EXTEND_MAX_S = 1.5
MAX_BOOST_DB = 6.0
LOSSLESS_SUBTYPES = ("PCM_S8", "PCM_U8", "PCM_16", "PCM_24", "PCM_32", "FLOAT", "DOUBLE")
_TAKE_ID = re.compile(r"^rt-[0-9a-f]{10}$")


class StaleTake(RuntimeError):
    """The song, track or candidate changed since the take was proposed."""


def _db(x: float) -> float:
    return 20.0 * math.log10(max(float(x), 1e-12))


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


# ---- listening to the take ------------------------------------------------


def _analytic_magnitude(x: np.ndarray) -> np.ndarray:
    """|scipy.signal.hilbert(x)| for a 1-D signal, bit for bit, without its extra full-length copies.

    The same FFT, the same one-sided weighting and the same inverse FFT, applied in place; a long take's
    analysis peaks inside this transform.
    """
    n = len(x)
    z = sp_fft.fft(np.asarray(x, dtype=np.float64))
    if n % 2 == 0:
        z[1:n // 2] *= 2.0
        z[n // 2 + 1:] = 0.0
    else:
        z[1:(n + 1) // 2] *= 2.0
        z[(n + 1) // 2:] = 0.0
    return np.abs(sp_fft.ifft(z, overwrite_x=True))


def _envelope(mono: np.ndarray, sr: int) -> np.ndarray:
    env = _analytic_magnitude(mono)
    w = max(2, int(round(0.0005 * sr)))
    return ndimage.uniform_filter1d(env, size=w, mode="nearest")


def _cluster_start(signals: list[np.ndarray], sr: int, onset: int) -> int:
    """Move an onset back to the first attack of its cluster (a hat played a few ms before a snare).

    Uses a causal 1 ms RMS: an analytic envelope leaks ahead of a transient and would pull the join early.
    """
    reach, pre = int(0.02 * sr), int(0.02 * sr)
    lo = onset - reach
    w = max(2, int(0.001 * sr))
    if lo - pre - w < 0:
        return onset
    quiet = np.ones(reach + 1, dtype=bool)
    for x in signals:
        seg = x[lo - pre - w:onset + 1] ** 2
        c = np.concatenate([[0.0], np.cumsum(seg)])
        e = np.sqrt(np.maximum(0.0, (c[w:] - c[:-w]) / w))[1:]
        level = float(np.median(e[:pre]))
        quiet &= e[pre:pre + reach + 1] < 2.0 * level + 1e-12
    still = np.flatnonzero(quiet)
    if not still.size or still[-1] >= reach:
        return onset
    return lo + int(still[-1]) + 1


def _attack_before(x: np.ndarray, sr: int, lo: int, hi: int) -> int | None:
    """The first frame in [lo, hi) where the recording starts a new attack on any channel, or None.

    A check of the signal itself, independent of the hit detector, so that a hit the detector missed
    (a soft kick, coarse quantization) is never cut: a 1 ms RMS window that starts here holds more than
    twice the level of every 1 ms window in the 20 ms before it. The frame returned is where the first
    such window starts, at or before the attack itself.
    """
    if hi <= lo:
        return None
    w = max(2, int(round(0.001 * sr)))
    back = int(round(0.020 * sr))
    a = max(0, lo - back)
    b = min(len(x), hi + w)
    c = np.concatenate([np.zeros((1, x.shape[1])), np.cumsum(x[a:b] ** 2, axis=0)])
    e = np.sqrt(np.maximum(0.0, (c[w:] - c[:-w]) / w))
    for k in range(lo - a, min(hi - a, len(e))):
        if k - w < 0:
            continue
        ref = e[max(0, k - back):k - w + 1].max(axis=0)
        rising = e[k] > 2.0 * ref + 1e-12
        if np.any(rising):
            j = k
            while j - 1 >= max(0, k - w) and np.any((e[j - 1] > ref + 1e-12) & rising):
                j -= 1
            return a + j
    return None


def _spectral_flux(x: np.ndarray, sr: int, hop: int, nfft: int, block: int = 2048) -> tuple[np.ndarray, np.ndarray]:
    """Positive log-spectral flux and energy per STFT frame, computed a block of frames at a time.

    The frames are exactly those of one STFT over the padded signal, so a long take never holds its
    whole spectrogram in memory.
    """
    pad = (-(len(x) - nfft) % hop) % nfft
    xp = np.concatenate([x, np.zeros(pad)]) if pad else x
    count = (len(xp) - nfft) // hop + 1
    flux, level = np.zeros(count), np.zeros(count)
    prev = None
    for j0 in range(0, count, block):
        j1 = min(count, j0 + block)
        _, _, z = signal.stft(xp[j0 * hop:(j1 - 1) * hop + nfft], sr, window="hann", nperseg=nfft,
                              noverlap=nfft - hop, boundary=None, padded=False)
        mag = np.log1p(200.0 * np.abs(z))
        level[j0:j1] = np.sum(np.abs(z) ** 2, axis=0)
        cols = mag if prev is None else np.concatenate([prev, mag], axis=1)
        flux[j0 + (prev is None):j1] = np.mean(np.maximum(0.0, np.diff(cols, axis=1)), axis=0)
        prev = mag[:, -1:]
    return flux, level


def _detect_onsets(mono: np.ndarray, sr: int) -> list[int]:
    """Onset frames of a mono float64 signal. The signal is normalized in place: pass a scratch copy."""
    peak = float(np.max(np.abs(mono))) if mono.size else 0.0
    if peak <= 0.0 or len(mono) < sr // 20:
        return []
    x = mono
    x /= peak
    hop = max(32, int(round(0.0025 * sr)))
    nfft = 1 << int(math.ceil(math.log2(0.021 * sr)))
    flux, level = _spectral_flux(x, sr, hop, nfft)
    strong = flux > 0.012
    flux /= float(np.max(flux)) + 1e-12
    med = ndimage.median_filter(flux, size=max(3, int(0.12 * sr / hop)) | 1, mode="nearest")
    k = max(1, int(round(0.008 * sr / hop)))
    loc = ndimage.maximum_filter1d(flux, size=2 * k + 1, mode="nearest")
    gate = float(np.max(level)) * 10 ** (-60 / 10)
    frames = np.flatnonzero((flux == loc) & strong & (flux > med + 0.035) & (flux > 0.03) & (level > gate))
    r = max(2, int(round(0.002 * sr)))
    windows = []
    for f in frames:
        c = int(f * hop + nfft // 2)
        lo, hi = max(r, c - nfft // 2 - hop), min(len(x), c + nfft // 4)
        if hi - lo >= 4:
            windows.append((lo, hi))
    found: list[list[tuple[float, int]]] = []
    for band in range(3):
        # One envelope at a time; its rise is only needed around each candidate.
        if band == 0:
            env = _envelope(x, sr)
        elif band == 1:
            env = _envelope(signal.sosfilt(signal.butter(2, [800, 5000], "bandpass", fs=sr, output="sos"), x), sr)
        else:
            hp = signal.sosfilt(signal.butter(2, 2000, "highpass", fs=sr, output="sos"), x)
            env = _envelope(hp, sr)
        row = []
        for lo, hi in windows:
            m0, m1 = max(0, lo - r - 1), min(len(env), hi + r + 1)
            part = env[m0:m1]
            rise = part - ndimage.minimum_filter1d(part, size=r, origin=(r - 1) // 2, mode="nearest")
            i = lo + int(np.argmax(rise[lo - m0:hi - m0]))
            p = i + int(np.argmax(env[i:min(len(x), i + int(0.005 * sr))]))
            a = max(0, i - r)
            base = float(np.min(env[a:i + 1]))
            before = float(np.mean(env[max(0, i - 6 * r):max(1, i - r)]))
            after = float(np.mean(env[i:min(len(x), i + r)]))
            ratio = after / (before + 1e-12)
            below = np.flatnonzero(env[a:p + 1] < base + 0.15 * (float(env[p]) - base))
            onset = a + int(below[-1]) + 1 if below.size else a
            row.append((ratio, onset))
        found.append(row)
        del env
    out: list[int] = []
    for k in range(len(windows)):
        best = None
        for row in found:
            ratio, onset = row[k]
            # Several hits inside one flam (a hat a few ms before the snare) start at the earliest attack.
            if ratio >= 1.6 and (best is None or onset < best[1]):
                best = (ratio, onset)
        if best is not None:
            out.append(best[1])
    out = sorted({_cluster_start([x, hp], sr, o) for o in out})
    merged: list[int] = []
    for o in out:
        if merged and o - merged[-1] < int(0.015 * sr):
            continue
        merged.append(o)
    return merged


_BANDS = ((20, 120), (120, 300), (300, 1000), (1000, 4000), (4000, 9000), (9000, 24000))
_BAND_KEYS = ("sub", "low", "lowmid", "mid", "high", "air")


def _features(mono: np.ndarray, sr: int, onset: int, nxt: int) -> dict[str, Any]:
    span = max(int(0.010 * sr), min(int(0.060 * sr), nxt - onset))
    seg = mono[onset:onset + span]
    n = 1 << int(math.ceil(math.log2(max(len(seg), 1) * 2 + 1)))
    spec = np.abs(np.fft.rfft(seg * np.hanning(len(seg)), n)) ** 2
    if onset >= span:
        # Remove what was already ringing before the hit so a hat over a kick tail stays a hat.
        prev = mono[onset - span:onset]
        spec = np.maximum(0.0, spec - np.abs(np.fft.rfft(prev * np.hanning(len(prev)), n)) ** 2)
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    total = float(np.sum(spec[(freqs >= 20)])) + 1e-18
    fr = [float(np.sum(spec[(freqs >= lo) & (freqs < min(hi, sr / 2))])) / total for lo, hi in _BANDS]
    a = onset + int(0.015 * sr)
    b = min(nxt, onset + int(0.12 * sr), len(mono))
    if b - a < int(0.025 * sr):
        a, b = onset, min(len(mono), max(nxt, onset + int(0.03 * sr)))
    body = mono[a:b]
    m = 1 << int(math.ceil(math.log2(max(sr // 2, len(body) + 1))))
    bspec = np.abs(np.fft.rfft(body * np.hanning(len(body)), m))
    if onset >= len(body):
        prev = mono[onset - len(body):onset]
        bspec = np.maximum(0.0, bspec - np.abs(np.fft.rfft(prev * np.hanning(len(prev)), m)))
    bf = np.fft.rfftfreq(m, 1.0 / sr)
    band = (bf >= 35) & (bf <= 450)
    i = int(np.argmax(bspec[band]))
    f0 = float(bf[band][i])
    tonal = float(min(1000.0, bspec[band][i] / (np.median(bspec[band]) + 1e-3 * bspec[band][i] + 1e-18)))
    env = np.abs(mono[onset:min(len(mono), nxt, onset + int(INSTANCE_MAX_S * sr))])
    pk = float(np.max(env)) if env.size else 0.0
    w = max(1, int(0.005 * sr))
    decay = len(env) / sr
    truncated = True
    if env.size > w:
        sm = ndimage.maximum_filter1d(env, size=w)
        top = int(np.argmax(env))
        quiet = np.flatnonzero(sm[top:] < pk * 0.25)
        if quiet.size:
            decay = (top + int(quiet[0])) / sr
            truncated = False
    out: dict[str, Any] = dict(zip(_BAND_KEYS, fr))
    out.update({"f0": f0, "tonal": tonal, "decay_s": decay, "decay_truncated": truncated})
    return out


def _voice(f: dict[str, Any]) -> tuple[str, bool]:
    lows = f["sub"] + f["low"]
    highs = f["high"] + f["air"]
    if lows >= 0.25 and f["f0"] < 85.0 and f["sub"] >= 0.6 * lows:
        return "kick", highs > 0.15
    if highs >= 0.55 and lows < 0.12:
        if f["decay_s"] < 0.08:
            return "hat", False
        if f["decay_s"] >= 0.5:
            return "cymbal", False
        return "open_hat", False
    if f["tonal"] >= 6.0 and 85.0 <= f["f0"] <= 400.0 and lows + f["lowmid"] >= 0.45 and highs < 0.25:
        return "tom", highs > 0.12
    if f["mid"] + highs >= 0.3:
        return "snare", highs > 0.35
    return "perc", False


def _name_toms(hits: list[dict[str, Any]]) -> None:
    toms = [h for h in hits if h["voice"] == "tom"]
    if not toms:
        return
    pitches = sorted({round(h["features"]["f0"]) for h in toms})
    groups: list[list[float]] = []
    for p in pitches:
        if groups and p <= groups[-1][-1] * 1.12:
            groups[-1].append(p)
        else:
            groups.append([p])
    centers = [float(np.mean(g)) for g in groups]
    names = {1: ["tom_mid"], 2: ["tom_low", "tom_high"], 3: list(reversed(TOMS))}
    for h in toms:
        rank = int(np.argmin([abs(math.log(h["features"]["f0"] / c)) for c in centers]))
        n = len(centers)
        h["voice"] = names[n][rank] if n <= 3 else names[3][min(2, int(rank * 3 / n))]


def analyze_audio(audio: np.ndarray, sr: int, bpm: float | None = None, beats_per_bar: int = 4) -> dict[str, Any]:
    """Find the take's hits, name the kit voices and measure the groove."""
    x = np.asarray(audio, dtype=np.float64)
    if x.ndim == 1:
        x = x[:, None]
    onsets = _detect_onsets(np.array(timing.downmix(x)), sr)
    mono = timing.downmix(x)
    hits: list[dict[str, Any]] = []
    for i, o in enumerate(onsets):
        nxt = onsets[i + 1] if i + 1 < len(onsets) else len(mono)
        feats = _features(mono, sr, o, nxt)
        voice, layered = _voice(feats)
        pk = float(np.max(np.abs(x[o:min(len(x), o + int(0.03 * sr))]))) if o < len(x) else 0.0
        hits.append({"frame": int(o), "voice": voice, "layered": bool(layered), "peak_db": round(_db(pk), 2),
                     "features": {k: (round(v, 4) if isinstance(v, float) else v) for k, v in feats.items()}})
    _name_toms(hits)
    voices = sorted({h["voice"] for h in hits})
    levels = {}
    for v in voices:
        pk = [h["peak_db"] for h in hits if h["voice"] == v]
        hi = max(pk)
        lo = min(min(pk), hi - 12.0)
        levels[v] = {"lo_db": round(lo, 2), "hi_db": round(hi, 2), "count": len(pk)}
    groove: dict[str, Any] = {}
    if bpm:
        spb = 60.0 / float(bpm)
        offsets: dict[str, list[float]] = {}
        slots: dict[int, list[float]] = {}
        for h in hits:
            beat = h["frame"] / sr / spb
            q = round(beat * 4) / 4
            off = (beat - q) * spb * 1000.0
            h["beat"] = round(beat, 5)
            h["offset_ms"] = round(off, 3)
            if abs(off) <= 40.0:
                offsets.setdefault(h["voice"], []).append(off)
                slots.setdefault(int(round(q * 4)) % 4, []).append(off)
        voice_off = {v: float(np.median(o)) for v, o in offsets.items()}
        resid = [h["offset_ms"] - voice_off[h["voice"]] for h in hits
                 if h["voice"] in voice_off and abs(h["offset_ms"]) <= 40.0]
        allmed = float(np.median([o for v in slots.values() for o in v])) if slots else 0.0
        slot_off = {str(s): round(float(np.median(o)) - allmed, 3) for s, o in slots.items()}
        jitter = float(1.4826 * np.median(np.abs(np.asarray(resid) - np.median(resid)))) if resid else 0.0
        groove = {"voice_offset_ms": {k: round(v, 3) for k, v in voice_off.items()},
                  "slot_offset_ms": slot_off, "jitter_ms": round(jitter, 3)}
    named = [v for v in voices if v != "perc"]
    percussive = len(hits) >= 8 and len(named) >= 2
    reason = "" if percussive else (
        f"found {len(hits)} hit(s) and {len(named)} kit voice(s); range takes re-perform drum hits and need a percussive take")
    return {"sr": int(sr), "frames": int(len(x)), "channels": int(x.shape[1]), "hits": hits, "voices": voices,
            "levels": levels, "groove": groove, "support": {"drums": bool(percussive), "reason": reason}}


def _clean_end(x: np.ndarray, sr: int, onset: int, end: int) -> int:
    """Stop a one-shot before any second attack the detector merged into it (a repeat under a ringing tail)."""
    mono = timing.downmix(x[onset:end])
    if len(mono) < int(0.04 * sr):
        return end
    r = max(2, int(round(0.002 * sr)))
    # A new strike brings a fresh stick or beater transient; body beating and room reflections do not.
    for env, limit in ((_envelope(signal.sosfilt(signal.butter(2, [800, 5000], "bandpass", fs=sr, output="sos"), mono), sr), 1.6),):
        c = np.concatenate([[0.0], np.cumsum(env)])
        i = np.arange(5 * r, len(env) - r)
        ratio = np.ones(len(env))
        ratio[i] = ((c[i + r] - c[i]) / r) / ((c[i] - c[i - 5 * r]) / (5 * r) + 1e-12)
        start = int(0.03 * sr)
        loud = env >= 0.5 * float(np.max(env[:int(0.03 * sr)]))
        hits = np.flatnonzero((ratio[start:] > limit) & loud[start:]) if len(ratio) > start else np.zeros(0, dtype=int)
        if hits.size:
            end = min(end, onset + start + int(hits[0]) - int(round(PREROLL_S * sr)))
    return end


def _extend_tail(clip: np.ndarray, sr: int, f0: float, floor_db: float = -60.0) -> tuple[np.ndarray, int]:
    """Continue a one-shot that the next hit cut while it still rang.

    The last stretch of the tail is repeated in whole periods of the drum's pitch with short
    equal-power crossfades and keeps decaying at the rate measured on the take, until it is
    below the floor. Returns the longer clip and the number of added frames.
    """
    n = len(clip)
    peak = float(np.max(np.abs(clip))) + 1e-12
    w = int(0.02 * sr)
    if n < 4 * w:
        return clip, 0
    rms = lambda a: float(np.sqrt(np.mean(a ** 2))) + 1e-12
    last, prev = rms(clip[n - w:]), rms(clip[n - 3 * w:n - 2 * w])
    if _db(last / peak) < floor_db + 6:
        return clip, 0
    rate = max(12.0, (_db(prev) - _db(last)) / (2 * w / sr))
    period = sr / f0 if 35.0 <= f0 <= 450.0 else w
    seg_len = max(int(round(period * max(1, round(w / period)))), int(0.01 * sr))
    xf = min(seg_len // 2, int(0.006 * sr))
    seg = clip[n - seg_len:].copy()
    need = int(min(EXTEND_MAX_S * sr, (_db(last / peak) - floor_db) / rate * sr))
    hop = seg_len - xf
    reps = int(math.ceil(need / hop)) + 1
    ext = np.zeros((reps * hop + xf, clip.shape[1]))
    up = np.sin(np.linspace(0, math.pi / 2, xf))[:, None]
    down = np.cos(np.linspace(0, math.pi / 2, xf))[:, None]
    for k in range(reps):
        g = seg.copy()
        g[:xf] *= up
        g[-xf:] *= down
        ext[k * hop:k * hop + seg_len] += g
    ext = ext[:need]
    decay = 10 ** (-rate * (np.arange(1, need + 1) / sr) / 20.0)[:, None]
    ext *= decay
    body = clip.copy()
    fade = min(xf, n)
    body[n - fade:] *= down[-fade:] if fade == xf else np.cos(np.linspace(0, math.pi / 2, fade))[:, None]
    ext[:fade] *= up[:fade] if fade == xf else np.sin(np.linspace(0, math.pi / 2, fade))[:, None]
    out = np.concatenate([body[:n - fade], body[n - fade:] + ext[:fade], ext[fade:]])
    tail_fade = min(len(ext), int(0.005 * sr))
    out[len(out) - tail_fade:] *= np.cos(np.linspace(0, math.pi / 2, tail_fade))[:, None] ** 2
    return out, len(out) - n


def harvest_kit(audio: np.ndarray, sr: int, analysis: dict[str, Any], per_voice: int = 8) -> dict[str, list[dict[str, Any]]]:
    """Cut the cleanest one-shots of every voice from the take, ready to re-perform."""
    x = np.asarray(audio, dtype=np.float64)
    if x.ndim == 1:
        x = x[:, None]
    hits = analysis["hits"]
    pre = int(round(PREROLL_S * sr))
    fade = max(2, int(round(0.003 * sr)))
    medians = {}
    for v in analysis["voices"]:
        rows = [h["features"] for h in hits if h["voice"] == v]
        medians[v] = np.array([np.median([r[k] for r in rows]) for k in _BAND_KEYS])
    by_voice: dict[str, list[dict[str, Any]]] = {}
    for i, h in enumerate(hits):
        o = h["frame"]
        nxt = hits[i + 1]["frame"] if i + 1 < len(hits) else len(x)
        start = max(0, o - pre)
        end = min(len(x), nxt - pre, o + int(INSTANCE_MAX_S * sr))
        if end - o < int(0.02 * sr):
            continue
        end = _clean_end(x, sr, o, end)
        if end - o < int(0.02 * sr):
            continue
        pk = float(np.max(np.abs(x[o:min(len(x), o + int(0.03 * sr))])))
        before = x[max(0, o - int(0.006 * sr)):max(0, o - pre)]
        pre_ratio = float(np.sqrt(np.mean(before ** 2))) / (pk + 1e-12) if before.size else 0.0
        f = h["features"]
        typ = float(np.linalg.norm(np.array([f[k] for k in _BAND_KEYS]) - medians[h["voice"]]))
        length = (end - o) / sr
        score = min(1.0, length / 0.3) - 2.0 * pre_ratio - typ - (0.5 if h["layered"] else 0.0)
        by_voice.setdefault(h["voice"], []).append(
            {"_cut": (start, end, float(h["features"]["f0"])), "peak_db": _db(pk), "source_frame": int(o),
             "voice": h["voice"], "recorded_s": round(length, 4), "score": round(score, 4), "layered": h["layered"]})
    kit = {}
    for v, rows in by_voice.items():
        # Only the instances that are kept are cut out of the take.
        kept = []
        for row in sorted(rows, key=lambda r: -r["score"])[:per_voice]:
            start, end, f0 = row["_cut"]
            o = row["source_frame"]
            clip = x[start:end].copy()
            n_in = o - start
            if n_in > 1:
                clip[:n_in] *= (np.sin(np.linspace(0.0, math.pi / 2, n_in)) ** 2)[:, None]
            clip, added = _extend_tail(clip, sr, f0)
            if not added:
                clip[-fade:] *= (np.cos(np.linspace(0.0, math.pi / 2, fade)) ** 2)[:, None]
            kept.append({"audio": clip, "onset": n_in, "peak_db": row["peak_db"], "source_frame": o, "voice": v,
                         "length_s": round(len(clip) / sr - n_in / sr, 4), "recorded_s": row["recorded_s"],
                         "extended_s": round(added / sr, 4), "score": row["score"], "layered": row["layered"]})
        kit[v] = kept
    return kit


# ---- planning a range ------------------------------------------------------


def _finite(name: str, v: Any) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(float(v)):
        raise ValueError(f"{name} must be a finite number")
    return float(v)


def plan_range(audio: np.ndarray, sr: int, *, bpm: float, beats_per_bar: int, start_bar: float, end_bar: float,
               analysis: dict[str, Any] | None = None) -> dict[str, Any]:
    """Map the selected bars onto the take and find joins that keep boundary hits whole."""
    x = np.asarray(audio, dtype=np.float64)
    if x.ndim == 1:
        x = x[:, None]
    bpm, start_bar, end_bar = _finite("bpm", bpm), _finite("start_bar", start_bar), _finite("end_bar", end_bar)
    if bpm <= 0 or start_bar < 0 or end_bar <= start_bar:
        raise ValueError("The range needs 0 <= start_bar < end_bar and a positive tempo")
    spb = 60.0 / bpm
    start_f = start_bar * beats_per_bar * spb * sr
    end_f = end_bar * beats_per_bar * spb * sr
    if end_f > len(x):
        raise ValueError("The range ends after the recording")
    if analysis is None:
        analysis = analyze_audio(x, sr, bpm=bpm, beats_per_bar=beats_per_bar)
    kit = harvest_kit(x, sr, analysis)
    onsets = [h["frame"] for h in analysis["hits"]]
    snap = SNAP_S * sr
    guard = int(round(GUARD_S * sr))
    xf = int(round(XFADE_S * sr))
    inside = [o for o in onsets if o >= start_f - snap]
    entry_onset = inside[0] if inside and inside[0] < end_f - snap else None
    entry = int(entry_onset - guard) if entry_onset is not None else int(math.floor(end_f))
    entry = max(entry, xf)
    near_end = [o for o in onsets if end_f - snap <= o <= end_f + snap]
    exit_onset = near_end[0] if near_end else None
    exit_frame = int(min(math.floor(end_f), exit_onset - guard)) if exit_onset is not None else int(math.floor(end_f))
    warnings = []
    exit_attack = _attack_before(x, sr, max(0, int(math.floor(end_f - snap))), exit_frame)
    if exit_attack is not None:
        exit_frame = exit_attack - guard
        warnings.append(f"An attack starts at frame {exit_attack} ({(end_f - exit_attack) / sr * 1000:.1f} ms before the "
                        "range end) that is not among the detected hits; the take ends before it so it stays as recorded.")
    elif exit_onset is None:
        seg = x[exit_frame:exit_frame + int(0.01 * sr)]
        level = _db(float(np.sqrt(np.mean(seg ** 2)))) if seg.size else -240.0
        peak = _db(float(np.max(np.abs(x)))) if x.size else -240.0
        if level - peak > -30.0:
            warnings.append(f"The range ends on ringing source audio ({level - peak:.1f} dB below the take peak) "
                            "with no hit on the next beat; extend the selection to the next hit for a cleaner exit.")
    replaced = [o for o in onsets if entry <= o < exit_frame]
    bar_f = beats_per_bar * spb * sr
    context = []
    for h in analysis["hits"]:
        if start_f - bar_f - snap <= h["frame"] < start_f - snap:
            pos = (h["frame"] - (start_f - bar_f)) / (spb * sr)
            q = round(pos * 4) / 4
            if 0 <= q < beats_per_bar:
                lv = analysis["levels"][h["voice"]]
                vel = 1.0 if lv["hi_db"] <= lv["lo_db"] else (h["peak_db"] - lv["lo_db"]) / (lv["hi_db"] - lv["lo_db"])
                context.append({"beat": q, "voice": h["voice"], "vel": round(min(1.0, max(0.05, vel)), 3)})
    return {
        "sr": int(sr), "bpm": bpm, "beats_per_bar": int(beats_per_bar),
        "start_bar": start_bar, "end_bar": end_bar, "beats": (end_bar - start_bar) * beats_per_bar,
        "start_frame": start_f, "end_frame": end_f, "entry_frame": entry, "exit_frame": exit_frame,
        "entry_onset": entry_onset, "exit_onset": exit_onset, "exit_attack": exit_attack, "replaced_onsets": replaced,
        "analysis": analysis, "kit": kit, "context": context, "warnings": warnings,
    }


def plan_summary(plan: dict[str, Any]) -> dict[str, Any]:
    sr = plan["sr"]
    a = plan["analysis"]
    return {
        "bpm": plan["bpm"], "beats_per_bar": plan["beats_per_bar"], "start_bar": plan["start_bar"],
        "end_bar": plan["end_bar"], "beats": plan["beats"], "sample_rate": sr,
        "start_frame": round(plan["start_frame"], 4), "end_frame": round(plan["end_frame"], 4),
        "entry_frame": plan["entry_frame"], "exit_frame": plan["exit_frame"],
        "entry_offset_ms": round((plan["entry_frame"] - plan["start_frame"]) / sr * 1000, 3),
        "exit_offset_ms": round((plan["exit_frame"] - plan["end_frame"]) / sr * 1000, 3),
        "entry_onset": plan["entry_onset"], "exit_onset": plan["exit_onset"], "exit_attack": plan["exit_attack"],
        "replaced_hits": len(plan["replaced_onsets"]),
        "kit": {v: {"instances": len(r), "recorded_s": [i["recorded_s"] for i in r],
                    "extended_s": [i["extended_s"] for i in r], "source_frames": [i["source_frame"] for i in r]}
                for v, r in plan["kit"].items()},
        "levels": a["levels"], "groove": a["groove"], "support": a["support"], "warnings": plan["warnings"],
        "context": plan["context"], "original_fill_start_beat": original_fill_start(plan),
    }


# ---- recipes -----------------------------------------------------------------


def _q(beat: float) -> float:
    return round(beat * GRID) / GRID


def _exit_beat(plan: dict[str, Any]) -> float:
    return (plan["exit_frame"] - plan["start_frame"]) / (60.0 / plan["bpm"] * plan["sr"])


def keep_beat(recipe: dict[str, Any], plan: dict[str, Any]) -> float:
    """Beats at the start of the range that keep the recorded audio (the played groove before the fill)."""
    keep = _finite("keep_until_beat", recipe.get("keep_until_beat", 0.0))
    if not 0.0 <= keep < plan["beats"] or abs(keep * GRID - round(keep * GRID)) > 1e-6:
        raise ValueError(f"keep_until_beat must be on the 1/{GRID} grid within the range")
    return keep


def _entry(plan: dict[str, Any], keep: float) -> tuple[int, int | None]:
    """The join before the first recorded hit at or after the kept beats."""
    if keep <= 0.0:
        return plan["entry_frame"], plan["entry_onset"]
    sr = plan["sr"]
    at = plan["start_frame"] + keep * 60.0 / plan["bpm"] * sr
    later = [h["frame"] for h in plan["analysis"]["hits"] if h["frame"] >= at - SNAP_S * sr]
    if not later or later[0] - int(round(GUARD_S * sr)) >= plan["exit_frame"]:
        return int(math.floor(at)), None
    return later[0] - int(round(GUARD_S * sr)), later[0]


def validate_recipe(recipe: Any, plan: dict[str, Any]) -> list[dict[str, Any]]:
    if not isinstance(recipe, dict) or not isinstance(recipe.get("hits"), list) or not recipe["hits"]:
        raise ValueError("A recipe is an object with a nonempty 'hits' list")
    if recipe.get("groove", "take") not in GROOVES:
        raise ValueError(f"groove must be one of {GROOVES}")
    if recipe.get("ending", "decay") not in ENDINGS:
        raise ValueError(f"ending must be one of {ENDINGS}")
    beats = plan["beats"]
    if len(recipe["hits"]) > MAX_HITS_PER_BEAT * max(1.0, beats):
        raise ValueError(f"At most {MAX_HITS_PER_BEAT} hits per beat")
    limit = _exit_beat(plan) - PREROLL_S * plan["bpm"] / 60.0
    keep = keep_beat(recipe, plan)
    seen = set()
    out = []
    for i, h in enumerate(recipe["hits"]):
        if not isinstance(h, dict):
            raise ValueError(f"hits[{i}] must be an object")
        beat = _finite(f"hits[{i}].beat", h.get("beat"))
        vel = _finite(f"hits[{i}].vel", h.get("vel", 0.7))
        off = _finite(f"hits[{i}].offset_ms", h.get("offset_ms", 0.0))
        voice = h.get("voice")
        if not 0.0 <= beat < beats:
            raise ValueError(f"hits[{i}].beat {beat} is outside the range (0 to {beats:g} beats)")
        if abs(beat * GRID - round(beat * GRID)) > 1e-6:
            raise ValueError(f"hits[{i}].beat must sit on a 1/{GRID} beat grid")
        if beat >= limit:
            raise ValueError(f"hits[{i}].beat {beat} would sound on top of the next downbeat; end the fill earlier")
        if beat < keep:
            raise ValueError(f"hits[{i}].beat {beat} falls in the kept part (keep_until_beat {keep:g})")
        if voice not in plan["kit"]:
            raise ValueError(f"hits[{i}].voice {voice!r} is not in this take's kit {sorted(plan['kit'])}")
        if not 0.0 < vel <= 1.0:
            raise ValueError(f"hits[{i}].vel must be in (0, 1]")
        if abs(off) > 30.0:
            raise ValueError(f"hits[{i}].offset_ms must be within 30 ms")
        key = (round(beat * GRID), voice)
        if key in seen:
            raise ValueError(f"hits[{i}] repeats {voice} at beat {beat}")
        seen.add(key)
        out.append({"beat": beat, "voice": voice, "vel": vel, "offset_ms": off})
    return sorted(out, key=lambda r: (r["beat"], r["voice"]))


def original_fill_start(plan: dict[str, Any]) -> float:
    """Beat (from the range start) where the recorded part stops repeating the bar before it."""
    sr, bpb = plan["sr"], plan["beats_per_bar"]
    spb_f = 60.0 / plan["bpm"] * sr
    groove = {(round(c["beat"] * 4) / 4 % bpb, c["voice"]) for c in plan["context"]}
    offset = (plan["start_bar"] % 1.0) * bpb
    for h in plan["analysis"]["hits"]:
        if plan["entry_frame"] <= h["frame"] < plan["exit_frame"]:
            beat = (h["frame"] - plan["start_frame"]) / spb_f
            pos = round((beat + offset) * 4) / 4 % bpb
            if (pos, h["voice"]) not in groove:
                return max(0.0, math.floor(beat * 4) / 4)
    return plan["beats"]


def propose_recipe(plan: dict[str, Any], style: str, seed: int = 0) -> dict[str, Any]:
    """A fill drawn from the take's own kit, groove and preceding bar. Seeds explore; styles set density.

    The played groove before the fill keeps its recorded audio. "sparse" opens space and leads in
    with a short pickup; "active" builds through snare and tom phrases into the downbeat.
    """
    if style not in STYLES:
        raise ValueError(f"style must be one of {STYLES}")
    rng = np.random.default_rng([int(seed) & 0xFFFFFFFF, STYLES.index(style), 9173])
    kit = plan["kit"]
    L = plan["beats"]
    bpb = plan["beats_per_bar"]
    toms = [t for t in TOMS if t in kit]
    snare = "snare" if "snare" in kit else (toms[0] if toms else None)
    kick = "kick" if "kick" in kit else None
    limit = _exit_beat(plan) - 0.02
    fills = (1.0, 2.0) if style == "sparse" else (2.0, 3.0)
    fill = min(L, fills[int(rng.integers(len(fills)))])
    keep = _q(max(0.0, min(L - fill, math.floor(original_fill_start(plan)))))
    fill = L - keep
    end = L
    hits: list[dict[str, Any]] = []

    lead = _q(math.ceil(BOUNDARY_LEAD_S * plan["bpm"] / 60.0 * GRID) / GRID)

    def add(beat, voice, vel):
        beat = _q(beat)
        if voice and max(keep, lead) <= beat < min(L, limit) and not any(h["beat"] == beat and h["voice"] == voice for h in hits):
            hits.append({"beat": beat, "voice": voice, "vel": round(float(min(1.0, max(0.05, vel))), 3)})

    offset_in_bar = (plan["start_bar"] % 1.0) * bpb
    ctx = plan["context"]
    if style == "sparse":
        backbeat = [c for c in ctx if c["voice"] in ("kick", "snare") and c["vel"] > 0.4]
        for bar0 in np.arange(-offset_in_bar, L + bpb, bpb):
            for c in backbeat:
                if keep <= bar0 + c["beat"] <= end - 1.0:
                    add(bar0 + c["beat"], c["voice"], c["vel"] * 0.85)
        low = toms[-1] if toms else kick
        cadences = [
            [(end - 0.5, kick, 0.72), (end - 0.25, snare, 0.66)],
            [(end - 0.5, snare, 0.42), (end - 0.25, snare, 0.76)],
            [(end - 1.0, low, 0.72), (end - 0.5, kick, 0.66), (end - 0.25, snare, 0.7)],
            [(end - 0.25, kick, 0.8), (end - 0.25, snare, 0.78)],
            [(end - 1.0, kick, 0.7), (end - 1.0 / 3.0, snare, 0.5), (end - 1.0 / 6.0, toms[0] if toms else snare, 0.7)],
        ]
        for b, v, vel in cadences[int(rng.integers(len(cadences)))]:
            add(b, v, vel * float(rng.uniform(0.94, 1.04)))
    else:
        cells = [
            lambda b: [(b + i / 4, snare, 0.42 + 0.08 * i) for i in range(4)],
            lambda b: [(b + i / 6, snare, 0.38 + 0.06 * i) for i in range(6)],
            lambda b: [(b + i / 4, snare if i % 2 == 0 else (toms[0] if toms else snare), 0.5 + 0.07 * i) for i in range(4)],
            lambda b: [(b, snare, 0.7), (b + 0.25, snare, 0.32), (b + 0.5, snare, 0.74), (b + 0.75, snare, 0.38)],
            lambda b: [(b, kick, 0.7), (b, snare, 0.6), (b + 0.5, snare, 0.55), (b + 0.75, snare, 0.62)],
        ]
        orders = [toms[:1] * 2 + toms[1:2] + toms[-1:], toms[:1] + toms[1:2] * 2 + toms[-1:],
                  toms[:1] + toms[1:2] + toms[-1:] * 2, toms[1:2] + toms[-1:] * 3]
        orders = [o for o in orders if len(o) == 4] or [[snare] * 4]
        b = keep
        while b < end - 1.0 - 1e-9:
            for t, v, vel in cells[int(rng.integers(len(cells)))](b):
                add(t, v, vel * (0.85 + 0.15 * (b - keep + 1) / max(1.0, fill)))
            b += 1.0
        last = max(keep, end - 1.0)
        for i, v in enumerate(orders[int(rng.integers(len(orders)))]):
            add(last + i / 4, v, 0.64 + 0.09 * i)
            if i % 2 == 0 and kick:
                add(last + i / 4, kick, 0.58 + 0.08 * i)
        add(last + 0.75, kick, 0.8)
    if not hits and snare:
        add(max(keep, end - 0.25), snare, 0.7)
    hits.sort(key=lambda h: (h["beat"], h["voice"]))
    return {"name": f"{style}-{seed}", "style": style, "seed": int(seed), "groove": "take",
            "keep_until_beat": keep, "hits": hits}


# ---- rendering ---------------------------------------------------------------


def _lanczos(frac: float, a: int = 8) -> np.ndarray:
    t = np.arange(-a + 1, a + 1, dtype=np.float64) - frac
    h = np.sinc(t) * np.sinc(t / a)
    return h / np.sum(h)


def _place(buf: np.ndarray, clip: np.ndarray, pos: float, gain: float) -> None:
    """Add clip so that its sample 0 lands at fractional frame pos of buf."""
    n0 = int(math.floor(pos))
    frac = pos - n0
    if frac > 1e-9:
        h = _lanczos(frac)
        y = np.stack([np.convolve(clip[:, c], h) for c in range(clip.shape[1])], axis=1)
        n0 -= 7
    else:
        y = clip
    a, b = max(0, n0), min(len(buf), n0 + len(y))
    if b > a:
        buf[a:b] += gain * y[a - n0:b - n0]


def render_take(audio: np.ndarray, sr: int, plan: dict[str, Any], recipe: dict[str, Any]) -> dict[str, Any]:
    """Re-perform the range from the recipe without touching anything outside it.

    Every frame before the first one inside the selection, and every frame from the exit on (including an
    early-played downbeat), stays the recording. The new fill decays from 40 ms after its last hit by 30 dB
    and fades out over the last 15 ms before the exit while the recording fades back in. The recipe's
    "ending" "short_fade" leaves out the decay: the fill rings at full level until that fade.
    """
    hits = validate_recipe(recipe, plan)
    src = np.asarray(audio, dtype=np.float64)
    if src.ndim == 1:
        src = src[:, None]
    n, ch = src.shape
    kit = plan["kit"]
    spb_f = 60.0 / plan["bpm"] * sr
    xf = int(round(XFADE_S * sr))
    w_end = int(round(ENDING_FADE_S * sr))
    guard = int(round(GUARD_S * sr))
    first, exit_ = int(math.ceil(plan["start_frame"])), plan["exit_frame"]
    entry, entry_onset = _entry(plan, keep_beat(recipe, plan))
    if entry - xf < first:
        later = [h["frame"] for h in plan["analysis"]["hits"] if h["frame"] - guard - xf >= first]
        if not later:
            raise ValueError("No join fits inside the selection")
        entry_onset = later[0]
        entry = entry_onset - guard
    if entry + w_end >= exit_ - w_end:
        raise ValueError("The selection is too short for a take that stays inside it")
    groove = plan["analysis"]["groove"] if recipe.get("groove", "take") == "take" else {}
    rng = np.random.default_rng([int(recipe.get("seed", 0)) & 0xFFFFFFFF, 4049])
    placed = []
    starts = []
    last_used: dict[str, int] = {}
    for h in hits:
        off = h["offset_ms"]
        if groove:
            slot = int(round(h["beat"] * 4)) % 4
            off += groove.get("voice_offset_ms", {}).get(h["voice"], 0.0)
            off += groove.get("slot_offset_ms", {}).get(str(slot), 0.0)
            off += float(rng.normal(0.0, min(3.0, groove.get("jitter_ms", 0.0))))
            off = max(-25.0, min(25.0, off))
        frame = plan["start_frame"] + h["beat"] * spb_f + off / 1000.0 * sr
        if frame >= exit_ - PREROLL_S * sr:
            raise ValueError(f"The {h['voice']} at beat {h['beat']:g} moves {off:+.1f} ms with its timing and would "
                             "sound on top of the next downbeat; end the fill earlier")
        lv = plan["analysis"]["levels"][h["voice"]]
        target = lv["lo_db"] + h["vel"] * (lv["hi_db"] - lv["lo_db"])
        pool = kit[h["voice"]][:4]
        order = sorted(range(len(pool)), key=lambda i: abs(pool[i]["peak_db"] - target))
        pick = order[0]
        if len(order) > 1 and last_used.get(h["voice"]) == pick:
            pick = order[1]
        last_used[h["voice"]] = pick
        inst = pool[pick]
        starts.append(int(math.floor(frame)) - inst["onset"] - 8)
        if starts[-1] < first:
            raise ValueError(f"The {h['voice']} at beat {h['beat']:g} would start before the selection; "
                             "the recorded hit on the boundary stays")
        gain_db = min(MAX_BOOST_DB, target - inst["peak_db"])
        placed.append({"beat": h["beat"], "voice": h["voice"], "vel": h["vel"], "frame": frame,
                       "offset_ms": round(off, 3), "gain_db": round(gain_db, 2), "instance": inst["source_frame"],
                       "_inst": inst})
    r0, r1 = min([entry - xf] + starts), exit_
    m = r1 - r0
    t = np.arange(r0, r1)
    new = np.zeros((m, ch))
    for p in placed:
        inst = p.pop("_inst")
        _place(new, inst["audio"], p["frame"] - inst["onset"] - r0, 10 ** (p["gain_db"] / 20.0))
    # Whatever still rings at the entry (every tail at once, as recorded since the last hit) keeps
    # decaying past the join instead of being gated.
    ghost = np.zeros((m, ch))
    prior = [h for h in plan["analysis"]["hits"] if h["frame"] < entry - xf]
    entry_mode = "nothing ringing before the entry"
    if prior:
        last = prior[-1]
        tail, added = _extend_tail(src[last["frame"]:entry], sr, float(last["features"]["f0"]))
        tail = tail[:entry - last["frame"] + int(1.0 * sr)]
        added = min(added, int(1.0 * sr))
        _place(ghost, tail, last["frame"] - r0, 1.0)
        entry_mode = (f"ringing tail since frame {last['frame']} ({last['voice']}) continued "
                      f"{added / sr * 1000:.0f} ms past the entry" if added else
                      f"ringing tail since frame {last['frame']} faded at the entry (already below the floor)")
    u = np.clip((t - (entry - xf)) / xf, 0.0, 1.0)
    w_out, w_in = np.cos(u * math.pi / 2), np.sin(u * math.pi / 2)
    v = np.clip((t - (exit_ - w_end)) / w_end, 0.0, 1.0)
    a_back = np.sin(v * math.pi / 2)
    g = np.cos(v * math.pi / 2)
    decay_from = None
    ending = recipe.get("ending", "decay")
    if placed and ending == "decay":
        decay_from = int(math.ceil(max(p["frame"] for p in placed) + DECAY_HOLD_S * sr))
        stop = exit_ - w_end
        if decay_from < stop:
            k = np.clip((t - decay_from) / (stop - decay_from), 0.0, 1.0)
            g = g * 10 ** (-DECAY_DB * k / 20.0)
    c_src = np.where(t < exit_ - w_end, w_out, a_back)
    body = (ghost * w_in[:, None] + new) * g[:, None]
    region = src[r0:r1] * c_src[:, None] + body
    out = src.copy()
    out[r0:r1] = region
    changed = np.flatnonzero(np.any(region != src[r0:r1], axis=1))
    span = (r0 + int(changed[0]), r0 + int(changed[-1]) + 1) if changed.size else (r0, r0)
    return {
        "audio": out, "span": (int(span[0]), int(span[1])), "region": (int(r0), int(r1)), "hits": placed,
        "entry": {"frame": int(entry), "onset": entry_onset, "mode": entry_mode},
        "exit": {"frame": int(exit_), "ending": ending, "decay_from": decay_from,
                 "decay_ms": round((exit_ - w_end - decay_from) / sr * 1000, 1) if decay_from and decay_from < exit_ - w_end else 0.0,
                 "fade_ms": round(w_end / sr * 1000, 3)},
    }


def take_report(src: np.ndarray, take: dict[str, Any], sr: int, plan: dict[str, Any]) -> dict[str, Any]:
    """Granular checks: worst sample, channel and frame at both joins plus full-take results."""
    a = np.asarray(src, dtype=np.float64)
    if a.ndim == 1:
        a = a[:, None]
    b = take["audio"]
    s, e = take["span"]
    diff = np.any(a != b, axis=1)
    idx = np.flatnonzero(diff)
    w = int(round(0.010 * sr))

    def join(frame: int) -> dict[str, Any]:
        lo, hi = max(1, frame - w), min(len(b), frame + w)
        d = np.abs(np.diff(b[lo - 1:hi], axis=0))
        i, c = np.unravel_index(int(np.argmax(d)), d.shape)
        ctx = np.abs(np.diff(b[max(1, frame - 8 * w) - 1:min(len(b), frame + 8 * w)], axis=0))
        local = float(np.percentile(ctx, 99.9)) + 1e-12
        seg = np.abs(b[lo:hi])
        j, k = np.unravel_index(int(np.argmax(seg)), seg.shape)
        return {"frame": int(frame), "worst_step": round(float(d[i, c]), 7), "worst_step_frame": int(lo + i),
                "worst_step_channel": int(c),
                "source_worst_step": round(float(np.max(np.abs(np.diff(a[lo - 1:hi], axis=0)))), 7),
                "worst_step_vs_local_p99_9": round(float(d[i, c]) / local, 3),
                "worst_sample_abs": round(float(seg[j, k]), 7), "worst_sample_frame": int(lo + j),
                "worst_sample_channel": int(k)}

    rs, re_ = int(math.floor(plan["start_frame"])), int(math.ceil(plan["end_frame"]))

    def rms(x):
        return round(_db(float(np.sqrt(np.mean(x ** 2)))) if x.size else -240.0, 2)

    inside = np.abs(b[s:e])
    pk = np.unravel_index(int(np.argmax(inside)), inside.shape) if inside.size else (0, 0)
    return {
        "span": [s, e], "span_s": [round(s / sr, 6), round(e / sr, 6)],
        "first_changed_frame": int(idx[0]) if idx.size else None,
        "last_changed_frame": int(idx[-1]) if idx.size else None,
        "changed_frames_outside_span": int(np.sum(diff[:s]) + np.sum(diff[e:])),
        "nonfinite": int(np.sum(~np.isfinite(b))),
        "peak_dbfs_in_span": round(_db(float(inside.max())) if inside.size else -240.0, 2),
        "peak_frame": int(s + pk[0]), "peak_channel": int(pk[1]),
        "range_rms_db": {"A": rms(a[rs:re_]), "take": rms(b[rs:re_])},
        "range_rms_db_per_channel": {"A": [rms(a[rs:re_, c]) for c in range(a.shape[1])],
                                     "take": [rms(b[rs:re_, c]) for c in range(b.shape[1])]},
        "entry_join": join(take["entry"]["frame"]), "exit_join": join(take["exit"]["frame"]),
        "source_tail_under_exit_db": _tail_under_exit(a, sr, plan),
        "entry_tail": take["entry"]["mode"], "ending": take["exit"],
        "hits": [{k: (round(v, 4) if isinstance(v, float) else v) for k, v in h.items()} for h in take["hits"]],
    }


def _tail_under_exit(a: np.ndarray, sr: int, plan: dict[str, Any]) -> float | None:
    """Level of the original fill still ringing just before the downbeat; it stays under the downbeat."""
    x = plan["exit_frame"]
    seg = a[max(0, x - int(0.01 * sr)):x]
    if not seg.size:
        return None
    return round(_db(float(np.sqrt(np.mean(seg ** 2)))) - _db(float(np.max(np.abs(a)))), 2)


def write_like(src: Any, out_path: Path, audio: np.ndarray) -> dict[str, Any]:
    """Write audio with the source's rate, channels, format and sample type. Refuses clipping and NaN.

    src is the source file, its bytes, or its soundfile info.
    """
    if hasattr(src, "subtype"):
        info = src
    else:
        info = sf.info(io.BytesIO(src) if isinstance(src, bytes) else str(src))
    x = np.asarray(audio, dtype=np.float64)
    if x.ndim == 1:
        x = x[:, None]
    if x.shape != (info.frames, info.channels):
        raise ValueError(f"The take has shape {x.shape}; the source is {(info.frames, info.channels)}")
    if not np.all(np.isfinite(x)):
        raise ValueError("The take contains NaN or infinite samples")
    peak = float(np.max(np.abs(x))) if x.size else 0.0
    bits = {"PCM_16": 16, "PCM_24": 24, "PCM_32": 32, "PCM_S8": 8, "PCM_U8": 8}.get(info.subtype)
    if bits and x.size and (float(np.min(x)) < -1.0 or float(np.max(x)) > (2 ** (bits - 1) - 1) / 2 ** (bits - 1)):
        raise ValueError(f"The take would clip this {info.subtype} file (peak {_db(peak):+.2f} dBFS); lower the velocities")
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_name(f".{out_path.stem}.{uuid4().hex[:8]}{out_path.suffix}")
    try:
        sf.write(str(tmp), x, info.samplerate, subtype=info.subtype, format=info.format)
        project.publish(tmp, out_path)
    finally:
        tmp.unlink(missing_ok=True)
    return {"peak_dbfs": round(_db(peak), 3), "subtype": info.subtype, "sample_rate": info.samplerate}


# ---- the song workflow -------------------------------------------------------


def _range_track(root: Path, song: dict[str, Any], track_id: str) -> dict[str, Any]:
    track = project.get_track(song, track_id)
    etype = (track.get("engine") or {}).get("type")
    if track.get("kind") != "stem" and etype != "audio":
        raise ValueError(f"Track '{track_id}' is not recorded audio; range takes rework audio tracks")
    if track.get("clips") or track.get("timebase", "seconds") != "seconds":
        raise ValueError(f"Track '{track_id}' uses clips or beat-locked timing; range takes support plain "
                         "recorded tracks only so far")
    src = project.resolve_song_asset(root, track["source"])
    if not src.is_file():
        raise FileNotFoundError(f"Track source is missing: {track['source']}")
    info = sf.info(str(src))
    if info.subtype not in LOSSLESS_SUBTYPES:
        raise ValueError(f"Track '{track_id}' is {info.format}/{info.subtype}; range takes need lossless PCM or float "
                         "audio so that nothing outside the selection changes when the take is written")
    return track


def _fingerprint(root: Path, song: dict[str, Any], track_id: str, source_sha256: str | None = None) -> dict[str, Any]:
    """What a take depends on. The source is identified by the SHA-256 of its bytes, never by name, size or time."""
    track = project.get_track(song, track_id)
    layout = {k: track.get(k) for k in ("kind", "clips", "timebase", "source_bpm", "warp_mode")}
    return {"bpm": float(song["bpm"]), "time_signature": list(song.get("time_signature", [4, 4])),
            "track": track_id, "source": track["source"],
            "source_sha256": source_sha256 or project.file_sha256(project.resolve_song_asset(root, track["source"])),
            "layout_sha256": hashlib.sha256(json.dumps(layout, sort_keys=True).encode()).hexdigest()}


def _beats_per_bar(song: dict[str, Any]) -> int:
    num, den = (int(v) for v in song.get("time_signature", [4, 4]))
    if num * 4 % den:
        raise ValueError("Range takes need a meter with a whole number of quarter-note beats per bar")
    return num * 4 // den


def _folder(root: Path, take_id: str) -> Path:
    if not isinstance(take_id, str) or not _TAKE_ID.match(take_id):
        raise KeyError(f"Unknown range take {take_id!r}")
    return root / TAKES_DIR / take_id


def _load(root: Path, take_id: str) -> dict[str, Any]:
    path = _folder(root, take_id) / "take.json"
    if not path.is_file():
        raise KeyError(f"Unknown range take {take_id!r}")
    return json.loads(path.read_text(encoding="utf-8"))


def _check_current(root: Path, manifest: dict[str, Any]) -> dict[str, Any]:
    song = project.load_song(root)
    if manifest["track"] not in song.get("tracks", {}):
        raise StaleTake(f"Track '{manifest['track']}' no longer exists")
    now = _fingerprint(root, song, manifest["track"])
    changed = [k for k in now if now[k] != manifest["fingerprint"].get(k)]
    if changed:
        raise StaleTake("The song changed since this take was proposed (" + ", ".join(changed) + "); propose again")
    return song


def _read_verified(path: Path, sha256: str, what: str) -> bytes:
    """The file's bytes, read once, if they are still exactly the bytes the take was made from."""
    data = path.read_bytes() if path.is_file() else b""
    if hashlib.sha256(data).hexdigest() != sha256:
        raise StaleTake(f"{what} changed or is missing; propose again")
    return data


def _plan_for(root: Path, song: dict[str, Any], track_id: str, start_bar: float, end_bar: float):
    track = _range_track(root, song, track_id)
    start_bar, end_bar = _finite("start_bar", start_bar), _finite("end_bar", end_bar)
    if not 0 <= start_bar < end_bar <= int(song["bars"]):
        raise ValueError(f"The range needs 0 <= start_bar < end_bar <= {song['bars']}")
    src_path = project.resolve_song_asset(root, track["source"])
    data = src_path.read_bytes()
    audio, sr = sf.read(io.BytesIO(data), always_2d=True, dtype="float64")
    # The take is bound to the bytes it was decoded from; the bytes themselves are not kept through analysis.
    source = {"sha256": hashlib.sha256(data).hexdigest(), "info": sf.info(io.BytesIO(data))}
    del data
    plan = plan_range(audio, sr, bpm=float(song["bpm"]), beats_per_bar=_beats_per_bar(song),
                      start_bar=start_bar, end_bar=end_bar)
    return plan, audio, sr, src_path, source


def analyze(song_dir: Path, track_id: str, start_bar: float, end_bar: float) -> dict[str, Any]:
    root = Path(song_dir).resolve()
    plan = _plan_for(root, project.load_song(root), track_id, start_bar, end_bar)[0]
    return {"track": track_id, **plan_summary(plan)}


def propose(song_dir: Path, track_id: str, start_bar: float, end_bar: float, *, styles: list[str] | None = None,
            recipes: list[dict[str, Any]] | None = None, seed: int = 0, ending: str | None = None) -> dict[str, Any]:
    """Render alternative takes of the range beside the song. Nothing in the song changes."""
    root = Path(song_dir).resolve()
    song = project.load_song(root)
    plan, audio, sr, src_path, source = _plan_for(root, song, track_id, start_bar, end_bar)
    if not plan["analysis"]["support"]["drums"]:
        raise ValueError("Not supported for this track: " + plan["analysis"]["support"]["reason"])
    chosen = [copy.deepcopy(r) for r in (recipes or [])]
    for i, style in enumerate(styles or []):
        chosen.append(propose_recipe(plan, style, seed=int(seed) + i))
    if not chosen:
        chosen = [propose_recipe(plan, "sparse", int(seed)), propose_recipe(plan, "active", int(seed) + 1)]
    if ending:
        # For the recipes that do not say themselves.
        chosen = [{"ending": ending, **recipe} if isinstance(recipe, dict) else recipe for recipe in chosen]
    if len(chosen) > len(VARIANTS):
        raise ValueError(f"At most {len(VARIANTS)} alternatives per range")
    for recipe in chosen:
        validate_recipe(recipe, plan)
    take_id = "rt-" + uuid4().hex[:10]
    folder = _folder(root, take_id)
    folder.mkdir(parents=True, exist_ok=False)
    try:
        variants = {}
        for letter, recipe in zip(VARIANTS, chosen):
            # One alternative in memory at a time: a long take never holds every render at once.
            take = render_take(audio, sr, plan, recipe)
            path = folder / f"{letter}{src_path.suffix.lower()}"
            written = write_like(source["info"], path, take["audio"])
            variants[letter] = {"file": path.relative_to(root).as_posix(), "sha256": project.file_sha256(path),
                                "recipe": recipe, "written": written, "report": take_report(audio, take, sr, plan)}
            del take
        manifest = {"schema": SCHEMA, "id": take_id, "created": _now(), "track": track_id,
                    "start_bar": float(start_bar), "end_bar": float(end_bar),
                    "fingerprint": _fingerprint(root, song, track_id, source["sha256"]),
                    "plan": plan_summary(plan), "variants": variants,
                    "engine": "range_takes: re-performed from the take's own hits (not a generative model)"}
        project._write_json(folder / "take.json", manifest)
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    return manifest


def list_takes(song_dir: Path) -> list[dict[str, Any]]:
    root = Path(song_dir).resolve()
    base = root / TAKES_DIR
    rows = []
    if base.is_dir():
        for d in base.iterdir():
            if _TAKE_ID.match(d.name) and (d / "take.json").is_file():
                m = json.loads((d / "take.json").read_text(encoding="utf-8"))
                try:
                    _check_current(root, m)
                    stale = None
                except StaleTake as exc:
                    stale = str(exc)
                rows.append({"id": m["id"], "created": m["created"], "track": m["track"], "start_bar": m["start_bar"],
                             "end_bar": m["end_bar"], "variants": sorted(m["variants"]), "stale": stale})
    return sorted(rows, key=lambda r: (r["created"], r["id"]))


def accept(song_dir: Path, take_id: str, variant: str) -> dict[str, Any]:
    """Play one alternative from now on: one undo step; the original file stays as it is."""
    root = Path(song_dir).resolve()
    m = _load(root, take_id)
    if variant not in m["variants"]:
        raise KeyError(f"Take {take_id} has no variant {variant!r}; choose from {sorted(m['variants'])}")
    track_id = m["track"]
    project.assert_unlocked(root, track_id)
    song = _check_current(root, m)
    v = m["variants"][variant]
    cand = project.resolve_song_asset(root, v["file"])
    data = _read_verified(cand, v["sha256"], f"Candidate {variant}")
    track = song["tracks"][track_id]
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", track_id).strip("._") or "track"
    with recordings.new(root, f"{safe}-{take_id}-{variant}", cand.suffix) as made:
        made.path.write_bytes(data)
    rel, dest = made.rel, root / made.rel
    prov = {"origin": "range_take", "take": take_id, "variant": variant, "range_bars": [m["start_bar"], m["end_bar"]],
            "span_frames": v["report"]["span"], "recipe": v["recipe"], "accepted_at": _now(),
            "parent_source": track["source"], "parent_sha256": m["fingerprint"]["source_sha256"],
            "parent_provenance": track.get("provenance")}
    label = f"Range take {variant} on {track_id}, bars {m['start_bar']:g}-{m['end_bar']:g}"
    with project.edit_transaction(root, label):
        project.assert_unlocked(root, track_id)
        _check_current(root, m)
        _read_verified(dest, v["sha256"], f"Accepted take {rel}")
        updated = project.update_track(root, track_id, source=rel, provenance=prov)
    return {"track": updated, "source": rel, "undo": "project undo", "revert": "takes revert"}


def revert(song_dir: Path, track_id: str) -> dict[str, Any]:
    """Put the pre-take audio back as a new edit, keeping every later unrelated change."""
    root = Path(song_dir).resolve()
    song = project.assert_unlocked(root, track_id)
    track = project.get_track(song, track_id)
    prov = track.get("provenance") or {}
    if prov.get("origin") != "range_take":
        raise ValueError(f"Track '{track_id}' does not play an accepted range take")
    parent = project.resolve_song_asset(root, prov["parent_source"])
    if not parent.is_file() or project.file_sha256(parent) != prov["parent_sha256"]:
        raise StaleTake(f"The original audio {prov['parent_source']} changed or is missing")
    with project.edit_transaction(root, f"Revert range take on {track_id}"):
        project.assert_unlocked(root, track_id)
        _read_verified(parent, prov["parent_sha256"], f"The original audio {prov['parent_source']}")
        updated = project.update_track(root, track_id, source=prov["parent_source"],
                                       provenance=prov.get("parent_provenance") or {"origin": "human"})
    return {"track": updated, "source": prov["parent_source"]}


def discard(song_dir: Path, take_id: str) -> dict[str, Any]:
    root = Path(song_dir).resolve()
    folder = _folder(root, take_id)
    if not (folder / "take.json").is_file():
        raise KeyError(f"Unknown range take {take_id!r}")
    shutil.rmtree(folder)
    return {"discarded": take_id}


def _stage(root: Path, stage: Path, track_id: str, data: bytes, suffix: str) -> None:
    """A throwaway copy of the song that plays one candidate; audio files are hard links where possible."""
    stage.mkdir(parents=True)
    song = json.loads((root / "song.json").read_text(encoding="utf-8"))
    paths = set()
    for sub in ("midi", "stems", "takes", "patches"):
        if (root / sub).is_dir():
            paths.update(p for p in (root / sub).rglob("*") if p.is_file())
    paths.update(project.resolve_song_asset(root, name) for t in song["tracks"].values() for name in (t["source"], *project.own_sources(t)))
    reference = (song.get("master") or {}).get("reference")
    if isinstance(reference, dict) and isinstance(reference.get("path"), str) and not Path(reference["path"]).is_absolute():
        ref = project.resolve_song_asset(root, reference["path"])
        if ref.is_file():
            paths.add(ref)
    for p in paths:
        dst = stage / p.relative_to(root)
        dst.parent.mkdir(parents=True, exist_ok=True)
        # MIDI files are rewritten where they are, so the copy gets its own.
        if p.suffix.lower() not in (".mid", ".midi"):
            try:
                os.link(p, dst)
                continue
            except OSError:
                pass
        shutil.copyfile(p, dst)
    rel = f".range-take-audition/{uuid4().hex[:12]}{suffix}"
    while (stage / rel).exists():
        rel = f".range-take-audition/{uuid4().hex[:12]}{suffix}"
    (stage / rel).parent.mkdir(parents=True, exist_ok=True)
    (stage / rel).write_bytes(data)
    t = song["tracks"][track_id]
    t.update(source=rel, locked=False, lock_sha256=None)
    if isinstance(song.get("loop"), dict):
        song["loop"]["enabled"] = False
    (stage / "song.json").unlink(missing_ok=True)
    (stage / "song.json").write_text(json.dumps(song, indent=2) + "\n", encoding="utf-8")


def audition(song_dir: Path, take_id: str, lead_bars: float = 2.0, after_bars: float = 1.0) -> dict[str, Any]:
    """Render A (original), B, C... through the song's own engine and play them one after another."""
    import daw

    root = Path(song_dir).resolve()
    m = _load(root, take_id)
    song = _check_current(root, m)
    lead_bars, after_bars = _finite("lead_bars", lead_bars), _finite("after_bars", after_bars)
    if lead_bars < 0 or after_bars < 0:
        raise ValueError("lead_bars and after_bars must be >= 0")
    bar_s = _beats_per_bar(song) * 60.0 / float(song["bpm"])
    w0 = max(0.0, m["start_bar"] - lead_bars)
    w1 = min(float(song["bars"]), m["end_bar"] + after_bars)
    src_path = project.resolve_song_asset(root, song["tracks"][m["track"]]["source"])
    out_dir = _folder(root, take_id) / "audition"
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True)
    letters = ["A", *sorted(m["variants"])]
    files = {"A": _read_verified(src_path, m["fingerprint"]["source_sha256"], "The track's source audio")}
    for k, v in sorted(m["variants"].items()):
        files[k] = _read_verified(project.resolve_song_asset(root, v["file"]), v["sha256"], f"Candidate {k}")
    gap_s = 1.0
    mixes, drys, warnings = [], [], {}
    sr_dry = sf.info(io.BytesIO(files["A"])).samplerate
    sr_mix = daw.S
    for letter in letters:
        stage = out_dir / f"stage-{letter}"
        _stage(root, stage, m["track"], files[letter], src_path.suffix)
        try:
            receipt = daw.render_song(stage, tag="audition", encode_flac=False, measure_loudness=False, final=False)
            mix, sr_mix = sf.read(receipt["master_wav"], always_2d=True, dtype="float32")
            warnings[letter] = receipt.get("warnings") or []
        finally:
            shutil.rmtree(stage, ignore_errors=True)
        mixes.append(mix[int(round(w0 * bar_s * sr_mix)):int(round(w1 * bar_s * sr_mix))].copy())
        del mix
        dry, _ = sf.read(io.BytesIO(files.pop(letter)), always_2d=True, dtype="float32")
        drys.append(dry[int(round(w0 * bar_s * sr_dry)):int(round(w1 * bar_s * sr_dry))].copy())
        del dry

    def reel(parts, sr):
        gap = np.zeros((int(round(gap_s * sr)), parts[0].shape[1]), dtype=np.float32)
        segs, pieces, pos = [], [], 0
        for letter, p in zip(letters, parts):
            segs.append({"variant": letter, "start_s": pos / sr, "end_s": (pos + len(p)) / sr,
                         "song_start_s": round(w0 * bar_s, 6), "song_end_s": round(w1 * bar_s, 6),
                         "song_start_bar": w0, "song_end_bar": w1,
                         "range_start_s": round(pos / sr + (m["start_bar"] - w0) * bar_s, 6),
                         "downbeat_s": round(pos / sr + (m["end_bar"] - w0) * bar_s, 6)})
            pieces += [p, gap]
            pos += len(p) + len(gap)
        return np.concatenate(pieces[:-1]), segs

    mix_reel, segs = reel(mixes, sr_mix)
    dry_reel, dsegs = reel(drys, sr_dry)
    mix_path, dry_path = out_dir / "mix-A-B-C.wav", out_dir / "dry-A-B-C.wav"
    sf.write(str(mix_path), mix_reel, sr_mix, subtype="FLOAT")
    sf.write(str(dry_path), dry_reel, sr_dry, subtype="FLOAT")
    deltas = {}
    for letter, p in zip(letters[1:], mixes[1:]):
        span0 = m["variants"][letter]["report"]["span"][0] / sr_dry
        cut = max(0, int(round((span0 - w0 * bar_s - 0.002) * sr_mix)))
        d = np.abs(p[:cut].astype(np.float64) - mixes[0][:cut])
        deltas[letter] = {"max_abs_before_span": float(d.max()) if d.size else 0.0,
                          "after_span": "the dry take is the recording; the mix may differ through drum FX release, returns and the master limiter"}
    result = {"take": take_id, "mix": str(mix_path), "dry": str(dry_path), "segments": segs, "dry_segments": dsegs,
              "gap_s": gap_s, "order": letters, "gain": "same gain for every version; nothing normalized",
              "mix_delta_vs_A": deltas, "render_warnings": warnings}
    project._write_json(out_dir / "reel.json", result)
    return result


# ---- command line ------------------------------------------------------------


def _recipes(args: argparse.Namespace) -> list[dict[str, Any]]:
    out = [json.loads(text) for text in args.recipe_json or []]
    out += [json.loads(Path(p).read_text(encoding="utf-8")) for p in args.recipe_file or []]
    return out


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description="Rework selected bars of a recorded drum track into alternative takes")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("analyze")
    p.add_argument("song_dir", type=Path)
    p.add_argument("--track", required=True, help="Recorded drum track to read")
    p.add_argument("--start-bar", type=float, required=True, help="First bar of the selection (0-based, fractions allowed)")
    p.add_argument("--end-bar", type=float, required=True, help="Bar where the selection ends (exclusive): the next downbeat")

    p = sub.add_parser("propose")
    p.add_argument("song_dir", type=Path)
    p.add_argument("--track", required=True, help="Recorded drum track to rework")
    p.add_argument("--start-bar", type=float, required=True, help="First bar of the selection (0-based, fractions allowed)")
    p.add_argument("--end-bar", type=float, required=True, help="Bar where the selection ends (exclusive): the next downbeat")
    p.add_argument("--style", nargs="*", help="Proposals drawn from the take's kit and groove: sparse, active (one per alternative)")
    p.add_argument("--recipe-json", nargs="*", help="Agent-written recipes: {hits: [{beat, voice, vel}], groove: take|straight, ending: decay|short_fade}")
    p.add_argument("--recipe-file", nargs="*", type=Path, help="Recipe JSON files")
    p.add_argument("--seed", type=int, default=0, help="Explore other proposals of the same style")
    p.add_argument("--ending", choices=["decay", "short_fade"], help="Decay: the new fill's ring dies away before the next section. Short fade: full level until the last 15 ms")

    p = sub.add_parser("audition")
    p.add_argument("song_dir", type=Path)
    p.add_argument("--take", required=True, help="Range take id from propose")
    p.add_argument("--lead-bars", type=float, default=2.0, help="Bars before the selection in every version")
    p.add_argument("--after-bars", type=float, default=1.0, help="Bars after the selection in every version")

    p = sub.add_parser("accept")
    p.add_argument("song_dir", type=Path)
    p.add_argument("--take", required=True, help="Range take id from propose")
    p.add_argument("--variant", required=True, choices=["B", "C", "D"], help="Alternative to play from now on")

    p = sub.add_parser("revert")
    p.add_argument("song_dir", type=Path)
    p.add_argument("--track", required=True, help="Track to give its pre-take audio back")

    p = sub.add_parser("discard")
    p.add_argument("song_dir", type=Path)
    p.add_argument("--take", required=True, help="Range take id to delete with its candidates")

    p = sub.add_parser("list")
    p.add_argument("song_dir", type=Path)
    return ap


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.cmd == "analyze":
        res = analyze(args.song_dir, args.track, args.start_bar, args.end_bar)
    elif args.cmd == "propose":
        res = propose(args.song_dir, args.track, args.start_bar, args.end_bar, styles=args.style,
                      recipes=_recipes(args), seed=args.seed, ending=args.ending)
    elif args.cmd == "audition":
        res = audition(args.song_dir, args.take, lead_bars=args.lead_bars, after_bars=args.after_bars)
    elif args.cmd == "accept":
        res = accept(args.song_dir, args.take, args.variant)
    elif args.cmd == "revert":
        res = revert(args.song_dir, args.track)
    elif args.cmd == "discard":
        res = discard(args.song_dir, args.take)
    else:
        res = list_takes(args.song_dir)
    print(json.dumps(res, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
