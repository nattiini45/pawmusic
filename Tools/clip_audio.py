"""A recording's clips as they are heard: trim, pitch and time, beat lock, then
gain, fades and level lines.

The edits are steps kept on the clip; the recording is never written. Pitch,
time, gain and fades run in the sound core, the same build Live runs, so a clip
sounds the same in Studio and in the export. Only clips on a track that has been
edited here go this way; other songs keep the render they had.
"""

from __future__ import annotations

import ctypes
import hashlib
import json
import os
from pathlib import Path
import tempfile
from typing import Any, Callable

import numpy as np
import soundfile as sf

import timing
import word_fx

S = 48000
# The clip edits that change the audio before its gain, so it is printed again.
VOICE_KEYS = ("tune", "notes", "stretch", "harmonies", "pitch_line", "stretch_line")
# What decides how those edits are made.
METHOD_KEYS = ("method", "heard", "sound")
# The methods by the names a clip holds; "auto" (or none) takes the one that suits the recording.
METHODS = ("auto", "chords", "smooth", "waveform", "drums", "voice")
# A clip marked with this sound revision is made by its method; one without keeps the
# one-voice pass it always had (engine/CONTRACT.md, "Sound revisions").
CLIP_SOUND = 3


def revised(clip: dict[str, Any]) -> bool:
    return clip.get("sound", 1) >= CLIP_SOUND


def moved(clip: dict[str, Any]) -> bool:
    """Whether the clip's length or pitch differs from its recording."""
    return bool(
        clip.get("stretch", 1.0) != 1.0
        or any(value != 1.0 for _, value in clip.get("stretch_line") or [])
        or (clip.get("tune") or {}).get("transpose")
        or any(value for _, value in clip.get("pitch_line") or [])
        or any("start" in note or "end" in note for note in clip.get("notes") or [])
    )


class ClipCore:
    """The clip functions of engine/paw-core.wasm."""

    def __init__(self, core=None):
        if core is None:
            import core_host

            core = core_host.Core()
        self.core = core

    @property
    def sha256(self) -> str:
        return self.core.sha256

    def _text(self) -> str:
        length = self.core.call("paw_clip_text_len")
        return ctypes.string_at(self.core._base() + self.core.call("paw_clip_text"), length).decode("utf-8")

    def _spec(self, value: dict[str, Any]) -> tuple[int, int]:
        data = json.dumps(value, allow_nan=False).encode("utf-8")
        pointer = self.core.call("paw_alloc", len(data))
        ctypes.memmove(self.core._base() + pointer, data, len(data))
        return pointer, len(data)

    def _buffer(self, audio: np.ndarray) -> tuple[int, int]:
        count = audio.size
        # Held by name: a converted copy must outlive the copy into the core.
        floats = np.ascontiguousarray(audio, dtype=np.float32)
        pointer = self.core.call("paw_clip_buffer", count)
        ctypes.memmove(self.core._base() + pointer, floats.ctypes.data, count * 4)
        return pointer, count

    def _read(self, pointer: int, frames: int) -> np.ndarray:
        raw = ctypes.string_at(self.core._base() + pointer, frames * 8)
        return np.frombuffer(raw, dtype=np.float32).reshape(-1, 2).copy()

    def check(self, clip: dict[str, Any]) -> None:
        """Raise ValueError with a plain reason when the engine can't play this clip."""
        spec, size = self._spec({"clip": clip})
        try:
            if self.core.call("paw_clip_check", spec, size):
                raise ValueError(self._text())
        finally:
            self.core.call("paw_free", spec, size)

    def voice_frames(self, clip: dict[str, Any], from_s: float, frames: int, lock: list | None = None) -> int:
        """Length after pitch and time edits, or 0 when they leave the audio as it is."""
        spec, size = self._spec({"clip": clip, "from_s": from_s, "lock": lock or []})
        try:
            out = self.core.call("paw_clip_voice_frames", spec, size, frames)
        finally:
            self.core.call("paw_free", spec, size)
        if out < 0:
            raise ValueError(self._text())
        return int(out)

    def voice(self, clip: dict[str, Any], from_s: float, audio: np.ndarray, lock: list | None = None) -> np.ndarray:
        frames = self.voice_frames(clip, from_s, len(audio), lock)
        if not frames:
            return audio
        spec, size = self._spec({"clip": clip, "from_s": from_s, "lock": lock or []})
        source, count = self._buffer(audio)
        out = self.core.call("paw_clip_buffer", frames * 2)
        try:
            if self.core.call("paw_clip_voice", spec, size, source, len(audio), out, frames):
                raise ValueError(self._text())
            return self._read(out, frames)
        finally:
            self.core.call("paw_free", spec, size)
            self.core.call("paw_clip_buffer_free", source, count)
            self.core.call("paw_clip_buffer_free", out, frames * 2)

    def voice_range(self, clip: dict[str, Any], from_s: float, audio: np.ndarray, first: int, frames: int, lock: list | None = None) -> np.ndarray:
        """Frames `first .. first + frames` of what `voice` gives, made on their own."""
        spec, size = self._spec({"clip": clip, "from_s": from_s, "lock": lock or []})
        source, count = self._buffer(audio)
        out = self.core.call("paw_clip_buffer", max(1, frames * 2))
        try:
            if self.core.call("paw_clip_voice_range", spec, size, source, len(audio), first, out, frames):
                raise ValueError(self._text())
            return self._read(out, frames)
        finally:
            self.core.call("paw_free", spec, size)
            self.core.call("paw_clip_buffer_free", source, count)
            self.core.call("paw_clip_buffer_free", out, max(1, frames * 2))

    def method(self, clip: dict[str, Any], from_s: float, audio: np.ndarray) -> dict[str, Any]:
        """The method the clip is made by: {"method": name, "revised": bool}."""
        spec, size = self._spec({"clip": clip, "from_s": from_s})
        source, count = self._buffer(audio)
        try:
            if self.core.call("paw_clip_method", spec, size, source, len(audio)):
                raise ValueError(self._text())
            return json.loads(self._text())
        finally:
            self.core.call("paw_free", spec, size)
            self.core.call("paw_clip_buffer_free", source, count)

    def place(self, spec: dict[str, Any], seconds: np.ndarray) -> np.ndarray:
        """Where each time of the recording lies in the clip's sound, in seconds."""
        data, size = self._spec(spec)
        count = len(seconds)
        floats = np.ascontiguousarray(seconds, dtype=np.float32)
        times = self.core.call("paw_clip_buffer", count)
        try:
            ctypes.memmove(self.core._base() + times, floats.ctypes.data, count * 4)
            if self.core.call("paw_clip_place", data, size, times, count):
                raise ValueError(self._text())
            return np.frombuffer(ctypes.string_at(self.core._base() + times, count * 4), dtype=np.float32).astype(np.float64)
        finally:
            self.core.call("paw_free", data, size)
            self.core.call("paw_clip_buffer_free", times, count)

    def mix(self, spec: dict[str, Any], audio: np.ndarray, track: np.ndarray) -> None:
        """Add one clip onto `track` (frames, 2), in place."""
        data, size = self._spec(spec)
        source, count = self._buffer(audio)
        target, total = self._buffer(track)
        try:
            if self.core.call("paw_clip_mix", data, size, source, len(audio), target, len(track)):
                raise ValueError(self._text())
            track[:] = self._read(target, len(track))
        finally:
            self.core.call("paw_free", data, size)
            self.core.call("paw_clip_buffer_free", source, count)
            self.core.call("paw_clip_buffer_free", target, total)

    def sings(self, clip: dict[str, Any], from_s: float, audio: np.ndarray) -> dict[str, Any]:
        """The pitch the clip makes the piece sing, and where each note now sits."""
        spec, size = self._spec({"clip": clip, "from_s": from_s})
        source, count = self._buffer(audio)
        try:
            if self.core.call("paw_clip_sings", spec, size, source, len(audio)):
                raise ValueError(self._text())
            return json.loads(self._text())
        finally:
            self.core.call("paw_free", spec, size)
            self.core.call("paw_clip_buffer_free", source, count)

    def analyze(self, audio: np.ndarray) -> dict[str, Any]:
        source, count = self._buffer(audio)
        try:
            self.core.call("paw_clip_analyze", source, len(audio))
            return json.loads(self._text())
        finally:
            self.core.call("paw_clip_buffer_free", source, count)


def trim_start_frame(clip: dict[str, Any]) -> int:
    return max(0, int(round(float(clip.get("trim_start_s", 0.0)) * S)))


def _write_wav(path: Path, audio: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temp = tempfile.mkstemp(suffix=".wav", dir=path.parent)
    os.close(handle)
    try:
        sf.write(temp, audio, S, subtype="FLOAT")
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


# Printed pieces kept per song; the oldest go first.
KEPT_PRINTS = 96


def _prune(folder: Path) -> None:
    def age(path: Path) -> float:
        try:
            return path.stat().st_mtime
        except OSError:
            return 0.0

    for path in sorted(folder.glob("*.wav"), key=age, reverse=True)[KEPT_PRINTS:]:
        try:
            path.unlink()
        except OSError:
            pass  # in use or gone; it goes next time


def _digest(*parts: Any) -> str:
    h = hashlib.sha256()
    for part in parts:
        h.update(part if isinstance(part, (bytes, memoryview)) else json.dumps(part, sort_keys=True).encode("utf-8"))
        h.update(b"\0")
    return h.hexdigest()


def print_range(clip: dict[str, Any]) -> tuple[float, float] | None:
    """The stretch of the recording a split clip is printed from: the range it was
    split out of, so both halves cut their sound from one print and a split alone
    changes nothing. None once the clip's own timing is changed."""
    held = clip.get("print")
    if not held or any(k in clip for k in ("stretch", "stretch_line")) or any("start" in n or "end" in n for n in clip.get("notes") or []):
        return None
    lo, hi = float(held[0]), float(held[1])
    lo = min(lo, float(clip.get("trim_start_s", 0.0)))
    return lo, max(hi, float(clip.get("trim_end_s", hi)))


def _sung_path(engine: ClipCore, clip: dict[str, Any], from_s: float, audio: np.ndarray, cache_dir: Path, lock: list | None) -> Path:
    edits = {key: clip[key] for key in VOICE_KEYS + METHOD_KEYS if key in clip}
    name = _digest(engine.sha256, from_s, edits, lock or [], np.ascontiguousarray(audio).tobytes())[:24]
    return cache_dir / "clips" / f"sung_{name}.wav"


def sung(engine: ClipCore, clip: dict[str, Any], from_s: float, audio: np.ndarray, cache_dir: Path | None,
         lock: list | None = None) -> np.ndarray:
    """The piece after its pitch and time edits (and beat lock, for a method that makes
    both in one pass), printed once and then reread."""
    if not engine.voice_frames(clip, from_s, len(audio), lock):
        return audio
    if cache_dir is None:
        return engine.voice(clip, from_s, audio, lock)
    path = _sung_path(engine, clip, from_s, audio, cache_dir, lock)
    if path.is_file():
        try:
            found, rate = sf.read(str(path), always_2d=True, dtype="float32")
            if rate == S and found.shape[1] == 2:
                return found
        except sf.LibsndfileError:
            pass  # printed again below
    out = engine.voice(clip, from_s, audio, lock)
    _write_wav(path, out)
    _prune(path.parent)
    return out


def warped_frame(frame: int, ratio: float) -> int:
    """Where a sample of a beat-locked print lands once it is at the song's tempo."""
    return int(round(frame * ratio))


def _recorded_bpm(clip: dict[str, Any], clip_timing: dict[str, Any]) -> float:
    """The tempo the clip's recording was made at: its own where it has one, else the track's."""
    return float(clip.get("source_bpm", clip_timing["source_bpm"]))


def _beat_anchors(frames: int, clip: dict[str, Any], bar_s: float, clip_timing: dict[str, Any], at_bar: float | None = None):
    """Where a beat-locked piece of `frames` samples falls at the song's tempo."""
    at_bar = clip.get("start_bar", 0.0) if at_bar is None else at_bar
    start_beat = float(at_bar) * bar_s * clip_timing["bpm"] / 60.0
    return timing.beat_locked_anchors(clip_timing["tempo"], start_beat, frames, _recorded_bpm(clip, clip_timing), S)


def _warped(audio: np.ndarray, clip: dict[str, Any], bar_s: float, clip_timing: dict[str, Any], at_bar: float | None = None) -> tuple[np.ndarray, list[list[float]]]:
    anchors = _beat_anchors(len(audio), clip, bar_s, clip_timing, at_bar)
    out = np.ascontiguousarray(timing.warp(audio, *anchors, S, clip_timing["warp_mode"]), dtype=np.float32)
    return out, [[float(a), float(b)] for a, b in zip(*anchors)]


def _one_pass(engine: ClipCore, variant: dict[str, Any], from_s: float, seg: np.ndarray, anchors: Any,
              bar_s: float, clip_timing: dict[str, Any] | None) -> list[list[float]] | None:
    """The beat lock of a clip whose method makes it together with its stretch, or None
    for one that is beat-locked after it has sung."""
    if anchors is None or print_range(variant) or not revised(variant) or engine.method(variant, from_s, seg)["method"] == "voice":
        return None
    frames = engine.voice_frames(variant, from_s, len(seg)) or len(seg)
    return [[float(a), float(b)] for a, b in zip(*_beat_anchors(frames, variant, bar_s, clip_timing))]


# A recording longer than this takes seconds to print, so Live gets the part at the
# playhead first (`window` below) and the whole print after it.
SLOW_S = 30.0
# What that first part holds: from a second before the playhead on.
BEFORE_S, WINDOW_S = 1.0, 20.0
_EDGE = int(0.01 * S)


def _unmade(engine: ClipCore, clip: dict[str, Any], from_s: float, seg: np.ndarray, anchors: Any,
            lock: list | None, cache_dir: Path | None) -> int:
    """The length of a print that would take long and is not on disk yet, else 0. A clip
    cut from a split print, one with word effects and one beat-locked after it has sung
    are always printed whole."""
    if cache_dir is None or len(seg) <= SLOW_S * S or print_range(clip) or any(w.get("fx") for w in clip.get("words") or []):
        return 0
    if anchors is not None and lock is None:
        return 0
    frames = engine.voice_frames(clip, from_s, len(seg), lock)
    return 0 if not frames or _sung_path(engine, clip, from_s, seg, cache_dir, lock).is_file() else frames


def slow(engine: ClipCore, clip: dict[str, Any], source: Callable[[dict[str, Any]], tuple[np.ndarray, Any] | None],
         bar_s: float, clip_timing: dict[str, Any] | None, cache_dir: Path) -> bool:
    """Whether the clip has a long print still to be made."""
    found = source(clip)
    if found is None:
        return False
    seg = np.ascontiguousarray(found[0], dtype=np.float32)
    from_s = trim_start_frame(clip) / S
    lock = _one_pass(engine, clip, from_s, seg, found[1], bar_s, clip_timing)
    return bool(_unmade(engine, clip, from_s, seg, found[1], lock, cache_dir))


def _window_at(engine: ClipCore, clip: dict[str, Any], from_s: float, seg: np.ndarray, lock: list | None,
               total: int, into_s: float) -> tuple[np.ndarray, int]:
    """The part of a print around `into_s` seconds into the clip, and its first frame.
    The samples are those of the whole print, eased in and out where it was cut."""
    count = min(total, int(WINDOW_S * S))
    first = min(max(0, int(round((into_s - BEFORE_S) * S))), total - count)
    part = engine.voice_range(clip, from_s, seg, first, count, lock)
    ramp = np.linspace(0.0, 1.0, min(_EDGE, count), dtype=np.float32)[:, None]
    if first:
        part[: len(ramp)] *= ramp
    if first + count < total:
        part[-len(ramp):] *= ramp[::-1]
    return part, first


def piece(
    engine: ClipCore,
    clip: dict[str, Any],
    source: Callable[[dict[str, Any]], tuple[np.ndarray, Any] | None],
    bar_s: float,
    clip_timing: dict[str, Any] | None,
    cache_dir: Path | None,
    quarter_s: float | None = None,
    at_s: float | None = None,
) -> dict[str, Any] | None:
    """One clip before its gain: `source` gives a clip's trimmed audio and its beat-lock anchors.

    With `at_s`, a place in the song, a long print not yet made comes back as the part
    around it: `window` then holds its first frame and the length of the whole print."""
    found = source(clip)
    if found is None:
        return None
    seg, anchors = found
    seg = np.ascontiguousarray(seg, dtype=np.float32)
    from_s = trim_start_frame(clip) / S
    held = print_range(clip)
    warp = None

    def one_pass(variant: dict[str, Any]) -> list[list[float]] | None:
        return _one_pass(engine, variant, from_s, seg, anchors, bar_s, clip_timing)

    locked = one_pass(clip)
    start_s = float(clip.get("start_bar", 0.0)) * bar_s
    if at_s is not None:
        total = _unmade(engine, clip, from_s, seg, anchors, locked, cache_dir)
        if total:
            audio, first = _window_at(engine, clip, from_s, seg, locked, total, at_s - start_s)
            return {"audio": audio, "window": {"first": first, "frames": total}, "from_s": from_s,
                    "source_frames": len(seg), "warp": locked, "start_s": start_s}
    if held is None:
        def printed(variant: dict[str, Any]) -> np.ndarray:
            if locked is None:
                return sung(engine, variant, from_s, seg, cache_dir)
            lock = one_pass(variant)
            if lock is None:
                return _warped(sung(engine, variant, from_s, seg, cache_dir), clip, bar_s, clip_timing)[0]
            return sung(engine, variant, from_s, seg, cache_dir, lock)
        base = seg
    else:
        # A split clip is cut out of one print of the range it was split from, warped
        # whole when it is beat-locked, so both halves hold the samples it held.
        lo, hi = held
        first = max(0, int(round(lo * S)))
        base = np.ascontiguousarray(source(dict(clip, trim_start_s=lo, trim_end_s=hi))[0], dtype=np.float32)
        at = trim_start_frame(clip) - first
        d0, d1 = at, at + len(seg)
        if anchors is not None:
            ratio = _recorded_bpm(clip, clip_timing) / clip_timing["bpm"]
            d0, d1 = warped_frame(at, ratio), None if at + len(seg) >= len(base) else warped_frame(at + len(seg), ratio)

        # Warped from where the clip sat when it was split: the anchors differ in their last digit from
        # place to place, which can move a slice by a sample.
        sat = clip["print"][2] if len(clip["print"]) > 2 else None

        def printed(variant: dict[str, Any]) -> np.ndarray:
            if anchors is not None:
                # A method that beat-locks as it stretches prints the range as the unsplit clip did.
                unsplit = {k: v for k, v in variant.items() if k != "print"}
                unsplit.update(trim_start_s=lo, trim_end_s=hi, **({} if sat is None else {"start_bar": sat}))
                lock = _one_pass(engine, unsplit, first / S, base, source(unsplit)[1], bar_s, clip_timing)
                if lock is not None:
                    return sung(engine, unsplit, first / S, base, cache_dir, lock)[d0:d1]
            whole = sung(engine, variant, first / S, base, cache_dir)
            if anchors is not None:
                whole = _warped(whole, clip, bar_s, clip_timing, sat)[0]
            return whole[d0:d1]
    audio = printed(clip)
    if held is not None and anchors is not None:
        warp = [[0.0, 0.0], [float(len(seg)), float(len(audio))]]
    warp = locked or warp
    audio = _word_effects(engine, clip, from_s, seg, audio, warp, quarter_s or bar_s / 4, cache_dir, printed, base)
    if held is None and anchors is not None and locked is None:
        audio, warp = _warped(audio, clip, bar_s, clip_timing)
    return {
        "audio": audio,
        "from_s": from_s,
        "source_frames": len(seg),
        "warp": warp,
        "start_s": start_s,
    }


def _word_effects(engine: ClipCore, clip: dict[str, Any], from_s: float, seg: np.ndarray, audio: np.ndarray,
                  warp: list[list[float]] | None, quarter_s: float, cache_dir: Path | None, printed: Callable[[dict[str, Any]], np.ndarray], base: np.ndarray) -> np.ndarray:
    words = [w for w in clip.get("words") or [] if w.get("fx")]
    if not words:
        return audio
    spec = mix_spec(clip, {"from_s": from_s, "source_frames": len(seg), "warp": warp, "start_s": 0.0}, 0)
    at = engine.place(spec, np.array([t for w in words for t in (w["a"], w["b"])])) * S
    spans = [(w, int(round(at[2 * i])), int(round(at[2 * i + 1]))) for i, w in enumerate(words)]
    edits = {key: clip[key] for key in VOICE_KEYS + METHOD_KEYS if key in clip}
    name = _digest(engine.sha256, from_s, {"voice": edits, "quarter_s": quarter_s, "words": [[w["a"], w["b"], w["fx"]] for w in words]},
                   np.ascontiguousarray(audio).tobytes(), base.tobytes())[:24]
    path = None if cache_dir is None else cache_dir / "clips" / f"words_{name}.wav"
    if path is not None and path.is_file():
        try:
            found, rate = sf.read(str(path), always_2d=True, dtype="float32")
            if rate == S and found.shape[1] == 2:
                return found
        except sf.LibsndfileError:
            pass  # printed again below
    out = word_fx.apply(clip, spans, audio, quarter_s, printed)
    if path is not None:
        _write_wav(path, out)
        _prune(path.parent)
    return out


def mix_spec(clip: dict[str, Any], part: dict[str, Any], window: int) -> dict[str, Any]:
    return {
        "clip": clip,
        "from_s": part["from_s"],
        "source_frames": part["source_frames"],
        "warp": part["warp"],
        "start_s": part["start_s"],
        "window": int(window),
    }


def place(
    clips: list[dict[str, Any]],
    source: Callable[[dict[str, Any]], tuple[np.ndarray, Any] | None],
    bar_s: float,
    total_frames: int,
    start_frame: int = 0,
    clip_timing: dict[str, Any] | None = None,
    cache_dir: Path | None = None,
    engine: ClipCore | None = None,
    quarter_s: float | None = None,
) -> np.ndarray:
    """The track these clips make, (total_frames, 2), from song frame `start_frame`."""
    engine = engine or ClipCore()
    out = np.zeros((total_frames, 2), dtype=np.float32)
    for clip in clips:
        part = piece(engine, clip, source, bar_s, clip_timing, cache_dir, quarter_s)
        if part is None or total_frames <= 0:
            continue
        engine.mix(mix_spec(clip, part, start_frame), part["audio"], out)
    return out
