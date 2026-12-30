"""Machines: one control over several tools of a channel.

A machine never holds sound of its own. Its tools are ordinary stages of the
channel's chain, and `machines` beside the chain records which of them belong
together. The sound core ignores that record, so a song with a machine plays the
same wherever its tools play.

Two kinds are in the table. One has a single big control and a share for each
part. The other has named knobs and parts that are switched on and off; a part
that was never on has no tool.
"""

from __future__ import annotations

import copy
import functools
import json
import math
from pathlib import Path

TABLE = Path(__file__).resolve().parent.parent / "client" / "machines.json"


@functools.lru_cache(maxsize=1)
def table() -> dict:
    return json.loads(TABLE.read_text(encoding="utf-8"))


def knob_range(knob: dict) -> tuple:
    return knob.get("min", 0), knob.get("max", 100)


# Kept short: it is part of get.tools' short answer. Starting points and knob names come from get.shelf and from the refusals.
HELP = ("{op:'machine', machine, character?, amount?, knobs?, parts?, remove?:true}. Adds a machine or changes it: "
        + ", ".join(name for name in table() if name != "about")
        + ". character is a starting point (get.shelf finds them). vibrance takes amount 0-100 and parts {name:0-200}; "
        "the others take knobs {name:value} and parts {name:true|false}. A wrong name lists the right ones.")


def rounded(value: float) -> float:
    return math.floor(value * 1000 + 0.5) / 1000


def ramp_values(entry: dict, amount: float, share: float) -> dict:
    """Every value the big control moves in one tool, by control path."""
    return {key: rounded(low + (high - low) * (amount / 100) * (share / 100)) for key, (low, high) in (entry.get("ramp") or {}).items()}


def along(points: list, at: float) -> float:
    """The value at `at` (0 to 1) of a knob's travel, over values spread evenly along it."""
    spans = len(points) - 1
    i = min(int(at * spans), spans - 1)
    return rounded(points[i] + (points[i + 1] - points[i]) * (at * spans - i))


def part_of(definition: dict, character: str, part: dict) -> dict:
    """One part as a starting point has it: the part's own settings, with the starting point's over them."""
    over = (definition["characters"][character].get("parts") or {}).get(part["id"]) or {}
    return {"set": {**(part.get("set") or {}), **(over.get("set") or {})}, "knobs": {**(part.get("knobs") or {}), **(over.get("knobs") or {})},
            "stage": over.get("stage") or {}}


def knob_values(definition: dict, moves: dict, positions: dict) -> dict:
    """Every value the knobs move in one tool, by control path."""
    values = {}
    for knob in definition["knobs"]:
        low, high = knob_range(knob)
        for path, points in (moves.get(knob["id"]) or {}).items():
            values[path] = along(points, (positions[knob["id"]] - low) / (high - low))
    return values


def put(params: dict, path: str, value: float, fallback: dict) -> None:
    if "." not in path:
        params[path] = value
        return
    group, item_id, name = path.split(".", 2)
    items = params.setdefault(group, [])
    item = next((i for i in items if i.get("id") == item_id), None)
    if item is None:
        item = copy.deepcopy(next((i for i in (fallback.get(group) or []) if i.get("id") == item_id), {"id": item_id}))
        items.append(item)
    item[name] = value


def place(stage: dict, values: dict, fallback: dict) -> None:
    """Writes values into a stage. `@mix` is the stage's own wet and dry, not one of the tool's controls."""
    for path, value in values.items():
        if path == "@mix":
            stage["mix"] = value
        elif path == "@out_db":
            stage["out_db"] = value
        else:
            put(stage.setdefault("params", {}), path, value, fallback)


def params_of(entry: dict, amount: float, share: float) -> dict:
    params = copy.deepcopy(entry.get("set") or {})
    for path, value in ramp_values(entry, amount, share).items():
        put(params, path, value, entry.get("set") or {})
    return params


def plays(amount: float, share: float) -> bool:
    return amount > 0 and share > 0


def records(holder: dict) -> list:
    found = holder.get("machines")
    return found if isinstance(found, list) else []


def release(holder: dict, tool_id: str) -> None:
    """A tool taken out is no longer its machine's, so a later tool given the same id is not taken over."""
    if not records(holder):
        return
    kept = []
    for record in records(holder):
        record["tools"] = {part: None if tool == tool_id else tool for part, tool in (record.get("tools") or {}).items()}
        if any(record["tools"].values()):
            kept.append(record)
    if kept:
        holder["machines"] = kept
    else:
        del holder["machines"]


def stage_of(chain: list, tool_id) -> dict | None:
    return next((s for s in chain if isinstance(s, dict) and tool_id is not None and s.get("id") == tool_id), None)


def insert(mix, song: dict, chain: list, tool: str, auto_level, at: int) -> dict:
    """A new tool of a machine. A tool without an automatic level has no switch for one."""
    stage = mix.current(song, {"fx": tool, "id": mix.new_id(chain, tool), **({} if auto_level is None else {"auto_level": auto_level}), "params": {}})
    chain.insert(at, stage)
    return stage


# What an instrument says about a track's job when its name says nothing.
_INSTRUMENT_JOBS = {"kit": "drums", "sub_bass": "bass", "pad": "pad", "saw": "lead", "piano": "keys", "finger-bass": "bass",
                    "picked-bass": "bass", "double-bass": "bass", "Axle": "bass", "Walnut": "bass", "Copper": "guitar"}


def job_of(name: str, track: dict, role_from_name) -> str | None:
    """What a track does, for ordering the machines that fit it: its name first, then its instrument."""
    engine = track.get("engine") or {}
    return (role_from_name(name) if role_from_name else None) or _INSTRUMENT_JOBS.get(engine.get("bank") or engine.get("name"))


def restore(mix, song: dict, target: str, made: dict, stages: list, lines: list, setting: str) -> list:
    """Sets the channel's machine to a saved state, adding it where there is none. Returns the ids of
    the tools it took away. `setting` is kept on the machine, so its list shows which one is on."""
    name = made["name"]
    definition = table().get(name) if name != "about" else None
    if not definition:
        raise mix.bad(f"There is no machine '{name}'.")
    if made["character"] not in definition["characters"]:
        raise mix.bad(f"{definition['name']}: this copy has no character '{made['character']}'.")
    if definition.get("only") == "master" and target != "master":
        raise mix.bad(f"{definition['name']} works on the master only.")
    if target.startswith("return:") and isinstance(mix.holder(song, target)[0].get("chain"), str):
        mix.spell_out(song, target, lines)
    holder, _key = mix.holder(song, target)
    chain = mix.chain(song, target)
    record = next((r for r in records(holder) if r.get("machine") == name), None)
    old = dict((record or {}).get("tools") or {})
    saved = {stage["id"]: stage for stage in stages}
    taken = {s.get("id") for s in chain if isinstance(s, dict)}
    order = [part["id"] for part in definition["parts"]]
    gone, kept, previous = [], {}, None
    for at, part in enumerate(order):
        current = stage_of(chain, old.get(part))
        wanted = saved.get(made["tools"].get(part))
        if wanted is None:
            if current is not None:
                chain.remove(current)
                gone.append(current["id"])
            continue
        # Where a tool stands belongs to the channel, not to the machine's setting.
        wanted = {k: v for k, v in wanted.items() if k != "beside"}
        if current is not None:
            stage = wanted | {k: current[k] for k in ("id", "beside") if k in current}
            chain[chain.index(current)] = stage
        else:
            stage = wanted | {"id": mix.new_id([{"id": i} for i in taken], wanted["fx"])}
            taken.add(stage["id"])
            later = (stage_of(chain, old.get(other)) for other in order[at + 1 :])
            where = chain.index(previous) + 1 if previous is not None else next((chain.index(s) for s in later if s is not None), len(chain))
            chain.insert(where, stage)
        if "peak_db" in made:
            stage["params"] = copy.deepcopy(stage.get("params") or {})
            if definition["parts"][at].get("follows_level"):
                follow(stage, definition["parts"][at], mix.take_peak_db(song, target), made["peak_db"])
        kept[part] = stage["id"]
        previous = stage
    used = {r.get("id") for r in records(holder)}
    new = {"id": record["id"] if record else next(f"{name}-{i}" for i in range(1, 100) if f"{name}-{i}" not in used),
           "machine": name, "character": made["character"], "setting": setting, "tools": kept,
           **{k: copy.deepcopy(made[k]) for k in ("amount", "parts", "knobs", "on") if k in made}}
    holder["machines"] = [new if r is record else r for r in records(holder)] if record else [*records(holder), new]
    return gone


def follow(stage: dict, part: dict, peak: float | None, was: float | None = None) -> None:
    """Moves the levels a part works at (a gate's thresholds, a clipper's) with how loud the track is:
    from the level its settings were made at (`was`, else the part's own) to `peak`. A part that says
    `down` moves the other way: a gain in front of a stage that has a fixed level of its own."""
    follows = part.get("follows_level")
    if not follows or peak is None:
        return
    shift = peak - (follows["peak_db"] if was is None else was)
    if follows.get("down"):
        shift = -shift
    low, high = follows.get("min", -80.0), follows.get("max", 0.0)
    for path in follows["controls"]:
        if path in stage.get("params", {}):
            stage["params"][path] = max(low, min(high, rounded(stage["params"][path] + shift)))


def apply(mix, song: dict, target: str, op: dict, lines: list) -> None:
    name = op.get("machine")
    definition = table().get(name) if isinstance(name, str) and name != "about" else None
    if not definition:
        raise mix.bad(f"There is no machine '{name}'. Machines: {', '.join(k for k in table() if k != 'about')}.")
    if definition.get("only") == "master" and target != "master" and not op.get("remove"):
        raise mix.bad(f"{definition['name']} works on the master only.")
    if target.startswith("return:") and isinstance(mix.holder(song, target)[0].get("chain"), str):
        mix.spell_out(song, target, lines)
    holder, key = mix.holder(song, target)
    chain = mix.chain(song, target)
    title = definition["name"]
    mine = [r for r in records(holder) if r.get("machine") == name and (op.get("id") is None or r.get("id") == op.get("id"))]
    record = mine[0] if mine else None
    if op.get("remove"):
        if record is None:
            raise mix.bad(f"{target} has no {title} to remove.")
        for tool in (record.get("tools") or {}).values():
            if stage_of(chain, tool) is not None:
                mix.stage(song, target, {"op": "remove", "tool": tool}, [])
        holder["machines"] = [r for r in records(holder) if r.get("id") != record.get("id")]
        if not holder["machines"]:
            del holder["machines"]
        lines.append(f"{target}: removed {title}")
        return
    fresh = record is None
    used = {r.get("id") for r in records(holder)}
    new_id = next(f"{name}-{i}" for i in range(1, 100) if f"{name}-{i}" not in used)
    if fresh:
        record = {"id": new_id, "machine": name, "character": definition["character"], "tools": {}}
    before = record.get("character")
    record.pop("setting", None)  # turned from here on, it is no longer that saved one
    if op.get("character") is not None:
        if op["character"] not in definition["characters"]:
            raise mix.bad(f"{title} has no character '{op['character']}'. It has: {', '.join(definition['characters'])}.")
        record["character"] = op["character"]
    character = definition["characters"].get(record.get("character"))
    if character is None:
        raise mix.bad(f"{target}: this {title} was made with the character '{record.get('character')}', which this copy does not have. Pick a character.")
    move = turn_knobs if "knobs" in definition else turn_one
    said = move(mix, song, target, chain, definition, record, op, fresh, record.get("character") != before)
    if fresh:
        holder["machines"] = [*records(holder), record]
    lines.append(f"{target}: {title} {said.format(how='added' if fresh else 'set')}")


def turn_one(mix, song: dict, target: str, chain: list, definition: dict, record: dict, op: dict, fresh: bool, restart: bool) -> str:
    """A machine with one big control and a share for each part."""
    title = definition["name"]
    if op.get("knobs") is not None:
        raise mix.bad(f"{title} has no knobs: it takes amount and parts.")
    parts = [p["id"] for p in definition["parts"]]
    record.setdefault("amount", definition["default_amount"])
    if op.get("amount") is not None:
        record["amount"] = mix.number(op["amount"], 0, 100, f"{title} amount")
    wanted: dict = {}
    if op.get("parts") is not None:
        if not isinstance(op["parts"], dict) or set(op["parts"]) - set(parts):
            raise mix.bad(f"parts names any of {', '.join(parts)}, each from 0 to 200.")
        wanted = {p: mix.number(v, 0, 200, p) for p, v in op["parts"].items()}
    record["parts"] = {**{p: 100 for p in parts}, **(record.get("parts") or {}), **wanted}
    character = definition["characters"][record["character"]]
    previous = None
    for part in definition["parts"]:
        entry, share = character[part["id"]], record["parts"][part["id"]]
        stage = stage_of(chain, record["tools"].get(part["id"]))
        if stage is None:
            # A tool taken out by hand stays out until its part is asked for.
            if not fresh and part["id"] not in (op.get("parts") or {}):
                continue
            at = chain.index(previous) + 1 if previous is not None else len(chain)
            stage = insert(mix, song, chain, part["tool"], True, at)
            stage["params"] = params_of(entry, record["amount"], share)
            record["tools"][part["id"]] = stage["id"]
        elif restart:
            stage["params"] = params_of(entry, record["amount"], share)
        else:
            place(stage, ramp_values(entry, record["amount"], share), entry.get("set") or {})
        if plays(record["amount"], share):
            stage.pop("bypass", None)
        else:
            stage["bypass"] = True
        previous = stage
    return "{how} at " + f"{record['amount']:g}% ({character['name']})"


def turn_knobs(mix, song: dict, target: str, chain: list, definition: dict, record: dict, op: dict, fresh: bool, restart: bool) -> str:
    """A machine with named knobs and parts that are on or off."""
    title = definition["name"]
    if op.get("amount") is not None:
        raise mix.bad(f"{title} has no amount: it takes knobs ({', '.join(k['id'] for k in definition['knobs'])}) and parts.")
    parts = {p["id"]: p for p in definition["parts"]}
    knobs = {k["id"]: k for k in definition["knobs"]}
    character = definition["characters"][record["character"]]
    turned = op.get("knobs")
    if turned is not None and (not isinstance(turned, dict) or set(turned) - set(knobs)):
        raise mix.bad(f"knobs names any of {', '.join(knobs)}.")
    switched = op.get("parts")
    if switched is not None and (not isinstance(switched, dict) or set(switched) - set(parts) or not all(isinstance(v, bool) for v in switched.values())):
        raise mix.bad(f"parts names any of {', '.join(parts)}, each true or false.")
    if definition.get("one_of") and sum((switched or {}).values()) > 1:
        raise mix.bad(f"{title} plays one of its parts at a time: switch one on.")
    positions = {name: knob.get("default", 50) for name, knob in knobs.items()} | (record.get("knobs") or {})
    trim = next((name for name, knob in knobs.items() if knob.get("trim")), None)
    old_trim = positions.get(trim) if trim else None
    for name, value in (turned or {}).items():
        positions[name] = mix.number(value, *knob_range(knobs[name]), f"{title} {name}")
    record["knobs"] = positions

    on = {p: p in character["on"] for p in parts} if fresh or restart else {p: bool((record.get("on") or {}).get(p)) for p in parts}

    def switch(part: str, value: bool) -> None:
        if value and definition.get("one_of"):
            on.update(dict.fromkeys(on, False))
        on[part] = value

    for part, value in (switched or {}).items():
        switch(part, value)
    asked = dict(switched or {})
    # A part may join once a knob passes a point, unless this call says otherwise about it.
    for name, part in parts.items():
        joins = part.get("joins") or {}
        if name not in (switched or {}) and (fresh or restart or set(joins) & set(turned or {})) and any(positions[k] > at for k, at in joins.items()) and not on[name]:
            switch(name, True)
            asked[name] = True
    # A knob that moves nothing that is on switches its first part on.
    for name in turned or {}:
        moved = [p for p, part in parts.items() if name in part_of(definition, record["character"], part)["knobs"]]
        if moved and not any(on[p] for p in moved):
            switch(moved[0], True)
            asked[moved[0]] = True
    # A helper of other parts is on exactly when one of them is.
    for name, part in parts.items():
        if part.get("with"):
            on[name] = any(on[other] for other in part["with"])
            if any(other in asked for other in part["with"]):
                asked[name] = on[name]
    record["on"] = on

    previous = None
    stages = {}
    for at_part, (name, part) in enumerate(parts.items()):
        entry = part_of(definition, record["character"], part)
        returns = part.get("return") if target.startswith("return:") else None
        stage = stage_of(chain, record["tools"].get(name))
        made = stage is None
        if made:
            # A tool taken out by hand stays out until its part is switched on again.
            if not on[name] or (name in record["tools"] and not asked.get(name)):
                continue
            if previous is not None:
                at = chain.index(previous) + 1
            else:
                later = (stage_of(chain, record["tools"].get(other)) for other in list(parts)[at_part + 1:])
                at = next((chain.index(s) for s in later if s is not None), len(chain))
            stage = insert(mix, song, chain, part["tool"], None if part.get("auto_level") is False else True, at)
            record["tools"][name] = stage["id"]
        moved = knob_values(definition, entry["knobs"], positions)
        if made or restart:
            stage["params"] = {}
            stage.pop("mix", None)
            fixed = copy.deepcopy(entry["set"])
            if "@mix" in fixed:
                stage["mix"] = fixed.pop("@mix")
            stage["params"] = fixed
            # What a starting point asks of the stage itself, such as the band the tool works on.
            stage.pop("ranges", None)
            stage.update(copy.deepcopy(entry["stage"]))
            place(stage, moved, entry["set"])
            if part.get("follows_level"):
                follow(stage, part, mix.take_peak_db(song, target))
        elif turned:
            place(stage, {path: value for knob in turned for path, value in knob_values(definition, {knob: entry["knobs"].get(knob) or {}}, positions).items()}, entry["set"])
        if returns:
            place(stage, returns.get("set") or {}, {})
            if part.get("auto_level") is not False:
                stage["auto_level"] = False
        if on[name]:
            stage.pop("bypass", None)
        else:
            stage["bypass"] = True
        stages[name] = stage
        previous = stage

    if trim:
        level = positions[trim]
        last = next((stages[p] for p in reversed(list(parts)) if p in stages and on[p] and parts[p].get("auto_level") is not False), None)
        if level or level != old_trim:
            for stage in stages.values():
                if stage.get("out_db") in (old_trim, level):
                    stage.pop("out_db", None)
            if level and last is not None:
                last["out_db"] = level
    return "{how} (" + f"{character['name']}: {', '.join(parts[p]['name'] for p in parts if on[p] and not parts[p].get('with')) or 'every part off'})"
