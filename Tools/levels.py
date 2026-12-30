"""The automatic levels of a song, kept beside it so they are measured once.

Live and the export read and write the same files. A file is named after
everything the values depend on: the engine, what the core reads of the song
and the stems it hears. Change any of them and nothing is found, so the song
is measured again.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
from pathlib import Path
import tempfile

# Older songs of the same folder keep their values for Undo and Compare.
KEEP = 12
# What the core reads of a song itself, and `held_files`, what a host adds to it.
# The rest, such as its title or sections, can't change a level.
READ = ("sound", "bpm", "bars", "bar_seconds", "time_signature", "tracks", "returns", "master", "held_files")


def _numbers(value):
    """The same song gives the same text, whether 1 was written as 1 or 1.0. An
    automation lane that names its tool counts without its place in the chain,
    which Studio adds and the core then ignores."""
    if isinstance(value, dict):
        lane = "tool" in value and "points" in value
        return {name: _numbers(item) for name, item in value.items() if not (lane and name == "stage")}
    if isinstance(value, list):
        return [_numbers(item) for item in value]
    if isinstance(value, int) and not isinstance(value, bool):
        return float(value)
    return value


def heard(song: dict, stems: list, key_sources: set) -> list:
    """The stems that reach the sound: a muted track counts only while a tool listens to it."""
    tracks = song.get("tracks") or {}
    any_solo = any(bool(t.get("solo")) for t in tracks.values())
    on = {tid for tid, t in tracks.items() if not t.get("mute") and (not any_solo or t.get("solo"))}
    return sorted([kind, name, file] for kind, name, file in stems if kind != "track" or name in on or name in key_sources)


def name_for(engine_sha: str, song: dict, stems: list) -> str:
    read = {name: value for name, value in song.items() if name in READ}
    text = json.dumps([engine_sha, _numbers(read), stems], sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:32]


def path_for(song_dir: Path, name: str) -> Path:
    return Path(song_dir) / ".paw_cache" / "levels" / f"{name}.json.gz"


def load(song_dir: Path, name: str) -> dict | None:
    path = path_for(song_dir, name)
    try:
        found = json.loads(gzip.decompress(path.read_bytes()))
        os.utime(path)
    except (OSError, ValueError, EOFError):
        return None
    return found if isinstance(found, dict) and isinstance(found.get("lanes"), list) else None


def save(song_dir: Path, name: str, lanes: dict) -> None:
    path = path_for(song_dir, name)
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, scratch = tempfile.mkstemp(dir=path.parent, suffix=".part")
    try:
        with os.fdopen(handle, "wb") as out:
            out.write(gzip.compress(json.dumps(lanes, separators=(",", ":")).encode("utf-8"), compresslevel=1, mtime=0))
        os.replace(scratch, path)
    finally:
        if os.path.exists(scratch):
            os.unlink(scratch)
    for old in sorted(path.parent.glob("*.json.gz"), key=lambda p: p.stat().st_mtime, reverse=True)[KEEP:]:
        old.unlink(missing_ok=True)
