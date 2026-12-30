"""Reuse independent parts of a whole-song core render, not slices of its timeline.

Each stream includes the delay before its first sample, and holds the sound of
every pass the whole song needs: the measuring pass, a second one when a tool
asks for it, then the replay. A part hears in each pass what the parts before it
gave in that pass, as in the unsplit graph: measuring a return on already
corrected audio would change its level curve. Keys and linked detectors stay in
the same graph. A return the core does not run (a plug-in or a preset chain) is
fed back as the stream its printer makes of what the tracks send there.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import contextvars
from dataclasses import dataclass
import hashlib
import threading

import numpy as np

import core_host
import levels
import native_tools
import processed
import project

_CHUNK = 1 << 18


class _WholeGraph(Exception):
    """The original graph owns a dependency that crosses a partition."""


@dataclass
class _Delayed:
    """Pad only the requested block, not an entire stem for every send."""
    samples: np.ndarray
    delay: int

    def __len__(self):
        return len(self.samples)

    def __getitem__(self, window):
        lo, hi = window.start - self.delay, window.stop - self.delay
        if lo >= 0:
            return self.samples[lo:hi]
        first = np.zeros((hi - lo, 2), dtype=np.float32)
        if hi > 0:
            first[-hi:] = self.samples[:hi]
        return first


@dataclass
class _Stream:
    key: str
    passes: tuple  # the sound in each pass, the same object where a pass changes nothing
    latency: int = 0

    @property
    def replay(self):
        return self.passes[-1]

    def aligned(self, latency):
        delay = latency - self.latency
        if delay == 0:
            return self
        if delay < 0:
            raise _WholeGraph
        late: dict = {}
        passes = tuple(None if a is None else late.setdefault(id(a), _Delayed(a, delay)) for a in self.passes)
        return _Stream(f"{self.key}+{delay}", passes, latency)


def _source(x, count):
    if x is None:
        return _Stream("silence", (None,) * count)
    h = hashlib.sha256()
    for lo in range(0, len(x), _CHUNK):
        h.update(np.ascontiguousarray(x[lo:lo + _CHUNK]))
    return _Stream(h.hexdigest(), (x,) * count)


def _same_samples(a, b):
    return all(np.array_equal(a[lo:lo + _CHUNK].view("u4"), b[lo:lo + _CHUNK].view("u4")) for lo in range(0, len(a), _CHUNK))


def _groups(song):
    tracks = song["tracks"]
    groups = {name: {name} for name in tracks}
    links = {}

    def connect(a, b):
        if a is None or b not in groups:
            raise _WholeGraph
        joined = groups[a] | groups[b]
        for member in joined:
            groups[member] = joined

    def visit(owner, value):
        if isinstance(value, list):
            for child in value:
                visit(owner, child)
        elif isinstance(value, dict):
            if value.get("link"):
                connect(owner, links.setdefault(value["link"], owner))
            key = value.get("key")
            if isinstance(key, dict):
                for source in key.get("from") or [key]:
                    connect(owner, source.get("track"))
            for child in value.values():
                visit(owner, child)

    for name, track in tracks.items():
        chain = track.get("fx")
        if isinstance(chain, list):
            visit(name, chain[native_tools.live_start(chain):])
    for bus in (song.get("returns") or {}).values():
        visit(None, bus.get("chain"))
    visit(None, (song.get("master") or {}).get("fx"))
    return list(dict.fromkeys(tuple(t for t in tracks if t in group) for group in groups.values()))


def _sends(track, bus):
    sends = track.get("sends") or {}
    points = ((track.get("automation") or {}).get("sends") or {}).get(bus)
    if bus in sends or points:
        return {"sends": {bus: sends.get(bus, 0)}, "automation": {"sends": {bus: points or []}}}
    return None


def _same_pass(graph, layout):
    """These tool versions record a level curve but only use it for Auto level."""
    simple = {"paw:eq", "paw:drive", "paw:chorus", "paw:delay", "paw:reverb", "paw:width", "paw:trim"}
    if any(t["kind"] not in simple or t["version"] != 1 for t in layout["tools"]):
        return False
    for owner in [*graph["tracks"].values(), *graph.get("returns", {}).values(), graph.get("master", {})]:
        if (owner.get("automation") or {}).get("fx"):
            return False
        for stage in owner.get("fx") or owner.get("chain") or []:
            if not isinstance(stage, dict) or stage.get("auto_level") is not False:
                return False
    return True


def _sounds(song):
    """The sound revisions the built-in tools of a song or of one part of it play by."""
    return {project.sound_of(song, s) for _where, chain in native_tools.chains(song) if isinstance(chain, list) for s in chain if native_tools.is_native(s)}


def render(core, song, inputs, frames, store, version, workers, printed=(), print_return=None):
    """Return None to keep the unsplit render, including its stored values.

    `core` holds the whole song. `store` is (song folder, name of the automatic
    values); a name that depends on the printed returns is a function, asked once
    they are there. `printed` names the returns whose sound is made outside the
    core: `print_return(name, send, key)` turns what the tracks send there into
    that sound."""
    layout = core.layout
    tracks = song["tracks"]
    returns = song.get("returns") or {}
    master = song.get("master") or {}
    external = {i["name"] for i in layout["inputs"] if i["kind"] == "return"}
    block = core_host.BLOCK
    total = -(-(frames + max(layout["latency"], layout["stem_latency"])) // block) * block
    if (not tracks or master.get("sidechain") or native_tools.needs_data(song)
            or any(len(x) > frames for x in inputs.values())):
        return None
    timing = {k: song[k] for k in ("bpm", "bars", "bar_seconds", "time_signature", "sound") if k in song}
    # From sound revision 2 a tool is measured behind the final level of every
    # tool before it (engine/CONTRACT.md), so a part of such a song is measured
    # on the finished sound of the parts feeding it, and every part has one sound.
    newest = min(_sounds(song), default=1) >= 2
    measuring = bool(core.call("paw_needs_measuring"))
    count_passes = 1 if newest or not measuring else 3 if core.call("paw_measures_twice") else 2
    any_solo = any(t.get("solo") for t in tracks.values())
    root, name = store
    full = threading.Event()  # once a part cannot be kept, no further one is worked out

    def play(node, sources, which, start, kind):
        return node.blocks([s.passes[which] for s in sources], start, total, kind)

    def run(node, here, graph, sources, measure, start, kind):
        """The outputs of every pass."""
        changed = any(a is not s.replay for s in sources for a in s.passes)
        if not measure:
            if not changed or kind == "master":
                return [play(node, sources, -1, start, kind)]
            heard: dict = {}
            done = []
            for which in range(count_passes):
                same = tuple(id(s.passes[which]) for s in sources)
                if same not in heard:
                    heard[same] = play(node, sources, which, start, kind)
                done.append(heard[same])
            return done
        if newest:
            first = play(node, sources, -1, start, kind)
            while node.call("paw_solve"):
                play(node, sources, -1, start, kind)
            return [first if _same_pass(graph, here) else play(node, sources, -1, start, kind)]
        # Old and new tools together would each want to hear something else.
        newer = max(_sounds(graph), default=1) >= 2
        if count_passes == 1 or (newer and (changed or count_passes == 3)):
            raise _WholeGraph
        done = [play(node, sources, 0, start, kind)]
        asked = node.call("paw_solve")
        if asked and count_passes != 3:
            raise _WholeGraph
        settled = not changed and _same_pass(graph, here)
        if count_passes == 3:
            if settled:
                done.append(done[0])
            else:
                if not asked:
                    node.call("paw_measure_again")
                done.append(play(node, sources, 1, start, kind))
                if node.call("paw_solve"):
                    raise _WholeGraph
        done.append(done[0] if settled else play(node, sources, -1, start, kind))
        # Nothing hears the master's measuring passes.
        return done[-1:] if kind == "master" else done

    def stage(graph, sources, kind):
        if full.is_set():
            raise processed.NoRoom
        node = core_host.Core()
        if node.sha256 != core.sha256:
            raise _WholeGraph
        here = node.load(graph)
        measure = bool(node.call("paw_needs_measuring"))
        start = -max((s.latency for s in sources), default=0)
        key = processed.digest([version, core.sha256, kind, total, start, graph, [s.key for s in sources],
                                count_passes if measure else None])
        count = len(graph["tracks"]) if kind == "track" else 1
        found = processed.load(root, key, total, tuple(range(count, count_passes * count + 1)), kind)
        if found:
            info, audio = found
        else:
            done = run(node, here, graph, sources, measure, start, kind)
            audio, index = [], []
            for i in range(count):
                mine: list = []
                for outputs in done:
                    same = next((j for j in mine if audio[j] is outputs[i] or _same_samples(audio[j], outputs[i])), None)
                    if same is None:
                        audio.append(outputs[i])
                        same = len(audio) - 1
                    mine.append(same)
                index.append(mine if len(set(mine)) > 1 else mine[:1])
            latency = here["latency" if kind == "master" else "stem_latency"] - start
            info = {"latency": latency, "levels": node.lanes(), "index": index}
            try:
                audio = processed.save(root, key, info, audio, kind, must_fit=True) or audio
            except processed.NoRoom:
                full.set()
                raise
        streams = []
        for i, mine in enumerate(info["index"]):
            if len(mine) not in (1, count_passes):
                raise _WholeGraph
            passes = tuple(audio[j] for j in (mine if len(mine) > 1 else mine * count_passes))
            streams.append(_Stream(f"{key}:{i}", passes, info["latency"]))
        return streams, info["levels"]

    def channel(names):
        group = {}
        for name in names:
            t = tracks[name]
            auto = dict(t.get("automation") or {}, sends={})
            mute = bool(t.get("mute") or (any_solo and not t.get("solo")))
            group[name] = dict(t, mute=mute, sends={}, automation=auto)
        raw = [_source(inputs.get(("track", name)), count_passes) for name in names]
        signals, lanes = stage(dict(timing, tracks=group), raw, "track")
        if len(names) > 1 and signals[0].latency and any(_sends(tracks[t], b) for t in names for b in returns):
            raise _WholeGraph
        return dict(zip(names, signals)), lanes

    def silence(name):
        quiet = np.zeros((total, 2), dtype=np.float32)
        return _Stream(name, (quiet,) * count_passes)

    def bus(name):
        sent = {t: spec for t, track in tracks.items() if (spec := _sends(track, name))}
        delay = max((channels[t].latency for t in sent), default=0)
        sources = [channels[t].aligned(delay) for t in sent]
        if name in external:
            if name not in printed:
                return silence("silent return"), {"lanes": []}
            graph = dict(timing, tracks=sent, returns={name: {"chain": "printed outside"}})
            (send,), _ = stage(graph, sources + [silence("silent return")], "send")
            wet = print_return(name, send.replay[send.latency:send.latency + frames], send.key)
            return _source(wet, count_passes), {"lanes": []}
        graph = dict(timing, tracks=sent, returns={name: returns[name]})
        signals, lanes = stage(graph, sources, "return")
        return signals[0], lanes

    context = contextvars.copy_context()
    try:
        groups = _groups(song)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            def each(work, items):
                return list(pool.map(lambda item: context.copy().run(work, item), items))

            dry = each(channel, groups)
            channels = {t: signal for group, _ in dry for t, signal in group.items()}
            wet = each(bus, returns)
        stems = [channels[t] for t in tracks] + [signal for signal, _ in wet]
        lag = layout["stem_latency"]
        sources = [s.aligned(lag) for s in stems]
        graph = dict(timing, tracks={str(i): {} for i in range(len(stems))}, master=master)
        (mix,), master_lanes = stage(graph, sources, "master")
        if mix.latency != layout["latency"]:
            return None
    except _WholeGraph:
        return None

    how = None
    if measuring:
        lanes = core.lanes()
        parts = [part for _, part in dry + wet] + [master_lanes]
        by_name = {(v["name"], v["lane"]): v for part in parts for v in part["lanes"]}
        order = [(v["name"], v["lane"]) for v in lanes["lanes"]]
        if len(by_name) != len(order) or set(order) != by_name.keys():
            return None
        lanes["lanes"] = [by_name[name] for name in order]
        where = root, name() if callable(name) else name
        kept = levels.load(*where)
        if kept is not None:
            if kept != lanes:
                return None
            how = "kept"
        else:
            levels.save(*where, lanes)
            how = "measured"
    names = [("master", "Master")] + [("track", t) for t in tracks] + [("return", b) for b in returns]
    outputs = {name: s.replay[s.latency:s.latency + frames] for name, s in zip(names, [mix] + sources)}
    return outputs, core_host.receipt_for(core, outputs, how)
