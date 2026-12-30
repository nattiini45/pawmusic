"""Saved settings for one tool, a machine, a whole channel or a strings instrument, and the four lettered
states of a tool.

A saved setting is one small JSON file: in the song (.pawmusic/settings, which snapshots and branch
switches leave alone) or in the user's Studio folder. It keeps the sound of the built-in tools, the
version of each tool that made it, and the keys they listen to. A machine's keeps its knobs and parts
beside its tools; an instrument's keeps the strings a track plays, and no tools; which setting or starting point a new machine begins with is noted in the same user
folder. Applying one and switching a state are
ordinary song edits, so each is one Undo step and a locked track refuses it. Deleted and replaced
files are moved aside, not erased."""

from __future__ import annotations

import copy
import json
import os
import re
import secrets
import sys
import time
from pathlib import Path

FORMAT = 1
LETTERS = "ABCD"
# What a lettered state holds: the knobs and switches, not what the tool listens to.
STATE_FIELDS = ("bypass", "mix", "scope", "auto_level", "out_db", "params", "ranges")
# What a saved setting holds besides fx, id and the tool's version.
SAVED_FIELDS = (*STATE_FIELDS, "key", "link", "file", "notes_from", "beside")
_ID = re.compile(r"^s[0-9a-f]{12}$")
_KEPT_PER_SCOPE = 500
# What a track's strings instrument says, which is all a saved one holds.
_SETUP = {"type", "name", "preset", "bank", "tuning", "settings", "path"}
# Which saved setting or starting point each kind of machine begins with, beside the user's settings.
_STARTS = "new-machines.json"
HELP = {
    "use": "{op:'use', setting:<id, name or 'default'>, target, tool?, keys?, role?, kind?}: puts a saved setting on a channel. "
           "A setting of one tool replaces the tool of that kind (name it with tool when there are several) or adds it; a channel setting "
           "replaces the channel's built-in tools; a machine setting sets that machine, adding it when the channel has none. keys maps a track or return it listens to that this song does not have to one it has, "
           "or to null to go without. 'default' is the default for the track's kind (role), of the channel or of the tool named in kind.",
    "state": "{op:'state', target, tool?, state:'A'|'B'|'C'|'D'}: keeps the tool's settings under the letter that was on and brings up "
             "the other; a letter not used yet starts as the one just left. Without tool, all the channel's built-in tools together.",
}


# ---- files ------------------------------------------------------------------


def _folder_of(mix, scope: str, args: dict, root: Path) -> Path:
    if scope == "song":
        return root / ".pawmusic" / "settings"
    data = args.get("data_dir")
    if not isinstance(data, str) or not data:
        raise mix.bad("The Studio data folder is unknown.", "no_data_dir")
    return Path(data) / "settings"


def _scopes(args: dict) -> tuple:
    return ("song", "user") if args.get("data_dir") else ("song",)


def _read_all(mix, args: dict, root: Path) -> tuple[list, list]:
    """Every saved setting of the song and the user, and the files that could not be read."""
    found, unreadable = [], []
    for scope in _scopes(args):
        for path in sorted(_folder_of(mix, scope, args, root).glob("s*.json"))[:_KEPT_PER_SCOPE]:
            try:
                record = clean(mix, json.loads(path.read_text(encoding="utf-8")))
                if record.get("id") != path.stem:
                    raise ValueError("id")
            except (OSError, ValueError, mix.Error):
                unreadable.append(f"{scope}: {path.name}")
                continue
            found.append(record | {"scope": scope})
    return found, unreadable


def starts(args: dict) -> dict:
    """What each kind of machine begins with, as the user chose it: machine -> setting id or starting point."""
    data = args.get("data_dir")
    if not isinstance(data, str) or not data:
        return {}
    try:
        found = json.loads((Path(data) / "settings" / _STARTS).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {k: v for k, v in found.items() if isinstance(v, str)} if isinstance(found, dict) else {}


def _keep_starts(mix, args: dict, root: Path, chosen: dict) -> None:
    _write(_folder_of(mix, "user", args, root), chosen, _STARTS)


def _write(folder: Path, record: dict, name: str = "") -> None:
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / (name or record["id"] + ".json")
    text = json.dumps({k: v for k, v in record.items() if k != "scope"}, indent=1, ensure_ascii=False, allow_nan=False) + "\n"
    durable = getattr(sys.modules.get("safe_save"), "replace", None)  # the engine's, where it has one
    if durable:
        durable(target, text.encode("utf-8"))
        return
    temp = target.with_suffix(".tmp")
    temp.write_text(text, encoding="utf-8", newline="\n")
    os.replace(temp, target)


def _set_aside(folder: Path, setting_id: str) -> str:
    """Move a file out of the library, keeping it."""
    aside = folder / ".deleted"
    aside.mkdir(parents=True, exist_ok=True)
    target = aside / f"{setting_id}-{int(time.time() * 1000)}.json"
    os.replace(folder / (setting_id + ".json"), target)
    return str(target)


# ---- checking ---------------------------------------------------------------


def _text(mix, value, what: str, limit: int, required: bool = False) -> str:
    if value is None and not required:
        return ""
    if not isinstance(value, str) or len(value.strip()) > limit or any(ord(c) < 32 and c not in "\n\t" for c in value):
        raise mix.bad(f"{what} is text of at most {limit} characters.")
    if required and not value.strip():
        raise mix.bad(f"{what} is required.")
    return value.strip()


def _words(mix, args: dict, record: dict) -> dict:
    """The name, folder, notes, tags and role the arguments give, checked."""
    out = {}
    if args.get("name") is not None:
        out["name"] = _text(mix, args["name"], "name", 80, True)
        if out["name"].lower() == "default" or _ID.match(out["name"]):
            raise mix.bad("That name is taken by the library itself; choose another.")
    if args.get("folder") is not None:
        parts = [p.strip() for p in _text(mix, args["folder"], "folder", 120).replace("\\", "/").split("/")]
        out["folder"] = "/".join(p for p in parts if p)
    if args.get("notes") is not None:
        out["notes"] = _text(mix, args["notes"], "notes", 2000)
    if args.get("tags") is not None:
        tags = args["tags"] if isinstance(args["tags"], list) else str(args["tags"]).split(",")
        if len(tags) > 16:
            raise mix.bad("At most 16 tags.")
        out["tags"] = list(dict.fromkeys(t for t in (_text(mix, tag, "A tag", 40) for tag in tags) if t))
    if args.get("role") is not None:
        role = str(args["role"])
        roles = [*mix.a.ROLE_LU, "master", "return"]
        if role and role not in roles:
            raise mix.bad(f"role is the kind of track this is the default for: {', '.join(roles)}; empty for none.")
        out["role"] = role
    return record | out


def clean(mix, record) -> dict:
    """A saved setting as read from a file, with nothing in it that is not a setting."""
    if isinstance(record, dict) and record.get("what") == "instrument":
        engine = record.get("engine")
        if record.get("format") != FORMAT or record.get("stages") != [] or not isinstance(engine, dict) or set(engine) - _SETUP \
                or engine.get("type") != "strings" or not isinstance(engine.get("name"), str):
            raise mix.bad("That is not a saved setting this engine reads.")
        return record
    stages = record.get("stages") if isinstance(record, dict) else None
    if not isinstance(record, dict) or record.get("format") != FORMAT or record.get("what") not in ("tool", "channel", "machine") \
            or not isinstance(stages, list) or not 1 <= len(stages) <= (1 if record.get("what") == "tool" else 24):
        raise mix.bad("That is not a saved setting this engine reads.")
    for stage in stages:
        if not isinstance(stage, dict) or not mix.n["_is_paw"](stage) or not isinstance(stage.get("id"), str) \
                or not isinstance(stage.get("v"), int) or set(stage) - {"fx", "id", "v", *SAVED_FIELDS}:
            raise mix.bad("That is not a saved setting this engine reads.")
    if len({s["id"] for s in stages}) != len(stages) \
            or (record.get("what") == "machine" and not _made(record.get("machine"), {s["id"] for s in stages})):
        raise mix.bad("That is not a saved setting this engine reads.")
    return record


def _made(made, ids: set) -> bool:
    """Whether what a machine setting says about its machine is only what a machine records."""
    def table(value, kinds) -> bool:
        return isinstance(value, dict) and all(isinstance(k, str) and type(v) in kinds for k, v in value.items())

    if not isinstance(made, dict) or set(made) - {"name", "character", "amount", "parts", "knobs", "on", "tools", "peak_db"}:
        return False
    return (isinstance(made.get("name"), str) and isinstance(made.get("character"), str) and table(made.get("tools"), (str,))
            and set(made["tools"].values()) <= ids and all(type(made.get(k, 0)) in (int, float) for k in ("amount", "peak_db"))
            and table(made.get("knobs", {}), (int, float)) and table(made.get("parts", {}), (int, float)) and table(made.get("on", {}), (bool,)))


def _sources(stage: dict):
    """(holder, field) of every key of a stage: its own and those of its bands."""
    if isinstance(stage.get("key"), dict):
        yield stage, "key"
    for items in (stage.get("params") or {}).values():
        for item in items if isinstance(items, list) else []:
            if isinstance(item, dict) and isinstance(item.get("key"), dict):
                yield item, "key"


def needs(stages: list) -> dict:
    """The tracks and returns the settings listen to."""
    out: dict = {"track": [], "return": []}
    for stage in stages:
        for holder, field in _sources(stage):
            key = holder[field]
            for source in key.get("from") if isinstance(key.get("from"), list) else [key]:
                for kind in out:
                    if isinstance(source, dict) and isinstance(source.get(kind), str) and source[kind] not in out[kind]:
                        out[kind].append(source[kind])
    return {"tracks": out["track"], "returns": out["return"]}


def _missing(song: dict, stages: list) -> list:
    wanted = needs(stages)
    return [n for n in wanted["tracks"] if n not in (song.get("tracks") or {})] + [n for n in wanted["returns"] if n not in (song.get("returns") or {})]


# ---- commands ---------------------------------------------------------------


def _role(mix, song: dict, target: str, role=None) -> str:
    if role:
        return str(role)
    if target == "master":
        return "master"
    if target.startswith("return:"):
        return "return"
    return mix.a.role_from_name(target[6:]) or ""


def _summary(mix, record: dict, labels: dict) -> dict:
    made = {k: record["machine"][k] for k in ("name", "character")} if record["what"] == "machine" else None
    return {**{k: record.get(k) for k in ("id", "scope", "what", "name", "folder", "notes", "tags", "role", "saved")},
            **({"machine": made["name"], "character": made["character"]} if made else {}),
            **({"instrument": record["engine"]} if record["what"] == "instrument" else {}),
            "tools": [{"fx": s["fx"], "label": labels.get(s["fx"], s["fx"]), "v": s["v"]} for s in record["stages"]],
            "listens_to": needs(record["stages"])}


def _labels(mix) -> dict:
    try:
        return {t["kind"]: t["label"] for t in mix.table()["tools"]}
    except mix.Error:
        return {}


def listing(mix, args: dict) -> dict:
    """Find saved settings by words, folder, tag, tool, kind of track or one id."""
    _project, root, song = mix.open(args)
    target = mix.target(song, args["target"]) if args.get("target") else None
    records, unreadable = _read_all(mix, args, root)
    query = str(args.get("query") or "").lower()
    folder = str(args.get("folder") or "").strip("/").lower()
    kind = str(args.get("tool") or "")
    kind = kind if not kind or kind.startswith("paw:") else "paw:" + kind
    wanted = str(args.get("setting") or "")
    machine = str(args.get("machine") or "")
    chosen = starts(args)
    labels = _labels(mix)
    out = []
    for record in records:
        if wanted and record["id"] != wanted:
            continue
        if machine and not (record["what"] == "machine" and record["machine"]["name"] == machine):
            continue
        if query and query not in " ".join([record.get("name", ""), record.get("folder", ""), record.get("notes", ""), *record.get("tags", [])]).lower():
            continue
        if folder and not (record.get("folder", "").lower() + "/").startswith(folder + "/"):
            continue
        if args.get("tag") and str(args["tag"]).lower() not in [t.lower() for t in record.get("tags", [])]:
            continue
        if args.get("scope") and record["scope"] != args["scope"]:
            continue
        if kind and not (record["what"] == "tool" and record["stages"][0]["fx"] == kind):
            continue
        if args.get("role") and record.get("role") != args["role"]:
            continue
        row = _summary(mix, record, labels)
        if wanted:
            row["stages"] = record["stages"]
        if target:
            row["missing"] = _missing(song, record["stages"])
            row["is_default"] = bool(record.get("role")) and record.get("role") == _role(mix, song, target)
        out.append(row)
    if wanted and not out:
        raise mix.bad(f"There is no saved setting '{wanted}'.", "unknown_setting")
    out.sort(key=lambda r: ((r["folder"] or "").lower(), (r["name"] or "").lower()))
    result = {"settings": out, "folders": sorted({r["folder"] for r in records if r.get("folder")})}
    if chosen:
        result["new_machines_start_with"] = chosen
    if unreadable:
        result["unreadable"] = unreadable
    return result


def _clash(mix, records: list, record: dict):
    """Another setting of the same scope, folder and name."""
    def of(item: dict) -> str:  # a Space and a Vibrance may each have a setting of the same name
        return item["machine"]["name"] if item.get("what") == "machine" else "instrument" if item.get("what") == "instrument" else ""

    return next((r for r in records if r["id"] != record["id"] and r["scope"] == record["scope"] and of(r) == of(record)
                 and r.get("folder", "").lower() == record.get("folder", "").lower() and r["name"].lower() == record["name"].lower()), None)


def _one_default(mix, args: dict, root: Path, records: list, record: dict) -> None:
    """One default per kind of track, for a channel and for each tool."""
    if not record.get("role"):
        return
    for other in records:
        if other["id"] != record["id"] and other.get("role") == record["role"] and other["what"] == record["what"] \
                and (record["what"] == "channel" or other["stages"][0]["fx"] == record["stages"][0]["fx"]):
            _write(_folder_of(mix, other["scope"], args, root), other | {"role": ""})


def _strings_of(mix, song: dict, target: str) -> dict:
    """The strings a track plays, as a saved setting keeps them."""
    track = (song.get("tracks") or {}).get(target[6:]) if target.startswith("track:") else None
    engine = (track or {}).get("engine")
    if not isinstance(engine, dict) or engine.get("type") != "strings":
        raise mix.bad(f"{target} does not play pawmusic's strings, which are the instrument that is saved by name.")
    setup = {k: copy.deepcopy(v) for k, v in engine.items() if k in _SETUP and v not in (None, "", {})}
    if "name" not in setup:
        setup["name"] = mix.n["_strings"]().preset(setup.get("preset"))["instrument"]
    return setup


def save(mix, args: dict) -> dict:
    """Save one tool of a channel, one machine, all its built-in tools, or its strings instrument, under a name."""
    _project, root, song = mix.open(args)
    target = mix.target(song, args.get("target"))
    holder, key = mix.holder(copy.deepcopy(song), target)
    chain = holder.get(key) if isinstance(holder.get(key), list) else []
    made = setup = None
    if args.get("instrument") not in (None, False, "false"):
        if args.get("tool") or args.get("machine") or args.get("role"):
            raise mix.bad("A saved instrument is the track's strings: leave tool, machine and role out.")
        setup = _strings_of(mix, song, target)
        stages = []
    elif args.get("machine"):
        if args.get("tool") or args.get("role"):
            raise mix.bad("A machine setting is the whole machine: leave tool and role out.")
        found = next((r for r in holder.get("machines") or [] if args["machine"] in (r.get("id"), r.get("machine"))), None)
        if found is None:
            raise mix.bad(f"{target} has no machine '{args['machine']}' to save.")
        used = {t for t in (found.get("tools") or {}).values() if t}
        stages = [s for s in chain if mix.n["_is_paw"](s) and s.get("id") in used]
        made = {"name": found["machine"], "character": found["character"],
                **{k: copy.deepcopy(found[k]) for k in ("amount", "parts", "knobs", "on") if k in found},
                "tools": {part: t for part, t in found["tools"].items() if t in {s["id"] for s in stages}}}
        peak = mix.take_peak_db(song, target, root)
        if peak is not None:
            made["peak_db"] = round(peak, 2)
    elif args.get("tool"):
        stages = [chain[mix.find(chain, args["tool"], target)]]
    else:
        stages = [s for s in chain if mix.n["_is_paw"](s)]
    if not stages and not setup:
        raise mix.bad(f"{target} has no built-in tools to save.")
    newest = {t["kind"]: t.get("version", 1) for t in mix.table()["tools"]}
    scope = args.get("scope") or "user"
    if scope not in ("song", "user"):
        raise mix.bad("scope is song (kept in this song) or user (kept for every song).")
    if not args.get("name"):
        raise mix.bad("name is required.")
    record = _words(mix, args, {
        "format": FORMAT, "id": "s" + secrets.token_hex(6), "what": "instrument" if setup else "machine" if made else "tool" if args.get("tool") else "channel",
        **({"machine": made} if made else {}), **({"engine": setup} if setup else {}),
        "name": "", "folder": "", "notes": "", "tags": [], "role": "", "saved": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "stages": [{"fx": s["fx"], "id": s.get("id") or s["fx"][4:], "v": s.get("v") or newest.get(s["fx"], 1),
                    **{f: copy.deepcopy(s[f]) for f in SAVED_FIELDS if f in s and not (f == "beside" and args.get("tool"))}} for s in stages],
    }) | {"scope": scope}
    records, _unreadable = _read_all(mix, args, root)
    folder = _folder_of(mix, scope, args, root)
    other = _clash(mix, records, record)
    replaced = None
    if other:
        if args.get("replace") not in (True, "true"):
            raise mix.bad(f"There is already a setting '{record['name']}' there. Choose another name, or pass replace true.", "name_taken")
        record["id"] = other["id"]
        replaced = _set_aside(folder, other["id"])
    clean(mix, record)
    _write(folder, record)
    _one_default(mix, args, root, records, record)
    out = {"saved": _summary(mix, record, _labels(mix))}
    left = [str(s.get("fx")) for s in chain if not mix.n["_is_paw"](s)]
    notes = []
    if left and not args.get("tool") and not made and not setup:
        notes.append("Not saved, because they are not built-in tools: " + ", ".join(left) + ".")
    if any(lane.get("tool") in {s.get("id") for s in stages} for lane in mix.lanes(holder)):
        notes.append("Automation belongs to the song and is not part of a saved setting.")
    if replaced:
        notes.append("The setting it replaces was set aside, not erased.")
    if notes:
        out["note"] = " ".join(notes)
    return out


def _pick(mix, records: list, wanted, song: dict, target: str, op: dict) -> dict:
    if wanted == "default":
        role = _role(mix, song, target, op.get("role"))
        if not role:
            raise mix.bad(f"{target[6:]}'s name does not say what kind of track it is; pass role.")
        kind = str(op.get("kind") or "")
        kind = kind if not kind or kind.startswith("paw:") else "paw:" + kind
        found = [r for r in records if r.get("role") == role and (r["what"] == "tool" and r["stages"][0]["fx"] == kind if kind else r["what"] == "channel")]
        if not found:
            raise mix.bad(f"There is no default {kind or 'channel setting'} for {role}.", "unknown_setting")
        # The song's own default beats the user's.
        return found[0]
    found = [r for r in records if r["id"] == wanted] or [r for r in records if r["name"].lower() == str(wanted or "").lower()]
    if not found:
        raise mix.bad(f"There is no saved setting '{wanted}'.", "unknown_setting")
    if len(found) > 1:
        where = ", ".join(f"{r['id']} ({r['scope']}{', ' + r['folder'] if r.get('folder') else ''})" for r in found)
        raise mix.bad(f"Several settings are called '{wanted}': {where}. Pass the id.")
    return found[0]


def change(mix, args: dict) -> dict:
    """Rename a setting, or change its folder, notes, tags or the kind of track it is the default for."""
    _project, root, song = mix.open(args)
    records, _unreadable = _read_all(mix, args, root)
    if args.get("start") is not None:
        return _start_with(mix, args, root, records)
    record = _pick(mix, records, args.get("setting"), song, "master", {})
    if all(args.get(k) is None for k in ("name", "folder", "notes", "tags", "role")):
        raise mix.bad("Give what to change: name, folder, notes, tags or role.")
    if record["what"] == "machine" and args.get("role"):
        raise mix.bad("A machine setting is not a default for a kind of track; use start to begin new machines with it.")
    if record["what"] == "instrument" and args.get("role"):
        raise mix.bad("A saved instrument is not a default for a kind of track.")
    changed = _words(mix, args, record)
    if _clash(mix, records, changed):
        raise mix.bad(f"There is already a setting '{changed['name']}' there.", "name_taken")
    _write(_folder_of(mix, changed["scope"], args, root), changed)
    if args.get("role"):
        _one_default(mix, args, root, records, changed)
    return {"saved": _summary(mix, changed, _labels(mix))}


def _start_with(mix, args: dict, root: Path, records: list) -> dict:
    """Choose what a new machine of one kind begins with: a saved setting, a starting point, or neither."""
    machine, wanted = str(args.get("machine") or ""), str(args.get("start") or "")
    definition = mix.machines().get(machine) if machine != "about" else None
    if not definition:
        raise mix.bad("machine names the kind of machine start is for, such as 'space'.")
    chosen = starts(args)
    if not wanted:
        chosen.pop(machine, None)
    elif wanted in definition["characters"]:
        chosen[machine] = wanted
    else:
        mine = [r for r in records if r["what"] == "machine" and r["machine"]["name"] == machine and wanted in (r["id"], r["name"])]
        if len(mine) != 1:
            raise mix.bad(f"{definition['name']} has no starting point or saved setting '{wanted}'.", "unknown_setting")
        if mine[0]["scope"] != "user":
            raise mix.bad("New machines can start only with a setting kept for every song.")
        chosen[machine] = mine[0]["id"]
    _keep_starts(mix, args, root, chosen)
    return {"new_machines_start_with": chosen}


def delete(mix, args: dict) -> dict:
    _project, root, song = mix.open(args)
    records, _unreadable = _read_all(mix, args, root)
    record = _pick(mix, records, args.get("setting"), song, "master", {})
    kept = _set_aside(_folder_of(mix, record["scope"], args, root), record["id"])
    chosen = starts(args)
    if record["id"] in chosen.values():
        _keep_starts(mix, args, root, {k: v for k, v in chosen.items() if v != record["id"]})
    return {"deleted": {k: record.get(k) for k in ("id", "scope", "what", "name", "folder")}, "kept_at": kept}


# ---- song edits -------------------------------------------------------------


def _new_machines(mix, args: dict, song: dict, ops: list, default) -> list:
    """A machine added without saying how begins as the user chose new ones of its kind to."""
    chosen = starts(args)
    if not chosen:
        return ops
    out = []
    for op in ops:
        wanted = chosen.get(op.get("machine")) if isinstance(op, dict) and op.get("op") == "machine" and isinstance(op.get("machine"), str) else None
        if wanted and not any(op.get(k) is not None for k in ("character", "amount", "knobs", "parts", "remove", "id")):
            target = mix.target(song, op.get("target", default))
            holder = mix.holder(copy.deepcopy(song), target)[0]
            if not any(r.get("machine") == op["machine"] for r in holder.get("machines") or []):
                if wanted in (mix.machines().get(op["machine"]) or {}).get("characters", {}):
                    op = {**op, "character": wanted}
                elif _ID.match(wanted):
                    op = {"op": "use", "target": target, "setting": wanted}
        out.append(op)
    return out


def expand(mix, args: dict, root: Path, song: dict, ops, default):
    """Every use op with the named setting read into it, so a proposal keeps exactly what was tried."""
    if not isinstance(ops, list):
        return ops
    ops = _new_machines(mix, args, song, ops, default)
    if not any(isinstance(op, dict) and op.get("op") == "use" and "saved" not in op for op in ops):
        return ops
    records, _unreadable = _read_all(mix, args, root)
    out = []
    for op in ops:
        if not isinstance(op, dict) or op.get("op") != "use" or "saved" in op:
            out.append(op)
            continue
        target = mix.target(song, op.get("target", default))
        record = _pick(mix, records, op.get("setting"), song, target, op)
        out.append({**{k: v for k, v in op.items() if k in ("op", "target", "tool", "keys")}, "target": target,
                    "setting": record["id"], "saved": {k: v for k, v in record.items() if k != "scope"}})
    return out


def _rekey(mix, song: dict, target: str, stages: list, keys, name: str) -> list:
    """Point the settings' keys at this song's tracks. A source the song lacks is named, never dropped silently."""
    keys = {} if keys is None else keys
    if not isinstance(keys, dict) or not all(isinstance(k, str) and (v is None or isinstance(v, str)) for k, v in keys.items()):
        raise mix.bad("keys maps a track or return the setting listens to onto one of this song, or onto null.")
    wanted = needs(stages)
    stray = sorted(set(keys) - set(wanted["tracks"]) - set(wanted["returns"]))
    if stray:
        raise mix.bad(f"'{name}' does not listen to '{stray[0]}'.")
    missing, dropped = [], []
    for stage in stages:
        for holder, field in list(_sources(stage)):
            key = holder[field]
            listed = isinstance(key.get("from"), list)
            kept = []
            for source in key["from"] if listed else [key]:
                kind = "track" if "track" in source else "return"
                old = source.get(kind)
                new = keys.get(old, old)
                if new is None:
                    dropped.append(old)
                    continue
                new = new.removeprefix(kind + ":")
                if new not in (song.get(kind + "s") or {}):
                    missing.append(f"the {kind} '{new}'")
                elif target == f"{kind}:{new}":
                    raise mix.bad(f"On {new}, '{name}' would listen to itself. Pass keys to point '{old}' elsewhere, or to null.")
                kept.append({**source, kind: new})
            if not kept:
                del holder[field]
            elif listed:
                key["from"] = kept
            else:
                holder[field] = kept[0]
    if missing:
        example = json.dumps({needs(stages)["tracks"][0] if needs(stages)["tracks"] else needs(stages)["returns"][0]: None})
        raise mix.bad(f"'{name}' listens to {' and '.join(dict.fromkeys(missing))}, which this song does not have. "
                      f"Pass keys with a replacement, such as {{\"Kick\": \"BD\"}}, or {example} to go without.", "missing_key")
    return sorted(set(dropped))


def _play(mix, song: dict, target: str, setup: dict, name: str, lines: list) -> None:
    """Give a MIDI track the saved strings instrument, all of it."""
    track = (song.get("tracks") or {}).get(target[6:]) if target.startswith("track:") else None
    if not track or track.get("kind") != "midi":
        raise mix.bad(f"'{name}' is an instrument: put it on a MIDI track.")
    engine = copy.deepcopy(setup)
    try:
        mix.n["_strings"]().check(engine)
    except (FileNotFoundError, ValueError, TypeError) as exc:
        raise mix.bad(f"'{name}' cannot be played here: {str(exc)[:200]}") from exc
    track["engine"] = engine
    lines.append(f"{target}: saved setting '{name}' ({engine['name']} strings)")


def use(mix, song: dict, target: str, op: dict, lines: list) -> None:
    """Put a setting on a channel of the song being edited."""
    record = clean(mix, op.get("saved"))
    name = str(record.get("name") or "the setting")
    if record["what"] == "instrument":
        _play(mix, song, target, record["engine"], name, lines)
        return
    stages = [mix.current(song, stage) for stage in copy.deepcopy(record["stages"])]
    _host, core = mix.core()
    have = {(t["kind"], t.get("version", 1)) for t in core.describe()["tools"]}
    for stage in stages:
        if (stage["fx"], stage["v"]) not in have:
            raise mix.bad(f"'{name}' was made with version {stage['v']} of {stage['fx']}, which this engine does not have; it would not sound the same.")
    dropped = _rekey(mix, song, target, stages, op.get("keys"), name)
    chain = mix.chain(song, target)
    holder, _key = mix.holder(song, target)
    taken = {s.get("id") for s in chain if isinstance(s, dict)}

    def fresh(stage: dict) -> str:
        new = stage["id"] if stage["id"] not in taken else mix.new_id([{"id": i} for i in taken], stage["fx"])
        taken.add(new)
        return new

    replaced_ids = []
    if record["what"] == "machine":
        if op.get("tool"):
            raise mix.bad(f"'{name}' is a whole machine; leave tool out.")
        replaced_ids = mix.restore_machine(song, target, record["machine"], stages, record["id"])
        chain = mix.chain(song, target)
    elif record["what"] == "tool":
        stage = stages[0]
        if op.get("tool"):
            index = mix.find(chain, op["tool"], target)
            if chain[index]["fx"] != stage["fx"]:
                raise mix.bad(f"'{name}' is a setting of {stage['fx']}; '{op['tool']}' is {chain[index]['fx']}.")
        else:
            same = [i for i, s in enumerate(chain) if mix.n["_is_paw"](s) and s["fx"] == stage["fx"]]
            if len(same) > 1:
                raise mix.bad(f"{target} has several of {stage['fx']} ({', '.join(chain[i]['id'] for i in same)}); name one with tool.")
            index = same[0] if same else None
        # Where a tool stands belongs to the channel, not to one tool's setting.
        stage.pop("beside", None)
        if index is None:
            chain.append(stage | {"id": fresh(stage)})
        else:
            chain[index] = stage | {f: chain[index][f] for f in ("id", "beside") if f in chain[index]}
    else:
        if op.get("tool"):
            raise mix.bad(f"'{name}' is a whole channel; leave tool out.")
        old = [s for s in chain if mix.n["_is_paw"](s)]
        replaced_ids = [s.get("id") for s in old]
        # A tool that stays keeps its id, so its automation stays with it.
        same_kind: dict = {}
        for s in old:
            same_kind.setdefault(s["fx"], []).append(s.get("id"))
        new = [stage | {"id": same_kind[stage["fx"]].pop(0) if same_kind.get(stage["fx"]) else fresh(stage)} for stage in stages]
        at = next((i for i, s in enumerate(chain) if mix.n["_is_paw"](s)), len(chain))
        chain[:] = chain[:at] + new + [s for s in chain[at:] if not mix.n["_is_paw"](s)]
    # Lanes of a tool or band that is not there any more go with it, and are counted.
    now = {s.get("id"): s for s in chain if mix.n["_is_paw"](s)}

    def stays(lane: dict) -> bool:
        if lane.get("tool") is None:
            return True
        stage = now.get(lane["tool"])
        if stage is None:
            return False
        parts = str(lane.get("param") or "").split(".")
        return len(parts) != 3 or any(item.get("id") == parts[1] for item in (stage.get("params") or {}).get(parts[0]) or [])

    lanes = mix.lanes(holder)
    kept = [lane for lane in lanes if stays(lane)]
    if len(kept) != len(lanes):
        mix.set_lanes(holder, kept)
        lines.append(f"{target}: removed {len(lanes) - len(kept)} automation lanes of tools or bands the setting does not have")
    for gone in set(replaced_ids) - set(now):
        mix.forget_tool(holder, gone)
    what = mix.machines()[record["machine"]["name"]]["name"] if record["what"] == "machine" else ", ".join(s["fx"] for s in stages)
    lines.append(f"{target}: saved setting '{name}' ({what})" + (f", without listening to {', '.join(dropped)}" if dropped else ""))


# ---- lettered states --------------------------------------------------------


def forget(holder: dict, slot: str) -> None:
    states = holder.get("quick_states")
    if isinstance(states, dict) and slot in states:
        del states[slot]
        if not states:
            del holder["quick_states"]


def shown(holder: dict) -> dict:
    """Which letter is on and which are filled, per tool and for the channel."""
    states = holder.get("quick_states")
    return {slot: {"now": entry.get("now"), "kept": sorted(entry.get("kept") or {})}
            for slot, entry in (states if isinstance(states, dict) else {}).items() if isinstance(entry, dict)}


def switch(mix, song: dict, target: str, op: dict, lines: list) -> None:
    letter = op.get("state")
    if not isinstance(letter, str) or len(letter) != 1 or letter not in LETTERS:
        raise mix.bad("state is A, B, C or D.")
    chain = mix.chain(song, target)
    if op.get("tool"):
        slot, stages = op["tool"], [chain[mix.find(chain, op["tool"], target)]]
    else:
        slot, stages = "channel", [s for s in chain if mix.n["_is_paw"](s)]
        if not stages:
            raise mix.bad(f"{target} has no built-in tools.")
    holder, _key = mix.holder(song, target)
    states = holder.setdefault("quick_states", {})
    entry = states.get(slot) or {"now": "A", "kept": {}}
    before = entry["now"]
    if letter == before:
        states[slot] = entry
        if not entry["kept"]:
            forget(holder, slot)
        return
    entry["kept"][before] = {s["id"]: {"fx": s["fx"], **{f: copy.deepcopy(s[f]) for f in STATE_FIELDS if f in s}} for s in stages}
    wanted = entry["kept"].get(letter)
    entry["now"] = letter
    states[slot] = entry
    if wanted:
        for stage in stages:
            kept = wanted.get(stage["id"])
            if kept and kept.get("fx") == stage["fx"]:
                for field in STATE_FIELDS:
                    stage.pop(field, None)
                    if field in kept:
                        stage[field] = copy.deepcopy(kept[field])
    lines.append(f"{target}: {slot} state {before} → {letter}" + ("" if wanted else f", starting as {before}"))
