"""pawmusic's mix actions for people and agents: read, edit, measure, try, keep and suggest.

pawmusic_helper loads this file and registers the commands. Every write goes
through apply_ops and one save, so one call is one Undo step. Proposals and
measurements are stored beside the Studio's settings, never in the song.
"""

from __future__ import annotations

import contextlib
import copy
import functools
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil

_SPEC = importlib.util.spec_from_file_location("pawmusic_mix_analysis", Path(__file__).resolve().with_name("mix_analysis.py"))
_LEVEL_SPEC = importlib.util.spec_from_file_location("pawmusic_mix_level", Path(__file__).resolve().with_name("mix_level.py"))
mix_level = importlib.util.module_from_spec(_LEVEL_SPEC)
_LEVEL_SPEC.loader.exec_module(mix_level)
_MASTER_SPEC = importlib.util.spec_from_file_location("pawmusic_mix_master", Path(__file__).resolve().with_name("mix_master.py"))
mix_master = importlib.util.module_from_spec(_MASTER_SPEC)
_MASTER_SPEC.loader.exec_module(mix_master)
_SETTINGS_SPEC = importlib.util.spec_from_file_location("pawmusic_mix_settings", Path(__file__).resolve().with_name("mix_settings.py"))
mix_settings = importlib.util.module_from_spec(_SETTINGS_SPEC)
_SETTINGS_SPEC.loader.exec_module(mix_settings)

_SUGGEST_SPEC = importlib.util.spec_from_file_location("pawmusic_mix_suggest", Path(__file__).resolve().with_name("mix_suggest.py"))
mix_suggest = importlib.util.module_from_spec(_SUGGEST_SPEC)
_SUGGEST_SPEC.loader.exec_module(mix_suggest)
_MACHINES_SPEC = importlib.util.spec_from_file_location("pawmusic_mix_machines", Path(__file__).resolve().with_name("mix_machines.py"))
mix_machines = importlib.util.module_from_spec(_MACHINES_SPEC)
_MACHINES_SPEC.loader.exec_module(mix_machines)

ABOUT = {
    "paw:eq": "Shapes tone with bands that can follow the level.",
    "paw:comp": "Evens loud and quiet, or ducks under another track.",
    "paw:multiband": "Compresses up to six frequency ranges apart.",
    "paw:gate": "Lowers what is under a threshold.",
    "paw:limit": "Keeps the peaks under a ceiling.",
    "paw:drive": "Harmonics for warmth, edge or dirt. For a guitar or bass amp sound use amp or bassamp; for a tape machine's colour use tape.",
    "paw:amp": "Guitar amp and speaker for a dry or clean guitar. Good for: voice 'clean glass' (sparkling arpeggios, start gain 4), 'clean warm' (soft strumming, 2.5), 'crunch mid' (rhythm that cuts through, 4), 'crunch open' (loose rock strumming, 3), 'high thick' (heavy chords and long leads, 5), 'high tight' (fast muted riffs, 5). Not for: a sound that already went through an amp or cabinet, acoustic guitar, keys that should stay clean (for a little dirt use paw:drive). Gain does not make strings ring longer than the part plays them.",
    "paw:bassamp": "Bass amp and speaker for a dry or clean bass. Good for: voice 'round' (warm fingered lines under a mix, start gain 5), 'grit' (picked or driving bass that must be heard on small speakers, 6). Not for: a synth sub, a bass that is already amped, or 'grit' where the bass carries the low end alone.",
    "paw:reverb": "Puts the sound in a room you can shape. For a given cabinet or room response use cabinet; for repeats heard apart use delay.",
    "paw:delay": "Repeats the sound in time, as echoes. For space without separate repeats use reverb; to thicken use chorus.",
    "paw:strip": "EQ and dynamics in one channel.",
    "paw:trim": "Turns the channel up or down, or ducks it. It can lower it while another one plays.",
    "paw:room": "Lowers this only where it covers a lead. It acts in the ranges and moments where this channel covers a lead heard on its key, such as backing under a voice. To duck the whole channel use trim or comp with a key.",
    "paw:clip": "Shaves peaks before the limiter, for loudness. It gives loudness with less pumping. To only hold a ceiling use limit.",
    "paw:tape": "A tape machine's colour and wear. Soft saturation, a low bump, less top, hiss or pitch wander if wanted. For plain harmonics use drive; for a worn radio or cassette sound use media.",
    "paw:dither": "Last step on the master before fewer bits. It is not a tool to mix with.",
    "paw:low": "Shapes the low end of a bass, bus or master. Level, punch, tail, harmonics for small speakers, mono below a frequency. For one booming note use an eq band.",
    "paw:width": "Makes a sound wider or narrower. Overall or by range; it keeps the bass in the middle and gives a mono sound sides. For left and right delay or polarity use strip.",
    "paw:smooth": "Tames harsh or ringing spots while they stick out. It can also pull the tone toward a target. For sharp s and t in a voice use deess; for a fixed change of tone use eq.",
    "paw:deess": "Turns down sharp s, sh and t sounds in a voice. They are judged against the voice around them. For harshness that is not a consonant use smooth or a moving eq band.",
    "paw:transient": "Raises or lowers each hit and its ring. It works at any level, on things such as drum punch or room tail. To even out loud and quiet use comp.",
    "paw:align": "Lines up two recordings of one source. Polarity, a tiny delay, a turn of phase, as for two microphones on one amp. For an echo you hear use delay.",
    "paw:breath": "Lowers breaths and pops in a voice. It leaves consonants alone. For noise between phrases use gate.",
    "paw:chorus": "Chorus, flanger, phaser or doubler. To thicken or move a sound, in time with the song if asked. For repeats heard apart use delay.",
    "paw:ringmod": "Tremolo or ring modulation. Volume moving in time, or metallic tones. For pumping that follows another track use trim or comp with a key.",
    "paw:chop": "Stutters and chopped repeats in song time. Gates, reverses and pitched steps too. For an even echo use delay.",
    "paw:filter": "A filter that is played, for wahs and sweeps. Swept by hand, by the level of this or another track, or in time. To correct tone use eq.",
    "paw:cabinet": "Speaker cabinet or room from an impulse response. Also your own file. Where an amp is needed too use amp or bassamp; for an adjustable space use reverb.",
    "paw:media": "Radio, cassette, record or telephone sound. With wear. For warmth without the damage use tape.",
    "paw:vocoder": "Lets this track's voice shape another track. A synth or another track: vocoder, formant, talkbox and robot voices. It is meant for a voice.",
    "paw:string_detail": "Adds pick and fret noise to a plucked part. Pick contact, fret movement and string reflection, for a string part that sounds too clean. It makes no notes of its own.",
}

OPS = {
    "add": "{op:'add', tool:'paw:…', at?, id?, params?, bypass?, mix?, scope?, auto_level?, out_db?, key?, link?, file?, notes_from?, ranges?, beside?}. key is what the tool listens to: \"kick\", \"return:<name>\" or {track, tap?, gain_db?}. A multiband needs one band more than the highest split it sets.",
    "set": "{op:'set', tool:<id>, params?, …}. Only what you name changes; null puts a value back to its default. Group items are matched by id; {id, remove:true} deletes one. ranges:[{id, lo_hz?, hi_hz?, wet?, edge_oct?, solo?}] (at most 6) keeps any tool to those frequencies; the whole list is replaced. beside:true puts a tool side by side with the one before it: both hear the same sound and what each changes is added.",
    "remove": "{op:'remove', tool:<id>}",
    "move": "{op:'move', tool:<id>, at}",
    "automate": "{op:'automate', tool?:<id>, param, points:[{bar, beat?, value}]}. bar and beat count from 1, as Studio shows them; the older [position from 0, value] pairs still work. Without tool: gain_db, pan or send:<bus> of a track. A switch, a choice or bypass holds each value until the next point (on a song of the first sound it slides between them). Empty points remove the lane.",
    "channel": "{op:'channel', gain_db?, pan?, mute?, solo?} on a track, {gain_db} on a return, master settings on master.",
    "send": "{op:'send', bus, db}. db null removes the send.",
    "duck": "{op:'duck', from:<track>, targets:[<track>…], amount_db?, threshold_db?, attack_ms?, release_ms?, tap?}: lowers every target while 'from' plays. Two duck ops in one call make a chain (A lowers B, the lowered B lowers C).",
    "machine": mix_machines.HELP,
    "level": mix_level.HELP,
    "sound": "{op:'sound'} moves a song made before the current sound (song.sound below the newest) to it: corrected tools, levels and built-in instruments, exports that follow the song's time, a loop that ends where it ends, and stretched or transposed clips made by the method that suits them, which is heard as a change. Only when asked for, or when the person wants one of those corrections; one Undo step.",
    **mix_settings.HELP,
}

_SHAPE_KINDS = ("smooth", "deess", "transient", "align", "breath")
_STAGE_FIELDS = ("bypass", "mix", "scope", "auto_level", "out_db", "key", "link", "file", "notes_from", "ranges", "beside")
_OP_FIELDS = {
    "add": {"tool", "at", "id", "params", *_STAGE_FIELDS},
    "set": {"tool", "params", *_STAGE_FIELDS},
    "remove": {"tool"},
    "move": {"tool", "at"},
    "automate": {"tool", "param", "points"},
    "channel": set(),
    "send": {"bus", "db"},
    "duck": {"from", "targets", "amount_db", "threshold_db", "attack_ms", "release_ms", "tap"},
    "clip_gain": {"clip", "gain_db"},
    "sound": set(),
    "use": {"setting", "saved", "tool", "keys", "role", "kind"},
    "state": {"tool", "state"},
    "machine": {"machine", "id", "amount", "start", "character", "knobs", "parts", "remove"},
}
# Operations that are worked out into others before they are applied.
_WORKED_OUT = ("level",)
_PROPOSAL_ID = re.compile(r"^(p[0-9a-f]{8})-(untouched|[1-9][0-9]?)$")
_KEEP_SETS, _KEEP_MEASUREMENTS = 12, 60
_BARS = re.compile(r"\s*(\d{1,6})\s*(?:[-,]\s*(\d{1,6})\s*)?")
_KEY_SHAPE = 'key is a track name such as "kick", "return:<name>", or {"track": "kick"} (with tap or gain_db if wanted).'
_NO_WASMTIME = ("pawmusic's own tools run on the wasmtime package, which the engine's Python does not have. "
                "Install the engine's requirements with that Python: python -m pip install -r requirements.txt")


def track_reasons(result: dict) -> dict:
    """Why each channel is moved, by channel id, from a suggestion's moves, findings or problems."""
    out: dict[str, list] = {}
    for item in [*(result.get("moves") or []), *(result.get("findings") or []), *(result.get("problems") or [])]:
        who = item.get("track") or item.get("target") or result.get("track")
        if who and item.get("reason"):
            who = str(who)
            who = who if who == "master" or who.startswith(("track:", "return:")) else "track:" + who
            if item["reason"] not in out.setdefault(who, []):
                out[who].append(item["reason"])
    return {who: " ".join(said[:3])[:300] for who, said in out.items()}


def canonical(value) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(value) -> str:
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()[:12]


def clean_numbers(value):
    """JSON without NaN or Infinity, rounded for reading."""
    if isinstance(value, dict):
        return {k: clean_numbers(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [clean_numbers(v) for v in value]
    if isinstance(value, float) or type(value).__module__ == "numpy":
        number = float(value)
        return round(number, 4) if math.isfinite(number) else None
    return value


class Mix:
    def __init__(self, names: dict):
        self.n = names
        self.Error = names["BridgeError"]
        self._analysis = None

    @property
    def a(self):
        # numpy and scipy are loaded only when something is measured.
        if self._analysis is None:
            module = importlib.util.module_from_spec(_SPEC)
            _SPEC.loader.exec_module(module)
            self._analysis = module
        return self._analysis

    def bad(self, message: str, code: str = "invalid_value"):
        return self.Error(code, message)

    def open(self, args: dict):
        project, _ = self.n["_engine"](args.get("engine") or "")
        root = self.n["_song"](project, args.get("song") or "")
        return project, root, project.load_song(root)

    def core(self):
        try:
            import core_host

            return core_host, core_host.Core()
        except ImportError as exc:
            raise self.bad("The engine does not provide pawmusic's built-in tools.", "engine_unavailable") from exc
        except RuntimeError as exc:
            missing = importlib.util.find_spec("wasmtime") is None
            raise self.bad(_NO_WASMTIME if missing else str(exc)[:300], "engine_unavailable") from exc

    def table(self, table: dict | None = None) -> dict:
        if table is None:
            _host, core = self.core()
            table = core.describe()
        # A kind can have several versions, the older ones kept for songs that
        # hold them: offer the newest.
        newest = {}
        for tool in table["tools"]:
            if tool.get("version", 1) >= newest.get(tool["kind"], tool).get("version", 1):
                newest[tool["kind"]] = tool
        table["tools"] = [tool for tool in table["tools"] if newest[tool["kind"]] is tool]
        return table

    def ready(self, kind: str) -> dict | None:
        return next((t for t in self.table()["tools"] if t["kind"] == kind and t["status"] == "ready"), None)

    # ---- channels -----------------------------------------------------------

    def targets(self, song: dict) -> list[str]:
        return ["track:" + n for n in song.get("tracks") or {}] + ["return:" + n for n in song.get("returns") or {}] + ["master"]

    def target(self, song: dict, value) -> str:
        if not isinstance(value, str) or value not in self.targets(song):
            raise self.bad(f"There is no channel '{value}'. Channels: {', '.join(self.targets(song))}.")
        return value

    def holder(self, song: dict, target: str) -> tuple[dict, str]:
        if target == "master":
            return song.setdefault("master", {}), "fx"
        kind, name = target.split(":", 1)
        return (song["tracks"][name], "fx") if kind == "track" else (song["returns"][name], "chain")

    def state(self, song: dict, target: str) -> dict:
        """What of a channel an edit can change. Mute and solo are left out, so
        listening to a part does not make an agent's read stale."""
        if target == "master":
            return {k: v for k, v in (song.get("master") or {}).items()}
        kind, name = target.split(":", 1)
        if kind == "return":
            return dict(song["returns"][name])
        track = song["tracks"][name]
        return {**({"machines": track["machines"]} if track.get("machines") else {}),
                "fx": track.get("fx") or [], "automation": track.get("automation") or {}, "gain_db": track.get("gain_db", 0.0),
                "pan": track.get("pan", 0.0), "sends": track.get("sends") or {}, "locked": bool(track.get("locked")),
                **({"clips": track["clips"]} if track.get("clips") else {})}

    def base(self, song: dict, target: str) -> str:
        return digest(self.state(song, target))

    def song_base(self, song: dict) -> str:
        return digest({t: self.base(song, t) for t in self.targets(song)})

    def locked(self, song: dict, target: str) -> bool:
        return target.startswith("track:") and bool(song["tracks"][target[6:]].get("locked"))

    def unlocked(self, song: dict, target: str) -> None:
        if self.locked(song, target):
            raise self.bad(f"{target[6:]} is locked; unlock it first.", "track_locked")

    # ---- edits --------------------------------------------------------------

    def chain(self, song: dict, target: str) -> list:
        holder, key = self.holder(song, target)
        chain = holder.get(key)
        if isinstance(chain, str):
            raise self.bad(f"{target} plays the preset chain '{chain}'. Give it a list of stages first (studio_set_returns).")
        if chain is None:
            chain = holder[key] = []
        return chain

    def find(self, chain: list, tool_id, target: str) -> int:
        ids = [s.get("id") for s in chain if self.n["_is_paw"](s)]
        for i, stage in enumerate(chain):
            if self.n["_is_paw"](stage) and stage.get("id") == tool_id:
                return i
        raise self.bad(f"{target} has no tool '{tool_id}'. Its tools: {', '.join(map(str, ids)) or 'none'}.")

    def leave(self, chain: list, index: int) -> None:
        """A tool that goes from the head of a side-by-side group leaves the next
        one at its head, so the rest stay together."""
        after = chain[index + 1] if index + 1 < len(chain) else None
        if isinstance(after, dict) and not chain[index].get("beside"):
            after.pop("beside", None)

    def forget_tool(self, holder: dict, tool_id: str) -> None:
        """What a channel keeps about one tool goes with it."""
        mix_settings.forget(holder, tool_id)
        mix_machines.release(holder, tool_id)

    def new_id(self, chain: list, kind: str) -> str:
        used = {s.get("id") for s in chain if isinstance(s, dict)}
        stem = kind.split(":", 1)[-1]
        return next(f"{stem}-{i}" for i in range(1, 200) if f"{stem}-{i}" not in used)

    def merge(self, stage: dict, params, target: str) -> None:
        if not isinstance(params, dict):
            raise self.bad("params must be an object of control names and values.")
        current = stage.setdefault("params", {})
        for name, value in params.items():
            if value is None:
                current.pop(name, None)
                continue
            if not isinstance(value, list):
                current[name] = value
                continue
            items = current.setdefault(name, [])
            for change in value:
                if not isinstance(change, dict) or not isinstance(change.get("id"), str):
                    raise self.bad(f"Every item of {name} needs an id.")
                found = next((i for i, item in enumerate(items) if item.get("id") == change["id"]), None)
                if change.get("remove"):
                    if found is None:
                        raise self.bad(f"{target}: there is no item '{change['id']}' in {name}.")
                    items.pop(found)
                    continue
                if found is None:
                    items.append({k: v for k, v in change.items() if v is not None})
                    continue
                for k, v in change.items():
                    if v is None:
                        items[found].pop(k, None)
                    else:
                        items[found][k] = v
            if not items:
                current.pop(name)

    def key_of(self, song: dict, value, target: str):
        """A key source in the core's own shape; a plain track or return name will do."""
        tracks, returns = song.get("tracks") or {}, song.get("returns") or {}
        if isinstance(value, str):
            for prefix, known, kind in (("track:", tracks, "track"), ("return:", returns, "return")):
                if value.startswith(prefix) and value[len(prefix):] in known:
                    return {kind: value[len(prefix):]}
            if value in tracks:
                return {"track": value}
            if value in returns:
                return {"return": value}
            raise self.bad(f"{target}: there is no track or return '{value}' to listen to. Tracks: {', '.join(tracks)}. {_KEY_SHAPE}")
        if isinstance(value, list) and value:
            sources = [self.key_of(song, item, target) for item in value]
            return sources[0] if len(sources) == 1 else {"from": sources}
        if isinstance(value, dict):
            if isinstance(value.get("from"), list) and value["from"]:
                return {**value, "from": [self.key_of(song, item, target) for item in value["from"]]}
            for kind in ("track", "return"):
                if isinstance(value.get(kind), str):
                    return {**value, kind: value[kind].removeprefix(kind + ":")}
        raise self.bad(f"{target}: this key is not understood. {_KEY_SHAPE}")

    def keyed(self, song: dict, params, target: str):
        """params with the key of every band or other group item in the core's shape."""
        if not isinstance(params, dict):
            return params
        out = {}
        for name, value in params.items():
            if isinstance(value, list):
                value = [{**item, "key": self.key_of(song, item["key"], target)} if isinstance(item, dict) and item.get("key") is not None else item
                         for item in value]
            out[name] = value
        return out

    def split_bands(self, stage: dict, given: dict, added: bool, target: str, lines: list) -> None:
        """A multiband with one band works on the whole range, whatever a split says."""
        if stage.get("fx") != "paw:multiband":
            return
        params = stage.get("params") or {}
        count, tool_id = len(params.get("bands") or []), stage.get("id")
        if not count:
            # Without a band the tool does nothing yet, so it is still being put together.
            return
        for i in range(1, 6):
            name = f"split{i}_hz"
            if i < count or params.get(name) is None:
                continue
            if given.get(name) is not None:
                raise self.bad(f"{target}: {name} is where band {i} ends and band {i + 1} begins, but {tool_id} has {count} band(s), "
                               f"so it would work on the full range. Give it {i + 1} bands; a band with ratio 1 is left alone, for example "
                               "bands [{id:'low', threshold_db:-30, ratio:4}, {id:'high', ratio:1}].")
            if count < 2 and "bands" in given:
                del params[name]
                lines.append(f"{target}: {name} dropped, {tool_id} has one band now")
        if count == 1 and (added or "bands" in given):
            lines.append(f"{target}: {tool_id} has one band, so it works on the whole range")

    def points(self, song: dict, points):
        """{bar, beat?, value} with bar and beat counting from 1, beside the older [position from 0, value]."""
        if not isinstance(points, list):
            return points
        beats = self.beats(song)
        out = []
        for point in points:
            if not isinstance(point, dict):
                out.append(point)
                continue
            if set(point) - {"bar", "beat", "value"} or not {"bar", "value"} <= set(point):
                raise self.bad("A point is {bar, beat?, value} with bar and beat counting from 1, or [position from 0, value].")
            bar = self.number(point["bar"], 1, 100000, "bar")
            beat = self.number(point.get("beat", 1), 1, beats + 1, "beat")
            out.append([bar - 1 + (beat - 1) / beats, point["value"]])
        return out

    def positions(self, song: dict, args: dict) -> dict:
        """args with `bars`, which counts from 1 as Studio shows bars, turned into the positions start_bar and end_bar."""
        value = args.get("bars")
        if value in (None, ""):
            return args
        if args.get("start_bar") not in (None, "") or args.get("end_bar") not in (None, ""):
            raise self.bad("Give bars or start_bar and end_bar, not both.")
        if isinstance(value, str):
            match = _BARS.fullmatch(value)
            value = [int(n) for n in match.groups() if n] if match else None
        elif isinstance(value, int) and not isinstance(value, bool):
            value = [value]
        total = math.ceil(float(song["bars"]))
        if (not isinstance(value, list) or not 1 <= len(value) <= 2 or not all(isinstance(n, int) and not isinstance(n, bool) for n in value)
                or not 1 <= value[0] <= value[-1] <= total):
            raise self.bad(f"bars is a bar number or [first, last], from 1 to {total}; the last bar is included.")
        return {**{k: v for k, v in args.items() if k != "bars"}, "start_bar": value[0] - 1, "end_bar": value[-1]}

    def position(self, value, length: int) -> int:
        if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= length:
            raise self.bad(f"at must be a whole number from 0 to {length}.")
        return value

    def lanes(self, holder: dict) -> list:
        return ((holder.get("automation") or {}).get("fx")) or []

    def set_lanes(self, holder: dict, lanes: list) -> None:
        automation = dict(holder.get("automation") or {})
        if lanes:
            automation["fx"] = lanes
        else:
            automation.pop("fx", None)
        if automation:
            holder["automation"] = automation
        else:
            holder.pop("automation", None)

    def number(self, value, low: float, high: float, what: str) -> float:
        return self.n["_num"](value, low, high, what)

    def apply_ops(self, project, root: Path, song: dict, ops, default=None) -> tuple[dict, list[str], list[str]]:
        """A new song with the operations applied and checked, the channels they
        touch and a line per change. The given song is not modified."""
        self._root = root
        if not isinstance(ops, list) or not 1 <= len(ops) <= 200:
            raise self.bad("ops must be a list of 1 to 200 operations.")
        after = copy.deepcopy(song)
        touched: list[str] = []
        lines: list[str] = []
        anchored: dict[str, list] = {}

        def touch(target: str) -> None:
            self.unlocked(song, target)
            if target in touched:
                return
            touched.append(target)
            holder, key = self.holder(after, target)
            chain = holder.get(key) if isinstance(holder.get(key), list) else []
            # Lanes without a tool id point at a stage by number: remember which stage.
            anchored[target] = [(lane, chain[lane["stage"]]) for lane in self.lanes(holder)
                                if lane.get("tool") is None and isinstance(lane.get("stage"), int) and 0 <= lane["stage"] < len(chain)]

        for op in ops:
            if not isinstance(op, dict) or op.get("op") not in _OP_FIELDS:
                raise self.bad(f"Every operation needs op, one of: {', '.join([*_OP_FIELDS, *_WORKED_OUT])}.")
            kind = op["op"]
            if kind != "channel":
                stray = sorted(set(op) - _OP_FIELDS[kind] - {"op", "target"})
                if stray:
                    raise self.bad(f"The {kind} operation does not take '{stray[0]}'. It is: {OPS[kind]}")
            if kind == "duck":
                self.duck(after, op, touch, lines)
                continue
            if kind == "sound":
                self.sound(root, after, touch, lines)
                continue
            target = self.target(after, op.get("target", default))
            touch(target)
            if kind == "channel":
                self.channel(project, root, after, target, op, lines)
            elif kind == "send":
                self.send(after, target, op, lines)
            elif kind == "automate":
                self.automate(after, target, op, lines)
            elif kind == "clip_gain":
                self.clip_gain(after, target, op, lines)
            elif kind == "use":
                mix_settings.use(self, after, target, op, lines)
            elif kind == "state":
                mix_settings.switch(self, after, target, op, lines)
            elif kind == "machine":
                mix_machines.apply(self, after, target, op, lines)
            else:
                self.stage(after, target, op, lines)

        for target in touched:
            holder, key = self.holder(after, target)
            chain = holder.get(key) if isinstance(holder.get(key), list) else []
            ids = [s.get("id") if self.n["_is_paw"](s) else None for s in chain]
            old = {id(lane): stage for lane, stage in anchored[target]}
            kept = []
            for lane in self.lanes(holder):
                if lane.get("tool") is not None:
                    if lane["tool"] in ids:
                        kept.append(dict(lane, stage=ids.index(lane["tool"])))
                elif id(lane) in old:
                    index = next((i for i, s in enumerate(chain) if s is old[id(lane)]), None)
                    if index is not None:
                        kept.append(dict(lane, stage=index))
                else:
                    kept.append(lane)
            if self.lanes(holder):
                self.set_lanes(holder, kept)
            previous = (song.get("master") or {}) if target == "master" else self.holder(song, target)[0]
            if holder.get(key) == [] and key not in previous:
                del holder[key]
        if "master" not in song and after.get("master") == {}:
            del after["master"]
        self.check(root, song, after, touched)
        return after, touched, lines

    def clip_gain(self, song: dict, target: str, op: dict, lines: list) -> None:
        clips = song["tracks"][target[6:]].get("clips") if target.startswith("track:") else None
        index = op.get("clip")
        if not clips or not isinstance(index, int) or isinstance(index, bool) or not 0 <= index < len(clips):
            raise self.bad(f"{target} has {len(clips or [])} clips; clip counts from 0.")
        old = clips[index].get("gain_db", 0.0)
        clips[index]["gain_db"] = self.number(op.get("gain_db"), -60.0, 24.0, "Clip gain")
        lines.append(f"{target}: clip {index} gain_db {old} → {clips[index]['gain_db']}")

    def current(self, song: dict, stage: dict) -> dict:
        """A tool put on an older song works as tools do now; the rest of the song keeps its sound."""
        import project

        if song.get("sound", 1) < project.SOUND_REVISION:
            stage["sound"] = project.SOUND_REVISION
        return stage

    def sound_chosen(self, song: dict, stage: dict, params, lines: list, target: str):
        """A sound picked for a tool that still plays an earlier version: the tool moves to the current
        sound, which has the choice. `earlier` is what it already plays, so there is nothing to write."""
        if not isinstance(params, dict):
            return params
        _host, core = self.core()
        versions = [t for t in core.describe()["tools"] if t["kind"] == stage.get("fx")]
        if not versions:
            return params
        newest = max(versions, key=lambda t: t["version"])
        choices = {c["name"] for c in newest["controls"] if c.get("lines") and "earlier" in c["values"]}
        revision = stage.get("sound", song.get("sound", 1))
        playing = stage.get("v") or max(t["version"] for t in versions if t.get("since", 1) <= revision)
        if playing >= newest["version"] or not choices & set(params):
            return params
        picked = {name: value for name, value in params.items() if name in choices and value not in (None, "earlier")}
        if not picked:
            rest = {name: value for name, value in params.items() if name not in choices}
            if not rest:
                raise self.bad(f"{target}: {stage.get('id')} already plays the earlier sound.", "no_change")
            return rest
        import project

        stage.pop("v", None)
        stage["sound"] = project.SOUND_REVISION
        lines.append(f"{target}: {stage.get('id')} moved to the current sound, which has this choice")
        return params

    def sound(self, root: Path, song: dict, touch, lines: list) -> None:
        """Move an older song to the newest sound (engine/CONTRACT.md, "Sound revisions")."""
        import project

        old, newest = song.get("sound", 1), project.SOUND_REVISION
        _host, core = self.core()
        versions = core.describe()["tools"]

        def newest_at(kind: str, revision: int) -> int:
            return max(t["version"] for t in versions if t["kind"] == kind and t.get("since", 1) <= revision)

        targets = [f"track:{n}" for n in song.get("tracks") or {}] + [f"return:{n}" for n in song.get("returns") or {}] + ["master"]
        behind = old < newest
        import clip_audio
        import clip_edit

        # Clips stretched or transposed before there was a choice take the method that suits them.
        for name, track in (song.get("tracks") or {}).items():
            kept = [c for c in track.get("clips") or [] if clip_audio.moved(c) and not clip_audio.revised(c)]
            if not kept:
                continue
            touch(f"track:{name}")
            behind = True
            for clip in kept:
                clip["sound"] = newest
            clip_edit.hear(root, track, kept)
            lines.append(f"track:{name}: {len(kept)} stretched or transposed clip{'s' if len(kept) > 1 else ''} now made by the method that suits the recording")
        # Built-in instruments move with the song, so their tracks are part of the edit (and of its lock check).
        moved = []
        for name, track in (song.get("tracks") or {}).items():
            engine = track.get("engine") or {}
            if track.get("kind") != "midi" or not project.has_versions(engine):
                continue
            # On a song that already has current instruments, a marked track was set that way on purpose.
            if old < project.INSTRUMENT_SOUND:
                if not project.current_instrument(song, engine):
                    moved.append(name)
                touch(f"track:{name}")
                engine.pop("sound", None)
        behind = behind or bool(moved)
        for target in targets:
            holder, key = self.holder(song, target)
            chain = holder.get(key)
            stages = [s for s in chain if self.n["_is_paw"](s)] if isinstance(chain, list) else []
            if not stages or not (old < newest or any(s.get("sound", old) < newest for s in stages)):
                continue
            touch(target)
            behind = True
            for stage in stages:
                was = stage.pop("sound", old)
                if "v" in stage and stage["v"] == newest_at(stage["fx"], was):
                    stage["v"] = newest_at(stage["fx"], newest)
        if not behind:
            raise self.bad("This song already has the newest sound.")
        song["sound"] = newest
        lines.append(f"song: sound {old} → {newest}")
        if moved:
            lines.append("instruments now play their current version on " + ", ".join(moved))
        loop = song.get("loop")
        if isinstance(loop, dict) and not loop.get("past_end"):
            loop["past_end"] = "cut"
            lines.append("song: a loop export now ends where the loop ends")

    def spell_out(self, song: dict, target: str, lines: list) -> None:
        """A return may name a preset chain. A new tool goes behind that chain's own effects; a connection
        (a tool with a key) is refused there."""
        holder, key = self.holder(song, target)
        name = holder.get(key)
        if not isinstance(name, str):
            return
        import daw
        import perform

        try:
            stages = daw.BUILTIN_CHAINS[name] if name in daw.BUILTIN_CHAINS else perform.preset("chains", name)["stages"]
        except (KeyError, ValueError, OSError) as exc:
            raise self.bad(f"{target} plays the preset chain '{name}', which this engine does not have.") from exc
        holder[key] = copy.deepcopy(stages)
        lines.append(f"{target}: preset chain {name} written out as its own effects")

    def stage(self, song: dict, target: str, op: dict, lines: list) -> None:
        kind = op["op"]
        if kind == "add" and not op.get("key"):
            self.spell_out(song, target, lines)
        chain = self.chain(song, target)
        if kind == "add":
            tool = op.get("tool")
            if not isinstance(tool, str) or not tool:
                raise self.bad("add needs tool, such as paw:eq.")
            tool = tool if tool.startswith("paw:") else "paw:" + tool
            tool_id = op.get("id") or self.new_id(chain, tool)
            if any(isinstance(s, dict) and s.get("id") == tool_id for s in chain):
                raise self.bad(f"{target} already has a tool '{tool_id}'.")
            stage = self.current(song, {"fx": tool, "id": tool_id})
            for field in _STAGE_FIELDS:
                if op.get(field) is not None:
                    stage[field] = self.key_of(song, op[field], target) if field == "key" else copy.deepcopy(op[field])
            if op.get("params") is not None:
                self.merge(stage, self.keyed(song, copy.deepcopy(op["params"]), target), target)
            chain.insert(self.position(op.get("at", len(chain)), len(chain)), stage)
            lines.append(f"{target}: added {tool} {tool_id}")
            self.split_bands(stage, op.get("params") or {}, True, target, lines)
            return
        index = self.find(chain, op.get("tool"), target)
        stage = chain[index]
        if kind in ("remove", "move"):
            self.leave(chain, index)
        if kind == "remove":
            chain.pop(index)
            holder, _key = self.holder(song, target)
            if self.lanes(holder):
                self.set_lanes(holder, [l for l in self.lanes(holder) if l.get("tool") != op["tool"]])
            self.forget_tool(holder, op["tool"])
            lines.append(f"{target}: removed {stage['fx']} {stage.get('id')}")
        elif kind == "move":
            chain.pop(index)
            chain.insert(self.position(op.get("at"), len(chain)), stage)
            lines.append(f"{target}: moved {stage.get('id')} to place {op['at']}")
        else:
            changed = []
            for field in _STAGE_FIELDS:
                if field not in op:
                    continue
                if op[field] is None:
                    stage.pop(field, None)
                else:
                    stage[field] = self.key_of(song, op[field], target) if field == "key" else copy.deepcopy(op[field])
                changed.append(field)
            if op.get("params") is not None:
                before = stage.get("params") or {}
                for name, value in op["params"].items():
                    old = before.get(name)
                    changed.append(f"{name} {canonical(old) if old is not None else 'default'} → {canonical(value)}" if not isinstance(value, list) else name)
                self.merge(stage, self.keyed(song, self.sound_chosen(song, stage, copy.deepcopy(op["params"]), lines, target), target), target)
            if not changed:
                raise self.bad("set names nothing to change.")
            lines.append(f"{target}: {stage.get('id')} {', '.join(changed)}"[:200])
            self.split_bands(stage, op.get("params") or {}, False, target, lines)

    def channel(self, project, root: Path, song: dict, target: str, op: dict, lines: list) -> None:
        values = {k: v for k, v in op.items() if k not in ("op", "target")}
        if not values:
            raise self.bad("channel names nothing to change.")
        if target == "master":
            if set(values) & {"fx", "reference"}:
                raise self.bad("Change master tools with add, set, remove and move.")
            current, _before = self.n["_clean_master"](project, root, song, values)
            master = song.setdefault("master", {})
            for name in values:
                old = master.get(name)
                if name in current:
                    master[name] = current[name]
                else:
                    master.pop(name, None)
                lines.append(f"master: {name} {old} → {master.get(name)}")
            return
        kind, name = target.split(":", 1)
        limits = {"gain_db": (-60.0, 12.0)}
        if kind == "track":
            limits["pan"] = (-1.0, 1.0)
        holder = self.holder(song, target)[0]
        for field, value in values.items():
            old = holder.get(field)
            if kind == "track" and field in ("mute", "solo"):
                if not isinstance(value, bool):
                    raise self.bad(f"{field} must be true or false.")
                holder[field] = value
            elif field in limits:
                holder[field] = self.number(value, *limits[field], field)
            else:
                raise self.bad(f"A {kind} has no setting '{field}'.")
            lines.append(f"{target}: {field} {old if old is not None else 0} → {holder[field]}")

    def send(self, song: dict, target: str, op: dict, lines: list) -> None:
        if not target.startswith("track:"):
            raise self.bad("Only a track has sends.")
        bus = op.get("bus")
        if bus not in (song.get("returns") or {}):
            raise self.bad(f"There is no return '{bus}'. Returns: {', '.join(song.get('returns') or {}) or 'none'}.")
        track = song["tracks"][target[6:]]
        sends = dict(track.get("sends") or {})
        old = sends.get(bus)
        if op.get("db") is None:
            sends.pop(bus, None)
        else:
            sends[bus] = self.number(op["db"], -60.0, 12.0, "Send level")
        track["sends"] = sends
        lines.append(f"{target}: send to {bus} {old} → {sends.get(bus)}")

    def automate(self, song: dict, target: str, op: dict, lines: list) -> None:
        param, tool = op.get("param"), op.get("tool")
        if not isinstance(param, str) or not param or len(param) > 80:
            raise self.bad("automate needs param.")
        points = self.points(song, op.get("points"))
        holder, _key = self.holder(song, target)
        if tool is not None:
            chain = self.chain(song, target)
            index = self.find(chain, tool, target)
            # From project.EXPORT_SOUND the printed path follows these lanes too; before it only the core's
            # whole mix did: no plug-in on the master, or in that return.
            import project

            printed = (song.get("master") or {}).get("fx") or []
            if (not target.startswith("track:") and project.sound_of(song, chain[index]) < project.EXPORT_SOUND
                    and not all(self.n["_is_paw"](s) for s in [*printed, *chain])):
                raise self.bad(f"{target} shares its path with a plug-in, so automation of its tools would not be heard and is not saved.")
            clean = self.n["_automation_points"](points, f"Automation of {param}")
            lanes = [l for l in self.lanes(holder) if not (l.get("tool") == tool and l.get("param") == param)]
            if clean:
                lanes.append({"stage": index, "tool": tool, "param": param, "points": clean})
            self.set_lanes(holder, lanes)
            lines.append(f"{target}: {tool} {param} automation, {len(clean)} points")
            return
        if not target.startswith("track:"):
            raise self.bad("Only a track has volume, pan and send automation.")
        automation = copy.deepcopy(holder.get("automation") or {})
        if param in ("gain_db", "pan"):
            low, high = (-60.0, 12.0) if param == "gain_db" else (-1.0, 1.0)
            clean = self.n["_automation_points"](points, f"Automation of {param}", low, high)
            if clean:
                automation[param] = clean
            else:
                automation.pop(param, None)
        elif param.startswith("send:") and param[5:] in (song.get("returns") or {}):
            clean = self.n["_automation_points"](points, f"Automation of {param}", -60.0, 12.0)
            sends = dict(automation.get("sends") or {})
            if clean:
                sends[param[5:]] = clean
            else:
                sends.pop(param[5:], None)
            if sends:
                automation["sends"] = sends
            else:
                automation.pop("sends", None)
        else:
            raise self.bad("Without tool, param is gain_db, pan or send:<return>.")
        if automation:
            holder["automation"] = automation
        else:
            holder.pop("automation", None)
        lines.append(f"{target}: {param} automation, {len(clean)} points")

    def duck_tool(self, table: dict | None = None) -> str:
        """The compressor once it is built; until then the engine's gain tool with a key."""
        comp = next((t for t in (table or self.table())["tools"] if t["kind"] == "paw:comp" and t["status"] == "ready"), None)
        names = {c["name"] for c in comp["controls"]} if comp else set()
        return "paw:comp" if {"threshold_db", "range_db", "ratio", "attack_ms", "release_ms"} <= names else "paw:trim"

    def duck(self, song: dict, op: dict, touch, lines: list) -> None:
        tracks = song.get("tracks") or {}
        source, targets = op.get("from"), op.get("targets")
        source = source[6:] if isinstance(source, str) and source.startswith("track:") else source
        if source not in tracks:
            raise self.bad(f"duck needs from, one of the tracks: {', '.join(tracks)}.")
        if not isinstance(targets, list) or not targets:
            raise self.bad("duck needs targets, a list of tracks.")
        amount = self.number(op.get("amount_db", 6.0), 0.5, 48.0, "amount_db")
        settings = {
            "threshold_db": self.number(op.get("threshold_db", -40.0), -60.0, 0.0, "threshold_db"),
            "attack_ms": self.number(op.get("attack_ms", 5.0), 0.1, 200.0, "attack_ms"),
            "release_ms": self.number(op.get("release_ms", 120.0), 5.0, 2000.0, "release_ms"),
        }
        key = {"track": source}
        if op.get("tap") is not None:
            key["tap"] = op["tap"]
        tool = self.duck_tool()
        tool_id = "duck-" + (re.sub(r"[^A-Za-z0-9_-]+", "-", source) or "key")
        for name in targets:
            name = name[6:] if isinstance(name, str) and name.startswith("track:") else name
            if name not in tracks or name == source:
                raise self.bad(f"'{name}' can't be ducked by {source}. Tracks: {', '.join(tracks)}.")
            target = "track:" + name
            touch(target)
            chain = self.chain(song, target)
            if tool == "paw:comp":
                stage = {"fx": tool, "id": tool_id, "auto_level": False,
                         "params": {**settings, "ratio": 20.0, "range_db": amount}, "key": key}
            else:
                stage = {"fx": tool, "id": tool_id, "params": {**settings, "duck_db": amount}, "key": key}
            found = next((i for i, s in enumerate(chain) if isinstance(s, dict) and s.get("id") == tool_id), None)
            self.current(song, stage)
            if found is None:
                chain.append(stage)
            else:
                chain[found] = stage
            lines.append(f"{target}: lowered by up to {amount:g} dB while {source} plays ({tool} {tool_id})")

    def check(self, root: Path, before: dict, after: dict, touched: list[str]) -> None:
        self.n["_check_song"](before, after, root)
        # A tool before a plug-in is printed offline, which the whole-song check does not look into.
        for target in touched:
            holder, key = self.holder(after, target)
            chain = holder.get(key)
            if not isinstance(chain, list):
                continue
            for index, stage in enumerate(chain):
                if not self.n["_is_paw"](stage) or all(self.n["_is_paw"](s) for s in chain[index:]):
                    continue
                lanes = [dict(l, stage=0) for l in self.lanes(holder) if l.get("tool") == stage.get("id")]
                _host, core = self.core()
                try:
                    import native_tools

                    core.load({"bar_seconds": 2.0, "tracks": {"chain": {"fx": native_tools.bare([stage]), "automation": {"fx": lanes}}}})
                except ValueError as exc:
                    raise self.bad(str(exc).replace("Track 'chain'", target)[:300]) from exc

    def meant(self, ops, default) -> list[str]:
        """The channels the operations name, to check their versions before anything is tried."""
        found: list[str] = []
        for op in ops if isinstance(ops, list) else []:
            if not isinstance(op, dict):
                continue
            if op.get("op") == "duck":
                names = op.get("targets") if isinstance(op.get("targets"), list) else []
                found += ["track:" + str(n).removeprefix("track:") for n in names]
            else:
                found.append(op.get("target", default))
        return [t for t in dict.fromkeys(found) if isinstance(t, str)]

    def require_base(self, song: dict, base, default, touched: list[str]) -> None:
        current = self.song_base(song)
        if base == current:
            return
        if isinstance(base, str):
            if default is not None and touched == [default] and base == self.base(song, default):
                return
            if default is None or touched != [default]:
                raise self.stale("This call changes " + ", ".join(touched) + f". Pass base as the song's base (now {current}) or one base per channel.")
            raise self.stale(f"{default} changed since you read it: you read {base}, it is {self.base(song, default)} now. Read it again.")
        if not isinstance(base, dict):
            raise self.stale(f"base is required: the value GET tools returned for what you read (the song's base is {current}).")
        for target in touched or [default]:
            if target and base.get(target) != self.base(song, target):
                raise self.stale(f"{target} changed since you read it: you read {base.get(target)}, it is {self.base(song, target)} now. Read it again.")

    def stale(self, message: str):
        return self.bad(message, "stale_channel")

    def save(self, project, root: Path, before: dict, after: dict, touched: list[str], lines: list[str]) -> dict:
        changed = [t for t in touched if canonical(self.holder(copy.deepcopy(before), t)[0]) != canonical(self.holder(copy.deepcopy(after), t)[0])]
        # The song's own sound mark changes what the touched channels play, not what they hold.
        if before.get("sound", 1) != after.get("sound", 1):
            changed = touched
        elif not changed:
            raise self.bad("This changes nothing: the song already has these values.", "no_change")
        project.save_song(root, after)
        return clean_numbers({
            "changed": True,
            "explain": self.explain(before, after, changed),
            "targets": changed,
            "summary": lines,
            "base": self.song_base(after),
            "bases": {t: self.base(after, t) for t in changed},
        }) | {"before": {t: self.state(before, t) for t in changed}, "after": {t: self.state(after, t) for t in changed}}

    def explain(self, before: dict, after: dict, targets: list[str]) -> list[dict]:
        """The tool table's own sentence for every control that changed."""
        try:
            table = self.table()
        except self.Error:
            return []
        tools = {t["kind"]: t for t in table["tools"]}
        standard = {c["name"]: c for c in table["standard"]}
        out: dict[tuple, dict] = {}
        for target in targets:
            old_holder, key = self.holder(copy.deepcopy(before), target)
            new_holder, _key = self.holder(copy.deepcopy(after), target)
            old = {s.get("id"): s for s in old_holder.get(key) or [] if self.n["_is_paw"](s)}
            for stage in new_holder.get(key) or []:
                if not self.n["_is_paw"](stage) or stage["fx"] not in tools:
                    continue
                tool, was = tools[stage["fx"]], old.get(stage.get("id")) or {}
                controls = {c["name"]: c for c in tool["controls"]}
                changed = [(n, controls.get(n)) for n, v in (stage.get("params") or {}).items() if (was.get("params") or {}).get(n) != v]
                changed += [(n, c) for n, c in standard.items() if n in stage and was.get(n) != stage[n]]
                for name, control in changed:
                    if control:
                        out[(tool["kind"], name)] = {"tool": tool["label"], "control": control["label"], "help": control["help"]}
        return list(out.values())[:12]

    # ---- storage ------------------------------------------------------------

    def store_path(self, args: dict) -> Path:
        data, song_id = args.get("data_dir"), args.get("song_id")
        if not isinstance(data, str) or not data or not isinstance(song_id, str) or not re.match(r"^[\w.-]{1,80}$", song_id) or song_id.startswith("."):
            raise self.bad("The Studio data folder is unknown.", "no_data_dir")
        return Path(data) / "tools" / (song_id + ".json")

    def load_store(self, args: dict) -> dict:
        try:
            data = json.loads(self.store_path(args).read_text(encoding="utf-8"))
            return {"sets": dict(data["sets"]), "measurements": dict(data["measurements"])}
        except (OSError, ValueError, KeyError, TypeError):
            return {"sets": {}, "measurements": {}}

    def write_store(self, args: dict, store: dict) -> None:
        path = self.store_path(args)
        path.parent.mkdir(parents=True, exist_ok=True)
        for name, limit in (("sets", _KEEP_SETS), ("measurements", _KEEP_MEASUREMENTS)):
            store[name] = dict(list(store[name].items())[-limit:])
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(clean_numbers(store), allow_nan=False), encoding="utf-8")
        os.replace(temp, path)

    def remember(self, store: dict, record: dict) -> str:
        key = "m" + secrets.token_hex(4)
        store["measurements"][key] = record
        return key

    # ---- hearing ------------------------------------------------------------

    def seconds_per_bar(self, song: dict) -> float:
        num, den = song.get("time_signature") or [4, 4]
        return float(num) * 4.0 / float(den) * 60.0 / float(song["bpm"])

    def beats(self, song: dict) -> float:
        num, den = song.get("time_signature") or [4, 4]
        return float(num)

    @contextlib.contextmanager
    def captured(self, daw, root: Path, song: dict):
        """Have the engine render `song` in place of the file, and keep the audio
        in memory instead of publishing a render."""
        box: dict = {}
        real_load, real_publish = daw.project.load_song, daw._publish_render

        def load(path):
            return copy.deepcopy(song) if Path(path).resolve() == root.resolve() else real_load(path)

        def publish(folder, stems, returns, master, receipt):
            box.update(stems=dict(stems), returns=dict(returns), master=master, receipt=receipt)

        daw.project.load_song, daw._publish_render = load, publish
        try:
            yield box
        finally:
            daw.project.load_song, daw._publish_render = real_load, real_publish

    def hear(self, args: dict, root: Path, song: dict, tracks_only: bool = False) -> dict:
        """The whole song as the export plays it: stems, returns and master. With
        `tracks_only` the master is left out, which saves most of the time."""
        self.n["plugin_kit"].trust_render(self.n, args, song)
        import daw

        variant = copy.deepcopy(song)
        if (variant.get("loop") or {}).get("enabled"):
            variant["loop"]["enabled"] = False
        with self.captured(daw, root, variant) as box:
            heard = daw.render_song(root, tag="mix-tools", encode_flac=False, measure_loudness=False, tracks_only=tracks_only)
        if tracks_only:
            box.update(stems=heard["stems"], returns=heard["returns"], receipt=heard)
        if "receipt" not in box:
            raise self.bad("The engine did not render the song.", "job_failed")
        if box["receipt"].get("partial"):
            raise self.n["_tracks_failed"]("Some tracks could not be rendered, so the mix can't be measured",
                                          box["receipt"].get("track_errors") or {})
        return box

    def passage(self, song: dict, args: dict) -> dict:
        bars = float(song["bars"])
        start = self.number(float(args.get("start_bar") or 0), 0.0, bars, "start_bar")
        end = args.get("end_bar")
        end = bars if end in (None, "") else self.number(float(end), 0.0, bars, "end_bar")
        if end <= start:
            raise self.bad("end_bar must be after start_bar: these are positions from 0, and end_bar is not included. Or give bars: [first, last], counting from 1.")
        bar_s = self.seconds_per_bar(song)
        rate = self.a.RATE
        return {"start_bar": start, "end_bar": end, "from": int(round(start * bar_s * rate)), "to": int(round(end * bar_s * rate)), "bar_s": bar_s}

    def audio_of(self, box: dict, target: str):
        if target == "master":
            return box["master"]
        kind, name = target.split(":", 1)
        return (box["stems"] if kind == "track" else box["returns"]).get(name)

    def movement(self, root: Path, song: dict, target: str, window: dict) -> list[dict]:
        """What the meters of the channel's live tools showed over the passage."""
        holder, key = self.holder(copy.deepcopy(song), target)
        chain = holder.get(key)
        if not isinstance(chain, list) or not any(self.n["_is_paw"](s) for s in chain):
            return []
        import daw
        import native_tools
        import numpy as np

        core_host, core = self.core()
        try:
            with native_tools.song_data(root):
                layout = core.load(song)
        except ValueError:
            return []
        wanted = [t for t in layout["tools"] if t["name"].startswith(target + "/") or (target == "master" and t["name"].startswith("master/"))]
        if not wanted:
            return []
        bpm, bar_s = float(song["bpm"]), window["bar_s"]
        tail = float((song.get("master") or {}).get("tail_pad_s", 2.0))
        frames = max(1, int(round((int(song["bars"]) * bar_s + tail) * self.a.RATE)))
        host_mode, _source = daw.vst_host.resolve_mode(None)
        host_timeout = daw.vst_host.resolve_timeout(None) if host_mode == "process" else daw.vst_host.DEFAULT_TIMEOUT
        cache = root / ".paw_cache"
        sources = {}
        opened = []
        try:
            for tid, track in (song.get("tracks") or {}).items():
                printed = native_tools.printed_track(track) if native_tools.has_native(track.get("fx")) else track
                _raw, name, _hit = daw._cached_raw_track(root, cache, tid, printed, bpm, bar_s, frames, 0, frames,
                                                         use_cache=True, host_mode=host_mode, host_timeout=host_timeout, loop_end=None)
                source = core_host.WavSource(cache / name)
                opened.append(source)
                sources[("track", tid)] = source
            inputs = [sources.get((e["kind"], e["name"])) for e in layout["inputs"]]
            if core.call("paw_needs_measuring"):
                core.process(inputs, 0, frames, [], 0)
                while core.call("paw_solve"):
                    core.process(inputs, 0, frames, [], 0)
            readings = self.meters(core, layout, inputs, window)
        finally:
            for source in opened:
                source.close()
        out = []
        for tool in wanted:
            entry = {"id": tool["id"], "kind": tool["kind"]}
            stage = next((s for s in chain if self.n["_is_paw"](s) and s.get("id") == tool["id"]), {})
            listens = stage.get("key") or stage.get("link") or any(
                isinstance(v, list) and any(isinstance(i, dict) and i.get("key") for i in v) for v in (stage.get("params") or {}).values())
            levelled = stage.get("auto_level", not listens)
            bands = (stage.get("params") or {}).get("bands") or []
            for offset, meter in enumerate(tool["meters"]):
                if meter == "auto_db" and not levelled:
                    continue
                values = readings[:, tool["meter_at"] + offset]
                # A compressor's times depend on how deep it is working, so read them while it does.
                if meter in ("attack_ms", "release_ms") and "reduction_db" in tool["meters"]:
                    working = values[readings[:, tool["meter_at"] + tool["meters"].index("reduction_db")] > 0.5]
                    values = working if len(working) else values
                name = meter
                # A meter per band slot: keep those of bands that exist and call them by their id.
                banded = re.match(r"^(move|reduction_db|auto_db)_([0-9]+)$", meter)
                if banded:
                    slot = int(banded[2]) - 1
                    if slot >= len(bands):
                        continue
                    name = f"{banded[1]} {bands[slot].get('id')}"
                if meter.startswith("suggest") and not values.any():
                    continue
                if "reduction_db" in meter:
                    active = values[values > 0.5]
                    entry[name] = {"typical": float(np.median(active)) if len(active) else 0.0, "most": float(values.max(initial=0.0)),
                                   "active_share": float(len(active) / max(1, len(values)))}
                else:
                    entry[name] = {"typical": float(np.median(values)) if len(values) else 0.0}
                    if meter.startswith("move"):
                        entry[name]["most"] = float(values[np.argmax(np.abs(values))]) if len(values) else 0.0
            out.append(entry)
        return out

    def meters(self, core, layout: dict, inputs: list, window: dict):
        import ctypes

        import numpy as np

        block = 128
        start = max(0, window["from"] - 2 * self.a.RATE)
        core.call("paw_seek", float(start))
        silence = np.zeros(block, dtype=np.float32)
        count = layout["meter_count"]
        rows = []
        for at in range(start, window["to"], block):
            for k, source in enumerate(inputs):
                view = core._view(core.call("paw_input", k))
                if source is None or at >= len(source):
                    view[0] = silence
                    view[1] = silence
                    continue
                piece = source[at : at + block]
                view[:, : len(piece)] = piece.T
                view[:, len(piece) :] = 0.0
            core.call("paw_run")
            if at >= window["from"]:
                pointer = core._base() + core.call("paw_meters")
                rows.append(np.ctypeslib.as_array((ctypes.c_float * count).from_address(pointer)).copy())
        return np.array(rows, dtype=np.float64).reshape(len(rows), count)

    def readings(self, song: dict, box: dict, target: str, window: dict) -> dict:
        import compare
        import numpy as np

        audio = self.audio_of(box, target)
        if audio is None:
            raise self.bad(f"{target} is not heard in this mix (muted, not soloed, or nothing is sent to it), so there is nothing to measure.")
        piece = np.asarray(audio[window["from"] : window["to"]], dtype=np.float64)
        if len(piece) < self.a.RATE // 2:
            raise self.bad("The passage is shorter than half a second.")
        level = compare.loudness(piece)
        peak = self.a.db(float(np.max(np.abs(piece))))
        rms = self.a.db(float(np.sqrt(np.mean(np.square(piece)))))
        song_tone = self.a.third_octaves(self.a.sounding(box["master"]) if len(self.a.sounding(box["master"])) else box["master"])
        tone = self.a.third_octaves(piece)
        mean = lambda bands: sum(v for _hz, v in bands if v > -100) / max(1, sum(1 for _hz, v in bands if v > -100))
        out = {
            "level": {"integrated_lufs": level["lufs"], "short_term_max_lufs": level["max_short_term"], "loudness_range_lu": level["lra"],
                      "true_peak_dbtp": level["true_peak"], "peak_dbfs": peak, "peak_to_average_db": peak - rms},
            "tone": [{"hz": hz, "db": v, "against_song_db": (v - mean(tone)) - (s - mean(song_tone))} for (hz, v), (_h, s) in zip(tone, song_tone)],
            "space": self.a.space(piece),
            "events": self.a.events(piece, window["from"], window["bar_s"], self.beats(song)),
        }
        if target.startswith("return:"):
            whole = compare.loudness(np.asarray(box["master"][window["from"] : window["to"]], dtype=np.float64))
            out["space"]["level_against_mix_lu"] = level["lufs"] - whole["lufs"]
        return clean_numbers(out)

    def difference(self, before: dict, after: dict) -> dict:
        a, b = before["level"], after["level"]
        change = b["integrated_lufs"] - a["integrated_lufs"]
        return clean_numbers({
            "integrated_lu": change,
            "true_peak_db": b["true_peak_dbtp"] - a["true_peak_dbtp"],
            "at_equal_loudness": {
                "true_peak_db": (b["true_peak_dbtp"] - b["integrated_lufs"]) - (a["true_peak_dbtp"] - a["integrated_lufs"]),
                "peak_to_average_db": b["peak_to_average_db"] - a["peak_to_average_db"],
                "tone": [{"hz": y["hz"], "db": y["db"] - x["db"] - change} for x, y in zip(before["tone"], after["tone"])],
            },
        })

    def bypassed(self, song: dict, target: str) -> dict:
        out = copy.deepcopy(song)
        holder, key = self.holder(out, target)
        chain = holder.get(key)
        for stage in chain if isinstance(chain, list) else []:
            if self.n["_is_paw"](stage):
                stage["bypass"] = True
        holder_lanes = [l for l in self.lanes(holder) if not (l.get("param") == "bypass" and l.get("tool"))]
        if self.lanes(holder):
            self.set_lanes(holder, holder_lanes)
        return out

    def heading(self, window: dict) -> dict:
        _host, core = self.core()
        start, end = window["start_bar"], window["end_bar"]
        return {"passage": {"bars": [int(start) + 1, math.ceil(end)], "start_bar": start, "end_bar": end}, "source": "render", "core": core.sha256[:12]}

    # ---- commands -----------------------------------------------------------

    def describe(self, args: dict) -> dict:
        # Puts the engine's modules, the sound core among them, on the import path.
        self.n["_engine"](args.get("engine") or "")
        core = needs = None
        try:
            _host, core = self.core()
            table = self.table()
        except self.Error as exc:
            # Without the sound core the catalogue and the channels can still be read.
            if exc.code != "engine_unavailable":
                raise
            needs = exc.message
            try:
                import core_host

                checked_in = json.loads((core_host.ENGINE / "tools.json").read_text(encoding="utf-8"))
            except (ImportError, OSError, ValueError):
                raise exc from None
            table = self.table(checked_in)
        kind = args.get("kind")
        if kind:
            kind = kind if str(kind).startswith("paw:") else "paw:" + str(kind)
        project = song = None
        if args.get("song"):
            project, _root, song = self.open(args)
        used = {s["fx"] for _where, chain in self.n["_chains"](song or {"tracks": {}}) for s in self.n["_paw_stages"](chain)}
        # A machine may bring one of these at any turn of its list, so its controls are known beforehand.
        used |= {part["tool"] for name, machine in mix_machines.table().items() if name != "about" for part in machine["parts"]}
        listed = []
        for tool in table["tools"]:
            if kind and tool["kind"] != kind:
                continue
            if tool["status"] != "ready" and not (tool["status"] == "reference" and (tool["kind"] in used or kind)):
                continue
            item = {**tool, "about": ABOUT.get(tool["kind"], tool["label"])}
            if core is not None:
                def delay(params: dict) -> int:
                    stage = {"fx": tool["kind"], "v": tool["version"], "id": "x", "params": params}
                    return core.load({"bar_seconds": 2.0, "tracks": {"chain": {"fx": [stage]}}})["tools"][0]["latency"]

                item["delay_samples"] = delay({})
                for control in tool["controls"]:
                    if control.get("lines") and "earlier" in control["values"]:
                        item["delays"] = {value: delay({control["name"]: value}) for value in control["values"]}
            listed.append(item)
        missing = [t["label"] for t in table["tools"] if t["status"] == "stub"]
        out = {"tools": listed, "standard": table["standard"], "rate": table["rate"], "not_built_yet": missing, "ops": OPS,
               "duck_uses": self.duck_tool(table)}
        if needs:
            out["needs"] = needs
        if song is None:
            if kind and not listed:
                raise self.bad(f"There is no built tool '{kind}'.")
            return out
        channels = {}
        only = args.get("target")
        for target in [self.target(song, only)] if only else self.targets(song):
            channel = {"base": self.base(song, target), **self.state(song, target)}
            # Read in place: copying a large song for every channel was most of what this read cost.
            states = mix_settings.shown((song.get("master") or {}) if target == "master" else self.holder(song, target)[0])
            if states:
                channel["states"] = states
            if target.startswith("track:"):
                track = song["tracks"][target[6:]]
                channel |= {"mute": bool(track.get("mute")), "solo": bool(track.get("solo")), "kind": track.get("kind")}
            channels[target] = channel
        out["song"] = {"bpm": song.get("bpm"), "bars": song.get("bars"), "time_signature": song.get("time_signature"),
                       "key": song.get("key"), "sections": song.get("sections") or [], "sound": song.get("sound", 1),
                       "newest_sound": core.describe()["sound"] if core is not None else None}
        out["base"] = self.song_base(song)
        out["channels"] = channels
        return out

    def edit(self, args: dict) -> dict:
        project, root, song = self.open(args)
        default = args.get("target")
        if default is not None:
            default = self.target(song, default)
        self.require_base(song, args.get("base"), default, [t for t in self.meant(args.get("ops"), default) if t in self.targets(song)])
        named = mix_settings.expand(self, args, root, song, args.get("ops"), default)
        ops, levels = mix_level.expand(self, args, project, root, song, named, default)
        after, touched, lines = self.apply_ops(project, root, song, ops, default)
        with self.browsing(project, args.get("browse")):
            saved = self.save(project, root, song, after, touched, lines)
        if not levels:
            return saved
        return saved | {"levels": levels, "track_reasons": {l["target"]: str(l.get("reason"))[:300] for l in levels if l.get("reason")}}

    def browsing(self, project, browse):
        """While one list of starting points is open, what is tried in it is one undo step."""
        if browse is None:
            return contextlib.nullcontext()
        if not isinstance(browse, str) or not re.fullmatch(r"[A-Za-z0-9-]{1,40}", browse):
            raise self.bad("browse is the id of an open list: up to 40 letters, digits or dashes.")
        one_step = getattr(project, "one_step", None)  # an engine from before it keeps every step
        return one_step(browse) if one_step else contextlib.nullcontext()

    def take_peak_db(self, song: dict, target: str, root: Path | None = None) -> float | None:
        """The highest sample of the recording a track plays, in dBFS with its loudest clip gain; None
        where the track plays no recording, or it is silent."""
        root = root or getattr(self, "_root", None)
        track = (song.get("tracks") or {}).get(target[6:]) if target.startswith("track:") else None
        if root is None or not track:
            return None
        if track.get("kind") != "stem":
            return self._played_peak_db(root, song, target[6:])
        if not track.get("source"):
            return None
        import project
        import soundfile

        try:
            with soundfile.SoundFile(str(project.resolve_song_asset(root, track["source"]))) as file:
                peak = max((float(abs(block).max()) for block in file.blocks(blocksize=1 << 16, dtype="float32") if len(block)), default=0.0)
        except (OSError, RuntimeError, ValueError):
            return None
        peak *= 10 ** (max((float(c.get("gain_db") or 0) for c in track.get("clips") or []), default=0.0) / 20)
        return 20 * math.log10(peak) if peak > 1e-4 else None

    def _played_peak_db(self, root: Path, song: dict, name: str) -> float | None:
        """The same for a track a built-in instrument plays: its highest sample without its effects
        or fader. None for a hosted instrument, which is not started for this."""
        import daw

        track = song["tracks"][name]
        if (track.get("engine") or {}).get("type") in daw.HOSTED_ENGINE_TYPES:
            return None
        alone = {k: v for k, v in track.items() if k not in ("fx", "chain", "machines", "sends", "mute", "solo")} | {"gain_db": 0, "pan": 0}
        variant = copy.deepcopy({**song, "tracks": {name: alone}, "returns": {}, "master": {}, "loop": {}})
        try:
            with self.captured(daw, root, variant):
                heard = daw.render_song(root, tag="mix-peak", encode_flac=False, measure_loudness=False, tracks_only=True)
        except (OSError, RuntimeError, ValueError):
            return None
        audio = heard["stems"].get(name)
        peak = float(abs(audio).max()) if audio is not None and len(audio) else 0.0
        return 20 * math.log10(peak) if peak > 1e-4 else None

    def machines(self) -> dict:
        return mix_machines.table()

    def restore_machine(self, song: dict, target: str, made: dict, stages: list, setting: str) -> list:
        return mix_machines.restore(self, song, target, made, stages, [], setting)

    def measure_all(self, args: dict, root: Path, song: dict) -> dict:
        """Every channel's main numbers from one render of the mix."""
        window = self.passage(song, args)
        box = self.hear(args, root, song)
        channels, silent = {}, []
        for target in self.targets(song):
            audio = self.audio_of(box, target)
            if audio is None:
                silent.append(target)
                continue
            read = self.readings(song, box, target, window)
            level = read["level"]
            channels[target] = {**{name: level[name] for name in ("integrated_lufs", "short_term_max_lufs", "true_peak_dbtp", "peak_to_average_db")},
                                "side_minus_mid_db": read["space"]["side_minus_mid_db"], "mono_loss_db": read["space"]["mono_loss_db"],
                                "clipped_samples": read["events"]["clipping"]["samples"]}
        out = {**self.heading(window), "target": "all", "channels": channels, "not_heard": silent,
               "next": "Measure one target for its tone, events by bar, tool meters and the difference with its tools bypassed."}
        store = self.load_store(args)
        out["measurement"] = self.remember(store, dict(out))
        self.write_store(args, store)
        return clean_numbers(out)

    def measure(self, args: dict) -> dict:
        _project, root, song = self.open(args)
        args = self.positions(song, args)
        if args.get("target") == "all":
            return self.measure_all(args, root, song)
        target = self.target(song, args.get("target") or "master")
        compare_with = args.get("compare") or "tools"
        if compare_with not in ("tools", "none"):
            raise self.bad("compare is tools (the channel with its built-in tools bypassed) or none.")
        window = self.passage(song, args)
        box = self.hear(args, root, song)
        out = {**self.heading(window), "target": target, "base": self.base(song, target)}
        out["after"] = self.readings(song, box, target, window)
        out["after"]["movement"] = clean_numbers(self.movement(root, song, target, window))
        holder, key = self.holder(copy.deepcopy(song), target)
        if compare_with == "tools" and isinstance(holder.get(key), list) and any(self.n["_is_paw"](s) for s in holder[key]):
            plain = self.hear(args, root, self.bypassed(song, target))
            out["before"] = self.readings(song, plain, target, window)
            out["difference"] = self.difference(out["before"], out["after"])
        out["not_measured"] = ["collisions between tracks", "reverb decay time", "breaths"]
        store = self.load_store(args)
        out["measurement"] = self.remember(store, {k: v for k, v in out.items()})
        self.write_store(args, store)
        return out

    def version(self, args: dict, root: Path, song: dict, box: dict, touched: list[str], window: dict, store: dict) -> dict:
        channels = {}
        for target in dict.fromkeys(["master", *touched]):
            if self.audio_of(box, target) is None:
                continue
            record = {**self.heading(window), "target": target, "after": self.readings(song, box, target, window)}
            channels[target] = {"measurement": self.remember(store, record), **record["after"]["level"], "space": record["after"]["space"]}
        return channels

    def publish(self, root: Path, tag: str, box: dict, window: dict, gain_db: float) -> None:
        """The passage of one version as a render of its own, at the loudness it is compared at."""
        import daw
        import numpy as np

        audio = np.asarray(box["master"][window["from"] : window["to"]], dtype=np.float32) * np.float32(10 ** (gain_db / 20))
        receipt = copy.deepcopy(box["receipt"])
        folder = root / "renders" / tag
        receipt |= {"tag": tag, "frames": len(audio), "seconds": round(len(audio) / self.a.RATE, 4), "master_flac": None,
                    "master_wav": str(folder / "master.wav"), "raw_files": {}, "loudness": None}
        receipt["range"] = {**receipt.get("range", {}), "start_bar": window["start_bar"], "end_bar": window["end_bar"],
                            "start_frame": window["from"], "end_frame": window["to"], "frames": len(audio), "trimmed": True}
        daw._publish_render(folder, {}, {}, audio, receipt)

    def present(self, args: dict, root: Path, song: dict, proposals: list[dict], window: dict, store: dict, set_id: str) -> list[dict]:
        """Untouched and every proposal, rendered, measured and level-matched."""
        boxes = [("untouched", self.hear(args, root, song), [])]
        for item in proposals:
            boxes.append((item["n"], self.hear(args, root, item["song"]), item["targets"]))
        touched = list(dict.fromkeys(t for item in proposals for t in item["targets"]))
        rows = [self.version(args, root, song, box, touched if n == "untouched" else targets, window, store) for n, box, targets in boxes]
        reference = rows[0]["master"]["integrated_lufs"]
        matches = [reference - row["master"]["integrated_lufs"] if row["master"]["integrated_lufs"] > -70 else 0.0 for row in rows]
        highest = max(row["master"]["true_peak_dbtp"] + match for row, match in zip(rows, matches))
        common = min(0.0, -1.0 - highest)
        out = []
        for (n, box, _targets), row, match in zip(boxes, rows, matches):
            tag = "try-untouched" if n == "untouched" else f"try-{n}"
            self.publish(root, tag, box, window, match + common)
            out.append({"proposal": f"{set_id}-{n}", "tag": tag, "match_db": round(match + common, 2), "channels": row})
        for n in range(len(proposals) + 1, 10):
            shutil.rmtree(root / "renders" / f"try-{n}", ignore_errors=True)
        return out

    def try_(self, args: dict) -> dict:
        project, root, song = self.open(args)
        proposals = args.get("proposals")
        if not isinstance(proposals, list) or not 1 <= len(proposals) <= 3:
            raise self.bad("proposals is a list of one to three.")
        window = self.passage(song, self.positions(song, args))
        built = []
        for n, item in enumerate(proposals, 1):
            if not isinstance(item, dict):
                raise self.bad("Every proposal is an object with ops and why.")
            default = item.get("target", args.get("target"))
            # A level op is worked out once, here, so keeping the proposal saves exactly what was heard.
            named = mix_settings.expand(self, args, root, song, item.get("ops"), default)
            ops, levels = mix_level.expand(self, args, project, root, song, named, default)
            after, touched, lines = self.apply_ops(project, root, song, ops, default)
            built.append({"n": n, "song": after, "targets": touched, "summary": lines, "ops": ops, "target": default, "levels": levels,
                          "name": str(item.get("name") or f"Proposal {n}")[:60], "why": str(item.get("why") or "")[:280]})
        store = self.load_store(args)
        set_id = "p" + secrets.token_hex(4)
        versions = self.present(args, root, song, built, window, store, set_id)
        plain = versions[0]["channels"]["master"]
        reasons = []
        for version, item in zip(versions[1:], built):
            version |= {"name": item["name"], "why": item["why"], "summary": item["summary"]}
            if item["levels"]:
                version["levels"] = item["levels"]
            master = version["channels"]["master"]
            reasons.append(f"{item['name']}: {item['why']} Against untouched: {master['integrated_lufs'] - plain['integrated_lufs']:+.1f} LU before matching, "
                           f"peak-to-average {master['peak_to_average_db'] - plain['peak_to_average_db']:+.1f} dB.")
        store["sets"][set_id] = self.proposal_set(song, built)
        self.write_store(args, store)
        return clean_numbers({"set": set_id, **self.heading(window), "why": str(args.get("why") or "")[:280], "versions": versions, "reasons": reasons, "saved": False})

    def proposal_set(self, song: dict, built: list[dict]) -> dict:
        touched = list(dict.fromkeys(t for item in built for t in item["targets"]))
        return {"bases": {t: self.base(song, t) for t in touched},
                "proposals": {str(item["n"]): {"ops": item["ops"], "target": item.get("target"), "name": item["name"], "why": item["why"],
                                              **({"track_reasons": {l["target"]: str(l.get("reason"))[:300] for l in item["levels"] if l.get("reason")}} if item.get("levels") else {})}
                              for item in built}}

    def keep(self, args: dict) -> dict:
        match = _PROPOSAL_ID.match(str(args.get("proposal") or ""))
        if not match:
            raise self.bad("proposal is the id that tools/try or tools/suggest returned.")
        set_id, n = match.groups()
        stored = self.load_store(args)["sets"].get(set_id)
        if stored is None or (n != "untouched" and n not in stored["proposals"]):
            raise self.bad("That proposal is not known any more. Make it again.", "unknown_proposal")
        if n == "untouched":
            return {"changed": False, "targets": [], "summary": [], "proposal": args["proposal"]}
        project, root, song = self.open(args)
        item = stored["proposals"][n]
        ops, left_out = self.without(item["ops"], args.get("drop"))
        for target, base in stored["bases"].items():
            if target not in self.targets(song) or self.base(song, target) != base:
                raise self.stale(f"{target} changed since this proposal was made. Make it again.")
        after, touched, lines = self.apply_ops(project, root, song, ops, item.get("target"))
        reasons = {t: said for t, said in (item.get("track_reasons") or {}).items() if t in touched}
        if item.get("trim"):
            reasons["every track"] = item["trim"]
        said = [] if left_out else item.get("reasons") or []
        return self.save(project, root, song, after, touched, lines) | {"proposal": args["proposal"], "why": item.get("why") or "",
                                                                        "name": item.get("name"), "reasons": said or list(reasons.values()),
                                                                        "track_reasons": reasons, **({"dropped": left_out} if left_out else {})}

    def without(self, ops: list, drop) -> tuple[list, list]:
        """A proposal's operations less those on the tracks in `drop`, and which were left out."""
        if not drop:
            return ops, []
        names = [drop] if isinstance(drop, str) else drop
        if not isinstance(names, list) or any(not isinstance(n, str) for n in names):
            raise self.bad("drop is a list of the tracks whose fixes to leave out.")
        wanted = {n if n.startswith("track:") or n == "master" else "track:" + n for n in names}
        there = sorted({op["target"] for op in ops if op.get("target")})
        unknown = sorted(wanted - set(there))
        if unknown:
            raise self.bad(f"drop names what this proposal changes: {', '.join(there)}. Not {', '.join(unknown)}.")
        kept = [op for op in ops if op.get("target") not in wanted]
        if not kept:
            raise self.bad("Everything was dropped, so there is nothing to keep.")
        return kept, sorted(wanted)

    # ---- masters as files ---------------------------------------------------

    def render_file(self, args: dict, root: Path, song: dict, tag: str) -> dict:
        """`song`, which is not the one saved, rendered as a finished export under its own tag."""
        self.n["plugin_kit"].trust_render(self.n, args, song)
        import daw

        variant = copy.deepcopy(song)
        if (variant.get("loop") or {}).get("enabled"):
            variant["loop"]["enabled"] = False
        real_load = daw.project.load_song

        def load(path):
            return copy.deepcopy(variant) if Path(path).resolve() == root.resolve() else real_load(path)

        daw.project.load_song = load
        try:
            return daw.render_song(root, tag=tag, encode_flac=True, measure_loudness=True, final=True)
        finally:
            daw.project.load_song = real_load

    def masters(self, args: dict) -> dict:
        """Three named masters as lasting files, from one call. The song is not changed."""
        project, root, song = self.open(args)
        args = self.positions(song, args)
        store = self.load_store(args)
        proposals = args.get("proposals")
        if proposals is None:
            proposals = mix_master.suggest(self, args, project, root, song, store)["proposals"]
        if not isinstance(proposals, list) or not 1 <= len(proposals) <= 3 or not all(isinstance(p, dict) for p in proposals):
            raise self.bad("proposals is a list of one to three objects with ops and name; without it the three masters are made for you.")
        names = args.get("names")
        if names is not None and (not isinstance(names, list) or len(names) != len(proposals) or not all(isinstance(n, str) and n.strip() for n in names)):
            raise self.bad(f"names is one name for each master: {len(proposals)} of them.")
        built = []
        # Every one is checked before the first render, so a bad proposal costs no time and leaves no files.
        for n, item in enumerate(proposals, 1):
            default = item.get("target")
            named = mix_settings.expand(self, args, root, song, item.get("ops"), default)
            ops, _levels = mix_level.expand(self, args, project, root, song, named, default)
            after, touched, _lines = self.apply_ops(project, root, song, ops, default)
            name = str((names[n - 1] if names else item.get("name")) or f"Master {n}").strip()[:60]
            built.append({"n": n, "song": after, "targets": touched, "ops": ops, "target": default, "name": name,
                          "why": str(item.get("why") or "")[:280]})
        set_id = "p" + secrets.token_hex(4)
        files, taken = [], {p.name.casefold() for p in (root / "renders").iterdir()} if (root / "renders").is_dir() else set()
        for item in built:
            stem = "master-" + (re.sub(r"[^a-z0-9]+", "-", item["name"].lower()).strip("-")[:48] or str(item["n"]))
            tag = stem
            # A file made earlier stays: the new one gets the next number.
            for again in range(2, 1000):
                if tag not in taken:
                    break
                tag = f"{stem}-{again}"
            taken.add(tag)
            receipt = self.render_file(args, root, item["song"], tag)
            loudness = receipt.get("loudness") or {}
            files.append({"name": item["name"], "why": item["why"], "tag": tag, "path": receipt["master_wav"], "flac": receipt.get("master_flac"),
                          "seconds": receipt.get("seconds"), "integrated_lufs": loudness.get("lufs"), "true_peak_dbtp": loudness.get("true_peak_dbtp"),
                          "proposal": f"{set_id}-{item['n']}"})
        store["sets"][set_id] = self.proposal_set(song, built)
        self.write_store(args, store)
        return clean_numbers({"masters": files, "saved": False,
                              "next": "The song is unchanged and these files stay. tools.keep with a proposal id puts that master on the song."})

    # ---- suggestions --------------------------------------------------------

    def suggest(self, args: dict) -> dict:
        kind = args.get("kind") or "levels"
        rules = {"levels": functools.partial(mix_suggest.suggest_levels, self), "check": functools.partial(mix_suggest.check, self),
                 "rider": functools.partial(mix_suggest.suggest_rider, self), "duck": functools.partial(mix_suggest.suggest_duck, self),
                 "tone": functools.partial(mix_suggest.suggest_tone, self), "comp": functools.partial(mix_suggest.suggest_comp, self),
                 "master": functools.partial(mix_master.suggest, self), "match": self.suggest_match,
                 **{name: self.suggest_shape for name in _SHAPE_KINDS},
                 "low": functools.partial(mix_level.low, self)}
        if kind not in rules:
            raise self.bad(f"kind is one of: {', '.join(rules)}.")
        project, root, song = self.open(args)
        args = self.positions(song, args)
        store = self.load_store(args)
        result = rules[kind](args, project, root, song, store)
        ops = result.pop("ops")
        judged = kind in ("levels", "check", "tone", "rider", "duck", "comp") and mix_suggest.mix_model.available()
        basis = ("Fixed rules on measurements, and our own small model for each track's job and for tone faults." if judged
                 else "Fixed rules on measurements; no trained model.")
        out = {"kind": kind, "rules": basis, **result, "saved": False}
        if result.get("proposals"):
            # Several to choose from: each gets its own id in one set.
            set_id = "p" + secrets.token_hex(4)
            built = []
            for n, item in enumerate(result["proposals"], 1):
                _after, touched, lines = self.apply_ops(project, root, song, item["ops"], None)
                built.append({"n": n, "targets": touched, "ops": item["ops"], "name": item["name"], "why": item["why"]})
                item |= {"proposal": f"{set_id}-{n}", "summary": lines}
            store["sets"][set_id] = self.proposal_set(song, built)
            for n, item in enumerate(result["proposals"], 1):
                reasons = [m["reason"] for m in item["moves"]]
                store["sets"][set_id]["proposals"][str(n)] |= {"reasons": reasons[:8], "track_reasons": {"master": " ".join(reasons)[:600]}}
        elif ops:
            _after, touched, lines = self.apply_ops(project, root, song, ops, None)
            set_id = "p" + secrets.token_hex(4)
            why = f"Suggested {kind}"
            reasons = [m["reason"] for m in result.get("moves") or result.get("findings") or result.get("problems") or [] if m.get("reason")]
            store["sets"][set_id] = self.proposal_set(song, [{"n": 1, "targets": touched, "ops": ops, "name": why, "why": why}])
            store["sets"][set_id]["proposals"]["1"] |= {"reasons": reasons[:8], "track_reasons": track_reasons(result),
                                                        "trim": result.get("trim_why")}
            out |= {"proposal": f"{set_id}-1", "ops": ops, "summary": lines}
            if any(op.get("op") == "automate" for op in ops):
                out["beats_per_bar"] = self.beats(song)
        self.write_store(args, store)
        return clean_numbers(out)

    tracks_heard = mix_suggest.tracks_heard

    def one_track(self, song: dict, args: dict) -> str:
        target = str(args.get("target") or "")
        target = target if target.startswith("track:") else "track:" + target
        self.target(song, target)
        self.unlocked(song, target)
        return target[6:]

    def has_tool(self, song: dict, name: str, kind: str) -> str | None:
        chain = song["tracks"][name].get("fx") or []
        return next((s.get("id") for s in chain if self.n["_is_paw"](s) and s["fx"] == kind and not s.get("key")), None)

    def chosen(self, song: dict, heard: dict, args: dict) -> list[str]:
        if args.get("target"):
            name = self.one_track(song, args)
            if name not in heard:
                raise self.bad(f"{name} is not heard in this mix.")
            return [name]
        return [n for n in heard if not self.locked(song, "track:" + n)]

    def suggest_shape(self, args: dict, project, root: Path, song: dict, store: dict) -> dict:
        """The shaping tools' own rules, on the tracks as the export plays them."""
        kind = args["kind"]
        try:
            import shape_suggest
        except ImportError:
            shape_suggest = None
        if shape_suggest is None or self.ready("paw:" + kind) is None:
            return {"findings": [], "ops": [], "note": f"This engine has no paw:{kind} yet."}
        box = self.hear(args, root, song)
        heard = self.tracks_heard(song, box, args)
        chosen = self.chosen(song, heard, args)
        if kind in ("deess", "breath") and not args.get("target"):
            chosen = [n for n in chosen if heard[n]["role"] in ("lead_vocal", "backing_vocal")]
            if not chosen:
                return {"findings": [], "ops": [], "note": "No open track reads as a voice. Name one with target, or give it a vocal role in roles."}
        options, compared = {}, chosen
        if kind == "align":
            # A track is compared with the others, so all of them are read even when only one may move.
            compared = list(heard)
            lead = str(args.get("lead") or "").removeprefix("track:")
            if lead:
                if lead not in heard:
                    raise self.bad(f"lead is one of the heard tracks: {', '.join(heard)}.")
                options["reference"] = lead
        result = shape_suggest.RULES[kind]({n: heard[n]["stem"] for n in compared}, **options)
        findings = [{**found, "measurement": self.remember(store, {**found, "source": "render"})}
                    for found in result["findings"] if found["track"] in chosen]
        ops = []
        for op in result["ops"]:
            name = op["target"].removeprefix("track:")
            if name not in chosen:
                continue
            there = self.has_tool(song, name, "paw:" + kind) if op["op"] == "add" else None
            ops.append({"op": "set", "target": op["target"], "tool": there, "params": op["params"]} if there else op)
        return {"findings": findings, "ops": ops}

    # ---- master -------------------------------------------------------------

    def before_master(self, args: dict, root: Path, song: dict, kinds: tuple) -> tuple[dict, list[str]]:
        """The mix as it reaches the master tools a suggestion would replace, and their ids."""
        variant = copy.deepcopy(song)
        master = variant.get("master") or {}
        master.pop("reference", None)
        replaced = []
        for stage in master.get("fx") if isinstance(master.get("fx"), list) else []:
            if self.n["_is_paw"](stage) and stage.get("fx") in kinds:
                stage["bypass"] = True
                replaced.append(stage.get("id"))
        if master.get("automation"):
            self.set_lanes(master, [l for l in self.lanes(master) if l.get("tool") not in replaced])
        return self.hear(args, root, variant), replaced

    def reference_sound(self, args: dict, project, root: Path, song: dict):
        """The reference the person chose: named here, or the song's own."""
        path = args.get("reference") or ((song.get("master") or {}).get("reference") or {}).get("path")
        if not path:
            raise self.bad("Give reference: a sound file in the song folder or a full path.")
        clean = self.n["_clean_reference"](project, root, {"path": path})["path"]
        import compare

        found = Path(clean) if Path(clean).is_absolute() else project.resolve_song_asset(root, clean)
        return compare.decode(found, 0.0, None)

    def suggest_match(self, args: dict, project, root: Path, song: dict, store: dict) -> dict:
        import mastering

        reference = self.reference_sound(args, project, root, song)
        box, replaced = self.before_master(args, root, song, ())
        window = self.passage(song, args)
        audio = box["master"][window["from"] : window["to"]]
        options = {name: float(args[name]) for name in ("amount", "smoothing", "range_db") if args.get(name) not in (None, "")}
        if args.get("phase"):
            options["phase"] = str(args["phase"])
        try:
            found = mastering.match(audio, reference, **options)
        except ValueError as exc:
            raise self.bad(str(exc)) from exc
        ops = found["ops"]
        there = self.find_id(song, "match_eq")
        if ops and there:
            ops = [{"op": "remove", "target": "master", "tool": "match_eq"}, *ops]
        curve = found["curve"]
        return {"ops": ops, "moves": found["moves"], "worst_miss_db": found["worst_miss_db"],
                "curve": {name: values[::4] for name, values in curve.items()}} | self.heading(window)

    def find_id(self, song: dict, tool_id: str) -> bool:
        chain = (song.get("master") or {}).get("fx")
        return any(self.n["_is_paw"](s) and s.get("id") == tool_id for s in chain if isinstance(chain, list))


def commands(names: dict) -> dict:
    """Bridge commands for pawmusic_helper, given its globals()."""
    mix = Mix(names)
    return {"tools_describe": mix.describe, "tools_edit": mix.edit, "tools_measure": mix.measure,
            "tools_masters": mix.masters, "tools_try": mix.try_, "tools_keep": mix.keep, "tools_suggest": mix.suggest,
            **{name: functools.partial(command, mix) for name, command in (
                ("tools_settings", mix_settings.listing), ("tools_settings_save", mix_settings.save),
                ("tools_settings_change", mix_settings.change), ("tools_settings_delete", mix_settings.delete))}}
