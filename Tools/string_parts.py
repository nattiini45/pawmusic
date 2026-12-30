"""pawmusic's string instruments on a MIDI track: {"type": "strings", "name": "recorded" or "modelled"}.

The sound core plans the fingering and plays the part (engine/core/src/strings). This file reads the
track's choices and, for the recorded strings, the sample bank's SFZ, and hands over what the plan needs.

  bank      an installed bank, for the recorded strings: see BANKS
  path      or an SFZ of your own, in a trusted folder
  tuning    a name from TUNINGS, or the open strings as MIDI notes, lowest first
  preset    a starting point from presets/strings
  settings  single controls by name; they override the preset
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re

import numpy as np
import soundfile as sf

import plugin_paths
from layout import ROOT, D

RATE = 48000
ENGINES = ("recorded", "modelled")
PRESETS = ROOT / "presets" / "strings"
BANKS = {
    "electric-guitar": "Electric/EGuitarFSBS-direct*/*bridge*.sfz",
    "spanish-guitar": "Guitar/SpanishClassicalGuitar*/*.sfz",
    "nylon-guitar": "Guitar/Meta-Nylon-Guitar/**/*.sfz",
    "finger-bass": "Bass/FreePats-ElectricBass-YR/FingerBassYR*.sfz",
    "picked-bass": "Bass/FreePats-ElectricBass-YR/PickedBassYR*.sfz",
}
TUNINGS = {
    "guitar": (40, 45, 50, 55, 59, 64),
    "eb": (39, 44, 49, 54, 58, 63),
    "d": (38, 43, 48, 53, 57, 62),
    "drop-d": (38, 45, 50, 55, 59, 64),
    "guitar7": (35, 40, 45, 50, 55, 59, 64),
    "bass": (28, 33, 38, 43),
    "bass-drop-d": (26, 33, 38, 43),
    "bass5": (23, 28, 33, 38, 43),
}
AUDIO = {".wav", ".flac", ".aif", ".aiff", ".ogg"}
MAX_REGIONS = 20000


def preset(name: str) -> dict:
    names = sorted(p.stem for p in PRESETS.glob("*.json"))
    if name not in names:
        raise ValueError(f"There is no string starting point '{name}'. There are: {', '.join(names)}")
    return json.loads((PRESETS / f"{name}.json").read_text(encoding="utf-8"))


def bank_file(bank: str) -> Path:
    if bank not in BANKS:
        raise ValueError(f"Unknown bank '{bank}'. The recorded strings take: {', '.join(BANKS)}, or a path to an SFZ.")
    found = sorted(D.glob(BANKS[bank]))
    if not found:
        raise FileNotFoundError(f"The bank '{bank}' is not installed. The modelled strings need no bank.")
    return found[0]


def resolve(engine: dict) -> dict:
    """The track's instrument with the preset filled in and every choice checked."""
    start = preset(engine["preset"]) if engine.get("preset") else {}
    name = engine.get("name") or start.get("instrument")
    if name not in ENGINES:
        raise ValueError(f"The strings are {' or '.join(ENGINES)}.")
    unknown = set(engine) - {"type", "name", "bank", "path", "tuning", "preset", "settings", "sound"}
    if unknown:
        raise ValueError(f"The strings have no field '{sorted(unknown)[0]}'; settings go under 'settings'.")
    settings = dict(start.get("settings") or {})
    if not isinstance(engine.get("settings", {}), dict):
        raise ValueError("The string settings must be an object.")
    settings.update(engine.get("settings") or {})
    out = {"engine": name, "settings": settings, "bank": None}
    if name == "recorded":
        if engine.get("path"):
            out["bank"] = plugin_paths.trusted_file(engine["path"], "sfz")
        else:
            out["bank"] = bank_file(engine.get("bank") or start.get("bank") or "electric-guitar")
    elif engine.get("path") or engine.get("bank"):
        raise ValueError("The modelled strings take no sample bank.")
    tuning = engine.get("tuning") or start.get("tuning")
    if tuning is None:
        wanted = engine.get("bank") or start.get("bank") or ""
        bass = "bass" in wanted or (name == "recorded" and engine.get("path")
                                   and np.median([r["center"] for r in read_sfz(out["bank"])]) < 45)
        tuning = "bass" if bass else "guitar"
    if isinstance(tuning, str):
        if tuning not in TUNINGS:
            raise ValueError(f"Unknown tuning '{tuning}'. Use one of {', '.join(TUNINGS)}, or the open strings as MIDI notes.")
        tuning = TUNINGS[tuning]
    out["tuning"] = list(tuning)
    return out


def _key(value: str) -> int:
    value = value.strip().lower()
    if re.fullmatch(r"-?\d+", value):
        return int(value)
    match = re.fullmatch(r"([a-g])([#b]?)(-?\d)", value)
    if not match:
        raise ValueError(f"The SFZ names a key '{value}'")
    semitone = {"c": 0, "d": 2, "e": 4, "f": 5, "g": 7, "a": 9, "b": 11}[match[1]] + {"#": 1, "b": -1, "": 0}[match[2]]
    return 12 * (int(match[3]) + 1) + semitone


def _source(path: Path, root: Path, defines: dict, depth: int = 0) -> str:
    if depth > 8:
        raise ValueError("The SFZ includes itself.")
    text = path.read_text(encoding="utf-8-sig", errors="replace")
    text = re.sub(r"/\*.*?\*/", " ", text, flags=re.S)
    out = []
    for line in text.splitlines():
        line = line.split("//")[0]
        define = re.match(r"\s*#define\s+(\$\w+)\s+(\S+)", line)
        if define:
            defines[define[1]] = define[2]
            continue
        for key in sorted(defines, key=len, reverse=True):
            line = line.replace(key, defines[key])
        include = re.match(r'\s*#include\s+"([^"]+)"', line)
        if include:
            target = root / include[1].replace("\\", "/")
            if target.suffix.lower() not in {".sfz", ".sfzh", ".txt"} or not target.is_file():
                raise ValueError(f"The SFZ includes a file that is missing: {include[1]}")
            out.append(_source(target, root, defines, depth + 1))
            continue
        out.append(line)
    return "\n".join(out)


def read_sfz(path: Path) -> list[dict]:
    """The recordings of a bank that a plain picked or fingered note can sound."""
    path = Path(path)
    text = _source(path, path.parent, {})
    levels = {"control": {}, "global": {}, "master": {}, "group": {}, "region": {}}
    order = ["global", "master", "group", "region"]
    blocks, current = [], None

    def close():
        if current == "region":
            merged = {}
            for level in order:
                merged.update(levels[level])
            blocks.append((merged, dict(levels["control"])))

    for match in re.finditer(r"<(\w+)>|([\w$]+)=((?:(?!\s+[\w$]+=|\s*<)[^\n])*)", text):
        if match[1]:
            close()
            current = match[1].lower()
            if current in order:
                for level in order[order.index(current):]:
                    levels[level] = {}
            elif current == "control":
                levels["control"] = {}
        elif current in levels:
            levels[current][match[2].lower()] = match[3].strip()
        if len(blocks) > MAX_REGIONS:
            raise ValueError("The SFZ has too many regions.")
    close()

    switches = sorted(_key(r["sw_last"]) for r, _ in blocks if "sw_last" in r)
    regions = []
    for r, control in blocks:
        sample = r.get("sample", "")
        if not sample or sample.startswith("*") or r.get("trigger", "attack") != "attack" or r.get("end") == "-1":
            continue
        if "sw_last" in r and _key(r["sw_last"]) != (_key(r["sw_default"]) if "sw_default" in r else switches[0]):
            continue
        held = {int(k[6:]): float(v) for k, v in control.items() if re.fullmatch(r"set_cc\d+", k)}
        if any(
            (m := re.fullmatch(r"(lo|hi)cc(\d+)", k)) and (held.get(int(m[2]), 0) < float(v) if m[1] == "lo" else held.get(int(m[2]), 0) > float(v))
            for k, v in r.items()
        ):
            continue
        source = path.parent / (control.get("default_path", "") + sample).replace("\\", "/")
        if source.suffix.lower() not in AUDIO or not source.is_file():
            raise ValueError(f"The SFZ names a recording that is missing: {sample}")
        key = _key(r["key"]) if "key" in r else None
        low = _key(r["lokey"]) if "lokey" in r else key if key is not None else 0
        high = _key(r["hikey"]) if "hikey" in r else key if key is not None else 127
        written = r.get("pitch_keycenter")
        center = _key(written) if written and written != "sample" else key if key is not None else 60
        if low < 0 or high < 0:
            continue
        label = re.search(r"_s([1-8])(?=[_.])", source.name)
        regions.append({
            "file": source,
            "lo": low,
            "hi": high,
            "center": center - int(r.get("transpose", 0)),
            "tune": float(r.get("tune", r.get("pitch", 0))),
            "lovel": int(r.get("lovel", 1)),
            "hivel": int(r.get("hivel", 127)),
            "db": sum(float(r.get(k, 0)) for k in ("volume", "group_volume", "master_volume", "global_volume")),
            "veltrack": float(r.get("amp_veltrack", 100)),
            "string": int(label[1]) if label else -1,
            "offset": int(r.get("offset", 0)),
            "end": int(r["end"]) if "end" in r else None,
            "loop_start": int(r.get("loop_start", r.get("loopstart", 0))),
            "loop_end": int(r.get("loop_end", r.get("loopend", 0))),
            "loop_mode": r.get("loop_mode", r.get("loopmode")),
        })
    if not regions:
        raise ValueError("The SFZ has no recording for a plain note.")
    if all(r["string"] > 0 for r in regions):
        pitch = {s: np.mean([r["center"] for r in regions if r["string"] == s]) for s in {r["string"] for r in regions}}
        labels = sorted(pitch, reverse=pitch[min(pitch)] > pitch[max(pitch)])
        for r in regions:
            r["string"] = labels.index(r["string"])
    else:
        for r in regions:
            r["string"] = -1
    return regions


def _wav_loop(path: Path) -> tuple[int, int] | None:
    """The loop a WAV file carries itself, which an SFZ uses when it says nothing."""
    if path.suffix.lower() != ".wav":
        return None
    with path.open("rb") as handle:
        if handle.read(4) != b"RIFF" or len(handle.read(8)) < 8:
            return None
        while len(head := handle.read(8)) == 8:
            size = int.from_bytes(head[4:], "little")
            if head[:4] == b"smpl":
                data = handle.read(min(size, 1 << 16))
                if len(data) >= 60 and int.from_bytes(data[28:32], "little") >= 1:
                    return int.from_bytes(data[44:48], "little"), int.from_bytes(data[48:52], "little")
                return None
            handle.seek(size + (size & 1), 1)
    return None


def _loop(region: dict) -> tuple[int, int]:
    """The loop in 48 kHz frames from where the recording starts; (0, 0) without one."""
    mode = region["loop_mode"]
    if mode in ("no_loop", "one_shot"):
        return 0, 0
    loop = (region["loop_start"], region["loop_end"]) if region["loop_end"] > region["loop_start"] else None
    if loop is None and mode in (None, "loop_continuous", "loop_sustain"):
        loop = _wav_loop(region["file"])
    if loop is None:
        return 0, 0
    scale = RATE / sf.info(str(region["file"])).samplerate
    first, last = (max(0, int(round((x - region["offset"]) * scale))) for x in loop)
    return first, last


def _recording(region: dict) -> np.ndarray:
    """One recording at 48 kHz, cut to what the SFZ plays."""
    import daw

    source = region["file"]
    scale = RATE / sf.info(str(source)).samplerate
    audio = daw._load_audio_stereo_48k(source)
    start = int(round(region["offset"] * scale))
    stop = len(audio) if region["end"] is None else min(len(audio), int(round((region["end"] + 1) * scale)))
    audio = audio[start:stop]
    if np.array_equal(audio[:, 0], audio[:, 1]):
        audio = audio[:, :1]
    return np.ascontiguousarray(audio, dtype=np.float32)


def dependencies(engine: dict) -> dict:
    """What can change the sound of a track without the song changing."""
    part = resolve(engine)
    out = {"part": {k: v for k, v in part.items() if k != "bank"}}
    if part["bank"]:
        regions = read_sfz(part["bank"])
        stats = sorted({(str(r["file"]), r["file"].stat().st_size, r["file"].stat().st_mtime_ns) for r in regions})
        out["bank"] = hashlib.sha256(repr((regions, stats)).encode("utf-8")).hexdigest()
    return out


def keep(spec: dict, previous: dict | None, stated: set[str]) -> dict:
    """Choosing the strings a track already plays keeps its starting point, tuning, bank and settings.

    The other instrument or another starting point starts fresh. A field the request states, even as
    empty, replaces that one.
    """
    if not isinstance(previous, dict) or previous.get("type") != "strings":
        return spec
    try:
        instrument = previous.get("name") or preset(previous.get("preset"))["instrument"]
    except (FileNotFoundError, ValueError):
        return spec
    if instrument != spec.get("name") or ("preset" in spec and spec["preset"] != previous.get("preset")):
        return spec
    changed = {key for key in ("preset", "tuning", "settings", "bank", "path") if key in stated}
    if changed & {"bank", "path"}:
        changed |= {"bank", "path"}
    # Written over the previous one in place, so that a choice which changes nothing saves nothing.
    kept = {**previous, "name": instrument}
    for key in changed:
        if key in spec:
            kept[key] = spec[key]
        else:
            kept.pop(key, None)
    return kept


def check(engine: dict) -> dict:
    """Refuse a wrong choice before it is saved: the instrument, its bank, tuning and settings."""
    import core_host

    part = resolve(engine)
    core = core_host.Core()
    core.strings_open({"engine": part["engine"], "settings": part["settings"], "tuning": part["tuning"],
                       "quarter": RATE / 2, "notes": [], "controls": [], "regions": [{"center": 60}]})
    core.strings_close()
    return part


def catalogue() -> dict:
    """What an agent or Studio needs to choose: instruments, banks, tunings, starting points and settings."""
    import core_host

    presets = []
    for path in sorted(PRESETS.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        presets.append({"name": path.stem, **{k: data[k] for k in ("instrument", "bank", "tuning", "about", "settings") if k in data}})
    return {
        "engines": {
            "recorded": "Recorded strokes from a guitar or bass sample bank on strings that keep ringing. Good for: a natural clean or driven tone, arpeggios, strumming, fingered and picked bass. Not for: long bends and slides over several frets, or a tone no bank has.",
            "modelled": "pawmusic's own string model, no samples. Good for: bends, slides, hammer-on runs, palm-muted riffs, changing tuning, pick or pickup position. Not for: the grain of a real recorded instrument; its strokes are more alike.",
        },
        "banks": [{"name": name, "installed": bool(list(D.glob(pattern)))} for name, pattern in BANKS.items()],
        "tunings": {name: list(notes) for name, notes in TUNINGS.items()},
        "presets": presets,
        "settings": core_host.Core().describe()["strings"],
    }


def part_of(doc, bpm: float) -> dict:
    """A MIDI document as the core reads it: times in samples."""
    beat = RATE * 60.0 / float(bpm)
    notes = [[int(round(n.start_beat * beat)), int(round((n.start_beat + n.dur_beat) * beat)), n.pitch, n.velocity, n.channel] for n in doc.notes]
    controls = []
    for c in doc.controls:
        at = int(round(c.beat * beat))
        if c.kind == "control_change":
            controls.append([at, int(c.control or 0), c.channel, int(c.value or 0)])
        elif c.kind == "pitchwheel":
            controls.append([at, -1, c.channel, float(c.pitch or 0) / 8192.0])
    return {"quarter": beat, "notes": notes, "controls": controls}


def render(engine: dict, doc, bpm: float, frames: int, version: int = 1) -> tuple[np.ndarray, dict]:
    """The part from the song's start, (frames, 2) float32, and what the plan says about it. Version 2
    reads recordings cleanly above their own pitch; version 1 is the sound of older songs."""
    import core_host

    part = resolve(engine)
    bank = read_sfz(part["bank"]) if part["bank"] else []
    core = core_host.Core()
    song = dict(part_of(doc, bpm), engine=part["engine"], settings=part["settings"], tuning=part["tuning"], v=version)
    if bank:
        song["regions"] = []
        for r in bank:
            first, last = _loop(r)
            row = {k: r[k] for k in ("lo", "hi", "center", "tune", "lovel", "hivel", "db", "veltrack", "string")}
            song["regions"].append(dict(row, loop_start=first, loop_end=last))
    plan = core.strings_open(song)
    try:
        for index in plan["needs"]:
            core.strings_sample(index, _recording(bank[index]))
        out = core.strings_render(frames)
    finally:
        core.strings_close()
    if not np.isfinite(out).all():
        raise FloatingPointError("The strings produced a bad number; the render stopped.")
    return out, plan
