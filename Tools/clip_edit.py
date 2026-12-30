"""The clip editor's one write path, for Studio, the command line and an agent.

One call is a list of steps and one Undo. Every step is kept on the clip in
song.json; the recording is never written. A call made against clips that have
changed since they were read is refused, and so is any call on a locked track.
"""

from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

import clip_analysis
import clip_audio
import daw
import midi_ops
import native_tools
import project
import repair_steps
import timing
import word_fx

S = clip_audio.S
SHAPES = ("equal_gain", "equal_power", "linear", "slow", "fast")
PLAIN = ("gain_db", "fade_in_s", "fade_out_s", "fade_in_shape", "fade_out_shape", "start_bar", "trim_start_s", "trim_end_s")
NOTE_FIELDS = ("to", "start", "end", "amount", "speed_ms", "vibrato", "drift", "formant")
TUNE_FIELDS = ("amount", "speed_ms", "vibrato", "drift", "transpose", "formant", "scale", "key")
# Named starting points of the pitch correction: {op:'tune', clip, start:'firm'}. Each only sets knobs
# a clip already has, so any of them can be turned afterwards.
CORRECTION_STARTS = {
    "hard": {"name": "Hard tune", "line": "Snaps to the note at once and halves the vibrato: the effect sound.",
             "set": {"amount": 1.0, "speed_ms": 0, "vibrato": 0.5, "drift": 0.3}},
    "firm": {"name": "Firm", "line": "Full correction, quick, with the vibrato kept.",
             "set": {"amount": 1.0, "speed_ms": 40, "vibrato": 1.0, "drift": 0.5}},
    "gentle": {"name": "Gentle", "line": "Most of the way, slowly: the voice keeps its own movement.",
               "set": {"amount": 0.7, "speed_ms": 120, "vibrato": 1.0, "drift": 1.0}},
}
HARMONY_FIELDS = ("steps", "notes", "level_db", "pan", "formant", "delay_ms", "detune_cents", "vibrato", "mute", "from_track")
ADD_FIELDS = ("source", "from_track", "file", "start_bar", "trim_start_s", "trim_end_s", "source_bpm")
OPS = ("add", "set", "level", "copy_level", "crossfade", "split", "remove", "tune", "note", "stretch", "method", "harmony", "pitch_line", "stretch_line", "words", "word", "repair", "reset")
WORD_FIELDS = ("text", "a", "b", "db", "fx")


_ENGINE: clip_audio.ClipCore | None = None


def _engine() -> clip_audio.ClipCore:
    """One core for the life of the process: it keeps what it last heard, so an
    edit does not make it listen to the whole recording again."""
    global _ENGINE
    if _ENGINE is None:
        _ENGINE = clip_audio.ClipCore()
    return _ENGINE


def _number(value: Any, what: str, lo: float, hi: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not np.isfinite(value) or not lo <= value <= hi:
        raise ValueError(f"{what} must be a number from {lo} to {hi}")
    return float(value)


def version(clips: list[dict[str, Any]] | None) -> str:
    """What a reader saw, so a later write can tell whether it still holds."""
    return hashlib.sha256(json.dumps(clips or [], sort_keys=True).encode("utf-8")).hexdigest()[:12]


def _track(song: dict[str, Any], track_id: str) -> dict[str, Any]:
    track = project.get_track(song, track_id)
    etype = (track.get("engine") or {}).get("type", "audio" if track["kind"] == "stem" else "synth")
    if track["kind"] != "stem" and etype != "audio":
        raise ValueError(f"Track '{track_id}' is not a recording; clips are edited on audio tracks.")
    return track


def _with_ids(clips: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """The clips, each with an id. A track without clips plays its whole recording from bar 1."""
    out = copy.deepcopy(clips) if clips else [{"start_bar": 0.0}]
    used = {c.get("id") for c in out}
    n = 1
    for clip in out:
        if not clip.get("id"):
            while f"c{n}" in used:
                n += 1
            clip["id"] = f"c{n}"
            used.add(clip["id"])
    return out


def _find(clips: list[dict[str, Any]], name: Any) -> dict[str, Any]:
    for clip in clips:
        if clip["id"] == name:
            return clip
    raise ValueError(f"Unknown clip '{name}'. This track has: {', '.join(c['id'] for c in clips)}.")


class _Recording:
    """One recording a clip of the track plays, read only when a step needs it."""

    def __init__(self, root: Path, track: dict[str, Any], name: str | None = None):
        self.root, self.track = root, track
        self.source = name or track["source"]
        self._audio: np.ndarray | None = None
        self._seconds: float | None = None

    @property
    def path(self) -> Path:
        return project.resolve_song_asset(self.root, self.source)

    @property
    def seconds(self) -> float:
        if self._seconds is None:
            info = sf.info(str(self.path))
            self._seconds = info.frames / info.samplerate
        return self._seconds

    @property
    def audio(self) -> np.ndarray:
        if self._audio is None:
            self._audio = clip_analysis.source_audio(self.root, self.track, {"source": self.source})
        return self._audio

    def span(self, clip: dict[str, Any]) -> tuple[float, float]:
        end = clip.get("trim_end_s")
        return float(clip.get("trim_start_s", 0.0)), min(self.seconds, self.seconds if end is None else float(end))


class _Recordings:
    """The recording of each clip of a track: the track's, or the clip's own."""

    def __init__(self, root: Path, track: dict[str, Any]):
        self.root, self.track = root, track
        self._held: dict[str, _Recording] = {}

    def __call__(self, clip: dict[str, Any]) -> _Recording:
        name = project.clip_source(self.track, clip)
        if name not in self._held:
            self._held[name] = _Recording(self.root, self.track, name)
        return self._held[name]


def _audios(root: Path, track: dict[str, Any]) -> daw.ClipRecordings:
    """The sound each clip of a track plays, read when asked."""
    return daw.ClipRecordings(root, lambda: clip_analysis.source_audio(root, track), root / ".paw_cache")


def _recorded_bpm(song: dict[str, Any], track: dict[str, Any], clip: dict[str, Any]) -> float:
    return float(clip.get("source_bpm", track.get("source_bpm", song["bpm"])))


def _bar_seconds(song: dict[str, Any]) -> float:
    signature = song.get("time_signature") or [4, 4]
    return midi_ops.beats_per_bar((int(signature[0]), int(signature[1]))) * (60.0 / float(song["bpm"]))


def _length_s(recording: _Recording, song: dict[str, Any], track: dict[str, Any], clip: dict[str, Any]) -> float:
    """How long the clip sounds, after stretch and beat lock."""
    lo, hi = recording.span(clip)
    seconds = hi - lo
    drawn = clip.get("stretch_line")
    if drawn:
        times, factors = zip(*drawn)
        knots = [lo, *(t for t in times if lo < t < hi), hi]
        values = np.interp(knots, times, factors)
        seconds = float(np.sum(np.diff(knots) * (values[1:] + values[:-1]) / 2))
    seconds *= float(clip.get("stretch", 1.0))
    if clip.get("timebase", track.get("timebase", "seconds")) == "beats":
        seconds *= _recorded_bpm(song, track, clip) / float(song["bpm"])
    return seconds


def _clip_recording(recording: _Recording, clip: dict[str, Any]) -> np.ndarray:
    """The stretch of the recording a clip plays; a split clip's is the range it was cut from,
    so both halves are heard alike."""
    lo, hi = clip_audio.print_range(clip) or recording.span(clip)
    return recording.audio[max(0, int(round(lo * S))):max(0, int(round(hi * S)))]


def _switch(clip: dict[str, Any]) -> None:
    """Mark a clip so that its length and pitch are made by the method that suits it."""
    clip["sound"] = project.SOUND_REVISION


def _method(step: dict[str, Any], clip: dict[str, Any]) -> None:
    name = step.get("method")
    if name not in clip_audio.METHODS:
        raise ValueError(f"'method' is one of {', '.join(clip_audio.METHODS)}")
    if name == "auto":
        clip.pop("method", None)
        clip.pop("heard", None)
    else:
        clip["method"] = name
    _switch(clip)


def _heard(clips: list[dict[str, Any]], recordings: _Recordings, engine: clip_audio.ClipCore) -> None:
    """Keep on each switched clip what its recording was heard as, so that a later trim
    or split does not change the method under the person's hands."""
    for clip in clips:
        if not clip_audio.revised(clip) or "method" in clip or "heard" in clip or not recordings(clip).path.is_file():
            continue  # a missing recording is heard once it is back
        audio = _clip_recording(recordings(clip), clip)
        if len(audio):
            clip["heard"] = engine.method({"sound": clip["sound"]}, 0.0, audio)["method"]


def hear(root: Path, track: dict[str, Any], clips: list[dict[str, Any]]) -> None:
    """`_heard` for clips switched outside a clip edit. A missing recording is left for later."""
    _heard(clips, _Recordings(root, track), _engine())


def methods(clips: list[dict[str, Any]], recordings: _Recordings, engine: clip_audio.ClipCore) -> dict[str, dict[str, Any]]:
    """What makes each clip's length and pitch: `chosen` for it ("auto" unless named),
    what it `plays` (None while neither is changed and no method was picked) and whether
    it was stretched or transposed before there was a choice and `kept` that sound."""
    out = {}
    for clip in clips:
        plays = None
        if clip_audio.revised(clip):
            known = "method" in clip or "heard" in clip
            if known or recordings(clip).path.is_file():  # a missing recording is heard once it is back
                audio = np.zeros((1, 2), dtype=np.float32) if known else _clip_recording(recordings(clip), clip)
                plays = engine.method(clip, float(clip.get("trim_start_s", 0.0)), audio)["method"]
        elif clip_audio.moved(clip):
            plays = "voice"
        out[clip["id"]] = {
            "chosen": clip.get("method", "auto"),
            "plays": plays,
            "kept": not clip_audio.revised(clip) and clip_audio.moved(clip),
        }
    return out


def _set(step: dict[str, Any], clip: dict[str, Any], recording: _Recording) -> None:
    values = {k: v for k, v in step.items() if k not in ("op", "clip")}
    unknown = set(values) - set(PLAIN)
    if unknown or not values:
        raise ValueError(f"set takes {', '.join(PLAIN)}")
    for key, value in values.items():
        if value is None:
            clip.pop(key, None)
        elif key.endswith("_shape"):
            if value not in SHAPES:
                raise ValueError(f"A fade shape is one of {', '.join(SHAPES)}")
            clip[key] = value
        elif key == "gain_db":
            clip[key] = _number(value, "Clip gain", -96.0, 24.0)
        elif key == "start_bar":
            clip[key] = _number(value, "start_bar", 0.0, 100000.0)
        else:
            clip[key] = _number(value, key, 0.0, 1e6)
    lo, hi = recording.span(clip)
    if not lo < hi:
        raise ValueError(f"The trim leaves nothing: the recording is {recording.seconds:.3f} s long")


def _drawn(points: Any, recording: _Recording, what: str, lo: float, hi: float) -> list[list[float]]:
    """A pitch or stretch line: [seconds of the recording, value] points in time order."""
    if not isinstance(points, list) or len(points) > 2000:
        raise ValueError(f"A {what} is a list of up to 2000 [seconds, value] points")
    out = []
    for point in points:
        if not isinstance(point, (list, tuple)) or len(point) != 2:
            raise ValueError(f"Each point of a {what} is [seconds, value]")
        out.append([_number(point[0], "A point's time", 0.0, recording.seconds + 1.0), _number(point[1], "A point's value", lo, hi)])
    return sorted(out, key=lambda p: p[0])


def _level(points: Any, recording: _Recording) -> list[list[float]]:
    if not isinstance(points, list) or len(points) > 2000:
        raise ValueError("A level line is a list of up to 2000 [seconds, dB] points")
    out = []
    for point in points:
        if not isinstance(point, (list, tuple)) or len(point) != 2:
            raise ValueError("Each point of a level line is [seconds, dB]")
        out.append([_number(point[0], "A point's time", 0.0, recording.seconds + 1.0), _number(point[1], "A point's level", -96.0, 24.0)])
    return sorted(out)


def _source_bpm(tracks: dict[str, Any], source: Any) -> Any:
    """The tempo the song already holds for a recording: from a track that is it, or a clip that plays it."""
    for other in tracks.values():
        if other.get("source") == source:
            return other.get("source_bpm")
    for other in tracks.values():
        for clip in other.get("clips") or []:
            if clip.get("source") == source:
                return clip.get("source_bpm", other.get("source_bpm"))
    return None


def _add(step: dict[str, Any], clips: list[dict[str, Any]], recordings: _Recordings, song: dict, track: dict) -> None:
    """A clip with a recording of its own, or a further clip of the track's recording."""
    values = {k: v for k, v in step.items() if k != "op"}
    unknown = set(values) - set(ADD_FIELDS)
    if unknown:
        raise ValueError(f"add takes {', '.join(ADD_FIELDS)}")
    if "file" in values:
        raise ValueError("A file from outside the song is added by a clip edit, not proposed")
    if ("source" in values) == ("from_track" in values):
        raise ValueError("add takes 'source' (a recording in the song folder), 'from_track' (the recording of that track) or 'file'; one of them")
    tracks = song.get("tracks") or {}
    if "from_track" in values:
        if values["from_track"] not in tracks:
            raise ValueError(f"'from_track' names a track of this song: {', '.join(tracks)}")
        other = _track(song, values["from_track"])
        source, bpm = other["source"], other.get("source_bpm")
    else:
        source = values["source"]
        bpm = _source_bpm(tracks, source)
    bpm = values.get("source_bpm", bpm)
    n = 1
    while any(c["id"] == f"c{n}" for c in clips):
        n += 1
    clip = {"id": f"c{n}", "start_bar": _number(values.get("start_bar"), "start_bar", 0.0, 100000.0), "source": source}
    project.check_clip_sources(recordings.root, track, [clip])
    if "source" in clip:
        # Kept even where it equals the track's: correcting the track's must not restretch this recording.
        clip["source_bpm"] = float(song["bpm"]) if bpm is None else timing.check_bpm(bpm, "source_bpm")
    for key in ("trim_start_s", "trim_end_s"):
        if values.get(key) is not None:
            clip[key] = _number(values[key], key, 0.0, 1e6)
    recording = recordings(clip)
    lo, hi = recording.span(clip)
    if not lo < hi:
        raise ValueError(f"The trim leaves nothing: the recording is {recording.seconds:.3f} s long")
    clips.append(clip)


def _crossfade(step: dict[str, Any], clips: list[dict[str, Any]], recordings: _Recordings, song: dict, track: dict) -> None:
    """Overlap two clips and fade one into the other over the overlap."""
    a, b = _find(clips, step.get("clip")), _find(clips, step.get("with"))
    if a is b:
        raise ValueError("A crossfade needs two clips")
    if float(a.get("start_bar", 0.0)) > float(b.get("start_bar", 0.0)):
        a, b = b, a
    shape = step.get("shape", "equal_gain")
    if shape not in SHAPES:
        raise ValueError(f"A fade shape is one of {', '.join(SHAPES)}")
    bar = _bar_seconds(song)
    length = _length_s(recordings(a), song, track, a)
    end = float(a.get("start_bar", 0.0)) * bar + length
    begin = float(b.get("start_bar", 0.0)) * bar
    if step.get("seconds") is None:
        seconds = end - begin
        if seconds <= 0:
            raise ValueError("These clips don't overlap; give 'seconds' to overlap them")
    else:
        seconds = _number(step["seconds"], "Crossfade length", 0.001, 60.0)
        lo, _hi = recordings(b).span(b)
        # The later clip starts earlier, showing more of the recording before its trim.
        move = seconds - (end - begin)
        if lo - move < -1e-9 or begin - move < -1e-9:
            raise ValueError("There is not enough recording before the second clip for a crossfade that long")
        b["trim_start_s"] = round(lo - move, 6)
        b["start_bar"] = (begin - move) / bar
    a["fade_out_s"], a["fade_out_shape"] = seconds, shape
    b["fade_in_s"], b["fade_in_shape"] = seconds, shape


def _split(step: dict[str, Any], clips: list[dict[str, Any]], recordings: _Recordings, song: dict, track: dict) -> None:
    clip = _find(clips, step.get("clip"))
    lo, hi = recordings(clip).span(clip)
    at = _number(step.get("at_s"), "at_s (seconds of the recording)", lo + 0.001, hi - 0.001)
    if any(k in clip for k in ("stretch", "stretch_line")) or any("start" in n or "end" in n for n in clip.get("notes", [])):
        raise ValueError("Split before changing timing, or reset the timing first")
    if clip.get("timebase", track.get("timebase", "seconds")) == "beats":
        ratio = _recorded_bpm(song, track, clip) / float(song["bpm"])
    else:
        ratio = 1.0
    seconds = (at - lo) * ratio
    # A fade belongs to one clip: cut through it and the two halves would not sound as before.
    if seconds < float(clip.get("fade_in_s", 0.0)) or (hi - at) * ratio < float(clip.get("fade_out_s", 0.0)):
        raise ValueError("Split outside the fades, or shorten the fade first")
    # One word's tail cannot be taken out of a warped print again.
    if ratio != 1.0 and any(w.get("fx") for w in clip.get("words") or []):
        raise ValueError("This clip is beat-locked: split it before adding effects to words")
    # An effect on a word is made whole by one half, so the cut may not go through it.
    for word in clip.get("words") or []:
        fx = word.get("fx") or {}
        edge = word_fx.EDGE_S if any(k in fx for k in ("pitch", "double", "harmony")) else 0.0
        lead = max(edge, word_fx.SWELL_S if "reverse" in fx else 0.0)
        if fx and word["a"] - lead < at < word["b"] + edge:
            raise ValueError(f"Split between words: this cut goes through an effect on “{word['text']}”")
    held = clip.get("print") or [lo, hi]
    # The range both halves are printed from, and the bar the clip sat on when first split.
    sat = held[2] if len(held) > 2 else float(clip.get("start_bar", 0.0))
    clip["print"] = [min(held[0], lo), max(held[1], hi), sat]
    right = copy.deepcopy(clip)
    n = 1
    while any(c["id"] == f"c{n}" for c in clips):
        n += 1
    right["id"] = f"c{n}"
    right["trim_start_s"] = at
    # On the very sample where the left half ends, counted as the print is cut.
    bar_s = _bar_seconds(song)
    origin = max(0, int(round(clip["print"][0] * S)))
    offset = [clip_audio.warped_frame(int(round(t * S)) - origin, ratio) for t in (lo, at)]
    right["start_bar"] = (int(round(float(clip.get("start_bar", 0.0)) * bar_s * S)) + offset[1] - offset[0]) / S / bar_s
    clip["trim_end_s"] = at
    for key in ("fade_out_s", "fade_out_shape"):
        clip.pop(key, None)
    for key in ("fade_in_s", "fade_in_shape"):
        right.pop(key, None)
    clips.insert(clips.index(clip) + 1, right)


def _repair(step: dict[str, Any], clip: dict[str, Any], song: dict, track_id: str) -> None:
    for change in (step.get("add"), step.get("set")):
        other = change.get("from") if isinstance(change, dict) else None
        if other is None:
            continue
        if other == track_id:
            raise ValueError("'from' is the track that leaks in, not this one")
        if other not in song["tracks"]:
            raise ValueError(f"'from' names a track of this song: {', '.join(t for t in song['tracks'] if t != track_id)}")
        _track(song, other)
    repair_steps.apply_op(step, clip)


def notes_of(root: Path, track: dict[str, Any], clip: dict[str, Any], engine: clip_audio.ClipCore | None = None) -> list[dict[str, Any]]:
    """The clip's notes: as kept on it once one was edited, else as sung."""
    if clip.get("notes"):
        return copy.deepcopy(clip["notes"])
    found = clip_analysis.analyze(root, track, clip, engine)
    return [{"a": n["a"], "b": n["b"], "pitch": n["pitch"]} for n in found["notes"]]


def _note(step: dict[str, Any], clip: dict[str, Any], recording: _Recording, engine: clip_audio.ClipCore) -> None:
    notes = notes_of(recording.root, recording.track, clip, engine)
    index = step.get("note")
    if isinstance(index, bool) or not isinstance(index, int) or not 0 <= index < len(notes):
        raise ValueError(f"'note' is an index from 0 to {len(notes) - 1}" if notes else "No sung notes were found in this clip")
    note = notes[index]
    if step.get("reset"):
        for key in NOTE_FIELDS:
            note.pop(key, None)
    values = {k: v for k, v in step.items() if k not in ("op", "clip", "note", "reset")}
    unknown = set(values) - set(NOTE_FIELDS)
    if unknown:
        raise ValueError(f"A note takes {', '.join(NOTE_FIELDS)}")
    for key, value in values.items():
        if value is None:
            note.pop(key, None)
        else:
            note[key] = _number(value, key, -1e6, 1e6)
    a, b = note.get("start", note["a"]), note.get("end", note["b"])
    if not b - a >= 0.02:
        raise ValueError("A note is at least 20 ms long")
    clip["notes"] = notes


def _tune(step: dict[str, Any], clip: dict[str, Any], song: dict) -> None:
    values = {k: v for k, v in step.items() if k not in ("op", "clip")}
    named = values.pop("start", None)
    if named is not None:
        if named not in CORRECTION_STARTS:
            raise ValueError(f"start is one of {', '.join(CORRECTION_STARTS)}")
        values = {**CORRECTION_STARTS[named]["set"], **values}
    unknown = set(values) - set(TUNE_FIELDS)
    if unknown or not values:
        raise ValueError(f"tune takes start or {', '.join(TUNE_FIELDS)}")
    tune = dict(clip.get("tune") or {})
    for key, value in values.items():
        if value is None:
            tune.pop(key, None)
        else:
            tune[key] = value
    # Correction without a named scale follows the song's key.
    if tune.get("amount") and "scale" not in tune:
        found = clip_analysis.song_key(song.get("key"))
        if found:
            tune["key"], tune["scale"] = found
    if tune:
        clip["tune"] = tune
    else:
        clip.pop("tune", None)


def _harmony(step: dict[str, Any], clip: dict[str, Any], song: dict) -> None:
    voices = copy.deepcopy(clip.get("harmonies") or [])

    def fields(value: Any) -> dict[str, Any]:
        if not isinstance(value, dict) or set(value) - set(HARMONY_FIELDS):
            raise ValueError(f"A harmony voice takes {', '.join(HARMONY_FIELDS)}")
        return value

    if "add" in step:
        voices.append(dict(fields(step["add"])))
        if "steps" not in voices[-1] and "notes" not in voices[-1]:
            voices[-1]["steps"] = 2
        # A third needs a scale to be major or minor.
        tune = dict(clip.get("tune") or {})
        found = clip_analysis.song_key(song.get("key"))
        if "scale" not in tune and found:
            tune["key"], tune["scale"] = found
            clip["tune"] = tune
    else:
        index = step.get("index")
        if isinstance(index, bool) or not isinstance(index, int) or not 0 <= index < len(voices):
            raise ValueError(f"'index' names one of this clip's {len(voices)} harmony voices")
        if step.get("remove"):
            del voices[index]
        else:
            change = fields(step.get("set"))
            for key, value in change.items():
                if value is None:
                    voices[index].pop(key, None)
                else:
                    voices[index][key] = value
            if "steps" in change:
                voices[index].pop("notes", None)
            if "notes" in change:
                voices[index].pop("steps", None)
    if voices:
        clip["harmonies"] = voices
    else:
        clip.pop("harmonies", None)


def _roll_notes(root: Path, song: dict[str, Any], track: dict[str, Any], clip: dict[str, Any], name: Any, engine: clip_audio.ClipCore) -> list[dict[str, float]]:
    """A MIDI track's notes as times of the recording, where this clip plays them."""
    source = project.get_track(song, str(name))
    if source["kind"] != "midi":
        raise ValueError(f"'{name}' is not a MIDI track")
    bar_s = _bar_seconds(song)
    clip_timing = daw._clip_timing(dict(track, clips=[clip]), float(song["bpm"]))
    audio = clip_analysis.source_audio(root, track, clip)
    part = clip_audio.piece(engine, clip, lambda c: daw._clip_source(audio, c, bar_s, clip_timing), bar_s, clip_timing, root / ".paw_cache", 60.0 / float(song["bpm"]))
    if part is None:
        raise ValueError("This clip plays nothing")
    lo = part["from_s"]
    times = np.arange(lo, lo + part["source_frames"] / clip_audio.S, 0.005)
    lands = part["start_s"] + engine.place(clip_audio.mix_spec(clip, part, 0), times)
    beat = 60.0 / float(song["bpm"])
    notes = []
    # Where notes sound together the voice takes the highest.
    for on, beats, pitch, _ in sorted(native_tools.track_notes(root, song, str(name)), key=lambda n: -n[2]):
        a, b = on * beat, (on + beats) * beat
        if b <= lands[0] or a >= lands[-1]:
            continue
        start, end = np.interp([a, b], lands, times)
        if end - start > 0.01:
            notes.append({"a": round(float(start), 4), "b": round(float(end), 4), "pitch": float(pitch)})
    if not notes:
        raise ValueError(f"'{name}' has no notes while this clip plays")
    return notes


def _word(entry: Any, recording: _Recording) -> dict[str, Any]:
    if not isinstance(entry, dict):
        raise ValueError("A word is {a, b, text}")
    text = str(entry.get("text", "")).strip()
    if not 1 <= len(text) <= 80:
        raise ValueError("A word's text is 1 to 80 characters")
    a = _number(entry.get("a"), "Word start (seconds of the recording)", 0.0, recording.seconds)
    b = _number(entry.get("b"), "Word end", a, recording.seconds + 0.05)
    out: dict[str, Any] = {"a": round(a, 3), "b": round(min(b, recording.seconds), 3), "text": text}
    if out["b"] - out["a"] < 0.01:
        raise ValueError(f"The word '{text}' is shorter than 10 ms")
    if entry.get("p") is not None:
        out["p"] = round(_number(entry["p"], "Word confidence", 0.0, 1.0), 2)
    if entry.get("unsure"):
        out["unsure"] = True
    if entry.get("db"):
        out["db"] = round(_number(entry["db"], "Word level (dB)", -36.0, 12.0), 1)
    if entry.get("fx"):
        fx = word_fx.check(entry["fx"])
        if fx:
            out["fx"] = fx
    return out


def _same_word(a: str, b: str) -> bool:
    plain = lambda t: "".join(c for c in t.casefold() if c.isalnum())
    return plain(a) == plain(b)


def _words(step: dict[str, Any], clip: dict[str, Any], recording: _Recording) -> None:
    if step["op"] == "words":
        given = step.get("words")
        if not isinstance(given, list) or len(given) > 2000:
            raise ValueError("words is a list of up to 2000 {a, b, text}")
        found = sorted((_word(entry, recording) for entry in given), key=lambda w: w["a"])
        if found:
            clip["words"] = found
        else:
            clip.pop("words", None)
        return
    words = clip.get("words") or []
    index = step.get("index")
    if not isinstance(index, int) or isinstance(index, bool) or not 0 <= index < len(words):
        raise ValueError(f"index is a word from 0 to {len(words) - 1}")
    if step.get("remove"):
        del words[index]
        if not words:
            clip.pop("words", None)
        return
    changes = step.get("set")
    if not isinstance(changes, dict) or not changes or set(changes) - set(WORD_FIELDS):
        raise ValueError(f"set takes {', '.join(WORD_FIELDS)}")
    # The same word again gets the same level and effects; text and timing are each word's own.
    targets = [index]
    if step.get("same"):
        if set(changes) - {"db", "fx"}:
            raise ValueError("'same' applies a level or an effect to every such word")
        targets = [i for i, w in enumerate(words) if _same_word(w["text"], words[index]["text"])]
    for i in targets:
        word = dict(words[i])
        for key, value in changes.items():
            if key == "fx":
                if not isinstance(value, dict):
                    raise ValueError("fx is {name: amount}; 0 or null takes one away")
                word["fx"] = {**word.get("fx", {}), **value}
            else:
                word[key] = value
        # A word a person set by hand is no longer in doubt.
        if set(changes) & {"text", "a", "b"}:
            word.pop("unsure", None)
            word.pop("p", None)
        words[i] = _word(word, recording)
    clip["words"] = sorted(words, key=lambda w: w["a"])


def apply(root: Path, song: dict[str, Any], track_id: str, ops: list[dict[str, Any]], engine: clip_audio.ClipCore | None = None) -> list[dict[str, Any]]:
    """The clips of `track_id` after `ops`, checked by the engine; nothing is saved."""
    track = _track(song, track_id)
    if not isinstance(ops, list) or not ops or not all(isinstance(o, dict) for o in ops):
        raise ValueError("ops is a list of steps, each with an 'op'")
    engine = engine or _engine()
    clips = _with_ids(track.get("clips"))
    recordings = _Recordings(root, track)
    for step in ops:
        name = step.get("op")
        if name not in OPS:
            raise ValueError(f"Unknown step '{name}'. Known: {', '.join(OPS)}.")
        if name == "add":
            _add(step, clips, recordings, song, track)
            continue
        if name == "crossfade":
            _crossfade(step, clips, recordings, song, track)
            continue
        if name == "split":
            _split(step, clips, recordings, song, track)
            continue
        clip = _find(clips, step.get("clip") or (clips[0]["id"] if len(clips) == 1 else None))
        recording = recordings(clip)
        was_moved = clip_audio.moved(clip)
        if name == "set":
            _set(step, clip, recording)
        elif name == "level":
            points = _level(step.get("points"), recording)
            if points:
                clip["level"] = points
            else:
                clip.pop("level", None)
        elif name in ("pitch_line", "stretch_line"):
            lo, hi = (-24.0, 24.0) if name == "pitch_line" else (0.5, 2.0)
            points = _drawn(step.get("points"), recording, name.replace("_", " "), lo, hi)
            if points:
                clip[name] = points
            else:
                clip.pop(name, None)
        elif name == "copy_level":
            origin = _find(clips, step.get("from"))
            if not origin.get("level"):
                raise ValueError(f"Clip '{origin['id']}' has no level line to copy")
            # Pasted so that its first point lands at 'at_s', or as far into this clip as it was into that one.
            first = origin["level"][0][0]
            at = step.get("at_s")
            at = recording.span(clip)[0] + first - recordings(origin).span(origin)[0] if at is None else _number(at, "at_s", 0.0, recording.seconds)
            clip["level"] = _level([[max(0.0, t - first + at), db] for t, db in origin["level"]], recording)
        elif name == "remove":
            if len(clips) == 1:
                raise ValueError("The last clip stays; mute the track instead")
            clips.remove(clip)
            continue
        elif name in ("words", "word"):
            _words(step, clip, recording)
        elif name == "tune":
            _tune(step, clip, song)
        elif name == "note":
            _note(step, clip, recording, engine)
        elif name == "stretch":
            factor = _number(step.get("factor"), "Stretch (length against the recording)", 0.5, 2.0)
            if factor == 1.0:
                clip.pop("stretch", None)
            else:
                clip["stretch"] = factor
        elif name == "method":
            _method(step, clip)
        elif name == "harmony":
            added = step.get("add")
            if isinstance(added, dict) and "track" in added:
                rest = {k: v for k, v in added.items() if k != "track"}
                step = dict(step, add=dict(rest, notes=_roll_notes(root, song, track, clip, added["track"], engine), from_track=str(added["track"])))
            _harmony(step, clip, song)
        elif name == "repair":
            _repair(step, clip, song, track_id)
        elif name == "reset":
            for key in ("repair", "level", "words", "tune", "notes", "stretch", "harmonies", "pitch_line", "stretch_line", "print", "gain_db", "fade_in_s", "fade_out_s", "fade_in_shape", "fade_out_shape", *clip_audio.METHOD_KEYS):
                clip.pop(key, None)
        clip["edit"] = 1
        # A clip stretched or transposed from here on gets the method that suits it; one that
        # already was keeps its sound until a method is picked for it.
        if clip_audio.moved(clip) and not was_moved and "sound" not in clip:
            _switch(clip)
    for clip in clips:
        clip["edit"] = 1
        engine.check(clip)
    _heard(clips, recordings, engine)
    return clips


def _transposed(clips: list[dict[str, Any]] | None) -> dict[str, float]:
    """The clips transposed by the one-voice pass: those that keep its sound, and those made by that method."""
    return {c["id"]: c["tune"]["transpose"] for c in _with_ids(clips)
            if (c.get("tune") or {}).get("transpose")
            and (not clip_audio.revised(c) or c.get("method", c.get("heard")) == "voice")}


def _chord_warnings(root: Path, track: dict[str, Any], clips: list[dict[str, Any]], transposed: dict[str, float]) -> list[str]:
    return [
        f"Clip {clip['id']}: this does not sound like one voice (chords, or several notes at once), and it is transposed "
        "by the one-voice method, which leaves much of it at the old pitch and can damage it. Pick the method Chords "
        'for this clip (method "chords").'
        for clip in _with_ids(clips)
        if clip["id"] in transposed and not project.lost_recording(root, clip) and not clip_analysis.one_voice(root, track, clip)
    ]


def _taken_in(root: Path, track_id: str, ops: list[dict[str, Any]], base: str | None) -> list[dict[str, Any]]:
    """`ops` with every added `file` from elsewhere copied into the song as a recording. Done before
    the song's lock is taken, and only when the edit can be made at all."""
    if not isinstance(ops, list) or not any(isinstance(o, dict) and o.get("op") == "add" and "file" in o for o in ops):
        return ops
    song = project.assert_unlocked(root, track_id)
    track = _track(song, track_id)
    if base is not None and base != version(track.get("clips")):
        raise ValueError(f"The clips changed since they were read (you read {base}, they are now {version(track.get('clips'))}). Read them again.")
    out = []
    for step in ops:
        if isinstance(step, dict) and step.get("op") == "add" and "file" in step:
            if "source" in step or "from_track" in step:
                raise ValueError("add takes 'source', 'from_track' or 'file'; one of them")
            _number(step.get("start_bar"), "start_bar", 0.0, 100000.0)
            step = {**{k: v for k, v in step.items() if k != "file"}, "source": add_file(root, step["file"])}
        out.append(step)
    return out


def add_file(root: Path, file: Any, name: str | None = None) -> str:
    """Copy a sound file into the song as a recording and return its path there. The file itself is
    only read. Raises when it is not audio that can be read."""
    import ingest

    given = Path(str(file))
    if not given.is_absolute() or not given.is_file():
        raise ValueError(f"'file' is the full path of a sound file: {file}")
    try:
        found = ingest.import_audio(root, given, name or given.stem)
    except RuntimeError as exc:
        raise ValueError(f"{name or given.name} could not be read as sound: {exc}") from None
    return Path(found["file"]).resolve().relative_to(Path(root).resolve()).as_posix()


def edit(song_dir: Path, track_id: str, ops: list[dict[str, Any]], base: str | None = None) -> dict[str, Any]:
    """Apply `ops` as one change, one Undo step."""
    ops = _taken_in(Path(song_dir), track_id, ops, base)
    with project.song_edit(song_dir) as root:
        song = project.assert_unlocked(root, track_id)
        track = _track(song, track_id)
        before = copy.deepcopy(track.get("clips"))
        if base is not None and base != version(before):
            raise ValueError(f"The clips changed since they were read (you read {base}, they are now {version(before)}). Read them again.")
        clips = apply(root, song, track_id, ops)
        track["clips"] = clips
        project._check_track_timing(track, song["bpm"])
        project.save_song(root, song)
    was = _transposed(before)
    moved = {key: value for key, value in _transposed(clips).items() if was.get(key) != value}
    warnings = _chord_warnings(root, track, clips, moved) if moved else []
    return {"before": {"clips": before}, "clips": clips, "base": version(clips), **({"warnings": warnings} if warnings else {})}


def describe(song_dir: Path, track_id: str, notes: bool = False, curves: bool = False) -> dict[str, Any]:
    """A track's clips as they are, with `notes` what is sung in each, and with
    `curves` also the pitch every 5 ms, as sung and as the clip now sings it."""
    root = Path(song_dir)
    song = project.load_song(root)
    track = _track(song, track_id)
    recording = _Recording(root, track)
    clips = _with_ids(track.get("clips"))
    out = {
        "track": track_id,
        "base": version(track.get("clips")),
        "seconds": round(recording.seconds, 6),
        "bar_seconds": _bar_seconds(song),
        "locked": bool(track.get("locked")),
        "clips": clips,
        "correction_starts": CORRECTION_STARTS,
    }
    recordings = _Recordings(root, track)
    out["recordings"] = {
        clip["id"]: {"source": recordings(clip).source,
                     "seconds": round(recordings(clip).seconds, 6) if recordings(clip).path.is_file() else None}
        for clip in clips
    }
    engine = _engine()
    out["methods"] = methods(clips, recordings, engine)
    transposed = _transposed(clips)
    warnings = _chord_warnings(root, track, clips, transposed) if transposed else []
    if warnings:
        out["warnings"] = warnings
    if notes or curves:
        out["sung"] = {}
        for clip in clips:
            if project.lost_recording(root, clip):
                continue
            found = clip_analysis.analyze(root, track, clip, engine)
            key = clip_analysis.suggest_key(found["notes"])
            tune = clip.get("tune") or {}
            named = clip_analysis.song_key(song.get("key")) or key or ("C", "chromatic")
            entry = out["sung"][clip["id"]] = {
                "from_s": found["from_s"],
                "notes": notes_of(root, track, clip, engine),
                "sung_key": None if key is None else {"key": key[0], "scale": key[1]},
                "suggest": clip_analysis.suggest_correction(found["notes"], tune.get("key") or named[0], tune.get("scale") or named[1]),
            }
            if curves:
                entry.update(hop_s=found["hop_s"], midi=found["midi"], sings=clip_analysis.sings(engine, recordings(clip).audio, clip, entry["notes"], root / ".paw_cache"))
    return out


def _waiting(root: Path, audio: np.ndarray, clip: dict[str, Any]) -> list[dict[str, Any]] | None:
    """The repair steps a clip can be played with at once, or None when all of them are printed."""
    steps = repair_steps.active(clip)
    if not steps:
        return None
    audio = daw._whole(audio)
    done = repair_steps.printed(audio, steps, root / ".paw_cache", other=repair_steps.other_in(root))
    return steps[:done] if done < len(steps) else None


def _long_prints(root: Path, song: dict, track: dict, audio: daw.ClipRecordings, clips: list[dict[str, Any]]) -> list[str]:
    """The clips whose stretch or transpose takes long and is not printed yet."""
    bar_s = _bar_seconds(song)
    clip_timing = daw._clip_timing(dict(track, clips=clips), float(song["bpm"]))
    return [
        clip["id"] for clip in clips
        if clip_audio.slow(_engine(), clip, lambda c: daw._clip_source(daw._repaired(audio(c), c, root / ".paw_cache"), c, bar_s, clip_timing), bar_s, clip_timing, root / ".paw_cache")
    ]


def unprinted(song_dir: Path, track_id: str, long: bool = False) -> list[str]:
    """The clips of a track with a repair still to be printed, and with `long` also
    those with a long stretch or transpose still to be printed."""
    root = Path(song_dir)
    song = project.load_song(root)
    track = _track(song, track_id)
    clips = [clip for clip in _with_ids(track.get("clips")) if not project.lost_recording(root, clip)]
    if not any(repair_steps.active(clip) or (long and clip_audio.moved(clip)) for clip in clips):
        return []
    audio = _audios(root, track)
    waiting = [clip["id"] for clip in clips if repair_steps.active(clip) and _waiting(root, audio(clip), clip) is not None]
    if long:
        waiting += _long_prints(root, song, track, audio, [clip for clip in clips if clip["id"] not in waiting])
    return waiting


def print_repairs(song_dir: Path, track_id: str, long: bool = False) -> list[str]:
    """Print every repair of a track's clips, and with `long` every long stretch or
    transpose, so that nothing after this waits for one."""
    root = Path(song_dir)
    song = project.load_song(root)
    track = _track(song, track_id)
    audio = _audios(root, track)
    clips = [clip for clip in _with_ids(track.get("clips")) if not project.lost_recording(root, clip)]
    done = []
    for clip in clips:
        if repair_steps.active(clip):
            daw._repaired(audio(clip), clip, root / ".paw_cache")
            done.append(clip["id"])
    slow = _long_prints(root, song, track, audio, clips) if long else []
    if slow:
        parts(root, track_id)
    return done + [name for name in slow if name not in done]


def warm(song_dir: Path, track_id: str) -> list[str]:
    """Hear the long clips of a track now, so that the first stretch or transpose of
    one does not wait for it: the engine keeps what it heard. Changes nothing."""
    root = Path(song_dir)
    song = project.load_song(root)
    track = _track(song, track_id)
    bar_s = _bar_seconds(song)
    clips = _with_ids(track.get("clips"))
    clip_timing = daw._clip_timing(dict(track, clips=clips), float(song["bpm"]))
    audio = _audios(root, track)
    engine = _engine()
    heard = []
    for clip in clips:
        if project.lost_recording(root, clip):
            continue
        found = daw._clip_source(audio(clip), clip, bar_s, clip_timing)
        if found is None or len(found[0]) <= clip_audio.SLOW_S * S or repair_steps.active(clip):
            continue
        seg = np.ascontiguousarray(found[0], dtype=np.float32)
        name = clip.get("method") or clip.get("heard") or engine.method({"sound": clip_audio.CLIP_SOUND}, 0.0, seg)["method"]
        # One frame of a slightly longer clip makes the engine listen to all of it.
        engine.voice_range({"sound": clip_audio.CLIP_SOUND, "method": name, "stretch": 1.01}, 0.0, seg, 0, 1)
        heard.append(clip["id"])
    return heard


def parts(song_dir: Path, track_id: str, clips: list[dict[str, Any]] | None = None, wait: bool = True,
          at_s: float | None = None) -> dict[str, Any]:
    """What Live needs to lay the track itself: each clip's audio before its gain.

    `clips` may be a draft the page is showing before it is saved. The files are
    float WAVs under .paw_cache/clips; Live runs the same core over them. With
    `wait` false a repair that isn't printed yet is left out: that part says
    "printing", and `print_repairs` makes it. A clip whose own recording is
    missing has no part and is named in "missing". With `at_s` as well, the playhead's
    place in the song, a long stretch or transpose not yet printed gives the part
    around it: "window" says where it lies in the clip's "frames".
    """
    root = Path(song_dir)
    song = project.load_song(root)
    track = _track(song, track_id)
    draft = _with_ids(clips if clips is not None else track.get("clips"))
    bar_s = _bar_seconds(song)
    clip_timing = daw._clip_timing(dict(track, clips=draft), float(song["bpm"]))
    engine = _engine()
    audio = _audios(root, track)
    loop = song.get("loop") or {}
    loop_end = None
    if loop.get("enabled"):
        end_bar = loop.get("end_bar")
        loop_end = int(round((song["bars"] if end_bar is None else float(end_bar)) * bar_s * S))
    out = []
    printing = []
    missing = []
    for clip in draft:
        engine.check(clip)
        if loop_end is not None and int(round(float(clip.get("start_bar", 0.0)) * bar_s * S)) >= loop_end:
            continue
        if project.lost_recording(root, clip):
            missing.append({"clip": clip["id"], "source": clip["source"]})
            continue
        ready = None if wait or not repair_steps.active(clip) else _waiting(root, audio(clip), clip)
        heard = daw._repaired(audio(clip), clip if ready is None else dict(clip, repair=ready), root / ".paw_cache")
        part = clip_audio.piece(engine, clip, lambda c: daw._clip_source(heard, c, bar_s, clip_timing), bar_s, clip_timing, root / ".paw_cache", 60.0 / float(song["bpm"]),
                                at_s=None if wait else at_s)
        if part is None:
            continue
        window = part.get("window")
        digest = hashlib.sha256(part["audio"].tobytes())
        if window:
            digest.update(json.dumps(window).encode("utf-8"))
        name = "part_" + digest.hexdigest()[:24] + ".wav"
        path = root / ".paw_cache" / "clips" / name
        if not path.is_file():
            clip_audio._write_wav(path, part["audio"])
        out.append({"clip": clip, "file": name, "frames": window["frames"] if window else len(part["audio"]), **{k: part[k] for k in ("from_s", "source_frames", "warp", "start_s")}})
        if window:
            out[-1].update(window={"first": window["first"], "frames": len(part["audio"])}, printing=True)
            printing.append(clip["id"])
        if ready is not None:
            out[-1]["printing"] = True
            if clip["id"] not in printing:
                printing.append(clip["id"])
    # Plug-in effects are printed into the stem, so Live can't lay the clips under them.
    printed = daw._printed_track(track).get("fx") or []
    return {"track": track_id, "base": version(track.get("clips")), "live": not printed, "core": engine.sha256, "parts": out, "printing": printing, "missing": missing}
