"""Shared helpers of the mastering tool tests: the built core, independent
meters (BS.1770 loudness, 32 times true peak) and generated material."""
import os
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import firwin, lfilter, upfirdn

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
sys.path.insert(0, str(ROOT / "Tools"))
from core_comp import S, core_host, db, lin, noise, sine, stereo, wasm  # noqa: E402

K1 = ([1.53512485958697, -2.69169618940638, 1.19839281085285], [1.0, -1.69065929318241, 0.73248077421585])
K2 = ([1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621])
_UP = firwin(32 * 96 + 1, 1 / 32, window=("kaiser", 14.0)) * 32


def integrated(audio):
    """Integrated loudness after ITU-R BS.1770-4: 400 ms blocks every 100 ms,
    gates at -70 LUFS and 10 LU under the gated mean. Written apart from the core."""
    y = lfilter(*K2, lfilter(*K1, audio.astype(np.float64), axis=0), axis=0)
    power = np.sum(y**2, axis=1)
    step = S // 10
    steps = power[: len(power) // step * step].reshape(-1, step).sum(axis=1)
    blocks = np.convolve(steps, np.ones(4), mode="valid") / (4 * step)
    loud = blocks[-0.691 + 10 * np.log10(blocks + 1e-30) > -70]
    if not len(loud):
        return -np.inf
    gate = -0.691 + 10 * np.log10(loud.mean()) - 10
    kept = loud[-0.691 + 10 * np.log10(loud) > gate]
    return float(-0.691 + 10 * np.log10(kept.mean()))


def true_peak(audio):
    """True peak in dBFS from 32 times interpolation with a long sinc."""
    return float(max(db(upfirdn(_UP, np.pad(audio[:, c].astype(np.float64), (64, 64)), up=32)).max() for c in range(2)))


def pink(n, level_db, seed=5):
    rng = np.random.default_rng(seed)
    out = np.empty((n, 2))
    for c in range(2):
        spectrum = np.fft.rfft(rng.standard_normal(n))
        spectrum /= np.sqrt(np.maximum(np.fft.rfftfreq(n, 1 / S), 20.0))
        out[:, c] = np.fft.irfft(spectrum, n)
    return (out / np.std(out) * lin(level_db)).astype(np.float32)


def kicks(n, level=0.9, hz=55.0, every=0.5):
    out = np.zeros(n)
    length = int(0.3 * S)
    t = np.arange(length) / S
    hit = level * np.exp(-t * 14) * np.sin(2 * np.pi * (hz * t + 30 * (1 - np.exp(-t * 60)) / 60))
    for at in range(0, n - length, int(every * S)):
        out[at : at + length] += hit
    return stereo(out)


def music(seconds=20, seed=1):
    """A generated mix: kicks, a chord pad, noise hits and a quieter middle."""
    n = int(seconds * S)
    t = np.arange(n) / S
    pad = sum(np.sin(2 * np.pi * f * t + p) for p, f in enumerate((220.0, 277.18, 329.63, 440.0))) * 0.04
    hats = noise(n, -18, seed)[:, 0] * (np.exp(-((t * 4) % 1) * 30))
    mono = pad + hats + kicks(n, 0.5)[:, 0]
    out = np.stack([mono, np.roll(mono, 37) * 0.97], axis=1)
    out[n // 3 : n // 2] *= 0.3
    return out.astype(np.float32)


def stage(kind, **fields):
    out = {"fx": kind, "id": fields.pop("ident", "x")}
    for name in ("auto_level", "out_db", "mix", "bypass", "scope", "v"):
        if name in fields:
            out[name] = fields.pop(name)
    out["params"] = fields
    return out


def song(*stages, automation=None):
    track = {"fx": list(stages)}
    if automation:
        track["automation"] = {"fx": automation}
    return {"bpm": 120, "tracks": {"T": track}}


def play(stages, audio, frames=None, start=0, automation=None, core=None):
    """The audio after the tools, as the export computes it (delay removed)."""
    stages = stages if isinstance(stages, list) else [stages]
    core = core or core_host.Core(wasm())
    frames = frames or len(audio) - start
    out, _ = core_host.render(song(*stages, automation=automation), {("track", "T"): audio}, start, frames, kinds=("post",), core=core)
    return out[("post", "T")]


class Case(unittest.TestCase):
    def fails(self, check, *args, **kwargs):
        with self.assertRaises(AssertionError):
            check(*args, **kwargs)


def live_after_jump(stages, audio, start, frames):
    """What Live plays after measuring in one core and loading the values into
    another, then jumping to `start`."""
    the_song = song(*stages)
    measuring = core_host.Core(wasm())
    measuring.load(the_song)
    measuring.process([audio], 0, len(audio), [])
    while measuring.call("paw_solve"):
        measuring.process([audio], 0, len(audio), [])
    live = core_host.Core(wasm())
    live.load(the_song)
    live.load_lanes(measuring.lanes())
    index = next(i for i, o in enumerate(live.layout["outputs"]) if o["kind"] == "post")
    return live.process([audio], start, frames, [index])[0]
