"""Native (`paw:`) tool stages: which part of a chain the core runs, and checks.

A chain splits at its last stage that is not native. Everything up to there is
printed into the sound (native stages in it run through the core offline); the
native stages after it run live. The core reads and checks the settings itself.
"""

from __future__ import annotations

import contextlib
import contextvars
import hashlib
import os
from pathlib import Path

PREFIX = "paw:"
#: The longest recording a stage's "file" may hold, in seconds; the core's limit.
LONGEST_S = 10
#: The song folder whose recordings and MIDI the core may be handed.
ROOT: contextvars.ContextVar[Path | None] = contextvars.ContextVar("paw_song_root", default=None)
_SNAPSHOT = contextvars.ContextVar("paw_song_snapshot", default=None)


def is_native(stage) -> bool:
    return isinstance(stage, dict) and isinstance(stage.get("fx"), str) and stage["fx"].startswith(PREFIX)


def live_start(chain) -> int:
    """Index of the first stage the core runs live."""
    if not isinstance(chain, list):
        return 0
    for index in range(len(chain) - 1, -1, -1):
        if not is_native(chain[index]):
            return index + 1
    return 0


def has_native(chain) -> bool:
    return isinstance(chain, list) and any(is_native(stage) for stage in chain)


def printed_track(track: dict, stop: int | None = None) -> dict:
    """The track as the stem render sees it: without the stages the core runs live."""
    chain = track.get("fx")
    if stop is None and not has_native(chain):
        return track
    if not isinstance(chain, list):
        return track if stop else dict(track, fx=[])
    start = live_start(chain) if stop is None else stop
    printed = dict(track, fx=chain[:start])
    auto = track.get("automation")
    if isinstance(auto, dict) and auto.get("fx"):
        lanes = [lane for lane in auto["fx"] if _stage_of(chain, lane) is not None and _stage_of(chain, lane) < start]
        printed["automation"] = dict(auto, fx=lanes)
    return printed


def _stage_of(chain: list, lane) -> int | None:
    if not isinstance(lane, dict):
        return None
    if isinstance(lane.get("tool"), str):
        return next((i for i, s in enumerate(chain) if is_native(s) and s.get("id") == lane["tool"]), None)
    stage = lane.get("stage")
    return stage if isinstance(stage, int) else None


def segments(chain: list, fx_auto: list | None, split=None) -> list[tuple[bool, list, list]]:
    """Consecutive runs of native and other stages: (native, stages, their lanes,
    with stage indices counted from the start of the run). `split` also ends a run
    where its answer for a native stage changes."""
    runs: list[tuple[tuple, int, int]] = []
    for index, stage in enumerate(chain):
        native = is_native(stage)
        kind = (native, split(stage) if native and split else None)
        if runs and runs[-1][0] == kind:
            runs[-1] = (kind, runs[-1][1], index + 1)
        else:
            runs.append((kind, index, index + 1))
    out = []
    for (native, _), start, end in runs:
        lanes = []
        for lane in fx_auto or []:
            where = _stage_of(chain, lane)
            if where is not None and start <= where < end:
                lanes.append(dict(lane, stage=where - start))
        out.append((native, chain[start:end], lanes))
    return out


@contextlib.contextmanager
def song_data(root, song=None):
    """While inside, songs loaded into the core get their files and notes from `root`."""
    token = ROOT.set(Path(root).resolve())
    snapshot = _SNAPSHOT.set(song)
    try:
        yield
    finally:
        _SNAPSHOT.reset(snapshot)
        ROOT.reset(token)


def current_song(root):
    import project

    song = _SNAPSHOT.get()
    return song if song is not None and ROOT.get() == Path(root).resolve() else project.load_song(root)


def marked(chain, song):
    """A chain about to run away from its song: every built-in stage says which sound revision it plays
    by. `song` is the song or a callable giving it; a chain of revision 1 comes back as it is."""
    if not has_native(chain):
        return chain
    import project

    song = song() if callable(song) else song
    if project.sound_of(song) == 1:
        return chain
    return [dict(s, sound=project.sound_of(song, s)) if is_native(s) else s for s in chain]


def chains(song: dict):
    """Every effect chain of a song with its name: (where, chain)."""
    for tid, track in (song.get("tracks") or {}).items():
        yield f"track:{tid}", track.get("fx")
    for name, bus in (song.get("returns") or {}).items():
        yield f"return:{name}", bus.get("chain")
    yield "master", (song.get("master") or {}).get("fx")


def needs_data(song: dict) -> bool:
    return any(is_native(s) and (s.get("file") or s.get("notes_from")) for _where, chain in chains(song) if isinstance(chain, list) for s in chain)


def sound_file(root: Path, name: str) -> Path:
    """A stage's recording as the core takes it: interleaved stereo float32 at
    48 kHz. Made here only, so Live and the export hear the same samples."""
    import daw
    import project

    source = project.resolve_song_asset(root, name)
    if not source.is_file():
        raise ValueError(f"There is no sound file '{name}' in the song folder")
    cache = Path(root) / ".paw_cache"
    cache.mkdir(exist_ok=True)
    samples = daw._load_audio_stereo_48k(source, cache)
    if len(samples) > LONGEST_S * 48000:
        raise ValueError(f"The sound '{name}' is longer than {LONGEST_S} s")
    return keep_sound(cache, samples)


def keep_sound(cache: Path, samples) -> Path:
    """Keep a stereo recording for the core under the digest of its samples."""
    import numpy as np

    data = np.ascontiguousarray(samples, dtype="<f4").tobytes()
    target = cache / f"sound_{hashlib.sha256(data).hexdigest()[:16]}.f32"
    if not target.is_file() or target.stat().st_size != len(data) or target.read_bytes() != data:
        part = target.with_suffix(f".{os.getpid()}.part")
        part.write_bytes(data)
        os.replace(part, target)
    return target


def track_notes(root: Path, song: dict, tid: str) -> list[list[float]]:
    """The notes of a MIDI track where the song plays them: [beat, beats, pitch, velocity]."""
    import midi_ops
    import project

    track = (song.get("tracks") or {}).get(tid)
    if not track or track.get("kind") != "midi":
        raise ValueError(f"notes_from needs a MIDI track; '{tid}' is not one")
    per_second = float(song["bpm"]) / 60.0
    notes = [(n.start_beat, n.start_beat + n.dur_beat, n.pitch, n.velocity) for n in midi_ops.read_midi(project.resolve_song_asset(root, track["source"])).notes]
    clips = track.get("clips")
    if clips:
        # A clip plays [trim_start_s, trim_end_s) of the track from its start bar.
        num, den = song.get("time_signature") or [4, 4]
        bar = midi_ops.beats_per_bar((int(num), int(den)))
        placed = []
        for clip in clips:
            first = float(clip.get("trim_start_s", 0.0)) * per_second
            last = float("inf") if clip.get("trim_end_s") is None else float(clip["trim_end_s"]) * per_second
            shift = float(clip.get("start_bar", 0.0)) * bar - first
            placed += [(on + shift, min(off, last) + shift, pitch, velocity) for on, off, pitch, velocity in notes if first <= on < last]
        notes = placed
    return [[on, off - on, pitch, velocity] for on, off, pitch, velocity in sorted(notes) if off > on]


def carry_notes(stages: list) -> tuple[list, dict]:
    """A chain about to run away from its song, with the notes it names filled in
    from the song, and the time signature that places them."""
    root = ROOT.get()
    if root is None or not any(is_native(s) and s.get("notes_from") and "notes" not in s for s in stages):
        return stages, {}
    song = current_song(root)
    stages = [
        dict(s, notes=track_notes(root, song, s["notes_from"])) if is_native(s) and s.get("notes_from") and "notes" not in s else s
        for s in stages
    ]
    return stages, {"time_signature": song.get("time_signature") or [4, 4]}


def stage_data(root: Path, song: dict) -> tuple[dict, dict[str, Path]]:
    """The song with every stage's notes filled in, and the recordings it names."""
    sounds: dict[str, Path] = {}

    def filled(chain):
        if not isinstance(chain, list):
            return chain
        out = []
        for stage in chain:
            if is_native(stage):
                if stage.get("file"):
                    sounds[stage["file"]] = sound_file(root, stage["file"])
                if stage.get("notes_from") and "notes" not in stage:
                    stage = dict(stage, notes=track_notes(root, song, stage["notes_from"]))
            out.append(stage)
        return out

    full = dict(song)
    if song.get("tracks"):
        full["tracks"] = {tid: dict(t, fx=filled(t["fx"])) if "fx" in t else t for tid, t in song["tracks"].items()}
    if song.get("returns"):
        full["returns"] = {n: dict(r, chain=filled(r["chain"])) if "chain" in r else r for n, r in song["returns"].items()}
    master = song.get("master")
    if isinstance(master, dict) and "fx" in master:
        full["master"] = dict(master, fx=filled(master["fx"]))
    return full, sounds


def bare(chain: list) -> list:
    """A chain to be checked on its own, away from the song's files and tracks."""
    return [{k: v for k, v in s.items() if k not in ("file", "notes_from")} if is_native(s) else s for s in chain]


def data_hashes(root: Path, song: dict, chain) -> dict[str, str]:
    """What a chain's files and note tracks hold, for a render cache key."""
    import project

    found = {}
    for stage in chain if isinstance(chain, list) else []:
        if not is_native(stage):
            continue
        if stage.get("file"):
            found["file:" + stage["file"]] = project.file_sha256(project.resolve_song_asset(root, stage["file"]))
        tid = stage.get("notes_from")
        track = (song.get("tracks") or {}).get(tid) if tid else None
        if track:
            found["notes:" + tid] = project.file_sha256(project.resolve_song_asset(root, track["source"])) + repr((track.get("clips"), song.get("bpm"), song.get("time_signature")))
    return found


def check(song: dict) -> dict:
    """The core's layout of a song. Raise ValueError with a plain reason when the core would refuse it."""
    import core_host

    return core_host.Core().load(song)
