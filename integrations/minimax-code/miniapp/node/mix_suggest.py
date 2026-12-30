"""tools.suggest: the kinds that judge the mix. Each takes the mix actions object.

The judgement itself is in mix_judge (what is wrong), mix_features (what each
track sounds like, measured once) and mix_model (our own small model for a
track's job and for tone faults). Here it becomes proposals: operations that can
be kept as one Undo, a reason with numbers for each, and questions where the
evidence is thin.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import copy
import math
import os
from pathlib import Path
import sys

import numpy as np

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.append(_HERE)
import mix_features  # noqa: E402
import mix_judge  # noqa: E402
import mix_model  # noqa: E402

_KEPT: dict = {}
_KEEP_FILES = 400
# How many problems "check this mix" names; the rest are only counted.
_WORST = 8
# Said first in every check: where an agent starts, and what its proposal can't know.
_START_HERE = [
    "Start from this answer: every track was measured.",
    "A check changes no fader and proposes no tool. Each problem names the track, the place and a fix (suggested_db, or fix ops): apply it with tools.edit only when you measure or hear the fault, or the musician asks.",
    "Only with first: true is there a proposal, a first balance with its fixes. To leave one out, tools.keep with drop naming the track, and say what you measured or heard.",
    "questions are for the musician: a balance somebody made may be meant. Measure or listen (get.tools.measure, get.audio) before you change anything on one.",
    "Add a finding of your own only with a number from a measurement, or say it is by ear and whose.",
    "Tell the musician what you changed and what you left, each with its reason.",
]
_ARRAYS_VERSION = "3"
# Tracks measured at once. Each holds a few hundred MB while it is being measured.
_SIDE_BY_SIDE = 6


def _analyse(stem) -> dict:
    found = mix_features.analyse(stem)
    if mix_model.available():
        found["description"] = mix_model.describe(stem)
    return found


def measured(actions, args: dict, stems: dict) -> dict:
    """What each track sounds like; measured once per sound and kept with the song's
    data. The tracks not measured yet are measured side by side."""
    folder = None
    if args.get("data_dir") and args.get("song_id"):
        folder = actions.store_path(args).parent / "heard"
    keys = {name: mix_features.digest(stem) + "-" + _ARRAYS_VERSION for name, stem in stems.items()}
    found, missing = {}, {}
    for name, key in keys.items():
        if key in _KEPT:
            found[key] = _KEPT[key]
            continue
        if folder is not None:
            try:
                with np.load(folder / (key + ".npz")) as data:
                    found[key] = {item: data[item] for item in data.files}
                continue
            except (OSError, ValueError, KeyError):
                pass
        missing[key] = stems[name]
    if missing:
        with ThreadPoolExecutor(min(len(missing), os.cpu_count() or 1, _SIDE_BY_SIDE)) as pool:
            new = dict(zip(missing, pool.map(_analyse, missing.values())))
        found |= new
        if folder is not None:
            folder.mkdir(parents=True, exist_ok=True)
            for key, item in new.items():
                temp = folder / f"{key}.{os.getpid()}.tmp.npz"
                np.savez(temp, **item)
                os.replace(temp, folder / (key + ".npz"))
            old = sorted(folder.glob("*.npz"), key=lambda p: p.stat().st_mtime)[:-_KEEP_FILES]
            for path in old:
                path.unlink(missing_ok=True)
    if len(_KEPT) >= _KEEP_FILES:
        _KEPT.clear()
    _KEPT.update(found)
    return {name: found[key] for name, key in keys.items()}


def tracks_heard(actions, song: dict, box: dict, args: dict) -> dict:
    """Every heard track: its stem, measurements, loudness and job. The job comes
    from the sound first and the name second, and may be "other" for "don't know"."""
    given = args.get("roles") or {}
    if not isinstance(given, dict) or any(k not in (song.get("tracks") or {}) or v not in actions.a.ROLE_LU for k, v in given.items()):
        raise actions.bad(f"roles maps track names to one of: {', '.join(actions.a.ROLE_LU)}.")
    out = {}
    feats = measured(actions, args, box["stems"])
    for name, stem in box["stems"].items():
        feat = feats[name]
        level = mix_judge.gated(feat["kp"])
        if level is None:
            role = {"role": given.get(name) or mix_judge.role_from_name(name) or "other", "confidence": 0.0, "from": "given" if name in given else "nothing"}
        else:
            role = mix_judge.role_of(name, feat, given.get(name))
        out[name] = {"stem": stem, "feat": feat, "lufs": level, "role": role["role"], "role_from": role["from"], "confidence": role["confidence"]}
    return out


class Heard:
    """One song as heard, with its judgement. Shared by the kinds that need it."""

    def __init__(self, actions, args: dict, song: dict, box: dict):
        self.actions, self.args, self.song, self.box = actions, args, song, box
        self.tracks = tracks_heard(actions, song, box, args)
        self.bar_s, self.beats = actions.seconds_per_bar(song), actions.beats(song)
        lead = args.get("lead")
        lead = lead[6:] if isinstance(lead, str) and lead.startswith("track:") else lead
        if lead is not None and lead not in self.tracks:
            raise actions.bad(f"lead is one of the heard tracks: {', '.join(self.tracks)}.")
        given = dict(args.get("roles") or {})
        if lead is not None and self.tracks[lead]["role"] not in ("lead_vocal", "lead"):
            given[lead] = "lead"
        sounding = {n: t["feat"] for n, t in self.tracks.items() if t["lufs"] is not None}
        self.mix = mix_judge.Mix(sounding, self.passages(), given) if sounding else None
        if lead is None and self.mix is not None:
            lead = next((n for role in ("lead_vocal", "lead") for n in self.mix.names if self.mix.role[n]["role"] == role and not self.mix.disputed(n)), None)
        self.lead = lead
        beat_s = 60.0 / float(song["bpm"])
        self.judged = self.mix.judge(beat_s) if self.mix else {"problems": [], "questions": [], "dropped": [], "rows": {}, "own": [], "rest": [], "covered": []}

    def passages(self) -> list | None:
        out = []
        for part in self.song.get("sections") or []:
            a, b = (int(round(float(part[k]) * self.bar_s * 10)) for k in ("start_bar", "end_bar"))
            if b - a >= 10:
                out.append((part.get("name") or part.get("id"), a, b))
        return out if len(out) > 1 else None

    def place(self, step: int) -> dict:
        return self.actions.a.bar_beat(step * self.actions.a.HOP, self.bar_s, self.beats)

    def span(self, passage: int) -> dict:
        label, a, b = self.mix.sections[passage]
        first, last = a / 10 / self.bar_s, min(b, self.mix.steps) / 10 / self.bar_s
        # The tail after the last bar belongs to the last bar.
        total = max(1, int(self.song["bars"]))
        start = min(total, int(first + 0.25) + 1)
        return {"passage": label, "bars": [start, min(total, max(start, math.ceil(last - 0.25)))],
                "from": self.place(a), "to": self.place(min(b, self.mix.steps))}

    def against_lead(self, name: str) -> float | None:
        rows = self.judged["rows"]
        if name not in rows or self.lead not in rows:
            return None
        return rows[name]["level"] - rows[self.lead]["level"]

    def usual(self, name: str) -> list | None:
        """The usual range for this track's job, as LU against the lead."""
        rows = self.judged["rows"]
        if name not in rows:
            return None
        r = rows[name]
        shift = r["anchor"] - (rows[self.lead]["level"] if self.lead in rows else r["anchor"])
        return [round(r["mid"] - r["below"] + shift, 1), round(r["mid"] + r["above"] + shift, 1)]


def heard_mix(actions, args: dict, root: Path, song: dict) -> Heard:
    return Heard(actions, args, song, actions.hear(args, root, song, tracks_only=True))


# ---- levels ------------------------------------------------------------------


def in_words(name: str, lead: str | None, gap: float, step: float, outside: float) -> str:
    """What is wrong and what moves, without measuring terms. The size word goes by
    how far the track is outside the usual range, not by how far the move is."""
    way = "up" if step > 0 else "down"
    if abs(step) < 0.05:
        return f"{name}: stays where it is."
    size = "a little " if outside < 3 else "much " if outside > 8 else ""
    against = f" next to {lead}" if lead and name != lead else ""
    return f"{name}: {size}too {'quiet' if gap > 0 else 'loud'}{against}. {way.capitalize()} {abs(step):.1f} dB."


def _value(points: list, bar: float) -> float:
    return float(np.interp(bar, [p[0] for p in points], [p[1] for p in points]))


def _raised(points: list, start: float, end: float, step: float, ramp: float, bars: float) -> list:
    """A volume lane with `step` dB added between two bars, and short ramps outside."""
    held = lambda v: round(min(12.0, max(-60.0, v)), 2)
    out = [p for p in points if p[0] < start - ramp]
    if start - ramp >= 0:
        out.append([round(start - ramp, 5), held(_value(points, start - ramp))])
    out.append([round(start, 5), held(_value(points, start) + step)])
    out += [[p[0], held(p[1] + step)] for p in points if start < p[0] < end]
    out.append([round(end, 5), held(_value(points, end) + step)])
    if end + ramp <= bars:
        out.append([round(end + ramp, 5), held(_value(points, end + ramp))])
    out += [p for p in points if p[0] > end + ramp]
    return out


def _on_beat(bar: float, beats: float, bar_s: float) -> float:
    """The beat at a position, when one is within 150 ms of it."""
    nearest = round(bar * beats) / beats
    return nearest if abs(nearest - bar) * bar_s <= 0.15 else bar


def _core_mix(actions, song: dict) -> list:
    """Volume automation is heard in the export once the built-in mix makes it."""
    master = song.get("master") or {}
    if master.get("mix") != "core" and all(actions.n["_is_paw"](s) for s in master.get("fx") or []):
        return [{"op": "channel", "target": "master", "mix": "core"}]
    return []


_LEFT_ALONE = ("A check of the balance that is there, which may be meant: no fader is moved. In a song of "
               f"{mix_judge.NAMED_FROM} tracks or more a level fault is named with its place and a suggested move; everything else, and every "
               "level in a sparser song, is only asked about. For a first balance of a rough mix, pass first: true.")
_FIRST_BALANCE = ("A first balance, as asked: faders move towards what is usual for each job. On real songs it brings a rough mix "
                  "only a little nearer to how its musicians balanced it, so listen before you keep it.")


def first_balance(actions, args: dict) -> bool:
    """Whether a first balance is asked for. Without it no fader moves."""
    first = args.get("first", False)
    if first not in (True, False, "true", "false"):
        raise actions.bad("first is true or false.")
    return first in (True, "true")


def level_plan(heard: Heard, store: dict) -> dict:
    """Fader and passage moves for what is clearly out of place; questions for the rest."""
    actions, args, song, box = heard.actions, heard.args, heard.song, heard.box
    tracks = heard.tracks
    # A proposal moves no fader further than this, except the tracks named in `full`: a larger gap may be meant.
    limit = actions.number(args.get("max_db", 6.0), 1.0, 72.0, "max_db")
    full = args.get("full") or []
    full = [full] if isinstance(full, str) else full
    full = [n[6:] if isinstance(n, str) and n.startswith("track:") else n for n in full]
    if any(n not in tracks for n in full):
        raise actions.bad(f"full names heard tracks: {', '.join(tracks)}.")
    locked = [n for n, t in tracks.items() if t["lufs"] is not None and actions.locked(song, "track:" + n)]
    skipped = [{"track": n, "why": "silent"} for n, t in tracks.items() if t["lufs"] is None]
    skipped += [{"track": n, "why": "muted"} for n, t in (song.get("tracks") or {}).items() if n not in tracks]
    skipped += [{"track": n, "why": "locked; the others are set around it"} for n in locked]
    moves, questions, warnings, delta, raises = [], [], [], {}, []
    first = first_balance(actions, args)
    found = ([p for p in heard.judged["problems"] + heard.judged["questions"] if p["kind"] in ("level", "buried")]
             if first else heard.judged["within"] if heard.mix is not None else [])
    for item in found:
        name = item["track"]
        if name in locked:
            continue
        track = tracks[name]
        old = float(song["tracks"][name].get("gain_db", 0.0))
        gap = item["move_db"]
        step = gap if name in full else min(limit, max(-limit, gap))
        new = round(min(12.0, max(-60.0, old + step)), 2)
        step = new - old
        record = {"track": name, "integrated_lufs": track["lufs"], "role": track["role"], "target_lufs": track["lufs"] + step, "source": "render"}
        key = actions.remember(store, record)
        if not first and len(heard.mix.names) < mix_judge.NAMED_FROM:
            # In a song this sparse a check only asks, about a passage as about anything, and suggests no move.
            where = heard.span(item["sections"][0])
            there = heard.judged["own"][heard.mix.names.index(name)][item["sections"][0]]
            words = f"{name}: {'jumps out in' if item['direction'] == 'loud' else 'drops under the rest in'} {where['passage']}."
            questions.append(where | {"track": name, "role": track["role"], "role_from": track["role_from"], "from_db": old, "measurement": key,
                                      "confidence": round(item["confidence"], 2), "plain": words, "question": words + " On purpose?",
                                      "reason": f"{name} is read as {track['role'].replace('_', ' ')} ({track['role_from']}). It sits "
                                                f"{item['here_db']:+.1f} dB against the rest of the mix in {where['passage']} and "
                                                f"{item['clear_db']:+.1f} elsewhere. There it measures {there:.1f} LUFS."})
            continue
        move = {"track": name, "role": track["role"], "role_from": track["role_from"], "from_db": old, "to_db": new, "measurement": key,
                "confidence": round(item["confidence"], 2)}
        job = f"{name} is read as {track['role'].replace('_', ' ')} ({track['role_from']}). "
        if item["kind"] == "buried":
            where = heard.span(item["sections"][0])
            there = heard.judged["own"][heard.mix.names.index(name)][item["sections"][0]]
            jumps = item["direction"] == "loud"
            move |= where | {"gain_db": round(step, 2),
                             "plain": f"{name}: {'jumps out in' if jumps else 'drops under the rest in'} {where['passage']}. "
                                      f"{'Down' if step < 0 else 'Up'} {abs(step):.1f} dB there.",
                             "reason": job + f"It sits {item['here_db']:+.1f} dB against the rest of the mix in {where['passage']} and "
                                       f"{item['clear_db']:+.1f} elsewhere. There it measures {there:.1f} LUFS; "
                                       + (f"changed there only, to {there + step:.1f}." if first else
                                          f"the suggested move would put it at {there + step:.1f} there.")}
        elif not first:
            move |= {"reason": job + item["why"] + f" It measures {track['lufs']:.1f} LUFS; the suggested move would put it at {track['lufs'] + step:.1f}: "
                                                   f"fader {old:+.1f} → {new:+.1f} dB."}
        else:
            against, usual = heard.against_lead(name), heard.usual(name)
            place = ""
            if against is not None and name != heard.lead:
                place = f"It sits {against:+.1f} LU against {heard.lead}; usual for that job is {usual[0]:+.0f} to {usual[1]:+.0f}. "
                if usual[0] <= against <= usual[1]:
                    hidden = float(heard.judged["covered"][heard.mix.names.index(name)])
                    place += (f"That is inside the range; it is listed because the others hide {hidden * 100:.0f}% of it. " if gap > 0 else
                              f"That is inside the range; it is listed because little covers it (the others hide {hidden * 100:.0f}%). ")
            row = heard.judged["rows"].get(name)
            outside = max(0.0, row["beyond"]) if row else abs(gap)
            move |= {"plain": in_words(name, heard.lead, gap, step, outside),
                     "reason": job + place + f"It measures {track['lufs']:.1f} LUFS; the move puts it at {track['lufs'] + step:.1f}: "
                                              f"fader {old:+.1f} → {new:+.1f} dB."}
        if item["ask"]:
            move["question"] = (f"{name}: drops under the rest in {move['passage']}. On purpose?" if item["kind"] == "buried"
                                else f"{name}: possibly too {'quiet' if gap > 0 else 'loud'}. On purpose?")
            questions.append(move)
            continue
        if not first:
            # A check changes no fader: a fault is named with its place and the move that would fix it.
            there = f" in {move['passage']}" if item["kind"] == "buried" else ""
            fix = f"{'come down' if step < 0 else 'come up'} {abs(step):.1f} dB{' there' if there else ''}"
            what = (("jumps out" if item["direction"] == "loud" else "drops under the rest") + there if there
                    else f"far too {'quiet' if gap > 0 else 'loud'} for this mix")
            move |= {"fault": True, "plain": f"{name}: {what}.", "question": f"{name}: {what}. On purpose, or should it {fix}?"}
            questions.append(move)
            continue
        if name != heard.lead and item.get("voice_change_db") is not None and abs(item["voice_change_db"]) >= 0.5:
            move["voice_change_db"] = round(item["voice_change_db"], 1)
        if item["kind"] == "buried":
            raises.append((name, item["sections"][0], step))
        else:
            delta[name] = step
        if abs(gap) > limit + 0.05 and name not in full:
            move["beyond"] = {"to_db": round(min(12.0, max(-60.0, old + gap)), 2), "gap_db": round(gap, 2), "limit_db": limit}
            where_from = f" in {move['passage']}" if item["kind"] == "buried" else ""
            move["question"] = f"{name}: far {'below' if gap > 0 else 'above'} the rest{where_from}. On purpose?"
        elif name in full:
            move["full"] = True
        moves.append(move)

    if not first and heard.mix is not None:
        asked_already = {m["track"] for m in questions}
        questions += job_questions(heard, store, asked_already | set(locked))

    free = [n for n, t in tracks.items() if t["lufs"] is not None and n not in locked]

    def too_hot() -> float:
        total = None
        for name, track in tracks.items():
            stem = np.asarray(track["stem"], dtype=np.float64) * 10 ** (delta.get(name, 0.0) / 20)
            for moved, passage, step in raises:
                if moved == name:
                    _label, a, b = heard.mix.sections[passage]
                    stem[a * actions.a.HOP : b * actions.a.HOP] *= 10 ** (step / 20)
            total = stem if total is None else total + stem
        for wet in box["returns"].values():
            total = total + np.asarray(wet, dtype=np.float64)
        return float(np.max(np.abs(total)))

    trim, trim_why = 0.0, None
    if free and (delta or raises) and (song.get("master") or {}).get("ceiling_db") is None:
        peak = actions.a.db(too_hot())
        if peak > -1.0:
            trim = -round(peak + 1.0, 2)
            trim_why = (f"With these moves the sum would peak at {peak:+.1f} dBFS, so every fader also comes down by {-trim:.1f} dB. "
                        "This changes no balance.")
            if locked:
                warnings.append("A locked track can't come down with the rest, so the sum may still clip.")
    ops = []
    for name in free:
        step = delta.get(name, 0.0) + trim
        lane = (song["tracks"][name].get("automation") or {}).get("gain_db")
        passages = [(p, s) for n, p, s in raises if n == name]
        old = float(song["tracks"][name].get("gain_db", 0.0))
        new = round(min(12.0, max(-60.0, old + step)), 2)
        target = "track:" + name
        if abs(new - old) >= 0.05:
            ops.append({"op": "channel", "target": target, "gain_db": new})
        points = [[bar, round(min(12.0, max(-60.0, v + step)), 2)] for bar, v in lane] if lane else [[0.0, new]]
        for passage, amount in passages:
            _label, a, b = heard.mix.sections[passage]
            bars = float(song["bars"])
            ramp = 0.1 / heard.bar_s
            # A part starts on a beat; the passage was found in steps of 100 ms. Half the ramp lies on each side.
            start, end = (_on_beat(x / 10 / heard.bar_s, heard.beats, heard.bar_s) for x in (a, b))
            start, end = min(start + ramp / 2, bars), min(end - ramp / 2, bars)
            points = _raised(points, start, end, amount, ramp, bars)
        if passages or (lane and abs(step) >= 0.05):
            ops.append({"op": "automate", "target": target, "param": "gain_db", "points": points})
    if raises:
        ops += _core_mix(actions, song)
    return {"job": "first balance" if first else "check", "lead": heard.lead, "faders": _FIRST_BALANCE if first else _LEFT_ALONE, "moves": moves, "questions": questions, "skipped": skipped, "warnings": warnings,
            "trim_db": trim, **({"trim_why": trim_why} if trim_why else {}), "ops": ops}


def job_questions(heard: Heard, store: dict, skip: set) -> list:
    """One question for each job whose tracks together are out of the usual range: layers are one part."""
    rows, mix, song = heard.judged["rows"], heard.mix, heard.song
    if not rows:
        return []
    anchor = next(iter(rows.values()))["anchor"]
    by: dict = {}
    for name in rows:
        by.setdefault(mix.role[name]["role"], []).append(name)
    out = []
    for role, names in by.items():
        if any(n in skip or mix.disputed(n) for n in names):
            continue
        together = mix_judge.gated(mix.kp[[mix.names.index(n) for n in names]].sum(axis=0))
        if together is None:
            continue
        mid, below, above = mix_judge.RANGES[role]
        # Each of several layers sits lower than one track would, and together they add up to more.
        mid += (10.0 - mix_judge.LAYER_DB) * math.log10(len(names))
        off = together - anchor - mid
        if -below <= off <= above:
            continue
        name = max(names, key=lambda n: rows[n]["level"])
        step = round(-math.copysign(min(6.0, abs(off)), off), 2)
        old = float(song["tracks"][name].get("gain_db", 0.0))
        side = "louder" if off > 0 else "quieter"
        words = (f"{name}: {side} than usual for {role.replace('_', ' ')}." if len(names) == 1 else
                 f"The {len(names)} {role.replace('_', ' ')} tracks together are {side} than usual.")
        track = heard.tracks[name]
        key = heard.actions.remember(store, {"track": name, "integrated_lufs": track["lufs"], "role": role,
                                             "target_lufs": track["lufs"] + step, "source": "render"})
        # Nothing was read for a song this sparse, so no place for the fader is suggested.
        to = {"to_db": round(min(12.0, max(-60.0, old + step)), 2)} if len(mix.names) >= mix_judge.NAMED_FROM else {}
        out.append({"track": name, "tracks": names, "role": role, "role_from": track["role_from"], "from_db": old,
                    **to, "size_db": round(abs(float(off)), 1), "measurement": key,
                    "confidence": round(mix_judge.confidence(abs(off) - (above if off > 0 else below), mix.role[name]["confidence"]), 2),
                    "plain": words, "question": words + " On purpose?",
                    "reason": f"Together they sit {abs(off):.1f} LU {'above' if off > 0 else 'below'} the middle of what is usual for the job: "
                              + ", ".join(names) + "."})
    return sorted(out, key=lambda q: -q["size_db"])


def suggest_levels(actions, args: dict, project, root: Path, song: dict, store: dict) -> dict:
    heard = heard_mix(actions, args, root, song)
    plan = level_plan(heard, store)
    # The low cut is a tone move, so a check leaves it to whoever asks for it.
    return (with_low_cuts(heard, plan, store) if first_balance(actions, args) else plan) | unsure_jobs(heard)


def with_low_cuts(heard: Heard, plan: dict, store: dict) -> dict:
    """A bass that covers the kick is out of balance only at the bottom, which no
    fader mends, so the level proposal carries the low cut too."""
    cuts, ops = [], []
    for item in heard.judged["problems"]:
        if item["kind"] == "masking":
            entry, fixes = fault_entry(heard, item, store)
            if fixes:
                cuts.append(entry)
                ops += fixes
    if not cuts:
        return plan
    moved = [{"kind": "level", "track": m["track"], "move_db": m["to_db"] - m["from_db"]} for m in plan["moves"] if "gain_db" not in m]
    plan["ops"] = less_for_the_cut(heard, moved, plan["ops"] + ops)
    for entry in cuts:
        name = entry["track"]
        old = float(heard.song["tracks"][name].get("gain_db", 0.0))
        fader = next((op["gain_db"] for op in plan["ops"] if op["op"] == "channel" and op["target"] == "track:" + name and "gain_db" in op), old)
        move = next((m for m in plan["moves"] if m["track"] == name and "gain_db" not in m), None)
        words = entry["plain"] + " Low cut in its EQ."
        if move is None:
            # Balance lists and filters by move, so a cut alone is listed as one that leaves the fader.
            plan["moves"].append({"track": name, "role": heard.tracks[name]["role"], "role_from": heard.tracks[name]["role_from"], "from_db": old,
                                  "to_db": fader, "confidence": entry["confidence"], "measurement": entry["measurement"], "plain": words,
                                  "reason": entry["reason"]})
        else:
            move |= {"to_db": fader, "plain": f"{words} Fader {fader - move['from_db']:+.1f} dB.", "reason": f"{move['reason']} {entry['reason']}"}
    return plan


def unsure_jobs(heard: Heard) -> dict:
    """Tracks whose job is in doubt, said out loud so that whoever knows can settle it."""
    if heard.mix is None:
        return {}
    found = [{"track": n, "why": heard.mix.disputed(n)} for n in heard.mix.names if heard.mix.disputed(n)]
    if not found:
        return {}
    return {"unsure_jobs": found, "unsure_jobs_note": "A level is proposed for these only when they are out of range under both readings. "
                                                     "Pass roles to settle a job; a role you give always wins."}


# ---- tone and the other faults in one track's sound ----------------------------


def _bell(hz, f0: float, db: float, q: float):
    """Gain in dB of a bell at the frequencies `hz`, close enough to estimate its effect."""
    octaves = np.log2(np.maximum(hz, 1.0) / f0)
    return db / (1.0 + (2.0 * q * octaves * math.log(2)) ** 2)


def _takes_off(feat: dict, hz: float, db: float, q: float) -> float:
    """About how much loudness a cut takes off the whole track."""
    energy = feat["bands"].sum(axis=0, dtype=np.float64) * 10 ** (np.where(mix_features.BANDS < 80, -10.0, np.where(mix_features.BANDS > 2000, 4.0, 0.0)) / 10)
    after = energy * 10 ** (_bell(mix_features.BANDS, hz, db, q) / 10)
    return float(10 * math.log10(max(after.sum(), 1e-20) / max(energy.sum(), 1e-20)))


def _tool_op(actions, song: dict, name: str, tool: str, params: dict) -> dict:
    there = actions.has_tool(song, name, tool)
    target = "track:" + name
    if there:
        return {"op": "set", "target": target, "tool": there, "params": params}
    # A fix takes something away, so the tool must not turn the track back up to where it was.
    return {"op": "add", "target": target, "tool": tool, "auto_level": False, "params": params}


def _bands_on(actions, song: dict, name: str, bands: list) -> list:
    """EQ bands for a track, on top of those its EQ already has: a second cut at
    the same place adds to the first, and no band takes over another's id."""
    there = actions.has_tool(song, name, "paw:eq")
    stage = next((s for s in song["tracks"][name].get("fx") or [] if there and s.get("id") == there), {})
    old = {b.get("id"): b for b in (stage.get("params") or {}).get("bands") or []}
    out, taken = [], set(old)
    for band in bands:
        same = next((b for b in old.values() if b.get("type", "bell") == band["type"] and b.get("hz")
                     and abs(math.log2(b["hz"] / band["hz"])) <= 1 / 3), None)
        if same is not None and "db" not in band:
            # A pass filter has no gain to add to: the one there is kept at least as high and as steep.
            out.append(band | {"id": same["id"], "hz": max(same["hz"], band["hz"]),
                               "slope": max(str(same.get("slope") or band["slope"]), band["slope"], key=float)})
            continue
        if same is not None:
            out.append(band | {"id": same["id"], "hz": same["hz"], "db": round(max(-18.0, float(same.get("db", 0.0)) + band["db"]), 1)})
            continue
        key, n = band["id"], 2
        while key in taken:
            key, n = f"{band['id']}{n}", n + 1
        taken.add(key)
        out.append(band | {"id": key})
    return out


def fault_fix(heard: Heard, item: dict) -> tuple[str, list]:
    """What a fault is called in plain words, and the operations that mend it."""
    actions, song, name, kind = heard.actions, heard.song, item["track"], item["kind"]
    eq = actions.ready("paw:eq") is not None
    if kind in ("resonance", "harsh"):
        cut = -round(min(9.0, max(3.0, item["size_db"] * 0.6)), 1)
        band = {"id": "ring" if kind == "resonance" else "harsh", "type": "bell", "hz": round(item["hz"], 1), "db": cut, "q": 2.0}
        words = f"{name}: {'rings' if kind == 'resonance' else 'is harsh'} around {item['hz']:.0f} Hz."
        return words, [_tool_op(actions, song, name, "paw:eq", {"bands": _bands_on(actions, song, name, [band])})] if eq else []
    if kind == "masking":
        cut = -round(min(9.0, max(3.0, item["size_db"])), 1)
        band = {"id": "kickroom", "type": "low_shelf", "hz": 110.0, "db": cut, "q": 0.71}
        ops = [_tool_op(actions, song, name, "paw:eq", {"bands": _bands_on(actions, song, name, [band])})] if eq else []
        return f"{name}: covers {item['against']} at the bottom.", ops
    if kind == "sibilance":
        words = f"{name}: the s sounds jump out."
        try:
            import shape_suggest
        except ImportError:
            return words, []
        if actions.ready("paw:deess") is None:
            return words, []
        ops = shape_suggest.RULES["deess"]({name: heard.tracks[name]["stem"]})["ops"]
        params = ops[0]["params"] if ops else {"amount": 70.0, "range_db": 10.0}
        return words, [_tool_op(actions, song, name, "paw:deess", params)]
    if kind == "wide_low":
        words = f"{name}: its lows are spread wide and thin out in mono."
        return words, [_tool_op(actions, song, name, "paw:width", {"bass_mono_hz": 150.0})] if actions.ready("paw:width") else []
    if kind == "pumping":
        return (f"{name}: dips {item['size_db']:.0f} dB on every beat. If that isn't meant, ease the compressor or ducker that does it; "
                "when it is printed into the sound file, ride the volume up in the dips or print the part again without it."), []
    return f"{name}: {kind}.", []


_WHY = {
    "masking": "While the kick plays, its energy below 112 Hz is {size:.1f} dB above the kick's.",
    "sibilance": "Its consonant bursts are {size:.1f} dB stronger than usual against the sung level.",
    "wide_low": "Below 160 Hz its sides are within {width:.1f} dB of its middle.",
    "pumping": "Its level falls {size:.1f} dB on each beat and comes back before the next.",
}


def tone_why(heard: Heard, item: dict) -> str:
    """Why a range is taken for a fault, saying only what was measured."""
    if item.get("by") != "model":
        return f"Around {item['hz']:.0f} Hz it stands {item['size_db']:.1f} dB above both sides an octave away, and stays there while the notes move."
    seen = []
    if item["around_db"] >= 3:
        seen.append(f"it stands {item['around_db']:.1f} dB above what is around it in this track")
    if item["usual_db"] >= 3:
        seen.append(f"it is {item['usual_db']:.1f} dB stronger than is usual for {heard.mix.role[item['track']]['role'].replace('_', ' ')}")
    return f"Around {item['hz']:.0f} Hz {' and '.join(seen) or 'the range is strong'}; our model takes that for a fault more than for its sound."


def fault_entry(heard: Heard, item: dict, store: dict) -> tuple[dict, list]:
    name, kind = item["track"], item["kind"]
    words, ops = fault_fix(heard, item)
    unsure = item.get("by") == "model" and item["confidence"] < mix_judge.MODEL_FIX
    if heard.actions.locked(heard.song, "track:" + name) or unsure:
        ops = []
    reason = tone_why(heard, item) if kind in ("resonance", "harsh") else _WHY[kind].format(size=item["size_db"], width=-item.get("width_db", 0.0))
    entry = {"kind": kind, "track": name, "plain": words, "reason": reason, "size_db": round(item["size_db"], 1), "confidence": round(item["confidence"], 2)}
    if item.get("hz") is not None:
        entry["hz"] = round(item["hz"], 1)
    if unsure:
        entry["reason"] += f" Not in the proposal: cutting it unasked takes a confidence of {mix_judge.MODEL_FIX:.2f}. Kind tone offers the cut."
    for op in ops:
        for band in (op.get("params") or {}).get("bands") or []:
            loss = _takes_off(heard.tracks[name]["feat"], band["hz"], band["db"], band["q"])
            if name == heard.lead and loss <= -0.3:
                entry["voice_change_db"] = round(loss, 1)
            if loss <= (-0.3 if name == heard.lead else -1.0):
                entry["reason"] += f" The cut takes about {-loss:.1f} dB off the whole of {name}."
    entry["measurement"] = heard.actions.remember(store, {"track": name, "source": "render", "problem": kind, "measured_db": item["size_db"]})
    return entry, ops


def looked_at(seen: dict) -> dict:
    """One line per question on what was measured and where the limit is, so that
    no finding can be told from "not looked at"."""
    judge = mix_judge
    def most(kind, value=lambda v: v):
        found = seen.get(kind) or {}
        name = max(found, key=lambda n: value(found[n]), default=None)
        return (len(found), name, found.get(name))

    out = {"level": "Every heard track against the usual range for its job (the table).",
           "buried": "The lead voice or instrument passage by passage (the table's by_passage)."}
    n, name, v = most("sibilance")
    out["sibilance"] = (f"{n} voices. Highest s sounds: {name}, {v:+.1f} dB against the sung level; asked above {judge.S_ASK_DB:+.0f}, "
                        f"claimed above {judge.S_CLAIM_DB:+.0f}." if n else "No voice with clear s sounds to measure.")
    n, name, v = most("wide_low")
    out["wide_low"] = (f"{n} tracks carry the low end. Widest: {name}, sides {v:.1f} dB against the middle below 160 Hz; asked above "
                       f"{judge.WIDE_ASK_DB:.0f}, claimed above {judge.WIDE_CLAIM_DB:.0f}." if n else "No track carries enough low end to judge.")
    n, name, v = most("pumping", lambda v: v[0] * v[1])
    out["pumping"] = (f"{n} held tracks. Deepest regular dip: {name}, {v[0]:.1f} dB, on {v[1] * 100:.0f}% of beats; a finding needs "
                      f"{judge.PUMP_ASK_DB:.0f} dB on {judge.PUMP_SHARE * 100:.0f}% of beats, each about as deep." if n else "No held track long enough on the beat.")
    n, name, v = most("masking")
    out["masking"] = (f"Bass against kick below 112 Hz while the kick plays: {name} {v:+.1f} dB; asked above {judge.MASK_ASK_DB:+.0f}, "
                      f"claimed above {judge.MASK_CLAIM_DB:+.0f}. This misses many real cases." if n else "No kick and bass that play together.")
    n, name, v = most("tone", lambda v: v[0])
    out["resonance_and_harsh"] = (f"{n} tracks have a strong range. Most suspect: {name} at {v[1]:.0f} Hz, {v[0]:.2f}; asked from "
                                  f"{judge.MODEL_ASK}; claimed from {judge.MODEL_CLAIM} when harsh ({judge.MODEL_CLAIM_HITS} on drums and percussion) "
                                  f"and from {judge.MODEL_CLAIM_RING} when ringing, below 2500 Hz. "
                                  "Milder faults pass unseen." if n else "No range stands out in any track." if mix_judge.USE_MODEL and
                                  mix_model.available() else "Only very strong single ranges are found.")
    return out


def left_alone(heard: Heard, reported: set) -> str:
    """Tracks well outside their usual range that are neither named nor asked about."""
    why = {d["track"]: d["why_not"] for d in heard.judged["dropped"]}
    said = []
    for name, row in heard.judged["rows"].items():
        if row["beyond"] > 3 and name not in reported:
            side = "above" if row["off"] > 0 else "below"
            said.append(f"{name} ({row['beyond']:.0f} LU {side}; {why.get(name, 'what covers it, or doubt about its job, leaves it unclear')})")
    return f" Outside it and not reported: {', '.join(said[:5])}." if said else ""


def plays_bars(heard: Heard, name: str) -> list:
    """The bars in which a track plays, as ranges counted from 1."""
    spans = []
    for passage in sorted(heard.judged["own"][heard.mix.names.index(name)]):
        first, last = heard.span(passage)["bars"]
        if spans and first <= spans[-1][1] + 1:
            spans[-1][1] = max(spans[-1][1], last)
        else:
            spans.append([first, last])
    return spans


def less_for_the_cut(heard: Heard, problems: list, ops: list) -> list:
    """A track that is too loud and also gets a cut: the fader only does what the cut leaves."""
    out = list(ops)
    for entry in [p for p in problems if p["kind"] == "level" and p.get("move_db", 0) < 0]:
        name, target = entry["track"], "track:" + entry["track"]
        bands = [b for op in ops if op["target"] == target for b in (op.get("params") or {}).get("bands") or []]
        taken = -sum(_takes_off(heard.tracks[name]["feat"], b["hz"], b["db"], b["q"]) for b in bands)
        move = next((op for op in out if op["op"] == "channel" and op["target"] == target and "gain_db" in op), None)
        if taken < 1.0 or move is None:
            continue
        old = float(heard.song["tracks"][name].get("gain_db", 0.0))
        new = round(move["gain_db"] + min(taken, old - move["gain_db"]), 2)
        entry["move_db"] = round(new - old, 1)
        entry["plain"] = f"{name}: too loud, and the cut below takes about {taken:.1f} dB of that. Fader {new - old:+.1f} dB."
        out = [op for op in out if op is not move] + ([move | {"gain_db": new}] if old - new >= 0.5 else [])
    return out


def check(actions, args: dict, project, root: Path, song: dict, store: dict) -> dict:
    """"Check this mix": the worst few problems with place, size and confidence, and the facts behind them."""
    heard = heard_mix(actions, args, root, song)
    levels = level_plan(heard, store)
    by_track = {m["track"]: m for m in levels["moves"] + levels["questions"] if "passage" not in m}
    buried = [m for m in levels["moves"] + levels["questions"] if "gain_db" in m]
    problems, questions, ops, more = [], [], list(levels["ops"]), 0
    first, asked = first_balance(actions, args), []
    if not first:
        # The level findings of a check are the plan's own, not what differs from the usual ranges.
        for move in (m for m in levels["questions"] if m.get("fault")):
            passage = "gain_db" in move
            step = move["gain_db"] if passage else move["to_db"] - move["from_db"]
            entry = {"kind": "buried" if passage else "level", "track": move["track"], "direction": "quiet" if step > 0 else "loud",
                     "plain": move["plain"], "reason": move["reason"], "size_db": round(abs(step), 1), "suggested_db": round(step, 1),
                     "confidence": move["confidence"]}
            entry |= {k: move[k] for k in ("passage", "bars", "from", "to") if k in move} if passage else {"plays_in_bars": plays_bars(heard, move["track"])}
            problems.append(entry)
        for move in (m for m in levels["questions"] if not m.get("fault")):
            entry = {"kind": "buried" if "passage" in move else "level"}
            entry |= {k: move[k] for k in ("track", "tracks", "plain", "reason", "question", "confidence", "from", "to", "bars", "passage") if k in move}
            asked.append(entry if "passage" in move else entry | {"plays_in_bars": plays_bars(heard, move["track"])})
    for group, out in (("problems", problems), ("questions", questions)):
        for item in heard.judged[group]:
            name, kind = item["track"], item["kind"]
            if kind in ("level", "buried") and not first:
                continue
            if kind == "level":
                move = by_track.get(name)
                if move is None:
                    continue
                entry = {"kind": kind, "track": name, "direction": item["direction"], "plain": move["plain"], "reason": move["reason"],
                         "size_db": round(item["size_db"], 1), "move_db": round(move["to_db"] - move["from_db"], 1), "confidence": move["confidence"]}
                if "beyond" in move:
                    entry["full_move_db"] = move["beyond"]["gap_db"]
                    entry["reason"] += (f" The move stops at {move['beyond']['limit_db']:.0f} dB; the whole gap is "
                                        f"{abs(move['beyond']['gap_db']):.1f} dB. A gap that large is often meant, so ask before going further.")
                fixes = []
            elif kind == "buried":
                # Two passages can carry the same name, so the move is found by where it starts.
                start = heard.span(item["sections"][0])["from"]
                move = next((m for m in buried if m["track"] == name and m["from"] == start), None)
                if move is None:
                    continue
                entry = {"kind": kind, "track": name, "direction": "quiet", "passage": move["passage"], "bars": move["bars"],
                         "from": move["from"], "to": move["to"],
                         "plain": move["plain"], "reason": move["reason"], "size_db": round(item["size_db"], 1), "confidence": move["confidence"]}
                fixes = []
            else:
                entry, fixes = fault_entry(heard, item, store)
            if kind != "buried":
                entry["plays_in_bars"] = plays_bars(heard, name)
            if group == "questions":
                entry["question"] = entry["plain"] + " On purpose?"
                questions.append(entry)
                continue
            if len(problems) >= _WORST:
                more += 1
                continue
            problems.append(entry)
            if first or kind in ("level", "buried"):
                ops += fixes
            elif fixes:
                # A tone move on a balance somebody made is an unasked change too.
                entry["fix"] = fixes
    for name in {op["target"] for op in ops if op["op"] == "add"}:
        # Two fixes with the same tool on one track become one tool.
        for tool in {op["tool"] for op in ops if op["op"] == "add" and op["target"] == name}:
            same = [op for op in ops if op["op"] == "add" and op["target"] == name and op["tool"] == tool]
            if len(same) > 1 and "bands" in same[0]["params"]:
                same[0]["params"] = {"bands": _bands_on(actions, song, name[6:], [b for op in same for b in op["params"]["bands"]])}
                ops = [op for op in ops if not any(op is extra for extra in same[1:])]
    ops = less_for_the_cut(heard, problems, ops)
    passages, facts = [], []
    if heard.mix is not None:
        total = heard.mix.kp.sum(axis=0)
        for n, (label, a, b) in enumerate(heard.mix.sections):
            value = mix_judge.gated(total[a:b])
            span = heard.span(n)
            passages.append({"passage": span["passage"], "bars": span["bars"], "lufs": None if value is None else round(value, 1)})
        own, rest, tone = heard.judged["own"], heard.judged["rest"], heard.mix.seen.get("tone", {})
        for k, name in enumerate(heard.mix.names):
            against = heard.against_lead(name)
            role = heard.mix.role[name]
            typical = float(np.median(list(own[k].values()))) if own[k] else 0.0
            by_passage = [round(own[k][s] - rest[k][s]) if s in own[k] else None for s in range(len(heard.mix.sections))]
            against_itself = [round(own[k][s] - typical) if s in own[k] else None for s in range(len(heard.mix.sections))]
            strong = tone.get(name)
            level = heard.tracks[name]["lufs"]
            share = float(heard.judged["covered"][k])
            facts.append([name, role["role"], round(role["confidence"], 2), None if level is None else round(level, 1),
                          None if against is None else round(against, 1), heard.usual(name), round(share, 2),
                          heard.mix.covering(name) if share >= 0.25 else [], by_passage, against_itself,
                          None if strong is None else [round(strong[1]), round(strong[2], 1), round(strong[0], 2)]])
    low_mid = sum(float(t["feat"]["mid_low"].sum()) for t in heard.tracks.values())
    low_side = sum(float(t["feat"]["side_low"].sum()) for t in heard.tracks.values())
    checked = looked_at(heard.mix.seen) if heard.mix is not None else {}
    if checked:
        checked["level"] += left_alone(heard, {p["track"] for p in heard.judged["problems"] + heard.judged["questions"]})
    return {"found": f"{len(problems)} problems" + (f" and {more} smaller ones" if more else "") + f", {len(questions) + len(asked)} things to ask about.",
            "start_here": _START_HERE,
            "job": levels["job"], "lead": heard.lead, "faders": levels["faders"], "problems": problems,
            # Level questions have their own share, so they don't push out the ones about sound.
            "questions": questions[:_WORST] + asked[:_WORST], "passages": passages,
            "checked": checked,
            "low_end": {"side_against_mid_db": round(10 * math.log10((low_side + 1e-15) / (low_mid + 1e-15)), 1)},
            "tracks": {"columns": ["track", "job", "how_sure", "lufs", "lu_against_lead", "usual", "share_covered", "covered_by", "by_passage",
                                   "own_by_passage", "strongest_range"],
                       "meaning": {"usual": "LU against the lead where this job normally sits, if the rest is right; the lead's own row shows how far the lead is off",
                                   "share_covered": "share of the track that the others hide",
                                   "covered_by": "the one or two tracks that hide most of it",
                                   "by_passage": "dB against everything else while it plays, one value per passage in order; null where it rests",
                                   "own_by_passage": "its own level in each passage against what it usually is",
                                   "strongest_range": "[Hz, dB stronger than usual for its job, how likely a fault from 0 to 1]"},
                       "rows": facts},
            "skipped": levels["skipped"], "warnings": levels["warnings"], "trim_db": levels["trim_db"],
            **({"trim_why": levels["trim_why"]} if "trim_why" in levels else {}),
            **({"note": "The volume rides are only in the export with the built-in mix, so the proposal also switches the master to it."}
               if any(op.get("mix") == "core" for op in ops) else {}), **unsure_jobs(heard), "ops": ops}


def suggest_tone(actions, args: dict, project, root: Path, song: dict, store: dict) -> dict:
    """Resonances and harshness that stay while the notes move, and rumble."""
    heard = heard_mix(actions, args, root, song)
    chosen = actions.chosen(song, heard.tracks, args)
    ready = actions.ready("paw:eq") is not None
    findings, questions, ops = [], [], []
    for name in chosen:
        if heard.mix is None or name not in heard.mix.names:
            continue
        track = heard.tracks[name]
        bands = []
        for found in actions.a.tone_findings(track["stem"], track["role"]):
            if found["problem"] != "rumble":
                continue
            findings.append({"track": name, **found, "reason": found["text"] + ".",
                             "measurement": actions.remember(store, {"track": name, "source": "render", "findings": [found]})})
            bands.append({"id": "rumble", "type": "highpass", "hz": found["hz"], "slope": "24"})
        for group in ("problems", "questions"):
            for item in heard.judged[group]:
                if item["track"] != name or item["kind"] not in ("resonance", "harsh"):
                    continue
                cut = -round(min(9.0, max(3.0, item["size_db"] * 0.6)), 1)
                entry = {"track": name, "problem": "ringing" if item["kind"] == "resonance" else "harshness", "hz": round(item["hz"], 1),
                         "measured_db": round(item["size_db"], 1), "confidence": round(item["confidence"], 2),
                         "reason": tone_why(heard, item)}
                loss = _takes_off(track["feat"], item["hz"], cut, 2.0)
                if name == heard.lead and loss <= -0.3:
                    entry["voice_change_db"] = round(loss, 1)
                    entry["reason"] += f" The cut takes about {-loss:.1f} dB off the whole of {name}."
                entry["measurement"] = actions.remember(store, {"track": name, "source": "render", "problem": entry["problem"], "measured_db": item["size_db"]})
                if group == "questions":
                    entry["question"] = f"{name}: a strong range around {item['hz']:.0f} Hz. Is that its sound?"
                    questions.append(entry)
                    continue
                findings.append(entry)
                bands.append({"id": "ring" if item["kind"] == "resonance" else "harsh", "type": "bell", "hz": round(item["hz"], 1), "db": cut, "q": 2.0})
        if bands and ready:
            ops.append(_tool_op(actions, song, name, "paw:eq", {"bands": _bands_on(actions, song, name, bands)}))
    out = {"findings": findings, "questions": questions, "ops": ops}
    if findings and not ready:
        out["note"] = "The EQ is not built in this engine yet, so there is nothing to keep."
    return out


# ---- level over time -----------------------------------------------------------


def suggest_rider(actions, args: dict, project, root: Path, song: dict, store: dict) -> dict:
    name = actions.one_track(song, args)
    target_db = args.get("target_db")
    target_db = None if target_db is None else actions.number(float(target_db), -40.0, 40.0, "target_db")
    range_db = actions.number(float(args.get("range_db") or 6.0), 0.5, 12.0, "range_db")
    flat = copy.deepcopy(song)
    automation = dict(flat["tracks"][name].get("automation") or {})
    replaced = bool(automation.pop("gain_db", None))
    if automation:
        flat["tracks"][name]["automation"] = automation
    else:
        flat["tracks"][name].pop("automation", None)
    box = actions.hear(args, root, flat)
    own = box["stems"].get(name)
    if own is None:
        raise actions.bad(f"{name} is not heard in this mix, so there is nothing to ride.")
    rest = np.zeros_like(own, dtype=np.float64)
    for other, stem in box["stems"].items():
        if other != name:
            rest += stem
    for wet in box["returns"].values():
        rest += wet
    a = actions.a
    result = a.ride(own, rest, target_db=target_db, range_db=range_db)
    rows = result["phrases"]
    if not rows:
        return {"track": name, "moves": [], "ops": [], "skipped": [{"track": name, "why": "no phrases were found"}]}
    if max(abs(row["gain_db"]) for row in rows) < 0.5:
        return {"track": name, "target_db": result["target_db"], "moves": [], "ops": [],
                "skipped": [{"track": name, "why": "its phrases already sit within 0.5 dB of the target"}]}
    bar_s, beats = actions.seconds_per_bar(song), actions.beats(song)
    points = a.ride_points(rows, float(song["tracks"][name].get("gain_db", 0.0)), bar_s)
    key = actions.remember(store, {"track": name, "source": "render", "target_db": result["target_db"],
                                   "phrases": [{k: row[k] for k in ("from", "to", "level", "rest", "gain_db")} for row in rows]})
    moves = []
    for row in rows:
        against = None if row["rest"] is None else row["level"] - row["rest"]
        moves.append({"track": name, "from": a.bar_beat(row["from"] * a.HOP, bar_s, beats), "to": a.bar_beat(row["to"] * a.HOP, bar_s, beats),
                      "gain_db": row["gain_db"], "measurement": key,
                      "reason": (f"The phrase sits {against:+.1f} dB against the rest of the mix; where {name} is clear it sits {result['target_db']:+.1f} dB."
                                 if against is not None else f"The rest is silent here; the phrase measures {row['level']:.1f} LUFS.")})
    ops = [{"op": "automate", "target": "track:" + name, "param": "gain_db", "points": points}]
    core = _core_mix(actions, song)
    out = {"track": name, "target_db": result["target_db"], "range_db": range_db, "replaces_automation": replaced,
           "ignored_as_breath_or_noise": [{"from": a.bar_beat(s * a.HOP, bar_s, beats), "to": a.bar_beat(e * a.HOP, bar_s, beats)} for s, e in result["ignored"][:40]],
           "moves": moves, "ops": ops + core}
    if core:
        out["note"] = "The master changes to the built-in mix, so the export plays the volume automation."
    return out


def _cover(front: dict, behind: dict, low: float, high: float) -> dict | None:
    """While `front` sounds in a range, how often `behind` is close enough there to cover it."""
    wanted = (mix_features.BANDS >= low) & (mix_features.BANDS <= high)
    a, b = (f["bands"][:, wanted].sum(axis=1, dtype=np.float64) for f in (front, behind))
    n = min(len(a), len(b))
    a, b = a[:n], b[:n]
    if not n or a.max() < 1e-7 or b.max() < 1e-7:
        return None
    on = a > a.max() * 0.03
    both = on & (b > b.max() * 0.03)
    if not on.any() or not both.any():
        return None
    close = both & (b > a * 0.25)
    db = lambda x: 10 * math.log10(max(float(x), 1e-12))
    return {"range_hz": [low, high], "overlap_share": float(close.sum() / on.sum()), "front_db": db(a[both].mean()), "behind_db": db(b[both].mean()),
            "key_db": db(np.percentile(a[on], 90)), "behind_sounds": float(both.sum() / max(1, (b > b.max() * 0.03).sum()))}


def suggest_duck(actions, args: dict, project, root: Path, song: dict, store: dict) -> dict:
    """Lower one track under another only where it covers it, only in the range
    that does, and only while it plays."""
    heard = heard_mix(actions, args, root, song)
    tracks = heard.tracks
    source = args.get("from")
    source = source[6:] if isinstance(source, str) and source.startswith("track:") else source
    wanted = args.get("targets")
    amount = args.get("amount_db")
    amount = None if amount is None else actions.number(float(amount), 0.5, 24.0, "amount_db")
    LOW, VOICE = (30.0, 125.0), (1000.0, 4000.0)
    pairs = []
    if source is not None:
        if source not in tracks:
            raise actions.bad(f"from is one of the heard tracks: {', '.join(tracks)}.")
        names = [str(t).removeprefix("track:") for t in wanted] if isinstance(wanted, list) else [n for n in tracks if n != source]
        low = tracks[source]["role"] in ("kick", "bass")
        pairs = [(source, n, LOW if low else VOICE, amount or (5.0 if low else 3.0), isinstance(wanted, list)) for n in names if n in tracks]
    else:
        roles = lambda *r: [n for n, t in tracks.items() if t["role"] in r]
        pairs += [(k, b, LOW, amount or 5.0, False) for k in roles("kick") for b in roles("bass")]
        pairs += [(v, o, VOICE, amount or 3.0, False) for v in roles("lead_vocal") for o in roles("guitar", "keys", "pad", "strings", "lead")]
    eq = actions.ready("paw:eq") is not None
    moves, skipped, ops, plain = [], [], [], {}
    for front, behind, band, cut, asked in pairs:
        found = _cover(tracks[front]["feat"], tracks[behind]["feat"], *band)
        if found is None:
            skipped.append({"track": behind, "why": f"never sounds with {front} between {band[0]:.0f} and {band[1]:.0f} Hz"})
            continue
        if actions.locked(song, "track:" + behind):
            skipped.append({"track": behind, "why": "locked"})
            continue
        if found["overlap_share"] < 0.3 and not asked:
            skipped.append({"track": behind, "why": f"stays clear of {front} between {band[0]:.0f} and {band[1]:.0f} Hz"})
            continue
        key = actions.remember(store, {"front": front, "behind": behind, "source": "render", **found})
        moves.append({"from": front, "track": behind, "target": behind, "amount_db": float(cut), "range_hz": list(band), "measurement": key,
                      "reason": f"While {front} plays between {band[0]:.0f} and {band[1]:.0f} Hz, {behind} is close enough to cover it "
                                f"{found['overlap_share'] * 100:.0f}% of the time, at {found['behind_db']:.1f} dB against {found['front_db']:.1f} dB. "
                                f"Only that range comes down, and it comes back when {front} stops."})
        if not eq:
            plain.setdefault((front, float(cut)), []).append(behind)
            continue
        low = band == LOW
        item = {"id": "duck-" + "".join(c if c.isalnum() else "-" for c in front)[:24], "moves": True, "range_db": -float(cut), "ratio": 4.0,
                "type": "low_shelf" if low else "bell", "hz": 110.0 if low else 2000.0, "q": 0.71,
                "threshold_db": round(max(-60.0, min(-6.0, found["key_db"] - (14.0 if low else 10.0))), 1),
                "attack_ms": 3.0 if low else 15.0, "release_ms": 90.0 if low else 220.0, "key": {"track": front}}
        tool_id = "duck-eq-" + "".join(c if c.isalnum() else "-" for c in front)[:24]
        chain = song["tracks"][behind].get("fx") or []
        there = any(isinstance(s, dict) and s.get("id") == tool_id for s in chain)
        ops.append({"op": "set", "target": "track:" + behind, "tool": tool_id, "params": {"bands": [item]}} if there else
                   {"op": "add", "target": "track:" + behind, "tool": "paw:eq", "id": tool_id, "params": {"bands": [item]}})
    ops += [{"op": "duck", "from": front, "targets": targets, "amount_db": cut} for (front, cut), targets in plain.items()]
    return {"moves": moves, "skipped": skipped, "tool": "paw:eq" if eq else actions.duck_tool(), "ops": ops}


def suggest_comp(actions, args: dict, project, root: Path, song: dict, store: dict) -> dict:
    """A compressor where one part's phrases swing within a passage. A part that
    is quieter in a whole passage is a matter for volume, not compression."""
    heard = heard_mix(actions, args, root, song)
    a = actions.a
    ready = actions.ready("paw:comp") is not None
    findings, ops = [], []
    for name in actions.chosen(song, heard.tracks, args):
        track = heard.tracks[name]
        if track["role"] in ("kick", "snare", "hats", "percussion", "drums", "fx") and not args.get("target"):
            continue
        step_powers = a.powers(track["stem"])
        kept, _ignored = a.phrases(track["stem"])
        parts = heard.mix.sections if heard.mix is not None else [("", 0, len(step_powers))]
        swing, levels = 0.0, []
        for _label, start, end in parts:
            inside = [v for v in (a.gated(step_powers[s:e]) for s, e in kept if start <= s < end) if v is not None]
            if len(inside) >= 3:
                value = float(np.percentile(inside, 90) - np.percentile(inside, 10))
                if value > swing:
                    swing, levels = value, inside
        if swing <= 6.0:
            continue
        key = actions.remember(store, {"track": name, "source": "render", "phrase_lufs": levels, "swing_db": swing})
        findings.append({"track": name, "problem": "level_swings", "measured_db": swing, "limit_db": 6.0, "measurement": key,
                         "reason": f"Its phrases differ by {swing:.1f} dB within one passage (loudest to quietest tenth)."})
        if ready and not actions.has_tool(song, name, "paw:comp"):
            # With follow_input, -18 dB is the track's own average level, whatever its fader says.
            ops.append({"op": "add", "target": "track:" + name, "tool": "paw:comp",
                        "params": {"ratio": 2.5, "attack_ms": 15.0, "release_ms": 150.0, "follow_input": True, "threshold_db": -20.0}})
    out = {"findings": findings, "ops": ops}
    if findings and not ready:
        out["note"] = "The compressor is not built in this engine yet. The rider (kind rider) can even out these phrases now."
    return out
