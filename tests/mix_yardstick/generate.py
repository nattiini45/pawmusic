"""Songs with a known good balance and known faults, for judging the mix judgement.

The generator knows what every track is, a reference balance, the range of other
balances that are just as good, and what it broke. It is written on its own
terms: nothing here reads the tables or rules of the code under test.

Faders in a generated song sit at 0 dB; levels are in the audio, so a fader
move by the tool under test is exactly the gain it applies.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
from scipy import signal

import sounds as S
from sounds import RATE

# Loudness of a role against the lead in LU, and how far another good engineer may put it.
LEVEL = {
    "lead_vocal": (0.0, 2.5), "lead": (-2.5, 3.0), "kick": (-4.0, 3.0), "snare": (-6.0, 3.0), "clap": (-9.0, 4.0),
    "toms": (-9.0, 4.0), "hats": (-15.0, 4.5), "ride": (-16.0, 4.5), "crash": (-12.0, 5.0), "shaker": (-18.0, 4.5),
    "tambourine": (-16.0, 4.5), "perc": (-14.0, 4.5), "bass": (-4.5, 3.0), "keys": (-9.0, 3.5), "piano": (-8.0, 3.5),
    "pad": (-12.0, 3.5), "strings": (-10.0, 3.5), "brass": (-8.5, 3.5), "guitar": (-7.5, 3.5), "pluck": (-11.0, 4.0),
    "backing_vocal": (-10.0, 3.5), "woodwind": (-8.5, 3.5), "riser": (-13.0, 5.0), "impact": (-10.0, 5.0),
}

STYLES = {
    # bpm range, roles that are usual (weight), balance shifts
    "pop": ((88, 126), dict(kick=1, snare=1, hats=.9, bass=1, lead_vocal=.9, keys=.7, pad=.5, guitar=.6, backing_vocal=.6, clap=.4, shaker=.3, strings=.2, pluck=.3, crash=.6, riser=.3, impact=.3, piano=.3), {}),
    "rock": ((92, 160), dict(kick=1, snare=1, hats=1, bass=1, lead_vocal=.85, guitar=1, crash=.8, toms=.6, ride=.5, backing_vocal=.5, keys=.25, tambourine=.3, lead=.4), {"guitar": 2.0, "snare": 1.5}),
    "electronic": ((118, 132), dict(kick=1, clap=.8, hats=1, bass=1, pad=.8, pluck=.7, lead=.7, snare=.3, riser=.7, impact=.6, crash=.5, shaker=.5, perc=.4, lead_vocal=.45, keys=.3), {"kick": 2.0, "bass": 1.0, "hats": 2.0}),
    "hiphop": ((72, 98), dict(kick=1, snare=1, hats=1, bass=1, lead_vocal=.95, keys=.6, perc=.4, pad=.3, pluck=.3, backing_vocal=.4, clap=.3, strings=.2, brass=.2), {"kick": 2.5, "bass": 2.0, "keys": -2.0}),
    "ballad": ((62, 84), dict(lead_vocal=.95, piano=1, strings=.7, bass=.8, kick=.6, snare=.5, hats=.4, pad=.5, guitar=.3, backing_vocal=.4, woodwind=.25, ride=.3), {"kick": -3.0, "snare": -3.0, "hats": -2.0, "piano": 2.0}),
    "acoustic": ((76, 118), dict(lead_vocal=.9, guitar=1, shaker=.5, bass=.6, piano=.4, backing_vocal=.5, perc=.4, tambourine=.3, woodwind=.2, strings=.2), {"guitar": 3.0, "bass": -1.0}),
    "orchestral": ((66, 120), dict(strings=1, brass=.8, woodwind=.8, piano=.4, perc=.5, crash=.5, toms=.3, lead=.6, pad=.2), {"strings": 3.0, "brass": 1.0, "woodwind": 1.0}),
    "funk": ((96, 118), dict(kick=1, snare=1, hats=1, bass=1, guitar=.9, keys=.7, brass=.6, lead_vocal=.7, perc=.6, tambourine=.3, clap=.3), {"bass": 1.5, "guitar": 0.5}),
}

LAYERABLE = ("guitar", "backing_vocal", "keys", "pad", "perc", "strings", "brass", "pluck", "bass", "lead", "woodwind", "piano", "shaker", "clap", "snare", "kick", "hats")

NAMES = {
    "english": {"lead_vocal": ["Lead Vocal", "Vocals", "Lead Vox", "Vox", "Singer"], "backing_vocal": ["Backing Vocals", "BV", "Harmony", "Choir", "Vox Double"], "kick": ["Kick", "Kick Drum", "BD"], "snare": ["Snare", "Snr"], "clap": ["Clap", "Claps"], "toms": ["Toms", "Floor Tom"], "hats": ["Hats", "Hi-Hat", "HH"], "ride": ["Ride"], "crash": ["Crash", "Cymbals"], "shaker": ["Shaker"], "tambourine": ["Tambourine", "Tamb"], "perc": ["Perc", "Conga", "Percussion"], "bass": ["Bass", "Sub", "Bassline"], "keys": ["Keys", "EP", "Rhodes"], "piano": ["Piano", "Grand"], "pad": ["Pad", "Atmos"], "strings": ["Strings", "Violins"], "brass": ["Brass", "Horns"], "guitar": ["Guitar", "Gtr", "Acoustic"], "pluck": ["Pluck", "Arp"], "lead": ["Lead", "Synth Lead", "Melody"], "woodwind": ["Flute", "Woodwinds"], "riser": ["Riser", "Sweep"], "impact": ["Impact", "Boom"]},
    "german": {"lead_vocal": ["Gesang", "Stimme", "Hauptstimme"], "backing_vocal": ["Chor", "Zweitstimme"], "kick": ["Bassdrum", "Fusstrommel"], "snare": ["Kleine Trommel", "Snare"], "clap": ["Klatschen"], "toms": ["Toms"], "hats": ["Hihat"], "ride": ["Ride"], "crash": ["Becken"], "shaker": ["Rassel"], "tambourine": ["Schellenkranz"], "perc": ["Schlagwerk"], "bass": ["Bass", "E-Bass"], "keys": ["Tasten"], "piano": ["Klavier", "Fluegel"], "pad": ["Flaeche"], "strings": ["Streicher"], "brass": ["Blaeser"], "guitar": ["Gitarre", "Klampfe"], "pluck": ["Zupfsynth"], "lead": ["Melodie"], "woodwind": ["Floete"], "riser": ["Anstieg"], "impact": ["Einschlag"]},
    "french": {"lead_vocal": ["Voix", "Chant"], "backing_vocal": ["Choeurs"], "kick": ["Grosse Caisse"], "snare": ["Caisse Claire"], "clap": ["Claps"], "toms": ["Toms"], "hats": ["Charley"], "ride": ["Ride"], "crash": ["Cymbale"], "shaker": ["Maracas"], "tambourine": ["Tambourin"], "perc": ["Percus"], "bass": ["Basse"], "keys": ["Claviers"], "piano": ["Piano"], "pad": ["Nappe"], "strings": ["Cordes"], "brass": ["Cuivres"], "guitar": ["Guitare"], "pluck": ["Arpege"], "lead": ["Melodie"], "woodwind": ["Flute"], "riser": ["Montee"], "impact": ["Impact"]},
    "spanish": {"lead_vocal": ["Voz", "Voz Principal"], "backing_vocal": ["Coros"], "kick": ["Bombo"], "snare": ["Caja"], "clap": ["Palmas"], "toms": ["Toms"], "hats": ["Charles"], "ride": ["Ride"], "crash": ["Platillo"], "shaker": ["Maracas"], "tambourine": ["Pandereta"], "perc": ["Percusion"], "bass": ["Bajo"], "keys": ["Teclados"], "piano": ["Piano"], "pad": ["Colchon"], "strings": ["Cuerdas"], "brass": ["Metales"], "guitar": ["Guitarra"], "pluck": ["Punteo"], "lead": ["Melodia"], "woodwind": ["Flauta"], "riser": ["Subida"], "impact": ["Golpe"]},
}

SECTION_PLAN = [("intro", .35), ("verse", .7), ("chorus", 1.0), ("verse", .75), ("chorus", 1.0), ("bridge", .5), ("outro", .4)]
CHORDS = [[0, 4, 7], [5, 9, 12], [7, 11, 14], [9, 12, 16], [2, 5, 9], [4, 7, 11]]


@dataclass
class Track:
    name: str
    role: str
    real: bool
    active: list  # per section
    audio: np.ndarray = None  # (frames, 2) float32, as the tool under test sees it
    ref: np.ndarray = None  # the same track in the reference balance, without faults
    lufs: dict = field(default_factory=dict)  # reference loudness per section index
    tol: float = 3.0


@dataclass
class Song:
    seed: int
    style: str
    bpm: float
    beats: int
    sections: list  # [(name, start_bar, end_bar)]
    give_sections: bool
    tracks: list
    faults: list
    frames: int = 0

    @property
    def bar_s(self) -> float:
        return self.beats * 60.0 / self.bpm

    @property
    def bars(self) -> int:
        return self.sections[-1][2]

    def span(self, index: int) -> tuple:
        _n, a, b = self.sections[index]
        return int(round(a * self.bar_s * RATE)), min(self.frames, int(round(b * self.bar_s * RATE)))


# ---- loudness (BS.1770), kept separate from the code under test ----------


def k_powers(x: np.ndarray) -> np.ndarray:
    """K-weighted mean square per 100 ms, both channels summed."""
    y = signal.lfilter([1.53512485958697, -2.69169618940638, 1.19839281085285], [1.0, -1.69065929318241, 0.73248077421585], np.asarray(x, np.float64), axis=0)
    y = signal.lfilter([1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621], y, axis=0)
    hop = RATE // 10
    n = max(1, len(y) // hop)
    y = np.pad(y, ((0, max(0, n * hop - len(y))), (0, 0)))
    return np.square(y[: n * hop]).reshape(n, hop, -1).mean(axis=1).sum(axis=1)


def gated(p: np.ndarray) -> float | None:
    if len(p) < 4:
        p = np.pad(p, (0, 4 - len(p)))
    blocks = np.convolve(p, np.ones(4) / 4, mode="valid")
    loud = -0.691 + 10 * np.log10(np.maximum(blocks, 1e-12))
    keep = blocks[loud > -70]
    if not len(keep):
        return None
    rel = -0.691 + 10 * np.log10(keep.mean()) - 10
    keep = blocks[(loud > -70) & (loud > rel)]
    return float(-0.691 + 10 * np.log10(keep.mean()))


def lufs(x: np.ndarray) -> float | None:
    return gated(k_powers(x))


# ---- parts ---------------------------------------------------------------


class Canvas:
    def __init__(self, frames: int):
        self.x = np.zeros((frames, 2), dtype=np.float64)

    def add(self, at_s: float, sig: np.ndarray, pan: float = 0.0, gain: float = 1.0) -> None:
        i = int(at_s * RATE)
        if i >= len(self.x) or i < 0:
            return
        sig = np.asarray(sig)
        if sig.ndim == 1:
            a = (pan + 1) * np.pi / 4
            sig = np.stack([sig * np.cos(a), sig * np.sin(a)], 1) * np.sqrt(2)
        n = min(len(sig), len(self.x) - i)
        self.x[i : i + n] += sig[:n] * gain


class Ctx:
    def __init__(self, rng, song: "Song", key: int, progression: list, style: str):
        self.rng, self.song, self.key, self.progression, self.style = rng, song, key, progression, style
        self.beat = 60.0 / song.bpm

    def chord(self, bar: int) -> list:
        return [self.key + s for s in CHORDS[self.progression[(bar // 2) % len(self.progression)]]]

    def bars_of(self, active: list):
        for i, (name, a, b) in enumerate(self.song.sections):
            if active[i]:
                for bar in range(a, b):
                    yield i, name, bar


def _hits(ctx, canvas, active, steps, make, pan=0.0, velocity=0.12):
    """make(velocity_index) -> sound; steps in beats within a bar."""
    for _i, _name, bar in ctx.bars_of(active):
        t0 = bar * ctx.song.bar_s
        for step in steps:
            if step < ctx.song.beats:
                canvas.add(t0 + step * ctx.beat, make(), pan, float(1 + ctx.rng.uniform(-velocity, velocity)))


def part_kick(ctx, c, active, real, _n):
    rng = ctx.rng
    f0, decay, click = rng.uniform(44, 62), rng.uniform(.09, .22), rng.uniform(.1, .45)
    patterns = [[0, 1, 2, 3], [0, 2], [0, 2, 2.5], [0, .75, 2, 2.5], [0, 1.5, 2]]
    pat = patterns[0] if ctx.style == "electronic" else patterns[int(rng.integers(1, 5))]

    def make():
        if real:
            return S.hit("kick", rng)
        n = int(.38 * RATE)
        t = S.seconds(n)
        body = S.sine(f0 + 115 * np.exp(-t / .028), n) * np.exp(-t / decay)
        return (body + S.hp(rng.standard_normal(n), 2200) * np.exp(-t / .004) * click) * S.env(n, .001, .02)

    _hits(ctx, c, active, pat, make)


def part_snare(ctx, c, active, real, _n):
    rng = ctx.rng
    tone, decay = rng.uniform(150, 235), rng.uniform(.05, .11)

    def make():
        if real:
            return S.hit("snare", rng)
        n = int(.28 * RATE)
        t = S.seconds(n)
        return (S.sine(tone, n) * np.exp(-t / .05) * .6 + S.bp(rng.standard_normal(n), 800, 8000) * np.exp(-t / decay) * .8) * S.env(n, .001, .02)

    _hits(ctx, c, active, [1, 3] if ctx.song.beats == 4 else [2], make)


def part_clap(ctx, c, active, _real, _n):
    rng = ctx.rng

    def make():
        n = int(.3 * RATE)
        t = S.seconds(n)
        out = np.zeros(n)
        for off in (0, .011, .024):
            j = int(off * RATE)
            out[j:] += rng.standard_normal(n - j) * np.exp(-t[: n - j] / (.012 if off < .02 else .1))
        return S.bp(out, 850, 5500) * S.env(n, .001, .02)

    _hits(ctx, c, active, [1, 3] if ctx.song.beats == 4 else [1, 2], make, rng.uniform(-.15, .15))


def part_toms(ctx, c, active, _real, _n):
    rng = ctx.rng
    for _i, _name, bar in ctx.bars_of(active):
        if bar % 2 == 0:
            continue
        for k, step in enumerate((2.0, 2.5, 3.0, 3.5)):
            n = int(.4 * RATE)
            t = S.seconds(n)
            f = (190 - 28 * k) * (1 + .4 * np.exp(-t / .03))
            x = S.sine(f, n) * np.exp(-t / .13) + S.bp(rng.standard_normal(n), 300, 3000) * np.exp(-t / .02) * .3
            c.add(bar * ctx.song.bar_s + step * ctx.beat, x * S.env(n, .001, .03), -.5 + .33 * k)


def _noise_hit(rng, lo, decay, n):
    t = S.seconds(n)
    return S.hp(rng.standard_normal(n), lo, 4) * np.exp(-t / decay) * S.env(n, .001, .01)


def part_hats(ctx, c, active, _real, _n):
    rng = ctx.rng
    lo, div, pan = rng.uniform(6200, 9000), int(rng.choice([2, 4])), rng.uniform(-.4, .4)
    for _i, name, bar in ctx.bars_of(active):
        for i in range(ctx.song.beats * div):
            open_ = div == 2 and i % 2 == 1 and name == "chorus"
            x = _noise_hit(rng, lo, .12 if open_ else .024, int((.25 if open_ else .07) * RATE))
            c.add(bar * ctx.song.bar_s + i * ctx.beat / div, x, pan, 1.0 if i % div == 0 else .65)


def part_ride(ctx, c, active, _real, _n):
    rng = ctx.rng
    partials = rng.uniform(380, 520) * np.array([1.0, 1.47, 1.79, 2.32, 2.94, 3.71])
    n = int(.7 * RATE)
    t = S.seconds(n)
    metal = sum(np.sign(np.sin(2 * np.pi * f * t + rng.random() * 6)) for f in partials)
    x = S.hp(metal + rng.standard_normal(n) * 2, 3500, 3) * (np.exp(-t / .22) + .5 * np.exp(-t / .01)) * S.env(n, .001, .05)
    _hits(ctx, c, active, list(range(ctx.song.beats)), lambda: x, .35)


def part_crash(ctx, c, active, real, _n):
    rng = ctx.rng
    for i, (_name, a, _b) in enumerate(ctx.song.sections):
        if not active[i]:
            continue
        if real:
            c.add(a * ctx.song.bar_s, S.hit("cymbal", rng), .2)
        else:
            n = int(2.2 * RATE)
            t = S.seconds(n)
            x = np.stack([S.hp(rng.standard_normal(n), 3200) * np.exp(-t / .65) for _ in range(2)], 1)
            c.add(a * ctx.song.bar_s, x * S.env(n, .002, .1)[:, None])


def part_shaker(ctx, c, active, _real, _n):
    rng = ctx.rng
    lo, pan = rng.uniform(3800, 5200), rng.uniform(-.6, .6)
    for _i, _name, bar in ctx.bars_of(active):
        for i in range(ctx.song.beats * 4):
            n = int(.08 * RATE)
            x = S.bp(rng.standard_normal(n), lo, lo * 2.1) * S.env(n, .02, .04)
            c.add(bar * ctx.song.bar_s + i * ctx.beat / 4, x, pan, 1.0 if i % 4 == 2 else .55)


def part_tambourine(ctx, c, active, real, _n):
    rng = ctx.rng

    def make():
        if real:
            return S.hit("tambourine", rng)[: int(.3 * RATE)]
        n = int(.18 * RATE)
        t = S.seconds(n)
        return S.hp(rng.standard_normal(n), 6500, 3) * (1 + np.sin(2 * np.pi * 37 * t)) * np.exp(-t / .05) * S.env(n, .001, .02)

    _hits(ctx, c, active, [1, 3, 3.5], make, -.3)


def part_perc(ctx, c, active, real, layer):
    rng = ctx.rng
    steps = sorted(rng.choice(np.arange(0, 4, .25), size=int(rng.integers(3, 7)), replace=False).tolist())
    base = rng.uniform(170, 420)
    pan = rng.uniform(-.7, .7)

    def make():
        if real:
            return S.hit("conga", rng)
        n = int(.2 * RATE)
        t = S.seconds(n)
        return (S.sine(base * (1 + .15 * np.exp(-t / .02)), n) * np.exp(-t / .06) + S.bp(rng.standard_normal(n), 700, 2600) * np.exp(-t / .01) * .3) * S.env(n, .002, .02)

    _hits(ctx, c, active, steps, make, pan)


def part_bass(ctx, c, active, _real, layer):
    rng = ctx.rng
    kind = rng.choice(["sub", "saw", "picked"], p=[.25, .45, .3])
    cutoff = rng.uniform(350, 1100)
    patterns = [[0, 1, 2, 3], [0, .5, 1.5, 2, 3, 3.5], [.5, 1.5, 2.5, 3.5], [0, 2], [0, .75, 1.5, 2, 2.75]]
    pat = patterns[int(rng.integers(len(patterns)))]
    length = rng.uniform(.5, .95)
    for _i, _name, bar in ctx.bars_of(active):
        root = ctx.chord(bar)[0] - 24
        root = root if root >= 28 else root + 12
        for k, step in enumerate(pat):
            if step >= ctx.song.beats:
                continue
            following = next((s for s in pat[k + 1 :]), ctx.song.beats)
            n = max(2400, int((following - step) * ctx.beat * length * RATE))
            t = S.seconds(n)
            f = S.mtof(root + (12 if rng.random() < .08 else 0))
            if kind == "sub":
                x = S.sine(f, n) + .12 * S.sine(2 * f, n)
            elif kind == "saw":
                x = S.lp(S.saw(f, n), cutoff) * .7 + S.sine(f, n) * .7
            else:
                x = S.lp(S.saw(f, n), cutoff * 2) * np.exp(-t / .25) + S.sine(f, n) * np.exp(-t / .5) * .8
            c.add(bar * ctx.song.bar_s + step * ctx.beat, x * S.env(n, .008, .04))


def part_keys(ctx, c, active, _real, layer):
    rng = ctx.rng
    index = rng.uniform(.6, 2.2)
    patterns = [[0, 1.5, 2.5], [0, 2], [.5, 1.5, 2.5, 3.5], [0, .75, 1.5, 2.5, 3.25]]
    pat = patterns[int(rng.integers(len(patterns)))]
    for _i, _name, bar in ctx.bars_of(active):
        for step in pat:
            if step >= ctx.song.beats:
                continue
            n = int(min(.9, ctx.beat * rng.uniform(.5, 1.2)) * RATE)
            t = S.seconds(n)
            for k, m in enumerate(ctx.chord(bar)):
                f = S.mtof(m + (12 if layer else 0))
                v = np.sin(2 * np.pi * f * t + index * np.exp(-t / .15) * np.sin(2 * np.pi * f * t))
                c.add(bar * ctx.song.bar_s + step * ctx.beat, v * np.exp(-t / .35) * S.env(n, .004, .05), (k - 1) * .45)


def part_piano(ctx, c, active, real, layer):
    rng = ctx.rng
    broken = rng.random() < .5
    for _i, _name, bar in ctx.bars_of(active):
        chord = ctx.chord(bar)
        steps = np.arange(0, ctx.song.beats, .5 if broken else 1)
        for k, step in enumerate(steps):
            notes = [chord[k % 3]] if broken else chord + ([chord[0] - 12] if k == 0 else [])
            for j, m in enumerate(notes):
                d = min(1.6, ctx.beat * (1.4 if broken else 1.0))
                if real:
                    x = S.played("piano", m, d, rng)
                else:
                    n = int(d * RATE)
                    t = S.seconds(n)
                    f = S.mtof(m)
                    x = sum(S.sine(f * h * (1 + .0004 * h * h), n) / h ** 1.4 * np.exp(-t * h / 1.2) for h in range(1, 9) if f * h < 12000) * S.env(n, .003, .08)
                c.add(bar * ctx.song.bar_s + step * ctx.beat, x, (j - 1) * .25)


def part_pad(ctx, c, active, _real, layer):
    rng = ctx.rng
    cutoff, attack, det = rng.uniform(900, 4200), rng.uniform(.1, .6), rng.uniform(.003, .009)
    for _i, _name, bar in ctx.bars_of(active):
        if bar % 2 and active[_i] and bar - 1 >= ctx.song.sections[_i][1]:
            continue
        length = 2 if bar + 1 < ctx.song.sections[_i][2] else 1
        n = int((length * ctx.song.bar_s + .25) * RATE)
        x = np.zeros((n, 2))
        for m in ctx.chord(bar):
            f = S.mtof(m + (12 if layer else 0))
            for ch, d in ((0, -det), (1, det)):
                x[:, ch] += S.saw(f * (1 + d), n, rng.random()) + S.saw(f * (1 - d * 1.7), n, rng.random())
        c.add(bar * ctx.song.bar_s, S.lp(x, cutoff) * S.env(n, attack, .3)[:, None])


def part_strings(ctx, c, active, real, layer):
    rng = ctx.rng
    for _i, _name, bar in ctx.bars_of(active):
        chord = ctx.chord(bar)
        voices = [(chord[0] - 12, "cellos", .35), (chord[1] + 12 * (layer % 2), "violins", -.4), (chord[2], "violins", -.2)]
        n = int((ctx.song.bar_s + .2) * RATE)
        for m, section, pan in voices:
            if real:
                x = S.played(section, m, ctx.song.bar_s + .2, rng)
            else:
                t = S.seconds(n)
                f = S.mtof(m) * (1 + .006 * np.sin(2 * np.pi * rng.uniform(4.5, 6) * t))
                x = S.bp(S.saw(f, n, rng.random()) + S.saw(f * 1.004, n, rng.random()), 180, 6000)
                x *= S.env(n, .18, .2)
            c.add(bar * ctx.song.bar_s, x, pan)


def part_brass(ctx, c, active, real, layer):
    rng = ctx.rng
    stabs = rng.random() < .5
    for _i, _name, bar in ctx.bars_of(active):
        chord = ctx.chord(bar)
        for step, d in ([(0, .4), (1.5, .3), (2.5, .6)] if stabs else [(0, ctx.song.beats * .9)]):
            for j, m in enumerate(chord):
                d_s = d * ctx.beat
                if real:
                    x = S.played("trumpet" if j == 2 else "horn", m, d_s, rng)
                else:
                    n = int(d_s * RATE)
                    t = S.seconds(n)
                    x = S.lp(S.saw(S.mtof(m), n, rng.random()), 2600) * (1 - .5 * np.exp(-t / .04)) * S.env(n, .04, .08)
                c.add(bar * ctx.song.bar_s + step * ctx.beat, x, (j - 1) * .35)


def part_woodwind(ctx, c, active, real, layer):
    rng = ctx.rng
    for _i, _name, bar in ctx.bars_of(active):
        chord = ctx.chord(bar)
        for step, d, m in ((0, 1.5, chord[2] + 12), (1.5, .5, chord[1] + 12), (2, min(2, ctx.song.beats - 2), chord[0] + 12)):
            if step >= ctx.song.beats or d <= 0:
                continue
            x = S.played("flute", m, d * ctx.beat, rng) if real else (S.sine(S.mtof(m), int(d * ctx.beat * RATE)) + .2 * S.sine(2 * S.mtof(m), int(d * ctx.beat * RATE))) * S.env(int(d * ctx.beat * RATE), .05, .08)
            c.add(bar * ctx.song.bar_s + step * ctx.beat, x, -.25)


def part_guitar(ctx, c, active, real, layer):
    rng = ctx.rng
    pan = rng.uniform(.25, .7) * (1 if layer % 2 == 0 else -1)
    if real:
        pool = S.files("guitar")
        src = S.read(pool[int(rng.integers(len(pool)))]).astype(np.float64)
        offset = 0
        for i, (_name, a, b) in enumerate(ctx.song.sections):
            if not active[i]:
                continue
            n = int((b - a) * ctx.song.bar_s * RATE)
            piece = np.take(src, np.arange(offset, offset + n), mode="wrap")
            offset += n
            c.add(a * ctx.song.bar_s, piece * S.env(n, .005, .05), pan * .5)
        return
    driven = rng.random() < .5
    for _i, _name, bar in ctx.bars_of(active):
        chord = ctx.chord(bar)
        for step in ([0, .5, 1, 1.5, 2, 2.5, 3, 3.5] if driven else [0, 1, 1.5, 2.5, 3]):
            if step >= ctx.song.beats:
                continue
            n = int(ctx.beat * .55 * RATE)
            out = np.zeros(n)
            for m in ([chord[0] - 12, chord[0] - 5, chord[0]] if driven else [chord[0] - 12, chord[1], chord[2], chord[0] + 12]):
                period = int(RATE / S.mtof(m))
                burst = rng.uniform(-1, 1, period)
                a_coeff = np.zeros(period + 2)
                a_coeff[0], a_coeff[period], a_coeff[period + 1] = 1, -.498, -.498
                out += signal.lfilter([1.0], a_coeff, np.concatenate([burst, np.zeros(n - period)]))
            if driven:
                out = S.lp(np.tanh(out * 2.5), 4500)
            c.add(bar * ctx.song.bar_s + step * ctx.beat, out * S.env(n, .002, .03), pan)


def part_pluck(ctx, c, active, _real, layer):
    rng = ctx.rng
    cutoff, decay = rng.uniform(2200, 6500), rng.uniform(.05, .14)
    seq = rng.integers(0, 3, 8)
    for _i, _name, bar in ctx.bars_of(active):
        for i in range(ctx.song.beats * 2):
            n = int(.25 * RATE)
            t = S.seconds(n)
            f = S.mtof(ctx.chord(bar)[seq[i % 8]] + 12 * (1 + layer % 2))
            c.add(bar * ctx.song.bar_s + i * ctx.beat / 2, S.lp(S.saw(f, n), cutoff) * np.exp(-t / decay) * S.env(n, .002, .02), -.45 if i % 2 == 0 else .45)


def part_lead(ctx, c, active, _real, layer):
    rng = ctx.rng
    scale = [0, 2, 4, 7, 9, 12, 14, 16]
    wave, cutoff = rng.choice(["saw", "square"]), rng.uniform(1800, 7000)
    for _i, _name, bar in ctx.bars_of(active):
        step = 0.0
        while step < ctx.song.beats - .25:
            d = float(rng.choice([.5, .75, 1, 1.5]))
            d = min(d, ctx.song.beats - step)
            m = ctx.key + 12 + scale[int(rng.integers(len(scale)))]
            n = int(d * ctx.beat * .95 * RATE)
            t = S.seconds(n)
            f = S.mtof(m) * (1 + .006 * np.sin(2 * np.pi * 5.5 * t) * np.clip((t - .15) / .2, 0, 1))
            x = S.saw(f, n)
            if wave == "square":
                x = x - S.saw(f, n, .5)
            c.add(bar * ctx.song.bar_s + step * ctx.beat, S.lp(x, cutoff) * S.env(n, .01, .06))
            step += d


FORMANTS = ([(730, 90, 1), (1090, 110, .6), (2440, 160, .25)], [(530, 80, 1), (1840, 130, .5), (2480, 160, .2)],
            [(570, 80, 1), (840, 90, .6), (2410, 160, .1)], [(300, 70, 1), (2250, 150, .4), (3000, 200, .15)])


def _sung(rng, midi, n, vowel) -> np.ndarray:
    t = S.seconds(n)
    f = S.mtof(midi) * (1 + .009 * np.sin(2 * np.pi * rng.uniform(4.8, 6) * t) * np.clip((t - .15) / .2, 0, 1))
    src = S.saw(f, n, rng.random()) + rng.standard_normal(n) * .02
    y = np.zeros(n)
    for fc, bw, g in FORMANTS[vowel]:
        b, a = signal.iirpeak(fc, fc / bw, fs=RATE)
        y += signal.lfilter(b, a, src) * g
    return (y + S.lp(src, 900) * .15) * S.env(n, .035, .09)


def part_voice(ctx, c, active, real, layer, backing=False, sibilants=None):
    """Phrases with rests between; consonant bursts are added at phrase starts and within."""
    rng = ctx.rng
    scale = [0, 2, 4, 5, 7, 9, 11, 12]
    low = ctx.key + (0 if rng.random() < .5 else -12) + (0 if not backing else 7)
    pool = S.files("voice") if real else ()
    singer = None
    if real:
        singers = sorted({p.split("/FULL/")[-1].split("/")[0] for p in pool})
        singer = singers[int(rng.integers(len(singers)))]
        pool = [p for p in pool if f"/{singer}/" in p]
    pan = 0.0 if not backing else rng.uniform(.3, .8) * (1 if layer % 2 == 0 else -1)
    for i, (_name, a, b) in enumerate(ctx.song.sections):
        if not active[i]:
            continue
        at, end = a * ctx.song.bar_s + rng.uniform(0, .3), b * ctx.song.bar_s
        while at < end - .8:
            length = min(end - at - .1, rng.uniform(1.4, 3.6))
            n = int(length * RATE)
            if real:
                src = S.read(pool[int(rng.integers(len(pool)))])
                # Skip the silence a take starts with.
                start = int(np.argmax(np.abs(src) > .08))
                piece = np.take(src, np.arange(start, start + n), mode="wrap").astype(np.float64)
                piece *= S.env(n, .02, .12)
                piece /= max(np.sqrt(np.mean(piece ** 2)), 1e-4) * 8
            else:
                piece = np.zeros(n)
                pos = 0
                while pos < n - 4800:
                    d = min(n - pos, int(rng.choice([.3, .45, .6, .9]) * RATE))
                    piece[pos : pos + d] += _sung(rng, low + scale[int(rng.integers(8))], d, int(rng.integers(4)))
                    pos += d
                piece /= max(np.sqrt(np.mean(piece ** 2)), 1e-4) * 8
            c.add(at, piece, pan)
            for k in range(int(length / rng.uniform(.8, 1.4)) + 1):
                when = at + (0 if k == 0 else rng.uniform(.3, max(.35, length - .2)))
                m = int(rng.uniform(.06, .12) * RATE)
                burst = S.bp(rng.standard_normal(m), rng.uniform(4800, 6000), rng.uniform(8500, 11000), 4) * S.env(m, .008, .025)
                burst *= (np.sqrt(np.mean(piece ** 2)) * 10 ** (rng.uniform(-13, -8) / 20)) / max(np.sqrt(np.mean(burst ** 2)), 1e-9)
                c.add(when, burst, pan)
                if sibilants is not None:
                    sibilants.append((when, burst, pan))
            at += length + rng.uniform(.25, 1.1)


def part_riser(ctx, c, active, _real, _n):
    rng = ctx.rng
    for i, (name, a, _b) in enumerate(ctx.song.sections):
        if not active[i] or a == 0:
            continue
        n = int(ctx.song.bar_s * RATE)
        t = S.seconds(n)
        x, y = rng.standard_normal(n), np.zeros(n)
        for j in range(0, n, 4096):
            fr = j / n
            y[j : j + 4096] = S.bp(x[j : j + 4096], 400 + 5000 * fr, 900 + 9000 * fr)
        c.add((a - 1) * ctx.song.bar_s, y * (t / t[-1]) ** 2 * S.env(n, .01, .01))


def part_impact(ctx, c, active, _real, _n):
    rng = ctx.rng
    for i, (_name, a, _b) in enumerate(ctx.song.sections):
        if not active[i]:
            continue
        n = int(1.4 * RATE)
        t = S.seconds(n)
        x = S.sine(40 + 85 * np.exp(-t / .08), n) * np.exp(-t / .35) + S.lp(rng.standard_normal(n), 900) * np.exp(-t / .2) * .6
        c.add(a * ctx.song.bar_s, x * S.env(n, .002, .1))


PARTS = {
    "kick": part_kick, "snare": part_snare, "clap": part_clap, "toms": part_toms, "hats": part_hats, "ride": part_ride,
    "crash": part_crash, "shaker": part_shaker, "tambourine": part_tambourine, "perc": part_perc, "bass": part_bass,
    "keys": part_keys, "piano": part_piano, "pad": part_pad, "strings": part_strings, "brass": part_brass,
    "woodwind": part_woodwind, "guitar": part_guitar, "pluck": part_pluck, "lead": part_lead, "riser": part_riser, "impact": part_impact,
}
HAS_RECORDING = {"kick", "snare", "crash", "tambourine", "perc", "piano", "strings", "brass", "woodwind", "guitar", "lead_vocal", "backing_vocal"}


def _activity(rng, role: str, sections: list, density: float) -> list:
    out = []
    for name, _a, _b in sections:
        full = {"intro": .35, "verse": .75, "chorus": 1.0, "bridge": .55, "outro": .45}[name]
        p = full
        if role in ("lead_vocal",):
            p = 0 if name in ("intro", "outro") else (.9 if name != "bridge" else .6)
        elif role == "backing_vocal":
            p = {"chorus": .95, "verse": .2, "bridge": .5, "intro": 0, "outro": .2}[name]
        elif role in ("crash", "impact"):
            p = 1.0 if name in ("chorus",) else .2
        elif role == "riser":
            p = .9 if name == "chorus" else 0
        elif role in ("kick", "snare", "bass", "hats"):
            p = {"intro": .3, "verse": .95, "chorus": 1.0, "bridge": .6, "outro": .6}[name]
        out.append(bool(rng.random() < p * density))
    if not any(out):
        chorus = [i for i, (n, _a, _b) in enumerate(sections) if n == "chorus"]
        out[chorus[0] if chorus else 0] = True
    if role == "lead_vocal":
        for i, (n, _a, _b) in enumerate(sections):
            if n == "chorus":
                out[i] = True
        verses = [i for i, (n, _a, _b) in enumerate(sections) if n == "verse"]
        if verses:
            out[verses[0]] = True
    return out


def _pick_roles(rng, style: str, count: int) -> list:
    _bpm, usual, _shift = STYLES[style]
    missing = set()
    if rng.random() < .15:
        missing |= {"lead_vocal", "backing_vocal"}
    if rng.random() < .08:
        missing |= {"kick", "snare", "hats", "clap", "toms", "ride"}
    if rng.random() < .08:
        missing |= {"bass"}
    core = [r for r, p in usual.items() if r not in missing and rng.random() < p]
    rng.shuffle(core)
    if "lead_vocal" not in core and not {"lead", "woodwind"} & set(core):
        core.insert(0, "lead")
    front = [r for r in ("lead_vocal", "lead") if r in core]
    core = front[:1] + [r for r in core if r not in front[:1]]
    roles = core[:count]
    extras = [r for r in LAYERABLE if r not in missing]
    weights = np.array([1.0 if r in usual else .15 for r in extras])
    weights[[i for i, r in enumerate(extras) if r in ("kick", "snare", "hats", "bass")]] *= .25
    while len(roles) < count:
        rest = [r for r in usual if r not in roles and r not in missing]
        if rest and rng.random() < .5:
            roles.append(rest[int(rng.integers(len(rest)))])
        else:
            roles.append(str(rng.choice(extras, p=weights / weights.sum())))
    return roles


def _name(rng, scheme: str, role: str, used: set, index: int) -> tuple:
    misleading = rng.random() < .05
    if scheme == "generic":
        name = f"{rng.choice(['Audio', 'Track', 'Spur'])} {index + 1:02d}"
    else:
        table = NAMES["english" if scheme in ("abbrev", "files") else scheme]
        shown = role
        if misleading:
            shown = str(rng.choice([r for r in ("kick", "bass", "lead_vocal", "pad", "hats", "guitar", "snare", "strings") if r != role]))
        options = table[shown]
        name = options[int(rng.integers(len(options)))]
        if scheme == "files":
            name = f"{index + 1:02d}_{name.replace(' ', '')}_{rng.choice(['final', 'v2', 'bounce', 'print'])}"
    base, k = name, 2
    while name.lower() in used:
        name, k = f"{base} {k}", k + 1
    used.add(name.lower())
    return name, misleading and scheme != "generic"


def arrange(seed: int) -> tuple:
    """The song's plan and its dry tracks, before any balance."""
    rng = np.random.default_rng(seed)
    style = str(rng.choice(list(STYLES), p=[.2, .15, .17, .13, .1, .09, .07, .09]))
    (lo, hi), _usual, shift = STYLES[style]
    bpm = float(int(rng.uniform(lo, hi)))
    beats = 3 if style in ("ballad", "acoustic", "orchestral") and rng.random() < .15 else 4
    count = int(round(5 + 35 * rng.beta(1.1, 2.2)))
    bar_s = beats * 60.0 / bpm
    plan = [p for p in SECTION_PLAN]
    if rng.random() < .4:
        plan = [p for p in plan if p[0] != "bridge"]
    if rng.random() < .3:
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
    density = float(rng.choice([.8, 1.0, 1.15], p=[.25, .45, .3]))
    song = Song(seed, style, bpm, beats, sections, bool(rng.random() < .5), [], [])
    song.frames = int((sections[-1][2] * bar_s + 1.0) * RATE)
    key = int(rng.integers(55, 66))
    progression = rng.permutation(len(CHORDS))[: int(rng.integers(2, 5))].tolist()
    ctx = Ctx(rng, song, key, progression, style)
    scheme = str(rng.choice(["english", "german", "french", "spanish", "generic", "abbrev", "files"], p=[.46, .1, .07, .07, .12, .08, .1]))
    used, layers, sib = set(), {}, {}
    roles = _pick_roles(rng, style, count)
    real_song = rng.random() < .65
    for index, role in enumerate(roles):
        layer = layers.get(role, 0)
        layers[role] = layer + 1
        name, misleading = _name(rng, scheme, role, used, index)
        real = bool(real_song and role in HAS_RECORDING and rng.random() < .75)
        active = _activity(rng, role, sections, density)
        canvas = Canvas(song.frames)
        if role in ("lead_vocal", "backing_vocal"):
            bursts = []
            part_voice(ctx, canvas, active, real, layer, role == "backing_vocal", bursts)
            sib[name] = bursts
        else:
            PARTS[role](ctx, canvas, active, real, layer)
        if not np.any(canvas.x):
            continue
        track = Track(name, role, real, active)
        track.audio = canvas.x
        track.misleading = misleading
        song.tracks.append(track)
    return song, ctx, shift, sib, rng


# ---- balance, the acceptable range, and faults ---------------------------

BANDS = 1000.0 * 2 ** (np.arange(-16, 13) / 3)


def thirds(x: np.ndarray) -> np.ndarray:
    """Third-octave levels in dB of the sounding part of a track."""
    mono = np.asarray(x, np.float64).mean(axis=1)
    hop = RATE // 10
    n = len(mono) // hop
    frames = mono[: n * hop].reshape(n, hop)
    rms = np.sqrt(np.mean(frames ** 2, axis=1))
    on = rms > rms.max() * 10 ** (-30 / 20) if n else np.zeros(0, bool)
    mono = frames[on].reshape(-1) if on.any() else mono
    if len(mono) < 16384:
        mono = np.pad(mono, (0, 16384 - len(mono)))
    f, p = signal.welch(mono, RATE, nperseg=16384, noverlap=8192)
    edges = np.searchsorted(f, [BANDS * 2 ** (-1 / 6), BANDS * 2 ** (1 / 6)])
    return np.array([10 * np.log10(p[a:max(b, a + 1)].sum() * (f[1] - f[0]) + 1e-14) for a, b in edges.T])


def peaking(x, f0, gain_db, q):
    a = 10 ** (gain_db / 40)
    w = 2 * np.pi * f0 / RATE
    alpha, c = np.sin(w) / (2 * q), np.cos(w)
    b = np.array([1 + alpha * a, -2 * c, 1 - alpha * a])
    d = np.array([1 + alpha / a, -2 * c, 1 - alpha / a])
    return signal.lfilter(b / d[0], d / d[0], x, axis=0)


def lowshelf(x, f0, gain_db):
    a = 10 ** (gain_db / 40)
    w = 2 * np.pi * f0 / RATE
    alpha, c = np.sin(w) / 2 * np.sqrt(2), np.cos(w)
    k = 2 * np.sqrt(a) * alpha
    b = a * np.array([(a + 1) - (a - 1) * c + k, 2 * ((a - 1) - (a + 1) * c), (a + 1) - (a - 1) * c - k])
    d = np.array([(a + 1) + (a - 1) * c + k, -2 * ((a - 1) + (a + 1) * c), (a + 1) + (a - 1) * c - k])
    return signal.lfilter(b / d[0], d / d[0], x, axis=0)


def pump(song: Song, depth_db: float, tau: float) -> np.ndarray:
    beat = 60.0 / song.bpm
    t = np.arange(song.frames) / RATE
    since = np.mod(t, beat)
    g = 1 - (1 - 10 ** (-depth_db / 20)) * np.exp(-since / tau)
    # A short fall so the dip itself does not click.
    fall = np.clip((beat - since) / .006, 0, 1)
    return (g * fall + (1 - fall) * (10 ** (-depth_db / 20)))[:, None]


def section_curve(song: Song, gains_db: list) -> np.ndarray:
    """One gain per section as a smooth curve over the song."""
    out = np.full(song.frames, gains_db[-1], dtype=np.float64)
    for i in range(len(song.sections)):
        a, b = song.span(i)
        out[a:b] = gains_db[i]
    ramp = int(.04 * RATE)
    total = np.concatenate([[0.0], np.cumsum(np.pad(out, (ramp // 2, ramp - ramp // 2), mode="edge"))])
    out = (total[ramp:] - total[:-ramp])[: song.frames] / ramp
    return (10 ** (out / 20))[:, None]


def section_lufs(song: Song, x: np.ndarray, track: Track) -> dict:
    out = {}
    powers = k_powers(x)
    hop = RATE // 10
    for i in range(len(song.sections)):
        if not track.active[i]:
            continue
        a, b = song.span(i)
        value = gated(powers[a // hop : b // hop])
        if value is not None and value > -60:
            out[i] = value
    return out


def low_side(x: np.ndarray) -> float:
    y = S.lp(np.asarray(x, np.float64), 150, 4)
    mid, side = y.mean(axis=1), (y[:, 0] - y[:, 1]) / 2
    return float(10 * np.log10((np.mean(side ** 2) + 1e-15) / (np.mean(mid ** 2) + 1e-15)))


def _energy_near(bands: np.ndarray, lo: float, hi: float, within: float) -> list:
    return [float(hz) for hz, v in zip(BANDS, bands) if lo <= hz <= hi and v > bands.max() - within]


def build(seed: int, clean: bool | None = None) -> Song:
    song, ctx, shift, sib, rng = arrange(seed)
    tracks = song.tracks
    hop = RATE // 10
    anchor = -18.0
    counts, jitter = {}, {}
    for t in tracks:
        counts[t.role] = counts.get(t.role, 0) + 1
    # An electronic or hip-hop song may pump a little on purpose.
    if song.style in ("electronic", "hiphop", "funk") and rng.random() < .4:
        depth, tau = rng.uniform(2, 3.5), rng.uniform(.08, .16)
        for t in tracks:
            if t.role in ("pad", "bass", "keys") and rng.random() < .7:
                t.audio = t.audio * pump(song, depth, tau)
    gains = []
    for t in tracks:
        mean, tol = LEVEL[t.role]
        jitter.setdefault(t.role, rng.normal(0, 1.2))
        t.tol = tol
        active = np.zeros(song.frames, bool)
        for i, on in enumerate(t.active):
            if on:
                a, b = song.span(i)
                active[a:b] = True
        value = gated(k_powers(t.audio)) if t.role not in ("riser", "crash", "impact") else None
        if value is None:
            value = gated(k_powers(t.audio))
        target = anchor + mean + shift.get(t.role, 0.0) + jitter[t.role] + rng.normal(0, .6) - 7 * np.log10(counts[t.role])
        gains.append(target - value)
    # The voice (or the lead) is ridden a little so it holds its place in loud sections.
    front = [k for k, t in enumerate(tracks) if t.role == "lead_vocal"] or [k for k, t in enumerate(tracks) if t.role == "lead"][:1]
    powers = [k_powers(t.audio) * 10 ** (g / 10) for t, g in zip(tracks, gains)]
    rest = []
    for i in range(len(song.sections)):
        a, b = song.span(i)
        total = sum(p[a // hop : b // hop] for k, p in enumerate(powers) if k not in front)
        rest.append(gated(total) if len(tracks) > len(front) else None)
    known = [r for r in rest if r is not None]
    mean_rest = float(np.mean(known)) if known else 0.0
    ride = [float(np.clip(.7 * (r - mean_rest), -3, 4)) if r is not None else 0.0 for r in rest]
    for k, t in enumerate(tracks):
        curve = section_curve(song, [gains[k] + (ride[i] if k in front else 0.0) for i in range(len(song.sections))])
        t.ref = (t.audio * curve).astype(np.float32)
        t.gain_curve = curve
        t.lufs = section_lufs(song, t.ref, t)
        t.ref_bands = thirds(t.ref)
        t.ref_low_side = low_side(t.ref)
    song.tracks = tracks = [t for t in tracks if t.lufs]

    # Another engineer's balance, just as good.
    offsets, per_role = {}, {}
    for t in tracks:
        per_role.setdefault(t.role, rng.uniform(-.7, .7))
        offsets[t.name] = float(np.clip((per_role[t.role] + rng.uniform(-.25, .25)) * t.tol, -.9 * t.tol, .9 * t.tol))
        t.audio = (t.ref * 10 ** (offsets[t.name] / 20)).astype(np.float32)

    if clean is None:
        clean = bool(rng.random() < .3)
    song.faults = []
    if not clean:
        _plant(song, rng, sib, offsets)

    peak = float(np.max(np.abs(sum(t.audio.astype(np.float64) for t in tracks))))
    lower = min(0.0, 20 * np.log10(10 ** (-1.5 / 20) / max(peak, 1e-9)))
    g = 10 ** (lower / 20)
    for t in tracks:
        t.audio = (t.audio * g).astype(np.float32)
        t.lufs = {i: v + lower for i, v in t.lufs.items()}
        t.ref_bands = t.ref_bands + lower
        t.ref = None
        t.gain_curve = None
    return song


def _plant(song: Song, rng, sib: dict, offsets: dict) -> None:
    tracks = song.tracks
    used: set = set()
    wanted = int(rng.choice([1, 2, 3, 4, 5], p=[.2, .28, .26, .16, .1]))
    kinds = ["level", "section", "masking", "resonance", "harsh", "sibilance", "wide_low", "pumping"]
    weight = np.array([.34, .14, .08, .14, .09, .07, .07, .07])
    voice = [t for t in tracks if t.role == "lead_vocal"]
    lead = voice or [t for t in tracks if t.role == "lead"]

    def pick(pool):
        pool = [t for t in pool if t.name not in used]
        return pool[int(rng.integers(len(pool)))] if pool else None

    attempts = 0
    while len(song.faults) < wanted and attempts < 60:
        attempts += 1
        kind = str(rng.choice(kinds, p=weight / weight.sum()))
        if kind == "level":
            t = pick(tracks)
            if t is None:
                continue
            sign = 1 if rng.random() < .5 else -1
            off = sign * (t.tol + rng.uniform(4, 8))
            t.audio = (t.ref * 10 ** (off / 20)).astype(np.float32)
            song.faults.append({"type": "level", "track": t.name, "db": round(float(off), 2)})
        elif kind == "section":
            t = next((t for t in lead if t.name not in used), None)
            if t is None:
                continue
            chorus = [i for i in t.lufs if song.sections[i][0] == "chorus"]
            if not chorus or len(t.lufs) - 1 < 1:
                continue
            i = chorus[int(rng.integers(len(chorus)))]
            drop = float(rng.uniform(8, 12))
            gains = [0.0] * len(song.sections)
            gains[i] = -drop
            t.audio = (t.audio * section_curve(song, gains)).astype(np.float32)
            song.faults.append({"type": "section", "track": t.name, "section": i, "bars": list(song.sections[i][1:]), "db": -round(drop, 2)})
        elif kind == "masking":
            kick = [t for t in tracks if t.role == "kick"]
            t = pick([t for t in tracks if t.role == "bass" and _energy_near(t.ref_bands, 30, 110, 12)])
            if t is None or not kick or not any(set(t.lufs) & set(k.lufs) for k in kick):
                continue
            db = float(rng.uniform(9, 12))
            t.audio = lowshelf(t.audio, 110.0, db).astype(np.float32)
            song.faults.append({"type": "masking", "track": t.name, "hz": 70.0, "db": round(db, 2)})
        elif kind == "resonance":
            t = pick([t for t in tracks if t.role not in ("riser", "impact", "crash")])
            if t is None:
                continue
            choices = _energy_near(t.ref_bands, 150, 3000, 15)
            if not choices:
                continue
            hz = float(choices[int(rng.integers(len(choices)))] * 2 ** rng.uniform(-.16, .16))
            db, q = float(rng.uniform(11, 15)), float(rng.uniform(1.3, 6))
            t.audio = peaking(t.audio, hz, db, q).astype(np.float32)
            song.faults.append({"type": "resonance", "track": t.name, "hz": round(hz, 1), "db": round(db, 2), "q": round(q, 2)})
        elif kind == "harsh":
            t = pick([t for t in tracks if _energy_near(t.ref_bands, 2500, 5200, 22) and t.role not in ("riser",)])
            if t is None:
                continue
            hz, db, q = float(rng.uniform(2800, 4800)), float(rng.uniform(10, 14)), float(rng.uniform(1.0, 2.2))
            t.audio = peaking(t.audio, hz, db, q).astype(np.float32)
            song.faults.append({"type": "harsh", "track": t.name, "hz": round(hz, 1), "db": round(db, 2), "q": round(q, 2)})
        elif kind == "sibilance":
            t = next((t for t in voice if t.name not in used and sib.get(t.name)), None)
            if t is None:
                continue
            db = float(rng.uniform(11, 15))
            extra = Canvas(song.frames)
            for when, burst, pan in sib[t.name]:
                extra.add(when, burst, pan)
            # The bursts sit at the track's own level in the other balance.
            curve = t.gain_curve * 10 ** (offsets[t.name] / 20)
            t.audio = (t.audio + extra.x * curve * (10 ** (db / 20) - 1)).astype(np.float32)
            song.faults.append({"type": "sibilance", "track": t.name, "db": round(db, 2), "hz": 7500.0})
        elif kind == "wide_low":
            t = pick([t for t in tracks if t.role in ("bass", "kick")])
            if t is None:
                continue
            mono = t.audio.mean(axis=1).astype(np.float64)
            low = S.lp(mono, float(rng.uniform(130, 190)), 4)
            d = int(.009 * RATE)
            side = np.concatenate([np.zeros(d), low[:-d]]) - low * .3
            side *= float(rng.uniform(.75, 1.3)) * np.sqrt(np.mean(low ** 2) / max(np.mean(side ** 2), 1e-20))
            t.audio = (t.audio + np.stack([side, -side], 1)).astype(np.float32)
            song.faults.append({"type": "wide_low", "track": t.name})
        elif kind == "pumping":
            t = pick([t for t in tracks if t.role in ("pad", "keys", "strings", "guitar", "lead_vocal", "brass", "piano", "woodwind") and len(t.lufs) >= 2])
            if t is None:
                continue
            depth, tau = float(rng.uniform(12, 18)), float(rng.uniform(.13, .24))
            before = np.sum(t.audio.astype(np.float64) ** 2)
            y = t.audio * pump(song, depth, tau)
            # Same loudness as before: only the movement is wrong.
            y *= np.sqrt(before / max(np.sum(y ** 2), 1e-20))
            t.audio = y.astype(np.float32)
            song.faults.append({"type": "pumping", "track": t.name, "db": round(depth, 2)})
        else:
            continue
        used.add(t.name)
        if song.faults[-1]["type"] == "section" and voice and sib.get(t.name) and rng.random() < .3:
            used.discard(t.name)

