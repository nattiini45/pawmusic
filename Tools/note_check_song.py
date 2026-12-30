"""The note check on a pawmusic song: which track, which recording, what to hear."""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

import layout
import note_check

_ID = re.compile(r"^[0-9a-f]{16}$")
LONGEST_S = 20 * 60


def _folder(root: Path) -> Path:
    return Path(root) / ".paw_cache" / "notecheck"


def notes_of(midi_ops, data: bytes) -> list[dict[str, Any]]:
    """A MIDI file's notes in file order, which is the order the piano roll shows them in."""
    with tempfile.TemporaryDirectory(prefix="pawmusic-check-") as folder:
        path = Path(folder) / "track.mid"
        path.write_bytes(data)
        document = midi_ops.to_json_dict(path)
    return [{"beat": n["start_beat"], "dur": n["dur_beat"], "pitch": int(n["pitch"]), "vel": int(n["velocity"]),
             "ch": int(n["channel"]), "track": int(n["track"])} for n in document.get("notes") or []]


def _placed(clip: dict[str, Any], bar_s: float) -> tuple[float, float, float]:
    """How many seconds a clip moves its track's own time, and the stretch of that time it plays."""
    first = float(clip.get("trim_start_s", 0.0))
    end = clip.get("trim_end_s")
    return float(clip.get("start_bar", 0.0)) * bar_s - first, first, math.inf if end is None else float(end)


def _bar_s(song: dict[str, Any]) -> float:
    import midi_ops

    ts = song.get("time_signature", [4, 4])
    return midi_ops.beats_per_bar((int(ts[0]), int(ts[1]))) * 60.0 / float(song["bpm"])


def recording(root: Path, song: dict[str, Any], name: str) -> tuple[np.ndarray, int, str]:
    """An audio track of the song as it sits on the timeline, or a sound file, with what it was."""
    import project

    track = song["tracks"].get(name)
    if track is not None:
        engine = (track.get("engine") or {}).get("type")
        if track["kind"] != "stem" and engine != "audio":
            raise ValueError(f"{name} is not an audio track. Pick the track that holds the recording, or give a sound file.")
        import daw

        bpm = float(song["bpm"])
        bar_s = _bar_s(song)
        audio = daw._render_raw_track(Path(root), dict(track, fx=[]), bpm, bar_s, daw._song_end_frame(song, bar_s))
        return audio, daw.S, f"track {name}"
    path = Path(name)
    if not path.is_absolute():
        path = project.resolve_song_asset(Path(root), name)
    if not path.is_file():
        raise ValueError("No audio track or sound file by that name.")
    info = sf.info(str(path))
    if info.duration > LONGEST_S:
        raise ValueError(f"The recording is longer than {LONGEST_S // 60} minutes.")
    audio, rate = sf.read(str(path), dtype="float32", always_2d=True)
    return audio, rate, path.name


def check(root: Path, track_id: str, source: str, instrument: str, offset_s: float | None = None,
          data: bytes | None = None) -> dict[str, Any]:
    """Check a MIDI track against a recording and keep the answer for hearing and accepting.
    `data` is the track's MIDI file as the caller read it."""
    import midi_ops
    import project

    root = Path(root)
    song = project.load_song(root)
    track = song["tracks"].get(track_id)
    if track is None or track["kind"] != "midi":
        raise ValueError("Pick a MIDI track to check.")
    if data is None:
        data = project.resolve_song_asset(root, track["source"]).read_bytes()
    notes = notes_of(midi_ops, data)
    if notes and all(n["ch"] == 9 for n in notes):
        raise ValueError("Drum notes cannot be checked; this works for guitar, bass, keys and melody.")
    clips = track.get("clips") or [{}]
    if len(clips) > 1:
        raise ValueError(f"{track_id} plays its notes through more than one clip, so they have no single place in the recording. Check them with one clip.")
    if any(key in clips[0] for key in ("stretch", "stretch_line")):
        raise ValueError(f"{track_id} is stretched by its clip, so its written times are not the times heard. Check it without the stretch.")
    bar_s, beat_s = _bar_s(song), 60.0 / float(song["bpm"])
    shift, first, last = _placed(clips[0], bar_s)
    others = []
    for name, other in song["tracks"].items():
        if name != track_id and other["kind"] == "midi" and not other.get("mute"):
            rows = [n for n in notes_of(midi_ops, project.resolve_song_asset(root, other["source"]).read_bytes()) if n["ch"] != 9]
            for clip in other.get("clips") or [{}]:
                moved, begin, end = _placed(clip, bar_s)
                others += [{**n, "beat": n["beat"] + (moved - shift) / beat_s} for n in rows if begin <= n["beat"] * beat_s < end]
    audio, rate, what = recording(root, song, source)
    if source in song["tracks"] and offset_s is None:
        offset_s = 0.0
    # offset_s is asked and answered from the song's start; the notes are written from the start of their own file.
    result = note_check.check(audio, rate, notes, float(song["bpm"]), instrument, others=others,
                              offset_s=None if offset_s is None else offset_s + shift, window=(first, last))
    file_sha = hashlib.sha256(data).hexdigest()
    result["offset_s"] = round(result["offset_s"] - shift, 3) + 0.0
    seed = json.dumps([track_id, file_sha, source, instrument, result["offset_s"], shift])
    result.update(check=hashlib.sha256(seed.encode("utf-8")).hexdigest()[:16], track=track_id, recording=what,
                  source=source, file_sha=file_sha, bpm=float(song["bpm"]))
    folder = _folder(root)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"{result['check']}.json").write_text(json.dumps({**result, "base": notes, "shift_s": shift}), encoding="utf-8")
    return result


def load(root: Path, check_id: str, track_id: str) -> dict[str, Any]:
    path = _folder(root) / f"{check_id}.json"
    if not _ID.match(check_id or "") or not path.is_file():
        raise ValueError("That check is gone; check the notes again.")
    found = json.loads(path.read_text(encoding="utf-8"))
    if found["track"] != track_id:
        raise ValueError("That check was of another track.")
    return found


def accepted(root: Path, check_id: str, track_id: str, accept: list[str]) -> tuple[list[dict[str, Any]], str]:
    """The track's notes with the accepted proposals, and the version they were made from."""
    found = load(root, check_id, track_id)
    if not accept:
        raise ValueError("Name at least one proposal to accept.")
    return note_check.apply(found["base"], found["proposals"], accept), found["file_sha"]


def tones(notes: list[tuple[int, float, float]], seconds: float, rate: int = 48000) -> np.ndarray:
    """Notes (pitch, start, length in seconds) in one plain voice, so only the notes differ."""
    out = np.zeros(int(seconds * rate), np.float32)
    for pitch, start, length in notes:
        first = int(round(start * rate))
        t = np.arange(int((length + 0.05) * rate)) / rate - min(0.0, start)
        if not len(t):
            continue
        f = 440.0 * 2 ** ((pitch - 69) / 12)
        y = sum(np.sin(2 * np.pi * f * h * t) / h ** 1.5 for h in range(1, 7) if f * h < rate / 2) * np.exp(-2.5 * t)
        y *= np.minimum(1.0, t / 0.005) * np.clip((length + 0.05 - t) / 0.05, 0, 1)
        at = max(0, first)
        piece = y[at - first:][:len(out) - at]
        out[at:at + len(piece)] += piece.astype(np.float32)
    return out


def _level(x: np.ndarray, rms: float = 0.1) -> np.ndarray:
    sounding = np.abs(x) > 1e-4
    if not sounding.any():
        return x
    y = x * (rms / float(np.sqrt(np.mean(x[sounding] ** 2))))
    return y * min(1.0, 0.98 / float(np.abs(y).max()))


def listen(root: Path, check_id: str, track_id: str, proposal_id: str) -> dict[str, Any]:
    """Three short clips of one proposal's place: the recording, the notes as they are and as proposed."""
    import project

    found = load(root, check_id, track_id)
    proposal = next((p for p in found["proposals"] if p["id"] == proposal_id), None)
    # "u" and a note's number is a note the check left open: nothing to propose, only to compare.
    undecided = next((n for n in found["notes"] if f"u{n['note']}" == proposal_id and n["verdict"] == "open"), None)
    if proposal is None and undecided is None:
        raise ValueError("That proposal is not part of this check.")
    beat_s = 60.0 / found["bpm"]
    places = [proposal[k] for k in ("beat", "to_beat") if k in proposal] if proposal else [undecided["beat"]]
    first, last = max(0.0, min(places) - 1.0), max(places) + 2.0
    offset = found["offset_s"] + found["shift_s"]
    audio, rate, _ = recording(root, project.load_song(Path(root)), found["source"])
    start = first * beat_s + offset
    heard = audio[int(max(0.0, start) * rate):int(max(0.0, last * beat_s + offset) * rate)]
    early = np.zeros((int(max(0.0, -start) * rate), *audio.shape[1:]), audio.dtype)
    piece = note_check.mono(np.concatenate([early, heard]), rate)
    seconds = (last - first) * beat_s
    changed = note_check.apply(found["base"], found["proposals"], [proposal_id]) if proposal else None

    def played(rows):
        return tones([(n["pitch"], (n["beat"] - first) * beat_s, n["dur"] * beat_s) for n in rows
                      if n["beat"] < last and n["beat"] + n["dur"] > first], seconds)

    folder = _folder(root)
    files = {}
    sounds = [("recording", piece, note_check.RATE), ("yours", played(found["base"]), 48000)]
    if changed is not None:
        sounds.append(("proposed", played(changed), 48000))
    for name, sound, sr in sounds:
        key = hashlib.sha256(f"{check_id}|{proposal_id}|{name}".encode("utf-8")).hexdigest()[:24]
        files[name] = f"hear_{key}.wav"
        sf.write(folder / files[name], _level(np.asarray(sound, np.float32)), sr, subtype="PCM_16")
    return {"files": files, "from_beat": first, "to_beat": last}


def audio_path(root: Path, name: str) -> Path:
    path = _folder(root) / name
    if not re.fullmatch(r"hear_[0-9a-f]{24}\.wav", name or "") or not path.is_file():
        raise ValueError("That clip is gone; ask to hear it again.")
    return path
