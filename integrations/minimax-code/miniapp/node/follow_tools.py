"""Renders a state the follow view kept, so before and after can be heard from the engine itself.

The state is rebuilt in a private copy of the song folder under .pawmusic/follow/render, and rendered
there. The song's own song.json, notes and renders are only read.
"""

from __future__ import annotations

import contextlib
import importlib.util
import json
import math
import os
import re
import shutil
from functools import wraps
from pathlib import Path

_STATE = re.compile(r"^[0-9a-f]{32}$")
_BLOB = re.compile(r"^[0-9a-f]{64}$")
# Never copied: Studio's own data, what renders write, and version control.
_SKIP = {".pawmusic", ".paw_cache", "renders", "exports", ".git", "__pycache__"}


def _within(root: Path, relative: str) -> Path:
    base = root.resolve()
    target = (base / relative).resolve()
    if not target.is_relative_to(base):
        raise ValueError("A kept path leaves the song folder.")
    return target


def _copy_changed(source: Path, target: Path) -> None:
    before = source.stat()
    if target.is_file():
        now = target.stat()
        if now.st_size == before.st_size and now.st_mtime_ns == before.st_mtime_ns:
            return
    target.parent.mkdir(parents=True, exist_ok=True)
    target.unlink(missing_ok=True)
    shutil.copy2(source, target)


def _reference(song: dict) -> dict:
    return (song.get("master") or {}).get("reference") or {}


def _lost(song: dict, kept: set[str]) -> list[str]:
    """Files of the song that a state holds no copy of. The current file is not a stand-in for one."""
    named = [name for track in song.get("tracks", {}).values()
             for name in (track.get("source"), *(clip.get("source") for clip in track.get("clips") or []))] + [_reference(song).get("path")]
    return [name for name in named if isinstance(name, str) and name and not Path(name).is_absolute() and name not in kept]


def _own_reference(song: dict, root: Path, audio: dict) -> bool:
    """A reference named in full inside the song folder is renamed, so the copy reads its own file."""
    reference = _reference(song)
    named = reference.get("path")
    if not isinstance(named, str) or not Path(named).is_absolute() or not Path(named).resolve().is_relative_to(root.resolve()):
        return False
    reference["path"] = Path(named).resolve().relative_to(root.resolve()).as_posix()
    if named in audio:
        audio[reference["path"]] = audio.pop(named)
    return True


def _mirror(song: Path, mirror: Path, written: set[str]) -> None:
    mirror.mkdir(parents=True, exist_ok=True)
    for folder, folders, files in os.walk(song):
        relative = Path(folder).relative_to(song)
        if relative == Path("."):
            folders[:] = [name for name in folders if name not in _SKIP]
        for name in files:
            path = relative / name
            if path.as_posix() not in written and not (Path(folder) / name).is_symlink():
                _copy_changed(Path(folder) / name, mirror / path)
    # Stems already printed for tracks that did not change are used again. The cache replaces its files
    # and never writes into one, so a link is safe here and nowhere else.
    cache = song / ".paw_cache"
    if cache.is_dir():
        kept = mirror / ".paw_cache"
        kept.mkdir(exist_ok=True)
        for stem in cache.iterdir():
            target = kept / stem.name
            if stem.suffix in (".wav", ".warnings") and not stem.is_symlink() and stem.is_file() and not target.exists():
                try:
                    os.link(stem, target)
                except OSError:
                    shutil.copy2(stem, target)


def commands(names: dict) -> dict:
    bridge_error = names["BridgeError"]

    def guarded(action, folder):
        @wraps(action)
        def run(args):
            project, _ = names["_engine"](args.get("engine") or "")
            song = names["_song"](project, args.get("song") or "").resolve()
            copy = song / ".pawmusic" / "follow" / folder
            cache = copy / "song" / ".paw_cache"
            lock = copy / project.SONG_LOCK
            if cache.resolve() != cache or lock.resolve() != lock:
                raise bridge_error("invalid_value", "Unexpected link in the comparison folder.")
            with project.song_edit(copy):
                result = action(args)
                session = args.get("session")
                if action is follow_live and session:
                    if not re.fullmatch(r"playing-[1-9][0-9]{0,9}-[a-f0-9-]{36}\.json", session):
                        raise bridge_error("invalid_value", "Unknown comparison session.")
                    files = list(args.get("pinned") or [])
                    for side in result.values():
                        files.extend(side["tracks"].values())
                        files.extend(side["sounds"].values())
                    project._write_json(copy / session, {"type": "pawmusic Follow streams 1", "files": list(dict.fromkeys(files))})
                return result
        return run

    def response(cache, chain):
        spec = importlib.util.spec_from_file_location("pawmusic_live_returns", names["_RETURNS_FILE"])
        live_returns = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(live_returns)
        return live_returns._measured(cache, "follow", chain)

    def live_buses(mirror, graph, sounds):
        import native_tools
        import numpy as np
        import soundfile as sf

        cache = mirror / ".paw_cache"
        for bus, spec in list(graph["returns"].items()):
            chain = spec.get("chain") or []
            if isinstance(chain, list) and not native_tools.live_start(chain):
                continue
            info = response(cache, chain)
            if not info:
                raise bridge_error("invalid_value", "A send effect can only play in the finished export.")
            samples, rate = sf.read(cache / info["file"], dtype="float32", always_2d=True)
            if len(samples) > native_tools.LONGEST_S * rate or rate != 48000:
                raise bridge_error("invalid_value", "The effect’s tail is too long to play live.")

            def convolver(taps, mono):
                path = native_tools.keep_sound(cache, taps)
                sounds[path.name] = path
                stages = []
                if mono:
                    stages.append({"id": "mono", "fx": "paw:width", "params": {"width_pct": 0}, "auto_level": False})
                stages.append({"id": "ir", "fx": "paw:cabinet", "file": path.name, "params": {}, "auto_level": False})
                energy = float(np.sum(np.square(taps, dtype=np.float64))) / 2
                level = 10 * math.log10(energy) if energy > 1e-20 else 0
                return {"chain": stages, "gain_db": float(spec.get("gain_db", 0)) + level}

            if info["mono"]:
                graph["returns"][bus] = convolver(samples, True)
                continue
            direct = samples[:, [0, 3]]
            cross = samples[:, [2, 1]]
            graph["returns"][bus] = convolver(direct - cross, False)
            if np.any(cross):
                extra = bus + "_cross"
                while extra in graph["returns"]:
                    extra += "_"
                graph["returns"][extra] = convolver(cross * 2, True)
                for track in graph["tracks"].values():
                    for group in (track, track.get("automation") or {}):
                        sends = group.get("sends") or {}
                        if bus in sends:
                            sends[extra] = sends[bus]

    def restore(args, state, folder):
        project, _ = names["_engine"](args.get("engine") or "")
        song = names["_song"](project, args.get("song") or "")
        if not _STATE.match(state):
            raise bridge_error("invalid_value", "Unknown state.")
        follow = song / ".pawmusic" / "follow"
        try:
            manifest = json.loads((follow / "states" / (state + ".json")).read_text(encoding="utf-8"))
            blobs = {"song.json": manifest["song"], **manifest.get("midi", {})}
            audio = manifest.get("audio", {})
            if not all(_BLOB.match(str(value)) for value in (*blobs.values(), *audio.values())):
                raise ValueError("bad state")
            data = {name: (follow / "blobs" / value).read_bytes() for name, value in blobs.items()}
            if not all((follow / "blobs" / value).is_file() for value in audio.values()):
                raise ValueError("audio gone")
            written = json.loads(data["song.json"].decode("utf-8"))
            if _own_reference(written, song, audio):
                data["song.json"] = json.dumps(written).encode("utf-8")
            if _lost(written, set(data) | set(audio)):
                raise ValueError("a source was not kept")
        except (OSError, ValueError, KeyError) as exc:
            raise bridge_error("state_missing", "Studio no longer keeps all the files for that version.") from exc
        mirror = follow / folder / "song"
        _mirror(song, mirror, set(data) | set(audio))
        for name in (*data, *audio):
            target = _within(mirror, name)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.unlink(missing_ok=True)
            if name in data:
                target.write_bytes(data[name])
            else:
                shutil.copyfile(follow / "blobs" / audio[name], target)
        # The history of the copy would grow with every state written into it and means nothing.
        shutil.rmtree(mirror / ".pawmusic", ignore_errors=True)
        return song, mirror, project.load_song(mirror)

    def follow_render(args: dict) -> dict:
        state = str(args.get("state") or "")
        song, mirror, written = restore(args, state, "render")
        follow = song / ".pawmusic" / "follow"
        names["plugin_kit"].trust_render(names, args, written)
        import daw

        receipt = daw.render_song(mirror, tag="follow", use_cache=True, encode_flac=False, measure_loudness=False)
        if receipt.get("track_errors"):
            raise bridge_error("partial_render", "Studio couldn’t export these tracks: " + ", ".join(sorted(receipt["track_errors"])) + ".")
        out = follow / "audio"
        out.mkdir(parents=True, exist_ok=True)
        os.replace(receipt["master_wav"], out / (state + ".wav"))
        shutil.rmtree(mirror / "renders", ignore_errors=True)
        return {"state": state, "seconds": receipt.get("seconds")}

    @contextlib.contextmanager
    def approved(args, written):
        key = "PAWMUSIC_TRUSTED_PLUGIN_DIRS"
        trust = os.environ.get(key)
        try:
            names["plugin_kit"].trust_render(names, args, written)
            yield
        finally:
            if trust is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = trust

    def follow_live(args: dict) -> dict:
        project, _ = names["_engine"](args.get("engine") or "")
        import daw
        import levels
        import native_tools

        result = {}
        through = int(args.get("seconds") or 0) * daw.S or None
        for side in ("before", "after"):
            song, mirror, written = restore(args, str(args.get(side) or ""), "live")
            project.verify_locks(mirror)
            tracks = written["tracks"]
            heard = daw._sounding_tracks(tracks)
            needed = set(heard) | daw._key_sources(written)
            sent = set()
            for track in heard.values():
                sent.update(track.get("sends") or {})
                sent.update((track.get("automation") or {}).get("sends") or {})
            master = written.get("master") or {}
            chain = master.get("fx")
            if chain and (not isinstance(chain, list) or native_tools.live_start(chain)):
                raise bridge_error("invalid_value", "An effect on the full mix can only play in the finished export.")
            with approved(args, written):
                made = {
                    tid: daw.render_track(mirror, tid, song=written, check_audio=False, through=through)
                    for tid in tracks if tid in needed
                }
            prints = {tid: row["file"] for tid, row in made.items()}
            short = next((row for row in made.values() if "through" in row), {})
            _, name = daw._level_store(mirror, written, {"track": prints})
            full, sounds = native_tools.stage_data(mirror, written)
            graph = {key: full[key] for key in ("bpm", "time_signature", "bars") if key in full}
            graph["returns"] = {
                bus: spec if bus in sent or native_tools.has_native(spec.get("chain")) else {}
                for bus, spec in (full.get("returns") or {}).items()
            }
            graph["tracks"] = {
                tid: {key: t[key] for key in ("gain_db", "pan", "mute", "solo", "automation", "sends") if key in t}
                for tid, t in full["tracks"].items()
            }
            for tid, track in full["tracks"].items():
                chain = track.get("fx")
                if isinstance(chain, list):
                    graph["tracks"][tid]["fx"] = [s if native_tools.is_native(s) else {} for s in chain]
            graph["master"] = {key: full["master"][key] for key in ("fx", "automation", "sidechain") if key in master}
            graph["master"].update(mix="core", gain_db=0, ceiling_db=None)
            with approved(args, written):
                live_buses(mirror, graph, sounds)
            result[side] = {
                "song": graph, "tracks": prints, "sounds": {k: v.name for k, v in sounds.items()},
                "levels": name if levels.path_for(song, name).is_file() else None,
                "through": short.get("through"), "total": short.get("total"),
            }
        return result

    def follow_ready(args: dict) -> dict:
        project, _ = names["_engine"](args.get("engine") or "")
        import daw

        daw._engine_source_hash()
        root = names["_song"](project, args.get("song") or "")
        cache = root / ".pawmusic" / "follow" / "live" / "song" / ".paw_cache"
        for chain in ("builtin:room", "builtin:hall"):
            response(cache, chain)
        return {}

    return {"follow_render": guarded(follow_render, "render"), "follow_live": guarded(follow_live, "live"),
            "follow_ready": guarded(follow_ready, "live")}
