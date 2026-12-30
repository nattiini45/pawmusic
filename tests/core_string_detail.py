"""paw:string_detail through the built core: the rules every tool keeps, the notes of
a MIDI track, the browser's core, its cost, and the sound it had when it was
made. Every check of a rule also runs against a planted fake that must fail it."""
import hashlib
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import mido
import numpy as np

from core_shape_common import S, core_host, fails, live_is_export, load, one, run, stage, stereo, wasm
from core_shape_rules import arrives_at, decays, fixed_material, same

import native_tools

KIND = "paw:string_detail"
CLIENT = Path(__file__).resolve().parents[1] / "integrations" / "minimax-code" / "miniapp" / "client"
OFF = dict(pick_pct=0.0, fret_pct=0.0, ring_pct=0.0)
BUSY = dict(pick_pct=80.0, fret_pct=70.0, ring_pct=60.0, hardness_pct=65.0, variation_pct=60.0)
# [beat, beats, pitch, velocity] at 120 BPM: steps of a tone, so the fret moves too.
NOTES = [[i * 0.5, 0.49, 52 + 2 * (i % 4), 60 + 9 * (i % 7)] for i in range(12)]
# The output for BUSY on fixed material, from the core this tool arrived with.
# A change here is a change of sound: it needs a new version of the tool.
GOLDEN = {"guided": "606b8155d49a7452", "audio": "56c8c73e8019947f"}


def plucks(seconds=3.0):
    """A string struck four times a second, with a rest in the middle."""
    n = int(seconds * S)
    t = np.arange(n) / S
    struck = np.exp(-((t * 4) % 1) * 6) * np.sin(2 * np.pi * 196.0 * t)
    struck[n // 2 : n // 2 + S // 3] = 0
    rng = np.random.default_rng(4)
    return stereo((0.3 * struck + 0.002 * rng.standard_normal(n) * (struck != 0)).astype(np.float32))


def with_notes(guided, **fields):
    out = stage(KIND, **fields)
    if guided:
        out["notes"] = NOTES
    return out


def is_golden(name, got):
    assert got == GOLDEN[name], f"{KIND} version 1, {name}, sounds different: {got}"


def played(song, audio, frames, begin, junk=None, fake_jump=False):
    core = core_host.Core(wasm())
    core.load(song)
    post = next(i for i, o in enumerate(core.layout["outputs"]) if o["kind"] == "post")
    if junk is not None:
        core.process([junk], 0, len(junk) - 8192, outputs=[post])
    if fake_jump:
        seek = core.call
        core.call = lambda name, *args: seek("paw_jump" if name == "paw_seek" else name, *args)
    return core.process([audio], begin, frames, outputs=[post])[0]


def apply(x, guided=False, **fields):
    return run(one(with_notes(guided, **fields)), {"T": x})["T"]


def digest(guided, x, **settings):
    out = apply(x, guided, auto_level=False, **{**BUSY, **settings})
    assert float(np.abs(out - x[: len(out)]).max()) > 0.001, "the tool did nothing"
    return hashlib.sha256(out.tobytes()).hexdigest()[:16]


class StringDetail(unittest.TestCase):
    def test_bypass_is_the_input(self):
        x = plucks()
        same(apply(x, True, bypass=True, **BUSY), x, "bypass")
        fails(self, same, apply(x, True, **BUSY), x, "not bypassed")

    def test_with_nothing_turned_up_every_sample_passes(self):
        x = plucks()
        for guided in (True, False):
            same(apply(x, guided, auto_level=False, **OFF), x, "neutral")
        fails(self, same, apply(x, True, auto_level=False, **BUSY), x, "busy")

    def test_an_impulse_arrives_where_it_was(self):
        x = np.zeros((9600, 2), dtype=np.float32)
        x[2000] = 0.5
        y = apply(x, auto_level=False, **OFF)
        arrives_at(y, 2000)
        fails(self, arrives_at, np.roll(y, 1, axis=0), 2000)

    def test_a_fresh_start_and_a_jump_give_the_same(self):
        x = plucks()
        junk = np.random.default_rng(9).uniform(-1, 1, (S, 2)).astype(np.float32)
        for guided in (True, False):
            with self.subTest(guided=guided):
                song = one(with_notes(guided, auto_level=False, **BUSY))
                # Into the middle of a stroke, off the block grid.
                fresh = played(song, x, S, S // 2 + 701)
                same(played(song, x, S, S // 2 + 701, junk=junk), fresh, "after a jump")
                fails(self, same, played(song, x, S, S // 2 + 701, junk=junk, fake_jump=True), fresh, "without forgetting")

    def test_where_the_host_blocks_fall_does_not_matter(self):
        gap = np.zeros((2 * S + 3, 2), dtype=np.float32)
        x = np.concatenate([np.zeros((S + 5, 2), dtype=np.float32), plucks(1.0)[:-7], gap, plucks(1.0)])
        for guided in (True, False):
            with self.subTest(guided=guided):
                song = one(with_notes(guided, auto_level=False, **BUSY))
                whole = played(song, x, len(x), 0)
                same(played(song, x, len(x) - (S // 2 + 7), S // 2 + 7), whole[S // 2 + 7 :], "other block edges")
                late = S + S // 2 + 7
                fails(self, same, played(song, x, len(x) - late, late), whole[late:], "missed sound")

    def test_silence_stays_silent_and_bad_input_ends_in_it(self):
        silent = np.zeros((2 * S, 2), dtype=np.float32)
        x = np.zeros((4800 + S, 2), dtype=np.float32)
        x[0:480] = (1.0, -1.0)
        x[480:960] = 0.5
        x[960:1440] = (1e-40, -1e-40)
        x[1440] = (np.nan, np.inf)
        x[1441:2400] = (0.9, -0.9)
        for guided in (True, False):
            with self.subTest(guided=guided):
                same(apply(silent, guided, **BUSY), silent, "silence with notes to play")
                y = apply(x, guided, **BUSY)
                decays(y, 2400 + S)
                fails(self, decays, y + 1e-9, 2400 + S)

    def test_live_equals_the_export(self):
        x = plucks()
        for guided in (True, False):
            with self.subTest(guided=guided):
                live_is_export(one(with_notes(guided, auto_level=False, **BUSY)), x)
                song = one(with_notes(guided, auto_level=True, **BUSY))
                live_is_export(song, x)
                fails(self, live_is_export, song, x, stored=False)

    def test_fixed_settings_give_the_sound_it_arrived_with(self):
        x = fixed_material()
        for name, guided in (("guided", True), ("audio", False)):
            with self.subTest(name):
                is_golden(name, digest(guided, x))
                fails(self, is_golden, name, digest(guided, x, hardness_pct=65.1))

    def test_load(self):
        x = np.tile(plucks(), (4, 1))[: 10 * S]
        for name, guided, fields in (("audio", False, {}), ("guided", True, {}), ("guided, auto level", True, {"auto_level": True})):
            mean, p99 = load([with_notes(guided, **fields)], x)
            print(f"\n  string detail {name}: {mean:.3f} % mean, {p99:.3f} % p99 per instance", end="")


class FromTheSong(unittest.TestCase):
    """`notes_from` as the render and Live read it, in Python and in the browser's core."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        track = mido.MidiTrack()
        for i, pitch in enumerate((52, 54, 56, 54)):
            track.append(mido.Message("note_on", note=pitch, velocity=100, time=0 if i == 0 else 10))
            track.append(mido.Message("note_off", note=pitch, velocity=0, time=470))
        mid = mido.MidiFile(ticks_per_beat=480)
        mid.tracks.append(track)
        mid.save(str(self.root / "m.mid"))
        self.data = {"bpm": 120, "tracks": {
            "T": {"fx": [{"fx": KIND, "id": "s", "notes_from": "M", "auto_level": False, "params": BUSY}]},
            "M": {"kind": "midi", "source": "m.mid"}}}

    def export(self, x):
        with native_tools.song_data(self.root):
            out, _ = core_host.render(self.data, {("track", "T"): x}, 0, len(x), kinds=("post",), core=core_host.Core(wasm()))
        return out[("post", "T")]

    def test_the_notes_of_the_midi_track_guide_it(self):
        x = plucks(2.0)
        alone = apply(x, auto_level=False, **BUSY)
        self.assertGreater(float(np.abs(self.export(x) - alone).max()), 0.001)

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_the_browser_core_gets_the_same_samples(self):
        x = plucks(2.0)
        want = self.export(x)
        full, _ = native_tools.stage_data(self.root, self.data)
        shutil.copy(CLIENT / "core-host.js", self.root / "core-host.mjs")
        shutil.copy(CLIENT / "core-version.js", self.root / "core-version.js")
        (self.root / "song.json").write_text(json.dumps(full), encoding="utf-8")
        x.tofile(self.root / "x.f32")
        (self.root / "run.mjs").write_text("""
import { readFileSync, writeFileSync } from 'node:fs';
import { Core, BLOCK } from './core-host.mjs';
const core = new Core(readFileSync(process.argv[2]));
const layout = core.load(JSON.parse(readFileSync('song.json', 'utf8')), []);
const bytes = readFileSync('x.f32');
const x = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
const frames = x.length / 2;
const input = layout.inputs.findIndex((i) => i.kind === 'track' && i.name === 'T');
const output = layout.outputs.findIndex((o) => o.kind === 'post' && o.name === 'T');
const skip = layout.stem_latency;
const out = new Float32Array(2 * (frames + skip + BLOCK));
core.w.paw_seek(0);
for (let at = 0; at < frames + skip; at += BLOCK) {
  const into = core.view(core.w.paw_input(input));
  for (let c = 0; c < 2; c += 1) for (let i = 0; i < BLOCK; i += 1) into[c][i] = at + i < frames ? x[2 * (at + i) + c] : 0;
  core.w.paw_run();
  const got = core.view(core.w.paw_output(output));
  for (let c = 0; c < 2; c += 1) for (let i = 0; i < BLOCK; i += 1) out[2 * (at + i) + c] = got[c][i];
}
writeFileSync('out.f32', new Uint8Array(out.buffer, 8 * skip, 8 * frames));
""", encoding="utf-8")
        subprocess.run(["node", "run.mjs", str(wasm())], cwd=self.root, check=True)
        got = np.fromfile(self.root / "out.f32", dtype=np.float32).reshape(-1, 2)
        self.assertTrue(np.array_equal(got, want))


if __name__ == "__main__":
    unittest.main()
