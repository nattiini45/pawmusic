"""Do the same work to many sound files, without a song.

A job names a folder, what to do to each file (repair steps, then a saved
channel, then a level target) and how to write the results. New files go to
another folder and nothing in the source folder is written. The report there
lists every file of the set; it is "ok" only when each one was processed and
its result is on disk as it was written. A run can stop after any number of
files and the next one carries on.

With "together", the files are microphones of one take: they share every
detector and get one level change, so their balance and timing stay."""

from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import tempfile
import zlib
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
from scipy import signal

import core_host
import finishing
import repair_steps
import resampling

S = core_host.RATE
REPORT = "batch-report.json"
SOUND = (".wav", ".flac", ".aif", ".aiff", ".ogg", ".mp3", ".m4a")
CONTAINERS = {"wav": ("WAV", ".wav"), "flac": ("FLAC", ".flac"), "aiff": ("AIFF", ".aiff")}
DEPTHS = {16: "PCM_16", 24: "PCM_24", "float": "FLOAT"}
MOST_FILES = 2000
FIELDS = ("folder", "files", "out", "repairs", "stages", "target", "together", "name", "format", "bits", "bpm", "tail_s", "without_keys")


# ---- saved settings ---------------------------------------------------------


def _saved(folders: list) -> list[dict[str, Any]]:
    found = []
    for folder in folders:
        for path in sorted(Path(folder).glob("s*.json")):
            try:
                record = json.loads(path.read_text(encoding="utf-8"))
                stages = record["stages"]
                if record["format"] != 1 or record["what"] not in ("channel", "tool") or not stages:
                    continue
                if not all(isinstance(s, dict) and str(s.get("fx", "")).startswith("paw:") for s in stages):
                    continue
            except (OSError, ValueError, KeyError, TypeError):
                continue
            found.append(record)
    return found


def list_settings(folders: list) -> list[dict[str, Any]]:
    """The saved channel and tool settings a job can name, with the keys each listens to."""
    return [
        {"id": r.get("id"), "name": r.get("name"), "what": r["what"], "folder": r.get("folder", ""), "needs": needed_keys(r["stages"])}
        for r in _saved(folders)
    ]


def song_folders(song_dir: str | Path) -> list[dict[str, Any]]:
    """The folders the song's recordings stand in, so one can be picked without typing."""
    import project

    root = Path(song_dir).resolve()
    found = {}
    named = [name for track in project.load_song(root)["tracks"].values() for name in (track.get("source"), *project.own_sources(track))]
    for name in named:
        if not name:
            continue
        folder = project.resolve_song_asset(root, name).parent
        if folder not in found and folder.is_dir():
            found[folder] = sum(1 for p in folder.iterdir() if p.is_file() and p.suffix.lower() in SOUND and not p.name.startswith("."))
    return [{"path": str(f), "name": f.relative_to(root).as_posix(), "files": n} for f, n in sorted(found.items()) if n]


def load_setting(folders: list, wanted: str) -> dict[str, Any]:
    """The saved channel or tool setting with this id or name, from these folders."""
    found = _saved(folders)
    hits = [r for r in found if r.get("id") == wanted] or [r for r in found if str(r.get("name", "")).casefold() == wanted.casefold()]
    if not hits:
        names = ", ".join(sorted({str(r.get("name")) for r in found})) or "none"
        raise ValueError(f"There is no saved setting '{wanted}'. Saved: {names}.")
    if len(hits) > 1:
        raise ValueError(f"Several saved settings are called '{wanted}'; name one by id: {', '.join(r['id'] for r in hits)}.")
    return hits[0]


def _keys(stage: dict):
    """(holder of a key, key) of a stage: its own and those of its bands."""
    holders = [stage] + [item for items in (stage.get("params") or {}).values() if isinstance(items, list) for item in items if isinstance(item, dict)]
    for holder in holders:
        if isinstance(holder.get("key"), dict):
            yield holder, holder["key"]


def needed_keys(stages: list) -> list[str]:
    """The tracks and returns these settings listen to; a folder of files has none of them."""
    out: list[str] = []
    for stage in stages:
        for _, key in _keys(stage):
            for source in key.get("from") if isinstance(key.get("from"), list) else [key]:
                name = source.get("track") or source.get("return")
                if name and name not in out:
                    out.append(name)
    return out


def _without_keys(stages: list) -> list:
    out = copy.deepcopy(stages)
    for stage in out:
        for holder, _ in list(_keys(stage)):
            del holder["key"]
    return out


# ---- the job ----------------------------------------------------------------


def _number(value: Any, name: str, low: float, high: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= value <= high:
        raise ValueError(f"'{name}' is a number from {low:g} to {high:g}")
    return float(value)


def clean(job: dict) -> dict[str, Any]:
    """The job with every field filled in and checked."""
    if not isinstance(job, dict) or set(job) - set(FIELDS):
        raise ValueError(f"A batch job takes {', '.join(FIELDS)}")
    folder = Path(str(job.get("folder") or ""))
    if not job.get("folder") or not folder.is_absolute() or not folder.is_dir():
        raise ValueError("'folder' is the full path of a folder of sound files")
    out = Path(str(job.get("out") or folder / "processed"))
    if not out.is_absolute():
        raise ValueError("'out' is the full path of the folder for the new files")
    if out.resolve() == folder.resolve():
        raise ValueError("The new files go into another folder; the originals are never written over")
    files = job.get("files")
    if files is not None:
        if not isinstance(files, list) or not files or not all(isinstance(f, str) and f == Path(f).name and f for f in files):
            raise ValueError("'files' is a list of file names in that folder")
        files = list(dict.fromkeys(files))

    repairs = copy.deepcopy(job.get("repairs") or [])
    if not isinstance(repairs, list):
        raise ValueError("'repairs' is a list of {tool, params}")
    for step in repairs:
        if not isinstance(step, dict) or set(step) - {"tool", "params", "from"}:
            raise ValueError("A repair here is {tool, params} and, for bleed, from: the file name of the leaking microphone")
        step.setdefault("params", {})
        repair_steps.check(step)
        if "from" in step and (step["from"] != Path(step["from"]).name or not (folder / step["from"]).is_file()):
            raise ValueError(f"'from' is a file in the same folder; there is no '{step['from']}'")

    stages = copy.deepcopy(job.get("stages") or [])
    if not isinstance(stages, list) or not all(isinstance(s, dict) and str(s.get("fx", "")).startswith("paw:") for s in stages):
        raise ValueError("A batch runs the built-in tools: each stage's fx starts with 'paw:'")
    for n, stage in enumerate(stages):
        stage.setdefault("id", f"t{n + 1}")
    keys = needed_keys(stages)
    if keys and not job.get("without_keys"):
        raise ValueError(f"This setting listens to {', '.join(keys)}, which a folder of files does not have. Set without_keys to run it without.")
    if keys:
        stages = _without_keys(stages)

    target = job.get("target")
    if target is not None:
        if not isinstance(target, dict) or set(target) - {"mode", "value", "ceiling_db"}:
            raise ValueError("'target' takes mode (loudness or peak), value and ceiling_db")
        mode = target.get("mode", "loudness")
        if mode not in ("loudness", "peak"):
            raise ValueError("target mode is loudness or peak")
        low, high = (-36.0, -5.0) if mode == "loudness" else (-60.0, 0.0)
        target = {"mode": mode, "value": _number(target.get("value"), "target value", low, high),
                  "ceiling_db": _number(target.get("ceiling_db", -1.0), "ceiling_db", -24.0, 0.0)}

    name = str(job.get("name") or "{name}")
    try:
        probe = name.format(name="a", n="1", ext="wav")
    except (KeyError, IndexError, ValueError):
        raise ValueError("'name' may use {name}, {n} and {ext}") from None
    if not probe or any(c in probe for c in '/\\:*?"<>|\0') or probe.startswith("."):
        raise ValueError("'name' is a file name without folders or special characters")
    kind = job.get("format") or "same"
    if kind not in ("same", *CONTAINERS):
        raise ValueError(f"'format' is same, {', '.join(CONTAINERS)}")
    bits = job.get("bits") or "same"
    if bits not in ("same", *DEPTHS):
        raise ValueError("'bits' is same, 16, 24 or float")
    if bits == "float" and kind == "flac":
        raise ValueError("FLAC holds no floating point; choose 24 bits or WAV")
    return {
        "folder": str(folder), "files": files, "out": str(out), "repairs": repairs, "stages": stages, "target": target,
        "together": bool(job.get("together")), "name": name, "format": kind, "bits": bits,
        "bpm": _number(job.get("bpm", 120), "bpm", 20, 400), "tail_s": _number(job.get("tail_s", 0), "tail_s", 0, 60),
    }


def _job_sha(job: dict) -> str:
    """What the results depend on. The list of files is not part of it: it may grow."""
    return hashlib.sha256(json.dumps({k: v for k, v in job.items() if k != "files"}, sort_keys=True).encode("utf-8")).hexdigest()


def _file_sha(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def report(out: str | Path) -> dict[str, Any] | None:
    path = Path(out) / REPORT
    if not path.is_file():
        return None
    found = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(found, dict) or found.get("format") != 1:
        raise ValueError("The report in that folder was not written by this version")
    return found


def _set(job: dict, before: dict | None) -> list[str]:
    """Every file the job is about: those named or found now, and those a report already lists."""
    folder = Path(job["folder"])
    if job["files"] is not None:
        now = job["files"]
    else:
        now = sorted(p.name for p in folder.iterdir() if p.is_file() and p.suffix.lower() in SOUND and not p.name.startswith("."))
    names = list(dict.fromkeys([e["file"] for e in (before or {}).get("files", [])] + now))
    if not names:
        raise ValueError("There is no sound file in that folder")
    if len(names) > MOST_FILES:
        raise ValueError(f"A batch holds up to {MOST_FILES} files")
    return names


def _output(job: dict, file: str, number: int, count: int) -> str:
    source = Path(file)
    ext = source.suffix.lower().lstrip(".")
    kind = job["format"]
    if kind == "same":
        kind = {"wav": "wav", "flac": "flac", "aif": "aiff", "aiff": "aiff"}.get(ext, "wav")
    return job["name"].format(name=source.stem, n=str(number).zfill(len(str(count))), ext=ext) + CONTAINERS[kind][1]


def _entries(job: dict, before: dict | None) -> list[dict[str, Any]]:
    names = _set(job, before)
    known = {e["file"]: e for e in (before or {}).get("files", [])}
    entries = []
    for n, file in enumerate(names, 1):
        old = known.get(file)
        entries.append(dict(old) if old else {"file": file, "output": _output(job, file, n, len(names)), "status": "waiting"})
    taken: dict[str, str] = {}
    for entry in entries:
        other = taken.setdefault(entry["output"].casefold(), entry["file"])
        if other != entry["file"]:
            raise ValueError(f"'{other}' and '{entry['file']}' would both be written as {entry['output']}; use {{n}} or {{ext}} in 'name'")
    return entries


def _still_done(job: dict, entry: dict) -> bool:
    if entry["status"] != "done":
        return False
    result = Path(job["out"]) / entry["output"]
    if not result.is_file() or _file_sha(result) != entry["output_sha256"]:
        return False
    source = Path(job["folder"]) / entry["file"]
    return not source.is_file() or _file_sha(source) == entry["input_sha256"]


def _summary(job: dict, entries: list, sha: str, group: list | None = None) -> dict[str, Any]:
    count = {s: sum(1 for e in entries if e["status"] == s) for s in ("done", "failed", "waiting")}
    return {
        "format": 1, "job_sha256": sha, "job": job, "files": entries, **count, **({"group": group} if group else {}),
        "complete": count["waiting"] == 0, "ok": count["done"] == len(entries),
    }


def _save(job: dict, data: dict) -> None:
    out = Path(job["out"])
    handle, temp = tempfile.mkstemp(suffix=".tmp", dir=out)
    with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, indent=1, ensure_ascii=False, allow_nan=False)
    os.replace(temp, out / REPORT)


def _open(job: dict) -> tuple[dict | None, str]:
    sha = _job_sha(job)
    before = report(job["out"])
    if before and before.get("job_sha256") != sha:
        raise ValueError("That folder holds the results of a different job. Choose another folder for these.")
    return before, sha


def plan(job: dict) -> dict[str, Any]:
    """What a run would do, without writing anything."""
    job = clean(job)
    before, sha = _open(job)
    entries = _entries(job, before)
    for entry in entries:
        if _still_done(job, entry):
            continue
        entry.pop("reason", None)
        entry["status"] = "waiting"
        result = Path(job["out"]) / entry["output"]
        if result.exists():
            entry.update(status="failed", reason="A file with that name is already in the folder and is not overwritten.")
        elif not (Path(job["folder"]) / entry["file"]).is_file():
            entry.update(status="failed", reason="The file is not in the folder.")
    return _summary(job, entries, sha)


# ---- audio ------------------------------------------------------------------


def _read(path: Path) -> tuple[np.ndarray, int, str]:
    """(frames, channels) float32 at the file's own rate, the rate and the sample format."""
    if path.suffix.lower() == ".m4a":
        with tempfile.TemporaryDirectory() as temp:
            resampling.decode_48k(path, Path(temp) / "a.wav")
            x, rate = sf.read(str(Path(temp) / "a.wav"), always_2d=True, dtype="float32")
            subtype = "PCM_24"
    else:
        try:
            with sf.SoundFile(str(path)) as f:
                rate, subtype = f.samplerate, f.subtype
                x = f.read(always_2d=True, dtype="float32")
        except sf.LibsndfileError:
            raise ValueError("It could not be read as sound.") from None
    if not len(x):
        raise ValueError("It holds no sound.")
    if x.shape[1] > 2:
        raise ValueError(f"It has {x.shape[1]} channels; mono and stereo files are processed.")
    if not np.isfinite(x).all():
        raise ValueError("It holds a bad number.")
    return x, rate, subtype


def _stereo48(x: np.ndarray, rate: int, tail: float) -> np.ndarray:
    if rate != S:
        # Carry the file on past both ends by point reflection while converting, so the
        # conversion makes no step there that a repair would take for a fault.
        up, down, _ = resampling.design(rate)
        edge = down * -(-min(1024, len(x) - 1) // down)
        edge = min(edge, (len(x) - 1) // down * down)
        wide = np.pad(x, ((edge, edge), (0, 0)), mode="reflect", reflect_type="odd")
        start = edge // down * up
        y = resampling.to_48k(wide, rate)[start : start - (-len(x) * up // down)]
    else:
        y = x
    y = np.asarray(y, dtype=np.float32)
    y = np.repeat(y, 2, axis=1) if y.shape[1] == 1 else y
    return np.ascontiguousarray(np.pad(y, ((0, int(round(tail * S))), (0, 0))))


def _back(x48: np.ndarray, rate: int, frames: int) -> np.ndarray:
    """48 kHz audio at `rate` again, `frames` long, through the same filter as the way in."""
    if rate == S:
        return x48[:frames]
    up, down, h = resampling.design(rate)
    y = signal.resample_poly(x48.astype(np.float64), down, up, axis=0, window=h)
    return np.pad(y, ((0, max(0, frames - len(y))), (0, 0)))[:frames].astype(np.float32)


def _tools(job: dict, sources: dict[str, np.ndarray]) -> dict[str, np.ndarray]:
    """The saved channel over each file; with several, as one mix that shares its detectors."""
    stages = job["stages"]
    if not stages:
        return sources
    core = core_host.Core()
    linkable = {tool["kind"] for tool in core.describe()["tools"] if tool.get("key")}
    tracks, inputs = {}, {}
    for n, (file, audio) in enumerate(sources.items()):
        chain = copy.deepcopy(stages)
        if len(sources) > 1:
            for stage in chain:
                stage["auto_level"] = False
                if stage["fx"] in linkable:
                    stage["link"] = f"together-{stage['id']}"
        tracks[f"f{n}"] = {"fx": chain}
        inputs[("track", f"f{n}")] = audio
    frames = max(len(a) for a in sources.values())
    out, _ = core_host.render({"bpm": job["bpm"], "tracks": tracks}, inputs, 0, frames, kinds=("post",), core=core)
    return {file: np.ascontiguousarray(out[("post", f"f{n}")][: len(audio)]) for n, (file, audio) in enumerate(sources.items())}


def _level(job: dict, audio: dict[str, np.ndarray], offset: float) -> tuple[dict[str, np.ndarray], float, bool, str | None]:
    """(audio, gain in dB, whether the limiter ran, note). `offset` is what the
    loudness of a mono file reads higher when it is measured as two channels."""
    target = job["target"]
    if target is None:
        return audio, 0.0, False, None
    value = target["value"] + (offset if target["mode"] == "loudness" else 0.0)
    if len(audio) == 1:
        (file, x), = audio.items()
        if target["mode"] == "loudness" and value > -5.0:
            raise ValueError(f"A mono file can be brought to at most {-5.0 - offset:.0f} LUFS.")
        out, told = finishing.set_level(x, value, target["mode"], target["ceiling_db"])
        return {file: out}, told["gain_db"], told["limited"], told.get("note")
    frames = max(len(a) for a in audio.values())
    mix = sum(np.pad(a.astype(np.float64), ((0, frames - len(a)), (0, 0))) for a in audio.values()).astype(np.float32)
    peak = max(finishing.true_peak(a) for a in audio.values())
    now = finishing.loudness(mix) if target["mode"] == "loudness" else peak
    if not math.isfinite(now):
        return audio, 0.0, False, "The files are silent, so there is no level to move."
    gain = value - now
    note = None
    if target["mode"] == "loudness" and peak + gain > target["ceiling_db"]:
        gain = target["ceiling_db"] - peak
        note = "Held below the target so no peak passes the ceiling; a limiter would have changed the balance between the files."
    return {f: (a.astype(np.float64) * 10 ** (gain / 20)).astype(np.float32) for f, a in audio.items()}, gain, False, note


def _db(value: float) -> float | None:
    return None if not math.isfinite(value) else round(float(value), 2)


def _measured(x48: np.ndarray, offset: float) -> dict[str, float | None]:
    return {"lufs": _db(finishing.loudness(x48) - offset), "true_peak_dbtp": _db(finishing.true_peak(x48))}


def _process(job: dict, files: list[str]) -> dict[str, dict]:
    """The results of these files, processed as one, before they are written."""
    folder = Path(job["folder"])
    loaded = {file: _read(folder / file) for file in files}
    if len(files) > 1 and len({rate for _, rate, _ in loaded.values()}) > 1:
        raise ValueError("Files processed together have one sample rate.")
    started = {file: _stereo48(x, rate, job["tail_s"]) for file, (x, rate, _) in loaded.items()}

    repaired = started
    if job["repairs"]:
        def other(name: str) -> np.ndarray:
            x, rate, _ = _read(folder / name)
            return _stereo48(x, rate, job["tail_s"])

        repaired = {}
        for file, audio in started.items():
            # A microphone is not cleaned of its own sound.
            steps = [s for s in job["repairs"] if s.get("from") != file]

            def matched(name: str, frames: int = len(audio)) -> np.ndarray:
                found = other(name)[:frames]
                return np.pad(found, ((0, frames - len(found)), (0, 0)))

            repaired[file] = repair_steps.run(audio, steps, core=repair_steps.engine(), other=matched)

    processed = _tools(job, repaired)
    mono = all(x.shape[1] == 1 for x, _, _ in loaded.values()) and all(np.array_equal(a[:, 0], a[:, 1]) for a in processed.values())
    offset = 10 * math.log10(2) if mono else 0.0
    levelled, gain, limited, note = _level(job, processed, offset)

    results: dict[str, dict] = {}
    for file, (x, rate, subtype) in loaded.items():
        frames = len(x) + int(round(job["tail_s"] * rate))
        source = np.pad(x, ((0, frames - len(x)), (0, 0)))
        if not job["stages"] and not limited:
            # Only repairs and a level change: move the change alone to the file's rate, so
            # what no repair touched stays the file's own samples.
            change = repaired[file] - started[file]
            y = source.astype(np.float64)
            if np.any(change):
                y = y + _back(change, rate, frames)[:, : x.shape[1]]
            y = (y * 10 ** (gain / 20)).astype(np.float32) if gain else y.astype(np.float32)
        else:
            y = _back(levelled[file], rate, frames)
            if x.shape[1] == 1 and np.array_equal(y[:, 0], y[:, 1]):
                y = y[:, :1]
        notes = [note] if note else []
        if job["together"] and job["stages"]:
            notes.append("Processed with the others: shared detectors, automatic output level off.")
        results[file] = {
            "audio": y, "rate": rate, "subtype": subtype, "notes": notes,
            "before": _measured(started[file], 10 * math.log10(2) if x.shape[1] == 1 else 0.0), "after": _measured(levelled[file], offset), "gain_db": round(float(gain), 2), "limited": limited,
        }
    return results


def _fit(job: dict, results: dict[str, dict]) -> None:
    """Lower results whose peaks pass full scale, when the files to write can't hold them,
    all of a group by the same amount."""
    over = max(float(np.abs(r["audio"]).max()) for r in results.values())
    if over <= 1.0 or all(_depth(job, r["subtype"]) == "float" for r in results.values()):
        return
    gain = 0.989 / over
    for r in results.values():
        r["audio"] = (r["audio"].astype(np.float64) * gain).astype(np.float32)
        r["gain_db"] = round(r["gain_db"] + 20 * math.log10(gain), 2)
        r["notes"].append(f"Lowered by {-20 * math.log10(gain):.1f} dB so no peak is cut off.")
        for key in r["after"]:
            if r["after"][key] is not None:
                r["after"][key] = round(r["after"][key] + 20 * math.log10(gain), 2)


def _depth(job: dict, subtype: str):
    if job["bits"] != "same":
        return job["bits"]
    return {"PCM_U8": 16, "PCM_S8": 16, "PCM_16": 16, "FLOAT": "float", "DOUBLE": "float"}.get(subtype, 24)


def _write(path: Path, audio: np.ndarray, rate: int, depth, seed: int) -> None:
    """A new file; never one that is already there. Steps of the depth are kept
    exactly, everything else gets triangular dither."""
    container = next(c for c, ext in CONTAINERS.values() if ext == path.suffix)
    if depth == "float" and container == "FLAC":
        depth = 24
    data = audio
    if depth != "float":
        scale = 1 << (depth - 1)
        value = audio.astype(np.float64) * scale
        step = np.round(value)
        rng = np.random.default_rng(seed)
        dithered = np.floor(value + rng.random(value.shape) - rng.random(value.shape) + 0.5)
        step = np.where(np.abs(value - step) < 0.01, step, dithered)
        step = np.clip(step, -scale, scale - 1)
        data = step.astype(np.int16) if depth == 16 else (step.astype(np.int32) << 8)
    handle, temp = tempfile.mkstemp(suffix=".part", dir=path.parent)
    os.close(handle)
    try:
        sf.write(temp, data, rate, subtype=DEPTHS[depth], format=container)
        with open(path, "xb"):
            pass
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


# ---- running ----------------------------------------------------------------


def run(job: dict, limit: int | None = None) -> dict[str, Any]:
    """Process up to `limit` of the files still to do (all of them when None; files
    processed together are never split) and return the report."""
    job = clean(job)
    before, sha = _open(job)
    entries = _entries(job, before)
    folder, out = Path(job["folder"]), Path(job["out"])
    out.mkdir(parents=True, exist_ok=True)

    def forget(entry: dict, status: str = "waiting") -> None:
        for key in ("reason", "output_sha256", "input_sha256", "rate", "frames", "before", "after", "gain_db", "limited", "notes"):
            entry.pop(key, None)
        entry["status"] = status

    pending = [entry for entry in entries if not _still_done(job, entry)]
    for entry in pending:
        if entry["status"] == "done":
            forget(entry)
    names = [entry["file"] for entry in entries]
    group = names if job["together"] else None
    if job["together"] and pending:
        group_before = (before or {}).get("group")
        if group_before and group_before != names and len(pending) < len(entries):
            raise ValueError("The files processed together are not the ones this folder was made from. Choose another folder.")
    # Files not tried yet come first, so one that keeps failing doesn't hold the others up.
    todo = sorted(pending, key=lambda entry: entry["status"] == "failed")
    if limit is not None and not job["together"]:
        todo = todo[: max(0, int(limit))]
    for entry in todo:
        forget(entry)
    _save(job, _summary(job, entries, sha, group))

    # Files processed together are all worked out again; only the missing results are written.
    groups = [entries] if job["together"] and todo else [[entry] for entry in todo]
    for group_ in groups:
        try:
            for entry in group_:
                if entry["status"] != "done" and (out / entry["output"]).exists():
                    raise ValueError(f"{entry['output']} is already in the folder and is not overwritten.")
                if not (folder / entry["file"]).is_file():
                    raise ValueError(f"{entry['file']} is not in the folder.")
            sums = {e["file"]: _file_sha(folder / e["file"]) for e in group_}
            results = _process(job, [e["file"] for e in group_])
            _fit(job, results)
            for entry in group_:
                if entry["status"] == "done":
                    continue
                result = results[entry["file"]]
                path = out / entry["output"]
                _write(path, result["audio"], result["rate"], _depth(job, result["subtype"]), zlib.crc32(entry["file"].encode("utf-8")))
                entry.update(
                    status="done", input_sha256=sums[entry["file"]], output_sha256=_file_sha(path), rate=result["rate"],
                    frames=len(result["audio"]), before=result["before"], after=result["after"], gain_db=result["gain_db"],
                    limited=result["limited"], notes=result["notes"],
                )
        except (ValueError, OSError, RuntimeError, ArithmeticError, MemoryError) as exc:
            for entry in group_:
                if entry["status"] != "done":
                    reason = str(exc) if isinstance(exc, ValueError) else f"{type(exc).__name__}: it could not be processed."
                    entry.update(status="failed", reason=reason)
        _save(job, _summary(job, entries, sha, group))
    return _summary(job, entries, sha, group)
