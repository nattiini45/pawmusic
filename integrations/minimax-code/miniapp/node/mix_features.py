"""What one track sounds like, measured once and kept.

Plain signal processing on a (frames, 2) array at 48 kHz; no trained model. The
result is a small set of arrays, keyed by the audio's digest, from which the whole
mix can be judged again after any fader move without rendering.
"""

from __future__ import annotations

import hashlib
import math

import numpy as np

RATE = 48000
HOP = RATE // 10
FINE = RATE // 100
# Third-octave band centres, 25 Hz to 20 kHz.
BANDS = 1000.0 * 2.0 ** (np.arange(-16, 14) / 3.0)
# A log-frequency grid, twelve points an octave, for looking at tone.
GRID = 55.0 * 2.0 ** (np.arange(0, 99) / 12.0)
_WINDOW = 8192


def _db(x):
    return 10.0 * np.log10(np.maximum(x, 1e-20))


def digest(audio: np.ndarray) -> str:
    data = np.ascontiguousarray(audio, dtype=np.float32)
    return hashlib.sha256(data.data).hexdigest()[:32]


def k_powers(audio: np.ndarray) -> np.ndarray:
    """K-weighted mean square of each 100 ms step, both channels summed (BS.1770)."""
    from scipy import signal

    x = np.asarray(audio, dtype=np.float64)
    x = signal.lfilter([1.53512485958697, -2.69169618940638, 1.19839281085285], [1.0, -1.69065929318241, 0.73248077421585], x, axis=0)
    x = signal.lfilter([1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621], x, axis=0)
    steps = max(1, -(-len(x) // HOP))
    x = np.pad(x, ((0, steps * HOP - len(x)), (0, 0)))
    return np.square(x).reshape(steps, HOP, 2).mean(axis=1).sum(axis=1)


def _frames(x: np.ndarray, size: int, hop: int, start: int) -> np.ndarray:
    """Windows of `size` samples every `hop`, the first beginning at `start`."""
    count = max(1, -(-len(x) // hop))
    padded = np.zeros(count * hop + size - start, dtype=np.float32)
    padded[-start : -start + len(x)] = x
    return np.lib.stride_tricks.sliding_window_view(padded, size)[::hop][:count]


def _power(x: np.ndarray, size: int, hop: int, start: int) -> np.ndarray:
    """Power spectrum per window, scaled so a row sums to the mean square."""
    frames = _frames(x, size, hop, start)
    window = np.hanning(size).astype(np.float32)
    scale = 2.0 / (size * float(np.sum(window ** 2)))
    out = np.empty((len(frames), size // 2 + 1), dtype=np.float32)
    for at in range(0, len(frames), 512):
        spec = np.fft.rfft(frames[at : at + 512] * window, axis=1)
        out[at : at + 512] = (spec.real ** 2 + spec.imag ** 2) * scale
    return out


def _edges(centres: np.ndarray, half_octaves: float, size: int) -> list:
    hz = RATE / size
    out = []
    for c in centres:
        a = int(math.ceil(c * 2 ** -half_octaves / hz))
        b = int(math.floor(c * 2 ** half_octaves / hz)) + 1
        if b <= a:
            a = int(round(c / hz))
            b = a + 1
        out.append((min(a, size // 2), min(b, size // 2 + 1)))
    return out


def _bank(power: np.ndarray, edges: list, mean: bool = False) -> np.ndarray:
    total = np.concatenate([np.zeros((len(power), 1)), np.cumsum(power, axis=1, dtype=np.float64)], axis=1)
    a = np.array([e[0] for e in edges])
    b = np.array([e[1] for e in edges])
    out = total[:, b] - total[:, a]
    if mean:
        out = out / np.maximum(b - a, 1)
    return np.maximum(out, 0.0).astype(np.float32)


def analyse(audio: np.ndarray) -> dict:
    from scipy import signal

    audio = np.asarray(audio, dtype=np.float32)
    mono = (audio[:, 0] + audio[:, 1]) * 0.5
    side = (audio[:, 0] - audio[:, 1]) * 0.5
    kp = k_powers(audio)
    steps = len(kp)
    band_edges = _edges(BANDS, 1 / 6, _WINDOW)
    centred = -(_WINDOW - HOP) // 2
    mid_spec = _power(mono, _WINDOW, HOP, centred)[:steps]
    bands = _bank(mid_spec, band_edges)
    low = BANDS < 160
    mid_low = bands[:, low].sum(axis=1)
    side_low = _bank(_power(side, _WINDOW, HOP, centred)[:steps], band_edges)[:, low].sum(axis=1)

    fine = max(1, -(-len(mono) // FINE))
    padded = np.zeros(fine * FINE, dtype=np.float32)
    padded[: len(mono)] = mono
    env = np.sqrt(np.mean(padded.reshape(fine, FINE) ** 2, axis=1))
    air = signal.sosfilt(signal.butter(4, [5000.0, 11500.0], "bandpass", fs=RATE, output="sos"), padded)
    body = signal.sosfilt(signal.butter(4, [120.0, 3500.0], "bandpass", fs=RATE, output="sos"), padded)
    air_env = np.sqrt(np.mean(np.asarray(air).reshape(fine, FINE) ** 2, axis=1))
    body_env = np.sqrt(np.mean(np.asarray(body).reshape(fine, FINE) ** 2, axis=1))

    out = {"kp": kp.astype(np.float32), "bands": bands, "mid_low": mid_low.astype(np.float32), "side_low": side_low.astype(np.float32),
           "env": env.astype(np.float32), "air": air_env.astype(np.float32), "body": body_env.astype(np.float32),
           "peak": np.float32(np.max(np.abs(audio)) if len(audio) else 0.0)}
    out.update(_tone(mono))
    return out


def _tone(mono: np.ndarray) -> dict:
    """The long-term spectrum on a fine grid, and how steadily each point of it stands out."""
    spec = _power(mono, _WINDOW, _WINDOW // 2, -_WINDOW // 2)
    level = spec.sum(axis=1)
    on = level > max(float(level.max()) * 1e-3, 1e-10)
    empty = np.full(len(GRID), -200.0, dtype=np.float32)
    nothing = {"ltas": empty, "steady": np.zeros(len(GRID), np.float32), "heard": np.zeros(len(GRID), np.float32),
               "flatness": np.float32(0), "moving": np.float32(0), "f0": np.float32(0), "harmonic": np.float32(0)}
    if not on.any():
        return nothing
    spec = spec[on]
    grid = _bank(spec, _edges(GRID, 1 / 12, _WINDOW), mean=True)
    frames = _db(grid)
    ltas = _db(grid.mean(axis=0))
    # Each frame against its own surroundings an octave each way.
    pad = np.pad(frames, ((0, 0), (12, 12)), mode="reflect")
    around = np.median(np.lib.stride_tricks.sliding_window_view(pad, 25, axis=1)[:, :, ::2], axis=2)
    stands = frames - around
    loud = frames > frames.max(axis=1, keepdims=True) - 45
    heard = loud.mean(axis=0)
    steady = ((stands > 5) & loud).sum(axis=0) / np.maximum(loud.sum(axis=0), 1)
    mean_spec = spec.mean(axis=0)[8:2400] + 1e-20
    flatness = float(np.exp(np.mean(np.log(mean_spec))) / np.mean(mean_spec))
    # The strongest low partial of each frame, to see whether the notes move.
    lo, hi = int(40 / (RATE / _WINDOW)), int(1500 / (RATE / _WINDOW))
    part = spec[:, lo:hi]
    first = np.argmax(part > part.max(axis=1, keepdims=True) * 0.1, axis=1) + lo
    # Climb from the first strong bin to its summit.
    for _ in range(3):
        nxt = np.minimum(first + 1, spec.shape[1] - 1)
        first = np.where(spec[np.arange(len(spec)), nxt] > spec[np.arange(len(spec)), first], nxt, first)
    f0 = first * RATE / _WINDOW
    tonal = spec[np.arange(len(spec)), first] > 8 * np.median(spec[:, lo:hi], axis=1)
    semis = np.round(12 * np.log2(np.maximum(f0, 20) / 55.0)).astype(int)
    moving = len({int(s) for s in semis[tonal]}) if tonal.any() else 0
    return {"ltas": ltas.astype(np.float32), "steady": steady.astype(np.float32), "heard": heard.astype(np.float32),
            "flatness": np.float32(flatness), "moving": np.float32(moving),
            "f0": np.float32(np.median(f0[tonal]) if tonal.any() else 0.0), "harmonic": np.float32(tonal.mean())}
