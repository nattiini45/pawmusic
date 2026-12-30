"""Sounds for the mix yardstick: synthesised here, or openly licensed recordings.

Recordings are fetched by fetch.py into PAWMUSIC_YARDSTICK_DATA (never committed):
VocalSet (singing, CC BY 4.0), GuitarSet (acoustic guitar, CC BY 4.0) and
VSCO 2 Community Edition (orchestra and percussion, CC0 1.0).
"""

from __future__ import annotations

import functools
import os
from pathlib import Path
import re

import numpy as np
from scipy import signal

RATE = 48000
DATA = Path(os.environ.get("PAWMUSIC_YARDSTICK_DATA") or Path.home() / ".cache" / "pawmusic-yardstick")


def mtof(m: float) -> float:
    return 440.0 * 2 ** ((m - 69) / 12)


def seconds(n: int) -> np.ndarray:
    return np.arange(n) / RATE


def env(n: int, attack: float, release: float) -> np.ndarray:
    out = np.ones(n)
    a, r = min(n, max(1, int(attack * RATE))), min(n, max(1, int(release * RATE)))
    out[:a] *= np.linspace(0, 1, a)
    out[n - r :] *= np.linspace(1, 0, r)
    return out


def sos_filter(x: np.ndarray, kind: str, hz, order: int = 2) -> np.ndarray:
    return signal.sosfilt(signal.butter(order, hz, kind, fs=RATE, output="sos"), x, axis=0)


def lp(x, hz, order=2):
    return sos_filter(x, "lowpass", hz, order)


def hp(x, hz, order=2):
    return sos_filter(x, "highpass", hz, order)


def bp(x, lo, hi, order=2):
    return sos_filter(x, "bandpass", [lo, hi], order)


def saw(hz, n: int, phase: float = 0.0) -> np.ndarray:
    """Band-limited saw; hz is a number or one value per sample."""
    step = np.broadcast_to(np.asarray(hz, dtype=np.float64), (n,)) / RATE
    p = (np.cumsum(step) + phase) % 1.0
    y = 2 * p - 1
    low = p < step
    x = p[low] / step[low]
    y[low] -= x + x - x * x - 1
    high = p > 1 - step
    x = (p[high] - 1) / step[high]
    y[high] -= x * x + x + x + 1
    return y


def sine(hz, n: int) -> np.ndarray:
    return np.sin(2 * np.pi * np.cumsum(np.broadcast_to(np.asarray(hz, dtype=np.float64), (n,))) / RATE)


# ---- recordings ----------------------------------------------------------


def _resample(x: np.ndarray, rate: int) -> np.ndarray:
    if rate == RATE:
        return x
    g = np.gcd(rate, RATE)
    return signal.resample_poly(x, RATE // g, rate // g, axis=0)


@functools.lru_cache(maxsize=192)
def read(path: str) -> np.ndarray:
    """A recording as mono float32 at 48 kHz, peak 1."""
    import soundfile as sf

    x, rate = sf.read(path, dtype="float32", always_2d=True)
    y = _resample(x.mean(axis=1), rate).astype(np.float32)
    peak = float(np.max(np.abs(y))) or 1.0
    y = y / peak
    y.setflags(write=False)
    return y


@functools.lru_cache(maxsize=None)
def files(category: str) -> tuple:
    roots = {
        "voice": ("vocalset", r"/(excerpts|arpeggios|scales|long_tones)/.*\.wav$"),
        "guitar": ("guitarset", r"\.wav$"),
        "kick": ("vsco", r"Percussion/BDrumNewhit_.*\.wav$"),
        "snare": ("vsco", r"Percussion/Snare2-Hit.*\.wav$"),
        "cymbal": ("vsco", r"Percussion/cymbal[^/]*\.wav$"),
        "tambourine": ("vsco", r"Percussion/Tamb1-Hit.*\.wav$"),
        "conga": ("vsco", r"Percussion/(Conga-|Tumba|Quinto).*\.wav$"),
        "violins": ("vsco", r"Strings/Violin Section/susVib/.*\.wav$"),
        "cellos": ("vsco", r"Strings/Cello Section/susvib/.*\.wav$"),
        "trumpet": ("vsco", r"Brass/Trumpet/sus/.*\.wav$"),
        "horn": ("vsco", r"Brass/F Horn/sus/.*\.wav$"),
        "flute": ("vsco", r"Woodwinds/Flute/susvib/.*\.wav$"),
        "piano": ("vsco", r"Keys/Upright Nr1/.*_(mf|f)_RR1\.wav$"),
    }
    folder, pattern = roots[category]
    base = DATA / folder
    found = sorted(str(p) for p in base.rglob("*.wav") if re.search(pattern, p.as_posix()) and "__MACOSX" not in p.as_posix())
    if not found:
        raise RuntimeError(f"No '{category}' recordings under {base}; run tests/mix_yardstick/fetch.py first.")
    return tuple(found)


@functools.lru_cache(maxsize=None)
def pitch_of(path: str) -> float:
    """Fundamental of a single recorded note, by autocorrelation."""
    x = read(path)
    start = min(len(x) // 4, RATE // 5)
    piece = x[start : start + 16384].astype(np.float64)
    if len(piece) < 4096:
        piece = np.pad(piece, (0, 4096 - len(piece)))
    spec = np.fft.rfft(piece, 1 << 16)
    ac = np.fft.irfft(np.abs(spec) ** 2)[: RATE // 30]
    lo = RATE // 2000
    search = ac[lo:]
    best = search.max()
    peaks = np.nonzero((search[1:-1] > search[:-2]) & (search[1:-1] >= search[2:]) & (search[1:-1] > 0.85 * best))[0]
    lag = lo + (peaks[0] + 1 if len(peaks) else int(np.argmax(search)))
    return RATE / lag


def played(category: str, midi: float, duration: float, rng) -> np.ndarray:
    """A recorded note, repitched to `midi` and cut to `duration` seconds."""
    want = mtof(midi)
    pool = files(category)
    near = sorted(pool, key=lambda p: (abs(np.log2(want / pitch_of(p))), p))[:3]
    path = near[int(rng.integers(len(near)))]
    ratio = want / pitch_of(path)
    src = read(path)
    n = int(duration * RATE)
    at = np.arange(n) * ratio
    loop_from, loop_to = len(src) // 4, max(len(src) * 3 // 4, len(src) // 4 + 2)
    wrapped = np.where(at < loop_to, at, loop_from + np.mod(at - loop_from, loop_to - loop_from))
    wrapped = np.minimum(wrapped, len(src) - 1)
    return np.interp(wrapped, np.arange(len(src)), src) * env(n, 0.01, min(0.12, duration / 3))


def hit(category: str, rng) -> np.ndarray:
    pool = files(category)
    x = read(pool[int(rng.integers(len(pool)))])
    start = int(np.argmax(np.abs(x) > 0.02))
    x = x[start : start + int(1.5 * RATE)].astype(np.float64)
    return x * env(len(x), 0.001, 0.2)
