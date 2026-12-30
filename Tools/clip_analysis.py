"""The pitch and the notes of a clip's recording, for the notes view and the agent.

The sound core does the listening, so Studio, an agent and the render agree on
where each note is. Times are seconds of the recording, as the song keeps them.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import numpy as np

import clip_audio
import daw
import project

S = clip_audio.S


def source_audio(root: Path, track: dict[str, Any], clip: dict[str, Any] | None = None) -> np.ndarray:
    """The track's recording at 48 kHz, stereo; with `clip`, the one that clip plays."""
    path = project.resolve_song_asset(root, project.clip_source(track, clip or {}))
    return daw._load_audio_stereo_48k(path, root / ".paw_cache")


def trimmed(audio: np.ndarray, clip: dict[str, Any], cache_dir: Path | None = None) -> tuple[np.ndarray, float]:
    """The part of the recording a clip plays, repaired, and the second it starts at."""
    found = daw._clip_source(daw._repaired(audio, clip, cache_dir), clip, 0.0, None)
    if found is None:
        raise ValueError("This clip is trimmed to nothing.")
    return np.ascontiguousarray(found[0], dtype=np.float32), clip_audio.trim_start_frame(clip) / S


def printed(audio: np.ndarray, clip: dict[str, Any], cache_dir: Path | None = None) -> tuple[np.ndarray, float]:
    """The part of the recording a clip is printed from: more than it plays once it was split."""
    held = clip_audio.print_range(clip)
    if held is None:
        return trimmed(audio, clip, cache_dir)
    return trimmed(audio, dict(clip, trim_start_s=held[0], trim_end_s=held[1]), cache_dir)


def analyze(root: Path, track: dict[str, Any], clip: dict[str, Any], engine: clip_audio.ClipCore | None = None) -> dict[str, Any]:
    """{"from_s", "hop_s", "midi": [...], "rms_db": [...], "notes": [{"a", "b", "pitch"}]}.

    ``midi`` and ``rms_db`` have one value every ``hop_s`` from ``from_s``, null
    where nothing is sung. Note times are seconds of the recording.
    """
    root = Path(root)
    engine = engine or clip_audio.ClipCore()
    audio = source_audio(root, track, clip)
    played, start = trimmed(audio, clip, root / ".paw_cache")
    # A split clip is listened to as it is printed, so its notes are the print's notes.
    seg, from_s = printed(audio, clip, root / ".paw_cache")
    h = hashlib.sha256(seg.tobytes())
    h.update(engine.sha256.encode())
    cache = root / ".paw_cache" / "clips" / f"notes_{h.hexdigest()[:24]}.json"
    found = None
    if cache.is_file():
        try:
            found = json.loads(cache.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            found = None
    if found is None:
        found = engine.analyze(seg)
        project._write_json(cache, found)
    for note in found["notes"]:
        note["a"] = round(note["a"] + from_s, 6)
        note["b"] = round(note["b"] + from_s, 6)
    if len(seg) != len(played):
        hop = found["hop_s"]
        end = start + len(played) / S
        first = max(0, int(round((start - from_s) / hop)))
        for key in ("midi", "rms_db"):
            found[key] = found[key][first : int(round((end - from_s) / hop)) + 1]
        found["notes"] = [n for n in found["notes"] if n["b"] > start + 0.02 and n["a"] < end - 0.02]
        from_s += first * hop
    found["from_s"] = from_s
    return found


def one_voice(root: Path, track: dict[str, Any], clip: dict[str, Any], engine: clip_audio.ClipCore | None = None) -> bool:
    """False when the tracked pitch does not explain the recording: chords, or several notes at once.

    Changing the pitch of a clip moves only what sounds as one note; the rest stays where it was.
    """
    found = analyze(root, track, clip, engine)
    midi = np.array([np.nan if v is None else v for v in found["midi"]], float)
    level = np.array([-200.0 if v is None else v for v in found["rms_db"]], float)
    if not len(level) or level.max() <= -80.0:
        return True
    sounding = level > level.max() - 30.0
    voiced = np.flatnonzero(sounding & np.isfinite(midi))
    if not len(voiced):
        return False
    audio = source_audio(Path(root), track, clip).mean(axis=1)
    size, hop = 8192, found["hop_s"]
    window, f = np.hanning(size), np.fft.rfftfreq(size, 1 / S)
    half = int(size / 2 / S / hop)
    shares, low = [], []
    for i in voiced[:: max(1, len(voiced) // 300)]:
        start = max(0, int(round((found["from_s"] + i * hop) * S)) - size // 2)
        piece = audio[start : start + size]
        power = np.abs(np.fft.rfft(piece * window[: len(piece)], size)) ** 2
        # The pitch may move inside the window, as with vibrato.
        span = midi[max(0, i - half) : i + half + 1]
        span = span[np.isfinite(span) & (np.abs(span - midi[i]) < 1.5)]
        hz, lowest, highest = (440.0 * 2 ** ((v - 69) / 12) for v in (midi[i], span.min(), span.max()))
        band = (f > 25) & (f < max(1500.0, 10.4 * hz))
        harmonic = np.maximum(1, np.round(f / hz))
        near = band & (f > harmonic * lowest * 0.98 - 12) & (f < harmonic * highest * 1.02 + 12)
        total = power[band].sum()
        if total > 0:
            shares.append(power[near].sum() / total)
            low.append(power[near & (harmonic <= 3)].sum() / total)
    # One voice explains 89 % or more, chords 83 % or less. A close triad explains all of it,
    # as harmonics of a note far below that has no energy of its own.
    return not shares or bool(np.percentile(shares, 25) >= 0.85 and np.median(low) >= 0.005)


def sings(engine: clip_audio.ClipCore, audio: np.ndarray, clip: dict[str, Any], notes: list[dict[str, Any]], cache_dir: Path | None = None) -> dict[str, Any]:
    """What the clip makes its piece sing, times from the start of the piece."""
    played, start = trimmed(audio, clip, cache_dir)
    seg, from_s = printed(audio, clip, cache_dir)
    if len(seg) == len(played):
        return engine.sings(clip, from_s, seg)
    out = engine.sings(dict(clip, notes=notes), from_s, seg)
    shift = start - from_s
    keep = [i for i, t in enumerate(out["t"]) if t is not None and -0.003 <= t - shift <= len(played) / S]
    out["t"] = [round(out["t"][i] - shift, 5) for i in keep]
    out["midi"] = [out["midi"][i] for i in keep]
    out["harmonies"] = [[line[i] for i in keep] for line in out["harmonies"]]
    out["notes"] = [dict(n, a=n["a"] - shift, b=n["b"] - shift) for n in out["notes"]]
    return out


KEY_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
_FLATS = {"Db": "C#", "Eb": "D#", "Gb": "F#", "Ab": "G#", "Bb": "A#"}


def song_key(value: Any) -> tuple[str, str] | None:
    """("A", "minor") from "Am", "A minor", "A min"; None when the song names no key."""
    text = str(value or "").strip()
    if not text:
        return None
    name, rest = text[:1].upper(), text[1:]
    if rest[:1] in ("#", "b"):
        name, rest = name + rest[0], rest[1:]
    name = _FLATS.get(name, name)
    rest = rest.strip().lower()
    if name not in KEY_NAMES:
        return None
    if rest in ("", "maj", "major"):
        return name, "major"
    if rest in ("m", "min", "minor"):
        return name, "minor"
    return None


_STEPS = {"chromatic": tuple(range(12)), "major": (0, 2, 4, 5, 7, 9, 11), "minor": (0, 2, 3, 5, 7, 8, 10)}


def suggest_correction(notes: list[dict[str, Any]], key: str, scale: str) -> dict[str, Any]:
    """Correction from a fixed rule over the notes as sung: how far they sit from the key."""
    root = KEY_NAMES.index(key)
    allowed = {(step + root) % 12 for step in _STEPS.get(scale, _STEPS["chromatic"])}
    total = weight = 0.0
    for note in notes:
        long = note["b"] - note["a"]
        near = [m for m in range(int(note["pitch"]) - 2, int(note["pitch"]) + 4) if m % 12 in allowed]
        total += min(abs(m - note["pitch"]) for m in near) * long
        weight += long
    cents = int(round(total / weight * 100)) if weight else 0
    far = cents > 30
    return {"cents": cents, "amount": 1.0 if far else 0.8, "speed_ms": 40 if far else 120, "key": key, "scale": scale}


def suggest_key(notes: list[dict[str, Any]]) -> tuple[str, str] | None:
    """The major or minor scale that holds most of the sung time (Krumhansl's
    profiles, "Cognitive Foundations of Musical Pitch", 1990)."""
    weight = np.zeros(12)
    for note in notes:
        weight[int(round(note["pitch"])) % 12] += max(0.0, note["b"] - note["a"])
    if not weight.any():
        return None
    profiles = {
        "major": (6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88),
        "minor": (6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17),
    }
    scores = [
        (float(np.corrcoef(weight, np.roll(profile, root))[0, 1]), KEY_NAMES[root], scale)
        for scale, profile in profiles.items()
        for root in range(12)
    ]
    _, key, scale = max(scores)
    return key, scale
