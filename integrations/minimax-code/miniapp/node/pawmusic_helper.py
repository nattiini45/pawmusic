"""Bridge from the pawmusic Studio Mini App to the engine's own modules.

Serve mode (--serve): one JSON request per line on stdin, one JSON answer per
line on the protocol stream (a duplicate of the original stdout).
Job mode (--job REQUEST.json): run one command and write its answer atomically
to the result path named in the request.

Every command that changes a song goes through the engine's own project
functions, so track locks, file layout and Git history stay under the engine's
control. Commands that talk to a GPU worker use the engine's remote module.
"""

from __future__ import annotations

import argparse
import builtins
import contextlib
import copy
import functools
import hashlib
import importlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import types
import uuid
from collections import Counter
from fractions import Fraction
from pathlib import Path

import importlib.util

_KIT_SPEC = importlib.util.spec_from_file_location("pawmusic_plugin_kit", Path(__file__).resolve().with_name("plugin_kit.py"))
plugin_kit = importlib.util.module_from_spec(_KIT_SPEC)
_KIT_SPEC.loader.exec_module(plugin_kit)
_MIX_SPEC = importlib.util.spec_from_file_location("pawmusic_mix_tools", Path(__file__).resolve().with_name("mix_tools.py"))
mix_tools = importlib.util.module_from_spec(_MIX_SPEC)
_MIX_SPEC.loader.exec_module(mix_tools)
_FOLLOW_SPEC = importlib.util.spec_from_file_location("pawmusic_follow_tools", Path(__file__).resolve().with_name("follow_tools.py"))
follow_tools = importlib.util.module_from_spec(_FOLLOW_SPEC)
_FOLLOW_SPEC.loader.exec_module(follow_tools)
_SLOTS_SPEC = importlib.util.spec_from_file_location("pawmusic_job_slots", Path(__file__).resolve().with_name("job_slots.py"))
job_slots = importlib.util.module_from_spec(_SLOTS_SPEC)
_SLOTS_SPEC.loader.exec_module(job_slots)
_REVISIONS_SPEC = importlib.util.spec_from_file_location("pawmusic_revisions", Path(__file__).resolve().with_name("revisions.py"))
revisions = importlib.util.module_from_spec(_REVISIONS_SPEC)
_REVISIONS_SPEC.loader.exec_module(revisions)
_RETURNS_FILE = Path(__file__).resolve().with_name("live_returns.py")


# The helper can run without an engine checkout. Its own console children
# use local flags. Engine modules scope the same policy to their own calls.
_CHILD_FLAGS = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
os.environ["PAWMUSIC_STUDIO_CHILD"] = "1"
os.environ.setdefault("PAWMUSIC_VST_HOST", "process")

PROTOCOL_OUT = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
os.dup2(2, 1)
sys.stdout = sys.stderr

SAFE_NAME = re.compile(r"^(?!\.)(?!.*\.\.)[A-Za-z0-9._-]{1,80}$")
# What the engine keeps as a track name and a file name inside a song: free text with spaces, as long
# as it stays one name on Windows and never leaves the song folder.
NAME_RULE = ('A name is 1 to 80 characters, without / \\ : * ? " < > | or control characters, '
             'not starting with space, dot or dash or ending with space or dot, without .. and not a Windows device name like CON.')
NOTHING_TO_UNDO = "Nothing was changed, so there is nothing to undo."
ENTRY_NAME = re.compile(r"^(?![\s-])(?!.*[\s.]\Z)(?!\.)(?!.*\.\.)[^\x00-\x1f\x7f<>\":/\\|?*]{1,120}\Z")
_RESERVED_NAME = re.compile(r"^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])\s*(?:\.|$)", re.IGNORECASE)
SYNTHS = ("pluck", "pad", "sub_bass", "kit", "saw", "triangle", "square", "sine")
MAX_NOTES = 20000
_ENGINE: dict[str, tuple] = {}
# Each engine's record of the files it loaded (Tools/running_code.py); this helper's own are below.
_RUNNING: dict[str, types.ModuleType] = {}
_ENGINE_ROOTS: dict[str, Path] = {}
_ENGINE_ACTIVE: list[Path] = []
_ENGINE_CHECKING: list[str] = []
_REAL_IMPORT = builtins.__import__


def _run_console(*args, **kwargs):
    return subprocess.run(*args, creationflags=_CHILD_FLAGS, **kwargs)


class BridgeError(Exception):
    def __init__(self, code: str, message: str, detail: str = "") -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail


UPDATED = "pawmusic was updated while Studio was open. Its engine helper restarts with the new files."


def _own_code() -> tuple:
    found = []
    for path in sorted(Path(__file__).resolve().parent.glob("*.py")):
        try:
            info = path.stat()
        except OSError:
            continue
        found.append((path.name, info.st_mtime_ns, info.st_size))
    return tuple(found)


_LOADED_CODE = _own_code()


def _updated() -> bool:
    """Whether the files this process loaded have since changed: it then takes no further work."""
    return _own_code() != _LOADED_CODE or any(record.changed() for record in _RUNNING.values())


def progress(text: str) -> None:
    sys.stderr.write(json.dumps({"progress": text}) + "\n")
    sys.stderr.flush()


def _engine_namespace(root: Path) -> str:
    return "pawmusic_engine_" + hashlib.sha1(str(root).encode("utf-8")).hexdigest()[:12]


def _engine_package(root: Path) -> str:
    """Give this engine folder its own module namespace, so two engines never share code."""
    name = _engine_namespace(root)
    package = sys.modules.get(name)
    if package is None:
        package = types.ModuleType(name)
        package.__path__ = [str(root / "Tools"), str(root / "colab")]
        package.__package__ = name
        sys.modules[name] = package
    _ENGINE_ROOTS[name] = root
    return name


def _plain_imports(check):
    """Run an engine check with Python's own import.

    The checks build paths, and pathlib may import inside Path() (ntpath on
    Python 3.12.3). Routed through the engine hook, that import starts the
    same check again and recurses until the interpreter's limit, on every import.
    """

    def run_check(*args):
        _ENGINE_CHECKING.append(check.__name__)
        try:
            return check(*args)
        finally:
            _ENGINE_CHECKING.pop()

    run_check.__name__ = check.__name__
    run_check.__doc__ = check.__doc__
    return run_check


@_plain_imports
def _engine_local(root: Path, name: str) -> bool:
    top = name.split(".", 1)[0]
    for folder in ("Tools", "colab"):
        if (root / folder / f"{top}.py").is_file() or (root / folder / top).is_dir():
            return True
    return False


@_plain_imports
def _module_in_engine(module, root: Path) -> bool:
    origin = getattr(module, "__file__", None)
    if not origin:
        return False
    try:
        path = Path(origin).resolve()
        return any(path.is_relative_to((root / folder).resolve()) for folder in ("Tools", "colab"))
    except Exception:
        return False


def _engine_bare(root: Path, name: str) -> bool:
    """True when this engine's own module is already loaded under its plain name."""
    bare = sys.modules.get(name.split(".", 1)[0])
    return bare is not None and _module_in_engine(bare, root)


def _engine_local_anywhere(name: str) -> bool:
    return any(_engine_local(root, name) for root in _ENGINE_ROOTS.values())


def _guard_engine_module(root: Path, name: str, module) -> None:
    """A module must come from the active engine, never from another engine folder."""
    for other in _ENGINE_ROOTS.values():
        if other != root and _module_in_engine(module, other):
            raise BridgeError(
                "engine_module_missing",
                f"The engine '{root.name}' has no module '{name.split('.', 1)[0]}'; the studio will not run another engine's module.",
                _redact(str(getattr(module, "__file__", "")))[:200],
            )


def _engine_import(name, globals=None, locals=None, fromlist=(), level=0):
    """Resolve an engine's own module names inside that engine's namespace."""
    if level == 0 and isinstance(name, str) and globals is not None and not _ENGINE_CHECKING:
        package = str(globals.get("__package__") or "")
        root = _ENGINE_ROOTS.get(package)
        if root is None and _ENGINE_ACTIVE:
            root = _ENGINE_ACTIVE[-1]
        if root is not None and _engine_bare(root, name):
            return _REAL_IMPORT(name, globals, locals, fromlist, level)
        if root is not None and _engine_local(root, name):
            namespace = _engine_namespace(root)
            module = importlib.import_module(namespace + "." + name)
            if fromlist:
                for item in fromlist:
                    if item != "*" and not hasattr(module, item):
                        try:
                            importlib.import_module(namespace + "." + name + "." + item)
                        except ImportError:
                            pass
                return module
            return sys.modules[namespace + "." + name.split(".", 1)[0]]
        if root is not None:
            try:
                module = _REAL_IMPORT(name, globals, locals, fromlist, level)
            except ModuleNotFoundError as exc:
                if _engine_local_anywhere(name):
                    raise BridgeError(
                        "engine_module_missing",
                        f"The engine '{root.name}' has no module '{name.split('.', 1)[0]}'.",
                        _redact(str(exc))[:200],
                    ) from exc
                raise
            _guard_engine_module(root, name, module)
            for item in fromlist or ():
                sub = getattr(module, item, None)
                if isinstance(sub, types.ModuleType):
                    _guard_engine_module(root, item, sub)
            return module
    return _REAL_IMPORT(name, globals, locals, fromlist, level)


def _engine(engine_dir: str) -> tuple:
    root = Path(engine_dir)
    key = str(root)
    if key in _ENGINE:
        return _ENGINE[key]
    tools = root / "Tools"
    if not (tools / "paw.py").is_file():
        raise BridgeError("engine_missing", "The engine folder has no Tools/paw.py.")
    if str(tools) not in sys.path:
        sys.path.insert(0, str(tools))
    if builtins.__import__ is not _engine_import:
        builtins.__import__ = _engine_import
    namespace = _engine_package(root)
    try:
        # Before anything else of the engine, so no later change goes unseen.
        if (tools / "running_code.py").is_file():
            _RUNNING[key] = importlib.import_module(namespace + ".running_code")
        if _engine_bare(root, "project") and _engine_bare(root, "midi_ops"):
            project = sys.modules["project"]
            midi_ops = sys.modules["midi_ops"]
        else:
            project = importlib.import_module(namespace + ".project")
            midi_ops = importlib.import_module(namespace + ".midi_ops")
    except Exception as exc:
        raise BridgeError(
            "engine_import_failed",
            "The engine's Python modules could not be imported.",
            _redact(f"{type(exc).__name__}: {exc}")[:300],
        ) from exc
    _ENGINE[key] = (project, midi_ops)
    return _ENGINE[key]


def _song(project, song_dir: str) -> Path:
    root = Path(song_dir)
    # A switch of versions that was interrupted can leave no song.json until the song is opened.
    pending = getattr(project, "PENDING", None)
    if not root.is_absolute() or not ((root / "song.json").is_file() or pending and (root / pending).is_file()):
        raise BridgeError("song_missing", "The song folder has no song.json.")
    try:
        project.load_song(root)
    except Exception as exc:
        raise BridgeError("song_unreadable", "song.json could not be read.", f"{type(exc).__name__}: {exc}") from exc
    return root


def _safe(name: str, what: str) -> str:
    if not isinstance(name, str) or not SAFE_NAME.match(name):
        raise BridgeError("invalid_name", f"Invalid {what}.")
    return name


def _free_name(name, what: str, limit: int = 80) -> str:
    """A track, return or cached file name: the engine's free text, safe as one file name."""
    if not isinstance(name, str) or len(name) > limit or not ENTRY_NAME.match(name) or _RESERVED_NAME.match(name):
        raise BridgeError("invalid_name", f"Invalid {what}. {NAME_RULE}")
    return name


def _track(name, what: str = "track") -> str:
    return _free_name(name, what)


def _says_nothing_changed(message: str) -> str:
    """A refused write says that nothing changed, so the caller knows Undo has nothing of its own to take back."""
    low = message.lower()
    if "nothing to undo" in low:
        return message
    if "nothing was changed" in low or "nothing was written" in low:
        return message.rstrip() + " There is nothing to undo."
    return message.rstrip() + " " + NOTHING_TO_UNDO


def _num(value, low: float, high: float, what: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise BridgeError("invalid_value", f"{what} must be a number.")
    number = float(value)
    if not math.isfinite(number):
        raise BridgeError("invalid_value", f"{what} must be a finite number.")
    if number < low or number > high:
        raise BridgeError("invalid_value", f"{what} must be between {low} and {high}.")
    return number


def _flag(value, what: str) -> bool:
    if not isinstance(value, bool):
        raise BridgeError("invalid_value", f"{what} must be true or false.")
    return value


def _git(root: Path, *args: str) -> str:
    try:
        cp = _run_console(
            ["git", "-C", str(root), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
            check=False,
        )
    except Exception:
        return ""
    return cp.stdout.strip() if cp.returncode == 0 else ""


def _state_summary(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {"status": "unreadable"}
    out = {}
    for key in ("status", "session", "gpu", "vram_total_mb", "policy", "loaded_engines", "started_at", "gpu_requested"):
        if key in raw and not isinstance(raw[key], (dict, list)):
            out[key] = raw[key]
    url = raw.get("url")
    if isinstance(url, str) and url:
        out["endpoint"] = re.sub(r"^https?://", "", url).split("/")[0]
    return out


# ---- read commands -------------------------------------------------------


def cmd_doctor(args: dict) -> dict:
    engine_dir = args.get("engine") or ""
    project, _ = _engine(engine_dir)
    root = Path(engine_dir)
    ffmpeg = shutil.which("ffmpeg")
    ffmpeg_version = ""
    if ffmpeg:
        try:
            cp = _run_console([ffmpeg, "-version"], capture_output=True, text=True, timeout=10, check=False)
            ffmpeg_version = (cp.stdout.splitlines() or [""])[0].strip()
        except Exception:
            ffmpeg_version = ""
    return {
        "python": {"executable": sys.executable, "version": sys.version.split()[0]},
        "engine": {
            "path": str(root),
            "branch": _git(root, "rev-parse", "--abbrev-ref", "HEAD"),
            "commit": _git(root, "rev-parse", "--short", "HEAD"),
            "runtime_installed": (root / ".runtime").is_dir(),
            "pawmusic_home": os.environ.get("PAWMUSIC_HOME", ""),
            "supermassive": os.environ.get("PAWMUSIC_SUPERMASSIVE", ""),
        },
        "ffmpeg": {"path": ffmpeg or "", "version": ffmpeg_version},
        "colab": _state_summary(root / "work" / "worker_state.json"),
        "song_schema_version": project.SCHEMA_VERSION,
    }


def cmd_worker_info(args: dict) -> dict:
    _engine(args.get("engine") or "")
    root = Path(args.get("engine") or "")
    local_state = args.get("local_state")
    return {
        "colab": _state_summary(root / "work" / "worker_state.json"),
        "local": _state_summary(Path(local_state)) if local_state else {},
    }


def cmd_worker_models(args: dict) -> dict:
    import remote

    url = str(args.get("url") or "")
    token = str(args.get("token") or "")
    if not url or not token:
        raise BridgeError("invalid_value", "A worker URL and token are required.")
    try:
        return remote.RemoteClient(url, token, timeout=30.0).models()
    except Exception as exc:
        raise BridgeError("job_failed", "The worker did not answer.", f"{type(exc).__name__}: {exc}"[:300]) from exc


def cmd_songs(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    out = []
    for item in args.get("songs") or []:
        entry = {"id": item.get("id"), "dir": item.get("dir")}
        try:
            root = _song(project, item.get("dir") or "")
            entry["ok"] = True
            entry["status"] = _status(project, root)
        except BridgeError as exc:
            entry["ok"] = False
            entry["error"] = {"code": exc.code, "message": exc.message}
        except Exception as exc:
            entry["ok"] = False
            entry["error"] = {"code": "song_failed", "message": f"{type(exc).__name__}: {exc}"}
        out.append(entry)
    return {"songs": out}


def _song_revision(root: Path) -> str:
    """A fingerprint of what an edit and Undo change: song.json and every MIDI file, nothing else."""
    project = sys.modules.get("project")  # the engine's: every caller has loaded it
    if hasattr(project, "song_stamp"):
        raw = (root / "song.json").read_bytes()
        return project.song_stamp(root, raw, project._midi_files(root, raw))
    digest = hashlib.sha256()
    digest.update(b"song.json\0")
    digest.update((root / "song.json").read_bytes())
    folder = root / "midi"
    if folder.is_dir():
        for path in sorted(folder.rglob("*")):
            if path.is_file() and path.suffix.lower() in (".mid", ".midi"):
                digest.update(b"\0" + path.relative_to(root).as_posix().encode("utf-8") + b"\0")
                digest.update(path.read_bytes())
    return digest.hexdigest()[:16]


def _expect_revision(root: Path, args: dict) -> str:
    current = _song_revision(root)
    expected = args.get("expect_revision")
    if expected is None:
        return current
    if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{16}", expected):
        raise BridgeError("invalid_value", "The expected song revision is not valid.")
    if current != expected:
        raise BridgeError("stale_context", "The song changed after the musician's selection was read. Nothing was written.")
    return current


def _status(project, root: Path) -> dict:
    """The status without the plug-ins' saved sounds: they are large, and the song beside it holds them."""
    status = project.status_summary(root)
    for track in (status.get("tracks") or {}).values():
        if isinstance(track.get("engine"), dict):
            track["engine"] = {key: value for key, value in track["engine"].items() if key != "state"}
    return status


def cmd_song(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    revision = _song_revision(root)
    status, song = _status(project, root), project.load_song(root)
    # What ends the export, for a player that has to end its own mix the same way.
    try:
        import daw

        status["export_ceiling"] = daw.export_ceiling(root, song)
    except Exception as exc:
        # The song is answered without it where this engine can't say.
        sys.stderr.write(f"export_ceiling: {type(exc).__name__}: {_redact(str(exc))[:200]}\n")
    return {"status": status, "song": song, "revision": revision, "jobs": _track_jobs(song)}


def _track_jobs(song: dict) -> dict:
    try:
        here = str(Path(__file__).resolve().parent)
        if here not in sys.path:
            sys.path.append(here)
        from mix_judge import role_from_name
    except ImportError:
        role_from_name = None
    jobs = {name: mix_tools.mix_machines.job_of(name, track, role_from_name) for name, track in (song.get("tracks") or {}).items()}
    return {name: job for name, job in jobs.items() if job}


def cmd_song_revision(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    if args.get("settle"):
        project.load_song(root)  # takes back a change of several files that a process left half made
    return {"revision": _song_revision(root)}


def cmd_tags(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    tags = []
    renders = root / "renders"
    if renders.is_dir():
        for folder in renders.iterdir():
            receipt = folder / "render_receipt.json"
            if folder.is_dir() and receipt.is_file():
                try:
                    data = json.loads(receipt.read_text(encoding="utf-8"))
                except Exception:
                    continue
                tags.append(
                    {
                        "tag": folder.name,
                        "mtime": receipt.stat().st_mtime,
                        "seconds": data.get("seconds"),
                        "git_commit": data.get("git_commit"),
                        "git_branch": data.get("git_branch"),
                    }
                )
    tags.sort(key=lambda t: t["mtime"], reverse=True)
    return {"tags": tags}


def _render_frames(midi_ops, song: dict) -> int:
    sample_rate = 48000
    bpm = float(song["bpm"])
    ts = tuple(song.get("time_signature", [4, 4]))
    beats_per_bar = midi_ops.beats_per_bar((int(ts[0]), int(ts[1])))
    bar_s = beats_per_bar * (60.0 / bpm)
    bars = int(song["bars"])
    loop = song.get("loop") or {}
    if loop.get("enabled"):
        render_s = int(loop.get("end_bar") or bars) * bar_s + float(loop.get("tail_wrap_s", 2.0))
    else:
        render_s = bars * bar_s + float((song.get("master") or {}).get("tail_pad_s", 2.0))
    return max(1, int(round(render_s * sample_rate)))


def _raw_files(root: Path, song: dict, midi_ops, tag: str) -> dict:
    frames = _render_frames(midi_ops, song)
    receipt_path = root / "renders" / _safe(tag, "render tag") / "render_receipt.json"
    receipt = json.loads(receipt_path.read_text(encoding="utf-8")) if receipt_path.is_file() else {}
    names = receipt.get("raw_files") or {}
    out = {}
    for tid, track in (song.get("tracks") or {}).items():
        name = names.get(tid, "")
        valid = (re.fullmatch(re.escape(tid) + r"_[0-9a-f]{16}\.wav", name)
                 and (root / ".paw_cache" / name).is_file()
                 and not (receipt.get("range") or {}).get("trimmed"))
        out[tid] = {
            "raw": name if valid else None,
            "kind": track.get("kind"),
            "gain_db": track.get("gain_db", 0.0),
            "pan": track.get("pan", 0.0),
            "mute": bool(track.get("mute")),
            "solo": bool(track.get("solo")),
            "sends": track.get("sends") or {},
            "locked": bool(track.get("locked")),
        }
    result = {"frames": frames, "tracks": out}
    # Returns with plug-in effects, as the render printed them for Live's core.
    returns = {
        bus: name for bus, name in (receipt.get("raw_returns") or {}).items()
        if bus in (song.get("returns") or {})
        and re.fullmatch(re.escape(bus) + r"_return_[0-9a-f]{16}\.wav", name)
        and (root / ".paw_cache" / name).is_file()
        and not (receipt.get("range") or {}).get("trimmed")
    }
    if returns:
        result["returns"] = returns
    _stage_data(root, song, result)
    return result


def _stage_data(root: Path, song: dict, result: dict) -> None:
    """What Live's core needs besides the song: the recordings stages name, as
    the export converts them, and the notes they play."""
    if not any(_paw_stages(chain) for _where, chain in _chains(song)):
        return
    try:
        import native_tools

        if not native_tools.needs_data(song):
            return
        full, sounds = native_tools.stage_data(root, song)
    except ImportError:
        return
    except (OSError, ValueError, RuntimeError):
        return  # Live then says which sound or note track is missing.
    result["sounds"] = {name: path.name for name, path in sounds.items()}
    result["notes"] = {
        where + "/" + str(stage.get("id")): stage["notes"]
        for where, chain in native_tools.chains(full) if isinstance(chain, list)
        for stage in chain if isinstance(stage, dict) and stage.get("notes_from") and "notes" in stage
    }


def cmd_levels(args: dict) -> dict:
    """Live's side of the automatic levels kept beside a song: find those for
    this song and these stems, or keep the ones it measured."""
    project, _midi_ops = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    import daw
    import levels

    song, stems, lanes = args.get("data"), args.get("stems"), args.get("lanes")
    if not isinstance(song, dict) or not isinstance(stems, list) or not all(
            isinstance(item, list) and len(item) == 3 and item[0] in ("track", "return") and all(isinstance(part, str) for part in item) for item in stems):
        raise BridgeError("invalid_value", "Send the song and its stems as [kind, name, file].")
    names = {kind: {name: file for k, name, file in stems if k == kind} for kind in ("track", "return")}
    _root, name = daw._level_store(root, song, names)
    if lanes is None:
        # Kept levels can be larger than one answer of this helper may be, so the server reads the file.
        if levels.load(root, name) is None:
            return {"lanes": None}
        return {"file": str(levels.path_for(root, name))}
    if not isinstance(lanes, dict) or not isinstance(lanes.get("lanes"), list):
        raise BridgeError("invalid_value", "The levels to keep are not a list of lanes.")
    levels.save(root, name, lanes)
    return {"saved": True}


def cmd_raw(args: dict) -> dict:
    project, midi_ops = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    return _raw_files(root, project.load_song(root), midi_ops, args.get("tag") or "studio")


def _render_standing(root: Path, tag: str) -> tuple[bool, bool]:
    """Whether this render holds the whole song, and whether none of the whole song was made after it. A
    stretch of the song and a master candidate are alternatives to it, not renders of it."""
    made = {}
    for path in (root / "renders").glob("*/render_receipt.json"):
        name = path.parent.name
        if re.search(r"-c\d+$", name):
            continue
        try:
            trimmed = (json.loads(path.read_text(encoding="utf-8")).get("range") or {}).get("trimmed")
            if not trimmed:
                made[name] = path.stat().st_mtime_ns
        except (OSError, ValueError, AttributeError):
            continue
    return tag in made, tag in made and made[tag] == max(made.values())


_DIGESTS: dict[str, tuple[int, int, str]] = {}


def _kept_sha256(path: Path) -> str:
    """A file's hash, kept while its size and modification time stay. Only for the comparison that runs after
    every change, where hashing long recordings again would hold up every other read. The export hashes in full."""
    import project

    info = path.stat()
    seen = (info.st_size, info.st_mtime_ns)
    kept = _DIGESTS.get(str(path))
    if kept and kept[:2] == seen:
        return kept[2]
    value = project.file_sha256(path)
    _DIGESTS[str(path)] = (*seen, value)
    return value


def cmd_live_same(args: dict) -> dict:
    """Whether the song is still the one this render holds, the gain the render normalised it by, and where
    the render stands among the song's renders."""
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    tag = _safe(args.get("tag") or "studio", "render tag")
    receipt_path = root / "renders" / tag / "render_receipt.json"
    whole, newest = _render_standing(root, tag)
    standing = {"whole": whole, "newest": newest}
    # A part of the song is only ever played as it is, so nothing has to be compared with it.
    if not receipt_path.is_file() or not whole:
        return {"same": False, "gain_db": None, **standing}
    receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    import daw

    song = project.load_song(root)
    heard = receipt.get("track_stats") or {}
    tracks = song.get("tracks") or {}
    # Live plays without a clip whose recording is gone, which the render still holds.
    lost = any(project.lost_recording(root, clip) for tid in heard if tid in tracks for clip in tracks[tid].get("clips") or [])
    # A render whose files changed while it ran holds neither the old song nor the new one.
    same = not lost and not receipt.get("changed_during_render") and set(heard) <= set(tracks) and (
        receipt.get("song_sha256") == daw._song_fingerprint(root, song, heard, _kept_sha256)
        or receipt.get("heard_sha256") == daw._song_fingerprint(root, daw._as_heard(song), heard, _kept_sha256))
    master, now = receipt.get("master") or {}, song.get("master") or {}
    # The song names its reference recording and does not hold it: the export calls the render stale when
    # the file under that name has changed.
    heard_reference = (receipt.get("inputs") or {}).get("the reference recording")
    if same and heard_reference and (now.get("reference") or {}).get("path"):
        path = daw._reference_path(root, str(now["reference"]["path"]))
        same = path.is_file() and _kept_sha256(path) == heard_reference
    # The export turns the whole song down where its peaks would pass the ceiling.
    standing["peak_db"] = float(master.get("peak_gain_db") or 0.0)
    # A maximizer song brought to a loudness can be limited a second time to hold its true peak, which Live does
    # not do. The render then stands off its target.
    reached = (receipt.get("loudness") or {}).get("lufs")
    if master.get("normalized") and (master.get("limiter") or {}).get("mode") == "maximizer" and None not in (reached, master.get("target")):
        standing["limited"] = abs(float(reached) - float(master["target"])) > 0.5
    normalised, was, target = master.get("normalize_gain_db"), master.get("target"), now.get("loudness_target_lufs")
    if not now.get("normalize") or None in (normalised, was, target):
        return {"same": same, "gain_db": None, **standing}
    # The export is brought to the target, so a new target moves the level and the master fader does not.
    return {"same": same, "gain_db": normalised + (master.get("gain_db") or 0.0) + float(target) - float(was), **standing}


def cmd_live_print(args: dict) -> dict:
    """One track as the song has it now, printed up to the stages Live runs itself."""
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    plugin_kit.trust_render(globals(), args, project.load_song(root))
    import daw

    return daw.render_track(root, args.get("track") or "", stop=args.get("stop"), check_audio=False)


def cmd_live_returns(args: dict) -> dict:
    """What Live needs to play the song's returns: see live_returns.describe."""
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    tag = _safe(args.get("tag") or "studio", "render tag")
    plugin_kit.trust_render(globals(), args, project.load_song(root))
    spec = importlib.util.spec_from_file_location("pawmusic_live_returns", _RETURNS_FILE)
    live_returns = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(live_returns)
    out = live_returns.describe(root, tag)
    out["errors"] = {bus: _redact(text)[:300] for bus, text in out["errors"].items()}
    return out


def _render_files(root: Path, tag: str) -> tuple[dict, list[dict]]:
    import soundfile as sf

    folder = root / "renders" / tag
    if (folder / ".publishing").exists():
        raise BridgeError("render_busy", "This render is being published. Try again shortly.")
    receipt_path = folder / "render_receipt.json"
    if not receipt_path.is_file():
        raise BridgeError("render_missing", "That render has no receipt.")
    try:
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise BridgeError("render_unreadable", "The render receipt could not be read.", f"{type(exc).__name__}: {exc}") from exc
    wanted: list[tuple[str, str, str]] = []
    for tid in (receipt.get("track_stats") or {}):
        wanted.append(("stem", tid, f"stems/{tid}.wav"))
    for bid in (receipt.get("return_stats") or {}):
        wanted.append(("return", bid, f"returns/{bid}.wav"))
    wanted.append(("master", "master", "master.wav"))
    if receipt.get("master_flac"):
        wanted.append(("master", "master-flac", "master.flac"))
    import storage

    storage.seen(root, tag)
    files = []
    for kind, name, rel in wanted:
        path = folder / rel
        entry = {"kind": kind, "name": name, "file": rel, "exists": path.is_file()}
        stored = None if entry["exists"] else storage.entry(folder, rel)
        if stored and stored.get("pack"):
            entry.update(exists=True, packed=True, bytes=stored["bytes"], frames=stored["frames"],
                         samplerate=48000, channels=stored["channels"], subtype="FLOAT")
        elif stored:
            entry["recipe"] = True
        if path.is_file():
            try:
                info = sf.info(str(path))
                entry.update(
                    {
                        "bytes": path.stat().st_size,
                        "frames": info.frames,
                        "samplerate": info.samplerate,
                        "channels": info.channels,
                        "subtype": info.subtype,
                    }
                )
            except Exception as exc:
                entry["exists"] = False
                entry["error"] = f"{type(exc).__name__}: {exc}"
        files.append(entry)
    return receipt, files


def _restore(root: Path, tag: str) -> dict:
    import storage

    try:
        return storage.restore(root, tag)
    except storage.StorageBusy as exc:
        raise BridgeError("song_busy", str(exc)) from exc
    except storage.Unrebuildable as exc:
        raise BridgeError("rebuild_failed", "Those track files could not be made again.", _redact(str(exc))[:300]) from exc


def cmd_storage(args: dict) -> dict:
    """What a song uses on disk, and the cleanup that a second call with its list's id carries out."""
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    import storage

    action = args.get("action")
    drop = _flag(bool(args.get("drop", False)), "Drop")
    limit = args.get("limit_gb")
    if limit is not None:
        limit = _num(limit, 0.1, 100000.0, "The limit")
    try:
        if action == "usage":
            return storage.usage(root)
        if action == "list":
            listed = storage.plan(root, drop=drop, limit_gb=limit)
            for item in listed["actions"]:
                if item["kind"] == "history":
                    # Thousands of hashed names say nothing; their number and size do.
                    item.update(count=len(item["files"]), files=[])
            return listed
        if action == "clean":
            if not isinstance(args.get("plan"), str):
                raise BridgeError("confirm_required", "List the cleanup first and pass the id of that list.")
            progress("tidying the song")
            return storage.clean(root, args["plan"], drop=drop, limit_gb=limit)
        if action == "tidy":
            roots = [_song(project, song) for song in args.get("songs") or []]
            result = storage.tidy(root)
            storage.trim_all(roots or [root], current=root)
            return result or {"skipped": True}
        if action in ("keep", "unkeep"):
            return {"keep": storage.keep(root, _safe(args.get("tag") or "", "render tag"), action == "keep")}
        if action == "limit_off":
            return {"settings": storage.limit_off(root)}
    except storage.StalePlan as exc:
        raise BridgeError("stale_list", str(exc)) from exc
    except storage.StorageBusy as exc:
        raise BridgeError("song_busy", str(exc)) from exc
    except ValueError as exc:
        raise BridgeError("invalid_value", str(exc)) from exc
    if action == "restore":
        return _restore(root, _safe(args.get("tag") or "", "render tag"))
    raise BridgeError("invalid_value", "Choose usage, list, clean, keep, unkeep, limit_off or restore.")


def cmd_render(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    tag = _safe(args.get("tag") or "", "render tag")
    receipt, files = _render_files(root, tag)
    return {"tag": tag, "receipt": receipt, "files": files}


def cmd_measure(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    tag = _safe(args.get("tag") or "", "render tag")
    receipt, _files = _render_files(root, tag)
    return {
        "loudness": receipt.get("loudness"),
        "tracks": receipt.get("track_stats") or {},
        "master": {"peak_dbfs": receipt.get("master_peak_dbfs"), "rms_dbfs": receipt.get("master_rms_dbfs")},
    }


def _resolve_audio(project, midi_ops, args: dict) -> Path:
    root = _song(project, args.get("song") or "")
    kind = args.get("kind")
    name = _safe(args.get("name") or "", "audio name") if kind == "version" else _free_name(args.get("name") or "", "audio name")
    if kind == "version":
        import versions
        return versions.audio_path(root, name)
    if kind == "sound":
        file = _safe(args.get("file"), "audio file")
        path = (root / ".paw_cache" / file).resolve()
        if not re.fullmatch(r"sound_[0-9a-f]{16}\.f32", file) or not path.is_file():
            raise BridgeError("audio_missing", "That sound is no longer in the cache.")
    elif kind in ("raw", "raw_return") and args.get("file"):
        part = "" if kind == "raw" else "_return"
        file = _free_name(args.get("file") or "", "audio file", 120)
        path = (root / ".paw_cache" / file).resolve()
        if not re.fullmatch(re.escape(name) + part + r"_[0-9a-f]{16}\.wav", file) or not path.is_file():
            raise BridgeError("audio_missing", "That stem is no longer in the cache.")
    elif kind == "raw":
        raw = _raw_files(root, project.load_song(root), midi_ops, args.get("tag") or "studio")["tracks"].get(name)
        if not raw or not raw.get("raw"):
            raise BridgeError("audio_missing", "That track has no pre-fader stem in the cache.")
        path = (root / ".paw_cache" / raw["raw"]).resolve()
    elif kind == "raw_return":
        printed = _raw_files(root, project.load_song(root), midi_ops, args.get("tag") or "studio").get("returns", {}).get(name)
        if not printed:
            raise BridgeError("audio_missing", "That return has no printed audio in the cache.")
        path = (root / ".paw_cache" / printed).resolve()
    else:
        tag = _safe(args.get("tag") or "", "render tag")
        # Older clients use a synthetic tag. Real renders always own their tags.
        legacy = kind == "master" and tag.endswith(".ai") and not (root / "renders" / tag / "render_receipt.json").is_file()
        if name == "master" and (kind == "master_ai" or legacy):
            base = _safe(tag[:-3], "render tag") if legacy else tag
            ai_path = (root / "renders" / base / "master.ai.wav").resolve()
            if not ai_path.is_relative_to(root.resolve()):
                raise BridgeError("audio_outside", "That file is outside the song folder.")
            layer = cmd_master_ai({**args, "tag": base, "read": True})
            if not layer["exists"] or layer["stale"]:
                raise BridgeError("audio_missing", "No current AI remaster is available for this render.")
            return ai_path
        _, files = _render_files(root, tag)
        match = next((entry for entry in files if entry["kind"] == kind and entry["name"] == name), None)
        if match is None:
            raise BridgeError("audio_not_listed", "That file is not part of this render.")
        path = root / "renders" / tag / match["file"]
        if not path.is_file() and (match.get("packed") or match.get("recipe")):
            flac = path.with_name("master.flac")
            if name == "master" and flac.is_file():
                path = flac  # the finished song plays at once
            else:
                # A rebuild can take as long as a render; Studio runs it on a worker of its own.
                raise BridgeError("restore_needed", "Its track files are not on disk.", tag)
        if not path.is_file():
            raise BridgeError("audio_missing", "That file is listed but not on disk.")
        path = path.resolve()
    if not path.is_relative_to(root.resolve()):
        raise BridgeError("audio_outside", "That file is outside the song folder.")
    return path


def cmd_resolve(args: dict) -> dict:
    project, midi_ops = _engine(args.get("engine") or "")
    path = _resolve_audio(project, midi_ops, args)
    content_type = "audio/flac" if path.suffix.lower() == ".flac" else "audio/wav"
    return {"path": str(path), "content_type": content_type, "bytes": path.stat().st_size}


def cmd_peaks(args: dict) -> dict:
    import numpy as np
    import soundfile as sf

    project, midi_ops = _engine(args.get("engine") or "")
    path = _resolve_audio(project, midi_ops, args)
    buckets = max(64, min(4000, int(args.get("buckets") or 1200)))
    with sf.SoundFile(str(path)) as handle:
        frames = len(handle)
        channels = handle.channels
        samplerate = handle.samplerate
        if frames == 0:
            return {"buckets": 0, "left": [], "right": [], "frames": 0, "samplerate": samplerate}
        size = max(1, frames // buckets)
        left = np.zeros(buckets, dtype=np.float32)
        right = np.zeros(buckets, dtype=np.float32)
        index = 0
        carry = np.zeros((0, channels), dtype=np.float32)
        block = 1 << 16
        while True:
            data = handle.read(block, dtype="float32", always_2d=True)
            if data.shape[0] == 0:
                break
            data = np.concatenate([carry, data]) if carry.shape[0] else data
            usable = (data.shape[0] // size) * size
            if usable:
                chunk = data[:usable].reshape(-1, size, channels)
                peak = np.max(np.abs(chunk), axis=1)
                count = min(peak.shape[0], buckets - index)
                if count > 0:
                    left[index : index + count] = peak[:count, 0]
                    right[index : index + count] = peak[:count, 1 if channels > 1 else 0]
                    index += count
            carry = data[usable:]
        if carry.shape[0] and index < buckets:
            left[index] = float(np.max(np.abs(carry[:, 0])))
            right[index] = float(np.max(np.abs(carry[:, 1 if channels > 1 else 0])))
            index += 1
        scale = 1000.0
        return {
            "buckets": index,
            "left": [int(round(float(v) * scale)) for v in left[:index]],
            "right": [int(round(float(v) * scale)) for v in right[:index]],
            "frames": frames,
            "samplerate": samplerate,
        }


def _get_track(project, song: dict, track_id: str) -> dict:
    try:
        return project.get_track(song, track_id)
    except KeyError as exc:
        raise BridgeError("unknown_track", "That track is not in this song.") from exc


def _instrument(midi_ops, track: dict) -> str:
    engine_spec = track.get("engine") or {}
    name = engine_spec.get("name") if engine_spec.get("type") == "paw" else "generic"
    return name if name in midi_ops.INSTRUMENT_RANGES else "generic"


def cmd_midi(args: dict) -> dict:
    project, midi_ops = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    song = project.load_song(root)
    track = _get_track(project, song, track_id)
    if track.get("kind") != "midi":
        raise BridgeError("not_midi", "That track is not a MIDI track.")
    source = project.resolve_song_asset(root, track["source"])
    if not source.is_file():
        raise BridgeError("midi_missing", "The track's MIDI file is not on disk.")
    instrument = _instrument(midi_ops, track)
    data = source.read_bytes()
    revision = hashlib.sha256(data).hexdigest()
    _keep_revision(project, root, data, revision)
    with tempfile.TemporaryDirectory(prefix="pawmusic-read-") as folder:
        read = Path(folder) / source.name
        read.write_bytes(data)
        head = {
            "track": track_id,
            "source": track["source"],
            "locked": bool(track.get("locked")),
            "instrument": instrument,
            "file_sha": revision,
        }
        region = _bar_beats(song, {"bars": args.get("bars")})
        if region is None:
            return {
                **head,
                "to_json": midi_ops.to_json_dict(read),
                "inspect": midi_ops.inspect_midi(read),
                "validate": midi_ops.validate_midi(read, instrument=instrument),
            }
        doc = midi_ops.to_json_dict(read)
        check = midi_ops.validate_midi(read, instrument=instrument)
        return {
            **head,
            **_bars_named(song, region),
            "notes_total": len(doc["notes"]),
            "to_json": {
                "ticks_per_beat": doc["ticks_per_beat"],
                "time_signature": doc["time_signature"],
                "unit": "beats",
                "notes": [n for n in doc["notes"] if region[0] <= n["start_beat"] < region[1]],
                **{key: [event for event in doc[key] if region[0] <= event["beat"] < region[1]] for key in ("cc", "wheel")},
            },
            "validate": {"valid": check["valid"], "errors": check["errors"][:5]},
        }


# ---- write commands (lock-aware) -----------------------------------------


def _bars_named(song: dict, region: tuple[float, float]) -> dict:
    """The bars and beats of a region, as an answer names them."""
    per_bar = int((song.get("time_signature") or [4, 4])[0])
    return {"bars": [int(region[0] // per_bar) + 1, int(region[1] // per_bar)], "beats": list(region)}


def _note_changes(before: list[dict], after: list[dict]) -> dict:
    """The notes that are gone and the notes that are new; a changed note counts as both."""
    keys = ("beat", "dur", "pitch", "vel", "ch", "track")
    tally = lambda rows: Counter(tuple(round(row[key], 6) for key in keys) for row in rows)
    old, new = tally(before), tally(after)
    return {name: [dict(zip(keys, row)) for row in sorted(diff.elements())]
            for name, diff in (("added", new - old), ("removed", old - new))}


def _write_bars(midi_ops, args: dict, song: dict, data: bytes, folder: Path, region: tuple[float, float]) -> tuple[dict, dict]:
    """The whole part for a save that names its bars: what starts outside them as `data` has it, and
    what starts inside them as given. Returns that and what changed."""
    lo, hi = region
    before = _midi_doc(midi_ops, data, folder)
    named = _bars_named(song, region)
    given = {
        "notes": _clean_notes(args.get("notes")),
        "cc": None if args.get("cc") is None else _clean_controls(args.get("cc"), ("beat", "ch", "track", "control", "value")),
        "wheel": None if args.get("wheel") is None else _clean_controls(args.get("wheel"), ("beat", "ch", "track", "pitch")),
    }
    for rows in given.values():
        if any(not lo <= _num(row.get("beat"), 0.0, 100000.0, "Position") < hi for row in rows or []):
            raise BridgeError("outside_bars", f"With bars {named['bars'][0]} to {named['bars'][1]}, everything sent must "
                              f"start from beat {lo:g} up to, not including, beat {hi:g}. Nothing was written.")
    old = [{"beat": n["start_beat"], "dur": n["dur_beat"], "pitch": n["pitch"], "vel": n["velocity"],
            "ch": n["channel"], "track": n["track"]} for n in before["notes"]]
    inside = [n for n in old if lo <= n["beat"] < hi]
    part = {"notes": [n for n in old if not lo <= n["beat"] < hi] + given["notes"],
            "ticks_per_beat": before["ticks_per_beat"]}
    for key in ("cc", "wheel"):
        part[key] = before[key] if given[key] is None else [e for e in before[key] if not lo <= e["beat"] < hi] + given[key]
    return part, {**named, "notes_in_bars": len(given["notes"]), "notes_total": len(part["notes"]),
                  "changed": _note_changes(inside, given["notes"])}


def cmd_midi_all(args: dict) -> dict:
    """Every MIDI track's notes and controllers in one read, for the page to compare later changes with.
    A track whose file cannot be read is left out, as it is when read on its own."""
    project, midi_ops = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    tracks = {}
    for track_id, track in project.load_song(root)["tracks"].items():
        if track.get("kind") != "midi":
            continue
        try:
            doc = midi_ops.to_json_dict(project.resolve_song_asset(root, track["source"]))
        except Exception:
            continue
        tracks[track_id] = {"to_json": {key: doc.get(key) or [] for key in ("notes", "cc", "wheel")}}
    return {"tracks": tracks}


def _notes_view(midi_ops, path: Path) -> list[dict]:
    doc = midi_ops.to_json_dict(path)
    return [
        {
            "beat": note["start_beat"],
            "dur": note["dur_beat"],
            "pitch": int(note["pitch"]),
            "vel": int(note["velocity"]),
            "ch": int(note["channel"]),
            "track": int(note["track"]),
        }
        for note in (doc.get("notes") or [])
    ]


def _publish(project, written: Path, target: Path) -> None:
    """Rename a finished file over the one it replaces, on the drive where the engine can say so."""
    getattr(project, "publish", os.replace)(written, target)


@contextlib.contextmanager
def _recorded(project, root: Path, label: str):
    """One note file replaced, as one Undo step."""
    if hasattr(project, "recorded"):
        with project.recorded(root, label):
            yield
        return
    yield
    project.record_state(root, label)


def _midi_destination(project, root, song, track_id):
    rel = f"midi/{track_id}.mid"
    path = project.resolve_song_asset(root, rel)
    if path.exists() or (root / rel).is_symlink():
        return None
    if any(project.resolve_song_asset(root, item["source"]) == path for item in song["tracks"].values()):
        return None
    return path


def _midi_split(project, midi_ops, root: Path, song: dict, track_id: str, track: dict, source: Path, opts: dict) -> dict:
    mode = opts.get("mode", "pitch")
    if mode not in ("pitch", "channel", "voice"):
        raise BridgeError("invalid_value", "Split mode must be pitch, channel or voice.")
    split_pitch = int(_num(opts.get("split_pitch", 60), 0, 127, "Split pitch"))
    instrument = _instrument(midi_ops, track)
    scratch = source.parent / f".split-{track_id}-{os.urandom(4).hex()}"
    scratch.mkdir(parents=True, exist_ok=False)
    try:
        parts = sorted(midi_ops.split_midi(source, scratch, mode=mode, split_pitch=split_pitch), key=lambda path: path.name)
        if not parts:
            raise BridgeError("invalid_value", "The track has no notes to split.")
        first_tmp = source.parent / f".{source.name}.{os.urandom(4).hex()}.tmp"
        try:
            shutil.copyfile(parts[0], first_tmp)
            check = midi_ops.validate_midi(first_tmp, instrument=instrument)
            notes = _notes_view(midi_ops, first_tmp)
            if not check["valid"] and notes:
                raise BridgeError("invalid_value", "The split notes are not playable: " + str(check["errors"][0])[:200])
            _publish(project, first_tmp, source)
        except Exception:
            first_tmp.unlink(missing_ok=True)
            raise
        created: list[str] = []
        existing = set((project.load_song(root).get("tracks") or {}).keys())
        for part in parts[1:]:
            suffix = re.sub(r"[^A-Za-z0-9._-]+", "_", part.stem)[:40] or "part"
            base = f"{track_id}_{suffix}"[:80].rstrip(" .")
            new_id = base
            counter = 2
            while new_id in existing or _midi_destination(project, root, song, new_id) is None:
                tail = f"_{counter}"
                new_id = base[: 80 - len(tail)].rstrip(" .") + tail
                counter += 1
            existing.add(new_id)
            rel = f"midi/{new_id}.mid"
            dest = root / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            with part.open("rb") as src, dest.open("xb") as dst:
                shutil.copyfileobj(src, dst)
            engine_spec = json.loads(json.dumps(track.get("engine") or {"type": "synth", "name": "pluck", "preset": None, "params": {}}))
            project.add_track(
                root,
                track_id=new_id,
                kind="midi",
                source=rel,
                engine=engine_spec,
                **({"copy_of": track} if hasattr(project, "PLUCK_TUNINGS") else {}),
                gain_db=float(track.get("gain_db", 0.0)),
                pan=float(track.get("pan", 0.0)),
                sends=json.loads(json.dumps(track.get("sends") or {})),
                fx=json.loads(json.dumps(track.get("fx") or [])),
                automation=json.loads(json.dumps(track.get("automation") or {})),
            )
            created.append(new_id)
        updated = _get_track(project, project.load_song(root), track_id)
        return {"notes": notes, "track": updated, "created": created, "inspect": midi_ops.inspect_midi(source)}
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def _midi_merge(project, midi_ops, root: Path, song: dict, track_id: str, track: dict, source: Path, opts: dict, instrument: str) -> dict:
    tracks = song.get("tracks") or {}
    wanted = opts.get("tracks")
    if wanted is None:
        sources = [tid for tid, item in tracks.items() if tid != track_id and item.get("kind") == "midi"]
    else:
        if not isinstance(wanted, list) or not wanted or len(wanted) > 32:
            raise BridgeError("invalid_value", "Merge tracks must be a non-empty list of up to 32 track names.")
        sources = []
        for name in wanted:
            _free_name(name, "source track name")
            if name == track_id or name in sources:
                continue
            if name not in tracks:
                raise BridgeError("unknown_track", f"Unknown track '{name}'.")
            if tracks[name].get("kind") != "midi":
                raise BridgeError("not_midi", "Only MIDI tracks can be merged.")
            sources.append(name)
    if not sources:
        raise BridgeError("invalid_value", "There are no other MIDI tracks to merge.")
    inputs = [source]
    for name in sources:
        path = project.resolve_song_asset(root, tracks[name]["source"])
        if not path.is_file():
            raise BridgeError("midi_missing", f"The MIDI file for '{name}' is not on disk.")
        inputs.append(path)
    tmp = source.parent / f".{source.name}.{os.urandom(4).hex()}.tmp"
    try:
        midi_ops.merge_midis(inputs, tmp, bpm=float(song["bpm"]))
        check = midi_ops.validate_midi(tmp, instrument=instrument)
        notes = _notes_view(midi_ops, tmp)
        if not check["valid"] and notes:
            raise BridgeError("invalid_value", "The merged notes are not playable: " + str(check["errors"][0])[:200])
        with _recorded(project, root, "midi write"):
            _publish(project, tmp, source)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    updated = _get_track(project, project.load_song(root), track_id)
    return {"notes": notes, "track": updated, "sources": sources, "inspect": midi_ops.inspect_midi(source)}


# What each MIDI operation can be told. bars is the passage as Studio counts it, from 1 with the last bar
# included; from_bar and to_bar are the older positions from 0 that scripts send.
_MIDI_OPTIONS = {
    "quantize": ("grid", "strength", "swing", "bars"),
    "humanize": ("timing_beats", "vel_jitter", "seed", "bars"),
    "transpose": ("semitones", "bars", "from_bar", "to_bar", "channel", "include_drums"),
    "split": ("mode", "split_pitch"),
    "merge": ("tracks",),
}


def _bar_beats(song: dict, opts: dict) -> tuple[float, float] | None:
    """The beats `bars` names, or None for the whole track."""
    if opts.get("bars") is None:
        return None
    if opts.get("from_bar") is not None or opts.get("to_bar") is not None:
        raise BridgeError("invalid_value", "Give bars (from 1) or from_bar and to_bar (positions from 0), not both.")
    span = mix_tools.Mix(globals()).positions(song, {"bars": opts["bars"]})
    if "start_bar" not in span:
        raise BridgeError("invalid_value", "bars is a bar number or [first, last], counting from 1.")
    beats = int((song.get("time_signature") or [4, 4])[0])
    return float(span["start_bar"] * beats), float(span["end_bar"] * beats)


def cmd_midi_ops(args: dict) -> dict:
    project, midi_ops = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    op = args.get("op")
    if op not in ("quantize", "humanize", "transpose", "split", "merge"):
        raise BridgeError("invalid_value", "MIDI op must be quantize, humanize, transpose, split or merge.")
    opts = args.get("args")
    if opts is None:
        opts = {}
    if not isinstance(opts, dict):
        raise BridgeError("invalid_value", "MIDI op arguments must be an object.")
    unknown = [key for key in opts if key not in _MIDI_OPTIONS[op]]
    if unknown:
        raise BridgeError("unknown_argument", f"{op} takes {', '.join(_MIDI_OPTIONS[op])}. Unknown: {', '.join(unknown)}. Nothing was changed.")
    song = project.load_song(root)
    region = _bar_beats(song, opts)
    track = _get_track(project, song, track_id)
    if track.get("kind") != "midi":
        raise BridgeError("not_midi", "That track is not a MIDI track.")
    project.assert_unlocked(root, track_id)
    source = project.resolve_song_asset(root, track["source"])
    if not source.is_file():
        raise BridgeError("midi_missing", "The track's MIDI file is not on disk.")
    midi_ops.guard_output(source)
    if op == "split":
        with project.edit_transaction(root, "split MIDI"):
            return _midi_split(project, midi_ops, root, song, track_id, track, source, opts)
    instrument = _instrument(midi_ops, track)
    if op == "merge":
        return _midi_merge(project, midi_ops, root, song, track_id, track, source, opts, instrument)
    tmp = source.parent / f".{source.name}.{os.urandom(4).hex()}.tmp"
    try:
        if op == "quantize":
            grid = _num(opts.get("grid", 0.25), 0.001, 64.0, "Quantize grid")
            strength = _num(opts.get("strength", 0.8), 0.0, 1.0, "Quantize strength")
            swing = _num(opts.get("swing", 0.0), 0.0, 0.5, "Quantize swing")
            midi_ops.quantize_midi(source, tmp, grid=grid, strength=strength, swing=swing, **({"beats": region} if region else {}))
        elif op == "humanize":
            timing = _num(opts.get("timing_beats", 0.015), 0.0, 1.0, "Humanize timing")
            jitter = int(_num(opts.get("vel_jitter", 8), 0, 64, "Humanize velocity jitter"))
            seed = int(_num(opts.get("seed", 42), 0, 2147483647, "Humanize seed"))
            midi_ops.humanize_midi(source, tmp, timing_beats=timing, vel_jitter=jitter, seed=seed, **({"beats": region} if region else {}))
        else:
            if opts.get("semitones") is None:
                raise BridgeError("invalid_value", "semitones is required for transpose.")
            kwargs: dict = {"semitones": int(_num(opts.get("semitones"), -72.0, 72.0, "Semitones"))}
            if opts.get("from_bar") is not None:
                kwargs["from_bar"] = _num(opts.get("from_bar"), 0.0, 100000.0, "From bar")
            if opts.get("to_bar") is not None:
                kwargs["to_bar"] = _num(opts.get("to_bar"), 0.0, 100000.0, "To bar")
            if opts.get("channel") is not None:
                kwargs["channel"] = int(_num(opts.get("channel"), 0, 15, "Channel"))
            if opts.get("include_drums") is not None:
                kwargs["include_drums"] = _flag(opts.get("include_drums"), "Include drums")
            if region:
                kwargs["beats"] = region
            midi_ops.transpose_midi(source, tmp, **kwargs)
        check = midi_ops.validate_midi(tmp, instrument=instrument)
        notes = _notes_view(midi_ops, tmp)
        if not check["valid"] and notes:
            raise BridgeError("invalid_value", "The edited notes are not playable: " + str(check["errors"][0])[:200])
        changed = _note_changes(_notes_view(midi_ops, source), notes)
        with _recorded(project, root, "midi write"):
            _publish(project, tmp, source)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    updated = _get_track(project, project.load_song(root), track_id)
    return {"notes": notes, "changed": changed, "track": updated, "created": [], "inspect": midi_ops.inspect_midi(source), "validate": check}


def _print_way(value) -> int:
    if value not in (1, 2) or isinstance(value, bool):
        raise BridgeError("invalid_value", "plugin_print is 1 (the old way) or 2 (the new way).")
    return int(value)


def _track_args(args: dict) -> dict:
    updates: dict = {}
    if args.get("gain_db") is not None:
        updates["gain_db"] = _num(args["gain_db"], -60.0, 12.0, "Gain")
    if args.get("pan") is not None:
        updates["pan"] = _num(args["pan"], -1.0, 1.0, "Pan")
    if args.get("mute") is not None:
        updates["mute"] = _flag(args["mute"], "Mute")
    if args.get("solo") is not None:
        updates["solo"] = _flag(args["solo"], "Solo")
    if args.get("plugin_print") is not None:
        updates["plugin_print"] = _print_way(args["plugin_print"])
    engine_spec = args.get("track_engine")
    if engine_spec is not None:
        if not isinstance(engine_spec, dict):
            raise BridgeError("invalid_value", "The engine must be an object.")
        unknown = [key for key in engine_spec if key not in ("type", "name", "preset")]
        if unknown:
            raise BridgeError("unknown_argument", f"track_engine takes type, name, preset. Unknown: {', '.join(unknown)}. Nothing was changed.")
        kind = engine_spec.get("type")
        if kind == "synth":
            if engine_spec.get("name") not in SYNTHS:
                raise BridgeError("invalid_value", "Unknown synth.")
            updates["engine"] = {"type": "synth", "name": engine_spec["name"], "preset": None, "params": {}}
        elif kind == "paw":
            updates["engine"], _ = _paw_engine(args.get("engine") or "", str(engine_spec.get("name") or ""), engine_spec.get("preset"))
        else:
            raise BridgeError("invalid_value", "Only synth and pawmusic instruments can be chosen here.")
    if not updates:
        raise BridgeError("invalid_value", "Nothing to change.")
    return updates


def cmd_track_update(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    updates = _track_args(args)
    _get_track(project, project.load_song(root), track_id)
    before = project.get_track(project.load_song(root), track_id)
    track = project.update_track(root, track_id, **updates)
    # A track without the field prints the old way.
    return {"track": track, "before": {key: before.get(key, 1 if key == "plugin_print" else None) for key in updates}}


def _recording_track_add(project, root: Path, file: str) -> dict:
    """A new track whose recording is a sound file from outside the song, copied in."""
    import clip_edit

    taken = {name.casefold() for name in project.load_song(root).get("tracks") or {}}
    base = re.sub(r"\.{2,}", ".", re.sub(r"[^A-Za-z0-9._-]+", "_", Path(file).stem)).strip("._-")[:60] or "recording"
    if _RESERVED_NAME.match(base):
        base = "recording_" + base
    name, n = base, 1
    while name.casefold() in taken:
        n += 1
        name = f"{base}_{n}"
    try:
        source = clip_edit.add_file(root, file)
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc
    with project.edit_transaction(root, "add recording track"):
        track = project.add_track(root, track_id=name, kind="stem", source=source)
    return {"track": track, "label": "recording"}


def cmd_track_add(args: dict) -> dict:
    project, midi_ops = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    if args.get("file"):
        return _recording_track_add(project, root, str(args["file"]))
    track_id = _track(args.get("track") or "", "track name")
    song = project.load_song(root)
    if track_id in (song.get("tracks") or {}):
        raise BridgeError("track_exists", "A track with that name already exists.")
    synth = args.get("synth") or "pluck"
    if synth not in SYNTHS:
        raise BridgeError("invalid_value", "Unknown synth.")
    instrument = args.get("instrument")
    engine_spec, label = _engine_spec(project, {**instrument, "engine": args.get("engine")}, None) if isinstance(instrument, dict) else (
        {"type": "synth", "name": synth, "preset": None, "params": {}}, synth)
    if _midi_destination(project, root, song, track_id) is None:
        raise BridgeError("track_exists", "This MIDI file already exists. Choose a new track name.")
    with project.edit_transaction(root, "add MIDI track"):
        rel = f"midi/{track_id}.mid"
        midi_ops.from_json(
            {"bpm": float(song["bpm"]), "time_signature": song.get("time_signature", [4, 4]), "unit": "beats", "notes": []},
            root / rel,
        )
        track = project.add_track(
            root,
            track_id=track_id,
            kind="midi",
            source=rel,
            engine=engine_spec,
            gain_db=_num(args.get("gain_db", -6.0), -60.0, 12.0, "Gain"),
            pan=_num(args.get("pan", 0.0), -1.0, 1.0, "Pan"),
        )
    return {"track": track, "label": label}


def cmd_track_remove(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    song = project.load_song(root)
    _get_track(project, song, track_id)
    rest = {**song, "tracks": {tid: item for tid, item in song["tracks"].items() if tid != track_id}}
    _check_song(song, rest, root)
    removed = project.remove_track(root, track_id)
    return {"removed": removed}


def _clip_call(args: dict):
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _safe(args.get("track") or "", "track")
    _get_track(project, project.load_song(root), track_id)
    import clip_edit

    return clip_edit, root, track_id


def cmd_clip_read(args: dict) -> dict:
    clip_edit, root, track_id = _clip_call(args)
    try:
        wanted = str(args.get("notes") or "")
        return clip_edit.describe(root, track_id, notes=wanted in ("1", "true", "True"), curves=wanted == "curves")
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def cmd_clip_parts(args: dict) -> dict:
    clip_edit, root, track_id = _clip_call(args)
    try:
        at = args.get("at")
        return clip_edit.parts(root, track_id, wait=not args.get("later"), at_s=None if at in (None, "") else max(0.0, float(at)))
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def cmd_clip_warm(args: dict) -> dict:
    clip_edit, root, track_id = _clip_call(args)
    try:
        return {"clips": clip_edit.warm(root, track_id)}
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def cmd_clip_unprinted(args: dict) -> dict:
    clip_edit, root, track_id = _clip_call(args)
    try:
        return {"clips": clip_edit.unprinted(root, track_id, long=bool(args.get("long")))}
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def cmd_clip_print(args: dict) -> dict:
    clip_edit, root, track_id = _clip_call(args)
    try:
        return {"clips": clip_edit.print_repairs(root, track_id, long=bool(args.get("long")))}
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def cmd_clip_edit(args: dict) -> dict:
    clip_edit, root, track_id = _clip_call(args)
    base = args.get("base")
    try:
        return clip_edit.edit(root, track_id, args.get("ops"), None if base in (None, "") else str(base))
    except PermissionError as exc:
        raise BridgeError("track_locked", _redact(str(exc))[:300]) from exc
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def _repair_view(args: dict):
    _, root, track_id = _clip_call(args)
    import repair_view

    return repair_view, root, track_id


def cmd_clip_repairs(args: dict) -> dict:
    _engine(args.get("engine") or "")
    import repair_view

    return {"tools": repair_view.catalogue()}


def cmd_clip_problems(args: dict) -> dict:
    repair_view, root, track_id = _repair_view(args)
    wanted = [name for name in str(args.get("tools") or "").split(",") if name]
    try:
        return repair_view.problems(root, track_id, args.get("clip") or None, wanted or None)
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def cmd_clip_listen(args: dict) -> dict:
    repair_view, root, track_id = _repair_view(args)
    try:
        add = json.loads(args["add"]) if args.get("add") else None
        span = [None if args.get(key) in (None, "") else float(args[key]) for key in ("from", "to")]
        return repair_view.listen(root, track_id, args.get("clip") or None, str(args.get("hear") or "after"), args.get("step") or None, add, *span, wait=not args.get("later"))
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def cmd_clip_words_status(args: dict) -> dict:
    _engine(args.get("engine") or "")
    import words

    return words.status()


def cmd_clip_words_download(args: dict) -> dict:
    _engine(args.get("engine") or "")
    import words

    try:
        return words.download(str(args.get("model") or ""), args.get("confirm_bytes"))
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc
    except OSError as exc:
        raise BridgeError("download_failed", "The download failed. Check the connection and free space, then try again.") from exc


def cmd_clip_words_find(args: dict) -> dict:
    """A clip's words, found or placed from typed lyrics. Reads only; the Studio saves them."""
    _, root, track_id = _clip_call(args)
    import project
    import words

    # Finding words takes a while: refuse a locked track before, not after.
    if project.load_song(root)["tracks"][track_id].get("locked"):
        raise BridgeError("track_locked", f"{track_id} is locked.")
    clip = str(args.get("clip") or "") or None
    language = str(args.get("language") or "auto")
    model = str(args.get("model") or "standard")
    lyrics = str(args.get("lyrics") or "")
    try:
        if lyrics.strip():
            return words.place_lyrics(root, track_id, clip, lyrics, language, model)
        return words.find(root, track_id, clip, language, model)
    except words.Missing as exc:
        raise BridgeError("words_missing", str(exc)) from exc
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def _note_check(args: dict):
    project, midi_ops = _engine(args.get("engine") or "")
    try:
        import note_check
        import note_check_song
    except ImportError as exc:
        raise BridgeError("engine_old", "This engine does not include the note check.") from exc
    return project, midi_ops, note_check, note_check_song


def _note_check_song(args: dict):
    project, midi_ops, note_check, note_check_song = _note_check(args)
    root = _song(project, args.get("song") or "")
    return project, midi_ops, note_check, note_check_song, root, _track(args.get("track") or "")


def cmd_note_check_status(args: dict) -> dict:
    return _note_check(args)[2].status()


def cmd_note_check_download(args: dict) -> dict:
    note_check = _note_check(args)[2]
    try:
        return note_check.download(args.get("confirm_bytes"))
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc
    except OSError as exc:
        raise BridgeError("download_failed", "The download failed. Check the connection and free space, then try again.") from exc


def cmd_note_check(args: dict) -> dict:
    """Reads the track and the recording; writes only its own answer under the song's cache."""
    project, _, note_check, note_check_song, root, track_id = _note_check_song(args)
    offset = args.get("offset_s")
    offset = None if offset in (None, "") else _num(offset, -3600.0, 3600.0, "offset_s")
    source = str(args.get("recording") or "")
    if not source or len(source) > 1000 or "\x00" in source:
        raise BridgeError("invalid_value", "Name a recording: an audio track of this song or a sound file.")
    try:
        track = _get_track(project, project.load_song(root), track_id)
        midi = project.resolve_song_asset(root, track["source"])
        data = midi.read_bytes() if track.get("kind") == "midi" else None
        result = note_check_song.check(root, track_id, source, str(args.get("instrument") or ""), offset, data=data)
        _keep_revision(project, root, data, result["file_sha"])
    except note_check.Missing as exc:
        raise BridgeError("note_check_missing", str(exc)) from exc
    except (ValueError, sf_error()) as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc
    return result


def sf_error():
    import soundfile

    return soundfile.LibsndfileError


def cmd_note_check_listen(args: dict) -> dict:
    _, _, _, note_check_song, root, track_id = _note_check_song(args)
    try:
        return note_check_song.listen(root, str(args.get("check") or ""), track_id, str(args.get("proposal") or ""))
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def cmd_note_check_audio(args: dict) -> dict:
    _, _, _, note_check_song, root, _ = _note_check_song(args)
    try:
        path = note_check_song.audio_path(root, str(args.get("file") or ""))
    except ValueError as exc:
        raise BridgeError("audio_missing", str(exc)) from exc
    return {"path": str(path), "content_type": "audio/wav", "bytes": path.stat().st_size}


def cmd_note_check_apply(args: dict) -> dict:
    """The accepted proposals, written like any note edit: one step, controllers and bends kept."""
    _, _, _, note_check_song, root, track_id = _note_check_song(args)
    accept = args.get("accept")
    if not isinstance(accept, list) or not all(isinstance(item, str) for item in accept) or len(accept) > 5000:
        raise BridgeError("invalid_value", "accept is a list of proposal ids from the check.")
    try:
        notes, base = note_check_song.accepted(root, str(args.get("check") or ""), track_id, accept)
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc
    return cmd_midi_write({"engine": args.get("engine"), "song": args.get("song"), "track": track_id,
                           "notes": notes, "base": base, "keep_controls": True})


def cmd_track_lock(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    locked = _flag(args.get("locked"), "Locked")
    _get_track(project, project.load_song(root), track_id)
    if locked:
        digest = project.lock_track(root, track_id)
        return {"track": track_id, "locked": True, "sha256": digest}
    project.unlock_track(root, track_id)
    return {"track": track_id, "locked": False}


def _clean_notes(rows) -> list[dict]:
    if not isinstance(rows, list) or len(rows) > MAX_NOTES:
        raise BridgeError("invalid_value", "The note list is missing or too large.")
    notes = []
    for row in rows:
        if not isinstance(row, dict):
            raise BridgeError("invalid_value", "Every note must be an object.")
        notes.append(
            {
                "beat": _num(row.get("beat"), 0.0, 100000.0, "Note start"),
                "dur": _num(row.get("dur"), 0.01, 10000.0, "Note length"),
                "pitch": int(_num(row.get("pitch"), 0, 127, "Note pitch")),
                "vel": int(_num(row.get("vel"), 1, 127, "Note velocity")),
                "ch": int(_num(row.get("ch", 0), 0, 15, "Note channel")),
                "track": int(_num(row.get("track", 0), 0, 255, "Note track")),
            }
        )
    return notes


def _clean_controls(rows, keys: tuple[str, ...]) -> list[dict]:
    if rows is None:
        return []
    if not isinstance(rows, list) or len(rows) > MAX_NOTES:
        raise BridgeError("invalid_value", "The controller list is missing or too large.")
    out = []
    for row in rows:
        if not isinstance(row, dict):
            raise BridgeError("invalid_value", "Every controller event must be an object.")
        out.append({key: row.get(key) for key in keys if key in row or key not in ("ch", "track")})
    return out


def _check_outside_unchanged(midi_ops, before: Path, after: Path, bounds, selected=None) -> None:
    """A write bound to a passage may not touch a note, controller or bend that starts outside it.

    A passage made of highlighted notes binds those notes only: every other note, even one that
    starts at the same beat (a chord), stays exactly as it is, and new notes may start only inside.
    A loop passage binds every note that starts in its bars.

    Beats are compared exactly as the file reads back (tick / ticks_per_beat, the numbers get.midi
    reports and Studio's context hands out), so a note one tick away is another note and a note one
    tick before the passage is outside it.
    """
    if not isinstance(bounds, list) or len(bounds) != 2 or not all(isinstance(b, (int, float)) and math.isfinite(b) for b in bounds):
        raise BridgeError("invalid_value", "The bound passage is not valid.")
    lo, hi = float(bounds[0]), float(bounds[1])

    def read(path: Path) -> dict:
        return midi_ops.to_json_dict(path) if path.is_file() else {"notes": [], "cc": [], "wheel": []}

    def row(kind: str, item: dict) -> tuple:
        return (kind, *sorted(item.items()))

    def outside(doc: dict, kinds) -> list:
        rows = []
        for kind, start in kinds:
            for item in doc.get(kind) or []:
                if not lo <= float(item[start]) < hi:
                    rows.append(row(kind, item))
        return sorted(rows, key=repr)

    old, new = read(before), read(after)
    refuse = BridgeError("live_payload_outside", "The edit changes notes outside the musician's selected passage. Nothing was written.")
    events = (("cc", "beat"), ("wheel", "beat"))
    if outside(old, events) != outside(new, events):
        raise refuse
    if not selected:
        if outside(old, (("notes", "start_beat"),)) != outside(new, (("notes", "start_beat"),)):
            raise refuse
        return
    if not isinstance(selected, list) or not all(isinstance(n, dict) for n in selected):
        raise BridgeError("invalid_value", "The bound notes are not valid.")
    others = list(old.get("notes") or [])
    for want in selected:
        match = next((i for i, n in enumerate(others) if float(n["start_beat"]) == float(want.get("beat", math.nan))
                      and float(n["dur_beat"]) == float(want.get("dur", math.nan))
                      and n["pitch"] == want.get("pitch") and n["velocity"] == want.get("vel")
                      and n.get("channel", 0) == want.get("ch", 0) and n.get("track", 0) == want.get("track", 0)), None)
        if match is None:
            raise BridgeError("stale_context", "The highlighted notes are no longer in the song. Nothing was written.")
        others.pop(match)
    kept = sorted((row("notes", n) for n in others), key=repr)
    rest = sorted((row("notes", n) for n in new.get("notes") or []), key=repr)
    for item in kept:
        if item not in rest:
            raise refuse
        rest.remove(item)
    added = [dict(item[1:]) for item in rest]
    if any(not lo <= float(n["start_beat"]) < hi for n in added):
        raise refuse


_REVISION = re.compile(r"[0-9a-f]{64}")


def _revision_path(project, root: Path, revision: str) -> Path:
    return root / getattr(project, "HISTORY_DIR", ".paw_cache/undo") / "blobs" / revision


def _keep_revision(project, root: Path, data: bytes, revision: str) -> None:
    """Keep the exact bytes a view was read from, so a later save can name them as its base."""
    path = _revision_path(project, root, revision)
    if path.is_file():
        return
    tmp = path.with_name(f".{revision}.{os.urandom(4).hex()}.tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_bytes(data)
        _publish(project, tmp, path)  # Undo may later rely on this very file
    except OSError:
        tmp.unlink(missing_ok=True)


def _base_bytes(project, root: Path, revision: str) -> bytes | None:
    path = _revision_path(project, root, revision)
    try:
        data = path.read_bytes()
    except OSError:
        return None
    return data if hashlib.sha256(data).hexdigest() == revision else None


def _note_merge():
    """The engine's note merge, which Undo uses too."""
    import midi_merge

    return midi_merge


def _midi_doc(midi_ops, data: bytes, folder: Path) -> dict:
    return _note_merge().read_doc(data, folder)


def _midi_events(doc: dict) -> Counter:
    return _note_merge().midi_events(doc)


def _event_text(event) -> str:
    kind, ch, part, key, at = event[:5]
    where = f"beat {float(at):g}" + (f" channel {ch + 1}" if ch else "") + (f" part {part}" if part else "")
    if kind == "note":
        return f"note {key} at {where}"
    return (f"controller {key}" if kind == "cc" else "pitch bend") + f" at {where}"


def _conflict(reason: str, message: str, events=()) -> BridgeError:
    listed = ", ".join(_event_text(e) for e in sorted(set(events))[:4])
    return BridgeError("midi_conflict", message, (reason + (": " + listed if listed else ""))[:200])


def _merge_midi(base: Counter, mine: Counter, theirs: Counter) -> Counter | None:
    """Three-way merge of whole-part saves. Returns the result, or None when the save changes nothing."""
    merge = _note_merge()
    try:
        return merge.merge_events(base, mine, theirs)
    except merge.Overlap as exc:
        raise _conflict("overlap", exc.message, exc.events) from exc


def _notes_only(events: Counter) -> Counter:
    return Counter({event: count for event, count in events.items() if event[0] == "note"})


def _review_groups(base: Counter, mine: Counter, theirs: Counter) -> dict:
    """Split the note changes of both sides into groups. Changes of the two sides join when they touch the
    same note (pitch, channel and part at an overlapping time); changes of one side join when they sound
    at an overlapping time in the same part, so a moved, re-pitched or re-voiced note stays one edit. A
    group with changes from one side only is a separate edit and kept whichever version is chosen."""
    nodes = []
    for side, other in (("mine", mine), ("saved", theirs)):
        for sign, diff in (("removed", base - other), ("added", other - base)):
            nodes.extend((side, sign, event) for event in diff.elements())
    parent = list(range(len(nodes)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    active: list = []
    for i in sorted(range(len(nodes)), key=lambda i: nodes[i][2][4]):
        side, _, event = nodes[i]
        active = [j for j in active if nodes[j][2][5] > event[4]]
        for j in active:
            other_side, _, other = nodes[j]
            if (other[:4] == event[:4]) if other_side != side else (other[2] == event[2]):
                parent[find(i)] = find(j)
        active.append(i)
    members: dict = {}
    for i, node in enumerate(nodes):
        members.setdefault(find(i), []).append(node)
    out = {"mine": [], "saved": [], "agreed": [], "conflicts": []}
    for group in members.values():
        parts = {f"{side}_{sign}": Counter() for side in ("mine", "saved") for sign in ("removed", "added")}
        for side, sign, event in group:
            parts[f"{side}_{sign}"][event] += 1
        sides = {side for side, _, _ in group}
        if sides != {"mine", "saved"}:
            out[sides.pop()].append(parts)
        elif (parts["mine_removed"] == parts["saved_removed"] and parts["mine_added"] == parts["saved_added"]
              and all(base[e] == 1 for e in parts["mine_removed"]) and all(theirs[e] == 1 for e in parts["mine_added"])):
            out["agreed"].append(parts)
        else:
            out["conflicts"].append(parts)
    return out


def _apply_changes(base: Counter, removed: Counter, added: Counter) -> Counter:
    result = base.copy()
    result.subtract(removed)
    if any(count < 0 for count in result.values()):
        raise _conflict("overlap", "This edit removes notes the saved version no longer has. Nothing was saved; review both versions.")
    result = +result
    result.update(added)
    return result


def _note_rows(events: Counter) -> list:
    rows = []
    for event, count in sorted(events.items(), key=lambda item: (item[0][4], item[0][1:])):
        if event[0] == "note":
            _, ch, part, pitch, start, end, vel = event
            rows.extend({"beat": float(start), "dur": float(end - start), "pitch": pitch, "vel": vel, "ch": ch, "track": part} for _ in range(count))
    return rows


def _review(base: Counter | None, mine: Counter, theirs: Counter) -> dict:
    """The two results a review offers. With the common base, each keeps both sides' separate edits and
    the choice decides only the conflicting groups; without it, the choice is between the whole versions.
    Controllers and pitch bends always come from the saved file: a draft from the roll never changes them."""
    mine_notes, theirs_notes = _notes_only(mine), _notes_only(theirs)
    controls = theirs - theirs_notes
    if base is None:
        keep_mine, keep_saved = mine_notes, theirs_notes
        groups = {"mine": [], "saved": [], "agreed": [], "conflicts": [{"mine_added": mine_notes, "saved_added": theirs_notes, "mine_removed": Counter(), "saved_removed": Counter()}]}
    else:
        base_notes = _notes_only(base)
        groups = _review_groups(base_notes, mine_notes, theirs_notes)
        total = lambda key, side: sum((g[key] for g in groups[side]), Counter())
        keep_mine = _apply_changes(base_notes, (base_notes - mine_notes) + total("saved_removed", "saved"), (mine_notes - base_notes) + total("saved_added", "saved"))
        keep_saved = _apply_changes(base_notes, (base_notes - theirs_notes) + total("mine_removed", "mine"), (theirs_notes - base_notes) + total("mine_added", "mine"))
    return {"mine": keep_mine + controls, "saved": keep_saved + controls, "groups": groups}


def _review_view(review: dict, base_found: bool, revision: str | None) -> dict:
    groups = review["groups"]
    rows = _note_rows
    return {
        "file_sha": revision,
        "base_found": base_found,
        "same": review["mine"] == review["saved"],
        "mine": rows(review["mine"]),
        "saved": rows(review["saved"]),
        "conflicts": [{"mine": rows(g["mine_added"]), "saved": rows(g["saved_added"]), "removed": rows(g["mine_removed"] | g["saved_removed"])} for g in groups["conflicts"]],
        "kept": {"agent": rows(sum((g["saved_added"] for g in groups["saved"]), Counter())), "yours": rows(sum((g["mine_added"] for g in groups["mine"]), Counter()))},
        "free_saved": [{"removed": rows(g["saved_removed"]), "added": rows(g["saved_added"])} for g in groups["saved"]],
    }


def _review_inputs(project, midi_ops, root: Path, track: dict, song: dict, args: dict) -> dict:
    """The saved file, the exact version the draft was edited from (when it is still kept), and the draft
    as a MIDI file read back, all in exact beats."""
    target = project.resolve_song_asset(root, track["source"])
    current = target.read_bytes() if target.is_file() else None
    revision = hashlib.sha256(current).hexdigest() if current is not None else None
    base = args.get("base")
    if base is not None and not (isinstance(base, str) and _REVISION.fullmatch(base)):
        raise BridgeError("invalid_value", "base must be the file_sha a MIDI read returned.")
    base_data = None if base is None else current if base == revision else _base_bytes(project, root, base)
    theirs_doc = midi_ops.to_json_dict(target) if current is not None else None
    base_doc = _midi_doc(midi_ops, base_data, target.parent) if base_data is not None else None
    tpb = int((base_doc or theirs_doc or {"ticks_per_beat": 960})["ticks_per_beat"])
    payload = {"ticks_per_beat": tpb, "bpm": float(song["bpm"]), "time_signature": song.get("time_signature", [4, 4]), "unit": "beats", "notes": _clean_notes(args.get("notes")), "cc": [], "wheel": []}
    draft = target.parent / f".review.{os.urandom(4).hex()}.mid"
    try:
        midi_ops.from_json(payload, draft, bpm=float(song["bpm"]), tpb=tpb)
        mine_doc = midi_ops.to_json_dict(draft)
    finally:
        draft.unlink(missing_ok=True)
    return {
        "target": target, "revision": revision, "theirs_doc": theirs_doc, "base_doc": base_doc,
        "review": _review(_midi_events(base_doc) if base_doc else None, _midi_events(mine_doc), _midi_events(theirs_doc) if theirs_doc else Counter()),
        "tpbs": ([int(theirs_doc["ticks_per_beat"])] if theirs_doc else []) + [tpb],
    }


def cmd_midi_review(args: dict) -> dict:
    """What each choice of a review would write, read-only."""
    project, midi_ops = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    song = project.load_song(root)
    track = _get_track(project, song, track_id)
    if track.get("kind") != "midi":
        raise BridgeError("not_midi", "That track is not a MIDI track.")
    found = _review_inputs(project, midi_ops, root, track, song, args)
    return _review_view(found["review"], found["base_doc"] is not None, found["revision"])


def _write_choice(project, midi_ops, root: Path, track_id: str, track: dict, song: dict, args: dict, choice: str) -> dict:
    """Write the chosen result of a review as one step, or nothing when it is already the saved file."""
    found = _review_inputs(project, midi_ops, root, track, song, args)
    target, theirs_doc, revision = found["target"], found["theirs_doc"], found["revision"]
    result = found["review"][choice]
    instrument = _instrument(midi_ops, track)
    before_notes = len(theirs_doc["notes"]) if theirs_doc else 0
    if theirs_doc is not None and result == _midi_events(theirs_doc):
        return {
            "track": track, "source": track["source"], "instrument": instrument, "merged": True, "written": False,
            "file_sha": revision, "draft_sha": revision, "before_notes": before_notes,
            "validate": midi_ops.validate_midi(target, instrument=instrument), "inspect": midi_ops.inspect_midi(target),
        }
    keep = {"bpm": float(song["bpm"]), "time_signature": song.get("time_signature", [4, 4]), "unit": "beats", "programs": theirs_doc["programs"] if theirs_doc else []}
    order = _control_order(theirs_doc) if theirs_doc else {}
    payload = _merged_payload(result, found["tpbs"], keep, order)
    tmp = target.parent / f".{target.name}.{os.urandom(4).hex()}.tmp"
    try:
        midi_ops.from_json(payload, tmp, bpm=float(song["bpm"]), tpb=payload["ticks_per_beat"])
        readback = midi_ops.to_json_dict(tmp)
        if _midi_events(readback) != result or _control_order(readback) != order:
            raise BridgeError("helper_failed", "The chosen notes did not read back exactly. Nothing was saved.")
        check = midi_ops.validate_midi(tmp, instrument=instrument)
        if not check["valid"] and payload["notes"]:
            raise BridgeError("invalid_value", "The chosen notes are not playable: " + str(check["errors"][0])[:200])
        if args.get("bound_beats") is not None:
            _check_outside_unchanged(midi_ops, target, tmp, args["bound_beats"], args.get("bound_notes"))
        with _recorded(project, root, "midi write (combined)"):
            _publish(project, tmp, target)
    finally:
        tmp.unlink(missing_ok=True)
    written = target.read_bytes()
    _keep_revision(project, root, written, hashlib.sha256(written).hexdigest())
    return {
        "track": _get_track(project, project.load_song(root), track_id),
        "source": track["source"], "instrument": instrument, "merged": True, "written": True,
        "file_sha": hashlib.sha256(written).hexdigest(), "draft_sha": hashlib.sha256(written).hexdigest(),
        "before_notes": before_notes, "validate": check, "inspect": midi_ops.inspect_midi(target),
    }


def _control_order(doc: dict) -> dict:
    return _note_merge().control_order(doc)


def _merge_control_order(base: dict, mine: dict, theirs: dict) -> dict:
    merge = _note_merge()
    try:
        return merge.merge_control_order(base, mine, theirs)
    except merge.Overlap as exc:
        raise _conflict("overlap", exc.message, exc.events) from exc


def _merged_payload(events: Counter, tpbs: list[int], keep: dict, order: dict) -> dict:
    merge = _note_merge()
    try:
        return merge.merged_payload(events, tpbs, keep, order)
    except merge.Timing as exc:
        raise BridgeError("midi_timing", str(exc)) from exc


def cmd_midi_write(args: dict) -> dict:
    project, midi_ops = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    revision_before = _expect_revision(root, args)
    track_id = _track(args.get("track") or "")
    song = project.load_song(root)
    track = _get_track(project, song, track_id)
    if track.get("kind") != "midi":
        raise BridgeError("not_midi", "That track is not a MIDI track.")
    project.assert_unlocked(root, track_id)
    base = args.get("base")
    if base is not None and not (isinstance(base, str) and _REVISION.fullmatch(base)):
        raise BridgeError("invalid_value", "base must be the file_sha a MIDI read returned.")
    rel = track["source"]
    target = project.resolve_song_asset(root, rel)
    midi_ops.guard_output(target)
    current = target.read_bytes() if target.is_file() else None
    revision = hashlib.sha256(current).hexdigest() if current is not None else None
    expect = args.get("expect_file_sha")
    if expect is not None:
        if not (isinstance(expect, str) and _REVISION.fullmatch(expect)):
            raise BridgeError("invalid_value", "expect_file_sha must be the file_sha a MIDI read returned.")
        if expect != revision:
            raise _conflict("changed_again", "The saved notes changed again after you reviewed them. Nothing was saved; review the newer version.")
    region = _bar_beats(song, {"bars": args.get("bars")})
    choice = args.get("choice")
    if choice is not None:
        if region is not None:
            raise BridgeError("invalid_value", "A reviewed choice saves the whole part; leave bars out.")
        if choice not in ("mine", "saved"):
            raise BridgeError("invalid_value", "choice must be mine or saved.")
        if expect is None:
            raise BridgeError("invalid_value", "A choice names the file_sha of the saved version it was made over.")
        out = _write_choice(project, midi_ops, root, track_id, track, song, args, choice)
        return {**out, "revision_before": revision_before, "revision": _song_revision(root)}
    base_data = None
    if base is not None and base != revision:
        base_data = _base_bytes(project, root, base)
        if base_data is None:
            raise _conflict("base_missing", "The notes changed since they were read, and the version they were read from is not kept. Nothing was saved; review both versions.")
    keep_from = None
    by_bars = {}
    source = base_data if base_data is not None else current
    if region is not None:
        if args.get("cc") is not None or args.get("wheel") is not None:
            raise BridgeError("invalid_value", "cc and wheel replace the whole track's controllers and cannot be combined with bars. Leave bars out.")
        if source is None:
            raise BridgeError("midi_missing", "The track's MIDI file is not on disk.")
        part, by_bars = _write_bars(midi_ops, args, song, source, target.parent, region)
        keep_from, notes = part, part["notes"]
    else:
        if args.get("keep_controls"):
            keep_from = _midi_doc(midi_ops, source, target.parent) if source is not None else {"cc": [], "wheel": [], "ticks_per_beat": 960}
        notes = _clean_notes(args.get("notes"))
    cc = _clean_controls(args.get("cc"), ("beat", "ch", "track", "control", "value")) if args.get("cc") is not None else (keep_from["cc"] if keep_from else [])
    wheel = _clean_controls(args.get("wheel"), ("beat", "ch", "track", "pitch")) if args.get("wheel") is not None else (keep_from["wheel"] if keep_from else [])
    tpb_arg = keep_from["ticks_per_beat"] if keep_from else args.get("ticks_per_beat", 960)
    payload = {
        "ticks_per_beat": int(_num(tpb_arg, 24, 9600, "Ticks per beat")),
        "bpm": float(song["bpm"]),
        "time_signature": song.get("time_signature", [4, 4]),
        "unit": "beats",
        "notes": notes,
        "cc": cc,
        "wheel": wheel,
    }
    theirs_doc = midi_ops.to_json_dict(target) if current is not None else None
    if theirs_doc is not None:
        payload["programs"] = theirs_doc["programs"]
    tmp = target.parent / f".{target.name}.{os.urandom(4).hex()}.tmp"
    instrument = _instrument(midi_ops, track)
    try:
        midi_ops.from_json(payload, tmp, bpm=float(song["bpm"]), tpb=payload["ticks_per_beat"])
        draft = tmp.read_bytes()
        draft_revision = hashlib.sha256(draft).hexdigest()
        merged = base_data is not None
        before_notes = len(theirs_doc["notes"]) if theirs_doc else 0
        if merged:
            mine_doc = midi_ops.to_json_dict(tmp)
            base_doc = _midi_doc(midi_ops, base_data, target.parent)
            theirs_events = _midi_events(theirs_doc) if theirs_doc else Counter()
            result = _merge_midi(_midi_events(base_doc), _midi_events(mine_doc), theirs_events)
            _keep_revision(project, root, draft, draft_revision)
            if result is None:
                tmp.unlink(missing_ok=True)
                return {
                    "track": track, "source": rel, "instrument": instrument, "merged": True, "written": False,
                    "file_sha": revision, "draft_sha": draft_revision, "before_notes": before_notes,
                    "validate": midi_ops.validate_midi(target, instrument=instrument), "inspect": midi_ops.inspect_midi(target),
                    "revision_before": revision_before, "revision": _song_revision(root),
                }
            keep = {k: payload[k] for k in ("bpm", "time_signature", "unit")} | {"programs": theirs_doc["programs"] if theirs_doc else []}
            tpbs = ([int(theirs_doc["ticks_per_beat"])] if theirs_doc else []) + [payload["ticks_per_beat"]]
            order = _merge_control_order(_control_order(base_doc), _control_order(mine_doc), _control_order(theirs_doc) if theirs_doc else {})
            merged_payload = _merged_payload(result, tpbs, keep, order)
            midi_ops.from_json(merged_payload, tmp, bpm=float(song["bpm"]), tpb=merged_payload["ticks_per_beat"])
            readback = midi_ops.to_json_dict(tmp)
            if _midi_events(readback) != result or _control_order(readback) != order:
                raise BridgeError("helper_failed", "The combined notes did not read back exactly. Nothing was saved.")
        check = midi_ops.validate_midi(tmp, instrument=instrument)
        if not check["valid"] and notes:
            raise BridgeError("invalid_value", "The edited notes are not playable: " + str(check["errors"][0])[:200])
        if args.get("bound_beats") is not None:
            _check_outside_unchanged(midi_ops, target, tmp, args["bound_beats"], args.get("bound_notes"))
        with _recorded(project, root, "midi write (combined)" if merged else "midi write"):
            _publish(project, tmp, target)
    finally:
        tmp.unlink(missing_ok=True)
    updated = _get_track(project, project.load_song(root), track_id)
    written = hashlib.sha256(target.read_bytes()).hexdigest()
    return {
        **by_bars,
        "track": updated,
        "source": rel,
        "instrument": instrument,
        "merged": merged,
        "written": True,
        "file_sha": written,
        "draft_sha": draft_revision if merged else written,
        "before_notes": before_notes,
        "validate": check,
        "inspect": midi_ops.inspect_midi(target),
        "revision_before": revision_before,
        "revision": _song_revision(root),
    }


_MASTER_KEYS = (
    "plugin_print",
    "gain_db",
    "ceiling_db",
    "limiter",
    "tail_pad_s",
    "sidechain",
    "fx",
    "loudness_target_lufs",
    "true_peak_ceiling_dbtp",
    "normalize",
    "reference",
    "mix",
    "low_end",
)
_LOW_END = ("kick_rounded", "kick_whole", "bass_apart", "earlier")
# The sound revision that brought the choice; a song below it already plays an earlier limiter.
_LOW_END_SINCE = 3
_REFERENCE_MATCH = ("rms", "spectrum", "width", "peak")


def _master_defaults() -> dict:
    return {
        "gain_db": 0.0,
        "ceiling_db": -1.0,
        "tail_pad_s": 2.0,
        "sidechain": None,
        "fx": [],
        "loudness_target_lufs": None,
        "true_peak_ceiling_dbtp": -1.0,
        "normalize": False,
        "reference": None,
    }


def _clean_reference(project, root: Path, value) -> dict | None:
    if value is None:
        return None
    if not isinstance(value, dict):
        raise BridgeError("invalid_value", "A master reference must be null or an object.")
    unknown = [key for key in value if key not in ("path", "match", "amount")]
    if unknown:
        raise BridgeError("invalid_value", f"Unknown reference setting '{unknown[0]}'.")
    path = value.get("path")
    if not isinstance(path, str) or not path.strip() or len(path) > 1000 or "\x00" in path:
        raise BridgeError("invalid_value", "A reference path is required.")
    path = path.strip()
    candidate = Path(path)
    if not candidate.is_absolute():
        try:
            candidate = project.resolve_song_asset(root, path)
        except ValueError as exc:
            raise BridgeError("invalid_value", "The reference path is outside the song folder.") from exc
    if not candidate.is_file():
        raise BridgeError("invalid_value", "The reference file does not exist.")
    match = value.get("match", list(_REFERENCE_MATCH))
    if not isinstance(match, list) or not match or len(match) > len(_REFERENCE_MATCH):
        raise BridgeError("invalid_value", "Reference match must be a list of rms, spectrum, width and peak.")
    clean_match: list[str] = []
    for item in match:
        if not isinstance(item, str) or item not in _REFERENCE_MATCH:
            raise BridgeError("invalid_value", "Reference match items must be rms, spectrum, width or peak.")
        if item not in clean_match:
            clean_match.append(item)
    amount = _num(value.get("amount", 0.0), 0.0, 1.0, "Reference amount")
    return {"path": path, "match": clean_match, "amount": amount}


def _clean_master(project, root: Path, song: dict, master) -> tuple[dict, dict]:
    if not isinstance(master, dict):
        raise BridgeError("invalid_value", "Master settings must be an object.")
    unknown = [key for key in master if key not in _MASTER_KEYS]
    if unknown:
        raise BridgeError("invalid_value", f"Unknown master setting '{unknown[0]}'.")
    current = _master_defaults()
    existing = song.get("master")
    if isinstance(existing, dict):
        for key, value in existing.items():
            current[key] = value
    before = json.loads(json.dumps(current))
    for key, value in master.items():
        if key == "gain_db":
            current[key] = _num(value, -60.0, 12.0, "Master gain")
        elif key == "ceiling_db":
            current[key] = None if value is None else _num(value, -30.0, 0.0, "Master ceiling")
        elif key == "limiter":
            if value not in ("true_peak", "maximizer", "fixed_gain"):
                raise BridgeError("invalid_value", "The master limiter must be true_peak, maximizer or fixed_gain.")
            current[key] = value
        elif key == "tail_pad_s":
            current[key] = _num(value, 0.0, 30.0, "Master tail")
        elif key == "sidechain":
            if value is not None and not isinstance(value, dict):
                raise BridgeError("invalid_value", "The master sidechain must be null or an object.")
            current[key] = value
        elif key == "fx":
            current[key] = _fx_stages(value)
        elif key == "loudness_target_lufs":
            current[key] = None if value is None else _num(value, -60.0, 0.0, "Loudness target")
        elif key == "true_peak_ceiling_dbtp":
            current[key] = None if value is None else _num(value, -30.0, 0.0, "True peak ceiling")
        elif key == "normalize":
            current[key] = _flag(value, "Normalize")
        elif key == "reference":
            current[key] = _clean_reference(project, root, value)
        elif key == "plugin_print":
            current[key] = _print_way(value)
        elif key == "mix":
            # "core" runs faders, pans and their automation in the sound core, so Live equals the export.
            if value is None:
                current.pop(key, None)
            elif value == "core":
                current[key] = value
            else:
                raise BridgeError("invalid_value", "The master mix must be core or null.")
        elif key == "low_end":
            # For an older song `earlier` is what its own sound revision plays, so nothing is kept.
            if value is None or value == "earlier" and song.get("sound", 1) < _LOW_END_SINCE:
                current.pop(key, None)
            elif value in _LOW_END:
                current[key] = value
            else:
                raise BridgeError("invalid_value", f"The master low_end must be one of {', '.join(_LOW_END)}, or null.")
    # The choice is the sound core's limiter's: elsewhere it would be saved and never heard.
    if master.get("low_end") is not None and current.get("limiter") != "true_peak":
        raise BridgeError("invalid_value", "The master low_end is heard only with limiter: true_peak; set that as well.")
    return current, before


_LOOP_KEYS = ("enabled", "start_bar", "end_bar", "tail_wrap_s", "past_end")


def _finite(value, what: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise BridgeError("invalid_value", f"{what} must be a number.")
    number = float(value)
    if not math.isfinite(number):
        raise BridgeError("invalid_value", f"{what} must be a finite number.")
    return number


def _automation_points(points, what: str, low: float | None = None, high: float | None = None, clamp: bool = False) -> list:
    if not isinstance(points, list) or len(points) > 256:
        raise BridgeError("invalid_value", f"{what} must be a list of at most 256 points.")
    out: list[list[float]] = []
    for point in points:
        if not isinstance(point, (list, tuple)) or len(point) != 2:
            raise BridgeError("invalid_value", f"Every point of {what} must be [bar, value].")
        bar = _num(point[0], 0.0, 100000.0, f"Bar in {what}")
        value = _finite(point[1], f"Value in {what}")
        if low is not None and high is not None:
            value = max(low, min(high, value)) if clamp else _num(value, low, high, f"Value in {what}")
        out.append([bar, value])
    out.sort(key=lambda item: item[0])
    return out


def _clean_automation(song: dict, track: dict, automation) -> dict:
    if not isinstance(automation, dict) or len(automation) > 4:
        raise BridgeError("invalid_value", "Automation must be an object with gain_db, pan, sends or fx lanes.")
    allowed = ("gain_db", "pan", "sends", "fx")
    unknown = [key for key in automation if key not in allowed]
    if unknown:
        raise BridgeError("invalid_value", f"Unknown automation lane '{unknown[0]}'.")
    clean: dict = {}
    if "gain_db" in automation:
        clean["gain_db"] = _automation_points(automation["gain_db"], "Gain automation")
    if "pan" in automation:
        clean["pan"] = _automation_points(automation["pan"], "Pan automation", -1.0, 1.0, clamp=True)
    if "sends" in automation:
        sends = automation["sends"]
        if not isinstance(sends, dict) or len(sends) > 16:
            raise BridgeError("invalid_value", "Send automation must be an object of at most 16 buses.")
        returns = song.get("returns") or {}
        clean_sends: dict = {}
        for bus, points in sends.items():
            if not isinstance(bus, str) or not SAFE_NAME.match(bus):
                raise BridgeError("invalid_value", "Invalid return bus name.")
            if bus not in returns:
                raise BridgeError("invalid_value", f"Unknown return bus '{bus}'.")
            clean_sends[bus] = _automation_points(points, f"Send automation for {bus}")
        clean["sends"] = clean_sends
    if "fx" in automation:
        lanes = automation["fx"]
        if not isinstance(lanes, list) or len(lanes) > 64:
            raise BridgeError("invalid_value", "Effect automation must be a list of at most 64 lanes.")
        stages = track.get("fx") or []
        clean_lanes: list[dict] = []
        for lane in lanes:
            if not isinstance(lane, dict):
                raise BridgeError("invalid_value", "Every effect automation lane must be an object.")
            if set(lane) - {"tool"} != {"stage", "param", "points"} and set(lane) != {"tool", "param", "points"}:
                raise BridgeError("invalid_value", "Every effect automation lane needs stage, param and points.")
            tool = lane.get("tool")
            if tool is not None:
                found = next((i for i, item in enumerate(stages) if _is_paw(item) and item.get("id") == tool), None)
                if found is None:
                    raise BridgeError("invalid_value", f"There is no built-in tool '{tool}' on this track.")
                lane = {**lane, "stage": found}
            stage = lane["stage"]
            if isinstance(stage, bool) or not isinstance(stage, int) or stage < 0 or stage >= len(stages):
                raise BridgeError("invalid_value", "Effect automation stage is out of range.")
            param = lane["param"]
            if not isinstance(param, str) or not param.strip() or len(param) > 80:
                raise BridgeError("invalid_value", "Effect automation needs a parameter name.")
            clean_lane = {
                "stage": stage,
                "param": param.strip(),
                "points": _automation_points(lane["points"], "Effect automation"),
            }
            import classic_fx

            effect = classic_fx.EFFECTS.get(stages[stage].get("fx"))
            if effect:
                try:
                    effect.check_lane(clean_lane["param"], [value for _bar, value in clean_lane["points"]])
                except (TypeError, ValueError) as exc:
                    raise BridgeError("invalid_value", str(exc)) from exc
            if _is_paw(stages[stage]) and stages[stage].get("id"):
                # A lane follows its tool: the id stays with it when the chain is reordered.
                clean_lane["tool"] = stages[stage]["id"]
            clean_lanes.append(clean_lane)
        clean["fx"] = clean_lanes
    return clean


def _numbered_automation(song: dict, automation):
    """Automation whose points may also be {bar, beat, value} counting from 1, as positions from 0."""
    if not isinstance(automation, dict):
        return automation
    points = functools.partial(mix_tools.Mix(globals()).points, song)
    out = dict(automation)
    for name in ("gain_db", "pan"):
        if name in out:
            out[name] = points(out[name])
    if isinstance(out.get("sends"), dict):
        out["sends"] = {bus: points(lane) for bus, lane in out["sends"].items()}
    if isinstance(out.get("fx"), list):
        out["fx"] = [{**lane, "points": points(lane["points"])} if isinstance(lane, dict) and "points" in lane else lane for lane in out["fx"]]
    return out


def cmd_track_automation(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    song = project.load_song(root)
    track = _get_track(project, song, track_id)
    beats = (song.get("time_signature") or [4, 4])[0]
    if "automation" not in args:
        lanes = track.get("automation") or {}
        return {"automation": lanes, "beats_per_bar": beats} if lanes else {"automation": lanes}
    clean = _clean_automation(song, track, _numbered_automation(song, args.get("automation")))
    _check_song(song, _with_track(song, track_id, automation=clean), root)
    updated = project.update_track(root, track_id, automation=clean)
    return {"track": updated, "before": {"automation": track.get("automation") or {}}, "beats_per_bar": beats}


def _apply_loop(song: dict, loop: dict) -> dict:
    if "bars" in loop and ("start_bar" in loop or "end_bar" in loop):
        raise BridgeError("invalid_value", "Give bars (from 1) or start_bar and end_bar (positions from 0), not both.")
    loop = mix_tools.Mix(globals()).positions(song, loop)
    unknown = [key for key in loop if key not in _LOOP_KEYS]
    if unknown:
        raise BridgeError("unknown_argument", f"A loop takes enabled, bars, start_bar, end_bar, tail_wrap_s. Unknown: {', '.join(unknown)}. Nothing was changed.")
    current = dict(song.get("loop") or {})
    if "enabled" in loop:
        current["enabled"] = _flag(loop["enabled"], "Loop enabled")
    if "start_bar" in loop:
        current["start_bar"] = int(_num(loop["start_bar"], 0, song["bars"] - 1, "Loop start"))
    if "end_bar" in loop:
        value = loop["end_bar"]
        current["end_bar"] = None if value is None else int(_num(value, 1, song["bars"], "Loop end"))
    if "tail_wrap_s" in loop:
        current["tail_wrap_s"] = _num(loop["tail_wrap_s"], 0.0, 30.0, "Loop tail")
    if "past_end" in loop:
        if loop["past_end"] is None:
            current.pop("past_end", None)
        elif loop["past_end"] in ("cut", "ring"):
            current["past_end"] = loop["past_end"]
        else:
            raise BridgeError("invalid_value", "Loop past_end must be 'cut' or 'ring'.")
    return current


def cmd_song_loop(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    song = project.load_song(root)
    loop = args.get("loop")
    if not isinstance(loop, dict):
        raise BridgeError("invalid_value", "Loop settings must be an object.")
    if not loop:
        raise BridgeError("invalid_value", "Nothing to change.")
    before = dict(song.get("loop") or {})
    song["loop"] = _apply_loop(song, loop)
    project.save_song(root, song)
    return {"loop": song["loop"], "before": {"loop": before}}


def cmd_song_master(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    song = project.load_song(root)
    master = args.get("master")
    if not isinstance(master, dict) or not master:
        raise BridgeError("invalid_value", "Nothing to change.")
    current, before = _clean_master(project, root, song, master)
    if "fx" in master:
        _keep_tool_lanes(current, current["fx"])
    _check_song(song, {**song, "master": current}, root)
    song["master"] = current
    project.save_song(root, song)
    return {"master": current, "before": {"master": before}}


def cmd_master_reference(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    song = project.load_song(root)
    current, _ = _clean_master(project, root, song, {})
    if "path" not in args:
        return {"reference": current.get("reference")}
    before = current.get("reference")
    if args.get("path") is None:
        value = None
    else:
        value = {"path": args.get("path")}
        if args.get("match") is not None:
            value["match"] = args.get("match")
        if args.get("amount") is not None:
            value["amount"] = args.get("amount")
    current["reference"] = _clean_reference(project, root, value)
    song["master"] = current
    project.save_song(root, song)
    return {"reference": current["reference"], "before": {"reference": before}}


def cmd_master_candidates(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    tag = _safe(args.get("tag") or "studio", "render tag")
    import daw

    if args.get("read"):
        try:
            return daw.load_master_candidates(root, tag)
        except FileNotFoundError as exc:
            raise BridgeError("render_missing", "No master candidates have been ranked for that tag yet.") from exc
    strategies = args.get("strategies")
    if strategies is not None and not isinstance(strategies, list):
        raise BridgeError("invalid_value", "Strategies must be a list of candidate strategies.")
    progress("ranking master candidates")
    daw.render_master_candidates(root, tag, strategies)
    progress("ranked master candidates")
    return daw.load_master_candidates(root, tag)


def cmd_master_ai(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    tag = _safe(args.get("tag") or "studio", "render tag")
    import ai_master

    if args.get("read"):
        return ai_master.describe(root, tag)
    prompt = args.get("prompt")
    if prompt is None:
        prompt = ""
    if not isinstance(prompt, str):
        raise BridgeError("invalid_value", "The prompt must be text.")
    if len(prompt) > 2000:
        raise BridgeError("invalid_value", "The prompt must be at most 2000 characters.")
    progress("AI remastering " + tag)
    try:
        result = ai_master.run_master_ai(root, tag, prompt)
    except ai_master.AiMasterError as exc:
        raise BridgeError(exc.code, exc.message, exc.detail) from exc
    progress("AI remastered " + tag)
    return result


def cmd_sections(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    song = project.load_song(root)
    if "sections" not in args:
        return {"sections": list(song.get("sections") or [])}
    sections = args.get("sections")
    if not isinstance(sections, list) or len(sections) > 512:
        raise BridgeError("invalid_value", "Sections must be a list of at most 512 entries.")
    before = list(song.get("sections") or [])
    mix = mix_tools.Mix(globals())
    sections = [mix.positions(song, item) if isinstance(item, dict) else item for item in sections]
    clean = project.set_sections(root, sections)
    return {"sections": clean, "before": {"sections": before}}


def cmd_song_set(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    song = project.load_song(root)
    before: dict = {}
    if args.get("bpm") is not None:
        before["bpm"] = song["bpm"]
        song["bpm"] = _num(args["bpm"], 20.0, 300.0, "Tempo")
    if args.get("bars") is not None:
        before["bars"] = song["bars"]
        song["bars"] = int(_num(args["bars"], 1, 512, "Bars"))
    if args.get("key") is not None:
        key = str(args["key"]).strip()
        if not re.fullmatch(r"[A-Ga-g][#b]?(maj|min|m)?", key):
            raise BridgeError("invalid_value", "The key must look like C, F# or Dm.")
        before["key"] = song["key"]
        song["key"] = key
    loop = args.get("loop")
    if isinstance(loop, dict):
        before["loop"] = dict(song.get("loop") or {})
        song["loop"] = _apply_loop(song, loop)
    master = args.get("master")
    if isinstance(master, dict):
        unknown = [key for key in master if key not in ("gain_db", "ceiling_db", "tail_pad_s")]
        if unknown:
            raise BridgeError("unknown_argument", f"song.set master takes gain_db, ceiling_db, tail_pad_s; song.master takes the rest. Unknown: {', '.join(unknown)}. Nothing was changed.")
        current = dict(song.get("master") or {})
        before["master"] = dict(current)
        if "gain_db" in master:
            current["gain_db"] = _num(master["gain_db"], -60.0, 12.0, "Master gain")
        if "ceiling_db" in master:
            value = master["ceiling_db"]
            current["ceiling_db"] = None if value is None else _num(value, -30.0, 0.0, "Master ceiling")
        if "tail_pad_s" in master:
            current["tail_pad_s"] = _num(master["tail_pad_s"], 0.0, 30.0, "Master tail")
        song["master"] = current
    if not before:
        raise BridgeError("invalid_value", "Nothing to change.")
    project.save_song(root, song)
    after = {key: song[key] for key in before}
    return {"before": before, "after": after}


def cmd_snapshot(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    message = str(args.get("message") or "").strip()
    if not message or len(message) > 200:
        raise BridgeError("invalid_value", "A snapshot message of up to 200 characters is required.")
    if hasattr(project, "require_song_repo"):
        import versions
        return versions.save(root, message)
    commit = project.snapshot(root, message)
    return {"commit": commit, "message": message, "branch": project.current_branch(root)}


def cmd_snapshots(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    if hasattr(project, "require_song_repo"):
        import versions
        return {"snapshots": versions.list_versions(root), "branch": project.current_branch(root)}
    snapshots = []
    for line in project.git_log(root, 30):
        commit, _, subject = line.partition(" ")
        snapshots.append({"commit": commit, "ref": commit, "subject": subject})
    return {"snapshots": snapshots, "branch": project.current_branch(root)}


def cmd_comparison(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    import versions
    return versions.comparison_state(root, args.get("change"))


def cmd_version_prepare(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    import versions
    return versions.prepare(root, _safe(args.get("ref") or "", "snapshot reference"))


def _versions_bridge(name: str):
    def run(args: dict) -> dict:
        project, _ = _engine(args.get("engine") or "")
        root = _song(project, args.get("song") or "")
        import versions
        return getattr(versions, name)(root, args)
    return run


def cmd_export(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    import daw

    fmt = args.get("format")
    writers = {"dawproject": daw.export_dawproject, "mmp": daw.export_mmp}
    if fmt not in writers:
        raise ValueError("Choose dawproject or mmp.")
    tag = _safe(args.get("tag") or "studio", "render tag")
    output = Path(args["output"]) if args.get("output") else root / "renders" / tag / f"song.{fmt}"
    if not output.is_absolute() or output.suffix.lower() != "." + fmt:
        raise ValueError(f"Choose an absolute .{fmt} output path.")
    if output.exists() or output.is_symlink():
        raise ValueError("That export exists. Choose a new filename.")
    _check_output(Path(args["engine"]).resolve(), "daw.export-" + fmt, {"output": str(output)})
    result = writers[fmt](root, output, tag=tag)
    notes = daw.export_warnings(root)
    return {"output": str(result), "format": fmt, "bytes": result.stat().st_size, **({"warnings": notes} if notes else {})}


# Private engine features the exported paw.py does not list: a fixed module in the configured engine's
# Tools folder and the exact operations it must provide. They are offered only while that module exists.
_PRIVATE_GROUPS = {
    "takes": ("range_takes.py", frozenset({"analyze", "propose", "audition", "accept", "revert", "discard", "list"})),
}
# Recipes reach the bridge inline; it never reads a recipe file from a caller-supplied path.
_PRIVATE_HIDDEN = {"takes.propose": {"recipe-file"}}


def _private_module(engine: Path, group: str) -> Path | None:
    tools = (engine / "Tools").resolve()
    module = tools / _PRIVATE_GROUPS[group][0]
    return module if module.is_file() and not module.is_symlink() and module.resolve().parent == tools else None


def _registry(engine: Path) -> tuple[dict, set]:
    """The native registry plus each private group this engine provides, read by the same parser reader."""
    import commands

    registry = commands.discover()
    public = {op.split(".", 1)[0] for op in registry}
    private = set()
    for group, (name, verbs) in _PRIVATE_GROUPS.items():
        if group in public or _private_module(engine, group) is None:
            continue
        read = commands.constant

        def only_this_group(module, key, group=group, name=name):
            return {group: name} if key == "GROUPS" else read(module, key)

        commands.constant = only_this_group
        try:
            found = commands.discover()
        except Exception:
            continue
        finally:
            commands.constant = read
        if set(found) == {f"{group}.{verb}" for verb in verbs}:
            registry.update({op: [f for f in fields if f["key"] not in _PRIVATE_HIDDEN.get(op, ())]
                             for op, fields in found.items()})
            private.add(group)
    return registry, private


def cmd_commands(args: dict) -> dict:
    _engine(args.get("engine") or "")
    import commands
    return commands.connector(_registry(Path(args["engine"]).resolve())[0])


def _check_output(engine: Path, operation: str, fields: dict) -> None:
    """Say why a command may not write where it was told to, before it starts (Tools/outputs.py)."""
    if not (engine / "Tools/outputs.py").is_file():
        return
    import outputs

    if operation not in outputs.OUTPUTS:
        return
    value = fields.get(outputs.OUTPUTS[operation][0])
    try:
        outputs.check(operation, None if value is None else engine / value)
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def cmd_command(args: dict) -> dict:
    _engine(args.get("engine") or "")
    import commands
    import vst_host

    operation = str(args["operation"])
    fields = args.get("fields") or {}
    revision_before = None
    if args.get("expect_revision") is not None:
        project, _ = _engine(args.get("engine") or "")
        revision_before = _expect_revision(_song(project, args.get("song") or ""), args)
    engine = Path(args["engine"]).resolve()
    registry, private = _registry(engine)
    if operation in registry and isinstance(fields, dict):
        taken = [f["key"] for f in registry[operation]]
        unknown = [key for key in fields if key not in taken]
        if unknown == ["song_dir"] and args.get("song") and fields["song_dir"] == args["song"]:
            # Studio adds song_dir for the id, so naming it would blame a field the caller never sent.
            raise BridgeError("unknown_argument", f"{operation} takes no song id. Leave id out; it takes {', '.join(taken)}. Nothing was run.")
        if unknown:
            raise BridgeError("unknown_argument", f"{operation} takes {', '.join(taken) or 'no fields'}. Unknown: {', '.join(unknown)}. Nothing was run.")
    try:
        argv = commands.compile_args(registry, operation, fields)
    except ValueError as exc:
        if operation not in registry:
            raise BridgeError("unknown_operation", f"There is no operation {operation}. Nothing was run.") from exc
        raise BridgeError("invalid_value", f"{operation}: the field {exc} is missing or has a value it cannot take. Nothing was run.") from exc
    _check_output(engine, operation, fields)
    entry = [str(engine / "Tools/paw.py"), *argv]
    if argv[0] in private:
        module = _private_module(engine, argv[0])
        if module is None:
            raise BridgeError("engine_unavailable", "The engine does not provide that feature.")
        entry = [str(module), *argv[1:]]
    if operation in ("remote.start", "remote.stop") and fields.get("state-file"):
        if Path(fields["state-file"]).resolve() != (engine / "work/worker_state.json").resolve():
            raise ValueError("Use the configured worker state for Colab control.")
    # The child takes the song's lock itself, so the mark is read before and after it rather than under it.
    edited = _song(_engine(args.get("engine") or "")[0], args["song"]) if args.get("song") else None
    before = _undo_mark(args, edited) if edited else None
    history = _history_of({**args, "engine": str(engine)})
    last = _last_step(history, edited) if history and edited else None
    environment = dict(os.environ, **{history.ACTOR_ENV: json.dumps(history.actor())}) if history else None
    with subprocess.Popen([sys.executable, "-B", *entry], env=environment,
                          cwd=engine, creationflags=_CHILD_FLAGS, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
                          text=True, encoding="utf-8", errors="replace", start_new_session=os.name != "nt") as child:
        try:
            stdout, stderr = child.communicate(timeout=1800)
        except subprocess.TimeoutExpired:
            vst_host._terminate_process_tree(child)
            raise RuntimeError("The engine operation timed out.") from None
    secrets = [str(fields.get("token") or ""), os.environ.get("PAWMUSIC_WORKER_TOKEN") or ""]
    if fields.get("token"):
        stdout = stdout.replace(fields["token"], "[redacted]")
        stderr = stderr.replace(fields["token"], "[redacted]")
    if child.returncode:
        raise _command_failure(operation, stdout, stderr, secrets)
    try:
        result = json.loads(stdout)
    except ValueError:
        result = stdout
    out = {"operation": operation, "result": result}
    if last is not None:
        out = _with_steps(history, edited, last, out)
    if before is not None:
        out["unchanged"] = _unchanged(before, _undo_mark(args, edited))
    if revision_before is not None:
        out["revision_before"] = revision_before
        out["revision"] = _song_revision(_song(_engine(args.get("engine") or "")[0], args.get("song") or ""))
    return out


def cmd_recover(args: dict) -> dict:
    _engine(args.get("engine") or "")
    import recovery
    return recovery.recover(Path(args["source"]), Path(args["destination"]), args["bpm"])


def cmd_branch(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    name = _safe(args.get("name") or "", "branch name")
    return {"branch": project.branch(root, name, checkout_new=True)}


def cmd_checkout(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    ref = _safe(args.get("ref") or "", "branch name")
    return {"branch": project.checkout(root, ref)}


def cmd_restore_snapshot(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    ref = _safe(args.get("ref") or "", "snapshot reference")
    if hasattr(project, "require_song_repo"):
        import versions
        getattr(versions, "require_song_scope", lambda *_: None)(root, ref)
    try:
        result = project.restore_snapshot(root, ref)
    except RuntimeError as exc:
        if "Uncommitted song changes" not in str(exc):
            raise
        raise BridgeError("unsaved_changes", "This song has changes that no snapshot holds yet, so nothing was restored. Take a snapshot first, then restore again.") from exc
    commit = None
    if isinstance(result, dict) and isinstance(result.get("commit"), str):
        commit = result["commit"]
    elif isinstance(result, str):
        commit = result
    if commit is None:
        try:
            commit = project.current_commit(root)
        except Exception:
            commit = ref
    if isinstance(result, dict) and "branch" in result:
        import versions
        return {**result, "missing": versions.missing_instruments(project.load_song(root))}
    return {"commit": commit}


def cmd_undo(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    return {"state": project.undo(root)}


def cmd_redo(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    return {"state": project.redo(root)}


def cmd_take_back(args: dict) -> dict:
    """Take back chosen steps of the history, or everything one agent did since a time."""
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    if not hasattr(project, "take_back"):
        raise BridgeError("engine_unavailable", "The engine does not provide that feature.")
    steps = args.get("steps")
    if args.get("since") is not None:
        writer = str(args.get("writer_name") or "")
        try:
            steps = project.steps_since(root, writer, str(args["since"]))
        except ValueError as exc:
            raise BridgeError("invalid_value", "since must be a time such as 2026-12-27T14:05:00Z.") from exc
        if not steps:
            raise BridgeError("undo_refused", f"{writer or 'The agent'} has no change since then. Nothing was changed.")
    if not (isinstance(steps, list) and steps and len(steps) <= 1000 and all(type(n) is int and n > 0 for n in steps)):
        raise BridgeError("invalid_value", "steps must be step numbers from the history.")
    return {"state": project.take_back(root, steps)}


def cmd_notice_ok(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    ids = args.get("ids")
    if not (isinstance(ids, list) and ids and len(ids) <= 100 and all(isinstance(item, str) and 0 < len(item) <= 80 for item in ids)):
        raise BridgeError("invalid_value", "ids must name the notices that were read.")
    if not hasattr(project, "read_notices"):
        raise BridgeError("engine_unavailable", "The engine does not provide that feature.")
    project.read_notices(root, ids)
    return {"read": ids}


def cmd_history(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    if not hasattr(project, "step_list"):
        raise BridgeError("engine_unavailable", "The engine does not provide that feature.")
    return project.step_list(root, int(_num(args.get("limit", 100), 1, 1000, "Limit")))


def cmd_memory_append(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    note = str(args.get("note") or "").strip()
    if not note or len(note) > 2000:
        raise BridgeError("invalid_value", "A note of up to 2000 characters is required.")
    project.append_memory(root, note)
    return {"appended": note}


# ---- jobs ----------------------------------------------------------------


def cmd_render_song(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    tag = _safe(args.get("tag") or "", "render tag")
    plugin_kit.trust_render(globals(), args, project.load_song(root))
    import daw

    args = mix_tools.Mix(globals()).positions(project.load_song(root), args)
    start_bar = args.get("start_bar")
    end_bar = args.get("end_bar")
    if start_bar is not None:
        start_bar = _num(start_bar, 0.0, 100000.0, "Start bar")
    if end_bar is not None:
        end_bar = _num(end_bar, 0.0, 100000.0, "End bar")
    if start_bar is not None and end_bar is not None and end_bar <= start_bar:
        raise BridgeError("invalid_value", "End bar must be greater than start bar.")
    preroll_s = _num(args.get("preroll_s", 0.0), 0.0, 60.0, "Pre-roll")
    options = {
        "tag": tag,
        "use_cache": True,
        "encode_flac": _flag(bool(args.get("flac", False)), "FLAC"),
        "measure_loudness": _flag(bool(args.get("loudness", True)), "Loudness"),
    }
    if start_bar is not None:
        options["start_bar"] = start_bar
    if end_bar is not None:
        options["end_bar"] = end_bar
    if preroll_s:
        options["preroll_s"] = preroll_s
    if options["encode_flac"] or args.get("final"):
        options["final"] = True
    progress("rendering " + tag)
    receipt = daw.render_song(root, **options)
    progress("rendered " + tag)
    return {"tag": tag, "receipt": receipt}


def _remote_client(remote, args: dict, policy: str):
    """The Colab state file, or else exactly the local worker's address. A local job never discovers one."""
    url = args.get("url")
    if url or not args.get("state_file"):
        token = args.get("token") or os.environ.get("PAWMUSIC_WORKER_TOKEN")
        if not url or not token:
            raise BridgeError("worker_stopped", "The local worker's address or token is missing. Stop it and start it again. Nothing was sent.")
        client = remote.RemoteClient(url, token, timeout=120.0)
    else:
        client = remote._client_from_args(argparse.Namespace(url=None, token=None, state_file=Path(args["state_file"])))
    try:
        health = client.health()
    except (RuntimeError, OSError, ValueError) as exc:
        raise BridgeError("job_failed", "Could not verify the worker's licence policy. Check the connection.") from exc
    if not isinstance(health, dict) or health.get("policy") != policy:
        raise BridgeError(
            "policy_blocked",
            "The worker did not confirm the saved licence policy. Stop and restart the worker to apply Settings.",
        )
    return client


def cmd_generate(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "", "track name")
    role = str(args.get("role") or "")
    prompt = str(args.get("prompt") or "").strip()
    engine_name = _safe(str(args.get("model") or ""), "model")
    seed = int(_num(args.get("seed", 42), 0, 2**31 - 1, "Seed"))
    steps = int(_num(args.get("steps", 50), 1, 200, "Steps"))
    synth = str(args.get("synth") or "pluck")
    if synth not in SYNTHS:
        raise BridgeError("invalid_value", "Unknown synth.")
    licence = _licence_policy(_data_dir(args))
    import remote

    client = _remote_client(remote, args, licence["policy"])
    progress("worker connected")
    try:
        if role == "generate":
            if not prompt:
                raise BridgeError("invalid_value", "A prompt is required.")
            duration = _num(args.get("duration", 30.0), 1.0, 600.0, "Duration")
            # The worker confirmed the saved policy. Never widen it per job.
            out = remote.remote_generate(client, root, track_id, prompt, duration, engine_name, seed, steps, False, False)
        elif role == "midi_generate":
            if not prompt:
                raise BridgeError("invalid_value", "A prompt is required.")
            out = remote.remote_midi_gen(client, root, track_id, prompt, engine_name, synth, seed)
        elif role == "lego":
            if not prompt:
                raise BridgeError("invalid_value", "A prompt is required.")
            instrument = str(args.get("instrument") or "")
            if instrument not in remote.daw.midi_ops.INSTRUMENT_RANGES and instrument not in (
                "vocals", "backing_vocals", "drums", "bass", "guitar", "keyboard", "percussion", "strings", "synth", "brass", "woodwinds", "fx",
            ):
                raise BridgeError("invalid_value", "Unknown instrument class.")
            out = remote.remote_lego(client, root, track_id, instrument, prompt, None, engine_name, 0.0, -1.0, None, seed, steps)
        elif role == "repaint":
            if not prompt:
                raise BridgeError("invalid_value", "A prompt is required.")
            start_s = _num(args.get("start_s", 0.0), 0.0, 100000.0, "Start")
            end_s = _num(args.get("end_s", -1.0), -1.0, 100000.0, "End")
            out = remote.remote_repaint(client, root, track_id, start_s, end_s, prompt, engine_name, seed, steps)
        else:
            raise BridgeError("invalid_value", "Unknown generation role.")
    except BridgeError:
        raise
    except PermissionError as exc:
        text = str(exc)
        code = "policy_blocked" if "license" in text.lower() or "commercial" in text.lower() else "track_locked"
        message = "The model's licence does not allow this job." if code == "policy_blocked" else "That track is locked; unlock it first."
        raise BridgeError(code, message, _redact(text)[:200]) from exc
    except (RuntimeError, TimeoutError, OSError, ValueError) as exc:
        raise BridgeError("job_failed", "The generation job failed.", _redact(f"{type(exc).__name__}: {exc}")[:300]) from exc
    job = out["job"]
    return {
        "track": out["track"],
        "job": {key: job.get(key) for key in ("job_id", "engine", "license", "commercial_ok", "status")},
        "download": out["download"],
        "policy": licence["policy"],
        "policy_source": licence["source"],
    }


def cmd_colab_start(args: dict) -> dict:
    _engine(args.get("engine") or "")
    import remote

    session = _safe(str(args.get("session") or "pawmusic"), "session name")
    gpu = str(args.get("gpu") or "auto")
    if gpu not in ("auto", "L4", "A100", "T4", "G4", "H100"):
        raise BridgeError("invalid_value", "Unknown GPU choice.")
    licence = _licence_policy(_data_dir(args))
    policy = licence["policy"]
    progress("allocating GPU")
    try:
        started = remote.start_colab_session(session=session, gpu=gpu, policy=policy)
    except (RuntimeError, TimeoutError, OSError, ValueError) as exc:
        raise BridgeError("job_failed", "The Colab session could not be started.", _redact(f"{type(exc).__name__}: {exc}")[:300]) from exc
    applied = {"policy": policy, "policy_source": licence["source"]}
    return {**started, **applied} if isinstance(started, dict) else {"session": started, **applied}


def cmd_colab_stop(args: dict) -> dict:
    _engine(args.get("engine") or "")
    import remote

    namespace = argparse.Namespace(state_file=None, url=None, token=None, session=None, colab_bin="colab", keep_vm=False)
    try:
        return remote.stop_colab_session(namespace)
    except (RuntimeError, TimeoutError, OSError, ValueError) as exc:
        raise BridgeError("job_failed", "The Colab session could not be stopped.", _redact(f"{type(exc).__name__}: {exc}")[:300]) from exc


# ---- plug-ins and effects ---------------------------------------------------

def _is_paw(stage) -> bool:
    return isinstance(stage, dict) and isinstance(stage.get("fx"), str) and stage["fx"].startswith("paw:")


def _paw_stage(stage: dict) -> dict:
    """A pawmusic tool stage is stored as given; the sound core reads and checks it with the whole song."""
    try:
        return json.loads(json.dumps(stage, allow_nan=False))
    except (TypeError, ValueError) as exc:
        raise BridgeError("invalid_value", f"The settings of '{stage['fx']}' must be plain numbers, text and lists.") from exc


def _chains(song: dict):
    """(where, chain) of every channel of a song: tracks, returns and master."""
    for tid, track in (song.get("tracks") or {}).items():
        yield "track:" + tid, track.get("fx")
    for name, bus in (song.get("returns") or {}).items():
        yield "return:" + name, bus.get("chain")
    yield "master", (song.get("master") or {}).get("fx")


def _paw_stages(chain) -> list:
    return [item for item in chain if _is_paw(item)] if isinstance(chain, list) else []


def _with_track(song: dict, track_id: str, **changes) -> dict:
    return {**song, "tracks": {**song["tracks"], track_id: {**song["tracks"][track_id], **changes}}}


def _check_locked_links(before: dict, after: dict) -> None:
    """A linked group shares one detector, so joining or leaving a locked track's group changes its sound."""
    tracks = before.get("tracks") or {}
    held = {item["link"] for track in tracks.values() if track.get("locked") for item in _paw_stages(track.get("fx")) if item.get("link")}
    if not held:
        return

    def members(song):
        return sorted(
            (where, json.dumps(item, sort_keys=True))
            for where, chain in _chains(song)
            for item in _paw_stages(chain) if item.get("link") in held
        )

    if members(before) != members(after):
        raise BridgeError("track_locked", "A locked track shares that linked group, so changing it would change the locked sound. Unlock it first.")


def _check_song(before: dict, after: dict, root: Path) -> None:
    """Refuse a change the sound core or the render could not play. Nothing is saved when this raises."""
    if not any(_paw_stages(chain) for _where, chain in _chains(after)):
        return
    _check_locked_links(before, after)
    try:
        import core_host
        import native_tools

        with native_tools.song_data(root):
            whole_mix = bool(native_tools.check(after).get("whole_mix"))
        # What the render refuses, refused now instead of at the next export.
        import daw

        keys = getattr(daw, "_key_sources", None)
        if keys is not None:
            keys(after)
        for where, chain in _chains(after):
            # In a whole mix the core runs a return or master chain of its own tools, with keys and links.
            if where.startswith("track:") or not _paw_stages(chain) or (whole_mix and all(_is_paw(s) for s in chain)):
                continue
            native_tools.check({"bar_seconds": 2.0, "tracks": {"chain": {"fx": native_tools.bare(chain)}}})
    except ImportError as exc:
        raise BridgeError("engine_unavailable", "The engine does not provide pawmusic's built-in tools.") from exc
    except ValueError as exc:
        raise BridgeError("invalid_value", str(exc).replace("Track 'chain'", "This chain")[:300]) from exc
    except RuntimeError as exc:
        raise BridgeError("engine_unavailable", str(exc)[:300]) from exc


def _fx_stages(stages, agent=None) -> list[dict]:
    import classic_fx

    if not isinstance(stages, list) or len(stages) > 32:
        raise BridgeError("invalid_value", "An effect chain must be a list of at most 32 stages.")
    out: list[dict] = []
    for stage in stages:
        if not isinstance(stage, dict) or not isinstance(stage.get("fx"), str):
            raise BridgeError("invalid_value", "Every effect stage needs an fx name.")
        name = stage["fx"]
        if _is_paw(stage):
            out.append(_paw_stage(stage))
            continue
        if name == plugin_kit.STAGE_FX:
            if agent is None:
                raise BridgeError("invalid_value", "Kit plug-ins go on track effect chains only.")
            out.append(agent(stage))
            continue
        if name not in classic_fx.EFFECTS:
            raise BridgeError("invalid_value", f"Unknown effect '{name}'.")
        if "bypass" in stage and not isinstance(stage["bypass"], bool):
            raise BridgeError("invalid_value", "Effect bypass must be true or false.")
        params = {key: value for key, value in stage.items() if key not in ("fx", "bypass")}
        for key, value in params.items():
            if not isinstance(value, (int, float, bool, str)):
                raise BridgeError("invalid_value", f"Effect parameter '{key}' must be a number, boolean or string.")
        try:
            classic_fx.stage(name, params)
        except Exception as exc:
            raise BridgeError("invalid_value", f"The engine rejected effect '{name}'.", _redact(f"{type(exc).__name__}: {exc}")[:200]) from exc
        stored = {"fx": name, **params}
        if "bypass" in stage:
            stored["bypass"] = stage["bypass"]
        out.append(stored)
    return out


_FX_PARAM_INFO = {
    "Bitcrush": {"bit_depth": (0.0, 32.0, 1.0)},
    "BrickwallLimiter": {"ceiling_db": (-60.0, 0.0, 0.1), "release_ms": (0.0, 5000.0, 1.0), "lookahead_ms": (0.0, 100.0, 0.1)},
    "Chorus": {"rate_hz": (0.0, 100.0, 0.01), "depth": (0.0, 1.0, 0.01), "centre_delay_ms": (0.0, 100.0, 0.1), "feedback": (-0.95, 0.95, 0.01), "mix": (0.0, 1.0, 0.01)},
    "Clipping": {"threshold_db": (-60.0, 0.0, 0.1)},
    "Compressor": {"threshold_db": (-100.0, 0.0, 0.1), "ratio": (1.0, 20.0, 0.1), "attack_ms": (0.0, 100.0, 0.1), "release_ms": (0.0, 1000.0, 1.0)},
    "Delay": {"delay_seconds": (0.0, 30.0, 0.01), "feedback": (0.0, 1.0, 0.01), "mix": (0.0, 1.0, 0.01)},
    "Distortion": {"drive_db": (0.0, 100.0, 0.1)},
    "Gain": {"gain_db": (-60.0, 24.0, 0.1)},
    "HighShelfFilter": {"cutoff_frequency_hz": (20.0, 20000.0, 1.0), "gain_db": (-24.0, 24.0, 0.1), "q": (0.1, 10.0, 0.01)},
    "HighpassFilter": {"cutoff_frequency_hz": (20.0, 20000.0, 1.0)},
    "LadderFilter": {"cutoff_hz": (20.0, 20000.0, 1.0), "resonance": (0.0, 1.0, 0.01), "drive": (1.0, 100.0, 0.1)},
    "Limiter": {"threshold_db": (-60.0, 0.0, 0.1), "release_ms": (0.0, 5000.0, 1.0)},
    "LowShelfFilter": {"cutoff_frequency_hz": (20.0, 20000.0, 1.0), "gain_db": (-24.0, 24.0, 0.1), "q": (0.1, 10.0, 0.01)},
    "LowpassFilter": {"cutoff_frequency_hz": (20.0, 20000.0, 1.0)},
    "MP3Compressor": {"vbr_quality": (0.0, 10.0, 0.1)},
    "NoiseGate": {"threshold_db": (-100.0, 0.0, 0.1), "ratio": (1.0, 100.0, 1.0), "attack_ms": (0.0, 100.0, 0.1), "release_ms": (0.0, 1000.0, 1.0)},
    "PeakFilter": {"cutoff_frequency_hz": (20.0, 20000.0, 1.0), "gain_db": (-24.0, 24.0, 0.1), "q": (0.1, 10.0, 0.01)},
    "Phaser": {"rate_hz": (0.0, 100.0, 0.01), "depth": (0.0, 1.0, 0.01), "centre_frequency_hz": (20.0, 20000.0, 1.0), "feedback": (-0.95, 0.95, 0.01), "mix": (0.0, 1.0, 0.01)},
    "PitchShift": {"semitones": (-72.0, 72.0, 1.0)},
    "Resample": {"target_sample_rate": (4000.0, 192000.0, 100.0)},
    "Reverb": {"room_size": (0.0, 1.0, 0.01), "damping": (0.0, 1.0, 0.01), "wet_level": (0.0, 1.0, 0.01), "dry_level": (0.0, 1.0, 0.01), "width": (0.0, 1.0, 0.01), "freeze_mode": (0.0, 1.0, 0.01)},
}
_FX_SCHEMA_CACHE = None


def _fx_param_entry(name: str, inst, pname: str, annotation: str, default_text: str | None) -> dict:
    if annotation == "bool" or default_text in ("True", "False"):
        if default_text in ("True", "False"):
            default_bool = default_text == "True"
        else:
            default_bool = bool(getattr(inst, pname, False))
        return {"name": pname, "type": "boolean", "min": None, "max": None, "default": default_bool, "step": None}
    if annotation in ("str", "string") or (default_text and default_text[:1] in "'\""):
        default_string = default_text.strip("'\"") if default_text else str(getattr(inst, pname, ""))
        return {"name": pname, "type": "string", "min": None, "max": None, "default": default_string, "step": None}
    if default_text is not None:
        try:
            default = float(default_text)
        except ValueError:
            default = float(getattr(inst, pname, 0.0))
    else:
        default = float(getattr(inst, pname, 0.0))
    bounds = _FX_PARAM_INFO.get(name, {}).get(pname)
    if bounds:
        low, high, step = bounds
    else:
        low, high, step = -100.0, 100.0, 0.1
    return {"name": pname, "type": "number", "min": float(low), "max": float(high), "default": round(default, 4), "step": float(step)}


def cmd_fx_schema(args: dict) -> dict:
    global _FX_SCHEMA_CACHE
    if _FX_SCHEMA_CACHE is not None:
        return {"schema": _FX_SCHEMA_CACHE}
    _engine(str(args.get("engine") or ""))
    import classic_fx

    schema = []
    for name in sorted(classic_fx.EFFECTS):
        inst = classic_fx.EFFECTS[name]()
        # A setting named by a word (a mode, a quality) has only the one a song can use.
        params = [{"name": pname, "type": "enum", "min": None, "max": None, "default": default, "step": None,
                   "options": [default]} if isinstance(default, str)
                  else _fx_param_entry(name, inst, pname, type(default).__name__, str(default))
                  for pname, default, _check in inst.PARAMS]
        for entry in params:
            entry["automatable"] = inst.automatable(entry["name"])
        # What Live's own copy of the effects takes: the effect's number and its settings, in order.
        live = {} if name in classic_fx.FFMPEG_EFFECTS or inst.KIND < 0 else {
            "kind": inst.KIND, "defaults": {pname: float(default or 0) for pname, default, _check in inst.PARAMS if not isinstance(default, str)},
            # The filter's first slot is its mode, which a song cannot name.
            "lead": [0.0] if name == "LadderFilter" else []}
        schema.append({"fx": name, "params": params, **live})
    _FX_SCHEMA_CACHE = schema
    return {"schema": schema}


def cmd_fx_presets(args: dict) -> dict:
    engine_root = Path(args.get("engine") or "")
    _engine(str(engine_root))
    import daw

    presets: list[dict] = []
    builtins = getattr(daw, "BUILTIN_CHAINS", {}) or {}
    for key in ("builtin:room", "builtin:hall", "builtin:plate"):
        if key in builtins:
            presets.append({"name": key, "chain": builtins[key]})
    for key, stages in builtins.items():
        if key not in ("builtin:room", "builtin:hall", "builtin:plate"):
            presets.append({"name": key, "chain": stages})
    folder = engine_root / "presets" / "chains"
    if folder.is_dir():
        for path in sorted(folder.glob("*.json")):
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                continue
            stages = data.get("stages")
            if not isinstance(stages, list):
                continue
            presets.append({"name": path.stem, "chain": stages})
    return {"presets": presets}


def _plugin_params(params) -> dict:
    if params is None:
        return {}
    if not isinstance(params, dict) or len(params) > 256:
        raise BridgeError("invalid_value", "Plug-in parameters must be an object of at most 256 entries.")
    out = {}
    for key, value in params.items():
        if not isinstance(key, str) or not isinstance(value, (int, float, bool, str)):
            raise BridgeError("invalid_value", "Plug-in parameters must be names with number, boolean or string values.")
        out[key] = value
    return out


def _batch(args: dict):
    _engine(args.get("engine") or "")
    import batch

    return batch


def _setting_folders(args: dict) -> list:
    folders = [Path(args["song"]) / ".pawmusic" / "settings"] if args.get("song") else []
    return folders + ([Path(_data_dir(args)) / "settings"] if _data_dir(args) else [])


def cmd_batch_settings(args: dict) -> dict:
    batch = _batch(args)
    return {
        "settings": batch.list_settings(_setting_folders(args)),
        "folders": batch.song_folders(args["song"]) if args.get("song") else [],
    }


def cmd_batch_report(args: dict) -> dict:
    batch = _batch(args)
    out = str(args.get("out") or "")
    if not Path(out).is_absolute():
        raise BridgeError("invalid_value", "'out' is the full path of the folder with the new files.")
    try:
        return {"report": batch.report(out)}
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def _batch_job(args: dict, run: bool) -> dict:
    batch = _batch(args)
    job = dict(args.get("job") or {})
    wanted = job.pop("setting", None)
    limit = job.pop("limit", None)
    if limit is not None and (isinstance(limit, bool) or not isinstance(limit, int) or limit < 1):
        raise BridgeError("invalid_value", "'limit' is how many files to do in this call.")
    try:
        if wanted:
            if job.get("stages"):
                raise ValueError("Give a saved setting or stages, not both.")
            job["stages"] = batch.load_setting(_setting_folders(args), str(wanted))["stages"]
        return batch.run(job, limit) if run else batch.plan(job)
    except ValueError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def cmd_batch_plan(args: dict) -> dict:
    return _batch_job(args, False)


def cmd_batch_run(args: dict) -> dict:
    return _batch_job(args, True)


def _to_current_sound(project, engine_spec: dict) -> None:
    """A variant belongs to the current sound, so picking one outranks an earlier mark on the track."""
    if engine_spec.get("sound", project.SOUND_REVISION) < project.INSTRUMENT_SOUND:
        engine_spec["sound"] = project.SOUND_REVISION


def _set_version(project, engine_spec: dict, version) -> None:
    """Mark a track for the current or the earlier version of its instrument, as asked."""
    if version is None:
        return
    if version not in ("current", "earlier") or not project.has_versions({**engine_spec, "params": {}}):
        raise BridgeError("invalid_value", "'version' is current or earlier, for an instrument that has both.")
    if version == "earlier":
        engine_spec["sound"] = project.INSTRUMENT_SOUND - 1
        return
    engine_spec["sound"] = project.SOUND_REVISION
    # The pluck as it was made is an earlier one, so the current version is in tune.
    if project.is_pluck(engine_spec) and (engine_spec.get("params") or {}).get("tuning") == "original":
        engine_spec["params"]["tuning"] = "tuned"


def _engine_spec(project, args: dict, track: dict | None) -> tuple[dict, str]:
    """The instrument a request names (type, then name, bank or path), checked, with what to call it."""
    kind = str(args.get("type") or "")
    if kind == "synth":
        name = args.get("name")
        if name not in SYNTHS:
            raise BridgeError("invalid_value", "Unknown synth.")
        # The synth a track already plays keeps everything about it; a request changes only what it names.
        before = (track or {}).get("engine") or {}
        if before and before.get("type", "synth") == "synth" and before.get("name", "pluck") == name:
            engine_spec = copy.deepcopy(before)
        else:
            engine_spec = {"type": "synth", "name": name, "preset": None, "params": {}}
        label = str(name)
        params = _plugin_params(args.get("params"))
        version = params.pop("version", None)
        if "tuning" in params:
            if name != "pluck" or params["tuning"] not in getattr(project, "PLUCK_TUNINGS", ()):
                raise BridgeError("invalid_value", "Only the pluck synth has a tuning: tuned or original.")
        choices = getattr(project, "INSTRUMENT_CHOICES", {})
        chosen = {key: params[key] for key in ("tuning", *choices) if key in params}
        for key, value in chosen.items():
            synths = project.CHOICE_SYNTHS[key] if key in choices else ()
            if key in choices and (name not in synths or value not in choices[key]):
                raise BridgeError("invalid_value", f"'{key}' is for {', '.join(synths)} and is one of: {', '.join(choices[key])}.")
        if chosen or version is not None:
            engine_spec["params"] = {**(engine_spec.get("params") or {}), **chosen}
            if set(chosen) & set(choices):
                _to_current_sound(project, engine_spec)
            # Only the current pluck has attacks, and it is in tune.
            if "attack" in chosen:
                engine_spec["params"]["tuning"] = "tuned"
            elif chosen.get("tuning") == "original":
                engine_spec["params"].pop("attack", None)
            _set_version(project, engine_spec, version)
    elif kind == "paw":
        engine_spec, label = _paw_engine(args.get("engine") or "", str(args.get("name") or ""), args.get("preset"))
        params = _plugin_params(args.get("params"))
        offered = getattr(project, "PLUGIN_CHOICES", {})
        picked = {key: params[key] for settings in offered.values() for key in settings if key in params}
        for key, value in picked.items():
            if value not in offered.get(engine_spec["name"], {}).get(key, ()):
                raise BridgeError("invalid_value", f"{engine_spec['name']} has no such {key} setting: Copper has echo (0 earlier, 1 short, 2 long), Maple has fade (0 quick, 1 soft).")
        version = params.get("version")
        # The same instrument chosen again, with no other preset asked for, keeps everything about it.
        before = (track or {}).get("engine") or {}
        if before.get("type") == "paw" and before.get("name") == engine_spec["name"] and (
                picked or version is not None or "preset" not in args or engine_spec["preset"] == before.get("preset")):
            kept = copy.deepcopy(before)
            if engine_spec["preset"]:
                kept["preset"] = engine_spec["preset"]
            engine_spec = kept
        if picked or version is not None:
            engine_spec["params"] = dict(engine_spec.get("params") or {})
            if picked:
                engine_spec["params"].update({key: int(value) for key, value in picked.items()})
                _to_current_sound(project, engine_spec)
            # The earlier instrument has none of these settings.
            if version == "earlier":
                for key in offered.get(engine_spec["name"], {}):
                    engine_spec["params"].pop(key, None)
            _set_version(project, engine_spec, version)
    elif kind == "sfz" and args.get("bank") is not None:
        import plugin_paths
        bank = str(args.get("bank"))
        found = plugin_paths.bank_file(bank) if bank in plugin_paths.BANKS else None
        if found is None:
            raise BridgeError("not_installed", "That sound bank is not installed on this computer.")
        engine_spec = {"type": "sfz", "bank": bank, "path": str(found), "params": {}}
        label = str(args.get("name") or bank)
    elif kind == "strings":
        engine_spec, label = _strings_engine(args, (track or {}).get("engine"))
        _strings_sound(project, engine_spec, args)
    elif kind in ("vst3", "sfz"):
        import plugin_paths
        try:
            path = str(plugin_paths.trusted_file(args.get("path"), kind, bundle=kind == "vst3"))
        except (ValueError, RuntimeError, OSError) as exc:
            raise BridgeError("invalid_value", "Choose an existing instrument in a trusted plug-in folder in Settings.") from exc
        engine_spec = {"type": kind, "path": path, "params": _plugin_params(args.get("params"))}
        if kind == "vst3":
            engine_spec = plugin_paths.keep_vst3_settings(engine_spec, (track or {}).get("engine"))
        label = Path(path).name
    else:
        raise BridgeError("invalid_value", "Unknown engine type.")
    return engine_spec, label


def cmd_track_engine(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    song = project.load_song(root)
    track = _get_track(project, song, track_id)
    if track.get("kind") != "midi":
        raise BridgeError("not_midi", "Only MIDI tracks have an instrument.")
    engine_spec, label = _engine_spec(project, args, track)
    if args.get("branch") and project.current_branch(root) != args["branch"]:
        raise BridgeError("invalid_value", "The active branch changed. Retry from the intended branch.")
    before = track.get("engine")
    with mix_tools.Mix(globals()).browsing(project, args.get("browse")):
        updated = project.update_track(root, track_id, engine=engine_spec)
    return {"track": updated, "before": {"engine": before}, "label": label}


def _fx_identity(stage: dict) -> tuple:
    """Built-in effects are identified by class; kit plug-ins share one fx name, so add their plug-in id;
    pawmusic's own tools by the id that automation follows."""
    if _is_paw(stage):
        return (stage.get("fx"), stage.get("id"))
    return (stage.get("fx"), stage.get("plugin") if stage.get("fx") == plugin_kit.STAGE_FX else None)


def _moved_lanes(lanes: list, stages: list, mapping: dict) -> list:
    """Automation lanes after the chain changed: a tool's lanes follow its id, the others their stage."""
    out = []
    for lane in lanes:
        tool = lane.get("tool")
        if tool is not None:
            index = next((i for i, item in enumerate(stages) if _is_paw(item) and item.get("id") == tool), None)
        else:
            index = mapping.get(lane.get("stage"))
        if index is not None:
            out.append(dict(lane, stage=index))
    return out


def _keep_tool_lanes(holder: dict, chain) -> None:
    """A return or master keeps only the lanes of tools still in its chain."""
    automation = holder.get("automation")
    if not isinstance(automation, dict) or not automation.get("fx"):
        return
    ids = [item.get("id") if _is_paw(item) else None for item in (chain if isinstance(chain, list) else [])]
    lanes = [dict(lane, stage=ids.index(lane["tool"])) for lane in automation["fx"] if lane.get("tool") in ids]
    holder["automation"] = {**automation, "fx": lanes}


def _fx_stage_map(before, after, order):
    """Use explicit move/delete indices, or infer identities for whole-chain clients."""
    if order is not None:
        if (not isinstance(order, list) or len(order) != len(after)
                or any(type(i) is not int or not 0 <= i < len(before) for i in order)
                or len(set(order)) != len(order)
                or any(before[i] != after[j] for j, i in enumerate(order))):
            raise BridgeError("invalid_value", "The effects changed. Reload the track and try again.")
        return {old: new for new, old in enumerate(order)}
    mapping = {}
    # Reserve unchanged stages first, then match parameter edits by effect name.
    for exact in (True, False):
        for j, stage in enumerate(after):
            if j in mapping.values():
                continue
            for i, old in enumerate(before):
                if i not in mapping and (old == stage if exact else _fx_identity(old) == _fx_identity(stage)):
                    mapping[i] = j
                    break
    return mapping


def cmd_track_fx(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    song = project.load_song(root)
    track = _get_track(project, song, track_id)
    stages = _fx_stages(args.get("fx"), plugin_kit.fx_stage(globals(), args))
    plugin_kit.check_chain(globals(), args, {**track, "fx": stages})
    mapping = _fx_stage_map(track.get("fx") or [], stages, args.get("stageOrder"))
    automation = dict(track.get("automation") or {})
    if automation.get("fx"):
        automation["fx"] = _moved_lanes(automation["fx"], stages, mapping)
        if not automation["fx"]:
            del automation["fx"]
    _check_song(song, _with_track(song, track_id, fx=stages, automation=automation), root)
    updated = project.update_track(root, track_id, fx=stages, automation=automation)
    return {"track": updated, "before": {"fx": track.get("fx") or []}}


def cmd_track_sends(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    song = project.load_song(root)
    track = _get_track(project, song, track_id)
    sends = args.get("sends")
    if not isinstance(sends, dict) or len(sends) > 16:
        raise BridgeError("invalid_value", "Sends must be an object of at most 16 buses.")
    returns = song.get("returns") or {}
    clean = {}
    for bus, level in sends.items():
        if not isinstance(bus, str) or not SAFE_NAME.match(bus) or bus not in returns:
            raise BridgeError("invalid_value", f"Unknown return bus '{bus}'.")
        clean[bus] = _num(level, -60.0, 12.0, "Send level")
    updated = project.update_track(root, track_id, sends=clean)
    return {"track": updated, "before": {"sends": track.get("sends") or {}}}


def cmd_song_returns(args: dict) -> dict:
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    import plugin_print

    song = project.load_song(root)
    returns = args.get("returns")
    if not isinstance(returns, dict) or len(returns) > 8:
        raise BridgeError("invalid_value", "Returns must be an object of at most 8 buses.")
    presets = Path(args.get("engine") or "") / "presets" / "chains"
    before = dict(song.get("returns") or {})
    current = dict(before)
    for bus, spec in returns.items():
        if not isinstance(bus, str) or not SAFE_NAME.match(bus):
            raise BridgeError("invalid_value", "Invalid return bus name.")
        if spec is None:
            users = [tid for tid, item in (song.get("tracks") or {}).items() if bus in (item.get("sends") or {})]
            if users:
                raise BridgeError("invalid_value", f"Tracks still send to '{bus}': {', '.join(users)}. Clear those sends first.")
            current.pop(bus, None)
            continue
        if not isinstance(spec, dict):
            raise BridgeError("invalid_value", "A return bus needs a chain and a level.")
        chain = spec.get("chain")
        if isinstance(chain, str):
            if chain not in ("builtin:room", "builtin:hall", "builtin:plate") and (not SAFE_NAME.match(chain) or not (presets / f"{chain}.json").is_file()):
                raise BridgeError("invalid_value", f"Unknown chain '{chain}'.")
        elif isinstance(chain, list):
            chain = _fx_stages(chain)
        else:
            raise BridgeError("invalid_value", "A chain is a preset name or a list of effect stages.")
        kept = {"chain": chain, "gain_db": _num(spec.get("gain_db", 0.0), -60.0, 12.0, "Return level")}
        way = spec.get("plugin_print", (before.get(bus) or {}).get("plugin_print"))
        if way is not None:
            kept["plugin_print"] = _print_way(way)
        plugin_print.mark(kept, before.get(bus))
        states = (before.get(bus) or {}).get("quick_states")
        if states:
            kept["quick_states"] = states
        automation = (before.get(bus) or {}).get("automation")
        if automation:
            kept["automation"] = automation
            _keep_tool_lanes(kept, chain)
        machines = (before.get(bus) or {}).get("machines")
        if machines:
            kept["machines"] = machines
        current[bus] = kept
    _check_song(song, {**song, "returns": current}, root)
    song["returns"] = current
    project.save_song(root, song)
    return {"before": {"returns": before}, "after": {"returns": current}}


def _inspect_plugin(path: str) -> dict:
    import plugin_paths
    script = (
        "import json, sys\n"
        "sys.path.insert(0, sys.argv[2])\n"
        "from plugin_paths import trusted_file\n"
        "import plugin_host\n"
        "try:\n"
        "    p = plugin_host.load_plugin(str(trusted_file(sys.argv[1], 'vst3', bundle=True)))\n"
        "    names = sorted(str(k) for k in getattr(p, 'parameters', {}) if 'midi' not in str(k).lower())\n"
        "    print(json.dumps({'name': str(getattr(p, 'name', '')), 'kind': 'instrument' if getattr(p, 'is_instrument', False) else 'effect', 'parameters': names[:200]}))\n"
        "except Exception as exc:\n"
        "    print(json.dumps({'error': (type(exc).__name__ + ': ' + str(exc))[:200]}))\n"
    )
    try:
        cp = _run_console([sys.executable, "-B", "-c", script, path, str(Path(plugin_paths.__file__).parent)],
                            capture_output=True, text=True, timeout=20, check=False)
        lines = (cp.stdout or "").strip().splitlines()
        data = json.loads(lines[-1]) if lines else {"error": "The plug-in gave no answer."}
    except Exception as exc:
        data = {"error": f"{type(exc).__name__}: {exc}"[:200]}
    if "error" in data:
        return {"error": data["error"]}
    return {"name": data.get("name") or Path(path).stem, "kind": data.get("kind", "unknown"), "parameters": data.get("parameters", [])}


def cmd_plugins_list(args: dict) -> dict:
    _engine(args.get("engine") or "")
    import plugin_paths
    only = args.get("only")
    if only:
        target = plugin_paths.trusted_file(only, "vst3", bundle=True)
        entry = {"path": str(target), "name": target.stem, "kind": "unknown", "parameters": []}
        entry.update(_inspect_plugin(str(target)))
        return {"plugins": [entry], "inspected": True}
    found: list[str] = []
    for base in plugin_paths.roots():
        count = 0
        for dirpath, dirnames, filenames in os.walk(base):
            if len(Path(dirpath).relative_to(base).parts) >= 4:
                dirnames[:] = []
            bundles = [name for name in dirnames if name.lower().endswith(".vst3")]
            dirnames[:] = [name for name in dirnames if name not in bundles]
            for name in filenames:
                if name.lower().endswith(".vst3") and count < 200:
                    found.append(str(Path(dirpath) / name))
                    count += 1
            for name in bundles:
                if count >= 200:
                    break
                bundle = Path(dirpath) / name
                inner = sorted(item for item in bundle.rglob("*.vst3") if item.is_file())
                found.append(str(inner[0] if inner else bundle))
                count += 1
            if count >= 200:
                break
    plugins = []
    for path in sorted(set(found))[:200]:
        try:
            path = str(plugin_paths.trusted_file(path, "vst3", bundle=True))
        except (ValueError, RuntimeError, OSError):
            continue
        plugins.append({"path": path, "name": Path(path).stem, "kind": "unknown", "parameters": []})
    return {"plugins": plugins, "inspected": False}


def _paw_instruments(engine_dir: str) -> list[dict]:
    """The pawmusic instruments this engine knows, whether it can play each one now, and their presets."""
    _engine(engine_dir)
    try:
        import perform
    except Exception as exc:
        raise BridgeError(
            "engine_import_failed",
            "The engine's instrument module could not be imported.",
            f"{type(exc).__name__}: {exc}",
        ) from exc
    presets: dict[str, list[str]] = {}
    for file in sorted((Path(engine_dir) / "presets" / "instruments").glob("*.json")):
        try:
            owner = str(json.loads(file.read_text(encoding="utf-8")).get("instrument") or "")
        except Exception:
            continue
        presets.setdefault(owner, []).append(file.stem)
    try:
        names = perform.names()
    except Exception as exc:
        raise BridgeError(
            "engine_missing",
            "This engine folder has no instrument plug-ins, so no pawmusic instrument can be played.",
            f"{type(exc).__name__}: {exc}",
        ) from exc
    out = []
    for name in names:
        try:
            playable = Path(perform.where(name)).is_file()
        except Exception:
            playable = False
        out.append({"name": name, "playable": playable, "presets": presets.get(name, [])})
    return out


def _trusted_sfz() -> list[dict]:
    """The SFZ instruments in the musician's trusted folders."""
    import plugin_paths
    found: list[str] = []
    for base in plugin_paths.roots():
        for dirpath, dirnames, filenames in os.walk(base):
            if len(Path(dirpath).relative_to(base).parts) >= 4:
                dirnames[:] = []
            found += [str(Path(dirpath) / name) for name in filenames if name.lower().endswith(".sfz")]
            if len(found) >= 200:
                break
    listed = []
    for path in sorted(set(found))[:200]:
        try:
            path = str(plugin_paths.trusted_file(path, "sfz"))
        except (ValueError, RuntimeError, OSError):
            continue
        listed.append({"path": path, "name": Path(path).stem})
    return listed


def cmd_shelf(args: dict) -> dict:
    """What this computer can play: which of pawmusic's sound banks and instruments are installed,
    and the SFZ and VST3 files in the trusted folders."""
    _engine(args.get("engine") or "")
    import plugin_paths
    try:
        paw = {item["name"]: item["playable"] for item in _paw_instruments(args.get("engine") or "")}
    except BridgeError:
        paw = {}
    vst3 = cmd_plugins_list({"engine": args.get("engine")})["plugins"]
    return {"banks": {bank: plugin_paths.bank_file(bank) is not None for bank in plugin_paths.BANKS},
            "strings": _strings_ready(args.get("engine") or ""),
            "paw": paw, "sfz": _trusted_sfz(), "vst3": [{"path": item["path"], "name": item["name"]} for item in vst3]}


def _strings_ready(engine_dir: str) -> dict:
    """Which of the string starting points can play here."""
    if not (Path(engine_dir) / "Tools" / "string_parts.py").is_file():
        return {}
    try:
        catalogue = _strings().catalogue()
    except Exception:
        return {}
    banks = {item["name"] for item in catalogue["banks"] if item["installed"]}
    return {item["name"]: item["instrument"] == "modelled" or item.get("bank") in banks for item in catalogue["presets"]}


def _strings():
    try:
        import string_parts
    except Exception as exc:
        raise BridgeError("engine_import_failed", "The engine has no string instruments.", f"{type(exc).__name__}: {exc}") from exc
    return string_parts


def cmd_instruments(args: dict) -> dict:
    engine_dir = args.get("engine") or ""
    _engine(engine_dir)
    out = {}
    project, _ = _engine(engine_dir)
    if hasattr(project, "INSTRUMENT_CHOICES") and (Path(engine_dir) / "Tools" / "core_host.py").is_file():
        out["variants"] = _variants()
    if (Path(engine_dir) / "Tools" / "string_parts.py").is_file():
        out["strings"] = _strings().catalogue()
    try:
        out["instruments"] = _paw_instruments(engine_dir)
    except BridgeError as exc:
        if not out.get("strings") or exc.code != "engine_missing":
            raise
        out["instruments"] = []
    return out


def _variants() -> list:
    """The instruments with named variants and those variants, from Studio's table of names."""
    table = Path(__file__).resolve().parents[1] / "client" / "names.json"
    entries = json.loads(table.read_text(encoding="utf-8"))["entries"]
    mains = {entry["of"] for entry in entries if entry.get("choice")}
    return [{key: entry[key] for key in ("id", "of", "choice", "name", "line", "engine") if key in entry}
            for entry in entries if entry.get("choice") or entry["id"] in mains]


def cmd_track_print(args: dict) -> dict:
    """The name a track's print has as the song is now, to tell whether what is heard is that one.

    For strings also the tuning used when the track names none, which only an SFZ of the person's own
    can make differ from what its name says.
    """
    project, _ = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    track = _get_track(project, project.load_song(root), track_id)
    plugin_kit.trust_render(globals(), args, project.load_song(root))
    import daw
    import midi_ops

    try:
        notes = len(midi_ops.read_midi(project.resolve_song_asset(root, track["source"])).notes) if track.get("kind") == "midi" else 0
        out = {"file": daw.print_name(root, track_id), "notes": notes}
        engine = track.get("engine") or {}
        if engine.get("type") == "strings":
            strings = _strings()
            open_strings = strings.resolve({**engine, "tuning": None})["tuning"]
            out["implied"] = next((name for name, notes_ in strings.TUNINGS.items() if list(notes_) == open_strings), None)
            out["path"] = engine.get("path")
        return out
    except (ValueError, FileNotFoundError) as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:300]) from exc


def _strings_engine(args: dict, previous: dict | None = None) -> tuple[dict, str]:
    """The engine spec for pawmusic's strings, checked before it is saved.

    `previous` is what the track plays now: the same choice again keeps it (`string_parts.keep`).
    """
    strings = _strings()
    spec = {"type": "strings"}
    for key in ("name", "bank", "preset", "tuning", "settings", "path"):
        if args.get(key) not in (None, "", {}):
            spec[key] = args[key]
    if "preset" in spec:
        if not isinstance(spec["preset"], str) or not SAFE_NAME.match(spec["preset"]):
            raise BridgeError("invalid_value", "Unknown string starting point.")
    try:
        if "preset" in spec and "name" not in spec:
            spec["name"] = strings.preset(spec["preset"])["instrument"]
        spec = strings.keep(spec, previous, set(args))
        strings.check(spec)
    except FileNotFoundError as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:200]) from exc
    except (ValueError, TypeError) as exc:
        raise BridgeError("invalid_value", _redact(str(exc))[:400]) from exc
    return spec, f"{spec['name']} strings" + (f", {spec['preset']}" if spec.get("preset") else "")


def _strings_sound(project, engine_spec: dict, args: dict) -> None:
    """The sound a strings variant names, over what `string_parts.keep` left: the reader of high notes,
    or the current or earlier version."""
    params = _plugin_params(args.get("params"))
    version, high = params.pop("version", None), params.pop("high_notes", None)
    if high is not None:
        if high not in getattr(project, "STRING_CHOICES", {}).get("high_notes", ()) or engine_spec.get("name") != "recorded":
            raise BridgeError("invalid_value", "Only the recorded strings have high_notes: clear or soft.")
        engine_spec["settings"] = {**(engine_spec.get("settings") or {}), "high_notes": high}
        _to_current_sound(project, engine_spec)
    _set_version(project, engine_spec, version)


def _paw_engine(engine_dir: str, name: str, preset) -> tuple[dict, str]:
    """The engine spec for a pawmusic instrument, checked against what this rack can play."""
    playable = {item["name"] for item in _paw_instruments(engine_dir) if item["playable"]}
    if name not in playable:
        raise BridgeError("invalid_value", "Unknown pawmusic instrument, or this rack cannot play it.")
    if preset in (None, ""):
        preset = None
    else:
        presets = Path(engine_dir) / "presets" / "instruments"
        if not isinstance(preset, str) or not SAFE_NAME.match(preset) or not (presets / f"{preset}.json").is_file():
            raise BridgeError("invalid_value", "Unknown preset for that instrument.")
        try:
            owner = str(json.loads((presets / f"{preset}.json").read_text(encoding="utf-8")).get("instrument") or "")
        except Exception as exc:
            raise BridgeError("invalid_value", "That preset file could not be read.") from exc
        if owner != name:
            raise BridgeError("invalid_value", f"Preset {preset} belongs to {owner or 'no instrument'}, not {name}.")
    return {"type": "paw", "name": name, "preset": preset, "params": {}}, name


# ---- takes, sound reports, ABC and local models ----------------------------

_ABC_PITCH = {
    0: ("C", ""), 1: ("C", "^"), 2: ("D", ""), 3: ("E", "_"), 4: ("E", ""), 5: ("F", ""),
    6: ("F", "^"), 7: ("G", ""), 8: ("A", "_"), 9: ("A", ""), 10: ("B", "_"), 11: ("B", ""),
}
_ABC_UNIT = 0.125  # beats per L:1/32 unit
_BANDS = (
    ("sub", 20, 60), ("bass", 60, 250), ("low-mid", 250, 500), ("mid", 500, 2000),
    ("high-mid", 2000, 4000), ("presence", 4000, 6000), ("brilliance", 6000, 12000), ("air", 12000, 20000),
)
def _catalogue() -> dict:
    """Setup knowledge for the models, from models.json next to this file."""
    try:
        data = json.loads(Path(__file__).with_name("models.json").read_text(encoding="utf-8"))
        return {str(item["name"]): item for item in data.get("models", []) if isinstance(item, dict) and item.get("name")}
    except Exception:
        return {}


def _venv_python(env_dir: Path) -> str:
    return str(env_dir / ("Scripts/python.exe" if os.name == "nt" else "bin/python"))


def _nvidia_smi() -> str:
    """The nvidia-smi executable, looked up on PATH and then where it is usually installed."""
    found = shutil.which("nvidia-smi")
    if found:
        return found
    candidates: list[Path] = []
    if os.name == "nt":
        for base in (os.environ.get("SystemRoot", "C:\\Windows"), os.environ.get("ProgramFiles", "C:\\Program Files"), os.environ.get("ProgramW6432", "")):
            if base:
                candidates.append(Path(base) / "System32" / "nvidia-smi.exe")
                candidates.append(Path(base) / "NVIDIA Corporation" / "NVSMI" / "nvidia-smi.exe")
    else:
        candidates.extend([Path("/usr/bin/nvidia-smi"), Path("/usr/lib/wsl/lib/nvidia-smi"), Path("/usr/local/bin/nvidia-smi")])
    for path in candidates:
        if path.is_file():
            return str(path)
    return ""


def _gpu_info() -> dict:
    nvidia = _nvidia_smi()
    if not nvidia:
        return {"name": "cpu", "total_gb": 0.0, "free_gb": 0.0, "error": "nvidia-smi was not found"}
    env = dict(os.environ)
    if os.name == "nt":
        env.setdefault("SystemRoot", "C:\\Windows")
        env["PATH"] = env.get("PATH", "") + os.pathsep + str(Path(nvidia).parent)
    try:
        cp = _run_console(
            [nvidia, "--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
            env=env,
        )
    except Exception as exc:
        return {"name": "cpu", "total_gb": 0.0, "free_gb": 0.0, "error": f"{type(exc).__name__}: {exc}"[:200]}
    best = {"name": "cpu", "total_gb": 0.0, "free_gb": 0.0}
    for line in (cp.stdout or "").strip().splitlines():
        parts = [part.strip() for part in line.split(",")]
        if len(parts) < 3:
            continue
        try:
            total = round(int(float(parts[1])) / 1024.0, 2)
            free = round(int(float(parts[2])) / 1024.0, 2)
        except ValueError:
            continue
        if total > best["total_gb"]:
            best = {"name": parts[0], "total_gb": total, "free_gb": free}
    if best["name"] == "cpu":
        best["error"] = ((cp.stderr or cp.stdout or f"nvidia-smi exited with {cp.returncode}").strip())[-200:]
    return best




def _free_gb(path: Path) -> float:
    try:
        probe = path
        while not probe.exists() and probe.parent != probe:
            probe = probe.parent
        return round(shutil.disk_usage(str(probe)).free / 1073741824.0, 1)
    except Exception:
        return 0.0


def _runtime_file(data_dir: str) -> Path:
    return Path(data_dir) / "worker" / "runtime.json"


def _replace_with_retry(src: Path, dst: Path, attempts: int = 5) -> None:
    """Windows refuses a rename onto a file another writer is replacing; retry briefly."""
    for attempt in range(attempts):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(0.02 * (attempt + 1))


def _write_runtime(data_dir: str, payload: dict) -> None:
    """Replace runtime.json in one step, so an interrupted write keeps the previous file."""
    target = _runtime_file(data_dir)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f"{target.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(payload, indent=2) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        _replace_with_retry(tmp, target)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def _runtime_state(data_dir: str) -> dict:
    empty = {"installed": False, "python": "", "env": {}, "models": [], "revisions": {}, "enabled": False}
    try:
        data = json.loads(_runtime_file(data_dir).read_text(encoding="utf-8"))
        python = str(data.get("python") or "")
        env = data.get("env") if isinstance(data.get("env"), dict) else {}
        return {
            "installed": bool(python) and Path(python).is_file(),
            "python": python,
            "env": {str(key): str(value) for key, value in env.items()},
            "models": [str(item) for item in (data.get("models") or [])],
            "revisions": {str(key): str(value) for key, value in (data.get("revisions") or {}).items()}
            if isinstance(data.get("revisions"), dict)
            else {},
            "enabled": bool(data.get("enabled")),
        }
    except Exception:
        return empty


def _model_installed(name: str, runtime: dict) -> bool:
    return name in (runtime.get("models") or [])


def _data_dir(args: dict) -> str:
    return str(args.get("data_dir") or os.environ.get("PAWMUSIC_STUDIO_DATA") or "")


def _licence_policy(data_dir: str) -> dict:
    """The licence terms the user accepted in the dashboard, read from saved settings.

    A request may not accept a model's licence terms on the user's behalf.
    """
    policy = {"policy": "commercial", "allow_conditional": False, "allow_noncommercial": False, "source": "default"}
    if not data_dir:
        return policy
    try:
        saved = json.loads((Path(data_dir) / "config.json").read_text(encoding="utf-8"))
    except Exception:
        return policy
    licence = saved.get("licence") if isinstance(saved, dict) and isinstance(saved.get("licence"), dict) else {}
    if not licence:
        return policy
    chosen = str(licence.get("policy") or "commercial")
    if chosen in ("commercial", "conditional", "all"):
        policy["policy"] = chosen
    policy["allow_conditional"] = licence.get("allow_conditional") is True
    policy["allow_noncommercial"] = licence.get("allow_noncommercial") is True
    policy["source"] = "saved"
    return policy


def cmd_models(args: dict) -> dict:
    """The engine's own model list, what this computer can run, and what the studio would set up."""
    engine_dir = args.get("engine") or ""
    _engine(engine_dir)
    colab_dir = str(Path(engine_dir) / "colab")
    if colab_dir not in sys.path:
        sys.path.insert(0, colab_dir)
    from engines import midi_models
    from engines.acestep import AceStepEngine
    from engines.base import check_license_policy
    from engines.basic_pitch_engine import BasicPitchEngine

    licence = _licence_policy(_data_dir(args))
    policy = licence["policy"]
    role = str(args.get("role") or "")
    allow_conditional = licence["allow_conditional"]
    allow_noncommercial = licence["allow_noncommercial"]
    adapters = [
        AceStepEngine("acestep-1.5-xl-base"),
        AceStepEngine("acestep-1.5-base"),
        BasicPitchEngine(),
        midi_models.MoonbeamEngine(),
        midi_models.NotaGenEngine(),
        midi_models.AceMusicFlashEngine(),
        midi_models.StableAudioOpenEngine(),
        midi_models.Yue2Engine(),
    ]
    if os.environ.get("PAWMUSIC_ENABLE_TEST_ENGINE") == "1":
        adapters.append(midi_models.StubTestEngine())
    gpu = _gpu_info()
    total = float(gpu["total_gb"])
    data_dir = str(args.get("data_dir") or "")
    runtime = _runtime_state(data_dir) if data_dir else {"installed": False, "python": "", "env": {}, "models": [], "enabled": False}
    catalogue = _catalogue()
    tools = {"git": shutil.which("git") or "", "uv": shutil.which("uv") or ""}
    free_gb = _free_gb(Path(data_dir) / "worker") if data_dir else 0.0
    models = []
    for adapter in adapters:
        spec = adapter.spec.to_dict()
        entry = catalogue.get(spec["name"], {})
        allowed, reason = True, ""
        try:
            check_license_policy(adapter.spec, policy=policy, allow_conditional=allow_conditional, allow_noncommercial=allow_noncommercial)
        except PermissionError as exc:
            allowed, reason = False, str(exc)[:200]
        need = float(spec["default_vram_gb"])
        recipe = entry.get("recipe") if isinstance(entry.get("recipe"), dict) else None
        manual = entry.get("manual") if isinstance(entry.get("manual"), dict) else None
        if entry.get("builtin"):
            setup = "builtin"
        elif recipe:
            setup = "automatic"
        elif manual:
            setup = "manual"
        else:
            setup = "unknown"
        env_name = str((manual or {}).get("env") or (recipe or {}).get("env") or "")
        configured = bool(env_name) and bool(runtime["env"].get(env_name) or os.environ.get(env_name))
        engine_ready = bool(entry.get("engine_ready", True))
        cpu_ok = bool(entry.get("cpu_ok")) or need <= 0
        fits = cpu_ok or (total > 0 and need <= total)
        weights_gb = float(entry.get("weights_gb", 0.0))
        setup_gb = float(entry.get("setup_gb", 0.0))
        models.append(
            {
                **spec,
                "family": str(entry.get("family", "")),
                "title": str(entry.get("title", spec["name"])),
                "summary": str(entry.get("summary", "")),
                "rank": int(entry.get("rank", 0)),
                "setup": setup,
                "recipe_kind": str((recipe or {}).get("kind", "")),
                "env": env_name,
                "command": runtime["env"].get(env_name, "") if env_name else "",
                "configured": configured,
                "engine_ready": engine_ready,
                "weights_gb": weights_gb,
                "setup_gb": setup_gb,
                "need_gb": round(weights_gb + setup_gb, 1),
                "manual_why": str((manual or {}).get("why", "")),
                "manual_steps": [str(step) for step in ((manual or {}).get("steps") or [])],
                "allowed": allowed,
                "reason": reason,
                "fits": fits,
                "tight": (not cpu_ok) and fits and need > total * 0.85,
                "ready": bool(entry.get("builtin")) or configured or (setup == "automatic" and _model_installed(spec["name"], runtime)),
            }
        )
    usable = [
        model
        for model in models
        if model["allowed"] and model["fits"] and model["engine_ready"] and model["ready"] and (not role or role in model["roles"])
    ]
    candidates = [
        model
        for model in models
        if model["allowed"] and model["fits"] and model["engine_ready"] and (not role or role in model["roles"])
    ]
    chosen = max(usable, key=lambda model: model["rank"]) if usable else None
    recommended = None
    if candidates:
        automatic = [model for model in candidates if model["setup"] == "automatic"]
        recommended = max(automatic or candidates, key=lambda model: model["rank"])
    return {
        "gpu": gpu,
        "policy": policy,
        "policy_source": licence["source"],
        "role": role,
        "models": models,
        "chosen": chosen["name"] if chosen else "",
        "recommended": recommended["name"] if recommended else "",
        "recommended_setup": recommended["setup"] if recommended else "",
        "tools": tools,
        "free_gb": free_gb,
        "runtime": runtime,
    }


def _run_step(argv: list, what: str, timeout: int, cwd: str = "") -> None:
    progress(what)
    cp = _run_console(argv, capture_output=True, text=True, errors="replace", timeout=timeout, cwd=cwd or None, check=False)
    if cp.returncode != 0:
        tail = ((cp.stderr or "") + (cp.stdout or ""))[-600:]
        raise BridgeError("job_failed", f"{what} failed (exit {cp.returncode}).", tail)


def _pinned_revision(recipe: dict) -> str:
    """Setup runs third-party code, so it only ever runs a revision the catalogue pinned."""
    revision = str(recipe.get("revision") or "")
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise BridgeError(
            "unpinned_recipe",
            "This model's setup recipe has no pinned revision, so the studio will not run its code. Pin a commit in models.json first.",
        )
    return revision


def _install_python_env(recipe: dict, model: str, engine_dir: str, home: Path, tools: dict) -> dict:
    src = home / "src"
    revision = _pinned_revision(recipe)
    packages = _pinned_packages(recipe)
    uv = tools.get("uv")
    if not uv:
        raise BridgeError("job_failed", "Install uv before setting up this model.")
    git = tools.get("git") or ""
    if _git(src, "rev-parse", "HEAD") != revision:
        if not git:
            raise BridgeError("job_failed", "git is required to download this model.")
        src.mkdir(parents=True, exist_ok=True)
        if not (src / ".git").exists():
            _run_step([git, "init", str(src)], "preparing the runtime folder", 300)
        if _git(src, "remote", "get-url", "origin"):
            _run_step([git, "-C", str(src), "remote", "set-url", "origin", str(recipe["git"])], "pointing at the model repository", 300)
        else:
            _run_step([git, "-C", str(src), "remote", "add", "origin", str(recipe["git"])], "pointing at the model repository", 300)
        _run_step([git, "-C", str(src), "fetch", "--depth", "1", "origin", revision], "downloading the pinned runtime", 1800)
        _run_step([git, "-C", str(src), "checkout", "--detach", "FETCH_HEAD"], "checking out the pinned revision", 300)
    if _git(src, "rev-parse", "HEAD") != revision:
        raise BridgeError("job_failed", "The downloaded runtime is not the pinned revision.")
    _run_step([uv, "sync", "--locked"], "creating the Python environment", 7200, cwd=str(src))
    python = _venv_python(src / ".venv")
    if not Path(python).is_file():
        raise BridgeError("job_failed", "The environment was created without a Python interpreter.")
    if packages:
        # The upstream lock supplies dependencies for the extra audio wheels.
        _run_step(
            [uv, "pip", "install", "--python", python, "--no-deps", "--only-binary", ":all:", *packages],
            "adding the engine's audio libraries",
            1800,
        )
        _run_step([uv, "pip", "check", "--python", python], "checking the model environment", 300)
    verify = recipe.get("verify") if isinstance(recipe.get("verify"), dict) else {}
    if verify.get("engine") == "acestep":
        cache = home.parent.parent / "cache"
        cache.mkdir(parents=True, exist_ok=True)
        probe = home / "load_model.py"
        probe.write_text(
            "import sys\n"
            f"sys.path.insert(0, {str(Path(engine_dir) / 'colab')!r})\n"
            "from engines.acestep import AceStepEngine\n"
            f"engine = AceStepEngine({model!r})\n"
            f"engine.load({str(cache)!r}, device={str(verify.get('device') or 'cpu')!r})\n"
            "engine.unload()\n"
            "print('MODEL_READY')\n",
            encoding="utf-8",
        )
        _run_step([python, "-B", str(probe)], "downloading the weights and loading the model", 7200)
    env = {str(recipe["env"]): python} if recipe.get("env") else {}
    return {"python": python, "env": env, "revision": revision}


def _pinned_packages(recipe: dict) -> list:
    """Accept only plain package names pinned to a numeric release."""
    packages = [str(item) for item in (recipe.get("packages") or [])]
    for package in packages:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*==[0-9]+(?:\.[0-9]+)*", package):
            raise BridgeError(
                "unpinned_recipe",
                f"The package '{package}' has no pinned version (name==version), so the studio will not install it. Pin it in models.json first.",
            )
    return packages


def _install_pip_env(recipe: dict, model: str, engine_dir: str, home: Path, tools: dict) -> dict:
    packages = _pinned_packages(recipe)
    env_dir = home / ".venv"
    python = _venv_python(env_dir)
    if not Path(python).is_file():
        _run_step([sys.executable, "-m", "venv", str(env_dir)], "creating a Python environment", 900)
    _run_step([python, "-m", "pip", "install", "--upgrade", "pip"], "updating pip", 600)
    _run_step([python, "-m", "pip", "install", *packages], "installing " + ", ".join(packages), 3600)
    env = {str(recipe["env"]): python} if recipe.get("env") else {}
    return {"python": "", "env": env}


def cmd_model_install(args: dict) -> dict:
    """Set up one model for the local worker. The studio asks the user before it starts this."""
    engine_dir = str(args.get("engine") or "")
    data_dir = str(args.get("data_dir") or "")
    model = str(args.get("model") or "")
    if not data_dir:
        raise BridgeError("invalid_value", "The studio data folder is unknown.")
    _engine(engine_dir)
    plan = cmd_models({**args, "engine": engine_dir, "data_dir": data_dir})
    entry = next((item for item in plan["models"] if item["name"] == model), None)
    if entry is None or entry["setup"] != "automatic" or not entry["allowed"] or not entry["fits"] or not entry["engine_ready"]:
        raise BridgeError("invalid_value", "That model cannot be set up automatically on this computer.")
    if plan["free_gb"] < entry["need_gb"]:
        raise BridgeError("invalid_value", f"Not enough free disk space: about {entry['need_gb']} GB are needed, {plan['free_gb']} GB are free.")
    recipe = (_catalogue().get(model) or {}).get("recipe") or {}
    home = Path(data_dir) / "worker" / "models" / model
    home.mkdir(parents=True, exist_ok=True)
    tools = {"git": shutil.which("git") or "", "uv": shutil.which("uv") or ""}
    kind = str(recipe.get("kind") or "")
    if kind == "python-env":
        result = _install_python_env(recipe, model, engine_dir, home, tools)
    elif kind == "pip-env":
        result = _install_pip_env(recipe, model, engine_dir, home, tools)
    else:
        raise BridgeError("invalid_value", "This model has no automatic setup.")
    state = _runtime_state(data_dir)
    env = dict(state["env"])
    env.update(result["env"])
    revisions = dict(state.get("revisions") or {})
    if result.get("revision"):
        revisions[model] = result["revision"]
    _write_runtime(
        data_dir,
        {
            "python": result["python"] or state["python"],
            "env": env,
            "models": sorted(set(state["models"]) | {model}),
            "revisions": revisions,
            "enabled": True,
        },
    )
    progress("ready")
    return {
        "model": model,
        "python": result["python"] or state["python"],
        "env": result["env"],
        "revision": result.get("revision", ""),
    }


def cmd_take_recipe(args: dict) -> dict:
    """What a generated stem was made from, ready to be sent again."""
    project, midi_ops = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    song = project.load_song(root)
    track = _get_track(project, song, track_id)
    prov = track.get("provenance") or {}
    if track.get("kind") != "stem" or prov.get("origin") != "remote":
        raise BridgeError("invalid_value", "That track was not generated by a model.")
    source = project.resolve_song_asset(root, track["source"])
    duration = 0.0
    if source.is_file():
        import soundfile as sf

        with sf.SoundFile(str(source)) as handle:
            duration = len(handle) / float(handle.samplerate or 1)
    role = str(prov.get("role") or "generate")
    recipe = {
        "track": track_id,
        "role": role,
        "engine": str(prov.get("engine") or ""),
        "prompt": str(prov.get("prompt") or ""),
        "seed": int(prov.get("seed") or 42),
        "duration": round(duration, 2),
        "license": str(prov.get("license") or ""),
        "commercial_ok": str(prov.get("commercial_ok") or ""),
        "job_id": str(prov.get("job_id") or ""),
    }
    if role == "lego":
        recipe["instrument"] = str(prov.get("instrument") or "")
    if role == "repaint":
        window = prov.get("repaint_window_s") or [0.0, -1.0]
        recipe["start_s"] = float(window[0])
        recipe["end_s"] = float(window[1])
    return {"recipe": recipe, "locked": bool(track.get("locked"))}


def cmd_analyze(args: dict) -> dict:
    """A plain sound report: level, frequency balance, stereo width over time."""
    import math

    import numpy as np
    import soundfile as sf

    project, midi_ops = _engine(args.get("engine") or "")
    path = _resolve_audio(project, midi_ops, args)
    data, samplerate = sf.read(str(path), always_2d=True, dtype="float32")
    frames = data.shape[0]
    if frames == 0:
        raise BridgeError("audio_missing", "That file has no audio.")
    channels = data.shape[1]
    mono = data.mean(axis=1)

    def db(value: float) -> float:
        return round(20.0 * math.log10(max(float(value), 1e-9)), 2)

    peak = float(np.max(np.abs(data)))
    rms = float(np.sqrt(np.mean(np.square(data))))
    peak_at = float(np.argmax(np.max(np.abs(data), axis=1))) / float(samplerate)

    size = 1 << 15
    window = np.hanning(size).astype("float32")
    spectrum = np.zeros(size // 2 + 1, dtype=np.float64)
    step = max(size // 2, 1)
    for start in range(0, max(1, frames - size + 1), step):
        segment = mono[start : start + size]
        if segment.shape[0] < size:
            segment = np.pad(segment, (0, size - segment.shape[0]))
        spectrum += np.abs(np.fft.rfft(segment * window)) ** 2
    freqs = np.fft.rfftfreq(size, 1.0 / samplerate)
    total = float(spectrum.sum()) or 1e-12
    bands = []
    for name, low, high in _BANDS:
        part = float(spectrum[(freqs >= low) & (freqs < high)].sum())
        bands.append({"name": name, "hz": [low, high], "db": round(10.0 * math.log10(max(part / total, 1e-12)), 2)})

    seconds = max(1, min(int(args.get("window_s") or 1), 10))
    span = samplerate * seconds
    loudness: list[float] = []
    width: list[float] = []
    for start in range(0, frames, span):
        segment = data[start : start + span]
        if segment.shape[0] < span // 4:
            continue
        loudness.append(db(float(np.sqrt(np.mean(np.square(segment))))))
        if channels > 1:
            left, right = segment[:, 0], segment[:, 1]
            denom = float(np.sqrt(np.sum(left * left) * np.sum(right * right)))
            corr = float(np.sum(left * right) / denom) if denom > 1e-12 else 1.0
        else:
            corr = 1.0
        width.append(round((1.0 - corr) / 2.0, 3))
    loudest = int(np.argmax(loudness)) if loudness else 0
    if channels > 1:
        left, right = data[:, 0], data[:, 1]
        denom = float(np.sqrt(np.sum(left * left) * np.sum(right * right)))
        correlation = round(float(np.sum(left * right) / denom), 3) if denom > 1e-12 else 1.0
    else:
        correlation = 1.0
    return {
        "name": path.name,
        "seconds": round(frames / float(samplerate), 2),
        "samplerate": int(samplerate),
        "channels": int(channels),
        "peak_dbfs": db(peak),
        "peak_at": round(peak_at, 2),
        "rms_dbfs": db(rms),
        "crest_db": round(db(peak) - db(rms), 2),
        "stereo_correlation": correlation,
        "bands": bands,
        "bands_note": "Each band's db is its share of the whole file's energy (0 dB would be all of it), not a level.",
        "window_s": seconds,
        "loudness": loudness,
        "width": width,
        "loudest_at": round(loudest * seconds, 2),
    }


def _abc_pitch(pitch: int) -> str:
    letter, accidental = _ABC_PITCH[pitch % 12]
    octave = pitch // 12 - 1
    if octave >= 5:
        return accidental + letter.lower() + "'" * (octave - 5)
    return accidental + letter + "," * (4 - octave)


def _notes_to_abc(track_id: str, notes: list, bpm: float, time_signature) -> tuple:
    """Notes in beats to one-voice ABC on a 1/32 grid. Returns (text, quantized)."""
    unit = _ABC_UNIT
    groups: dict[int, list] = {}
    quantized = False
    for row in notes:
        start = float(row.get("start_beat", row.get("beat", 0.0)))
        dur = float(row.get("dur_beat", row.get("dur", unit)))
        if abs(start / unit - round(start / unit)) > 1e-6 or abs(dur / unit - round(dur / unit)) > 1e-6:
            quantized = True
        groups.setdefault(max(0, int(round(start / unit))), []).append(row)
    signature = time_signature if isinstance(time_signature, (list, tuple)) and len(time_signature) == 2 else [4, 4]
    beats_per_bar = float(signature[0]) * 4.0 / float(signature[1])
    bar_units = max(1, int(round(beats_per_bar / unit)))
    tokens: list[str] = []
    pos = 0
    for start in sorted(groups):
        if start > pos:
            tokens.append("z" + str(start - pos))
            pos = start
        rows = groups[start]
        longest = max(float(row.get("dur_beat", row.get("dur", unit))) for row in rows)
        length = max(1, int(round(longest / unit)))
        pitches = sorted({int(row.get("pitch", 60)) for row in rows})
        token = "".join(_abc_pitch(pitch) for pitch in pitches)
        if len(pitches) > 1:
            token = "[" + token + "]"
        tokens.append(token + (str(length) if length != 1 else ""))
        pos = max(pos, start + length)
        if pos % bar_units == 0:
            tokens.append("|")
    lines = ["X:1", "T:" + track_id, "M:%d/%d" % (int(signature[0]), int(signature[1])), "L:1/32", "Q:1/4=%g" % float(bpm), "K:C"]
    for index in range(0, len(tokens), 16):
        lines.append(" ".join(tokens[index : index + 16]))
    return "\n".join(lines) + "\n", quantized


def cmd_abc_read(args: dict) -> dict:
    project, midi_ops = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    song = project.load_song(root)
    track = _get_track(project, song, track_id)
    if track.get("kind") != "midi":
        raise BridgeError("not_midi", "That track is not a MIDI track.")
    source = project.resolve_song_asset(root, track["source"])
    if not source.is_file():
        raise BridgeError("midi_missing", "The track's MIDI file is not on disk.")
    notes = midi_ops.to_json_dict(source).get("notes") or []
    abc, quantized = _notes_to_abc(track_id, notes, float(song["bpm"]), song.get("time_signature", [4, 4]))
    return {"track": track_id, "abc": abc, "notes": len(notes), "quantized": quantized}


def cmd_abc_write(args: dict) -> dict:
    """Replace a track's notes with ABC. Controllers and matching velocities are kept."""
    project, midi_ops = _engine(args.get("engine") or "")
    root = _song(project, args.get("song") or "")
    track_id = _track(args.get("track") or "")
    song = project.load_song(root)
    track = _get_track(project, song, track_id)
    if track.get("kind") != "midi":
        raise BridgeError("not_midi", "That track is not a MIDI track.")
    project.assert_unlocked(root, track_id)
    abc = args.get("abc")
    if not isinstance(abc, str) or not abc.strip() or len(abc) > 200000:
        raise BridgeError("invalid_value", "ABC text is required (up to 200,000 characters).")
    rel = track["source"]
    target = project.resolve_song_asset(root, rel)
    midi_ops.guard_output(target)
    stamp = os.urandom(4).hex()
    scratch = target.parent / f".{target.name}.{stamp}.abc.tmp"
    tmp = target.parent / f".{target.name}.{stamp}.tmp"
    with project.edit_transaction(root, "apply ABC"):
        try:
            midi_ops.abc_to_midi(abc, scratch)
            fresh = midi_ops.to_json_dict(scratch).get("notes") or []
            if not fresh:
                raise BridgeError("invalid_value", "The ABC has no notes.")
            old = midi_ops.to_json_dict(target) if target.is_file() else {}
            velocities = {
                (round(float(row["start_beat"]), 3), int(row["pitch"])): int(row.get("velocity", 88))
                for row in (old.get("notes") or [])
            }
            notes = [
                {
                    "beat": float(row["start_beat"]),
                    "dur": float(row["dur_beat"]),
                    "pitch": int(row["pitch"]),
                    "vel": velocities.get((round(float(row["start_beat"]), 3), int(row["pitch"])), 88),
                    "ch": 0,
                    "track": 0,
                }
                for row in fresh
            ]
            payload = {
                "ticks_per_beat": 960,
                "bpm": float(song["bpm"]),
                "time_signature": song.get("time_signature", [4, 4]),
                "unit": "beats",
                "notes": notes,
                "programs": old.get("programs") or [],
                "cc": old.get("cc") or [],
                "wheel": old.get("wheel") or [],
            }
            midi_ops.from_json(payload, tmp, bpm=float(song["bpm"]), tpb=960)
            instrument = _instrument(midi_ops, track)
            check = midi_ops.validate_midi(tmp, instrument=instrument)
            if not check["valid"]:
                raise BridgeError("invalid_value", "The ABC is not playable on this track: " + str(check["errors"][0])[:200])
            _publish(project, tmp, target)
        except BridgeError:
            tmp.unlink(missing_ok=True)
            raise
        except Exception as exc:
            tmp.unlink(missing_ok=True)
            raise BridgeError("invalid_value", "The ABC could not be read.", _redact(f"{type(exc).__name__}: {exc}")[:200]) from exc
        finally:
            scratch.unlink(missing_ok=True)
    updated = _get_track(project, project.load_song(root), track_id)
    return {
        "track": updated,
        "source": rel,
        "instrument": instrument,
        "validate": check,
        "inspect": midi_ops.inspect_midi(target),
    }


COMMANDS = {
    "doctor": cmd_doctor,
    "worker_info": cmd_worker_info,
    "worker_models": cmd_worker_models,
    "songs": cmd_songs,
    "song": cmd_song,
    "song_revision": cmd_song_revision,
    "tags": cmd_tags,
    "raw": cmd_raw,
    "levels": cmd_levels,
    "render": cmd_render,
    "resolve": cmd_resolve,
    "live_returns": cmd_live_returns,
    "live_same": cmd_live_same,
    "live_print": cmd_live_print,
    "peaks": cmd_peaks,
    "midi": cmd_midi,
    "midi_all": cmd_midi_all,
    "clip_read": cmd_clip_read,
    "clip_parts": cmd_clip_parts,
    "clip_warm": cmd_clip_warm,
    "clip_unprinted": cmd_clip_unprinted,
    "clip_print": cmd_clip_print,
    "clip_listen_print": cmd_clip_listen,
    "clip_edit": cmd_clip_edit,
    "clip_repairs": cmd_clip_repairs,
    "clip_problems": cmd_clip_problems,
    "clip_listen": cmd_clip_listen,
    "clip_words_status": cmd_clip_words_status,
    "clip_words_download": cmd_clip_words_download,
    "clip_words_find": cmd_clip_words_find,
    "note_check_status": cmd_note_check_status,
    "note_check_download": cmd_note_check_download,
    "note_check": cmd_note_check,
    "note_check_listen": cmd_note_check_listen,
    "note_check_audio": cmd_note_check_audio,
    "note_check_apply": cmd_note_check_apply,
    "batch_settings": cmd_batch_settings,
    "batch_report": cmd_batch_report,
    "batch_plan": cmd_batch_plan,
    "batch_run": cmd_batch_run,
    "track_engine": cmd_track_engine,
    "track_print": cmd_track_print,
    "track_fx": cmd_track_fx,
    "track_sends": cmd_track_sends,
    "song_returns": cmd_song_returns,
    "plugins_list": cmd_plugins_list,
    "instruments": cmd_instruments,
    "shelf": cmd_shelf,
    "take_recipe": cmd_take_recipe,
    "analyze": cmd_analyze,
    "abc_read": cmd_abc_read,
    "abc_write": cmd_abc_write,
    "models": cmd_models,
    "model_install": cmd_model_install,
    "track_update": cmd_track_update,
    "track_add": cmd_track_add,
    "track_remove": cmd_track_remove,
    "track_lock": cmd_track_lock,
    "track_automation": cmd_track_automation,
    "midi_write": cmd_midi_write,
    "midi_review": cmd_midi_review,
    "midi_ops": cmd_midi_ops,
    "song_set": cmd_song_set,
    "song_loop": cmd_song_loop,
    "song_master": cmd_song_master,
    "master_reference": cmd_master_reference,
    "master_candidates": cmd_master_candidates,
    "master_ai": cmd_master_ai,
    "sections": cmd_sections,
    "measure": cmd_measure,
    "fx_schema": cmd_fx_schema,
    "fx_presets": cmd_fx_presets,
    "snapshot": cmd_snapshot,
    "snapshots": cmd_snapshots,
    "version_prepare": cmd_version_prepare,
    "comparison": cmd_comparison,
    "version_snapshot_tracks": _versions_bridge("bridge_snapshot"),
    "version_list": _versions_bridge("bridge_list"),
    "version_prepare_pane": _versions_bridge("bridge_prepare"),
    "version_restore_scope": _versions_bridge("bridge_restore"),
    "recover": cmd_recover,
    "export": cmd_export,
    "commands": cmd_commands,
    "command": cmd_command,
    "branch": cmd_branch,
    "checkout": cmd_checkout,
    "restore_snapshot": cmd_restore_snapshot,
    "undo": cmd_undo,
    "redo": cmd_redo,
    "take_back": cmd_take_back,
    "history": cmd_history,
    "notice_ok": cmd_notice_ok,
    "memory_append": cmd_memory_append,
    "render_song": cmd_render_song,
    "storage": cmd_storage,
    "generate": cmd_generate,
    "colab_start": cmd_colab_start,
    "colab_stop": cmd_colab_stop,
}
COMMANDS.update(plugin_kit.commands(globals()))
COMMANDS.update(mix_tools.commands(globals()))
COMMANDS.update(follow_tools.commands(globals()))


_PATH_TOKEN = r"[^\s\"'<>|,;)\]]+"

def _redact(text: str) -> str:
    """Keep tokens, local paths and machine details out of anything the studio shows.

    Covers spaced and relative paths and URLs: a URL keeps its scheme and host so an
    error that names an endpoint stays readable, and its path and query are removed.
    """
    clean = str(text or "")
    clean = re.sub(r"(?i)\b(bearer|basic)\s+\S+", r"\1 [redacted]", clean)
    clean = re.sub(r"(?i)(?<![\w])(?:[\w]+_)*(token|secret|password|passwd|api[_-]?key|authorization|auth)\b(\s*[:=]\s*)\S+", r"\1\2[redacted]", clean)
    clean = re.sub(r"(https?://)([^/\s\"'<>|@]+):([^/\s\"'<>|@]+)@", r"\1\2:[redacted]@", clean)
    clean = re.sub(r"(https?://[^/\s\"'<>|]+)[^\s\"'<>|]*", r"\1[path]", clean)
    clean = re.sub(r"(?<![\w])[A-Za-z]:[\\/](?:" + _PATH_TOKEN + r"(?: (?=" + _PATH_TOKEN + r"[\\/]))?)+", "[path]", clean)
    clean = re.sub(r"\\\\(?:" + _PATH_TOKEN + r"[\\/])*" + _PATH_TOKEN, "[path]", clean)
    clean = re.sub(r"(?<![\w:])/(?:" + _PATH_TOKEN + r"/)+(?:" + _PATH_TOKEN + r")?", "[path]", clean)
    clean = re.sub(r"(?<![\w:/\\])(?!(?:midi|stems|takes|renders)[\\/])(?:[\w.-]+[\\/])+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,5}\b", "[path]", clean)
    return clean


_ENGINE_SAID = re.compile(r"(?:[\w.]*(?:Error|Exception)|[\w.-]+(?: [\w.-]+)*: error): +(.+)")


_ENGINE_ERRORS = (
    ("no rendered stems", "render_missing", "There is no render to work with yet."),
    ("nothing to render", "render_missing", "There is no render to work with yet."),
    ("unknown operation", "unknown_operation", "The engine does not know that operation."),
)


def _tracks_failed(lead: str, failed: dict) -> BridgeError:
    """One error that names every track and why, as far as that can be shown."""
    why = "; ".join(f"{tid} ({_redact(str(reason))[:300]})" for tid, reason in failed.items())
    return BridgeError("job_failed", f"{lead}: {why}")


def _engine_error(exc: Exception) -> BridgeError:
    text = str(exc)
    if type(exc).__name__ == "UnsafeSongRepository":
        return BridgeError("unsafe_song", text)
    lowered = text.lower()
    for marker, code, message in _ENGINE_ERRORS:
        if marker in lowered:
            return BridgeError(code, message, _redact(f"{type(exc).__name__}: {text}")[:300])
    return BridgeError("invalid_value", "The engine rejected a value.", _redact(f"{type(exc).__name__}: {text}")[:300])


def _command_failure(operation: str, stdout: str, stderr: str, secrets: list) -> BridgeError:
    """A failed engine operation: one stable sentence for the user, a redacted tail for the log."""
    tail = (stderr or stdout or "")[-1000:]
    for secret in secrets:
        if secret:
            tail = tail.replace(secret, "[redacted]")
    lines = tail.rstrip().splitlines()
    # Only a line that is plainly the engine's own reason, such as an exception's last one, joins the message.
    said = _ENGINE_SAID.match(lines[-1].strip()) if lines else None
    message = "The engine operation failed: " + _redact(said[1])[:300] if said else "The engine operation failed."
    return BridgeError("command_failed", message, _redact(tail))


# Song edits whose revision before and after is reported, measured inside this one request, so the
# server can tell which revision an edit of the open view moved the song to.
_SONG_WRITES = frozenset({
    "track_engine", "track_fx", "track_sends", "song_returns", "abc_write", "track_update", "track_add", "track_remove",
    "track_lock", "track_automation", "midi_ops", "song_set", "song_loop", "song_master", "sections",
    "restore_snapshot", "checkout", "undo", "redo", "take_back", "tools_edit", "tools_keep", "clip_edit",
})


# Commands that read when called without their value: a read keeps its plain result.
_READ_UNLESS = {"sections": "sections", "track_automation": "automation"}


def _writes(cmd: str, args: dict) -> bool:
    return cmd in _SONG_WRITES and (cmd not in _READ_UNLESS or _READ_UNLESS[cmd] in (args or {}))


def _revision_of(args: dict) -> str | None:
    song = (args or {}).get("song")
    if not song:
        return None
    try:
        _engine(str(args.get("engine") or ""))  # loads the engine, which says what a revision covers
        root = Path(str(song)).resolve()
        return _song_revision(root) if (root / "song.json").is_file() else None
    except (OSError, BridgeError):
        return None


def run(cmd: str, args: dict):
    if cmd not in COMMANDS:
        raise BridgeError("unknown_command", "Unknown command.")
    engine_dir = str((args or {}).get("engine") or "")
    root = Path(engine_dir) if engine_dir else None
    active = root is not None and (root / "Tools" / "paw.py").is_file()
    if active:
        _ENGINE_ACTIVE.append(root)
    try:
        before = _revision_of(args) if _writes(cmd, args) else None
        try:
            result = _run_command(cmd, args)
        except BridgeError as exc:
            if cmd in _SONG_EDITS and exc.code in _NOTHING_CHANGED_CODES:
                exc.message = _says_nothing_changed(exc.message)
            raise
        if before is not None and isinstance(result, dict) and "revision_before" not in result:
            after = _revision_of(args)
            if after is not None:
                result = {**result, "revision_before": before, "revision": after}
        return result
    finally:
        if active:
            _ENGINE_ACTIVE.pop()


# Refusals of a song write that happen before any byte is saved.
_NOTHING_CHANGED_CODES = frozenset({
    "invalid_value", "invalid_name", "unknown_track", "track_locked", "track_exists", "not_midi", "midi_missing",
    "midi_conflict", "midi_timing", "live_payload_outside", "stale_context", "song_busy", "revision_required",
    "changed_since_read", "no_change", "stale_channel", "unknown_proposal",
})

# Commands that read the song, decide and write it back. Each runs whole under the song's write
# lock, so what it read is still what it writes over. Renders, jobs and engine commands are not
# listed: the engine takes the lock itself around each save they make.
_SONG_EDITS = frozenset({
    "track_update", "track_engine", "track_fx", "track_sends", "track_automation", "track_add", "track_remove",
    "track_lock", "midi_write", "midi_ops", "abc_write", "song_set", "song_loop", "song_master", "master_reference",
    "song_returns", "sections", "undo", "redo", "take_back", "checkout", "restore_snapshot", "kit_route", "kit_rollback",
    "tools_edit", "tools_keep", "clip_edit", "tools_settings_save", "tools_settings_change", "tools_settings_delete",
    "version_restore_scope", "note_check_apply",
})
# What a write says about its sender; the commands themselves never see these.
_SENDER = ("read_revision", "require_revision", "writer", "actor")
# These answer a read, and take no lock, when the request leaves out the value to write.
_READ_WITHOUT = {"sections": "sections", "track_automation": "automation", "master_reference": "path"}


def _song_edit(cmd: str, args: dict):
    if cmd not in _SONG_EDITS or (cmd in _READ_WITHOUT and _READ_WITHOUT[cmd] not in args):
        return contextlib.nullcontext()
    project, _ = _engine(args.get("engine") or "")
    edit = getattr(project, "song_edit", None)
    if edit is None:
        return contextlib.nullcontext()
    return edit(_song(project, args.get("song") or ""))


def _open_to_append(path: str) -> int:
    """A descriptor whose every write lands at the end of the file, even while another process appends.

    The Windows C runtime implements O_APPEND as a seek and then a write, so a row the Studio appends
    in between is overwritten. A handle that may only append leaves the position to the file system.
    """
    if os.name != "nt":
        return os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    import ctypes
    import msvcrt
    from ctypes import wintypes

    create = ctypes.WinDLL("kernel32", use_last_error=True).CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    # FILE_APPEND_DATA only; shared for read, write and delete; OPEN_ALWAYS; FILE_ATTRIBUTE_NORMAL.
    handle = create(path, 0x0004, 0x0007, None, 4, 0x0080, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    return msvcrt.open_osfhandle(handle, os.O_WRONLY)


def _stamp_ticket(ticket) -> None:
    """Write a song edit's journal ticket while the song's write lock is still held.

    The Studio or agent server appends the edit's journal row after this reply, when another
    process may already have saved the song again; the ticket's line keeps the row in commit order.
    """
    if not isinstance(ticket, dict):
        return
    path, tid, pid = ticket.get("path"), ticket.get("id"), ticket.get("pid")
    if not (isinstance(path, str) and path.endswith(".jsonl") and isinstance(tid, str) and re.fullmatch(r"[0-9a-f]{16}", tid)
            and isinstance(pid, int) and not isinstance(pid, bool) and pid > 0):
        return
    line = "\n" + json.dumps({"ticket": tid, "pid": pid, "at": int(time.time() * 1000)}, separators=(",", ":")) + "\n"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        fd = _open_to_append(path)
        try:
            os.write(fd, line.encode("utf-8"))
        finally:
            os.close(fd)
    except OSError as exc:
        print(_redact(f"journal ticket not written: {type(exc).__name__}"), file=sys.stderr)


def _note_count(args: dict, root: Path, track_id: str) -> int:
    project, midi_ops = _engine(args.get("engine") or "")
    try:
        track = project.get_track(project.load_song(root), track_id)
        source = project.resolve_song_asset(root, str(track.get("source") or ""))
        if track.get("kind") != "midi" or not source.is_file():
            return 0
        return len(midi_ops.to_json_dict(source)["notes"])
    except (KeyError, ValueError, OSError):
        return 0


def _undo_mark(args: dict, root: Path):
    """Where Undo stands: the song and MIDI, and the newest history step with any sound files it keeps."""
    project, _ = _engine(args.get("engine") or "")
    try:
        revision = _song_revision(root)
    except OSError:
        return None
    try:
        history = json.loads((root / project.HISTORY_DIR / "journal.json").read_text(encoding="utf-8"))
        step = (history["index"], history["states"][history["index"]])
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError):
        step = (None, {})
    return revision, step[1].get("audio") or {}, (step[0], step[1].get("created"))


def _unchanged(before, after) -> bool:
    """Whether a write left Undo with nothing of its own to take back."""
    if before is None or after is None:
        return False
    (was, had, then), (revision, has, now) = before, after
    # The history can also move without this write: it first records what others left unrecorded.
    return was == revision and not (has and (then != now or (had and had != has)))


def _history_of(args: dict):
    """The engine's step history, or None where the engine has none or no song is involved."""
    if not (args or {}).get("song"):
        return None
    try:
        project, _ = _engine(str(args.get("engine") or ""))
    except BridgeError:
        return None
    return getattr(project, "history", None)


def _last_step(history, root: Path) -> int:
    newest = history.last(root)
    return newest["n"] if newest else 0


def _with_steps(history, root: Path, after: int, result: dict) -> dict:
    """What this write added to the history under its writer's name, so it can be offered to take back."""
    if _last_step(history, root) <= after:
        return result
    by = history.actor()
    added = [line for line in history.load(root) if line["n"] > after and history.same_writer(line["by"], by)
             and line["kind"] != "drop"]
    if not added:
        return result
    out = {**result, "steps": [line["n"] for line in added]}
    back = [n for line in added if line["kind"] in ("undo", "redo", "revert") for n in line.get("targets") or []]
    if back:
        out["took_back"] = back
    return out


def _checked_run(cmd: str, args: dict, root, sender: dict):
    """One command, after the revision check its sender asked for. Both run under the song's lock."""
    read, require = sender.get("read_revision"), bool(sender.get("require_revision"))
    writer = str(sender.get("writer") or "")[:80]
    if root is None or (read is None and not require and not writer):
        return COMMANDS[cmd](args)
    project, _ = _engine(args.get("engine") or "")
    try:
        revisions.check(project, root, cmd, args, read, require, writer, lambda name: _note_count(args, root, name))
    except revisions.Refused as refused:
        raise BridgeError(refused.code, refused.message, refused.detail) from refused
    result = COMMANDS[cmd](args)
    wrote = revisions.written(cmd, args, result)
    revisions.remember(project, root, wrote, writer)
    # Every write answers with the stamp it left, for the sender's next one.
    if isinstance(result, dict) and (revisions.parts(cmd, args) or _writes(cmd, args)):
        result = {**result, "revision_now": _song_revision(root)}
    return result


def _note_write(ack, root: Path, before) -> None:
    """Where the song stands before a write, for the sender to ask about if this process ends before it answers."""
    if isinstance(ack, str):
        with contextlib.suppress(OSError):
            Path(ack).write_text(before[0] if before else _song_revision(root), encoding="ascii")


def _note_written(ack) -> None:
    if isinstance(ack, str):
        with contextlib.suppress(OSError):
            os.replace(ack, ack + ".done")


def _run_command(cmd: str, args: dict):
    ticket = args.pop("journal", None) if isinstance(args, dict) else None
    ack = args.pop("ack", None) if isinstance(args, dict) else None
    sender = {key: args.pop(key) for key in _SENDER if key in args} if isinstance(args, dict) else {}
    try:
        history = _history_of(args)
        with history.acting(sender.get("actor")) if history else contextlib.nullcontext():
            with _song_edit(cmd, args) as root:
                moves = cmd in ("undo", "redo", "take_back")
                before = None if root is None or moves else _undo_mark(args, root)
                last = None if root is None or history is None else _last_step(history, root)
                if root is not None:
                    _note_write(ack, root, before)
                try:
                    result = _checked_run(cmd, args, root, sender)
                except Exception as exc:
                    failed = getattr(exc, "failed_tracks", None)
                    if not failed:
                        raise
                    raise _tracks_failed("These tracks could not be rendered", failed) from exc
                if root is not None:
                    _stamp_ticket(ticket)
                    _note_written(ack)
                if before is not None and isinstance(result, dict):
                    result = {**result, "unchanged": _unchanged(before, _undo_mark(args, root))}
                if last is not None and isinstance(result, dict):
                    result = _with_steps(history, root, last, result)
                return result
    except BridgeError:
        raise
    except TimeoutError as exc:
        if type(exc).__name__ == "SongBusyError":
            raise BridgeError("song_busy", "Another edit is still saving this song. Nothing was changed; try again.", _redact(str(exc))[:200]) from exc
        raise BridgeError("helper_failed", "The bridge could not complete that operation.", _redact(f"TimeoutError: {exc}")[:300]) from exc
    except PermissionError as exc:
        if "is locked" in str(exc):
            raise BridgeError("track_locked", "That track is locked; unlock it first.", _redact(str(exc))[:200]) from exc
        raise BridgeError("permission_denied", "The bridge was not allowed to do that.", _redact(f"PermissionError: {exc}")[:200]) from exc
    except FileExistsError as exc:
        if "already exists" in str(exc):
            raise BridgeError("track_exists", "A track with that name already exists.", _redact(str(exc))[:200]) from exc
        raise BridgeError("helper_failed", "The bridge could not complete that operation.", _redact(f"FileExistsError: {exc}")[:200]) from exc
    except FileNotFoundError as exc:
        if type(exc).__name__ == "SetupNeeded":
            raise BridgeError("setup_needed", str(exc)) from exc
        raise BridgeError("helper_failed", "The bridge could not complete that operation.", _redact(f"{type(exc).__name__}: {exc}")[:300]) from exc
    except ModuleNotFoundError as exc:
        raise BridgeError("engine_unavailable", "The engine does not provide that feature.", _redact(f"{type(exc).__name__}: {exc}")[:300]) from exc
    except TypeError as exc:
        raise BridgeError("helper_failed", "The bridge could not complete that operation.", _redact(f"TypeError: {exc}")[:300]) from exc
    except ValueError as exc:
        raise _engine_error(exc) from exc
    except Exception as exc:
        if type(exc).__name__ == "Refused" and type(exc).__module__.endswith("history"):
            raise BridgeError("undo_refused", str(exc)) from exc
        raise BridgeError("helper_failed", "The bridge could not complete that operation.", _redact(f"{type(exc).__name__}: {exc}")[:300]) from exc


def _error(exc: BridgeError) -> dict:
    """Every field of an error is scrubbed: no path, token or raw child output."""
    return {"code": exc.code, "message": _redact(exc.message), "detail": _redact(exc.detail)}


def _safe_id(value):
    """A request id that can go on the wire: never NaN and never Infinity."""
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def _without_sounds(value):
    """The answer without saved plug-in sounds, which can be megabytes and which no page reads.

    Each is still named by its checksum and size, as song.json names it.
    """
    if isinstance(value, dict):
        if value.get("format") == "vstpreset" and "sha256" in value:
            return {key: item for key, item in value.items() if key != "data"}
        return {key: _without_sounds(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_without_sounds(item) for item in value]
    return value


def _encode(payload: dict) -> tuple:
    """One protocol line as strict JSON: no NaN, no Infinity, never a dropped line."""
    payload = _without_sounds(payload)
    try:
        return json.dumps(payload, ensure_ascii=False, allow_nan=False), True
    except (TypeError, ValueError) as exc:
        fallback = {
            "ok": False,
            "error": {
                "code": "non_finite_value",
                "message": "The answer held a value that is not a finite number.",
                "detail": f"{type(exc).__name__}: {exc}"[:200],
            },
        }
        if "id" in payload:
            fallback["id"] = _safe_id(payload["id"])
        try:
            return json.dumps(fallback, ensure_ascii=False, allow_nan=False), False
        except (TypeError, ValueError):
            bare = {"ok": False, "error": {"code": "non_finite_value", "message": "The answer could not be encoded.", "detail": ""}}
            return json.dumps(bare, ensure_ascii=False), False


# Studio reads one answer as one line and holds it whole. A larger one fails its own request only; the
# reader's limit (lib.mjs) is above this, so it never has to end the helper over a size.
ANSWER_LIMIT = 128 * 1024 * 1024


def _answer(payload: dict) -> None:
    line, _ = _encode(payload)
    if len(line) > ANSWER_LIMIT:
        line, _ = _encode({"id": _safe_id(payload.get("id")), "ok": False, "error": {
            "code": "answer_too_large", "message": "This answer is too large for Studio to send.",
            "detail": f"{len(line) // (1024 * 1024)} MB, limit {ANSWER_LIMIT // (1024 * 1024)} MB"}})
    PROTOCOL_OUT.write(line + "\n")
    PROTOCOL_OUT.flush()


def serve() -> int:
    _answer({"ready": True, "pid": os.getpid()})
    retiring = False
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            if isinstance(request_id, float) and not math.isfinite(request_id):
                _answer({"id": None, "ok": False, "error": {"code": "invalid_request", "message": "The request id must be a finite number or a string.", "detail": ""}})
                continue
            retiring = retiring or _updated()
            if retiring:
                # Nothing was run: the caller sends it again to a helper that has the new files.
                _answer({"id": request_id, "ok": False, "error": {"code": "engine_updated", "message": UPDATED, "detail": ""}})
                continue
            data = run(request.get("cmd"), request.get("args") or {})
            retiring = _updated()
            _answer({"id": request_id, "ok": True, "data": data, **({"updated": True} if retiring else {})})
        except BridgeError as exc:
            _answer({"id": request_id, "ok": False, "error": _error(exc)})
        except Exception as exc:
            _answer({"id": request_id, "ok": False, "error": {"code": "helper_failed", "message": "The bridge could not complete that operation.", "detail": _redact(f"{type(exc).__name__}: {exc}")[:300]}})
        except KeyboardInterrupt:
            raise
        except BaseException as exc:
            _answer({"id": request_id, "ok": False, "error": {"code": "helper_failed", "message": "The bridge could not complete that operation.", "detail": _redact(f"{type(exc).__name__}: {exc}")[:300]}})
    return 0


def run_job(request_path: str) -> int:
    request = json.loads(Path(request_path).read_text(encoding="utf-8"))
    result_path = Path(request["result"])
    job_slots.beat(result_path.with_name(result_path.name.removesuffix(".result.json") + ".beat"))
    args = request.get("args") or {}
    turn = (job_slots.render_turn(result_path.parent, str(args.get("song") or ""), str(args.get("tag") or ""), progress)
            if request.get("cmd") == "render_song" else contextlib.nullcontext())
    try:
        with turn:
            payload = {"ok": True, "data": run(request.get("cmd"), args)}
    except BridgeError as exc:
        payload = {"ok": False, "error": _error(exc)}
    except Exception as exc:
        payload = {"ok": False, "error": {"code": "helper_failed", "message": "The bridge could not complete that operation.", "detail": _redact(f"{type(exc).__name__}: {exc}")[:300]}}
    line, encoded = _encode(payload)
    result_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = result_path.with_suffix(".tmp")
    tmp.write_text(line, encoding="utf-8")
    os.replace(tmp, result_path)
    return 0 if encoded and payload["ok"] else 1


def main() -> int:
    argv = sys.argv[1:]
    if "--serve" in argv:
        return serve()
    if len(argv) == 2 and argv[0] == "--job":
        return run_job(argv[1])
    sys.stderr.write("usage: pawmusic_helper.py --serve | --job REQUEST.json\n")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
