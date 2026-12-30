""""ranges" of any tool through both hosts: the export and Live give the same
samples, a tool that changes nothing passes every one, the browser's side of the
core agrees, and a render changes when a range moves. Every measure also runs on
a fake it must reject.

Build the core first: python engine/build.py
"""
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import core_host
import daw
import project

S = 48000
CLIENT = ROOT / "integrations" / "minimax-code" / "miniapp" / "client"
MID = [{"id": "a", "lo_hz": 1000, "hi_hz": 4000}]


def noise(seconds=2.0):
    v = 0.2 * np.random.default_rng(7).standard_normal((int(S * seconds), 2))
    return v.astype(np.float32)


def song(*stages):
    return {"bpm": 120, "tracks": {"T": {"fx": list(stages)}}}


def stage(kind, params=None, ranges=None, **more):
    out = {"fx": kind, "id": kind[4:], "params": params or {}, **more}
    if ranges is not None:
        out["ranges"] = ranges
    return out


def export(s, x, core=None):
    out, _ = core_host.render(s, {("track", "T"): x}, 0, len(x), kinds=("post",), core=core)
    return out[("post", "T")]


class Ranges(unittest.TestCase):
    def test_live_equals_the_export(self):
        x = noise()
        s = song(stage("paw:chorus", {"depth_pct": 80}, MID), stage("paw:filter", {}, [{"id": "a", "hi_hz": 500, "wet": 0.6}]),
                 stage("paw:eq", {"phase": "linear", "bands": [{"id": "b", "hz": 200, "db": 6}]}, MID, scope="side"))
        measuring = core_host.Core()
        out = export(s, x, core=measuring)
        live = core_host.Core()
        live.load(s)
        post = next(i for i, o in enumerate(live.layout["outputs"]) if o["kind"] == "post")
        if live.call("paw_needs_measuring"):
            live.load_lanes(measuring.lanes())
        for _ in range(2):  # the second time is a jump back after playing
            self.assertTrue(np.array_equal(live.process([x], 0, len(x), [post])[0], out))
        other = json.loads(json.dumps(s))
        other["tracks"]["T"]["fx"][0]["ranges"][0]["lo_hz"] = 1500
        self.assertFalse(np.array_equal(export(other, x), out), "another range, other sound")

    def test_a_tool_that_changes_nothing_passes_every_sample(self):
        x = noise()
        ranges = [{"id": "a", "lo_hz": 200, "hi_hz": 900, "wet": 0.4}, {"id": "b", "lo_hz": 5000}]
        self.assertTrue(np.array_equal(export(song(stage("paw:trim", {}, ranges)), x), x))
        self.assertFalse(np.array_equal(export(song(stage("paw:trim", {"gain_db": -3}, ranges)), x), x))

    def test_effects_side_by_side_play_live_as_they_export(self):
        x = noise()
        s = song(stage("paw:drive", {"drive_db": 18}, [{"id": "a", "hi_hz": 500}]),
                 stage("paw:chorus", {"depth_pct": 80}, MID, beside=True),
                 stage("paw:comp", {"threshold_db": -40}, beside=True))
        measuring = core_host.Core()
        out = export(s, x, core=measuring)
        live = core_host.Core()
        live.load(s)
        post = next(i for i, o in enumerate(live.layout["outputs"]) if o["kind"] == "post")
        if live.call("paw_needs_measuring"):
            live.load_lanes(measuring.lanes())
        for _ in range(2):  # the second time is a jump back after playing
            self.assertTrue(np.array_equal(live.process([x], 0, len(x), [post])[0], out))
        for later in s["tracks"]["T"]["fx"][1:]:
            del later["beside"]
        self.assertGreater(float(np.abs(export(s, x) - out).max()), 0.01, "one after another is another sound")

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_the_browser_core_gets_the_same_samples(self):
        x = noise(1.0)
        data = song(stage("paw:drive", {}, MID, auto_level=False))
        want = export(data, x)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            shutil.copy(CLIENT / "core-host.js", root / "core-host.mjs")
            shutil.copy(CLIENT / "core-version.js", root / "core-version.js")
            x.tofile(root / "x.f32")
            (root / "run.mjs").write_text("""
import { readFileSync, writeFileSync } from 'node:fs';
import { Core, BLOCK } from './core-host.mjs';
const core = new Core(readFileSync(process.argv[2]));
const layout = core.load(JSON.parse(readFileSync('song.json', 'utf8')), []);
const b = readFileSync('x.f32');
const x = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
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

            def browser(s):
                (root / "song.json").write_text(json.dumps(s), encoding="utf-8")
                subprocess.run(["node", "run.mjs", str(core_host.WASM)], cwd=root, check=True)
                return np.fromfile(root / "out.f32", dtype=np.float32).reshape(-1, 2)

            self.assertTrue(np.array_equal(browser(data), want))
            self.assertFalse(np.array_equal(browser(song(stage("paw:drive", {}, auto_level=False))), want))

    def test_the_render_hears_ranges_and_a_moved_one_makes_it_stale(self):
        with tempfile.TemporaryDirectory() as folder:
            d = Path(folder) / "song"
            project.init_song(d, name="Ranges", bpm=120.0, bars=1)
            x = noise()
            sf.write(str(d / "stems/sing.wav"), x, S, subtype="FLOAT")
            project.add_track(d, "sing", "stem", "stems/sing.wav")
            data = project.load_song(d)
            data["master"]["ceiling_db"] = None

            def render(tag, ranges):
                data["tracks"]["sing"]["fx"] = [stage("paw:trim", {"gain_db": -24}, ranges)]
                project.save_song(d, data)
                daw.render_song(d, tag=tag, encode_flac=False, measure_loudness=False)
                return sf.read(d / "renders" / tag / "stems" / "sing.wav", dtype="float32", always_2d=True)[0]

            first = render("a", MID)
            data["tracks"]["sing"]["fx"][0]["ranges"] = [{"id": "a", "lo_hz": 100, "hi_hz": 300}]
            project.save_song(d, data)
            with self.assertRaisesRegex(ValueError, "stale"):
                daw._export_files(d, "a")
            second = render("b", [{"id": "a", "lo_hz": 100, "hi_hz": 300}])

            def level(y, lo, hi):
                part = y[S // 2:len(x) - S // 2, 0]  # away from where the sound ends
                spectrum = np.abs(np.fft.rfft(part * np.hanning(len(part))))
                hz = np.fft.rfftfreq(len(part), 1 / S)
                return 20 * np.log10(np.linalg.norm(spectrum[(hz > lo) & (hz < hi)]))

            dry = x
            self.assertLess(level(first, 1500, 3000) - level(dry, 1500, 3000), -20)
            self.assertLess(abs(level(first, 100, 500) - level(dry, 100, 500)), 0.1)
            self.assertGreater(level(second, 1500, 3000) - level(first, 1500, 3000), 20)


if __name__ == "__main__":
    unittest.main()
