"""A small model of our own: what job a track does, and whether a strong range in
its sound is a fault or how it is.

Two feed-forward networks on measurements of one track, a few tens of thousands
of weights in mix_model.npz, run with numpy. Trained by tests/mix_model/train.py
on openly licensed recordings and generated sounds (listed there). The same
input gives the same answer. It is a model, and texts call it one.
"""

from __future__ import annotations

import functools
import math
from pathlib import Path

import numpy as np

RATE = 48000
FRAME, HOP = 2048, 960
JOBS = ("vocal", "lead", "kick", "snare", "hats", "percussion", "drums", "bass", "guitar", "keys", "pad", "strings", "brass", "fx")
WEIGHTS = Path(__file__).resolve().with_name("mix_model.npz")
_MELS = 48
# The fine grid of the tone rules (mix_features.GRID): twelve points an octave from 55 Hz.
_GRID = 55.0 * 2.0 ** (np.arange(0, 99) / 12.0)


def _mel_bank() -> np.ndarray:
    def mel(hz):
        return 2595 * np.log10(1 + hz / 700)

    edges = 700 * (10 ** (np.linspace(mel(30.0), mel(18000.0), _MELS + 2) / 2595) - 1)
    hz = np.arange(FRAME // 2 + 1) * RATE / FRAME
    out = np.zeros((_MELS, len(hz)), np.float32)
    for k in range(_MELS):
        a, b, c = edges[k : k + 3]
        out[k] = np.clip(np.minimum((hz - a) / max(b - a, 1e-9), (c - hz) / max(c - b, 1e-9)), 0, None)
        if not out[k].any():
            out[k, int(np.argmin(np.abs(hz - b)))] = 1.0
    return out


_BANK = _mel_bank()


def _spectra(x: np.ndarray) -> np.ndarray:
    count = max(1, 1 + (len(x) - FRAME) // HOP)
    x = np.pad(x, (0, max(0, FRAME - len(x))))
    frames = np.lib.stride_tricks.sliding_window_view(x, FRAME)[::HOP][:count]
    window = np.hanning(FRAME).astype(np.float32)
    out = np.empty((len(frames), FRAME // 2 + 1), np.float32)
    for at in range(0, len(frames), 1024):
        spec = np.fft.rfft(frames[at : at + 1024] * window, axis=1)
        out[at : at + 1024] = spec.real ** 2 + spec.imag ** 2
    return out


def _pitch(x: np.ndarray) -> tuple:
    """Per 40 ms window at 12 kHz: the period found by autocorrelation and how clear it is."""
    from scipy import signal

    low = signal.resample_poly(x, 1, 4).astype(np.float32)
    size, hop = 960, 480
    if len(low) < size:
        low = np.pad(low, (0, size - len(low)))
    frames = np.lib.stride_tricks.sliding_window_view(low, size)[::hop]
    power = np.sum(frames ** 2, axis=1)
    keep = power > max(float(power.max()) * 3e-3, 1e-9)
    if not keep.any():
        return np.zeros(0), np.zeros(0), keep
    spec = np.fft.rfft(frames[keep], 2 * size, axis=1)
    ac = np.fft.irfft(np.abs(spec) ** 2, axis=1)[:, :400]
    # Longer lags have fewer samples in common.
    ac = ac / (size - np.arange(400))
    ac /= np.maximum(ac[:, :1], 1e-12)
    search = ac[:, 6:400]
    # Past the first dip, so the lag nought is not found again.
    falling = np.cumsum(np.diff(search, axis=1) > 0, axis=1) > 0
    search = np.where(np.pad(falling, ((0, 0), (1, 0))), search, -1.0)
    best = np.max(search, axis=1, keepdims=True)
    first = np.argmax(search >= 0.85 * np.maximum(best, 0), axis=1)
    for _ in range(12):
        nxt = np.minimum(first + 1, search.shape[1] - 1)
        first = np.where(search[np.arange(len(search)), nxt] > search[np.arange(len(search)), first], nxt, first)
    clear = np.clip(search[np.arange(len(search)), first], 0, 1)
    return 12000.0 / (first + 6), clear, keep


def describe(audio: np.ndarray) -> np.ndarray:
    """One track as the job network reads it."""
    audio = np.asarray(audio, np.float32)
    if audio.ndim == 1:
        audio = np.stack([audio, audio], 1)
    mono = audio.mean(axis=1)
    side = (audio[:, 0] - audio[:, 1]) * 0.5
    power = _spectra(mono)
    total = power.sum(axis=1)
    top = float(total.max(initial=0.0))
    on = total > max(top * 1e-4, 1e-10)
    if not on.any():
        on = np.ones(len(total), bool)
    mel = power @ _BANK.T
    logs = 10 * np.log10(mel + top * 1e-8 + 1e-12)
    level = 10 * np.log10(total + top * 1e-8 + 1e-12)
    ref = float(10 * np.log10(np.mean(total[on]) + 1e-12))
    active = logs[on] - ref
    mean, std = active.mean(axis=0), active.std(axis=0)
    spread = np.percentile(active, 90, axis=0) - np.percentile(active, 10, axis=0)
    both = on[1:] & on[:-1]
    delta = np.abs(np.diff(logs, axis=0))[both].mean(axis=0) if both.any() else np.zeros(_MELS)

    hz = np.arange(FRAME // 2 + 1) * RATE / FRAME
    share = power[on] / np.maximum(total[on], 1e-20)[:, None]
    centroid = np.log2(np.maximum(share @ hz, 20))
    cumulative = np.cumsum(share, axis=1)
    rolloff = np.log2(np.maximum(hz[np.argmax(cumulative >= 0.85, axis=1)], 20))
    band = power[on][:, 2:700] + 1e-12
    flat = np.exp(np.mean(np.log(band), axis=1)) / np.mean(band, axis=1)
    peaks = power[on][:, 2:860]
    many = ((peaks[:, 1:-1] > peaks[:, :-2]) & (peaks[:, 1:-1] >= peaks[:, 2:]) & (peaks[:, 1:-1] > peaks.max(axis=1, keepdims=True) * 0.02)).sum(axis=1)
    lows = [float(power[on][:, hz < edge].sum() / max(total[on].sum(), 1e-20)) for edge in (60, 120, 250, 500)]

    # Ten millisecond envelope: hits, their fall, and how the level moves in time.
    step = RATE // 100
    n = max(1, len(mono) // step)
    env = np.sqrt(np.mean(np.pad(mono, (0, max(0, n * step - len(mono))))[: n * step].reshape(n, step) ** 2, axis=1))
    loud = env > max(float(env.max(initial=0.0)) * 0.03, 1e-5)
    db = 20 * np.log10(env + 1e-9)
    starts, decays, attacks = [], [], []
    i = 3
    while i < len(db):
        if loud[i] and db[i] - db[i - 3 : i].min() > 9:
            peak = i + int(np.argmax(db[i : i + 6]))
            tail = db[peak : peak + 150]
            below = np.nonzero(tail < db[peak] - 12)[0]
            decays.append((below[0] if len(below) else len(tail)) / 100)
            attacks.append((peak - i) / 100)
            starts.append(i / 100)
            i = peak + 5
        else:
            i += 1
    seconds = max(float(loud.sum()) / 100, 0.1)
    gaps = np.diff(starts) if len(starts) > 2 else np.array([2.0, 2.0])
    centred = env - env.mean()
    swing = np.abs(np.fft.rfft(centred, max(4096, len(centred))))
    rate = np.fft.rfftfreq(max(4096, len(centred)), 0.01)
    norm = float(np.sum(swing[(rate > 0.2) & (rate < 30)] ** 2)) or 1e-20
    modulation = [float(np.sum(swing[(rate >= a) & (rate < b)] ** 2) / norm) for a, b in ((0.2, 0.8), (0.8, 1.6), (1.6, 2.5), (2.5, 3.5), (3.5, 5), (5, 7), (7, 10), (10, 30))]
    crest = float(20 * np.log10((np.abs(mono).max(initial=0.0) + 1e-9) / (np.sqrt(np.mean(env[loud] ** 2)) + 1e-9))) if loud.any() else 0.0

    f0, clear, voiced = _pitch(mono)
    tonal = clear > 0.6
    if tonal.sum() >= 3:
        notes = 12 * np.log2(f0[tonal] / 55.0)
        stable = np.abs(np.diff(notes))
        pitch = [float(np.median(notes)) / 12, float(np.percentile(notes, 10)) / 12, float(np.percentile(notes, 90)) / 12, float(tonal.mean()),
                 float((stable > 0.7).mean()) if len(stable) else 0.0, float(np.median(stable)) if len(stable) else 0.0,
                 len(set(np.round(notes).astype(int).tolist())) / 24, float((stable < 0.15).mean()) if len(stable) else 0.0]
    else:
        pitch = [0.0, 0.0, 0.0, float(tonal.mean()) if len(tonal) else 0.0, 0.0, 0.0, 0.0, 0.0]
    clear_mean = [float(clear.mean()), float(np.percentile(clear, 20)), float(np.percentile(clear, 80))] if len(clear) else [0.0, 0.0, 0.0]

    mid_energy = float(np.mean(mono ** 2)) + 1e-15
    width = [float(np.log10((np.mean(side ** 2) + 1e-15) / mid_energy))]
    steps = np.diff(level[on]) if on.sum() > 1 else np.zeros(1)
    extra = [float(centroid.mean()), float(centroid.std()), float(rolloff.mean()), float(rolloff.std()), float(flat.mean()), float(flat.std()),
             float(many.mean()) / 20, float(many.std()) / 20, *lows, float(loud.mean()), float(on.mean()), len(starts) / seconds,
             float(np.median(decays)) if decays else 2.0, float(np.median(attacks)) if attacks else 0.1,
             float(np.std(gaps) / max(np.mean(gaps), 1e-3)), float(np.median(gaps)), *modulation, crest / 10,
             float(np.std(level[on])) / 10, float(np.abs(steps).mean()) / 5, *pitch, *clear_mean, *width]
    return np.concatenate([mean / 20, std / 10, spread / 20, delta / 5, np.array(extra)]).astype(np.float32)


# ---- tone ---------------------------------------------------------------------


def _differs(feat: dict, usual: np.ndarray) -> np.ndarray:
    """A track's spectrum against the usual one of its job, centred on what it has."""
    ltas = feat["ltas"].astype(np.float64)
    heard = ltas > ltas.max() - 45
    differs = shape_of(feat) - usual
    return differs - np.median(differs[heard])


def candidates(feat: dict, jobs: np.ndarray, typical: np.ndarray) -> list:
    """Ranges of a track that could be a fault, as (excess, grid index, against the
    usual): those that stand out of its own long-term spectrum, and those far
    stronger than is usual for its job. A broad peak on a falling spectrum shows
    only in the second."""
    ltas = feat["ltas"].astype(np.float64)
    if ltas.max() <= -150:
        return []
    padded = np.pad(ltas, 9, mode="edge")
    over = ltas - np.median(np.lib.stride_tricks.sliding_window_view(padded, 19), axis=1)
    differs = _differs(feat, jobs @ typical)
    out = []
    for values, least, floor, limit in ((over, 3.0, 35.0, 4), (differs, 6.0, 45.0, 3)):
        taken = 0
        for i in np.argsort(values)[::-1]:
            if values[i] < least or taken >= limit:
                break
            if not 150 <= _GRID[i] <= 6500 or ltas[i] < ltas.max() - floor or any(abs(int(i) - j) < 6 for _e, j, _d in out):
                continue
            out.append((float(over[i]), int(i), float(differs[i])))
            taken += 1
    return out


def tone_row(feat: dict, at: int, excess: float, jobs: np.ndarray, typical: np.ndarray) -> np.ndarray:
    """One candidate range as the tone network reads it, beside the description of
    the track's whole sound. `typical` is, per job, the usual shape of the
    long-term spectrum, learnt with the model."""
    ltas = feat["ltas"].astype(np.float64)
    heard = ltas > ltas.max() - 45
    level = float(np.mean(ltas[heard])) if heard.any() else float(ltas.max())
    shape = np.maximum(ltas - level, -45.0)
    near = lambda values, off: float(values[int(np.clip(at + off, 0, len(values) - 1))])
    local = [(near(shape, off) - near(shape, 0)) / 20 for off in range(-24, 25, 2)]
    usual = jobs @ typical
    differs = shape - usual
    around = [near(differs, off) / 15 for off in range(-12, 13, 3)]
    steady, heard_share = feat["steady"], feat["heard"]
    f0 = float(feat["f0"])
    hz = _GRID[at]
    harmonic_of = hz / f0 if f0 > 20 else 0.0
    extra = [excess / 10, near(shape, 0) / 20, (ltas[at] - ltas.max()) / 20, float(steady[max(at - 2, 0) : at + 3].max()), float(steady[at]),
             float(heard_share[at]), float(np.mean(steady)), math.log2(hz / 1000) / 3, float(feat["moving"]) / 20,
             float(feat["harmonic"]), float(feat["flatness"]) * 3, math.log2(max(f0, 20) / 200) / 4,
             min(harmonic_of, 20) / 10, abs(harmonic_of - round(harmonic_of)) if 0.5 < harmonic_of < 12 else 0.5,
             float(differs[max(at - 2, 0) : at + 3].max() - np.median(differs[heard])) / 10 if heard.any() else 0.0]
    return np.concatenate([local, around, extra, jobs, feat["description"]]).astype(np.float32)


def shape_of(feat: dict) -> np.ndarray:
    ltas = feat["ltas"].astype(np.float64)
    heard = ltas > ltas.max() - 45
    return np.maximum(ltas - (float(np.mean(ltas[heard])) if heard.any() else float(ltas.max())), -45.0)


# ---- the networks -------------------------------------------------------------


@functools.lru_cache(maxsize=1)
def _weights(path: str = str(WEIGHTS)) -> dict | None:
    if not Path(path).is_file():
        return None
    with np.load(path, allow_pickle=False) as data:
        return {k: data[k] for k in data.files}


def available() -> bool:
    return _weights() is not None


def forward(weights: dict, prefix: str, x: np.ndarray) -> np.ndarray:
    """A plain feed-forward network: rectified layers, linear last."""
    x = (x - weights[prefix + "mean"]) / weights[prefix + "std"]
    layer = 0
    while f"{prefix}w{layer}" in weights:
        x = x @ weights[f"{prefix}w{layer}"] + weights[f"{prefix}b{layer}"]
        layer += 1
        if f"{prefix}w{layer}" in weights:
            x = np.maximum(x, 0)
    return x


def job_odds(description: np.ndarray) -> np.ndarray | None:
    """Probabilities over JOBS from the sound alone."""
    w = _weights()
    if w is None:
        return None
    logits = forward(w, "job_", description[None, :])[0] / float(w["job_temperature"])
    logits -= logits.max()
    p = np.exp(logits)
    return p / p.sum()


def fault_odds(feat: dict, jobs: np.ndarray) -> list:
    """[(probability, hz, excess, against the usual)] of the ranges that could be a
    fault in one track, the likeliest first."""
    w = _weights()
    if w is None:
        return []
    found = candidates(feat, jobs, w["typical"])
    if not found:
        return []
    rows = np.stack([tone_row(feat, at, excess, jobs, w["typical"]) for excess, at, _d in found])
    logit = forward(w, "tone_", rows)[:, 0]
    out = [(float(1 / (1 + math.exp(-z))), float(_GRID[at]), excess, against) for z, (excess, at, against) in zip(logit, found)]
    return sorted(out, reverse=True)
