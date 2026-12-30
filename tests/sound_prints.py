"""The sound check: every tool version and every built-in synth must sound as recorded.

    python -B tests/sound_prints.py                    compare with tests/sound_prints.json
    python -B tests/sound_prints.py --write --reason "why"   record new prints (a reason is required)
    python -B tests/sound_prints.py --list             show what is covered and what is not

What is compared:
  1. core: every tool version in engine/tools.json, at its defaults and at 10 seeded settings
     (each choice of each control is visited) on the same fixed stereo input with a silent tail.
     Exact: every sample must be the same bit for bit.
  2. export: small made-up songs rendered through daw.render_song: every built-in synth, the drum
     kit, panning through the older pan code (no native tools on those tracks), sends to two
     returns, automation, side-chain, loop tail, a loop whose wrapped tail comes from an audio
     stem, two track latencies aligned into one return, song end and FLAC, the older built-in
     effects (Tools/classic_fx.py), modelled strings and an edited clip. Compared in 10 ms blocks
     per channel (the worst block counts, never an average), so small rounding differences
     between machines do not count as a change.

Rules:
  * An existing print that moves or disappears fails the check. Old songs must keep their sound:
    a sound change needs a new tool version (or a new synth name), which brings new prints.
  * A new print needs a written reason. `--write` only adds prints that did not exist before and
    requires `--reason`; it refuses to overwrite a print that moved.
  * A tool the core refuses (for example an effect whose switch cannot start from sample 0) is
    recorded as refused. If it starts working it becomes a new print and needs a reason.
  * What cannot run on this machine (installed sample banks, built instruments, VST3 plug-ins,
    Live playback) is listed in the output; it is never left out silently.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

S = 48000
BUILTIN_SYNTHS = ("pluck", "pad", "sub_bass", "kit", "saw", "triangle", "square", "sine")
SHAPES = ("bell", "prop_bell", "low_shelf", "high_shelf", "tilt", "band_shelf", "notch", "highpass", "lowpass")
TOLERANCE = 2e-5
FORMAT = 1


def material(seed=11, s=1.5, tail=6.0):
    import numpy as np

    n = int(s * S)
    r = np.random.default_rng(seed)
    noise = r.integers(-32768, 32768, (n, 2)) / 32768
    saw = ((np.arange(n) * 441 // 100 % 480) / 240 - 1)[:, None] * [0.5, 0.35]
    gate = (np.arange(n) % 12000 < 5000)[:, None]
    x = 0.35 * noise * gate + 0.5 * saw * (np.arange(n) % 24000 < 20000)[:, None]
    return np.concatenate([x, np.zeros((int(tail * S), 2))]).astype(np.float32)


# Choice lists may grow by appending values without changing the tool version. The first seeds
# therefore pick among the choices a version had when its prints were recorded; later choices
# get their own seeds (11, 12, ...) so old prints never move.
CHOICE_BASE = {
    ("paw:comp", 1, "character"): 3,
    ("paw:comp", 2, "character"): 3,
}


def choice_base(tool, control):
    return CHOICE_BASE.get((tool["kind"], tool["version"], control["name"]), len(control["values"]))


def later_choices(tool):
    found = []
    for j, c in enumerate(tool["controls"]):
        names = c.get("values")
        if not names:
            continue
        base = choice_base(tool, c)
        for index in range(base, len(names)):
            found.append((j, c["name"], names[index]))
    return found


def settings(tool, k):
    if k >= 11:
        later = later_choices(tool)
        if k - 11 < len(later):
            _j, name, value = later[k - 11]
            return {name: value}
        return {}
    if k == 0 or not tool["controls"]:
        return {}
    r = random.Random(f"{tool['kind']}{tool['version']}{k}")
    out = {}
    for j, c in enumerate(tool["controls"]):
        names = c.get("values")
        if names:
            out[c["name"]] = names[(k + j) % choice_base(tool, c)]
        elif c["scale"] == "switch":
            out[c["name"]] = bool((k + j) % 2)
        elif r.random() < 0.6:
            lo, hi = c["min"], c["max"]
            u = r.random()
            v = lo * (hi / lo) ** u if c["scale"] == "log" and lo > 0 else lo + (hi - lo) * u
            step = c.get("step") or 0
            v = round(round(v / step) * step, 6) if step else v
            out[c["name"]] = min(max(v, lo), hi)
    return out


def core_case(tool, k, core_host):
    p = settings(tool, k)
    if tool["kind"] == "paw:eq":
        p = {
            **p,
            "bands": [
                {
                    "id": f"b{i}",
                    "type": s,
                    "hz": h,
                    "q": q,
                    **({} if s in ("notch", "highpass", "lowpass") else {"db": g}),
                }
                for i, (s, h, g, q) in enumerate(
                    random.Random(k).sample(
                        [(s, h, g, q) for s in SHAPES for h in (90, 700, 5000) for g in (-7.0, 5.0) for q in (0.7, 2.0)],
                        3,
                    )
                )
            ],
        }
    if tool["kind"] == "paw:multiband":
        p = {**p, "bands": [{"id": f"m{i}", "threshold_db": -35 - k + 4 * i, "ratio": 2 + i} for i in range(3)]}
    stage = {"fx": tool["kind"], "id": "x", "v": tool["version"], "params": p}
    if tool.get("key"):
        stage["key"] = {"track": "K"} if k % 3 == 2 else None
        if stage["key"] is None:
            stage.pop("key")
    song = {"bpm": 120, "tracks": {"T": {"fx": [stage]}, "K": {"fx": []}}}
    x = material()
    y = core_host.render(song, {("track", "T"): x, ("track", "K"): material(5)}, 0, len(x), kinds=("post",))[0][("post", "T")]
    return y


def blocks(y):
    import numpy as np

    y = np.asarray(y, np.float64)
    n = len(y) // 480 * 480
    b = y[:n].reshape(-1, 480, y.shape[1])
    alt = np.where(np.arange(480) % 2, -1.0, 1.0)[None, :, None]
    ramp = np.linspace(-1, 1, 480)[None, :, None]
    return np.stack([np.sqrt((b ** 2).mean(1)), b.mean(1), (b * alt).mean(1), (b * ramp).mean(1)])


def songs(root: Path, project, midi_ops, sf, np):
    def base(name, **kw):
        d = root / name
        project.init_song(d, name=name, bpm=120, bars=2)
        # These stand for old songs, whose sound stays at the first revision when a newer tool version arrives;
        # every tool version is printed above, so a new version still gets its own core prints.
        song = project.load_song(d)
        song["sound"] = 1
        project.save_song(d, song)
        return d

    def notes(d, tid, synth, drums=False, pan=None, **t):
        ps = [36, 38, 39, 42, 46, 49, 60, 47] if drums else [45, 52, 57, 60, 64, 69, 50, 72]
        midi_ops.from_json(
            {"bpm": 120, "notes": [{"beat": i, "dur": 0.8, "pitch": p, "vel": 60 + 8 * i} for i, p in enumerate(ps)]},
            d / f"midi/{tid}.mid",
        )
        project.add_track(d, tid, "midi", f"midi/{tid}.mid", engine={"type": "synth", "name": synth, "params": {}, "sound": 1})

    out = {}

    d = base("synths")
    for name in BUILTIN_SYNTHS:
        notes(d, name, name, name == "kit")
    out["synths"] = d

    d = base("mix")
    notes(d, "a", "saw")
    notes(d, "b", "pad")
    notes(d, "k", "kit", True)
    s = project.load_song(d)
    T = s["tracks"]
    s["returns"] = {
        "r1": {"chain": [{"fx": "paw:reverb", "id": "r", "params": {"space": "hall", "dry": False, "amount_db": 0}}], "gain_db": -3},
        "r2": {"chain": [{"fx": "paw:drive", "id": "d", "params": {}}, {"fx": "paw:delay", "id": "e", "params": {}}], "gain_db": -5},
    }
    T["a"].update(
        pan=-0.6, gain_db=-4, sends={"r1": -8, "r2": -6},
        fx=[{"fx": "paw:eq", "id": "q", "params": {"bands": [{"id": "x", "type": "bell", "hz": 900, "db": 5}]}}],
    )
    T["b"].update(
        pan=0.5, sends={"r1": -10}, automation={"gain_db": [[0, -12], [1, 0]], "pan": [[0, -1], [2, 1]]},
        fx=[{"fx": "paw:comp", "id": "c", "key": {"track": "k"}, "params": {"threshold_db": -30}}],
    )
    s["master"]["fx"] = [{"fx": "paw:limit", "id": "l", "params": {}}]
    project.save_song(d, s)
    out["mix"] = d

    d = base("pan")
    # Panned tracks with no native tools: these go through the older pan code in daw.py.
    rng = np.random.default_rng(17)
    for tid, pan in (("left", -0.85), ("right", 0.7)):
        take = (rng.uniform(-0.35, 0.35, (4 * S, 2))).astype("f4")
        take[:, 0] *= 0.6 if tid == "left" else 0.3
        take[:, 1] *= 0.3 if tid == "left" else 0.6
        sf.write(d / f"stems/{tid}.wav", take, S, subtype="FLOAT")
        project.add_track(d, tid, "stem", f"stems/{tid}.wav")
    notes(d, "panned_saw", "saw")
    s = project.load_song(d)
    s["tracks"]["left"].update(pan=-0.85, gain_db=-3)
    s["tracks"]["right"].update(pan=0.7, gain_db=-2, automation={"pan": [[0, 0.2], [2, 0.9]]})
    s["tracks"]["panned_saw"].update(pan=-0.4, gain_db=-6)
    project.save_song(d, s)
    out["pan"] = d

    d = base("classic")
    # The older built-in effects, Tools/classic_fx.py (what old songs name as {"fx": "Reverb"} and so on).
    notes(d, "lead", "pluck")
    s = project.load_song(d)
    s["tracks"]["lead"]["fx"] = [
        {"fx": "Compressor", "threshold_db": -22, "ratio": 4, "attack_ms": 4, "release_ms": 80},
        {"fx": "Chorus", "rate_hz": 1.5, "depth": 0.4, "centre_delay_ms": 12, "feedback": 0.2, "mix": 0.3},
        {"fx": "Reverb", "room_size": 0.5, "damping": 0.4, "wet_level": 0.3, "dry_level": 0.7, "width": 0.8},
    ]
    s["master"]["fx"] = [{"fx": "Gain", "gain_db": -1.0}]
    project.save_song(d, s)
    out["classic"] = d

    d = base("strings")
    # Modelled strings need no sample bank; recorded strings are listed as not covered without one.
    notes(d, "bass", "sub_bass")
    s = project.load_song(d)
    s["tracks"]["bass"]["engine"] = {"type": "strings", "preset": "modelled-bass"}
    s["tracks"]["bass"]["source"] = "midi/bass.mid"
    project.save_song(d, s)
    out["strings"] = d

    d = base("clips")
    # An edited clip (level curve and fades) is played by the sound core, not by cut-and-place in Python.
    take = (np.random.default_rng(23).uniform(-0.3, 0.3, (3 * S, 2))).astype("f4")
    sf.write(d / "stems/take.wav", take, S, subtype="FLOAT")
    project.add_track(d, "take", "stem", "stems/take.wav")
    s = project.load_song(d)
    s["tracks"]["take"]["clips"] = [
        {
            "start_bar": 0.0,
            "trim_end_s": 2.0,
            "fade_in_shape": "equal_power",
            "fade_out_shape": "linear",
            "level": [[0.2, 0.0], [1.4, -9.0], [2.0, -3.0]],
        }
    ]
    project.save_song(d, s)
    out["clips"] = d

    d = base("loop")
    notes(d, "a", "pad")
    notes(d, "k", "kit", True)
    s = project.load_song(d)
    s["loop"] = {"enabled": True, "start_bar": 0, "end_bar": 1, "tail_wrap_s": 1.5}
    s["master"]["sidechain"] = {"key_track": "k", "targets": {"a": 0.7}, "attack_ms": 5, "release_ms": 150}
    project.save_song(d, s)
    out["loop"] = d

    d = base("wrap")
    # A loop whose tail past the loop end comes from an audio stem, so the wrap adds sound
    # across the whole tail (MIDI notes that start past the loop end are left out, as intended).
    rng = np.random.default_rng(31)
    t = np.arange(int(4 * S)) / S
    tail_take = np.stack(
        [0.3 * np.sin(2 * np.pi * 110 * t) + 0.15 * rng.uniform(-1, 1, len(t)), 0.3 * np.sin(2 * np.pi * 165 * t)],
        axis=1,
    ).astype("f4")
    sf.write(d / "stems/tail.wav", tail_take, S, subtype="FLOAT")
    project.add_track(d, "tail", "stem", "stems/tail.wav")
    s = project.load_song(d)
    s["loop"] = {"enabled": True, "start_bar": 0, "end_bar": 1, "tail_wrap_s": 1.5}
    project.save_song(d, s)
    out["wrap"] = d

    d = base("latency")
    # Two tracks whose tools add different latency, both sending to one return: the quieter
    # one is delayed to line up with the other, and one sample off changes the mix.
    notes(d, "drive", "saw", drums=True)
    notes(d, "comp", "pluck")
    s = project.load_song(d)
    s["returns"] = {
        "r1": {"chain": [{"fx": "paw:reverb", "id": "r", "params": {"space": "room", "dry": False, "amount_db": 0}}], "gain_db": -4}
    }
    T = s["tracks"]
    T["drive"].update(fx=[{"fx": "paw:drive", "id": "d", "params": {}}], sends={"r1": -6})
    T["comp"].update(fx=[{"fx": "paw:comp", "id": "c", "params": {}}], sends={"r1": -8})
    project.save_song(d, s)
    out["latency"] = d

    d = base("end")
    midi_ops.from_json(
        {"bpm": 120, "notes": [{"beat": 7, "dur": 1, "pitch": 57, "vel": 100}]},
        d / "midi/a.mid",
    )
    project.add_track(d, "a", "midi", "midi/a.mid", engine={"type": "synth", "name": "pad", "params": {"release_s": 1.8}, "sound": 1})
    out["end"] = d
    return out


def not_covered(repo: Path) -> list[str]:
    """What these prints do not cover on this machine, always named."""
    site = Path(os.environ.get("PAWMUSIC_HOME", repo / ".runtime"))
    gaps = []
    banks = [site / "Electric", site / "Guitar", site / "Bass"]
    if not any(p.is_dir() for p in banks):
        gaps.append("recorded strings and SFZ instruments: no sample rack under PAWMUSIC_HOME or .runtime")
    built = list((repo / "build").glob("*.latest")) if (repo / "build").is_dir() else []
    if not built:
        gaps.append("built sample instruments (Cedar, Lark, Maple, Walnut, Willow): no build/*.latest here")
    if not site.is_dir() or not list(site.rglob("*.vst3")):
        gaps.append("VST3 plug-ins and the plug-in host: no installed VST3 rack here (covered by tests/vst_host.py and tests/plugin_host.py when present)")
    gaps.append("Live playback: compared with the export by the browser live suites (browser:live.*), not by these prints")
    return gaps


def load_inputs(repo: Path):
    sys.path.insert(0, str(repo / "Tools"))
    import numpy as np
    import soundfile as sf
    import core_host
    import daw
    import midi_ops
    import project

    return np, sf, core_host, daw, midi_ops, project


def collect(repo: Path) -> tuple[dict, dict, list[str]]:
    np, sf, core_host, daw, midi_ops, project = load_inputs(repo)
    table = json.loads((repo / "engine/tools.json").read_text(encoding="utf-8"))
    now: dict = {}
    cannot: dict = {}
    t0 = time.time()

    def one(job):
        tool, k = job
        name = f"core {tool['kind']} v{tool['version']} #{k}"
        try:
            return name, core_case(tool, k, core_host), None
        except Exception as e:
            return name, None, f"{type(e).__name__}: {e}"

    jobs = [(t, k) for t in table["tools"] if t["controls"] for k in range(11 + len(later_choices(t)))]
    jobs += [(t, 0) for t in table["tools"] if not t["controls"]]
    with ThreadPoolExecutor(os.cpu_count() or 2) as pool:
        for name, y, err in pool.map(one, jobs):
            if err:
                cannot[name] = err
                continue
            now[name] = hashlib.sha256(y.tobytes()).hexdigest()[:20]
    t1 = time.time()
    with tempfile.TemporaryDirectory() as tmp:
        for name, d in songs(Path(tmp), project, midi_ops, sf, np).items():
            r = daw.render_song(d, tag="p", encode_flac=name == "end", measure_loudness=name == "mix")
            files = sorted((d / "renders/p").rglob("*.wav")) + sorted((d / "renders/p").rglob("*.flac"))
            for f in files:
                y, _ = sf.read(f, always_2d=True)
                info = sf.info(f)
                key = f"export {name}/{f.relative_to(d / 'renders/p').as_posix()}"
                now[key] = {"frames": len(y), "format": info.subtype, "blocks": np.round(blocks(y), 7).tolist()}
    return now, cannot, [f"{len(now)} prints: core {t1 - t0:.0f} s, exports {time.time() - t1:.0f} s"]


def compare(old: dict, now: dict, cannot: dict) -> tuple[list[str], list[str], list[str]]:
    """Moved or vanished existing sounds, new sounds, and notes. Pure function, checked by self_test."""
    moved: list[str] = []
    fresh: list[str] = []
    notes: list[str] = []
    for name, was in old.get("prints", {}).items():
        new = now.get(name)
        if name in cannot:
            moved.append(f"{name}: no longer renders (refused: {cannot[name][:120]})")
            continue
        if new is None:
            moved.append(f"{name}: is missing from this run")
            continue
        if isinstance(was, str):
            if new != was:
                moved.append(f"{name}: samples differ")
        elif isinstance(new, str):
            moved.append(f"{name}: was blocks, is now a hash")
        elif new["frames"] != was["frames"] or new["format"] != was["format"]:
            moved.append(f"{name}: {was['frames']} frames {was['format']} -> {new['frames']} frames {new['format']}")
        else:
            import numpy as np

            a, b = np.array(was["blocks"]), np.array(new["blocks"])
            d = np.abs(a - b)
            i = np.unravel_index(d.argmax(), d.shape)
            if d.max() > TOLERANCE:
                moved.append(
                    f"{name}: worst block at {i[1] * 0.01:.2f} s, channel {i[2]}, off by {d.max():.5f} "
                    f"(rms there {float(a[0][i[1]][i[2]]):.5f})"
                )
    for name in now:
        if name not in old.get("prints", {}):
            fresh.append(name)
    old_refused = old.get("refused", {})
    still = sorted(n for n in cannot if n in old_refused)
    if still:
        notes.append(f"{len(still)} cases refused by the core still (first: {still[0]}: {cannot[still[0]][:90]})")
    return moved, sorted(fresh), notes


def reason_for(name: str, reasons: dict) -> str | None:
    """The written reason covering a print: its own name, its tool version or its song."""
    if name in reasons:
        return reasons[name]
    candidates = []
    if name.startswith("core ") and " #" in name:
        candidates.append(name.rsplit(" #", 1)[0])
    if name.startswith("export "):
        parts = name.split(" ", 1)[1].split("/")
        if len(parts) > 1:
            candidates += ["/".join(parts[:2]), parts[0], "export " + "/".join(parts[:2]), "export " + parts[0]]
    for key in candidates:
        if key in reasons:
            return reasons[key]
    return None


def missing_reasons(prints: dict, reasons: dict) -> list[str]:
    return sorted(name for name in prints if reason_for(name, reasons) is None)


def self_test() -> None:
    """The comparison itself can fail: each kind of change is reported."""
    base = {"prints": {"core a": "hash1", "export s/a.wav": {"frames": 10, "format": "FLOAT", "blocks": [[[0.5], [0.5], [0.0], [0.0], [0.0], [0.0]]]}}, "refused": {"core b": "boom"}}
    same, cannot = json.loads(json.dumps(base)), dict(base["refused"])
    now = dict(base["prints"])
    moved, fresh, _ = compare(base, now, cannot)
    assert not moved and not fresh, (moved, fresh)
    moved_now = dict(now)
    moved_now["core a"] = "hash2"
    moved, fresh, _ = compare(base, moved_now, cannot)
    assert moved and "samples differ" in moved[0] and not fresh
    newer = dict(now, **{"core c": "hash3"})
    moved, fresh, _ = compare(base, newer, cannot)
    assert fresh == ["core c"] and not moved
    cannot2 = dict(cannot, **{"core a": "boom"})
    moved, fresh, _ = compare(base, now, cannot2)
    assert moved and "no longer renders" in moved[0]
    revived = dict(now, **{"core b": "hash4"})
    moved, fresh, _ = compare(base, revived, cannot)
    assert fresh == ["core b"], fresh
    small = [[[0.5 + 1e-7], [0.5], [0.0], [0.0], [0.0], [0.0]]]
    now = json.loads(json.dumps(base["prints"]))
    now["export s/a.wav"]["blocks"] = small
    moved, fresh, _ = compare(base, now, cannot)
    assert not moved, moved
    reasons = {"core a": "first recording", "export s": "made up song"}
    assert missing_reasons(base["prints"], reasons) == []
    assert missing_reasons(dict(base["prints"], **{"core z": "hash"}), reasons) == ["core z"]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("repo", nargs="?", default=None, help="checkout to check (default: parent of tests/)")
    ap.add_argument("--prints", default=None, help="print file (default tests/sound_prints.json)")
    ap.add_argument("--write", action="store_true", help="record new prints; requires --reason")
    ap.add_argument("--reason", default="", help="why the new sounds were added (written into the print file)")
    ap.add_argument("--list", action="store_true", help="show coverage and what is not covered")
    args = ap.parse_args()
    repo = Path(args.repo).resolve() if args.repo else Path(__file__).resolve().parents[1]
    prints = Path(args.prints) if args.prints else repo / "tests/sound_prints.json"
    self_test()
    if args.list:
        table = json.loads((repo / "engine/tools.json").read_text(encoding="utf-8"))
        print(f"tools: {len(table['tools'])} versions in engine/tools.json")
        print(f"built-in synths: {', '.join(BUILTIN_SYNTHS)}")
        print("export songs: synths, mix, pan (older pan code), classic (older effects), strings (modelled), clips (edited), loop, wrap (loop tail from a stem), latency (two tool latencies in one return), end")
        for gap in not_covered(repo):
            print(f"not covered here: {gap}")
        return 0
    old = {}
    if prints.is_file():
        old = json.loads(prints.read_text(encoding="utf-8"))
    if old.get("format") != FORMAT and not args.write:
        print(f"{prints} is missing or not a format {FORMAT} print file; record it with --write --reason")
        return 1
    if old and not args.write:
        uncovered = missing_reasons(old.get("prints", {}), old.get("reasons", {}))
        if uncovered:
            print(f"{len(uncovered)} recorded prints have no written reason; add one to reasons in {prints}:")
            for name in uncovered[:10]:
                print("  " + name)
            return 1
    now, cannot, timing = collect(repo)
    print(timing[0])
    for gap in not_covered(repo):
        print(f"not covered here: {gap}")
    if args.write:
        source = old.get("prints", {})
        if not source and prints.is_file():
            pass
        moved = []
        for name, was in source.items():
            if name in cannot:
                moved.append(f"{name}: no longer renders (refused: {cannot[name][:120]})")
                continue
            new = now.get(name)
            if new is None:
                moved.append(f"{name}: is missing from this run")
                continue
            if isinstance(was, str):
                if new != was:
                    moved.append(f"{name}: samples differ")
            elif isinstance(new, str):
                moved.append(f"{name}: was blocks, is now a hash")
            elif new["frames"] != was["frames"] or new["format"] != was["format"]:
                moved.append(f"{name}: {was['frames']} frames {was['format']} -> {new['frames']} frames {new['format']}")
            else:
                import numpy as np

                d = np.abs(np.array(was["blocks"]) - np.array(new["blocks"]))
                if d.max() > TOLERANCE:
                    moved.append(f"{name}: blocks moved by {float(d.max()):.5f}")
        if moved:
            print("Can't record: an existing sound moved or vanished. Old songs must keep their sound;")
            print("a sound change needs a new tool version or synth name, not a new print.")
            for m in moved[:20]:
                print("  " + m)
            if len(moved) > 20:
                print(f"  ... and {len(moved) - 20} more")
            return 1
        fresh = sorted(name for name in now if name not in source)
        if fresh and not args.reason.strip():
            print("A new print needs a written reason. These are new:")
            for name in fresh[:20]:
                print("  " + name)
            if len(fresh) > 20:
                print(f"  ... and {len(fresh) - 20} more")
            print('Record them with: --write --reason "why these sounds are new"')
            return 1
        reasons = dict(old.get("reasons", {}))
        if fresh and args.reason.strip():
            for name in fresh:
                if " " in name and not name.startswith("export "):
                    group = name.rsplit(" #", 1)[0]
                elif name.startswith("export "):
                    group = "/".join(name.split(" ")[1].split("/")[:2])
                else:
                    group = name
                reasons[group] = args.reason.strip()
                reasons[name] = args.reason.strip()
        sha = ""
        try:
            import subprocess

            done = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True)
            if done.returncode == 0:
                sha = done.stdout.strip()
        except OSError:
            pass
        payload = {
            "format": FORMAT,
            "about": "Recorded sounds of every tool version and every built-in synth. tests/sound_prints.py compares every run. New prints need a written reason in reasons.",
            "recorded_commit": sha or old.get("recorded_commit", ""),
            "reasons": reasons,
            "prints": dict(sorted(now.items())),
            "refused": dict(sorted(cannot.items())),
        }
        prints.write_text(json.dumps(payload, separators=(",", ":")) + "\n", encoding="utf-8")
        print(f"recorded {len(now)} prints ({len(fresh)} new) in {prints}")
        return 0
    moved, fresh, notes = compare(old, now, cannot)
    for note in notes:
        print(note)
    for m in moved[:20]:
        print("MOVED " + m)
    if len(moved) > 20:
        print(f"... and {len(moved) - 20} more moved")
    for name in fresh[:20]:
        print("NEW " + name + " (a new print needs a written reason: --write --reason)")
    if len(fresh) > 20:
        print(f"... and {len(fresh) - 20} more new")
    if moved or fresh:
        print(f"{len(moved)} existing prints moved, {len(fresh)} new prints without a recorded print")
        return 1
    print(f"sound unchanged: {len(now)} prints, {len(cannot)} refused cases")
    return 0


if __name__ == "__main__":
    sys.exit(main())
