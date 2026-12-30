"""Notes from OpenScore string quartets (MuseScore files, CC0): other people's
arrangements for the second yardstick. A part is a list of (beat, beats, midi)."""

from __future__ import annotations

import functools
from pathlib import Path
import xml.etree.ElementTree as ET

import sounds as S

_LENGTHS = {"long": 16.0, "breve": 8.0, "whole": 4.0, "half": 2.0, "quarter": 1.0, "eighth": 0.5, "16th": 0.25, "32nd": 0.125, "64th": 0.0625, "128th": 0.03125}


def _staff(staff) -> list:
    out, at, bar = [], 0.0, 4.0
    for measure in staff.findall("Measure"):
        voice = measure.find("voice")
        voice = measure if voice is None else voice
        sig = voice.find("TimeSig")
        if sig is not None:
            bar = 4.0 * float(sig.findtext("sigN", "4")) / float(sig.findtext("sigD", "4"))
        start, scale = at, 1.0
        for item in voice:
            if item.tag == "Tuplet":
                scale = float(item.findtext("normalNotes", "2")) / float(item.findtext("actualNotes", "3"))
            elif item.tag == "endTuplet":
                scale = 1.0
            elif item.tag in ("Chord", "Rest"):
                if item.find("acciaccatura") is not None or item.find("appoggiatura") is not None or item.find("grace16") is not None:
                    continue
                kind = item.findtext("durationType", "quarter")
                dots = int(item.findtext("dots", "0"))
                length = bar if kind == "measure" else _LENGTHS.get(kind, 1.0) * (2 - 0.5 ** dots) * scale
                if item.tag == "Chord":
                    pitches = [int(n.findtext("pitch")) for n in item.findall("Note") if n.findtext("pitch")]
                    if pitches:
                        out.append((start, length, pitches))
                start += length
        at = max(start, at + bar) if start > at else at + bar
    return out


@functools.lru_cache(maxsize=None)
def movements(pool: str) -> tuple:
    """The quartet files of one pool; a composer belongs to one pool only."""
    base = S.DATA / "quartets" / "scores"
    composers = sorted(p.name for p in base.iterdir() if p.is_dir())
    if not composers:
        raise RuntimeError("No quartet scores; run tests/mix_yardstick/fetch2.py first.")
    share = {"train": lambda i: i % 5 < 3, "dev": lambda i: i % 5 == 3, "held": lambda i: i % 5 == 4}[pool]
    mine = [c for i, c in enumerate(composers) if share(i)]
    return tuple(sorted(str(p) for c in mine for p in (base / c).rglob("*.mscx")))


@functools.lru_cache(maxsize=64)
def parts(path: str) -> tuple:
    """Up to four parts, each [(beat, beats, (midi, ...))], cut to the shortest end."""
    score = ET.parse(path).getroot().find("Score")
    found = [_staff(s) for s in score.findall("Staff")][:4]
    return tuple(tuple((a, d, tuple(p)) for a, d, p in part) for part in found if len(part) > 8)


def movement(pool: str, rng) -> tuple:
    files = movements(pool)
    for _ in range(20):
        found = parts(files[int(rng.integers(len(files)))])
        if len(found) >= 3:
            return found
    raise RuntimeError("No readable quartet movement.")


def line(part: tuple, start: float, beats: float, low: int, high: int, top: bool = True):
    """(beat, beats, midi) of one part over `beats` beats from `start`, wrapped round
    the movement, one note at a time and moved by octaves into [low, high]."""
    length = max(a + d for a, d, _p in part)
    at = 0.0
    while at < beats:
        here = (start + at) % max(length - 1.0, 1.0)
        note = next(((a, d, p) for a, d, p in part if a + d > here + 1e-6), None)
        if note is None:
            break
        a, d, pitches = note
        if a > here + 1e-6:
            at += a - here
            continue
        held = min(a + d - here, beats - at)
        midi = max(pitches) if top else min(pitches)
        while midi < low:
            midi += 12
        while midi > high:
            midi -= 12
        if held > 0.05:
            yield at, held, midi
        at += max(held, 0.03)
