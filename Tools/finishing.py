"""What happens to sound after the mix: loudness and true peak, bringing a clip,
track or export to a target level, and the last step before a file with fewer
bits.

Loudness is ITU-R BS.1770-4 (K-weighted, gated), true peak is eight times
interpolation. Limiting and dither run in the sound core (`paw:limit`,
`paw:dither`), so a file made here and Live give the same samples."""

from __future__ import annotations

import math

import numpy as np
from scipy.signal import firwin, lfilter, resample_poly

import core_host

RATE = core_host.RATE
_SHELF = ([1.53512485958697, -2.69169618940638, 1.19839281085285], [1.0, -1.69065929318241, 0.73248077421585])
_HIGH_PASS = ([1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621])
BITS = (16, 20, 24)
SHAPES = ("flat", "high", "ear")


def _stereo(audio) -> np.ndarray:
    x = np.asarray(audio, dtype=np.float32)
    if x.ndim != 2 or x.shape[1] != 2:
        raise ValueError("Audio must be stereo, shaped (frames, 2).")
    if not np.isfinite(x).all():
        raise ValueError("The audio holds a bad number.")
    return x


def loudness(audio) -> float:
    """Integrated loudness in LUFS; -inf when nothing passes the gate. A file
    shorter than the 400 ms block is measured as one block."""
    y = lfilter(*_HIGH_PASS, lfilter(*_SHELF, _stereo(audio).astype(np.float64), axis=0), axis=0)
    power = np.sum(y * y, axis=1)
    step = RATE // 10
    if len(power) < 4 * step:
        blocks = np.array([power.mean() if len(power) else 0.0])
    else:
        steps = power[: len(power) // step * step].reshape(-1, step).sum(axis=1)
        blocks = np.convolve(steps, np.ones(4), mode="valid") / (4 * step)
    level = -0.691 + 10 * np.log10(blocks + 1e-30)
    loud = blocks[level > -70.0]
    if not len(loud):
        return -math.inf
    gate = -0.691 + 10 * math.log10(loud.mean()) - 10.0
    return float(-0.691 + 10 * np.log10(blocks[(level > -70.0) & (level > gate)].mean()))


def _interpolator(up: int, taps: int = 96, beta: float = 14.0) -> np.ndarray:
    return firwin(up * taps + 1, 1 / up, window=("kaiser", beta)).astype(np.float32)


_SCREEN = _interpolator(8, 24, 8.0)
_FINE = _interpolator(32)


def true_peak(audio) -> float:
    """True peak in dBTP; -inf for silence. A short filter at eight times finds
    the places that can hold the peak, a long one at 32 times reads them."""
    x = _stereo(audio)
    piece, edge = 1 << 16, 64
    padded = np.pad(x, ((edge, edge), (0, 0)))
    found = []
    most = 0.0
    for at in range(0, len(x), piece):
        part = padded[at : at + piece + 2 * edge]
        if not part.any():
            continue
        up = np.abs(resample_poly(part, 8, 1, axis=0, window=_SCREEN)).max(axis=1)
        most = max(most, float(up.max()))
        near = np.flatnonzero(up >= most * 0.85)
        # One candidate per input frame: its largest point.
        near = near[np.argsort(up[near])[::-1]]
        frames, first = np.unique(near // 8, return_index=True)
        order = np.argsort(first)[:128]
        found.extend((float(up[near[first[k]]]), at + int(frames[k])) for k in order)
    peak = float(np.abs(x).max(initial=0.0))
    frames = np.array([frame for level, frame in sorted(found, reverse=True)[:768] if level >= most * 0.85], dtype=np.int64)
    if len(frames):
        # All the places at once: each with 48 samples on either side.
        around = padded[np.clip(frames[:, None] + np.arange(-48, 49), 0, len(padded) - 1)]
        high = np.abs(resample_poly(around, 32, 1, axis=1, window=_FINE))
        peak = max(peak, float(high[:, 47 * 32 : 50 * 32].max()))
    return 20 * math.log10(peak) if peak > 0 else -math.inf


def _values(audio) -> tuple[float, float]:
    return loudness(audio), true_peak(audio)


def _shown(values: tuple[float, float]) -> dict:
    return {name: round(v, 2) if math.isfinite(v) else None for name, v in zip(("lufs", "true_peak_dbtp"), values)}


def measure(audio) -> dict:
    """{"lufs", "true_peak_dbtp"}; None where the sound is silent."""
    return _shown(_values(audio))


def through(chain: list, audio, start: int = 0, core=None) -> np.ndarray:
    """The audio after a chain of tools, its first sample at song sample `start`."""
    x = _stereo(audio)
    song = {"bpm": 120, "tracks": {"T": {"fx": chain}}}
    out, _ = core_host.render(song, {("track", "T"): x}, start, len(x), kinds=("post",), core=core, origin=start)
    return out[("post", "T")]


def once(chain: list, audio, core=None) -> np.ndarray:
    """`through` for previews, with as few passes as give the same loudness. A
    loudness-driven limiter asks to hear the song twice; that matters when
    something before it has automatic values, which only the second pass plays
    as the export will."""
    x = _stereo(audio)
    core = core or core_host.Core()
    layout = core.load({"bpm": 120, "tracks": {"T": {"fx": chain}}})
    sources = [x if (e["kind"], e["name"]) == ("track", "T") else None for e in layout["inputs"]]
    post = next(i for i, o in enumerate(layout["outputs"]) if o["kind"] == "post")
    if core.call("paw_needs_measuring"):
        core.process(sources, 0, len(x), [], 0)
        while core.call("paw_solve"):
            # A chain of revision 1 with no automatic level has nothing new to hear.
            if any(stage.get("auto_level") or stage.get("sound", 1) >= 2 for stage in chain):
                core.process(sources, 0, len(x), [], 0)
    out = core.process(sources, 0, len(x), [post], 0)[0]
    if core.errors():
        raise FloatingPointError("A tool produced a bad number; the preview stopped.")
    return out


def land(chain: list, render, target: float, tolerance: float = 0.15) -> tuple[np.ndarray, float]:
    """Render a chain that ends in the limiter and, should the result miss
    target LUFS, ask the limiter for correspondingly more or less, at most
    twice. Sets the limiter's target_lufs in chain; returns the audio and its
    loudness."""
    params = chain[-1]["params"]
    params["target_lufs"] = float(target)
    out = render(chain)
    got = loudness(out)
    for _ in range(2):
        asked = params["target_lufs"]
        wanted = round(min(max(asked + target - got, -36.0), -5.0), 2) if math.isfinite(got) else asked
        if abs(got - target) <= tolerance or wanted == asked:
            break
        params["target_lufs"] = wanted
        out = render(chain)
        got = loudness(out)
    return out, got


def finish(audio, bits: int | None = None, shape: str = "flat", dc: bool = True, start: int = 0, core=None) -> np.ndarray:
    """The last step of an export. With `bits` the values come back as exact
    steps of that depth, dithered: write them as they are, without a second
    dither. Without `bits` only a constant offset is removed (when `dc`)."""
    if bits is not None and bits not in BITS:
        raise ValueError(f"bits must be one of {', '.join(map(str, BITS))}, or None for a floating point file.")
    if shape not in SHAPES:
        raise ValueError(f"shape must be one of {', '.join(SHAPES)}.")
    params = {"bits": "off" if bits is None else str(bits), "shape": shape, "dc_filter": bool(dc)}
    return through([{"fx": "paw:dither", "id": "finish", "params": params}], audio, start, core)


def set_level(audio, target: float, mode: str = "loudness", ceiling_db: float = -1.0, tolerance: float = 0.1, core=None) -> tuple[np.ndarray, dict]:
    """Bring a clip, track or export to `target`: LUFS with mode "loudness", dBTP
    with mode "peak". Returns the new audio and a report of before and after.
    Loudness is reached by gain alone while the peaks stay under the ceiling,
    else through the limiter."""
    x = _stereo(audio)
    if mode not in ("loudness", "peak"):
        raise ValueError('mode must be "loudness" or "peak".')
    low, high = (-36.0, -5.0) if mode == "loudness" else (-60.0, 0.0)
    if not low <= float(target) <= high:
        raise ValueError(f"target must be between {low:g} and {high:g}.")
    if not -24.0 <= float(ceiling_db) <= 0.0:
        raise ValueError("ceiling_db must be between -24 and 0.")
    lufs, peak = _values(x)
    before = _shown((lufs, peak))
    report = {"mode": mode, "target": float(target), "tolerance": float(tolerance), "before": before, "gain_db": 0.0, "limited": False}
    loud = mode == "loudness"
    exact = lufs if loud else peak
    if not math.isfinite(exact):
        report.update(after=before, within=False, note="The audio is silent, so it has no level to move.")
        return x.copy(), report
    gain = float(target) - exact
    # The meter can read a few hundredths low on dense material; leave that room.
    if loud and peak + gain > ceiling_db - 0.05:
        params = {"mode": "loudness", "ceiling_db": float(ceiling_db)}
        out, _ = land([{"fx": "paw:limit", "id": "level", "params": params}], lambda chain: through(chain, x, core=core), float(target), float(tolerance))
        report["limited"] = True
    else:
        out = (x.astype(np.float64) * 10 ** (gain / 20)).astype(np.float32)
    values = _values(out)
    reached = values[0 if loud else 1]
    report["after"] = _shown(values)
    report["gain_db"] = round(reached - exact if loud else gain, 2)
    report["within"] = math.isfinite(reached) and abs(reached - float(target)) <= float(tolerance) + 0.005
    if not report["within"]:
        report["note"] = "The target is louder than this material can get under the ceiling."
    return out, report
