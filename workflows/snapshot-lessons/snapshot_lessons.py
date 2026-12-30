"""Read-only evidence of which musical edits survived a snapshot choice.

Compare a song's "before" snapshot with alternatives, the chosen one and the
revisions that followed it. Each edit is reported as retained, adjusted,
reversed, not taken, adopted later or unknown, with exact values, the
section it sits in and the strongest claim the history supports.

Opt-in and local. It reads Git objects only: no working tree, index, undo
journal, render or Studio file is opened or written, and nothing is stored.
It reports evidence for one song; it does not produce rules, preferences or
reasons.
"""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import subprocess as sp
import sys

import mido

FORMAT = "pawmusic-snapshot-lessons/1"
SCOPE_FORMAT = "pawmusic-scope/1"
KINDS = ("midi", "stem")
CHOOSERS = ("musician", "agent", "unstated")
STATUSES = ("retained", "adjusted", "reversed", "not_taken", "adopted_later", "shared", "unknown")
AUTOMATIC = ((re.compile(r"^Initialize song "), "automatic: song initialisation"),
             (re.compile(r"^Recovered five stems$"), "automatic: stem recovery"))
SKIP = {"id", "source", "locked", "lock_sha256", "provenance", "automation"}
FLAT = {"engine", "sends"}
EPS = 1e-6
MISSING, NOT_CAPTURED = "<missing>", "<not captured>"
UNAVAILABLE = [
    "Who made each snapshot: every pawmusic commit has the same author, so actor is not in the history.",
    "Why anything changed: commit messages are free text and are shown, not interpreted.",
    "Listening: nothing here was heard; no level or sound judgement is made.",
    "Studio's per-action journal (user or agent per action) lives outside the song history and is not read.",
    "Edits made and undone between two snapshots, renders and playback are not in the history.",
]
LIMITS = ("Evidence for this song and these snapshots only. "
          "Not a rule, a preference or a reason, and not approval of anything an agent changed.")


class Abstain(Exception):
    """Not enough evidence to say anything."""


# ---- Git, read-only ------------------------------------------------------------------------------

def _git(root: Path, *args: str, ok=(0,)) -> sp.CompletedProcess[bytes]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0", GIT_NO_REPLACE_OBJECTS="1")
    cp = sp.run(["git", "-C", str(root), "-c", "core.fsmonitor=false", *args], capture_output=True,
                stdin=sp.DEVNULL, env=env, timeout=60)
    if cp.returncode not in ok:
        raise Abstain(f"git {args[0]} failed: {cp.stderr.decode('utf-8', 'replace').strip()[:200]}")
    return cp


def _resolve(root: Path, ref: str) -> str:
    if not isinstance(ref, str) or not ref or ref.startswith("-") or re.search(r"[\s\x00-\x1f]", ref):
        raise Abstain(f"Not a snapshot reference: {ref!r}")
    cp = _git(root, "rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}", ok=(0, 1))
    if cp.returncode:
        raise Abstain(f"Unknown snapshot: {ref}")
    return cp.stdout.decode().strip()


def _is_ancestor(root: Path, a: str, b: str) -> bool:
    return _git(root, "merge-base", "--is-ancestor", a, b, ok=(0, 1)).returncode == 0


def _blob(root: Path, oid: str) -> bytes:
    return _git(root, "cat-file", "blob", oid).stdout


def _state(root: Path, commit: str, cache: dict) -> dict:
    if commit in cache:
        return cache[commit]
    files = {}
    for entry in _git(root, "ls-tree", "-r", "-z", "--full-tree", commit).stdout.split(b"\0"):
        if entry:
            meta, path = entry.split(b"\t", 1)
            files[path.decode("utf-8", "replace")] = meta.split()[2].decode()
    manifest = None
    if "snapshot.json" in files:
        try:
            manifest = json.loads(_blob(root, files["snapshot.json"]))
        except ValueError:
            manifest = None
        if not isinstance(manifest, dict) or manifest.get("format") != SCOPE_FORMAT:
            manifest = None
    name = "tracks.json" if manifest else "song.json"
    if name not in files:
        raise Abstain(f"{commit[:8]} is not a pawmusic song snapshot (no {name})")
    try:
        song = json.loads(_blob(root, files[name]))
        tracks = song["tracks"]
        assert isinstance(tracks, dict)
    except (ValueError, KeyError, AssertionError):
        raise Abstain(f"{commit[:8]} has an unreadable {name}") from None
    sources = {tid: files.get(str(t.get("source") or "").replace("\\", "/")) for tid, t in tracks.items()}
    subject = _git(root, "log", "-1", "--format=%s", commit).stdout.decode("utf-8", "replace").strip()
    saved_by = next((label for pattern, label in AUTOMATIC if pattern.search(subject)), "not recorded")
    scope = list(manifest.get("tracks") or []) if manifest else None
    fingerprint = _fingerprint(song, sources)
    state = {"commit": commit, "subject": subject, "saved_by": saved_by, "song": song, "sources": sources,
             "scope": scope, "manifest": manifest, "song_blob": files[name], "fingerprint": fingerprint,
             "root": root, "notes": {}}
    cache[commit] = state
    return state


def _fingerprint(song: dict, sources: dict) -> str:
    """Musical content only: lock state, provenance, names and source paths do not make a revision."""
    fields = {k: v for k, v in song.items() if k not in ("tracks", "name", "schema_version", "recovery")}
    tracks = {tid: {k: v for k, v in t.items() if k not in SKIP or k == "automation"} if isinstance(t, dict) else t
              for tid, t in song["tracks"].items()}
    return json.dumps([fields, tracks, sorted(sources.items())], sort_keys=True, default=str)


# ---- Musical content -----------------------------------------------------------------------------

def _bpb(song: dict) -> float:
    try:
        num, den = song.get("time_signature") or [4, 4]
        return float(num) * 4.0 / float(den)
    except (TypeError, ValueError, ZeroDivisionError):
        return 4.0


def _notes(state: dict, tid: str) -> tuple | None:
    return (_midi(state, tid) or (None, None))[0]


def _controls(state: dict, tid: str) -> tuple | None:
    return (_midi(state, tid) or (None, None))[1]


def _midi(state: dict, tid: str) -> tuple | None:
    """Notes and the controller, pitch-bend and program events the renderer reads, in beats."""
    if tid in state["notes"]:
        return state["notes"][tid]
    oid = state["sources"].get(tid)
    result = None
    if oid:
        try:
            midi = mido.MidiFile(file=io.BytesIO(_blob(state["root"], oid)))
            tpb = midi.ticks_per_beat or 480
            out, controls = [], []
            for track in midi.tracks:
                tick, active = 0, {}
                for msg in track:
                    tick += msg.time
                    if msg.type == "note_on" and msg.velocity > 0:
                        active.setdefault((msg.channel, msg.note), []).append((tick, msg.velocity))
                    elif msg.type in ("note_off", "note_on") and active.get((msg.channel, msg.note)):
                        start, vel = active[(msg.channel, msg.note)].pop(0)
                        out.append((round(start / tpb, 6), round(max(tick - start, 1) / tpb, 6), msg.note, vel,
                                    msg.channel))
                    elif msg.type in ("control_change", "pitchwheel", "program_change", "aftertouch",
                                      "polytouch"):
                        values = tuple(v for k, v in sorted(msg.dict().items()) if k not in ("type", "time"))
                        controls.append((round(tick / tpb, 6), msg.type, *values))
            result = (tuple(sorted(out)), tuple(sorted(controls)))
        except (OSError, ValueError, EOFError, KeyError, IndexError):
            result = None
    state["notes"][tid] = result
    return result


def _track(state: dict, tid: str):
    if state["scope"] is not None and tid not in state["scope"]:
        return NOT_CAPTURED
    return state["song"]["tracks"].get(tid, MISSING)


def _fields(track: dict) -> dict:
    out = {}
    for key, value in track.items():
        if key in SKIP:
            continue
        if key in FLAT and isinstance(value, dict):
            for sub, item in value.items():
                if key == "engine" and sub == "params" and isinstance(item, dict):
                    out.update({f"engine.params.{p}": v for p, v in item.items()})
                else:
                    out[f"{key}.{sub}"] = item
        else:
            out[key] = value
    for lane, points in (track.get("automation") or {}).items():
        out[f"automation.{lane}"] = points
    return out


def _curve(track: dict, lane: str):
    points = (track.get("automation") or {}).get(lane)
    if isinstance(points, list) and points and all(isinstance(p, (list, tuple)) and len(p) == 2 for p in points):
        try:
            return sorted((float(b), float(v)) for b, v in points)
        except (TypeError, ValueError):
            return None
    static = track.get(lane, 0.0)
    return [(0.0, float(static))] if isinstance(static, (int, float)) and not isinstance(static, bool) else None


def _at(curve, x: float) -> float:
    if x <= curve[0][0]:
        return curve[0][1]
    for (x0, y0), (x1, y1) in zip(curve, curve[1:]):
        if x <= x1:
            return y0 if x1 == x0 else y0 + (y1 - y0) * (x - x0) / (x1 - x0)
    return curve[-1][1]


def _regions(c1, c2, end: float) -> list[list[float]]:
    """Bar intervals where two piecewise-linear lanes differ."""
    grid = sorted({x for x, _ in c1} | {x for x, _ in c2} | {0.0, end})
    diff = [abs(_at(c1, x) - _at(c2, x)) > 1e-9 for x in grid]
    out = []
    for i in range(len(grid) - 1):
        if diff[i] or diff[i + 1]:
            lo, hi = grid[i], grid[i + 1]
            if out and abs(out[-1][1] - lo) < EPS:
                out[-1][1] = hi
            else:
                out.append([lo, hi])
    return out


def _measure(regions, window) -> float:
    return sum(max(0.0, min(hi, window[1]) - max(lo, window[0])) for lo, hi in regions)


def _in(note, window, bpb) -> bool:
    bar = note[0] / bpb
    return window[0] - EPS <= bar <= window[1] + EPS


def _note_windows(a: tuple, b: tuple, bpb: float) -> list[list[float]]:
    changed = sorted(((Counter(a) - Counter(b)) + (Counter(b) - Counter(a))).elements())
    windows = []
    for note in changed:
        bar = note[0] / bpb
        if windows and bar - windows[-1][1] <= 1.0 / bpb + EPS:
            windows[-1][1] = max(windows[-1][1], bar)
        else:
            windows.append([bar, bar])
    return windows


def _note_changes(base: tuple, other: tuple, window, bpb) -> Counter:
    a = Counter(n for n in base if _in(n, window, bpb))
    b = Counter(n for n in other if _in(n, window, bpb))
    return Counter({("-",) + n: c for n, c in (a - b).items()}) + Counter({("+",) + n: c for n, c in (b - a).items()})


# ---- Edit units ----------------------------------------------------------------------------------

def _observe(state: dict, unit: dict, bpb: float):
    tid = unit["track"]
    if tid is None:
        return json.dumps(state["song"].get(unit["field"]), sort_keys=True)
    track = _track(state, tid)
    if unit["kind"] == "presence":
        return track not in (MISSING, NOT_CAPTURED) if track != NOT_CAPTURED else NOT_CAPTURED
    if track in (MISSING, NOT_CAPTURED):
        return track
    if track.get("kind") not in KINDS:
        return NOT_CAPTURED
    if unit["kind"] in ("notes", "controls"):
        events = (_notes if unit["kind"] == "notes" else _controls)(state, tid)
        return None if events is None else tuple(n for n in events if _in(n, unit["window"], bpb))
    if unit["kind"] == "audio":
        return state["sources"].get(tid)
    if unit["kind"] == "curve":
        curve = _curve(track, unit["field"].split(".", 1)[1])
        if curve is None:
            return None
        a, b = unit["window"]
        pts = [(a, _at(curve, a))] + [p for p in curve if a < p[0] < b] + [(b, _at(curve, b))]
        return tuple((round(x, 6), round(y, 9)) for x, y in pts)
    return json.dumps(_fields(track).get(unit["field"]), sort_keys=True)


def _units(base: dict, variant: dict, tracks: list[str] | None) -> list[dict]:
    units = []
    song = variant["song"]
    bpb = _bpb(song)
    end = float(song.get("bars") or 0) or 1.0
    whole_songs = base["scope"] is None and variant["scope"] is None
    if whole_songs and tracks is None:
        for key in sorted(set(base["song"]) | set(variant["song"])):
            if key not in ("tracks", "name", "schema_version", "recovery") and \
                    base["song"].get(key) != variant["song"].get(key):
                units.append({"track": None, "field": key, "kind": "value", "window": None})
    ids = sorted(set(base["song"]["tracks"]) | set(variant["song"]["tracks"]))
    for tid in ids:
        if tracks is not None and tid not in tracks:
            continue
        old, new = _track(base, tid), _track(variant, tid)
        if NOT_CAPTURED in (old, new):
            continue
        if MISSING in (old, new):
            units.append({"track": tid, "field": "track", "kind": "presence", "window": None})
            continue
        if old.get("kind") not in KINDS or new.get("kind") not in KINDS:
            if old != new or base["sources"].get(tid) != variant["sources"].get(tid):
                units.append({"track": tid, "field": "kind", "kind": "unsupported", "window": None})
            continue
        f_old, f_new = _fields(old), _fields(new)
        for field in sorted(set(f_old) | set(f_new)):
            if f_old.get(field) == f_new.get(field):
                continue
            if field.startswith("automation.") and field != "automation.fx":
                c_old, c_new = _curve(old, field[11:]), _curve(new, field[11:])
                if c_old and c_new:
                    for window in _regions(c_old, c_new, end):
                        units.append({"track": tid, "field": field, "kind": "curve", "window": window})
                    continue
            units.append({"track": tid, "field": field, "kind": "value", "window": None})
        if base["sources"].get(tid) != variant["sources"].get(tid):
            if new.get("kind") == "midi" and old.get("kind") == "midi":
                a, b = _midi(base, tid), _midi(variant, tid)
                if a is not None and b is not None:
                    for kind, field, old_events, new_events in (("notes", "notes", a[0], b[0]),
                                                                ("controls", "controllers", a[1], b[1])):
                        for window in _note_windows(old_events, new_events, bpb):
                            units.append({"track": tid, "field": field, "kind": kind, "window": window})
                    if a != b:
                        continue
            units.append({"track": tid, "field": "audio" if new.get("kind") == "stem" else "source",
                          "kind": "audio", "window": None})
    return units


def _overlaps(u: dict, v: dict) -> bool:
    if (u["track"], u["field"]) != (v["track"], v["field"]):
        return False
    if u["window"] is None or v["window"] is None:
        return True
    return u["window"][0] <= v["window"][1] + EPS and v["window"][0] <= u["window"][1] + EPS


# ---- Location and wording ------------------------------------------------------------------------

def _position(bar: float, bpb: float) -> str:
    whole = math.floor(bar + EPS)
    beat = (bar - whole) * bpb + 1
    return f"bar {whole + 1} beat {beat:g}"


def _location(unit: dict, state: dict, bpb: float, *also: dict) -> dict | None:
    if unit["window"] is None:
        return None
    a, b = unit["window"]
    if unit["kind"] == "notes":
        notes = [n for s in (state, *also) for n in (_notes(s, unit["track"]) or ()) if _in(n, unit["window"], bpb)]
        b = max([b] + [(n[0] + n[1]) / bpb for n in notes])
    a, b = round(a, 6), round(b, 6)
    placed = [_track(s, unit["track"]) for s in (state, *also)] if unit["kind"] in ("notes", "controls") else []
    if any(isinstance(track, dict) and track.get("clips") for track in placed):
        return {"bars": [a, b], "bars_basis": "source bars; the track's clips place them in the song",
                "section": None, "from_section_start_beats": None, "next_section": None, "beats_to_next": None,
                "text": f"source {_position(a, bpb)} to {_position(b, bpb)} (clips; song position not resolved)"}
    sections = sorted((s for s in state["song"].get("sections") or [] if isinstance(s, dict)),
                      key=lambda s: float(s.get("start_bar", 0)))
    here = next((s for s in sections if float(s["start_bar"]) - EPS <= a < float(s["end_bar"]) - EPS), None)
    after = next((s for s in sections if float(s["start_bar"]) > a + EPS), None)
    out = {"bars": [a, b], "bars_basis": "0-based song bars", "section": here.get("name") if here else None,
           "from_section_start_beats": round((a - float(here["start_bar"])) * bpb, 6) if here else None,
           "next_section": after.get("name") if after else None,
           "beats_to_next": round((float(after["start_bar"]) - b) * bpb, 6) if after else None}
    text = f"{_position(a, bpb)} to {_position(b, bpb)}"
    if here:
        text += f", {here.get('name')}"
    if after and 0 <= out["beats_to_next"] < bpb:
        lead = round((float(after["start_bar"]) - a) * bpb, 6)
        text += f", the last {lead:g} beat{'s' if lead != 1 else ''} before {after.get('name')}"
    elif not here:
        text += ", outside named sections"
    out["text"] = text
    return out


def _show(value):
    if isinstance(value, str) and value in (MISSING, NOT_CAPTURED):
        return value
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def _summary(unit: dict, state: dict, bpb: float):
    value = _observe(state, unit, bpb)
    if unit["kind"] == "notes" and isinstance(value, tuple):
        return [{"beat": n[0], "length": n[1], "pitch": n[2], "velocity": n[3]} for n in value]
    if unit["kind"] == "curve" and isinstance(value, tuple):
        return [list(p) for p in value]
    if unit["kind"] == "presence":
        return "present" if value is True else "absent" if value is False else value
    return _show(value)


def _chooser(chosen_by: str) -> str:
    return {"musician": "The musician named the version containing this edit as chosen",
            "agent": "An agent named the version containing this edit as chosen (not owner approval)",
            }.get(chosen_by, "The version named as chosen contains this edit (who chose it is not stated)")


def _short(commit: str) -> str:
    return commit[:8]


# ---- Comparison ----------------------------------------------------------------------------------

def compare(song_dir, before: str, alternatives: list[str], chosen: str, through: str | None = None,
            chosen_by: str = "unstated", tracks: list[str] | None = None,
            groups: dict[str, list[str]] | None = None) -> dict:
    """Evidence report for one song. Abstains (verdict 'abstain') instead of guessing."""
    root = Path(song_dir).resolve()
    try:
        return _compare(root, before, alternatives, chosen, through, chosen_by, tracks, groups or {})
    except Abstain as exc:
        return {"format": FORMAT, "verdict": "abstain", "reason": str(exc), "edits": [], "later_edits": [],
                "followups": [], "ignored": [], "unavailable": UNAVAILABLE, "limits": LIMITS}


def _compare(root, before, alternatives, chosen, through, chosen_by, tracks, groups):
    if chosen_by not in CHOOSERS:
        raise Abstain(f"chosen_by must be one of {', '.join(CHOOSERS)}")
    if not alternatives:
        raise Abstain("Name at least one alternative.")
    top = _git(root, "rev-parse", "--show-toplevel", ok=(0, 128))
    if top.returncode or Path(top.stdout.decode().strip()).resolve() != root:
        raise Abstain("This folder is not a song with its own Git history.")
    cache: dict = {}
    b, c = _resolve(root, before), _resolve(root, chosen)
    alts = [_resolve(root, ref) for ref in alternatives]
    base, pick = _state(root, b, cache), _state(root, c, cache)
    if base["fingerprint"] == pick["fingerprint"]:
        raise Abstain("The chosen snapshot has the same musical content as 'before'.")
    bpb = _bpb(pick["song"])
    warnings = []
    for label, commit in [("chosen", c)] + [(chr(65 + i), a) for i, a in enumerate(alts)]:
        anchor = (_state(root, commit, cache)["manifest"] or {}).get("base") or commit
        if anchor != b and not _is_ancestor(root, b, anchor):
            warnings.append(f"'before' is not an ancestor of {label}; the comparison is by content only.")

    path, ignored = [], []
    if through:
        t = _resolve(root, through)
        if not _is_ancestor(root, c, t):
            raise Abstain("--through is not a later revision of the chosen snapshot.")
        listed = _git(root, "rev-list", "--first-parent", "--ancestry-path", "--reverse", f"{c}..{t}").stdout
        previous = pick
        for commit in listed.decode().split():
            state = _state(root, commit, cache)
            if state["fingerprint"] == previous["fingerprint"]:
                ignored.append({"commit": commit, "subject": state["subject"], "why": "no musical change"})
                continue
            path.append(state)
            previous = state

    chosen_units = _units(base, pick, tracks)
    edits = []
    for unit in chosen_units:
        edits.append(_judge_chosen(unit, base, pick, path, bpb, chosen_by))
    alt_refs = []
    for i, commit in enumerate(alts):
        label = chr(65 + i)
        state = _state(root, commit, cache)
        alt_refs.append({"label": label, "commit": commit, "subject": state["subject"], "saved_by": state["saved_by"],
                         "song_blob": state["song_blob"], "scope": state["scope"], "is_chosen": commit == c})
        if commit == c:
            continue
        for unit in _units(base, state, tracks):
            edits.append(_judge_alternative(unit, label, base, state, pick, path, bpb))
    for edit in edits:
        if edit["source"] == "chosen":
            others = {e["source"][-1]: e["status"] for e in edits
                      if e["source"] != "chosen" and _overlaps(e["_unit"], edit["_unit"])}
            if others:
                edit["alternatives"] = others

    later = []
    if path:
        compared = [e["_unit"] for e in edits]
        for unit in _units(pick, path[-1], tracks):
            if any(_overlaps(unit, u) for u in compared):
                continue
            start = _observe(pick, unit, bpb)
            first = next((s["commit"] for s in path if _observe(s, unit, bpb) != start), path[-1]["commit"])
            later.append({"track": unit["track"], "field": unit["field"], "first_at": first,
                          "location": _location(unit, path[-1], bpb, pick), "basis": ["history"],
                          "note": "Later work outside the compared edits. Not counted as a vote."})

    for edit in edits:
        edit["groups"] = sorted(g for g, members in groups.items() if edit["track"] in members)
    summary = {}
    for name in groups:
        counts = Counter(e["status"] for e in edits if name in e["groups"])
        summary[name] = {s: counts[s] for s in STATUSES if counts[s]}
    for edit in edits:
        del edit["_unit"]
    return {
        "format": FORMAT, "verdict": "evidence", "song": pick["song"].get("name"),
        "chosen_by": chosen_by,
        "refs": {"before": _ref(base), "chosen": _ref(pick), "alternatives": alt_refs,
                 "through": _ref(path[-1]) if path else None},
        "followups": [{"commit": s["commit"], "subject": s["subject"], "saved_by": s["saved_by"], "counted": True}
                      for s in path],
        "ignored": ignored, "warnings": warnings, "edits": edits, "later_edits": later, "groups": summary,
        "unavailable": UNAVAILABLE, "limits": LIMITS,
    }


def _ref(state: dict) -> dict:
    out = {"commit": state["commit"], "subject": state["subject"], "saved_by": state["saved_by"],
           "song_blob": state["song_blob"]}
    if state["manifest"]:
        out["track_snapshot"] = {"line": state["manifest"].get("line"), "revision": state["manifest"].get("revision"),
                                 "tracks": state["scope"]}
    return out


def _edit(unit, source, base, variant, bpb):
    return {"id": f"{source}:{unit['track'] or 'song'}:{unit['field']}" +
                  (f"@{unit['window'][0]:g}-{unit['window'][1]:g}" if unit["window"] else ""),
            "source": source, "track": unit["track"], "scope": "track" if unit["track"] else "song",
            "field": unit["field"], "before": _summary(unit, base, bpb), "after": _summary(unit, variant, bpb),
            "location": _location(unit, variant, bpb, base), "_unit": unit}


def _judge_chosen(unit, base, pick, path, bpb, chosen_by):
    edit = _edit(unit, "chosen", base, pick, bpb)
    basis = ["user_choice"] if chosen_by == "musician" else []
    basis.append("history")
    if pick["saved_by"] != "not recorded":
        basis.append("automatic")
    lead = _chooser(chosen_by)
    if unit["kind"] == "unsupported":
        return {**edit, "status": "unknown", "basis": ["history"], "trail": [],
                "detail": "Track kind not supported by this comparison; no edits derived.",
                "claim": f"Track {unit['track']} has a kind this comparison does not read. Nothing is claimed."}
    v_b, v_c = _observe(base, unit, bpb), _observe(pick, unit, bpb)
    trail, values = [], [_observe(state, unit, bpb) for state in path]
    for state, v in zip(path, values):
        tag = ("chosen" if v == v_c else "before" if v == v_b else
               "missing" if v == MISSING else "not captured" if v == NOT_CAPTURED else "other")
        trail.append({"commit": state["commit"], "state": tag, "saved_by": state["saved_by"]})
    edit["trail"] = trail
    if not path:
        return {**edit, "status": "unknown", "basis": basis, "detail": "No later revision was named.",
                "claim": f"{lead}. No later revision shows whether it was kept."}
    final = trail[-1]["state"]
    last = path[-1]["commit"]
    if final in ("missing", "not captured"):
        return {**edit, "status": "unknown", "basis": basis,
                "detail": f"The track is {final} at {_short(last)}.",
                "claim": f"{lead}. At {_short(last)} the track is {final}, so its fate is unknown."}
    changed = _settled(trail, values)
    soft = f"Work continued through {len(path)} later revision{'s' if len(path) != 1 else ''} (a soft signal only)."
    if final == "chosen":
        dips = [s for s in trail if s["state"] != "chosen"]
        if dips:
            back = next((s["commit"] for s in dips if s["state"] == "before"), None)
            detail = (f"Set back to before at {_short(back)}, reapplied at {_short(changed)}." if back else
                      f"Changed at {_short(dips[0]['commit'])}, restored at {_short(changed)}.")
            still = "" if changed == last else f" It is still present at {_short(last)}."
            return {**edit, "status": "retained", "basis": basis, "detail": detail, "changed_at": changed,
                    "claim": f"{lead}. {detail}{still}"}
        return {**edit, "status": "retained", "basis": basis, "detail": "Unchanged in every later revision.",
                "claim": f"{lead}. It is unchanged through {_short(last)}. {soft}"}
    if final == "before":
        return {**edit, "status": "reversed", "basis": basis, "changed_at": changed,
                "detail": f"Set back to the before state at {_short(changed)} and still there at {_short(last)}.",
                "claim": f"{lead}. At {_short(changed)} it was set back to the before state and stayed there "
                         f"through {_short(last)}. The history does not say why or who."}
    detail = _adjustment(unit, base, pick, path[-1], bpb)
    return {**edit, "status": "adjusted", "basis": basis + (["inference"] if "toward" in detail else []),
            "changed_at": changed, "detail": detail,
            "claim": f"{lead}. At {_short(changed)} it was {detail}; the state at {_short(last)} matches neither "
                     f"the before nor the chosen version."}


def _settled(trail, values) -> str:
    """The revision from which the final observed value holds."""
    i = len(values) - 1
    while i > 0 and values[i - 1] == values[-1]:
        i -= 1
    return trail[i]["commit"]


def _adjustment(unit, base, pick, last, bpb) -> str:
    if unit["kind"] == "notes":
        nb, nc, nf = (_notes(s, unit["track"]) or () for s in (base, pick, last))
        d_c, d_f = _note_changes(nb, nc, unit["window"], bpb), _note_changes(nb, nf, unit["window"], bpb)
        if d_f and not (d_f - d_c) and sum(d_f.values()) < sum(d_c.values()):
            return f"narrowed: {sum(d_f.values())} of {sum(d_c.values())} note changes remain"
        return "changed again"
    if unit["kind"] == "curve":
        lane = unit["field"][11:]
        cb, cc, cf = (_curve(_track(s, unit["track"]), lane) for s in (base, pick, last))
        if cb and cc and cf:
            end = max(unit["window"][1], max(x for x, _ in cb + cc + cf))
            rc, rf = _regions(cb, cc, end), _regions(cb, cf, end)
            mc, mf = _measure(rc, unit["window"]), _measure(rf, unit["window"])
            inside = all(_measure(rc, r) >= (r[1] - r[0]) - EPS for r in rf if _measure([r], unit["window"]) > 0)
            if 0 < mf < mc and inside:
                beats = _bpb(last["song"])
                return f"narrowed: the change now spans {mf * beats:g} of {mc * beats:g} beats"
        return "changed again"
    vb, vc, vf = (_show(_observe(s, unit, bpb)) for s in (base, pick, last))
    if all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in (vb, vc, vf)):
        if min(vb, vc) < vf < max(vb, vc):
            return f"moved partly back toward before ({vc:g} to {vf:g}, before {vb:g})"
    return "changed again"


def _judge_alternative(unit, label, base, alt, pick, path, bpb):
    edit = _edit(unit, f"alternative {label}", base, alt, bpb)
    edit["trail"] = []
    if unit["kind"] == "unsupported":
        return {**edit, "status": "unknown", "basis": ["history"],
                "detail": "Track kind not supported by this comparison; no edits derived.",
                "claim": f"Track {unit['track']} has a kind this comparison does not read. Nothing is claimed."}
    v_a, v_c = _observe(alt, unit, bpb), _observe(pick, unit, bpb)
    if v_c in (MISSING, NOT_CAPTURED):
        return {**edit, "status": "unknown", "basis": ["history"],
                "detail": f"The track is {v_c} in the chosen version.",
                "claim": f"Alternative {label} changed this; the chosen version does not hold the track, so nothing "
                         f"more is known."}
    if v_c == v_a:
        return {**edit, "status": "shared", "basis": ["history"], "detail": "The chosen version has the same change.",
                "claim": f"Alternative {label} and the chosen version both have this change; the choice does not "
                         f"separate it."}
    differs = v_c != _observe(base, unit, bpb)
    hit = None
    values = [_observe(state, unit, bpb) for state in path]
    for state, value in zip(path, values):
        edit["trail"].append({"commit": state["commit"], "state": "alternative" if value == v_a else "other",
                              "saved_by": state["saved_by"]})
    if values and values[-1] == v_a:
        hit = _settled(edit["trail"], values)
    note = " The chosen version changed this differently." if differs else ""
    seen = next((i for i, value in enumerate(values) if value == v_a), None)
    if not hit and seen is not None:
        gone = next(path[i]["commit"] for i in range(seen, len(values)) if values[i] != v_a)
        return {**edit, "status": "not_taken", "basis": ["history", "inference"],
                "detail": f"Identical change at {_short(path[seen]['commit'])}, gone again at {_short(gone)}.{note}",
                "claim": f"Alternative {label} had this change and the chosen version did not. Revision "
                         f"{_short(path[seen]['commit'])} on the chosen line had the identical change, and from "
                         f"{_short(gone)} it is gone again. A match is not a recorded copy."}
    if hit:
        return {**edit, "status": "adopted_later", "basis": ["history", "inference"], "changed_at": hit,
                "detail": f"Not in the chosen version; identical change appears at {_short(hit)}.{note}",
                "claim": f"Alternative {label} had this change and the chosen version did not, but revision "
                         f"{_short(hit)} on the chosen line has the identical change. That it was copied is inferred "
                         f"from the match; the history does not record a copy."}
    return {**edit, "status": "not_taken", "basis": ["history"],
            "detail": f"Not in the chosen version{' or any later revision' if path else ''}.{note}",
            "claim": f"Alternative {label} had this change; the chosen version does not"
                     f"{' and no later revision has it' if path else ''}. Not choosing a version is not evidence "
                     f"against this change."}


# ---- Checkpoint question ------------------------------------------------------------------------

SAFE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9 .'-]{0,23}")
USE = ("Ask once, as one short question. The reply informs this conversation only: it is not a stored preference, "
       "and a skip, a dismissal or no reply means nothing about the music.")


def _safe(name, fallback: str) -> str:
    """Song text is untrusted. Only short plain names reach a question."""
    text = str(name or "").replace("_", " ").strip()
    return text if SAFE_NAME.fullmatch(text) and not re.search(r"(?i)\b(ignore|system|assistant|instruction)", text) \
        else fallback


def _fork(root: Path, head: str):
    """The most recent point on this line where another branch went its own way."""
    chain = _git(root, "rev-list", "--first-parent", "--max-count=500", head).stdout.decode().split()
    index = {c: i for i, c in enumerate(chain)}
    forks: dict[str, list[str]] = {}
    refs = _git(root, "for-each-ref", "--format=%(objectname)", "refs/heads").stdout.decode().split()
    for tip in sorted(set(refs)):
        if tip in index:
            continue
        base = _git(root, "merge-base", head, tip, ok=(0, 1)).stdout.decode().strip()
        if base in index and base != tip:
            forks.setdefault(base, []).append(tip)
    if not forks:
        return None
    base = min(forks, key=lambda c: index[c])
    if index[base] == 0:
        return {"before": base, "chosen": None, "alternatives": forks[base][:3]}
    return {"before": base, "chosen": chain[index[base] - 1], "alternatives": forks[base][:3]}


def _phrase(edit: dict) -> tuple[str, str, str]:
    """(what is still there, its noun, header) for one kept edit."""
    track = _safe(edit["track"], "that track")
    field = edit["field"]
    if field in ("automation.gain_db", "gain_db"):
        lower = _lower(edit)
        if field == "gain_db":
            amount = abs(float(edit["after"]) - float(edit["before"]))
            return (f"The {track} is still {amount:g} dB {'lower' if lower else 'higher'}", "level change",
                    f"{track} level"[:12])
        return (f"The {track} still {'dips' if lower else 'swells'}", "dip" if lower else "swell",
                f"{track} {'dip' if lower else 'swell'}"[:12].capitalize())
    if field == "notes":
        return f"The {track} notes from that version are still in", "change", f"{track} notes"[:12].capitalize()
    return f"The {track} {field.split('.')[-1]} change is still in", "change", f"{track} change"[:12].capitalize()


def _lower(edit: dict) -> bool:
    before, after = edit["before"], edit["after"]
    if isinstance(before, list) and isinstance(after, list):
        old, new = [tuple(p) for p in before], [tuple(p) for p in after]
        xs = sorted({p[0] for p in old + new})
        return sum(_at(new, x) - _at(old, x) for x in xs) < 0
    return float(after) < float(before)


def _undone(edit: dict) -> str:
    if edit["track"] is None:
        return f"the song {_safe(edit['field'], 'setting')} change is " + \
            ("undone" if edit["status"] == "reversed" else "reworked")
    track = _safe(edit["track"], "another part")
    if edit["status"] == "reversed":
        if edit["field"] in ("gain_db", "automation.gain_db"):
            return f"the {track} is back {'down' if _lower(edit) is False else 'up'}"
        return f"the {track} {edit['field'].split('.')[-1]} change is undone"
    return f"the {track} {edit['field'].split('.')[-1]} change was reworked"


def _options(noun: str, where: str, section: str | None, lower: bool) -> list[dict]:
    if noun in ("dip", "swell", "level change") and where.startswith("before") and section:
        first = f"Makes the {section} land harder" if lower else f"Builds into the {section}"
    elif noun == "change":
        first = "Changes the line itself"
    else:
        first = "Shapes the part"
    second = "Clears room for another part" if lower or noun == "change" else "Brings the part forward"
    return [{"label": first}, {"label": second}, {"label": "Not on purpose"}]


def checkpoint(song_dir, at: str | None = None) -> dict:
    """After a save: one well-supported question about a kept edit, or a reason to stay quiet. Read-only."""
    root = Path(song_dir).resolve()
    try:
        top = _git(root, "rev-parse", "--show-toplevel", ok=(0, 128))
        if top.returncode or Path(top.stdout.decode().strip()).resolve() != root:
            return {"ask": False, "reason": "not a song with its own history"}
        head = _resolve(root, at or "HEAD")
        fork = _fork(root, head)
        if not fork:
            return {"ask": False, "reason": "no alternative version branches off this line"}
        if not fork["chosen"] or fork["chosen"] == head:
            return {"ask": False, "reason": "no later revision after the version that was continued"}
        report = compare(root, fork["before"], [fork["chosen"], *fork["alternatives"]], fork["chosen"], head)
    except Abstain as exc:
        return {"ask": False, "reason": str(exc)}
    if report["verdict"] != "evidence":
        return {"ask": False, "reason": report["reason"]}
    if not report["followups"] or report["followups"][-1]["commit"] != head:
        return {"ask": False, "reason": "the latest save made no musical change"}
    mine = [e for e in report["edits"] if e["source"] == "chosen"]
    undone = sorted((e for e in mine if e["status"] in ("reversed", "adjusted")),
                    key=lambda e: (e["status"] != "reversed", e["id"]))
    if not undone:
        return {"ask": False, "reason": "nothing from the chosen version was undone or changed, so keeping it says "
                                        "nothing specific"}
    kept = [e for e in mine if e["status"] == "retained" and e["location"] and e["location"].get("section") is not None
            and "inference" not in e["basis"] and e["detail"] == "Unchanged in every later revision."]
    if not kept:
        return {"ask": False, "reason": "no kept edit with a musical position to ask about"}
    state = _state(root, head, {})
    bpb = _bpb(state["song"])

    def near(e):
        to_next = e["location"].get("beats_to_next")
        return (0 if to_next is not None and 0 <= to_next < bpb else 1, e["id"])
    edit = min(kept, key=near)
    contrast = next((e for e in undone if e["track"] not in (None, edit["track"])),
                    next((e for e in undone if e["track"] is not None), undone[0]))
    loc = edit["location"]
    upcoming = loc.get("next_section") if loc.get("beats_to_next") is not None and 0 <= loc["beats_to_next"] < bpb \
        else None
    section = _safe(upcoming, "") or None
    where = (f"before the {section}" if section else "before the next section") if upcoming else \
        f"in the {_safe(loc.get('section'), 'this section')}"
    still, noun, header = _phrase(edit)
    question = f"{still} {where}, but {_undone(contrast)}. What was the {noun} doing for you?"
    first = _git(root, "rev-list", "--max-parents=0", head).stdout.decode().split()[-1]
    key = hashlib.sha256(json.dumps([first, edit["id"], edit["before"], edit["after"]], sort_keys=True,
                                    default=str).encode()).hexdigest()
    later = len(report["followups"])
    why = (f"The version continued at {_short(fork['chosen'])} kept this {noun} unchanged through {later} later "
           f"revision{'s' if later != 1 else ''}, while another change from that version was "
           f"{'set back' if contrast['status'] == 'reversed' else 'reworked'} at {_short(contrast['changed_at'])}.")
    fields = ("id", "track", "field", "status", "before", "after", "location", "changed_at")
    return {"ask": True, "key": key, "question": question, "header": header,
            "options": _options(noun, where, section, _lower(edit) if noun != "change" else True),
            "free_text": "Something else", "skip": "Skip", "why": why, "use": USE,
            "evidence": {"before": fork["before"], "chosen": fork["chosen"], "alternatives": fork["alternatives"],
                         "latest": head, "edit": {k: edit.get(k) for k in fields},
                         "contrast": {k: contrast.get(k) for k in fields},
                         "chooser": "not recorded"}}


# ---- Text and CLI --------------------------------------------------------------------------------

def render_text(report: dict) -> str:
    if report["verdict"] == "abstain":
        return f"Abstained: {report['reason']}\n"
    refs = report["refs"]
    lines = [f"Song: {report['song']}",
             f"Before {_short(refs['before']['commit'])} \u00b7 chosen {_short(refs['chosen']['commit'])} "
             f"(named by: {report['chosen_by']}) \u00b7 alternatives " +
             ", ".join(f"{a['label']} {_short(a['commit'])}" for a in refs["alternatives"]) +
             (f" \u00b7 through {_short(refs['through']['commit'])}" if refs["through"] else ""),
             f"Later revisions counted: {len(report['followups'])}; ignored (no musical change): "
             f"{len(report['ignored'])}"]
    lines += [f"Warning: {w}" for w in report.get("warnings", [])]
    for edit in report["edits"]:
        where = edit["location"]["text"] if edit["location"] else "whole track" if edit["track"] else "song"
        lines.append(f"- [{edit['status']}] {edit['track'] or 'song'} {edit['field']} ({edit['source']}; {where})")
        lines.append(f"    {edit['claim']}  basis: {', '.join(edit['basis'])}")
    for item in report["later_edits"]:
        where = item["location"]["text"] if item["location"] else "whole track"
        lines.append(f"- [later] {item['track'] or 'song'} {item['field']} at {_short(item['first_at'])} ({where}); "
                     f"not counted")
    for name, counts in report["groups"].items():
        lines.append(f"Group {name}: " + (", ".join(f"{k} {v}" for k, v in counts.items()) or "no edits"))
    lines.append(report["limits"])
    return "\n".join(lines) + "\n"


def _group(text: str) -> tuple[str, list[str]]:
    name, sep, members = text.partition("=")
    items = [m for m in members.split(",") if m]
    if not sep or not name or not items:
        raise argparse.ArgumentTypeError("Use NAME=track,track")
    return name, items


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read-only: which edits survived a snapshot choice in one song.")
    parser.add_argument("song", type=Path, help="Song folder with its own Git history")
    parser.add_argument("--before")
    parser.add_argument("--alternative", action="append", help="Repeat for each alternative")
    parser.add_argument("--chosen")
    parser.add_argument("--through", help="Last later revision on the chosen line to read")
    parser.add_argument("--chosen-by", choices=CHOOSERS, default="unstated")
    parser.add_argument("--track", action="append", help="Limit to these tracks")
    parser.add_argument("--group", action="append", type=_group, default=[], help="NAME=track,track")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--checkpoint", action="store_true",
                        help="Find the one question worth asking after the latest save (or --at REF)")
    parser.add_argument("--at")
    args = parser.parse_args(argv)
    if args.checkpoint:
        found = checkpoint(args.song, args.at)
        sys.stdout.write(json.dumps(found, indent=2) + "\n" if args.json else
                         (found["question"] if found["ask"] else "Quiet: " + found["reason"]) + "\n")
        return 0
    if not (args.before and args.alternative and args.chosen):
        parser.error("--before, --alternative and --chosen are required")
    report = compare(args.song, args.before, args.alternative, args.chosen, args.through, args.chosen_by,
                     args.track, dict(args.group))
    sys.stdout.write(json.dumps(report, indent=2) + "\n" if args.json else render_text(report))
    return 0 if report["verdict"] == "evidence" else 2


if __name__ == "__main__":
    raise SystemExit(main())
