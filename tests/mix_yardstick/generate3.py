"""The third yardstick's songs: the first one's balance, ranges and faults
(generate.py, unchanged) in the second one's arrangements (generate2.py), with
every source replaced by one that neither the rules nor the model have met:
other kits, basses, singers, guitars, percussion and scores, synthesiser engines
of its own and generated drum patterns. Strings and brass are synthesised.

It was frozen before any result on it. One score on it counts.
"""

from __future__ import annotations

import contextlib
import functools
import re
import xml.etree.ElementTree as ET

import numpy as np

import generate as G
import generate2 as G2
import material as M
import scores as Q
import sounds as S
from sounds import RATE

SPLITS = {"third": range(40000, 40100)}

KITS = ("third-nakeddrums", "third-smdrums")
_NAKED = r"-OH_Black_D2_\d0_one-({})\.flac$"
_OVER = r"OH_{}_\d0_one-({})\.flac$"
PIECES = {
    "third-nakeddrums": {"kick": _NAKED.format("H05H|35AH|YFZG|DSR6|Q5Q2"), "snare": _NAKED.format("UD4F|ZUBL|YSQC|HF7Z|QGEQ"),
                         "toms": _OVER.format("D3", "K58E|SCPM|E1OL|C75T|6XRU|G8NW|9AG1|OJXT|AATE|MKLJ|K1TI|AW1C|38X2|1KRF|ZWA5"),
                         "hats": _OVER.format("(A2|D2)", "CWG6|4I2D|PF2U|KK98|ZD4X|AB2U"), "open": _OVER.format("F2", "UFYV|GZYD|KL3V"),
                         "ride": _OVER.format("D3", "KXMA|NF8L|2HUY"), "crash": _OVER.format("D3", "H2DR|CX1I|W5TF")},
    "third-smdrums": {"kick": r"Kik_Stereo/RR1/", "snare": r"Snare65_Reg_Stereo/RR1/", "toms": r"Toms_Stereo/Tom\d/RR1/",
                      "hats": r"01 Hat Tight 1/RR1/", "open": r"03 Hat, Open/RR1/", "ride": r"Ride 17 \(Samples\)/RR1/",
                      "crash": r"Crash 16 \(Samples\)/RR1/"},
}
ORCHESTRA = {"piano": "third-vcsl:Grand Piano, Kawai/Sustains", "organ": "third-vcsl:Grand Piano, Kawai/Sustains",
             "flute": "third-vcsl:Recorder/SusVib", "reed": "third-vcsl:Tenor Saxophone/Non-Vibrato"}
# No recordings that may be used here, so these parts are synthesised.
SYNTHESISED = {"strings", "brass"}
ENGINES = ("organ", "ring", "formant", "super", "pluck")


def files(folder: str, pattern: str) -> tuple:
    found = sorted(p.as_posix() for p in (S.DATA / folder).rglob("*.wav") if re.search(pattern, p.as_posix()))
    if not found:
        raise RuntimeError(f"Nothing matches {pattern} under {S.DATA / folder}; run fetch3.py first.")
    return tuple(found)


# ---- the replaced sources ----------------------------------------------------


def singer(pool: str, rng) -> tuple:
    """(phrases, long notes) of one singer with enough long notes to sing a tune."""
    notes = files("third-vocadito/held", r"\.wav$")
    owners: dict = {}
    for path in notes:
        owners.setdefault(path.rsplit("/", 1)[-1].split("_")[0], []).append(path)
    able = sorted(k for k, v in owners.items() if len(v) >= 4)
    name = able[int(rng.integers(len(able)))]
    tracks = sorted({p.rsplit("/", 1)[-1].split("_")[1] for p in owners[name]})
    return tuple(str(S.DATA / "third-vocadito" / "Audio" / f"vocadito_{t}.wav") for t in tracks), tuple(owners[name])


def guitar(pool: str) -> tuple:
    return files("third-fiveguitar", r"_DI\.wav$")


def drum_loop(pool: str, rng, bars: int = 2) -> list:
    """A generated two-bar pattern as (beat, piece, velocity), loosely timed."""
    events = []
    def hit(beat, piece, velocity):
        events.append((float(max(0.0, beat + rng.normal(0, 0.008))), piece, float(np.clip(velocity + rng.normal(0, 0.06), 0.15, 1.0))))

    step = float(rng.choice([0.5, 0.25], p=[0.7, 0.3]))
    top = str(rng.choice(["hats", "ride"], p=[0.75, 0.25]))
    extra_kicks = sorted(rng.choice([0.5, 0.75, 1.5, 2.25, 2.5, 3.5, 3.75], size=int(rng.integers(0, 3)), replace=False).tolist())
    half_time = rng.random() < 0.15
    for bar in range(bars):
        base = 4 * bar
        for beat in [0.0, *([] if half_time else [2.0]), *extra_kicks]:
            hit(base + beat, "kick", 0.85 if beat in (0.0, 2.0) else 0.6)
        for beat in ((2.0,) if half_time else (1.0, 3.0)):
            hit(base + beat, "snare", 0.85)
        if rng.random() < 0.3:
            hit(base + float(rng.choice([1.75, 2.75, 3.75])), "snare", 0.3)
        for i in range(int(round(4 / step))):
            hit(base + i * step, top, 0.75 if (i * step) % 1 == 0 else 0.45)
        if rng.random() < 0.3:
            hit(base + 3.5, "open", 0.6)
        if bar == 0 and rng.random() < 0.3:
            hit(base, "crash", 0.8)
        if bar == bars - 1 and rng.random() < 0.35:
            for i, beat in enumerate((3.0, 3.25, 3.5, 3.75)):
                hit(base + beat, "toms", 0.55 + 0.1 * i)
    return sorted(events)


@functools.lru_cache(maxsize=None)
def lieder() -> tuple:
    """Parts of the song scores, in the shape scores.movement gives."""
    out = []
    for path in sorted((S.DATA / "third-lieder").rglob("*.mscx")):
        score = ET.parse(path).getroot().find("Score")
        found = [Q._staff(s) for s in score.findall("Staff")]
        parts = tuple(tuple((a, d, tuple(p)) for a, d, p in part) for part in found if len(part) > 8)[:4]
        if len(parts) >= 3:
            out.append(parts)
    if not out:
        raise RuntimeError("No readable scores; run fetch3.py first.")
    return tuple(out)


def movement(pool: str, rng) -> tuple:
    found = lieder()
    return found[int(rng.integers(len(found)))]


def orchestra(ctx, name: str) -> str:
    return ORCHESTRA[name]


def part_perc(ctx, c, active, real, layer):
    """generate2's hand percussion on other instruments."""
    rng = ctx.rng
    steps = sorted(rng.choice(np.arange(0, ctx.song.beats, 0.25), size=int(rng.integers(3, 8)), replace=False).tolist())
    pan = rng.uniform(-0.7, 0.7)
    kind = str(rng.choice(["Bongos", "Conga", "Darbuka", "Frame Drum", "Cowbells", "Woodblock", "Claves"]))
    pool = files("third-vcsl", rf"/{kind}/")
    for _i, _name, _bar, t0 in G2._bars(ctx, active):
        for step in steps:
            if real:
                x = S.read(pool[int(rng.integers(len(pool)))])
                x = x[int(np.argmax(np.abs(x) > 0.02)) :][:RATE].astype(np.float64)
                x = x * S.env(len(x), 0.001, 0.1)
            else:
                n = int(0.2 * RATE)
                t = S.seconds(n)
                x = S.sine(float(rng.uniform(150, 500)) * (1 + 0.3 * np.exp(-t / 0.008)), n) * np.exp(-t / 0.05) * S.env(n, 0.001, 0.02)
            c.add(t0 + step * ctx.beat, x, pan, float(rng.uniform(0.6, 1.0)))


def part_tambourine(ctx, c, active, real, layer):
    pool = files("third-vcsl", r"/Tambourine \d/")
    path = pool[int(ctx.rng.integers(len(pool)))]

    def make():
        x = S.read(path)
        x = x[int(np.argmax(np.abs(x) > 0.02)) :][: RATE // 2].astype(np.float64)
        return x * S.env(len(x), 0.001, 0.05)

    G._hits(ctx, c, active, [1, 3], make, 0.3)


class Patch(G2.Patch):
    ENGINES = G2.Patch.ENGINES | {"third": ENGINES}

    def tone(self, midi: float, n: int, decay: float | None = None) -> np.ndarray:
        if self.kind not in ("organ", "ring", "formant"):
            return super().tone(midi, n, decay)
        f, t = S.mtof(midi), S.seconds(n)
        if self.kind == "organ":
            x = sum(a * np.sin(2 * np.pi * f * k * t) for k, a in zip((1, 2, 3, 4, 6, 8), self.amps[:6] * np.arange(1, 7) ** 0.6) if f * k < 16000)
        elif self.kind == "ring":
            x = np.sin(2 * np.pi * f * t) * (0.6 + 0.4 * np.sin(2 * np.pi * f * self.ratio * 1.005 * t)) + 0.3 * np.sin(4 * np.pi * f * t)
        else:
            x = sum(np.exp(-((f * k - self.cutoff / 6) / 500.0) ** 2) * np.sin(2 * np.pi * f * k * t) + np.sin(2 * np.pi * f * k * t) / k ** 2
                    for k in range(1, 24) if f * k < 12000)
        x = x / max(float(np.max(np.abs(x))), 1e-9)
        if decay is not None:
            x = x * np.exp(-t / decay)
        return x


# ---- the song ----------------------------------------------------------------


@contextlib.contextmanager
def _sources():
    """generate2 with every source swapped, and put back afterwards."""
    parts = dict(G2.PARTS) | {"perc": part_perc, "tambourine": part_tambourine}
    swaps = [(G2, "pool_of", lambda seed: "third"), (G2, "Patch", Patch), (G2, "PARTS", parts),
             (G2, "REAL_ROLES", (G2.REAL_ROLES - SYNTHESISED) | {"woodwind"}), (G2, "_orchestra", orchestra),
             (M, "singer", singer), (M, "guitar", guitar), (M, "loop", drum_loop), (Q, "movement", movement)]
    kept = [(where, name, getattr(where, name)) for where, name, _new in swaps]
    for where, name, new in swaps:
        setattr(where, name, new)
    M.KITS["third"], M.BASSES["third"] = KITS, ("third-metabass",)
    M._PIECES.update(PIECES)
    try:
        yield
    finally:
        for where, name, old in kept:
            setattr(where, name, old)
        del M.KITS["third"], M.BASSES["third"]
        for kit in PIECES:
            M._PIECES.pop(kit, None)
        M.pieces.cache_clear()


def build(seed: int) -> G.Song:
    with _sources():
        return G2.build(seed)
