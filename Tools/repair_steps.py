"""Repair steps: the one form a person and an agent use, kept on a clip.

A clip holds ``"repair": [{"id": "r1", "tool": "clicks", "v": 1, "on": true,
"params": {...}}]``, applied in order to the track's whole recording before
trim, pitch, time, level and fades. All times are seconds of the recording. The
recording is never written: the sound core prints a repaired copy, the export
and Live both play that copy, and what a step removes is the recording before it
minus the recording after it.

A step that listens to another track (bleed) also holds ``"from": track``.
"""

from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
from typing import Any, Callable

import numpy as np

import repair_audio

S = repair_audio.S
OP = "repair"
FIELDS = ("tool", "params", "on", "from")
MOST_STEPS = 32
# Printed copies kept per song; the oldest go first.
KEPT_PRINTS = 24

Other = Callable[[str], np.ndarray]

_ENGINE: repair_audio.RepairCore | None = None


def engine() -> repair_audio.RepairCore:
    global _ENGINE
    if _ENGINE is None:
        _ENGINE = repair_audio.RepairCore()
    return _ENGINE


def tools(core: repair_audio.RepairCore | None = None) -> dict[str, dict[str, Any]]:
    """Every repair with its settings, ranges and one sentence of help."""
    return {t["tool"]: t for t in (core or engine()).describe()}


def other_in(root: Path) -> Other:
    """The recording of another track of the song, for a step that names it in "from"."""

    def read(track_id: str) -> np.ndarray:
        import daw
        import native_tools
        import project

        track = project.get_track(native_tools.current_song(root), track_id)
        return daw._load_audio_stereo_48k(project.resolve_song_asset(root, track["source"]), Path(root) / ".paw_cache")

    return read


def check(step: dict[str, Any], core: repair_audio.RepairCore | None = None) -> None:
    """Raise ValueError with a plain reason when the engine would refuse this step."""
    core = core or engine()
    known = tools(core)
    if not isinstance(step, dict) or step.get("tool") not in known:
        raise ValueError(f"A repair step names its tool: {', '.join(known)}.")
    params = step.get("params", {})
    if not isinstance(params, dict):
        raise ValueError("A repair step's params are an object of settings by name")
    needs_other = known[step["tool"]]["reference"]
    if needs_other and not (isinstance(step.get("from"), str) and step["from"]):
        raise ValueError(f"'{step['tool']}' needs 'from': the track that is leaking in")
    if not needs_other and "from" in step:
        raise ValueError(f"'{step['tool']}' takes no other track")
    if "on" in step and not isinstance(step["on"], bool):
        raise ValueError("'on' is true or false")
    learn = params.get("learn")
    if learn is not None and not (isinstance(learn, list) and len(learn) == 2 and all(type(v) in (int, float) for v in learn) and 0 <= learn[0] < learn[1]):
        raise ValueError("'learn' is the stretch to learn from, [from, to] in seconds of the recording")
    silence = np.zeros((16, 2), dtype=np.float32)
    core.find({"tool": step["tool"], "params": params}, silence, silence if needs_other else None)


def apply_op(op: dict[str, Any], clip: dict[str, Any], core: repair_audio.RepairCore | None = None) -> None:
    """One ``{"op": "repair", "clip": ..., ...}`` step of a clip edit, in place.

    ``add`` a step, ``set`` fields of the step ``id`` (params are merged; a
    null removes one), ``remove`` it, or move it to position ``to``.
    """
    steps = copy.deepcopy(clip.get("repair") or [])
    extra = set(op) - {"op", "clip", "add", "id", "set", "remove", "to"}
    if extra:
        raise ValueError(f"A repair op takes add, or id with set, remove or to (not {', '.join(sorted(extra))})")
    if "add" in op:
        if "id" in op or not isinstance(op["add"], dict) or set(op["add"]) - set(FIELDS):
            raise ValueError(f"add takes {', '.join(FIELDS)}")
        if len(steps) >= MOST_STEPS:
            raise ValueError(f"A clip holds up to {MOST_STEPS} repair steps")
        used = {s["id"] for s in steps}
        n = 1
        while f"r{n}" in used:
            n += 1
        step = {"id": f"r{n}", "v": 1, "on": True, "params": {}, **copy.deepcopy(op["add"])}
        check(step, core)
        steps.append(step)
    else:
        found = [i for i, s in enumerate(steps) if s["id"] == op.get("id")]
        if not found:
            have = ", ".join(s["id"] for s in steps) or "none"
            raise ValueError(f"'id' names one of this clip's repair steps: {have}")
        index = found[0]
        if op.get("remove"):
            del steps[index]
        elif "set" in op:
            change = op["set"]
            if not isinstance(change, dict) or set(change) - {"params", "on", "from"}:
                raise ValueError("set takes params, on, from")
            step = steps[index]
            for key, value in change.items():
                if key == "params":
                    if not isinstance(value, dict):
                        raise ValueError("params is an object of settings by name")
                    params = dict(step.get("params") or {})
                    for name, setting in value.items():
                        if setting is None:
                            params.pop(name, None)
                        else:
                            params[name] = setting
                    step["params"] = params
                else:
                    step[key] = value
            check(step, core)
        elif "to" in op:
            to = op["to"]
            if isinstance(to, bool) or not isinstance(to, int) or not 0 <= to < len(steps):
                raise ValueError(f"'to' is a position from 0 to {len(steps) - 1}")
            steps.insert(to, steps.pop(index))
        else:
            raise ValueError("Say what to do with the step: set, remove or to")
    if steps:
        clip[OP] = steps
    else:
        clip.pop(OP, None)


def active(clip: dict[str, Any] | None) -> list[dict[str, Any]]:
    return [s for s in (clip or {}).get(OP) or [] if s.get("on", True)]


def _digest(*parts: Any) -> str:
    h = hashlib.sha256()
    for part in parts:
        h.update(part if isinstance(part, (bytes, memoryview)) else json.dumps(part, sort_keys=True).encode("utf-8"))
        h.update(b"\0")
    return h.hexdigest()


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


def run(
    audio: np.ndarray,
    steps: list[dict[str, Any]],
    cache_dir: Path | None = None,
    core: repair_audio.RepairCore | None = None,
    other: Other | None = None,
) -> np.ndarray:
    """`audio` (frames, 2) after every step, each step printed once and then reread."""
    import daw

    core = core or engine()
    out = np.ascontiguousarray(audio, dtype=np.float32)
    for spec, reference, path in _chain(core, out, steps, cache_dir, other):
        if path and path.is_file():
            found = daw._read_cache(path)  # a damaged print is made again below
            if found is not None and found.shape == out.shape:
                out = found
                continue
        out, _report = core.run(spec, out, reference)
        if path:
            daw._write_wav_atomic(path, out, cache=True)
            _prune(path.parent)
    return out


def _chain(core: repair_audio.RepairCore, audio: np.ndarray, steps: list[dict[str, Any]], cache_dir: Path | None, other: Other | None):
    """Each step as the engine takes it, the recording it listens to and where its print belongs."""
    folder = None if cache_dir is None else Path(cache_dir) / "repair"
    key = _digest(core.sha256, audio.tobytes()) if folder and steps else ""
    for step in steps:
        spec = {"tool": step["tool"], "params": step.get("params") or {}}
        reference = None
        if "from" in step:
            if other is None:
                raise ValueError(f"'{step['tool']}' needs the recording of track '{step['from']}'")
            reference = np.ascontiguousarray(other(step["from"]), dtype=np.float32)
        path = None
        if folder:
            key = _digest(key, spec, b"" if reference is None else reference.tobytes())
            path = folder / f"rp_{key[:24]}.wav"
        yield spec, reference, path


def printed(
    audio: np.ndarray,
    steps: list[dict[str, Any]],
    cache_dir: Path,
    core: repair_audio.RepairCore | None = None,
    other: Other | None = None,
) -> int:
    """How many of the leading `steps` are already printed, without printing any."""
    done = 0
    for _spec, _reference, path in _chain(core or engine(), np.ascontiguousarray(audio, dtype=np.float32), steps, cache_dir, other):
        if not path.is_file():
            break
        done += 1
    return done


def source(
    audio: np.ndarray,
    clip: dict[str, Any],
    cache_dir: Path | None = None,
    core: repair_audio.RepairCore | None = None,
    other: Other | None = None,
) -> np.ndarray:
    """The recording a clip plays: `audio` itself when it has no repairs."""
    steps = active(clip)
    return run(audio, steps, cache_dir, core, other) if steps else audio


def listen(
    audio: np.ndarray,
    clip: dict[str, Any],
    hear: str,
    step_id: str | None = None,
    cache_dir: Path | None = None,
    core: repair_audio.RepairCore | None = None,
    other: Other | None = None,
) -> np.ndarray:
    """"before", "after" or "removed", for all of a clip's repairs or for one step.

    With `step_id`, "before" is the recording as that step receives it, and
    "removed" is only what that step takes away. A step that is switched off can
    be heard this way before it is switched on.
    """
    if hear not in ("before", "after", "removed"):
        raise ValueError("hear is before, after or removed")
    before_steps, after_steps = heard_steps(clip, step_id)
    before = run(audio, before_steps, cache_dir, core, other)
    if hear == "before":
        return before
    after = run(audio, after_steps, cache_dir, core, other)
    return after if hear == "after" else before - after


def heard_steps(clip: dict[str, Any], step_id: str | None = None) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """The steps applied to hear "before" and "after": all of them, or up to one."""
    steps = active(clip)
    before_steps: list[dict[str, Any]] = []
    after_steps = steps
    if step_id is not None:
        every = clip.get(OP) or []
        place = next((i for i, s in enumerate(every) if s["id"] == step_id), None)
        if place is None:
            raise ValueError(f"This clip has no repair step '{step_id}'")
        before_steps = [s for s in every[:place] if s.get("on", True)]
        after_steps = before_steps + [every[place]]
    return before_steps, after_steps
