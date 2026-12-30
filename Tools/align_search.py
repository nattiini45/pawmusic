"""Finds how to line up recordings of one source: polarity, delay to a fraction of
a sample and phase turn for `paw:align`, with the gain measured through the real
core.

The delay comes from the cross-correlation of the two recordings (C. Knapp and
G. Carter, "The generalized correlation method for estimation of time delay",
IEEE TASSP 24(4), 1976), evaluated between the samples in the frequency domain.
The phase turn comes from the correlation with the Hilbert transform: for a turn
θ the match is cos θ · c − sin θ · c_h, so the best θ is atan2(−c_h, c).
"""

from __future__ import annotations

import numpy as np

RATE = 48000
# A turn is only proposed when it adds this much over delay and polarity alone.
WORTH_DB = 0.1
# The loudest stretch used to search, in seconds.
WINDOW_S = 20.0


def _mono(audio) -> np.ndarray:
    audio = np.asarray(audio, dtype=np.float64)
    return audio.mean(axis=1) if audio.ndim == 2 else audio


def _rms_db(audio) -> float:
    return float(10 * np.log10(np.mean(np.square(audio)) + 1e-30))


def _window(ref: np.ndarray, other: np.ndarray, pad: int) -> slice:
    """The stretch where both sound most."""
    size = int(WINDOW_S * RATE)
    if len(ref) <= size:
        return slice(0, len(ref))
    hop = RATE
    energy = [np.sum(ref[a : a + size] ** 2) * np.sum(other[a : a + size] ** 2) for a in range(0, len(ref) - size, hop)]
    start = int(np.argmax(energy)) * hop
    return slice(max(0, start - pad), start + size)


class _Match:
    """The correlation of `ref` with `other` delayed by any number of samples."""

    def __init__(self, ref: np.ndarray, other: np.ndarray, reach: int):
        n = 1
        while n < len(ref) + 2 * reach + 2:
            n *= 2
        self.n = n
        self.cross = np.fft.rfft(ref, n) * np.conj(np.fft.rfft(other, n))
        # Every bin but the first and last stands for two.
        self.weight = np.full(len(self.cross), 2.0)
        self.weight[0] = self.weight[-1] = 1.0

    def everywhere(self) -> tuple[np.ndarray, np.ndarray]:
        """c and c_h at every whole delay; negative delays wrap to the end."""
        c = np.fft.irfft(self.cross, self.n)
        # H turns every frequency by -90 degrees, so its conjugate turns the cross spectrum by +90.
        turned = self.cross * 1j
        turned[0] = turned[-1] = 0
        return c, np.fft.irfft(turned, self.n)

    def at(self, delays: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        k = np.arange(len(self.cross))
        c, ch = np.empty(len(delays)), np.empty(len(delays))
        base = self.weight * self.cross / self.n
        turned = base * 1j
        turned[0] = turned[-1] = 0
        for i, delay in enumerate(delays):
            spin = np.exp(2j * np.pi * k * delay / self.n)
            c[i] = np.real(np.dot(base, spin))
            ch[i] = np.real(np.dot(turned, spin))
        return c, ch


def _best(match: _Match, reach: int, turn: bool) -> dict:
    c, ch = match.everywhere()
    lags = np.arange(-reach, reach + 1)
    c, ch = c[lags % match.n], ch[lags % match.n]
    score = np.hypot(c, ch) if turn else np.abs(c)
    top = int(lags[int(np.argmax(score))])
    fine = np.clip(top + np.arange(-64, 65) / 64.0, -reach, reach)
    c, ch = match.at(fine)
    score = np.hypot(c, ch) if turn else np.abs(c)
    i = int(np.argmax(score))
    delay = float(fine[i])
    if not turn:
        return {"delay": delay, "invert": bool(c[i] < 0), "rotate": 0.0, "score": float(score[i])}
    theta = float(np.degrees(np.arctan2(-ch[i], c[i])))
    invert = abs(theta) > 90.0
    if invert:
        theta -= 180.0 * float(np.sign(theta))
    return {"delay": delay, "invert": invert, "rotate": theta, "score": float(score[i])}


def _turned_best(match: _Match, reach: int, plain: dict) -> dict:
    """With a turn, delay and angle trade against each other, so look near the
    delay found without one first."""
    near = np.clip(plain["delay"] + np.arange(-96, 97) / 4.0, -reach, reach)
    c, ch = match.at(near)
    i = int(np.argmax(np.hypot(c, ch)))
    fine = np.clip(near[i] + np.arange(-16, 17) / 64.0, -reach, reach)
    c, ch = match.at(fine)
    j = int(np.argmax(np.hypot(c, ch)))
    theta = float(np.degrees(np.arctan2(-ch[j], c[j])))
    invert = abs(theta) > 90.0
    if invert:
        theta -= 180.0 * float(np.sign(theta))
    return {"delay": float(fine[j]), "invert": invert, "rotate": theta, "score": float(np.hypot(c[j], ch[j]))}


def stage(move: dict, range_ms: float = 10.0, ident: str = "align") -> dict:
    """The `paw:align` stage of a song for one move."""
    params = {"invert": bool(move["polarity"]), "delay_ms": float(move["delay_ms"]), "rotate_deg": float(move["rotate_deg"]), "range": "50 ms" if range_ms > 10 else "10 ms", "turning": bool(move["rotate_deg"] != 0)}
    return {"fx": "paw:align", "id": ident, "params": params}


def render_move(audio: np.ndarray, move: dict, range_ms: float, core_path=None) -> np.ndarray:
    """`audio` through `paw:align` with the move's settings, as the export computes it."""
    import core_host

    core = core_host.Core(core_path) if core_path else core_host.Core()
    stereo = np.asarray(audio, dtype=np.float32)
    if stereo.ndim == 1:
        stereo = np.stack([stereo, stereo], axis=1)
    song = {"bpm": 120, "tracks": {"T": {"fx": [stage(move, range_ms)]}}}
    out, _ = core_host.render(song, {("track", "T"): stereo}, 0, len(stereo), kinds=("post",), core=core)
    return next(iter(out.values()))


def search(stems: dict, reference: str | None = None, *, search_ms: float = 10.0, turn: bool = True, core_path=None) -> dict:
    """The best alignment of two or more tracks.

    `stems` maps track names to audio (frames, 2) or (frames,) at 48 kHz, all from
    the same song position. Each other track is lined up with the sum of the
    reference and the tracks already lined up. Returns the moves, the measured
    gain of the whole sum in dB (through the core) and one reason per move.
    """
    if len(stems) < 2:
        raise ValueError("Alignment needs at least two tracks.")
    if not 0 < search_ms <= 50:
        raise ValueError("search_ms must be above 0 and at most 50.")
    mono = {name: _mono(audio) for name, audio in stems.items()}
    length = min(len(a) for a in mono.values())
    mono = {name: a[:length] for name, a in mono.items()}
    reference = reference or max(mono, key=lambda name: float(np.sum(mono[name] ** 2)))
    if reference not in mono:
        raise ValueError(f"The reference is one of: {', '.join(mono)}.")
    reach = int(round(search_ms * RATE / 1000))
    range_ms = 10.0 if search_ms <= 10 else 50.0
    total = mono[reference].copy()
    moves, aligned = [], {reference: stems[reference]}
    others = sorted((n for n in mono if n != reference), key=lambda n: -float(np.sum(mono[n] ** 2)))
    for name in others:
        other = mono[name]
        part = _window(total, other, reach)
        match = _Match(total[part], other[part], reach)
        before = _rms_db(total[part] + other[part])
        plain = _best(match, reach, False)
        chosen = plain
        if turn:
            turned = _turned_best(match, reach, plain)
            power = float(np.sum(total[part] ** 2) + np.sum(other[part] ** 2))
            gain = lambda found: 10 * np.log10(max(power + 2 * found["score"], 1e-30))
            if abs(turned["rotate"]) >= 3.0 and gain(turned) - gain(plain) >= WORTH_DB:
                chosen = turned
        move = {"track": name, "polarity": chosen["invert"], "delay_ms": round(chosen["delay"] * 1000.0 / RATE, 5), "rotate_deg": round(chosen["rotate"], 1) if chosen is not plain else 0.0}
        new = _mono(render_move(stems[name], move, range_ms, core_path))[:length]
        after = _rms_db(total[part] + new[part])
        if after < before + 0.05:
            move = {"track": name, "polarity": False, "delay_ms": 0.0, "rotate_deg": 0.0}
            new, after = other, before
            move["reason"] = f"{name} already lines up with {reference} as well as a delay, polarity or turn can make it."
        else:
            said = [f"delayed by {move['delay_ms']:.3f} ms ({chosen['delay']:+.2f} samples)"]
            if move["polarity"]:
                said.append("polarity flipped")
            if move["rotate_deg"]:
                said.append(f"phase turned {move['rotate_deg']:+.0f} degrees")
            move["reason"] = f"{name} against {reference}: {', '.join(said)}; together they are {after - before:+.1f} dB louder than before."
        move["gain_db"] = round(after - before, 2)
        move["range"] = "50 ms" if range_ms > 10 else "10 ms"
        moves.append(move)
        aligned[name] = new
        total = total + new
    plain_sum = sum(mono.values())
    return {"reference": reference, "moves": moves, "gain_db": round(_rms_db(total) - _rms_db(plain_sum), 2),
            "ops": [{"op": "add", "target": "track:" + m["track"], "tool": "paw:align", "params": stage(m, range_ms)["params"]} for m in moves if m["gain_db"] > 0]}
