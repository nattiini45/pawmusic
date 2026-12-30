"""Run pawmusic's sound core (engine/paw-core.wasm) inside Python.

The browser runs the same file, so Live and the export compute the same samples.
The core reads the song itself; see engine/CONTRACT.md.
"""

from __future__ import annotations

import ctypes
from functools import lru_cache
import hashlib
import json
import math
import os
from pathlib import Path
import threading

import numpy as np

import levels
import native_tools
import scratch

ENGINE = Path(__file__).resolve().parent.parent / "engine"
WASM = ENGINE / "paw-core.wasm"
# What the core this code was written with offers; engine/build.py writes it.
INTERFACE = ENGINE / "interface.txt"
ABI = 1
BLOCK = 128
RATE = 48000


class CoreUnavailable(RuntimeError):
    """The core or its runtime can't run here."""


_modules: dict[str, tuple] = {}
_interfaces: dict[str, str] = {}
_lock = threading.Lock()


def _expected_interface() -> str:
    try:
        return INTERFACE.read_text(encoding="ascii").strip()
    except OSError:
        raise CoreUnavailable("engine/interface.txt is missing; update pawmusic and run setup.cmd.") from None


def _module(path: Path):
    try:
        data = path.read_bytes()
    except OSError:
        raise CoreUnavailable("This song uses pawmusic's built-in tools, but engine/paw-core.wasm is missing.") from None
    digest = hashlib.sha256(data).hexdigest()
    with _lock:
        if digest not in _modules:
            try:
                import wasmtime
            except ImportError:
                raise CoreUnavailable("This song uses pawmusic's built-in tools, which need the wasmtime package.") from None
            config = wasmtime.Config()
            if "PAWMUSIC_TEST_COMPILER_CONFIG" in os.environ:
                config.cache = os.environ["PAWMUSIC_TEST_COMPILER_CONFIG"]
            engine = wasmtime.Engine(config)
            _modules[digest] = (engine, wasmtime.Module(engine, data))
    return (*_modules[digest], digest)


def core_sha256(path: Path = WASM) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        raise CoreUnavailable("engine/paw-core.wasm is missing.") from None


@lru_cache(maxsize=32)
def _batch_module(engine, inputs, outputs):
    """Loop over the existing core ABI inside Wasm. Only the copies run here;
    each 128-frame block still goes through the same paw_run in the same order."""
    import wasmtime

    size = 2 * BLOCK * 4
    ops = []
    for i in range(inputs):
        ops.append(f"(memory.copy (call $in (i32.const {i})) (i32.add (local.get $p) (i32.const {i * size})) (i32.const {size}))")
    ops.append("(call $run)")
    for i, output in enumerate(outputs, inputs):
        ops.append(f"(memory.copy (i32.add (local.get $p) (i32.const {i * size})) (call $out (i32.const {output})) (i32.const {size}))")
    stride = (inputs + len(outputs)) * size
    return wasmtime.Module(engine, f"""(module
        (import "" "memory" (memory 0))
        (import "" "run" (func $run))
        (import "" "in" (func $in (param i32) (result i32)))
        (import "" "out" (func $out (param i32) (result i32)))
        (func (export "batch") (param $p i32) (param $n i32)
            (loop $loop
                {" ".join(ops)}
                (local.set $p (i32.add (local.get $p) (i32.const {stride})))
                (br_if $loop (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))))""")


class Core:
    """One instance of the core. Not shared between threads."""

    def __init__(self, path: Path = WASM, *, check: bool = True):
        """check=False is for engine/build.py, which reads a new core before writing what it offers."""
        engine, module, self.sha256 = _module(Path(path))
        import wasmtime

        self._store = wasmtime.Store(engine)
        exports = wasmtime.Instance(self._store, module, []).exports(self._store)
        self._memory = exports["memory"]
        self._f = {name: exports[name] for name in exports.keys() if name.startswith("paw_")}
        if check and (self.call("paw_abi") != ABI or self.interface() != _expected_interface()):
            raise CoreUnavailable("engine/paw-core.wasm and this engine are different versions; "
                                  "update pawmusic and run setup.cmd.")
        self.layout: dict | None = None

    def interface(self) -> str:
        """FNV-1a over the core's function names and its table of tools, as core-host.js computes it."""
        if self.sha256 not in _interfaces:
            pointer = self.call("paw_describe")
            table = ctypes.string_at(self._base() + pointer, self.call("paw_text_len"))
            value = 0x811C9DC5
            for byte in ",".join(sorted(self._f)).encode() + table:
                value = ((value ^ byte) * 0x01000193) & 0xFFFFFFFF
            _interfaces[self.sha256] = f"{value:08x}"
        return _interfaces[self.sha256]

    def call(self, name: str, *args):
        return self._f[name](self._store, *args)

    def _base(self) -> int:
        return ctypes.addressof(self._memory.data_ptr(self._store).contents)

    def _text(self, pointer: int) -> str:
        return ctypes.string_at(self._base() + pointer, self.call("paw_text_len")).decode("utf-8")

    def _send(self, name: str, text: str) -> None:
        data = text.encode("utf-8")
        pointer = self.call("paw_alloc", len(data))
        ctypes.memmove(self._base() + pointer, data, len(data))
        try:
            if self.call(name, pointer, len(data)):
                raise ValueError(self._text(self.call("paw_message")))
        finally:
            self.call("paw_free", pointer, len(data))

    def describe(self) -> dict:
        return json.loads(self._text(self.call("paw_describe")))

    def sound(self, name: str, samples) -> None:
        """Register a (frames, 2) float32 recording at 48 kHz for the next load."""
        audio = np.ascontiguousarray(samples, dtype=np.float32).reshape(-1, 2)
        text = name.encode("utf-8")
        sizes = (len(text), audio.nbytes)
        pointers = [self.call("paw_alloc", size) for size in sizes]
        try:
            ctypes.memmove(self._base() + pointers[0], text, sizes[0])
            ctypes.memmove(self._base() + pointers[1], audio.ctypes.data, sizes[1])
            if self.call("paw_sound", pointers[0], sizes[0], pointers[1], len(audio)):
                raise ValueError(self._text(self.call("paw_message")))
        finally:
            for pointer, size in zip(pointers, sizes):
                self.call("paw_free", pointer, size)

    def load(self, song: dict) -> dict:
        """Build the graph for a song; raises ValueError with a plain reason.
        Inside `native_tools.song_data` the stages' files and notes are read first."""
        root = native_tools.ROOT.get()
        if root is not None and native_tools.needs_data(song):
            song, sounds = native_tools.stage_data(root, song)
            for name, path in sounds.items():
                self.sound(name, np.fromfile(path, dtype="<f4"))
        # Nothing is playing here. Without this a core that has rendered would treat
        # the next song as an edit during play and keep the last one's tools in it.
        self.call("paw_rest")
        self._send("paw_load", json.dumps(song, allow_nan=False))
        self.layout = json.loads(self._text(self.call("paw_layout")))
        return self.layout

    def lanes(self) -> dict:
        return json.loads(self._text(self.call("paw_lanes")))

    def load_lanes(self, lanes: dict) -> None:
        self._send("paw_lanes_load", json.dumps(lanes, allow_nan=False))

    def errors(self) -> list:
        return json.loads(self._text(self.call("paw_errors")))

    def analysis(self) -> dict:
        return json.loads(self._text(self.call("paw_analysis")))

    def eq_curve(self, stage: dict, freqs) -> np.ndarray:
        """The response of a paw:eq stage in dB, (len(freqs), 4): left, right, mid, side."""
        text = json.dumps(stage, allow_nan=False).encode("utf-8")
        hz = np.ascontiguousarray(freqs, dtype=np.float32)
        sizes = (len(text), 4 * len(hz), 16 * len(hz))
        pointers = [self.call("paw_alloc", size) for size in sizes]
        try:
            ctypes.memmove(self._base() + pointers[0], text, len(text))
            ctypes.memmove(self._base() + pointers[1], hz.tobytes(), sizes[1])
            if self.call("paw_eq_curve", pointers[0], len(text), pointers[1], len(hz), pointers[2]):
                raise ValueError("The EQ curve needs a paw:eq stage as the song holds it.")
            return np.frombuffer(ctypes.string_at(self._base() + pointers[2], sizes[2]), dtype=np.float32).reshape(-1, 4).copy()
        finally:
            for pointer, size in zip(pointers, sizes):
                self.call("paw_free", pointer, size)

    def strings_open(self, part: dict) -> dict:
        """Plan a part for the string instruments; raises ValueError with a plain reason."""
        data = json.dumps(part, allow_nan=False).encode("utf-8")
        pointer = self.call("paw_alloc", len(data))
        ctypes.memmove(self._base() + pointer, data, len(data))
        try:
            refused = self.call("paw_strings_open", pointer, len(data))
        finally:
            self.call("paw_free", pointer, len(data))
        if refused:
            raise ValueError(self._strings_text())
        return json.loads(self._strings_text())

    def _strings_text(self) -> str:
        return ctypes.string_at(self._base() + self.call("paw_strings_text"), self.call("paw_strings_text_len")).decode("utf-8")

    def strings_sample(self, index: int, audio) -> None:
        """Hand over one recording at 48 kHz, (frames, 1 or 2) float32."""
        audio = np.ascontiguousarray(audio, dtype=np.float32)
        pointer = self.call("paw_alloc", audio.nbytes)
        try:
            ctypes.memmove(self._base() + pointer, audio.ctypes.data, audio.nbytes)
            if self.call("paw_strings_sample", index, pointer, len(audio), audio.shape[1]):
                raise ValueError(self._strings_text())
        finally:
            self.call("paw_free", pointer, audio.nbytes)

    def strings_render(self, frames: int) -> np.ndarray:
        out = np.empty((frames, 2), dtype=np.float32)
        step = 4096
        for at in range(0, frames, step):
            count = min(step, frames - at)
            if self.call("paw_strings_run", count):
                raise ValueError(self._strings_text())
            out[at : at + count] = np.frombuffer(ctypes.string_at(self._base() + self.call("paw_strings_buffer"), 8 * count), dtype=np.float32).reshape(count, 2)
        return out

    def strings_close(self) -> None:
        self.call("paw_strings_close")

    def instrument(self, spec: dict, events: list, frames: int) -> np.ndarray:
        """Play a built-in instrument from silence: `events` are [at, kind, channel, key, value, id, variation]
        in the order of `at`, samples from the start (engine/CONTRACT.md, "Built-in instruments")."""
        data = json.dumps(spec, allow_nan=False).encode("utf-8")
        pointer = self.call("paw_alloc", len(data))
        ctypes.memmove(self._base() + pointer, data, len(data))
        try:
            refused = self.call("paw_inst_open", pointer, len(data))
        finally:
            self.call("paw_free", pointer, len(data))
        if refused:
            raise ValueError(self._instrument_text())
        rows = np.asarray(events, dtype=np.float64).reshape(-1, 7)
        capacity = self.call("paw_inst_capacity")
        out = np.empty((frames, 2), dtype=np.float32)
        at, first = 0, 0
        try:
            while at < frames:
                count = min(4096, frames - at)
                last = int(np.searchsorted(rows[:, 0], at + count, side="left"))
                if last - first > capacity:
                    # More events than the core takes at once: this block ends where the rest begins.
                    last = first + capacity
                    count = max(0, int(rows[last, 0]) - at)
                block = rows[first:last].copy()
                block[:, 0] -= at
                ctypes.memmove(self._base() + self.call("paw_inst_events"), block.ctypes.data, block.nbytes)
                if self.call("paw_inst_run", count, len(block)):
                    raise ValueError(self._instrument_text())
                if count:
                    out[at : at + count] = np.frombuffer(ctypes.string_at(self._base() + self.call("paw_inst_buffer"), 8 * count), dtype=np.float32).reshape(count, 2)
                at, first = at + count, last
        finally:
            self.call("paw_inst_close")
        return out

    def _instrument_text(self) -> str:
        return ctypes.string_at(self._base() + self.call("paw_inst_text"), self.call("paw_inst_text_len")).decode("utf-8")

    def collisions(self, tracks: dict, bar_seconds: float, beats_per_bar: float = 4, start_seconds: float = 0.0, **options) -> dict:
        """Which tracks fight, where and when (approximate). `tracks` maps names
        to (N, 2) float32 audio after the fader, from `start_seconds` of the song.
        Options: start_bar, end_bar, lo_hz, hi_hz, sensitivity, moments, limit, picture, pairs."""
        capacity = 4096
        self._send("paw_collide_open", json.dumps({"tracks": list(tracks), "bar_seconds": bar_seconds, "beats_per_bar": beats_per_bar, "start_seconds": start_seconds}))
        try:
            for at in range(0, max((len(a) for a in tracks.values()), default=0), capacity):
                for index, audio in enumerate(tracks.values()):
                    piece = audio[at : at + capacity]
                    pointer = self.call("paw_collide_buffer")
                    view = np.ctypeslib.as_array((ctypes.c_float * (2 * capacity)).from_address(self._base() + pointer)).reshape(2, capacity)
                    view[:, : len(piece)] = piece.T
                    self.call("paw_collide_add", index, len(piece))
            data = json.dumps(options).encode("utf-8")
            pointer = self.call("paw_alloc", len(data))
            ctypes.memmove(self._base() + pointer, data, len(data))
            text = self.call("paw_collide_report", pointer, len(data))
            self.call("paw_free", pointer, len(data))
            report = json.loads(ctypes.string_at(self._base() + text, self.call("paw_collide_text_len")))
        finally:
            self.call("paw_collide_close")
        if "error" in report:
            raise ValueError(report["error"])
        return report

    def _view(self, pointer: int) -> np.ndarray:
        return np.ctypeslib.as_array((ctypes.c_float * (2 * BLOCK)).from_address(self._base() + pointer)).reshape(2, BLOCK)

    def blocks(self, inputs, start, frames, kind):
        """Keep the whole aligned stream, including latency and the final padded
        block. The next stage needs both to measure on the original clock."""
        import wasmtime

        outputs = tuple(i for i, o in enumerate(self.layout["outputs"]) if o["kind"] == kind)
        if len(inputs) != len(self.layout["inputs"]) or frames % BLOCK:
            raise RuntimeError("The audio engine got blocks that do not fit this song.")
        width = len(inputs) + len(outputs)
        module = _batch_module(_modules[self.sha256][0], len(inputs), outputs)
        imports = [self._memory, self._f["paw_run"], self._f["paw_input"], self._f["paw_output"]]
        batch = wasmtime.Instance(self._store, module, imports).exports(self._store)["batch"]
        result = [scratch.empty((frames, 2)) for _ in outputs]
        count = min(256, max(1, (1 << 12) // width))
        size = count * width * 2 * BLOCK * 4
        address = self.call("paw_alloc", size)

        def view(n):
            buf = (ctypes.c_float * (size // 4)).from_address(self._base() + address)
            return np.ctypeslib.as_array(buf).reshape(count, width, 2, BLOCK)[:n]

        try:
            self.call("paw_seek", float(start))
            for lo in range(0, frames, count * BLOCK):
                hi = min(frames, lo + count * BLOCK)
                n = (hi - lo) // BLOCK
                buf = view(n)
                for k, source in enumerate(inputs):
                    if source is None or lo >= len(source):
                        buf[:, k] = 0
                        continue
                    piece = source[lo:hi]
                    if len(piece) < hi - lo:
                        piece = np.pad(piece, ((0, hi - lo - len(piece)), (0, 0)))
                    buf[:, k] = piece.reshape(n, BLOCK, 2).transpose(0, 2, 1)
                batch(self._store, address, n)
                buf = view(n)
                for k, out in enumerate(result, len(inputs)):
                    out[lo:hi].reshape(n, BLOCK, 2)[:] = buf[:, k].transpose(0, 2, 1)
        finally:
            self.call("paw_free", address, size)
        self.check_errors()
        return result

    def check_errors(self):
        errors = self.errors()
        if errors:
            worst = errors[0]
            raise FloatingPointError(f"{worst['name']} produced a bad number at {worst['frame'] / RATE:.2f} s; the render stopped.")

    def process(self, inputs: list, start: int, frames: int, outputs: list | None = None, origin: int = 0) -> list:
        """Play from song sample `start` and return `frames` of each output (frames, 2),
        with the delay removed. `inputs` holds one (N, 2) array-like or None per
        layout input; its first sample is song sample `origin`."""
        layout = self.layout
        master_latency, stem_latency = layout["latency"], layout["stem_latency"]
        wanted = range(len(layout["outputs"])) if outputs is None else outputs
        skips = [master_latency if layout["outputs"][o]["kind"] == "master" else stem_latency for o in wanted]
        total = frames + max(master_latency, stem_latency)
        blocks = -(-total // BLOCK)
        collected = [scratch.empty((blocks * BLOCK, 2)) for _ in wanted]
        self.call("paw_seek", float(start))
        # Views stay valid because the graph allocates nothing while it runs.
        in_views = [self._view(self.call("paw_input", k)) for k in range(len(layout["inputs"]))]
        out_views = [self._view(self.call("paw_output", o)) for o in wanted]
        silence = np.zeros(BLOCK, dtype=np.float32)
        base = self._base()
        for b in range(blocks):
            # The core reserves what it needs when it loads; should its memory move anyway, look again.
            if self._base() != base:
                base = self._base()
                in_views = [self._view(self.call("paw_input", k)) for k in range(len(layout["inputs"]))]
                out_views = [self._view(self.call("paw_output", o)) for o in wanted]
            at = start + b * BLOCK - origin
            for view, source in zip(in_views, inputs):
                if source is None or at >= len(source):
                    view[0] = silence
                    view[1] = silence
                    continue
                piece = source[at : at + BLOCK]
                view[:, : len(piece)] = piece.T
                view[:, len(piece) :] = 0.0
            self.call("paw_run")
            for view, out in zip(out_views, collected):
                out[b * BLOCK : (b + 1) * BLOCK] = view.T
        return [out[skip : skip + frames] for out, skip in zip(collected, skips)]


# The shortest a built-in synth note is held, as the engine before the core did.
SHORTEST_S = 0.02


def instrument_events(doc, bpm: float, frames: int) -> list:
    """A MIDI document as the instrument takes it. At one sample controls come first, then releases, then
    strokes; a note's variation is its place in the source, so every render and preview draws the same."""
    second = 60.0 / float(bpm)
    rows = []
    for c in doc.controls:
        at = max(0, int(round(c.beat * second * RATE)))
        if c.kind == "control_change" and c.control is not None and c.value is not None:
            rows.append((at, 0, [at, 3, c.channel, int(c.control), int(c.value), 0, 0]))
        elif c.kind == "pitchwheel" and c.pitch is not None:
            rows.append((at, 0, [at, 2, c.channel, 0, c.pitch / 8192.0, 0, 0]))
    for index, n in enumerate(doc.notes):
        on = max(0, int(round(n.start_beat * second * RATE)))
        if on >= frames:
            continue
        off = on + int(round(max(SHORTEST_S, n.dur_beat * second) * RATE))
        rows.append((on, 2, [on, 0, n.channel, n.pitch, n.velocity, index, note_variation(n.start_beat)]))
        rows.append((off, 1, [off, 1, n.channel, n.pitch, 0, index, 0]))
    rows.sort(key=lambda r: (r[0], r[1]))
    return [row for at, _order, row in rows if at < frames]


def note_variation(start_beat: float) -> int:
    """The number that sets one stroke apart from others of its pitch; Studio's preview works it out the same."""
    return int(math.floor(start_beat * 960 + 0.5)) & 0xFFFFFFFF


def render_instrument(spec: dict, doc, bpm: float, frames: int) -> np.ndarray:
    """The part of a built-in instrument from the song's start, (frames, 2) float32."""
    out = Core().instrument(spec, instrument_events(doc, bpm, frames), frames)
    if not np.isfinite(out).all():
        raise FloatingPointError("The instrument produced a bad number; the render stopped.")
    return out


class WavSource:
    """A stem on disk read as it is needed, so long songs don't sit in memory twice."""

    def __init__(self, path: Path, chunk: int = 1 << 18):
        import soundfile as sf

        self._file = sf.SoundFile(str(path))
        if self._file.samplerate != RATE or self._file.channels != 2:
            raise ValueError(f"Unexpected audio format: {Path(path).name}")
        self._chunk, self._at, self._data = chunk, 0, np.empty((0, 2), dtype=np.float32)

    def __len__(self) -> int:
        return self._file.frames

    def __getitem__(self, key: slice) -> np.ndarray:
        lo, hi, _ = key.indices(len(self))
        if lo < self._at or hi > self._at + len(self._data):
            self._file.seek(lo)
            self._data = self._file.read(max(self._chunk, hi - lo), dtype="float32", always_2d=True)
            self._at = lo
        return self._data[lo - self._at : hi - self._at]

    def close(self) -> None:
        self._file.close()


def render(song: dict, inputs: dict, start: int, frames: int, kinds: tuple = ("master", "post", "track", "return"), core: Core | None = None, origin: int = 0, store: tuple | None = None) -> tuple[dict, dict]:
    """Run a song through the core the way Live does, and return
    ({(kind, name): (frames, 2)}, receipt). `inputs` maps (kind, name) with kind
    "track" or "return" to (N, 2) float32 audio from song sample `origin`.
    `store` is (song folder, name): automatic values kept there are replayed,
    and measured ones are kept there for Live and the next render."""
    core = core or Core()
    layout = core.load(song)
    sources = [inputs.get((entry["kind"], entry["name"])) for entry in layout["inputs"]]
    wanted = [i for i, o in enumerate(layout["outputs"]) if o["kind"] in kinds]
    levels_from = None
    if core.call("paw_needs_measuring"):
        kept = levels.load(*store) if store and origin == 0 else None
        if kept is not None:
            core.load_lanes(kept)
            levels_from = "kept"
        else:
            # Automatic values: a measuring pass over the whole song, a second one
            # when a tool asks for it, then replay.
            length = max([len(s) for s in sources if s is not None] + [start + frames - origin])
            core.process(sources, origin, length, [], origin)
            while core.call("paw_solve"):
                core.process(sources, origin, length, [], origin)
            levels_from = "measured"
            if store and origin == 0:
                levels.save(*store, core.lanes())
    audio = core.process(sources, start, frames, wanted, origin)
    core.check_errors()
    outputs = {(layout["outputs"][i]["kind"], layout["outputs"][i]["name"]): a for i, a in zip(wanted, audio)}
    return outputs, receipt_for(core, outputs, levels_from)


def receipt_for(core: Core, outputs: dict, levels_from: str | None):
    layout = core.layout
    receipt = {
        "sha256": core.sha256,
        "abi": ABI,
        "latency": layout["latency"],
        "stem_latency": layout["stem_latency"],
        "outputs": {f"{kind}:{name}": hashlib.sha256(np.ascontiguousarray(a)).hexdigest() for (kind, name), a in outputs.items()},
    }
    if levels_from:
        receipt["levels"] = levels_from
    return receipt
