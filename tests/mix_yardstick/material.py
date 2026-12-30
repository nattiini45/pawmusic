"""The recordings of the second yardstick, split into three pools that share no
singer, player, drum kit, bass or composer: `train` for the mix model, `dev` for
development songs, `held` for songs that are only reported on. SOURCES.md has the
licences.
"""

from __future__ import annotations

import csv
import functools
import re

import numpy as np

import sounds as S
from sounds import RATE

SINGERS = {"train": [f"female{i}" for i in range(1, 6)] + [f"male{i}" for i in (1, 2, 3, 4, 5, 6, 7)],
           "dev": ["female6", "female7", "male8", "male9"], "held": ["female8", "female9", "male10", "male11"]}
PLAYERS = {"train": ("00", "01", "02", "03"), "dev": ("04",), "held": ("05",)}
DRUMMERS = {"train": ("drummer1", "drummer2", "drummer3", "drummer5"), "dev": ("drummer4", "drummer6", "drummer8"), "held": ("drummer7", "drummer9", "drummer10")}
KITS = {"train": ("virtuosity", "gogodze"), "dev": ("muldjord",), "held": ("bigrusty",)}
BASSES = {"train": ("growlybass", "swagbass", "pastabass"), "dev": ("fashionbass",), "held": ("blueblack",)}

# The orchestra: single notes from TinySOL to train on, VSCO 2 to judge on.
ORCHESTRA = {
    "train": {"violins": "tinysol:Violin", "violas": "tinysol:Viola", "cellos": "tinysol:Violoncello|Contrabass", "trumpet": "tinysol:Trumpet",
              "horn": "tinysol:Horn", "low_brass": "tinysol:Trombone|Tuba", "flute": "tinysol:Flute", "reed": "tinysol:Oboe|Clarinet|Bassoon|Sax",
              "piano": "salamander:", "organ": "tinysol:Accordion"},
    "judge": {"violins": "vsco:Strings/Violin Section/susVib|Strings/Solo Violin/Arco Vib", "violas": "vsco:Strings/Viola Section/susvib",
              "cellos": "vsco:Strings/Cello Section/susvib|Strings/Solo Contrabass/SusVib", "trumpet": "vsco:Brass/Trumpet/sus",
              "horn": "vsco:Brass/F Horn/sus", "low_brass": "vsco:Brass/Tenor Trombone/sus|Brass/Tuba/sus", "flute": "vsco:Woodwinds/Flute/susvib",
              "reed": "vsco:Woodwinds/Oboe/Sus|Woodwinds/Clarinet/susLong|Woodwinds/Bassoon/sus", "piano": "vsco:Keys/Upright Nr1", "organ": "vsco:Keys/Upright Nr1"},
}

_STEPS = {"c": 0, "d": 2, "e": 4, "f": 5, "g": 7, "a": 9, "b": 11}
_NOTE = re.compile(r"(?<![A-Za-z])([A-Ga-g])(#|b|s)?(-?\d)(?![0-9])")


def named_midi(path: str) -> int | None:
    name = path.rsplit("/", 1)[-1].rsplit(".", 1)[0]
    found = _NOTE.findall(name.replace("-", "_"))
    if not found:
        return None
    step, accidental, octave = found[0]
    return 12 * (int(octave) + 1) + _STEPS[step.lower()] + {"#": 1, "s": 1, "b": -1, "": 0}[accidental]


@functools.lru_cache(maxsize=None)
def notes(source: str) -> tuple:
    """((midi, path), ...) of one instrument. Octave numbering differs between
    libraries, so it is set once per source by the pitch of a few files."""
    library, _, pattern = source.partition(":")
    base = S.DATA / library
    pick = {"salamander": r"Samples/", "growlybass": r"sustain/", "swagbass": r"notes/", "pastabass": r"samples/",
            "fashionbass": r"notes/", "blueblack": r"/reg/"}.get(library, pattern)
    found = []
    for p in sorted(base.rglob("*")):
        at = p.as_posix()
        if p.suffix.lower() not in (".wav", ".flac") or not re.search(pick, at) or "__MACOSX" in at or ".git" in at:
            continue
        if library == "vsco" and "Upright" in at and not re.search(r"_(mf|f)_RR1", at):
            continue
        midi = named_midi(at)
        if midi is not None:
            found.append((midi, str(p)))
    if not found:
        raise RuntimeError(f"No recordings for {source}; run fetch.py and fetch2.py first.")
    tried = found[:: max(1, len(found) // 7)][:7]
    offsets = [round((12 * np.log2(S.pitch_of(p) / 440.0) + 69 - m) / 12) * 12 for m, p in tried]
    shift = int(np.median(offsets))
    return tuple((m + shift, p) for m, p in found)


def play(source: str, midi: float, duration: float, rng) -> np.ndarray:
    """One recorded note near `midi`, repitched and cut or looped to `duration` seconds."""
    pool = notes(source)
    nearest = min(abs(m - midi) for m, _p in pool)
    near = [(m, p) for m, p in pool if abs(m - midi) <= nearest + 0.5]
    have, path = near[int(rng.integers(len(near)))]
    src = S.read(path)
    src = src[int(np.argmax(np.abs(src) > 0.03)) :]
    ratio = 2 ** ((midi - have) / 12)
    n = int(duration * RATE)
    at = np.arange(n) * ratio
    struck = not source.startswith(("vsco:Strings", "vsco:Brass", "vsco:Woodwinds", "tinysol:"))
    if struck:
        out = np.where(at < len(src) - 1, np.interp(at, np.arange(len(src)), src), 0.0)
    else:
        loop_from, loop_to = len(src) // 4, max(len(src) * 3 // 4, len(src) // 4 + 2)
        wrapped = np.where(at < loop_to, at, loop_from + np.mod(at - loop_from, loop_to - loop_from))
        out = np.interp(np.minimum(wrapped, len(src) - 1), np.arange(len(src)), src)
    return out * S.env(n, 0.006, min(0.12, duration / 3))


# ---- drums ----------------------------------------------------------------

_PIECES = {
    "virtuosity": {"kick": r"kickmic/kick/", "snare": r"snaremic/snare/.*_(center|offcenter)_", "hats": r"oh/hh/.*(closed|pedal|half)",
                   "open": r"oh/hh/.*(open|halfopen|3q)", "ride": r"oh/ride/", "crash": r"oh/crash/", "toms": r"oh/(htom|ltom)/.*_center_"},
    "gogodze": {"kick": r"kick_mic/ks_", "snare": r"snare_mic/se_", "hats": r"oh_mic/(hh|hc)_", "open": r"oh_mic/ho_", "toms": r"oh_mic/(th|tl)_"},
    # Sixteen microphones per hit; the piece's own (the overhead of its side for a crash).
    "muldjord": {"kick": r"Samples/(Kdrum[LR])/\d+-\1-\1\.flac$", "snare": r"Samples/Snare/\d+-Snare-Snare_top\.flac$",
                 "hats": r"Samples/HihatClosed/\d+-HihatClosed-Hihat\.flac$", "open": r"Samples/HihatOpen/\d+-HihatOpen-Hihat\.flac$",
                 "ride": r"Samples/(Ride[LR])/\d+-\1-\1\.flac$", "crash": r"Samples/Crash([LR])/\d+-Crash\1-OH\1\.flac$",
                 "toms": r"Samples/(Tom\d)/\d+-\1-\1\.flac$"},
    "bigrusty": {"kick": r"kick_24/kick/kick/", "snare": r"snare_14/center/", "hats": r"hihat_14/.*(closed|tight|_cl|hh_)",
                 "open": r"hihat_14/.*(open|_op)", "ride": r"ride_22/", "crash": r"crash_17/", "toms": r"tom_1[58]/center/"},
}


@functools.lru_cache(maxsize=None)
def pieces(kit: str, piece: str) -> tuple:
    """A kit piece's hits, softest first."""
    pattern = _PIECES[kit].get(piece)
    if pattern is None:
        return ()
    found = [p.as_posix() for p in (S.DATA / kit).rglob("*") if p.suffix.lower() in (".wav", ".flac") and re.search(pattern, p.as_posix()) and "/.git/" not in p.as_posix()]

    def loud(path):
        layer = re.search(r"vl(\d+)", path)
        return (int(layer.group(1)) if layer else float(np.sqrt(np.mean(S.read(path)[: RATE // 5] ** 2))), path)

    return tuple(sorted(found, key=loud))


def struck(kit: str, piece: str, velocity: float, rng) -> np.ndarray | None:
    pool = pieces(kit, piece)
    if not pool:
        return None
    at = int(np.clip(velocity * (len(pool) - 1) + rng.integers(-1, 2), 0, len(pool) - 1))
    x = S.read(pool[at])
    x = x[int(np.argmax(np.abs(x) > 0.02)) :][: int((2.5 if piece in ("ride", "crash", "open") else 1.2) * RATE)].astype(np.float64)
    return x * S.env(len(x), 0.001, 0.15) * (0.25 + 0.75 * velocity)


_DRUM_NOTES = {36: "kick", 38: "snare", 40: "snare", 37: "snare", 42: "hats", 44: "hats", 22: "hats", 46: "open", 26: "open",
               41: "toms", 43: "toms", 45: "toms", 47: "toms", 48: "toms", 50: "toms", 58: "toms", 51: "ride", 53: "ride", 59: "ride",
               49: "crash", 52: "crash", 55: "crash", 57: "crash"}


@functools.lru_cache(maxsize=None)
def grooves(pool: str) -> tuple:
    """((beats, ((beat, piece, velocity), ...)), ...) of human drummers, 4/4 (GMD, CC BY 4.0)."""
    import mido

    base = S.DATA / "gmd" / "groove"
    out = []
    with open(base / "info.csv", newline="", encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            if row["drummer"] not in DRUMMERS[pool] or row["beat_type"] != "beat" or row["time_signature"] != "4-4":
                continue
            midi = mido.MidiFile(base / row["midi_filename"])
            events, tick = [], 0
            for msg in mido.merge_tracks(midi.tracks):
                tick += msg.time
                if msg.type == "note_on" and msg.velocity and msg.note in _DRUM_NOTES:
                    events.append((tick / midi.ticks_per_beat, _DRUM_NOTES[msg.note], msg.velocity / 127.0))
            if events and events[-1][0] >= 16 and any(p == "kick" for _b, p, _v in events):
                out.append((events[-1][0], tuple(events)))
    if not out:
        raise RuntimeError("No drum performances; run fetch2.py first.")
    return tuple(out)


def loop(pool: str, rng, bars: int = 2) -> list:
    """A few bars cut from one performance, as (beat, piece, velocity)."""
    choices = grooves(pool)
    length, events = choices[int(rng.integers(len(choices)))]
    start = 4 * int(rng.integers(max(1, int(length // 4) - bars)))
    return [(b - start, p, v) for b, p, v in events if start - 0.05 <= b < start + 4 * bars - 0.05]


# ---- voice and guitar -----------------------------------------------------


def singer(pool: str, rng) -> tuple:
    name = SINGERS[pool][int(rng.integers(len(SINGERS[pool])))]
    mine = [p for p in S.files("voice") if f"/{name}/" in p]
    held = [p for p in mine if "/long_tones/" in p and re.search(r"(straight|vibrato|full|breathy|messa)", p)]
    return tuple(p for p in mine if "/long_tones/" not in p), tuple(held or mine)


def guitar(pool: str) -> tuple:
    return tuple(p for p in S.files("guitar") if p.rsplit("/", 1)[-1][:2] in PLAYERS[pool])
