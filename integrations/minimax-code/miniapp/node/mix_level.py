"""Bringing a track, a clip or the export to a target level as ordinary song settings:
a fader or clip gain while the peaks stay under the ceiling, else the limiter's
loudness mode. Nothing is written to a sound file, so one Undo takes it back and
the originals stay as they are. Measurements are the ones of Tools/finishing.py
(ITU-R BS.1770)."""

from __future__ import annotations

# mode: (lowest, highest target, unit)
RANGES = {"loudness": (-36.0, -5.0, "LUFS"), "peak": (-60.0, 0.0, "dBTP")}
HELP = ("{op:'level', target:'track:<name>'|'master', to, mode?:'loudness'|'peak', ceiling_db?, tolerance?, clip?}: "
        "brings the track, or with master the export, to `to` (LUFS, or dBTP with mode peak), by gain while the peaks stay "
        "under ceiling_db (-1), else through a limiter. clip (from 0) levels one clip of an audio track by its own gain.")
_FIELDS = {"op", "target", "to", "mode", "ceiling_db", "tolerance", "clip"}
_LIMITER = "level"


def expand(mix, args: dict, project, root, song: dict, ops, default) -> tuple[list, list]:
    """The operations with every level op turned into the settings that reach it,
    and a report of before and after for each."""
    if not isinstance(ops, list) or not any(isinstance(op, dict) and op.get("op") == "level" for op in ops):
        return ops, []
    out: list = []
    reports: list = []
    for op in ops:
        if not isinstance(op, dict) or op.get("op") != "level":
            out.append(op)
            continue
        current = mix.apply_ops(project, root, song, out, default)[0] if out else song
        concrete, report = _one(mix, args, project, root, current, op, default)
        out.extend(concrete)
        reports.append(report)
    if not out:
        raise mix.bad(" ".join(report["reason"] for report in reports), "no_change")
    return out, reports


def _one(mix, args: dict, project, root, song: dict, op: dict, default) -> tuple[list, dict]:
    stray = sorted(set(op) - _FIELDS)
    if stray:
        raise mix.bad(f"The level operation does not take '{stray[0]}'. It is: {HELP}")
    target = mix.target(song, op.get("target", default))
    if target.startswith("return:"):
        raise mix.bad("level works on a track, one of its clips, or master (the export).")
    mix.unlocked(song, target)
    mode = op.get("mode", "loudness")
    if mode not in RANGES:
        raise mix.bad("mode is loudness or peak.")
    low, high, unit = RANGES[mode]
    if op.get("to") is None:
        raise mix.bad("level needs to, the target in LUFS (mode loudness) or dBTP (mode peak).")
    asked = {"target": target, "mode": mode, "to": mix.number(op["to"], low, high, "to"), "unit": unit,
             "ceiling": mix.number(op.get("ceiling_db", -1.0), -24.0, 0.0, "ceiling_db"),
             "tolerance": mix.number(op.get("tolerance", 0.1), 0.02, 3.0, "tolerance")}
    try:
        import finishing
    except ImportError as exc:
        raise mix.bad("This engine can't bring a level to a target yet.", "engine_unavailable") from exc
    if op.get("clip") is not None:
        return _clip(mix, finishing, project, root, song, asked, op["clip"])
    return _channel(mix, finishing, args, project, root, song, asked, default)


def _report(mix, asked: dict, before: dict, after: dict, limited: bool, reason: str, note: str = "") -> dict:
    name = "lufs" if asked["mode"] == "loudness" else "true_peak_dbtp"
    within = abs(after[name] - asked["to"]) <= asked["tolerance"] + 0.005
    report = {"target": asked["target"], "mode": asked["mode"], "to": asked["to"], "tolerance": asked["tolerance"],
              "before": before, "after": after, "gain_db": round(after[name] - before[name], 2), "limited": limited,
              "within": within, "reason": reason}
    if note or not within:
        report["note"] = note or "The target is louder than this material can get under the ceiling."
    return report


def _name(target: str) -> str:
    return "The export" if target == "master" else target.split(":", 1)[1]


def _channel(mix, finishing, args: dict, project, root, song: dict, asked: dict, default) -> tuple[list, dict]:
    target, mode, to, unit, ceiling = (asked[k] for k in ("target", "mode", "to", "unit", "ceiling"))
    measured = "lufs" if mode == "loudness" else "true_peak_dbtp"

    def measure(version: dict) -> dict:
        audio = mix.audio_of(mix.hear(args, root, version), target)
        if audio is None:
            raise mix.bad(f"{_name(target)} is not heard in this mix (muted, or another track is soloed), so it has no level to move.")
        values = finishing.measure(audio)
        if values[measured] is None:
            raise mix.bad(f"{_name(target)} is silent, so it has no level to move.")
        return values

    before = measure(song)
    said = f"{_name(target)} measured {before[measured]:.1f} {unit}"
    if abs(to - before[measured]) <= asked["tolerance"]:
        return [], _report(mix, asked, before, before, False, f"{said}, which already is {to:.1f} {unit} within {asked['tolerance']:g}.")
    holder, key = mix.holder(song, target)
    old = float(holder.get("gain_db", 0.0))
    gain = to - before[measured]
    master = song.get("master") or {}

    if target == "master" and mode == "loudness" and master.get("normalize"):
        # The export already normalises: its own target is the setting to change.
        ops = [{"op": "channel", "target": "master", "loudness_target_lufs": to, "true_peak_ceiling_dbtp": max(-30.0, ceiling)}]
        after = measure(mix.apply_ops(project, root, song, ops, default)[0])
        return ops, _report(mix, asked, before, after, False, f"{said}; the export's loudness target is set to {to:.1f} {unit}.")

    peak = before["true_peak_dbtp"]
    limited = mode == "loudness" and peak + gain > ceiling - 0.05
    lane = None if target == "master" else (holder.get("automation") or {}).get("gain_db")

    def fader(value: float) -> list:
        value = round(value, 2)
        if value == old:
            return []
        if not -60.0 <= value <= 12.0:
            raise mix.bad(f"{_name(target)} would need its fader at {value:+.1f} dB to reach {to:.1f} {unit}; faders go from -60 to +12 dB.")
        out = [{"op": "channel", "target": target, "gain_db": value}]
        if lane:
            out.append({"op": "automate", "target": target, "param": "gain_db",
                        "points": [[bar, round(min(12.0, max(-60.0, v + value - old)), 2)] for bar, v in lane]})
        return out

    if not limited:
        setting = old + gain

        def build(value: float) -> list:
            return fader(value)
    else:
        tool = mix.ready("paw:limit")
        controls = {c["name"] for c in tool["controls"]} if tool else set()
        if not {"mode", "target_lufs"} <= controls:
            raise mix.bad(f"{said} and peaks at {peak:.1f} dBTP, so {to:.1f} {unit} needs a limiter, and this engine has none that aims for a loudness yet. "
                          f"By gain alone it reaches {before[measured] + ceiling - peak:.1f} {unit}.")
        chain = holder.get(key) if isinstance(holder.get(key), list) else []
        there = next((s for s in chain if isinstance(s, dict) and s.get("id") == _LIMITER), None)
        if there is not None and there.get("fx") != "paw:limit":
            raise mix.bad(f"{_name(target)} has another tool with the id '{_LIMITER}', which level uses for its limiter.")
        # The limiter sits before the fader, so it aims that much higher or lower.
        level = old + max(0.0, (to - old) - -5.0) + min(0.0, (to - old) - -36.0)
        setting = round(to - level, 2)

        def build(value: float) -> list:
            params = {"mode": "loudness", "target_lufs": round(min(-5.0, max(-36.0, value)), 2),
                      "ceiling_db": round(min(0.0, max(-24.0, ceiling - level)), 2)}
            stage = ({"op": "set", "target": target, "tool": _LIMITER, "params": params} if there is not None
                     else {"op": "add", "target": target, "tool": "paw:limit", "id": _LIMITER, "params": params})
            return [stage, *fader(level)]

    ops = build(setting)
    after = measure(mix.apply_ops(project, root, song, ops, default)[0])
    # What follows the change (pan, the master's limiter) can leave it short: ask for that much more, at most twice.
    for _attempt in range(2):
        miss = to - after[measured]
        if abs(miss) <= asked["tolerance"]:
            break
        setting += miss
        again = build(setting)
        if again == ops or not again:
            break
        ops = again
        after = measure(mix.apply_ops(project, root, song, ops, default)[0])
    how = "a limiter brings it" if limited else f"the fader moves {old:+.1f} → {round(setting, 2):+.1f} dB, which brings it"
    return ops, _report(mix, asked, before, after, limited, f"{said} with its peak at {peak:.1f} dBTP; {how} to {after[measured]:.1f} {unit}.")


def _clip(mix, finishing, project, root, song: dict, asked: dict, index) -> tuple[list, dict]:
    target, mode, to, unit, ceiling = (asked[k] for k in ("target", "mode", "to", "unit", "ceiling"))
    if target == "master":
        raise mix.bad("clip belongs to a track.")
    name = target.split(":", 1)[1]
    track = song["tracks"][name]
    clips = track.get("clips") or []
    if not clips:
        raise mix.bad(f"{name} has no clips.")
    if not isinstance(index, int) or isinstance(index, bool) or not 0 <= index < len(clips):
        raise mix.bad(f"{name} has {len(clips)} clips; clip is 0 to {len(clips) - 1}.")
    if track.get("kind") != "stem" and (track.get("engine") or {}).get("type") != "audio":
        raise mix.bad(f"{name} plays notes, so its clips have no sound of their own to level. Level the track.")
    import daw

    clip = clips[index]
    source = daw._load_audio_stereo_48k(project.resolve_song_asset(root, project.clip_source(track, clip)), root / ".paw_cache")
    piece = daw._clip_segment(source, clip, mix.seconds_per_bar(song), daw._clip_timing(track, float(song["bpm"])))
    if piece is None:
        raise mix.bad("That clip is trimmed to nothing, so it has no level to move.")
    piece = daw._apply_fade(piece.copy(), float(clip.get("fade_in_s", 0.0)), float(clip.get("fade_out_s", 0.0)))
    raw = finishing.measure(piece)
    measured = "lufs" if mode == "loudness" else "true_peak_dbtp"
    if raw[measured] is None:
        raise mix.bad("That clip is silent, so it has no level to move.")
    old = float(clip.get("gain_db", 0.0))

    def at(gain: float) -> dict:
        return {key: None if value is None else round(value + gain, 2) for key, value in raw.items()}

    new = round(to - raw[measured], 2)
    before, after = at(old), at(new)
    said = f"Clip {index} of {name} measured {before[measured]:.1f} {unit}"
    if abs(new - old) <= asked["tolerance"]:
        return [], _report(mix, asked, before, before, False, f"{said}, which already is {to:.1f} {unit} within {asked['tolerance']:g}.")
    if mode == "loudness" and after["true_peak_dbtp"] > ceiling + 0.005:
        raise mix.bad(f"At {to:.1f} {unit} this clip would peak at {after['true_peak_dbtp']:+.1f} dBTP, over the {ceiling:g} dBTP ceiling, and a clip has no limiter. "
                      "Aim lower, or level the whole track.")
    if not -60.0 <= new <= 24.0:
        raise mix.bad(f"The clip would need {new:+.1f} dB of gain; a clip takes -60 to +24 dB.")
    return ([{"op": "clip_gain", "target": target, "clip": index, "gain_db": new}],
            _report(mix, asked, before, after, False, f"{said}; its gain moves {old:+.1f} → {new:+.1f} dB, which brings it to {after[measured]:.1f} {unit}."))


def low(mix, args: dict, project, root, song: dict, store: dict) -> dict:
    """The range your own references keep their low end in, next to where this mix has it."""
    named = args.get("references") or args.get("reference") or ((song.get("master") or {}).get("reference") or {}).get("path")
    named = [named] if isinstance(named, str) else named
    if not isinstance(named, list) or not 1 <= len(named) <= 8 or not all(isinstance(path, str) and path for path in named):
        raise mix.bad("low compares this mix's low end with your own reference files. Give references: one to eight sound files, in the song folder or by full path.")
    try:
        import mastering
    except ImportError as exc:
        raise mix.bad("This engine can't read a low-end range from references yet.", "engine_unavailable") from exc
    import compare
    from pathlib import Path

    sounds = []
    for path in named:
        clean = mix.n["_clean_reference"](project, root, {"path": path})["path"]
        found = Path(clean) if Path(clean).is_absolute() else project.resolve_song_asset(root, clean)
        sounds.append(compare.decode(found, 0.0, None))
    window = mix.passage(song, args)
    try:
        guide = mastering.low_guide(sounds)
        now = mastering.analyze(mix.hear(args, root, song)["master"][window["from"] : window["to"]])
    except ValueError as exc:
        raise mix.bad(str(exc)) from exc
    measured = {"low_level_db": now["balance_db"]["low"], "low_crest_db": now["low_crest_db"]}
    key = mix.remember(store, {"source": "render", "measured": measured, "guide": guide})
    who = "your reference keeps" if guide["references"] == 1 else f"your {guide['references']} references keep"
    findings = []
    for name, what, more, less in (("low_level_db", "low end against the rest of the sound", "heavier", "thinner"),
                                   ("low_crest_db", "low end's peaks above its average", "spikier", "flatter")):
        low_end, high_end = guide[name]
        value = measured[name]
        if low_end - 0.5 <= value <= high_end + 0.5:
            continue
        side = more if value > high_end else less
        findings.append({"target": "master", "problem": name[:-3], "measured_db": value, "range_db": [low_end, high_end], "measurement": key,
                         "reason": f"The mix's {what} is {value:.1f} dB; {who} it between {low_end:.1f} and {high_end:.1f} dB, so this mix is {side} there."})
    out = {"guide": guide, "measured": measured, "measurement": key, "findings": findings, "ops": []}
    if not findings:
        out["note"] = "The low end is within 0.5 dB of the range of your references."
    return out | mix.heading(window)
