"""An effect on one word, printed into the clip's sound.

Echo, reverb, reverse reverb and drive are the sound core's own tools run over
the word alone; pitch, doubling and harmony are the voice engine's print of the
word, crossfaded in. The export and Live both play what is printed here.
"""
from __future__ import annotations

from typing import Any, Callable

import numpy as np

import core_host

S = 48000
# What each effect takes: (lowest, highest).
FX = {"echo": (0.0, 1.0), "reverb": (0.0, 1.0), "reverse": (0.0, 1.0), "drive": (0.0, 1.0),
      "pitch": (-12.0, 12.0), "double": (0.0, 1.0), "harmony": (-14, 14)}
EDGE_S = 0.008
# A reverse reverb starts this long before its word.
SWELL_S = 1.5
_EDGE = int(EDGE_S * S)
_TAIL = int(3.0 * S)


def check(fx: Any) -> dict[str, float]:
    """The effects as stored: known names, in range, nothing at zero."""
    if not isinstance(fx, dict):
        raise ValueError("A word's effects are given as {name: amount}.")
    out = {}
    for name, value in fx.items():
        if name not in FX:
            raise ValueError(f"Unknown word effect '{name}'. Known: {', '.join(FX)}.")
        if value is None:
            continue
        lo, hi = FX[name]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not lo <= value <= hi:
            raise ValueError(f"Word effect '{name}' goes from {lo} to {hi}.")
        if value:
            out[name] = int(value) if name == "harmony" else round(float(value), 3)
    return out


def _tool(kind: str, params: dict[str, Any], x: np.ndarray, quarter_s: float) -> np.ndarray:
    song = {"bpm": 60.0 / quarter_s, "time_signature": [4, 4], "returns": {}, "master": {},
            "tracks": {"w": {"kind": "stem", "fx": [{"fx": kind, "id": "w", "params": params}]}}}
    out, _ = core_host.render(song, {("track", "w"): x}, 0, len(x), kinds=("track",))
    return out[("track", "w")]


def _window(length: int) -> np.ndarray:
    ramp = min(_EDGE, length // 2)
    w = np.ones(length, np.float32)
    if ramp:
        rise = 0.5 - 0.5 * np.cos(np.pi * (np.arange(ramp) + 0.5) / ramp)
        w[:ramp] = rise
        w[-ramp:] = rise[::-1]
    return w[:, None]


def apply(clip: dict[str, Any], spans: list[tuple[dict[str, Any], int, int]], audio: np.ndarray,
          quarter_s: float, sing: Callable[[dict[str, Any]], np.ndarray]) -> np.ndarray:
    """`spans` are the words with effects and where they sound in `audio` (frames);
    `sing` prints a variant of the clip for the voice effects."""
    n = len(audio)
    voiced = np.array(audio, np.float32)
    # The voice effects change the word itself, so they come first.
    for word, i0, i1 in spans:
        fx = word["fx"]
        i0, i1 = max(0, i0 - _EDGE), min(n, i1 + _EDGE)
        if i1 <= i0:
            continue
        for name in ("pitch", "double", "harmony"):
            if not fx.get(name):
                continue
            variant = dict(clip)
            if name == "pitch":
                tune = dict(clip.get("tune") or {})
                tune["transpose"] = max(-24.0, min(24.0, float(tune.get("transpose", 0.0)) + fx[name]))
                variant["tune"] = tune
            else:
                voice = ({"steps": 0, "detune_cents": 12, "delay_ms": 22, "level_db": float(20 * np.log10(fx[name])), "pan": 0.0}
                         if name == "double" else {"steps": fx[name], "level_db": -3.0, "pan": 0.0, "delay_ms": 8})
                variant["harmonies"] = list(clip.get("harmonies") or []) + [voice]
                # Extra voices are only sung by the one-voice method.
                variant.pop("method", None)
            print_ = sing(variant)
            span = slice(i0, min(i1, len(print_)))
            window = _window(span.stop - span.start)
            if name == "pitch":
                voiced[span] += window * (print_[span] - voiced[span])
            else:
                voiced[span] += window * (print_[span] - np.asarray(audio, np.float32)[span])
    pieces: list[tuple[int, np.ndarray]] = []
    out = voiced.copy()
    for word, i0, i1 in spans:
        fx = word["fx"]
        i0, i1 = max(0, i0), min(n, i1)
        if i1 - i0 < 2:
            continue
        dry = voiced[i0:i1] * _window(i1 - i0)
        padded = np.concatenate([dry, np.zeros((_TAIL, 2), np.float32)])
        if fx.get("drive"):
            hot = _tool("paw:drive", {"drive_db": 8.0 + 22.0 * fx["drive"]}, padded, quarter_s)[: i1 - i0]
            out[i0:i1] += _window(i1 - i0) * fx["drive"] * (hot - voiced[i0:i1])
        if fx.get("echo"):
            wet = _tool("paw:delay", {"sync": 1, "note": 12, "feedback": 0.4, "dry": 0, "amount_db": 0}, padded, quarter_s)
            pieces.append((i0, wet * fx["echo"]))
        if fx.get("reverb"):
            wet = _tool("paw:reverb", {"dry": 0, "amount_db": 0, "decay_s": 2.2}, padded, quarter_s)
            pieces.append((i0, wet * fx["reverb"]))
        if fx.get("reverse"):
            back = np.concatenate([dry[::-1], np.zeros((int(SWELL_S * S), 2), np.float32)])
            swell = _tool("paw:reverb", {"dry": 0, "amount_db": 0, "decay_s": 1.8}, back, quarter_s)[::-1]
            pieces.append((i0 - (len(swell) - (i1 - i0)), swell * fx["reverse"]))
    # Each tail ends where it falls silent itself, whatever rings beside it, so a
    # word sounds the same in the whole clip and in a half of it.
    for i, (at, wet) in enumerate(pieces):
        loud = np.nonzero(np.abs(wet).max(axis=1) > 1e-4)[0]
        pieces[i] = (at, wet[: int(loud[-1]) + 1 if len(loud) else 0])
    length = max([n, *(at + len(wet) for at, wet in pieces if len(wet))])
    if length > n:
        out = np.concatenate([out, np.zeros((length - n, 2), np.float32)])
    for at, wet in pieces:
        lo, hi = max(0, at), min(len(out), at + len(wet))
        if hi > lo:
            out[lo:hi] += wet[lo - at : hi - at]
    return out
