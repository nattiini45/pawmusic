"""What the Repair tab and an agent ask about a clip: the repair tools, what is
wrong in the recording, and how a repair sounds. Nothing here changes the song:
a repair is added with the clip's edit call.
"""

from __future__ import annotations

import copy
import hashlib
from pathlib import Path
from typing import Any

import numpy as np

import clip_analysis
import clip_audio
import clip_edit
import project
import repair_find
import repair_steps

S = repair_steps.S
MOST_HEARD_S = 60.0


def catalogue() -> list[dict[str, Any]]:
    """Every repair with its settings, ranges, defaults and one sentence of help."""
    return list(repair_steps.tools().values())


def _opened(song_dir: Path, track_id: str, clip_id: str | None):
    root = Path(song_dir)
    song = project.load_song(root)
    track = clip_edit._track(song, track_id)
    clips = clip_edit._with_ids(track.get("clips"))
    clip = clip_edit._find(clips, clip_id or (clips[0]["id"] if len(clips) == 1 else None))
    return root, track, clip


def problems(song_dir: Path, track_id: str, clip_id: str | None = None, tools: list[str] | None = None) -> dict[str, Any]:
    """What is wrong in the clip's recording as its repairs leave it. Each item
    has the step that would fix it, ready for ``{"op": "repair", "add": step}``."""
    root, track, clip = _opened(song_dir, track_id, clip_id)
    audio = clip_analysis.source_audio(root, track, clip)
    found = repair_find.find(audio, clip, tools, cache_dir=root / ".paw_cache", other=repair_steps.other_in(root))
    return {
        "track": track_id,
        "clip": clip["id"],
        "base": clip_edit.version(track.get("clips")),
        "seconds": round(len(audio) / S, 6),
        "problems": found,
    }


def listen(
    song_dir: Path,
    track_id: str,
    clip_id: str | None,
    hear: str,
    step_id: str | None = None,
    add: dict[str, Any] | None = None,
    start: float | None = None,
    end: float | None = None,
    wait: bool = True,
) -> dict[str, Any]:
    """A stretch of the recording "before", "after" or only what is "removed",
    written under .paw_cache/clips. ``add`` hears a step the clip doesn't hold
    yet. Times are seconds of the recording; by default the clip's trim. With
    `wait` false, {"pending": true} comes back instead of printing a repair."""
    root, track, clip = _opened(song_dir, track_id, clip_id)
    if add is not None:
        clip = copy.deepcopy(clip)
        clip_edit._repair({"op": "repair", "add": add}, clip, project.load_song(root), track_id)
        step_id = clip["repair"][-1]["id"]
    audio = clip_analysis.source_audio(root, track, clip)
    seconds = len(audio) / S
    trim_end = clip.get("trim_end_s")
    a = float(clip.get("trim_start_s", 0.0)) if start is None else max(0.0, float(start))
    b = (seconds if trim_end is None else min(seconds, float(trim_end))) if end is None else min(seconds, float(end))
    b = min(b, a + MOST_HEARD_S)
    if not b > a:
        raise ValueError("Nothing to hear between those times")
    if not wait:
        before, after = repair_steps.heard_steps(clip, step_id)
        needed = before if hear == "before" else after
        if repair_steps.printed(audio, needed, root / ".paw_cache", other=repair_steps.other_in(root)) < len(needed):
            return {"pending": True}
    heard = repair_steps.listen(audio, clip, hear, step_id, cache_dir=root / ".paw_cache", other=repair_steps.other_in(root))
    part = np.ascontiguousarray(heard[int(a * S) : int(round(b * S))], dtype=np.float32)
    name = "listen_" + hashlib.sha256(part.tobytes()).hexdigest()[:24] + ".wav"
    path = root / ".paw_cache" / "clips" / name
    if not path.is_file():
        path.parent.mkdir(parents=True, exist_ok=True)
        clip_audio._write_wav(path, part)
        for old in sorted(path.parent.glob("listen_*.wav"), key=lambda p: p.stat().st_mtime, reverse=True)[24:]:
            old.unlink(missing_ok=True)
    peak = float(np.max(np.abs(part))) if len(part) else 0.0
    return {
        "file": name,
        "from_s": round(a, 6),
        "seconds": round(len(part) / S, 6),
        "peak_dbfs": None if peak == 0.0 else round(20.0 * float(np.log10(peak)), 1),
    }
