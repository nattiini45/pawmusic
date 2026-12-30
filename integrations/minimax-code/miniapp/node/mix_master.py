"""The "master" suggestion: three masters, heard in seconds.

The whole song is measured once and kept beside its render cache. Each chain is
then played on a short stand-in (`mastering.digest`), and its loudest and
quietest passage are published as previews. A whole master is rendered only when
one is tried or kept. Asking again with nothing changed answers from what is
stored."""

from __future__ import annotations

import copy
import hashlib
import json
import os
import shutil
from pathlib import Path

GAP_S = 0.4
_UNTOUCHED = "try-untouched"
# How far the masters move from the untouched mix, by name; any number from 0 to 2 works too.
STRENGTHS = {"light": 0.5, "standard": 1.0, "strong": 1.6}


def _digest(*parts) -> str:
    return hashlib.sha256("\x00".join(json.dumps(p, sort_keys=True, default=str) for p in parts).encode()).hexdigest()


def _stat(path: Path) -> list:
    info = path.stat()
    return [info.st_size, info.st_mtime_ns]


def _fingerprint(root: Path, variant: dict) -> str:
    """Everything the sound that reaches the master tools depends on: the song as
    it will be rendered, every file in its folder that is not a render or a
    cache, sounds it names elsewhere, and the sound core."""
    import core_host

    files = {}
    for folder, names, found in os.walk(root):
        names[:] = [n for n in names if not n.startswith(".") and n != "renders"]
        for name in found:
            if name != "song.json" and not name.startswith("."):
                path = Path(folder) / name
                files[str(path.relative_to(root))] = _stat(path)

    def named(value):
        if isinstance(value, dict):
            for item in value.values():
                yield from named(item)
        elif isinstance(value, list):
            for item in value:
                yield from named(item)
        elif isinstance(value, str) and os.path.isabs(value) and os.path.isfile(value):
            yield value

    outside = {path: _stat(Path(path)) for path in named(variant)}
    engine = Path(core_host.__file__).resolve().parents[1]
    core = {name: _stat(engine / name) for name in ("engine/paw-core.wasm", "Tools/daw.py")}
    return _digest(variant, files, outside, core)


def _premaster(mix, song: dict, kinds: tuple) -> tuple[dict, list]:
    """The song as it reaches the master tools a suggestion would replace: those
    bypassed, and nothing that comes after the master chain."""
    variant = copy.deepcopy(song)
    if (variant.get("loop") or {}).get("enabled"):
        variant["loop"]["enabled"] = False
    master = variant.setdefault("master", {})
    master.pop("reference", None)
    master.update(ceiling_db=None, normalize=False, loudness_target_lufs=None, gain_db=0.0)
    replaced = []
    for stage in master.get("fx") if isinstance(master.get("fx"), list) else []:
        if mix.n["_is_paw"](stage) and stage.get("fx") in kinds:
            stage["bypass"] = True
            replaced.append(stage.get("id"))
    if master.get("automation"):
        mix.set_lanes(master, [lane for lane in mix.lanes(master) if lane.get("tool") not in replaced])
    return variant, replaced


def _read(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _write(path: Path, data: dict) -> None:
    temp = path.with_suffix(f".{os.getpid()}.tmp")
    temp.write_text(json.dumps(data, allow_nan=False), encoding="utf-8")
    os.replace(temp, path)


def _heard(mix, args: dict, root: Path, variant: dict, store: Path, key: str):
    """The premaster, its analysis and its receipt: stored, or rendered once."""
    import mastering
    import numpy as np

    kept = _read(store / "song.json")
    if kept and kept.get("key") == key and (store / "premaster.npy").is_file():
        return np.load(store / "premaster.npy"), kept["analysis"], kept["receipt"]
    box = mix.hear(args, root, variant)
    audio = np.asarray(box["master"], dtype=np.float32)
    try:
        analysis = mastering.analyze(audio)
    except ValueError as exc:
        raise mix.bad(str(exc)) from exc
    store.mkdir(parents=True, exist_ok=True)
    (store / "song.json").unlink(missing_ok=True)
    temp = store / f"premaster.{os.getpid()}.npy"
    np.save(temp, audio)
    os.replace(temp, store / "premaster.npy")
    receipt = json.loads(json.dumps(box["receipt"], default=str))
    _write(store / "song.json", {"key": key, "analysis": analysis, "receipt": receipt})
    return audio, analysis, receipt


def _publish(mix, root: Path, store: Path, result: dict) -> None:
    """Untouched and every proposal as renders, equally loud."""
    import numpy as np

    with np.load(store / "previews.npz") as audio:
        for tag, gain_db in result["gains"].items():
            piece = audio[tag]
            window = {"from": 0, "to": len(piece), "start_bar": result["window"]["start_bar"], "end_bar": result["window"]["end_bar"]}
            mix.publish(root, tag, {"master": piece, "receipt": result["receipt"]}, window, gain_db)
    for n in range(len(result["out"]["proposals"]) + 1, 10):
        shutil.rmtree(root / "renders" / f"try-{n}", ignore_errors=True)


def _joined(parts: dict):
    """The loudest passage, a moment of silence, the quietest."""
    import numpy as np

    gap = np.zeros((int(GAP_S * 48000), 2), dtype=np.float32)
    return np.concatenate([parts["loudest"], gap, parts["quietest"]])


def _level(previews: dict, quiet_at: int) -> dict:
    """Gains in dB that make every preview as loud as the untouched one, after
    turning each quiet passage (from sample `quiet_at`) in place so that it
    matches as well. A preview only estimates how far a master lifts its quiet
    parts, so neither passage may make one master sound louder than another."""
    import finishing

    def apart(part: slice) -> dict:
        levels = {tag: finishing.loudness(x[part]) for tag, x in previews.items()}
        return {tag: levels[_UNTOUCHED] - value if min(value, levels[_UNTOUCHED]) > -70 else 0.0 for tag, value in levels.items()}

    loud, quiet = apart(slice(None, quiet_at)), apart(slice(quiet_at, None))
    for tag, x in previews.items():
        x[quiet_at:] *= 10 ** ((quiet[tag] - loud[tag]) / 20)
    return loud


def suggest(mix, args: dict, project, root: Path, song: dict, store: dict) -> dict:
    import finishing
    import mastering
    import numpy as np

    wanted = args.get("tools")
    if wanted is not None and (not isinstance(wanted, list) or not all(isinstance(t, str) for t in wanted)):
        raise mix.bad("tools is a list of master tools, such as paw:eq.")
    kinds = tuple(wanted) if wanted else mastering.TOOLS
    target = mix.number(float(args.get("target_lufs") or -14.0), -36.0, -5.0, "target_lufs")
    wanted_strength = args.get("strength", 1.0)
    strength = mix.number(float(STRENGTHS.get(wanted_strength, wanted_strength)), 0.0, 2.0, "strength")
    window = mix.passage(song, args)
    mix.n["plugin_kit"].trust_render(mix.n, args, song)

    variant, replaced = _premaster(mix, song, tuple({*kinds, "paw:limit"}))
    folder = root / ".paw_cache" / "master"
    song_key = _fingerprint(root, variant)
    reference_path = args.get("reference")
    reference_key = None
    if reference_path:
        named = Path(reference_path) if os.path.isabs(str(reference_path)) else root / str(reference_path)
        reference_key = [str(reference_path), _stat(named) if named.is_file() else None]
    modules = [_stat(Path(m.__file__)) for m in (mastering, finishing)] + [_stat(Path(__file__))]
    fader = float((song.get("master") or {}).get("gain_db") or 0.0)
    aim = min(-5.0, max(-36.0, target - fader))
    key = _digest(song_key, sorted(kinds), target, fader, strength, reference_key, window, modules)

    kept = _read(folder / "result.json")
    if kept and kept.get("key") == key and (folder / "previews.npz").is_file() and not args.get("prepare"):
        _publish(mix, root, folder, kept)
        return kept["out"] | {"cached": True}

    audio, analysis, receipt = _heard(mix, args, root, variant, folder, song_key)
    if args.get("prepare"):
        return {"prepared": True, "measured": analysis, "ops": []}
    reference = mix.reference_sound(args, project, root, song) if reference_path else None
    piece = audio[window["from"] : window["to"]]
    whole = window["from"] == 0 and window["end_bar"] >= float(song["bars"])
    if whole:
        piece = audio
    try:
        found = mastering.propose(piece, target_lufs=aim, strength=strength, tools=list(kinds), reference=reference,
                                  preview=True, analysis=analysis if whole else None)
    except ValueError as exc:
        raise mix.bad(str(exc)) from exc
    for proposal in found:
        for name in ("lufs", "true_peak_dbtp"):
            if proposal["result"][name] is not None:
                proposal["result"][name] = round(proposal["result"][name] + fader, 2)
        for move in proposal["moves"]:
            if move["tool"] == "paw:limit":
                move["reason"] = move["reason"].replace(f"to {aim:g} LUFS", f"to {target:g} LUFS")

    # Untouched is the premaster over the same two passages.
    at = {name: int(round(seconds * mix.a.RATE)) for name, seconds in found[0]["at_s"].items()}
    previews = {_UNTOUCHED: _joined({name: piece[at[name] : at[name] + len(found[0]["audio"][name])] for name in at})}
    for n, proposal in enumerate(found, 1):
        previews[f"try-{n}"] = _joined(proposal["audio"])
    quiet_at = len(found[0]["audio"]["loudest"]) + int(GAP_S * mix.a.RATE)
    gains = _level(previews, quiet_at)
    peaks = {_UNTOUCHED: mastering._peak(previews[_UNTOUCHED])} | {f"try-{n}": p["result"]["true_peak_dbtp"] for n, p in enumerate(found, 1)}
    for tag, x in previews.items():
        peaks[tag] = max(peaks[tag], float(20 * np.log10(np.abs(x[quiet_at:]).max() + 1e-9)) + 3.0)
    common = min(0.0, -1.0 - max(peak + gains[tag] for tag, peak in peaks.items()))
    gains = {tag: round(gain + common, 2) for tag, gain in gains.items()}

    first = len(found[0]["audio"]["loudest"]) / mix.a.RATE
    start_s = window["from"] / mix.a.RATE
    parts = [{"part": "loudest", "at_s": 0.0, "seconds": round(first, 2), "song_s": round(start_s + found[0]["at_s"]["loudest"], 2)},
             {"part": "quietest", "at_s": round(first + GAP_S, 2), "seconds": round(len(found[0]["audio"]["quietest"]) / mix.a.RATE, 2),
              "song_s": round(start_s + found[0]["at_s"]["quietest"], 2)}]
    remove = [{"op": "remove", "target": "master", "tool": tool} for tool in replaced]
    proposals = [{"name": p["name"], "why": p["why"], "ops": remove + p["ops"], "moves": p["moves"], "result": p["result"],
                  "preview": {"tag": f"try-{n}", "match_db": gains[f"try-{n}"]}} for n, p in enumerate(found, 1)]
    note = ("An approximate preview: the loud and the quiet passage are each matched to the untouched mix, so no master sounds louder than another. "
            "It does not show how far a master lifts the quiet parts; trying one renders the whole song.")
    out = {"proposals": proposals, "preview": {"untouched": _UNTOUCHED, "parts": parts, "note": note}, "measured": found[0]["measured"],
           "replaces": replaced, "ops": [],
           "next": "The preview renders play the loudest and the quietest passage, each matched in loudness. tools.try with one proposal renders the whole song; tools.keep saves it."
           } | mix.heading(window)
    result = {"key": key, "out": out, "gains": gains, "receipt": receipt, "window": window}
    (folder / "result.json").unlink(missing_ok=True)
    np.savez(folder / "previews.npz", **previews)
    _write(folder / "result.json", result)
    _publish(mix, root, folder, result)
    return copy.deepcopy(out)
