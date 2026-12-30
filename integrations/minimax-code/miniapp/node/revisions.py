"""A revision check for every write to a song.

A caller sends `read_revision`, the stamp of the song it built its change from. If the song has moved
on since, the parts this write replaces are compared with what they were at that stamp, read back from
the song's undo history, and the write is refused only if one of them changed. Two writers on different
tracks, or on different parts of one track, do not block each other.

A part is a tuple: ("track", name, field), ("return", bus), ("master", key), ("loop", key),
("sections",), ("bpm",), ("bars",), ("key",) or ("song",).

Everything here runs under the song's write lock, so what was compared is what gets written over.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re

_STAMP = re.compile(r"[0-9a-f]{16}")
_WRITERS = ".paw_cache/writers.json"
_KEPT_WRITERS = 256
_WHOLE_SONG = ("undo", "redo", "take_back", "restore_snapshot", "checkout")
_TRACK_DEFAULTS = {"gain_db": 0.0, "pan": 0.0, "mute": False, "solo": False, "locked": False, "engine": None}


class Refused(Exception):
    def __init__(self, code: str, message: str, detail: str = ""):
        super().__init__(message)
        self.code, self.message, self.detail = code, message, detail


def fingerprint(root: Path, song_bytes: bytes, midi: dict) -> str:
    """The stamp Studio gives a song (see _song_revision), from the bytes of one state of it."""
    digest = hashlib.sha256()
    digest.update(b"song.json\0")
    digest.update(song_bytes)
    for rel in sorted(midi, key=lambda name: root / name):
        digest.update(b"\0" + rel.encode("utf-8") + b"\0")
        digest.update(midi[rel])
    return digest.hexdigest()[:16]


def _midi_files(root: Path) -> dict:
    folder = root / "midi"
    if not folder.is_dir():
        return {}
    return {path.relative_to(root).as_posix(): path.read_bytes() for path in sorted(folder.rglob("*"))
            if path.is_file() and path.suffix.lower() in (".mid", ".midi")}


def current(project, root: Path) -> tuple:
    raw = (root / "song.json").read_bytes()
    named = hasattr(project, "song_stamp")  # an engine that follows note files outside midi/ too
    midi = project._midi_files(root, raw) if named else _midi_files(root)
    stamp = project.song_stamp(root, raw, midi) if named else fingerprint(root, raw, midi)
    return stamp, json.loads(raw.decode("utf-8")), midi


def at(project, root: Path, stamp: str):
    """The song and its notes as they were at that stamp, or None once the undo history dropped it."""
    load, blob = getattr(project, "_journal_load", None), getattr(project, "_read_blob", None)
    journal = load(root) if load and blob else None
    seen: dict = {}

    def read(sha):
        if sha not in seen:
            seen[sha] = blob(root, sha)
        return seen[sha]

    for state in reversed((journal or {}).get("states") or []):
        try:
            raw = read(state["song"])
            midi = {rel: read(sha) for rel, sha in {**(state.get("midi") or {}), **(state.get("notes") or {})}.items()}
        except (KeyError, TypeError, ValueError, RuntimeError, OSError):
            continue
        if getattr(project, "song_stamp", fingerprint)(root, raw, midi) == stamp:
            return json.loads(raw.decode("utf-8")), midi
    return None


def value(song: dict, midi: dict, part: tuple):
    kind = part[0]
    if kind == "track":
        _, name, field = part
        track = (song.get("tracks") or {}).get(name)
        if track is None:
            return None
        notes = midi.get(str(track.get("source") or ""))
        notes = [track.get("source"), hashlib.sha256(notes).hexdigest() if notes is not None else None]
        if field == "":
            return [track, notes]
        if field == "notes":
            return notes
        automation = track.get("automation") or {}
        if field == "fx":
            return [track.get("fx") or [], automation.get("fx") or []]
        if field == "sends":
            return track.get("sends") or {}
        if field == "automation":
            return automation
        return track.get(field, _TRACK_DEFAULTS.get(field))
    if kind == "return":
        return (song.get("returns") or {}).get(part[1])
    if kind == "master":
        master = song.get("master") or {}
        if part[1] == "fx":
            return [master.get("fx") or [], (master.get("automation") or {}).get("fx") or []]
        return master.get(part[1])
    if kind == "loop":
        return (song.get("loop") or {}).get(part[1])
    if kind == "sections":
        return song.get("sections") or []
    return song.get(kind)


def _name(value) -> str:
    return str(value or "").strip()


def parts(cmd: str, args: dict) -> list:
    """What a write replaces, from the helper command and its arguments. Empty for a read."""
    track = _name(args.get("track"))
    if cmd == "track_fx":
        return [("track", track, "fx")]
    if cmd == "track_sends":
        return [("track", track, "sends")]
    if cmd == "track_automation":
        return [("track", track, "automation")] if "automation" in args else []
    if cmd == "track_update":
        fields = [("engine" if key == "track_engine" else key) for key in ("gain_db", "pan", "mute", "solo", "track_engine") if args.get(key) is not None]
        return [("track", track, field) for field in fields]
    if cmd == "track_engine":
        return [("track", track, "engine")]
    if cmd == "track_remove":
        return [("track", track, "")]
    if cmd == "track_lock":
        return [("track", track, "locked")]
    if cmd in ("midi_write", "midi_ops", "abc_write"):
        return [("track", track, "notes")]
    if cmd == "song_returns":
        returns = args.get("returns")
        return [("return", _name(bus)) for bus in returns] if isinstance(returns, dict) else []
    if cmd == "sections":
        return [("sections",)] if "sections" in args else []
    if cmd == "master_reference":
        return [("master", "reference")] if "path" in args else []
    if cmd in ("song_set", "song_loop", "song_master"):
        out = []
        if cmd == "song_set":
            out += [(key,) for key in ("bpm", "bars", "key") if args.get(key) is not None]
        master, loop = args.get("master"), args.get("loop")
        out += [("master", key) for key in (master if isinstance(master, dict) else {})]
        out += [("loop", key) for key in (loop if isinstance(loop, dict) else {})]
        return out
    if cmd in _WHOLE_SONG:
        return [("song",)]
    if cmd == "version_restore_scope":
        tracks = args.get("tracks")
        return [("track", _name(name), "") for name in tracks] if isinstance(tracks, list) else [("song",)]
    return []


def _drops(cmd: str, song: dict, midi: dict, part: tuple, note_count) -> str:
    """What a blind replacement of this part would throw away, or "" when there is nothing to lose."""
    if part[0] == "sections" and song.get("sections"):
        return f"all {len(song['sections'])} sections"
    if part[0] == "return" and (song.get("returns") or {}).get(part[1]) is not None:
        return f"the return '{part[1]}' with its effects"
    if part == ("master", "fx") and (song.get("master") or {}).get("fx"):
        return "the master's whole effect chain"
    if part[0] != "track":
        return ""
    _, name, field = part
    track = (song.get("tracks") or {}).get(name) or {}
    if field == "fx" and track.get("fx") and cmd == "track_fx":
        return f"{name}'s whole effect chain"
    if field == "sends" and track.get("sends"):
        return f"all of {name}'s sends"
    if field == "automation" and track.get("automation"):
        return f"all of {name}'s automation"
    if field == "notes" and cmd in ("midi_write", "abc_write") and note_count(name):
        return f"every note on {name}"
    return ""


def _stage_names(stages) -> str:
    names = [str(stage.get("fx") or "?").removeprefix("paw:") for stage in stages if isinstance(stage, dict)]
    return ", ".join(names) if names else "nothing"


def _show(value) -> str:
    if value is None:
        return "not set"
    if isinstance(value, bool):
        return "on" if value else "off"
    if isinstance(value, float):
        return f"{value:g}"
    text = str(value) if not isinstance(value, dict) else str(value.get("name") or "changed")
    return text[:40]


def describe(part: tuple, old, new) -> str:
    """One changed part in plain words."""
    if part[0] == "track":
        _, name, field = part
        if new is None:
            return f"{name} was removed"
        if old is None:
            return f"{name} was added"
        if field == "fx":
            was, now = _stage_names(old[0]), _stage_names(new[0])
            return f"{name}'s effects changed (now {now})" if was != now else f"{name}'s effect settings changed"
        if field == "sends":
            now = ", ".join(f"{bus} {level:g} dB" for bus, level in new.items()) or "none"
            return f"{name}'s sends changed (now {now})"
        if field == "automation":
            return f"{name}'s automation changed"
        if field == "notes":
            return f"{name}'s notes changed"
        if field == "":
            return f"{name} changed"
        label = {"gain_db": "level", "locked": "lock", "engine": "instrument", "mute": "mute"}.get(field, field)
        return f"{name}'s {label} changed (now {_show(new)})"
    if part[0] == "return":
        if new is None:
            return f"the return '{part[1]}' was removed"
        if old is None:
            return f"the return '{part[1]}' was added"
        return f"the return '{part[1]}' changed"
    if part[0] == "sections":
        now = ", ".join(str(item.get("name") or "?") for item in new[:8] if isinstance(item, dict)) or "none"
        return f"the sections changed (now {now})"
    if part[0] == "master":
        if part[1] == "fx":
            return f"the master's effects changed (now {_stage_names(new[0])})"
        return f"the master's {part[1].replace('_', ' ')} changed (now {_show(new)})"
    if part[0] == "loop":
        return f"the loop's {part[1].replace('_', ' ')} changed (now {_show(new)})"
    return f"the {'tempo' if part[0] == 'bpm' else 'length' if part[0] == 'bars' else part[0]} changed (now {_show(new)})"


def _differences(old: tuple, new: tuple) -> list:
    """What changed between two states of a song, part by part, for a write that replaces all of it."""
    every = []
    for name in sorted({*(old[0].get("tracks") or {}), *(new[0].get("tracks") or {})}):
        fields = ("fx", "sends", "automation", "notes", "gain_db", "pan", "mute", "solo", "locked", "engine")
        if (name in (old[0].get("tracks") or {})) != (name in (new[0].get("tracks") or {})):
            fields = ("",)
        every += [("track", name, field) for field in fields]
    every += [("return", bus) for bus in sorted({*(old[0].get("returns") or {}), *(new[0].get("returns") or {})})]
    every += [("master", key) for key in sorted({*(old[0].get("master") or {}), *(new[0].get("master") or {})} - {"automation"})]
    every += [("sections",), ("bpm",), ("bars",), ("key",)]
    return [describe(part, value(*old, part), value(*new, part)) for part in every if value(*old, part) != value(*new, part)]


def _merged_by_save(cmd: str, args: dict) -> bool:
    """A note save that names the file it read is merged note by note by the save itself, and a save bound
    to the musician's selection is checked against the whole song there."""
    return cmd == "midi_write" and bool(args.get("base") or args.get("expect_file_sha") or args.get("bound_beats") is not None)


def written(cmd: str, args: dict, result) -> list:
    """The parts a finished write left as its sender meant them. A combined note save also holds someone
    else's notes, so it is not the sender's own."""
    if not isinstance(result, dict):
        return []
    if cmd in ("tools_edit", "tools_keep"):
        out = []
        for target in result.get("targets") or []:
            kind, _, name = str(target).partition(":")
            if kind == "track":
                out += [("track", name, field) for field in ("fx", "sends", "automation")]
            elif kind == "return":
                out.append(("return", name))
            elif kind == "master":
                out.append(("master", "fx"))
        return out
    if cmd == "midi_write" and (result.get("merged") or result.get("written") is False):
        return []
    return [part for part in parts(cmd, args) if part != ("song",)]


def _key(writer: str, part: tuple) -> str:
    return hashlib.sha256(json.dumps([writer, list(part)]).encode("utf-8")).hexdigest()[:24]


def _digest(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode("utf-8")).hexdigest()[:24]


def _writers(root: Path) -> dict:
    try:
        data = json.loads((root / _WRITERS).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def check(project, root: Path, cmd: str, args: dict, read, require: bool, writer: str, note_count) -> None:
    """Refuse a write that would lose a change its sender has not seen."""
    wanted = [] if _merged_by_save(cmd, args) else parts(cmd, args)
    if read is not None and not (isinstance(read, str) and _STAMP.fullmatch(read)):
        raise Refused("invalid_value", "expect_revision must be the revision a read of the song returned.")
    if not wanted or (read is None and not require):
        return
    stamp, song, midi = current(project, root)
    if read is None:
        lost = [text for text in (_drops(cmd, song, midi, part, note_count) for part in wanted) if text]
        if lost:
            raise Refused("revision_required", "This replaces " + " and ".join(lost) + ". Read the song first and send "
                          "expect_revision, the revision you read, so nobody's change is lost. Nothing was written.",
                          "revision now " + stamp)
        return
    if read == stamp:
        return
    old = at(project, root, read)
    if old is None:
        raise Refused("changed_since_read", "The song changed since you read it, and the version you read is no longer in "
                      "its history. Nothing was written; read the song again.", "revision now " + stamp)
    if ("song",) in wanted:
        changed = _differences(old, (song, midi)) or ["the song was saved again"]
    else:
        own = _writers(root) if writer else {}
        changed = []
        for part in wanted:
            now = value(song, midi, part)
            # What the sender itself wrote last is not someone else's change.
            if now != value(*old, part) and own.get(_key(writer, part)) != _digest(now):
                changed.append(describe(part, value(*old, part), now))
    if changed:
        text = "; ".join(changed[:4]) + (f"; and {len(changed) - 4} more" if len(changed) > 4 else "")
        raise Refused("changed_since_read", "Changed since you read the song: " + text + ". Nothing was written; "
                      "read the song again.", "revision now " + stamp)


def remember(project, root: Path, wrote: list, writer: str) -> None:
    """Note what this sender's write left behind, so its next write does not take that for another's."""
    if not writer or not wrote:
        return
    _, song, midi = current(project, root)
    kept = _writers(root)
    for part in wrote:
        key = _key(writer, part)
        kept.pop(key, None)
        kept[key] = _digest(value(song, midi, part))
    text = json.dumps(dict(list(kept.items())[-_KEPT_WRITERS:]))
    try:
        path = root / _WRITERS
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(text, encoding="utf-8")
        tmp.replace(path)
    except OSError:
        pass
