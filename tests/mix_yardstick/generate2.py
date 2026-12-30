"""The second yardstick's songs: the first one's balance, ranges and faults
(generate.py, unchanged), played by other sources. Real drummers' patterns, parts
from CC0 string quartets, recordings the model never saw, synthesisers the first
generator does not have, and each track coloured as productions are.

A song's pool follows from its seed, so a `dev` or `held` song never shares a
singer, player, kit, bass or composer with the model's training material.
"""

from __future__ import annotations

import numpy as np
from scipy import signal

import generate as G
import material as M
import scores as Q
import sounds as S
from sounds import RATE

SPLITS = {"dev": range(20000, 20160), "held": range(31000, 31100)}


def pool_of(seed: int) -> str:
    return "dev" if 20000 <= seed < 30000 else "held" if 31000 <= seed < 40000 else "train"


# ---- synthesisers generate.py does not have ----------------------------------


def _table(rng, size=64, tilt=1.2) -> np.ndarray:
    k = np.arange(1, size + 1)
    return rng.uniform(0.2, 1.0, size) / k ** tilt


def additive(f: float, n: int, amps: np.ndarray, phase=0.0) -> np.ndarray:
    """A wavetable tone: the partials of `amps` that lie under 16 kHz."""
    one = 4096
    top = max(1, min(len(amps), int(16000 / max(f, 20))))
    wave = np.zeros(one)
    x = np.arange(one) / one * 2 * np.pi
    for k in range(1, top + 1):
        wave += amps[k - 1] * np.sin(k * x)
    wave /= max(np.max(np.abs(wave)), 1e-9)
    at = (np.arange(n) * f / RATE + phase) % 1.0 * one
    return np.interp(at, np.arange(one + 1), np.append(wave, wave[0]))


class Patch:
    """One synthesiser sound, fixed for a track."""

    ENGINES = {"train": ("table", "fm", "super", "sub", "pluck"), "dev": ("table", "fm", "super", "sub", "fold"),
               "held": ("fold", "sync", "fm", "pd", "table")}

    def __init__(self, rng, pool: str):
        self.rng = rng
        self.kind = str(rng.choice(self.ENGINES[pool]))
        self.amps = _table(rng, int(rng.integers(8, 48)), rng.uniform(0.7, 2.0))
        self.ratio = float(rng.choice([0.5, 1, 1, 2, 3, 3.5, 7]))
        self.index = float(rng.uniform(0.4, 3.5))
        self.cutoff = float(rng.uniform(900, 9000))
        self.detune = float(rng.uniform(0.002, 0.012))

    def tone(self, midi: float, n: int, decay: float | None = None) -> np.ndarray:
        rng, f = self.rng, S.mtof(midi)
        t = S.seconds(n)
        if self.kind == "table":
            x = additive(f, n, self.amps, rng.random())
        elif self.kind == "fm":
            x = np.sin(2 * np.pi * f * t + self.index * np.exp(-t / (decay or 1.0)) * np.sin(2 * np.pi * f * self.ratio * t))
        elif self.kind == "super":
            x = sum(S.saw(f * (1 + self.detune * d), n, rng.random()) for d in (-1.0, -0.4, 0.0, 0.45, 1.0)) / 2.5
        elif self.kind == "sub":
            x = S.saw(f, n, rng.random()) - 0.6 * S.saw(f * 1.002, n, rng.random())
        elif self.kind == "pluck":
            period = max(2, int(RATE / f))
            burst = rng.uniform(-1, 1, period)
            a = np.zeros(period + 2)
            a[0], a[period], a[period + 1] = 1, -0.4975, -0.4975
            x = signal.lfilter([1.0], a, np.concatenate([burst, np.zeros(max(0, n - period))]))[:n]
        elif self.kind == "fold":
            x = np.sin((1.2 + self.index) * np.sin(2 * np.pi * f * t) + 0.3 * np.sin(2 * np.pi * 2 * f * t))
        elif self.kind == "sync":
            master = (f * t) % 1.0
            x = np.sin(2 * np.pi * master * (1.4 + self.index * np.exp(-t / 0.4)))
        else:
            phase = (f * t) % 1.0
            bend = 0.5 - min(0.45, self.index / 8)
            warped = np.where(phase < bend, 0.5 * phase / bend, 0.5 + 0.5 * (phase - bend) / (1 - bend))
            x = -np.cos(2 * np.pi * warped)
        if self.cutoff < 7000 and self.kind != "pluck":
            x = S.lp(x, max(self.cutoff, f * 2))
        if decay is not None:
            x = x * np.exp(-t / decay)
        return x


# ---- parts -------------------------------------------------------------------


def _bars(ctx, active):
    for i, name, bar in ctx.bars_of(active):
        yield i, name, bar, bar * ctx.song.bar_s


def _drums(ctx, c, active, piece, pan, synth, fallback):
    """A piece of the song's drummer's pattern, on the song's kit or a synthetic drum."""
    rng = ctx.rng
    for i, name, bar, t0 in _bars(ctx, active):
        pattern = ctx.patterns[name]
        offset = 4 * (bar % 2)
        events = [(b - offset, v) for b, p, v in pattern if p == piece and offset - 0.05 <= b < offset + 4 and b - offset < ctx.song.beats - 0.02]
        if not any(p == piece for _b, p, _v in pattern):
            events = [(float(b), float(rng.uniform(0.6, 0.9))) for b in fallback]
        for beat, velocity in events:
            x = M.struck(ctx.kit, piece, velocity, rng) if synth is None else None
            if x is None:
                x = (synth or ctx.synth_drums[piece])(rng) * (0.25 + 0.75 * velocity)
            c.add(t0 + max(0.0, beat) * ctx.beat, x, pan)


def _synth_drums(rng) -> dict:
    """One synthetic kit for a song, unlike generate.py's."""
    kf, kd = rng.uniform(38, 66), rng.uniform(0.07, 0.35)
    sf, sd = rng.uniform(130, 260), rng.uniform(0.04, 0.18)
    hl, hd = rng.uniform(5000, 10000), rng.uniform(0.01, 0.05)
    drive = rng.uniform(1.0, 3.0)
    metal = rng.uniform(300, 600) * np.array([1.0, 1.34, 1.66, 1.98, 2.56, 2.93])

    def noise(r, n, lo, hi, decay):
        t = S.seconds(n)
        return S.bp(r.standard_normal(n), lo, hi) * np.exp(-t / decay)

    def kick(r):
        n = int(0.45 * RATE)
        t = S.seconds(n)
        return np.tanh(drive * S.sine(kf + rng.uniform(60, 180) * np.exp(-t / 0.02), n) * np.exp(-t / kd)) * S.env(n, 0.001, 0.03)

    def snare(r):
        n = int(0.32 * RATE)
        t = S.seconds(n)
        return (S.sine(sf * (1 + 0.3 * np.exp(-t / 0.01)), n) * np.exp(-t / 0.045) * 0.7 + noise(r, n, 1200, 11000, sd)) * S.env(n, 0.001, 0.03)

    def cym(r, length, decay, lo):
        n = int(length * RATE)
        t = S.seconds(n)
        x = sum(np.sign(np.sin(2 * np.pi * f * 4 * t)) for f in metal) / 3 + r.standard_normal(n)
        return S.hp(x, lo, 4) * np.exp(-t / decay) * S.env(n, 0.001, 0.02) * 0.6

    def tom(r):
        n = int(0.45 * RATE)
        t = S.seconds(n)
        f = r.uniform(80, 200)
        return (S.sine(f * (1 + 0.5 * np.exp(-t / 0.025)), n) * np.exp(-t / 0.16) + noise(r, n, 200, 4000, 0.02) * 0.2) * S.env(n, 0.001, 0.04)

    return {"kick": kick, "snare": snare, "toms": tom, "hats": lambda r: cym(r, 0.12, hd, hl), "open": lambda r: cym(r, 0.45, 0.14, hl * 0.8),
            "ride": lambda r: cym(r, 0.9, 0.35, 3000), "crash": lambda r: cym(r, 2.0, 0.6, 2500)}


def _kit_part(piece, fallback, extra=(), spread=0.0):
    def part(ctx, c, active, real, layer):
        synth = None if real else ctx.synth_drums[piece]
        pan = float(ctx.rng.uniform(-spread, spread))
        _drums(ctx, c, active, piece, pan, synth, fallback)
        for more in extra:
            if any(p == more for pattern in ctx.patterns.values() for _b, p, _v in pattern):
                _drums(ctx, c, active, more, pan, None if real else ctx.synth_drums[more], ())

    return part


def part_perc(ctx, c, active, real, layer):
    rng = ctx.rng
    steps = sorted(rng.choice(np.arange(0, ctx.song.beats, 0.25), size=int(rng.integers(3, 8)), replace=False).tolist())
    pan = rng.uniform(-0.7, 0.7)
    patch = rng.uniform(150, 500)
    if real:
        if ctx.pool == "train":
            base = S.DATA / "virtuosity" / "Samples" / "perc" / "close"
            kinds = sorted(p.name for p in base.iterdir() if p.name in ("conga", "bongoh", "bongol", "tumba", "cowbell"))
            pool = sorted(str(p) for p in (base / kinds[int(rng.integers(len(kinds)))]).glob("*.wav"))
        else:
            pool = list(S.files("conga"))
    for _i, _name, _bar, t0 in _bars(ctx, active):
        for step in steps:
            if real:
                x = S.read(pool[int(rng.integers(len(pool)))])
                x = x[int(np.argmax(np.abs(x) > 0.02)) :][:RATE].astype(np.float64)
                x = x * S.env(len(x), 0.001, 0.1)
            else:
                n = int(0.2 * RATE)
                t = S.seconds(n)
                x = S.sine(patch * (1 + 0.3 * np.exp(-t / 0.008)), n) * np.exp(-t / 0.05) * S.env(n, 0.001, 0.02)
            c.add(t0 + step * ctx.beat, x, pan, float(rng.uniform(0.6, 1.0)))


def _chord(ctx, bar: int, half: int = 0) -> list:
    """The notes the quartet holds at a place in the song, within an octave and a half."""
    start = bar * ctx.song.beats + half * 2
    found = []
    for part in ctx.movement:
        for _at, _d, midi in Q.line(part, start, 0.5, 48, 76):
            found.append(midi)
            break
    return sorted(set(found)) or [ctx.key, ctx.key + 4, ctx.key + 7]


def _lines(ctx, active, voice: int, low: int, high: int, top=True):
    """(time, seconds, midi) of one quartet part in the sections that are active."""
    part = ctx.movement[min(voice, len(ctx.movement) - 1)]
    for i, (_name, a, b) in enumerate(ctx.song.sections):
        if not active[i]:
            continue
        for at, held, midi in Q.line(part, a * ctx.song.beats, (b - a) * ctx.song.beats, low, high, top):
            yield a * ctx.song.bar_s + at * ctx.beat, held * ctx.beat, midi


def _play_line(ctx, c, active, source: str, voice: int, low: int, high: int, pan: float, short=False):
    for at, held, midi in _lines(ctx, active, voice, low, high):
        length = min(held, ctx.beat * 0.45) if short else held + 0.04
        c.add(at, M.play(source, midi, max(length, 0.09), ctx.rng), pan, float(1 + ctx.rng.uniform(-0.15, 0.1)))


def _synth_line(ctx, c, active, voice, low, high, pan, attack=0.01, decay=None, short=False):
    patch = Patch(ctx.rng, ctx.pool)
    for at, held, midi in _lines(ctx, active, voice, low, high):
        length = min(held, ctx.beat * 0.45) if short else held * 0.96
        n = int(max(length, 0.08) * RATE)
        c.add(at, patch.tone(midi, n, decay) * S.env(n, attack, 0.05), pan)


def _orchestra(ctx, name: str) -> str:
    return M.ORCHESTRA["train" if ctx.pool == "train" else "judge"][name]


def part_strings(ctx, c, active, real, layer):
    rng = ctx.rng
    voices = [(0, "violins", 60, 86, -0.4), (1, "violins", 55, 79, -0.15), (2, "violas", 50, 72, 0.15), (3, "cellos", 36, 60, 0.35)]
    chosen = voices if layer == 0 else [voices[int(rng.integers(4))]]
    for voice, section, low, high, pan in chosen:
        if real:
            _play_line(ctx, c, active, _orchestra(ctx, section), voice, low, high, pan)
        else:
            _synth_line(ctx, c, active, voice, low, high, pan, attack=float(rng.uniform(0.08, 0.25)))


def part_brass(ctx, c, active, real, layer):
    rng = ctx.rng
    stabs = rng.random() < 0.4
    voices = [(0, "trumpet", 58, 80, -0.3), (2, "horn", 48, 70, 0.2), (3, "low_brass", 36, 58, 0.35)]
    for voice, section, low, high, pan in voices[: int(rng.integers(1, 4))]:
        if real:
            _play_line(ctx, c, active, _orchestra(ctx, section), voice, low, high, pan, short=stabs)
        else:
            _synth_line(ctx, c, active, voice, low, high, pan, attack=0.04, short=stabs)


def part_woodwind(ctx, c, active, real, layer):
    rng = ctx.rng
    section = "flute" if rng.random() < 0.5 else "reed"
    low, high = (64, 90) if section == "flute" else (52, 80)
    if real:
        _play_line(ctx, c, active, _orchestra(ctx, section), int(rng.integers(2)), low, high, -0.25)
    else:
        _synth_line(ctx, c, active, 0, low, high, -0.25, attack=0.05)


def part_lead(ctx, c, active, real, layer):
    _synth_line(ctx, c, active, 0, 60, 84, float(ctx.rng.uniform(-0.15, 0.15)), decay=None if ctx.rng.random() < 0.6 else 0.5)


def part_piano(ctx, c, active, real, layer):
    rng = ctx.rng
    broken = rng.random() < 0.4
    patch = None if real else Patch(rng, ctx.pool)
    source = _orchestra(ctx, "piano")
    steps = list(np.arange(0, ctx.song.beats, 0.5 if broken else float(rng.choice([1, 2]))))
    for _i, _name, bar, t0 in _bars(ctx, active):
        chord = _chord(ctx, bar)
        for k, step in enumerate(steps):
            struck = [chord[k % len(chord)]] if broken else chord + ([chord[0] - 12] if k == 0 else [])
            for j, midi in enumerate(struck):
                d = min(2.0, ctx.beat * (1.6 if broken else 1.1))
                x = M.play(source, midi, d, rng) if real else patch.tone(midi, int(d * RATE), 0.7) * S.env(int(d * RATE), 0.003, 0.08)
                c.add(t0 + step * ctx.beat, x, (j - 1) * 0.2, float(rng.uniform(0.7, 1.0)))


def part_keys(ctx, c, active, real, layer):
    rng = ctx.rng
    patch = Patch(rng, ctx.pool)
    patterns = [[0, 1.5, 2.5], [0, 2], [0.5, 1.5, 2.5, 3.5], [0, 0.75, 1.5, 2.5, 3.25], [0]]
    pattern = patterns[int(rng.integers(len(patterns)))]
    decay = float(rng.uniform(0.25, 1.2))
    for _i, _name, bar, t0 in _bars(ctx, active):
        for k, step in enumerate(pattern):
            if step >= ctx.song.beats:
                continue
            until = pattern[k + 1] if k + 1 < len(pattern) else ctx.song.beats
            n = int(min(ctx.song.bar_s, (until - step) * ctx.beat) * RATE)
            for j, midi in enumerate(_chord(ctx, bar, int(step >= 2))):
                c.add(t0 + step * ctx.beat, patch.tone(midi + (12 if layer % 2 else 0), n, decay) * S.env(n, 0.004, 0.06), (j - 1) * 0.3)


def part_pad(ctx, c, active, real, layer):
    rng = ctx.rng
    patch = Patch(rng, ctx.pool)
    attack = float(rng.uniform(0.1, 0.8))
    for i, _name, bar, t0 in _bars(ctx, active):
        n = int((ctx.song.bar_s + 0.3) * RATE)
        x = np.zeros((n, 2))
        for midi in _chord(ctx, bar):
            for ch in (0, 1):
                x[:, ch] += patch.tone(midi + (12 if layer % 2 else 0), n)
        c.add(t0, x * S.env(n, attack, 0.35)[:, None])


def part_pluck(ctx, c, active, real, layer):
    rng = ctx.rng
    patch = Patch(rng, ctx.pool)
    order = rng.integers(0, 4, 8)
    rate = int(rng.choice([2, 4], p=[0.7, 0.3]))
    decay = float(rng.uniform(0.05, 0.18))
    for _i, _name, bar, t0 in _bars(ctx, active):
        chord = _chord(ctx, bar)
        for i in range(ctx.song.beats * rate):
            n = int(0.22 * RATE)
            midi = chord[int(order[i % 8]) % len(chord)] + 12
            c.add(t0 + i * ctx.beat / rate, patch.tone(midi, n, decay) * S.env(n, 0.002, 0.02), -0.4 if i % 2 == 0 else 0.4)


def part_guitar(ctx, c, active, real, layer):
    rng = ctx.rng
    pan = rng.uniform(0.2, 0.7) * (1 if layer % 2 == 0 else -1)
    if real:
        pool = M.guitar(ctx.pool)
        src = S.read(pool[int(rng.integers(len(pool)))]).astype(np.float64)
        offset = 0
        for i, (_name, a, b) in enumerate(ctx.song.sections):
            if not active[i]:
                continue
            n = int((b - a) * ctx.song.bar_s * RATE)
            piece = np.take(src, np.arange(offset, offset + n), mode="wrap")
            offset += n
            if ctx.drive[layer % 2]:
                piece = S.lp(np.tanh(piece * ctx.drive[layer % 2]), 5000)
            c.add(a * ctx.song.bar_s, piece * S.env(n, 0.005, 0.05), pan * 0.5)
        return
    patch = Patch(rng, ctx.pool)
    patch.kind = "pluck"
    driven = rng.random() < 0.4
    for _i, _name, bar, t0 in _bars(ctx, active):
        chord = _chord(ctx, bar)
        for step in ([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5] if driven else [0, 1, 1.5, 2.5, 3]):
            if step >= ctx.song.beats:
                continue
            n = int(ctx.beat * 0.6 * RATE)
            out = sum(patch.tone(m - 12, n) for m in chord[:3])
            if driven:
                out = S.lp(np.tanh(out * 2.5), 4500)
            c.add(t0 + step * ctx.beat, out * S.env(n, 0.002, 0.03), pan)


def part_bass(ctx, c, active, real, layer):
    rng = ctx.rng
    library = str(rng.choice(M.BASSES[ctx.pool]))
    patch = Patch(rng, ctx.pool)
    walking = rng.random() < 0.45
    patterns = [[0, 1, 2, 3], [0, 0.5, 1.5, 2, 3, 3.5], [0.5, 1.5, 2.5, 3.5], [0, 2], [0, 0.75, 1.5, 2, 2.75]]
    pattern = patterns[int(rng.integers(len(patterns)))]
    length = rng.uniform(0.55, 0.97)

    def note(midi, n):
        if real:
            return M.play(library, midi, n / RATE, rng)
        f = S.mtof(midi)
        x = patch.tone(midi, n, 0.6 if patch.kind in ("pluck", "fm") else None)
        return (0.6 * x + S.sine(f, n) * 0.8) * S.env(n, 0.008, 0.04)

    if walking:
        for at, held, midi in _lines(ctx, active, 3, 29, 48, top=False):
            c.add(at, note(midi, int(max(held * length, 0.1) * RATE)))
        return
    for _i, _name, bar, t0 in _bars(ctx, active):
        root = min(_chord(ctx, bar)) % 12 + 36
        root = root - 12 if root > 43 else root
        for k, step in enumerate(pattern):
            if step >= ctx.song.beats:
                continue
            following = next((s for s in pattern[k + 1 :]), ctx.song.beats)
            c.add(t0 + step * ctx.beat, note(root + (12 if rng.random() < 0.08 else 0), int(max(0.05, (following - step) * ctx.beat * length) * RATE)))


def part_voice(ctx, c, active, real, layer, backing=False, sibilants=None):
    """Sung phrases from one singer (their takes, or the quartet's tune on their long
    notes), with consonant bursts; synthetic voices as generate.py has them otherwise."""
    rng = ctx.rng
    if not real:
        G.part_voice(ctx, c, active, False, layer, backing, sibilants)
        return
    takes, held = M.singer(ctx.pool, rng)
    melody = rng.random() < 0.4 or not takes
    pan = 0.0 if not backing else rng.uniform(0.3, 0.8) * (1 if layer % 2 == 0 else -1)
    for i, (_name, a, b) in enumerate(ctx.song.sections):
        if not active[i]:
            continue
        at, end = a * ctx.song.bar_s + rng.uniform(0, 0.3), b * ctx.song.bar_s
        while at < end - 0.8:
            length = min(end - at - 0.1, rng.uniform(1.4, 4.0))
            n = int(length * RATE)
            if melody:
                piece = np.zeros(n)
                for when, seconds_, midi in [(x * ctx.beat, d * ctx.beat, m) for x, d, m in
                                             Q.line(ctx.movement[1 if backing else 0], at / ctx.beat, length / ctx.beat, 52, 74)]:
                    path = held[int(rng.integers(len(held)))]
                    src = S.read(path)
                    src = src[int(np.argmax(np.abs(src) > 0.1)) :]
                    ratio = 2 ** ((midi - (69 + 12 * np.log2(S.pitch_of(path) / 440))) / 12)
                    ratio = float(2 ** (((np.log2(ratio) + 0.5) % 1.0) - 0.5))
                    m = int(seconds_ * RATE)
                    j = int(when * RATE)
                    m = min(m, n - j)
                    if m < 480:
                        continue
                    piece[j : j + m] += np.interp(np.mod(np.arange(m) * ratio, len(src) - 1), np.arange(len(src)), src) * S.env(m, 0.03, 0.05)
            else:
                src = S.read(takes[int(rng.integers(len(takes)))])
                start = int(np.argmax(np.abs(src) > 0.08))
                piece = np.take(src, np.arange(start, start + n), mode="wrap").astype(np.float64)
            piece = piece * S.env(n, 0.02, 0.12)
            piece /= max(np.sqrt(np.mean(piece ** 2)), 1e-4) * 8
            c.add(at, piece, pan)
            for k in range(int(length / rng.uniform(0.8, 1.4)) + 1):
                when = at + (0 if k == 0 else rng.uniform(0.3, max(0.35, length - 0.2)))
                m = int(rng.uniform(0.06, 0.12) * RATE)
                burst = S.bp(rng.standard_normal(m), rng.uniform(4800, 6000), rng.uniform(8500, 11000), 4) * S.env(m, 0.008, 0.025)
                burst *= (np.sqrt(np.mean(piece ** 2)) * 10 ** (rng.uniform(-13, -8) / 20)) / max(np.sqrt(np.mean(burst ** 2)), 1e-9)
                c.add(when, burst, pan)
                if sibilants is not None:
                    sibilants.append((when, burst, pan))
            at += length + rng.uniform(0.25, 1.1)


PARTS = dict(G.PARTS) | {
    "kick": _kit_part("kick", (0, 2)), "snare": _kit_part("snare", (1, 3)), "toms": _kit_part("toms", (3, 3.5), spread=0.5),
    "hats": _kit_part("hats", tuple(np.arange(0, 4, 0.5)), extra=("open",), spread=0.4), "ride": _kit_part("ride", (0, 1, 2, 3), spread=0.5),
    "crash": _kit_part("crash", (0,), spread=0.3), "perc": part_perc, "bass": part_bass, "keys": part_keys, "piano": part_piano,
    "pad": part_pad, "strings": part_strings, "brass": part_brass, "woodwind": part_woodwind, "guitar": part_guitar,
    "pluck": part_pluck, "lead": part_lead,
}
REAL_ROLES = G.HAS_RECORDING | {"bass", "hats", "ride", "toms"}


# ---- how a track is produced ---------------------------------------------


def colour(x: np.ndarray, rng) -> np.ndarray:
    """What a production does to a track and nobody would call a fault: broad EQ,
    a little drive, compression and a room."""
    if rng.random() < 0.6:
        for _ in range(int(rng.integers(1, 4))):
            x = G.peaking(x, float(np.exp(rng.uniform(np.log(80), np.log(9000)))), float(rng.uniform(-5, 4.5)), float(rng.uniform(0.5, 1.4)))
    if rng.random() < 0.2:
        x = G.lowshelf(x, float(rng.uniform(100, 400)), float(rng.uniform(-5, 3)))
    if rng.random() < 0.15:
        peak = max(float(np.abs(x).max()), 1e-9)
        k = float(rng.uniform(1.0, 2.5))
        x = np.tanh(x / peak * k) / np.tanh(k) * peak
    if rng.random() < 0.2:
        level = np.sqrt(signal.lfilter([0.002], [1, -0.998], np.mean(x ** 2, axis=1)))
        threshold = np.percentile(level[level > level.max() * 0.03], 60) if np.any(level > 0) else 1.0
        x = x * (np.minimum(1.0, (threshold / np.maximum(level, 1e-9))) ** float(rng.uniform(0.3, 0.7)))[:, None]
    if rng.random() < 0.3:
        n = int(rng.uniform(0.25, 1.4) * RATE)
        t = S.seconds(n)
        tail = np.stack([rng.standard_normal(n) for _ in range(2)], 1) * np.exp(-t / (n / RATE / 4))[:, None]
        tail = S.lp(tail, float(rng.uniform(3500, 9000)))
        tail /= np.sqrt(np.sum(tail ** 2, axis=0))[None, :]
        wet = np.stack([signal.fftconvolve(x[:, ch], tail[:, ch])[: len(x)] for ch in (0, 1)], 1)
        x = x + wet * float(rng.uniform(0.1, 0.5))
    return x


# ---- the song ----------------------------------------------------------------


def context(rng, song, key: int, style: str, pool: str):
    progression = rng.permutation(len(G.CHORDS))[: int(rng.integers(2, 5))].tolist()
    ctx = G.Ctx(rng, song, key, progression, style)
    ctx.pool = pool
    ctx.movement = Q.movement(pool, rng)
    ctx.kit = str(rng.choice(M.KITS[pool]))
    ctx.synth_drums = _synth_drums(rng)
    drive = float(rng.uniform(2, 6)) if rng.random() < 0.3 else 0.0
    ctx.drive = (drive, drive if rng.random() < 0.7 else 0.0)
    loops = [M.loop(pool, rng) for _ in range(3)]
    ctx.patterns = {"intro": loops[2], "verse": loops[0], "chorus": loops[1], "bridge": loops[2], "outro": loops[0]}
    return ctx


def make_track(ctx, role: str, real: bool, active: list, layer: int, sib: dict | None = None, name: str = ""):
    """One dry, coloured track of a song, or None when it comes out silent."""
    canvas = G.Canvas(ctx.song.frames)
    if role in ("lead_vocal", "backing_vocal"):
        bursts = []
        part_voice(ctx, canvas, active, real, layer, role == "backing_vocal", bursts)
        if sib is not None:
            sib[name] = bursts
    else:
        PARTS[role](ctx, canvas, active, real, layer)
    if not np.any(canvas.x):
        return None
    return colour(canvas.x, ctx.rng)


def arrange(seed: int) -> tuple:
    """The plan and dry tracks of a song, in the form generate.build takes."""
    rng = np.random.default_rng(seed)
    pool = pool_of(seed)
    style = str(rng.choice(list(G.STYLES), p=[0.2, 0.15, 0.17, 0.13, 0.1, 0.09, 0.07, 0.09]))
    (lo, hi), _usual, shift = G.STYLES[style]
    bpm = float(int(rng.uniform(lo, hi)))
    beats = 3 if style in ("ballad", "acoustic", "orchestral") and rng.random() < 0.15 else 4
    count = int(round(5 + 35 * rng.beta(1.1, 2.2)))
    bar_s = beats * 60.0 / bpm
    plan = [p for p in G.SECTION_PLAN]
    if rng.random() < 0.4:
        plan = [p for p in plan if p[0] != "bridge"]
    if rng.random() < 0.3:
        plan = plan[1:]
    plan = plan[: int(rng.integers(4, len(plan) + 1))]
    if not any(n == "chorus" for n, _ in plan):
        plan.append(("chorus", 1.0))
    total = rng.uniform(36, 52)
    per = max(2, int(round(total / len(plan) / bar_s / 2)) * 2)
    sections, at = [], 0
    for name, _density in plan:
        bars = per if name not in ("intro", "outro") else max(2, per // 2)
        sections.append((name, at, at + bars))
        at += bars
    density = float(rng.choice([0.8, 1.0, 1.15], p=[0.25, 0.45, 0.3]))
    song = G.Song(seed, style, bpm, beats, sections, bool(rng.random() < 0.5), [], [])
    song.frames = int((sections[-1][2] * bar_s + 1.0) * RATE)
    ctx = context(rng, song, int(rng.integers(55, 66)), style, pool)
    scheme = str(rng.choice(["english", "german", "french", "spanish", "generic", "abbrev", "files"], p=[0.46, 0.1, 0.07, 0.07, 0.12, 0.08, 0.1]))
    used, layers, sib = set(), {}, {}
    real_song = rng.random() < 0.7
    for index, role in enumerate(G._pick_roles(rng, style, count)):
        layer = layers.get(role, 0)
        layers[role] = layer + 1
        name, misleading = G._name(rng, scheme, role, used, index)
        real = bool(real_song and role in REAL_ROLES and rng.random() < 0.8)
        active = G._activity(rng, role, sections, density)
        audio = make_track(ctx, role, real, active, layer, sib, name)
        if audio is None:
            continue
        track = G.Track(name, role, real, active)
        track.audio = audio
        track.misleading = misleading
        song.tracks.append(track)
    return song, ctx, shift, sib, rng


def build(seed: int) -> G.Song:
    """generate.build (balance, ranges, faults) over this module's arrangement."""
    first = G.arrange
    G.arrange = arrange
    try:
        return G.build(seed)
    finally:
        G.arrange = first
