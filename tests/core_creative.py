"""The creative tools through the built core and the render: each runs, Live
equals the export to the sample, a stage's recording and notes come from the
song folder, and the browser's side of the core gets the same samples. Every
measure also runs on a fake it must reject.

Build the core first: python engine/build.py
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import mido
import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import core_host
import daw
import native_tools
import project

S = 48000
CLIENT = ROOT / "integrations" / "minimax-code" / "miniapp" / "client"

# Settings with everything that is random or follows the song going.
BUSY = {
    "paw:chorus": {"rate_hz": 2, "depth_pct": 80},
    "paw:ringmod": {"depth_pct": 80, "sync": True, "note": "1/16"},
    "paw:chop": {},
    "paw:filter": {},
    "paw:cabinet": {"source": "room", "predelay_ms": 12},
    "paw:media": {"wear_pct": 90, "dropouts_pct": 200, "seed": 5},
    "paw:vocoder": {"breath_pct": 30},
}


def voice(seconds=3.0):
    t = np.arange(int(S * seconds)) / S
    buzz = 2 * ((110 * t) % 1) - 1
    v = (0.2 * buzz * np.sin(np.pi * ((3 * t) % 1)) ** 2 + 0.02 * np.random.default_rng(1).standard_normal(len(t))).astype(np.float32)
    return np.stack([v, v], axis=1)


def song(kind, params, **stage):
    return {"bpm": 120, "tracks": {"T": {"fx": [dict({"fx": kind, "id": "x", "params": params}, **stage)]}}}


def export(s, x, start=0, frames=None, core=None):
    out, _ = core_host.render(s, {("track", "T"): x}, start, frames or len(x) - start, kinds=("post",), core=core)
    return out[("post", "T")]


class CreativeTools(unittest.TestCase):
    def test_every_tool_is_built_changes_the_sound_and_live_equals_the_export(self):
        x = voice()
        described = {t["kind"]: t for t in core_host.Core().describe()["tools"]}
        for kind, params in BUSY.items():
            with self.subTest(kind):
                self.assertEqual(described[kind]["status"], "ready")
                s = song(kind, params)
                measuring = core_host.Core()
                out = export(s, x, core=measuring)
                self.assertGreater(float(np.abs(out - x).max()), 0.01)
                live = core_host.Core()
                live.load(s)
                post = next(i for i, o in enumerate(live.layout["outputs"]) if o["kind"] == "post")
                if live.call("paw_needs_measuring"):
                    self.assertFalse(np.array_equal(live.process([x], 0, len(x), [post])[0], out), "without the stored values Live differs")
                    live.load_lanes(measuring.lanes())
                self.assertTrue(np.array_equal(live.process([x], 0, len(x), [post])[0], out))
                # The same place in the song again, after playing something else.
                self.assertTrue(np.array_equal(live.process([x], 0, len(x), [post])[0], out))

    def test_a_long_impulse_sounds_as_the_export_after_a_jump(self):
        rng = np.random.default_rng(2)
        impulse = (rng.standard_normal((2 * S, 2)) * np.exp(-3 * np.arange(2 * S) / S)[:, None] * 0.05).astype(np.float32)
        x = (0.2 * rng.standard_normal((8 * S, 2))).astype(np.float32)
        s = song("paw:cabinet", {}, file="h", auto_level=False)
        measuring, live = core_host.Core(), core_host.Core()
        measuring.sound("h", impulse)
        live.sound("h", impulse)
        out = export(s, x, core=measuring)
        live.load(s)
        post = next(i for i, o in enumerate(live.layout["outputs"]) if o["kind"] == "post")
        live.process([x], 0, 2 * S, [post])
        # Into the middle of a block and of the longest partition's cycle.
        jump = 3 * S + 77
        got = live.process([x], jump, len(x) - jump, [post])[0]
        heard = len(impulse) + 3 * 4096
        self.assertGreater(float(np.abs(out[jump + heard :] - x[jump + heard :]).max()), 0.01)
        self.assertTrue(np.array_equal(got[heard:], out[jump + heard :]))


class SongData(unittest.TestCase):
    """A stage's "file" and "notes_from" as the render and Live read them."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for name in ("current_branch", "current_commit"):
            mock = patch.object(project, name, return_value="test")
            mock.start()
            self.addCleanup(mock.stop)

    def midi(self, path, notes):
        """notes: (beat, beats, pitch)."""
        events = sorted([(int(b * 480), 1, p) for b, _n, p in notes] + [(int((b + n) * 480), 0, p) for b, n, p in notes])
        track, at = mido.MidiTrack(), 0
        for tick, on, pitch in events:
            track.append(mido.Message("note_on" if on else "note_off", note=pitch, velocity=100, time=tick - at))
            at = tick
        mid = mido.MidiFile(ticks_per_beat=480)
        mid.tracks.append(track)
        mid.save(str(path))

    def impulse(self, name, at, rate=44100):
        h = np.zeros(at + 100, np.float32)
        h[at] = 0.5
        sf.write(str(self.root / name), h, rate, subtype="FLOAT")

    def test_kept_levels_are_dropped_when_a_recording_or_a_note_track_changes(self):
        self.impulse("echo.wav", 2000, S)
        self.midi(self.root / "m.mid", [(0, 1, 57)])
        data = {"bpm": 120, "tracks": {
            "T": {"fx": [{"fx": "paw:vocoder", "id": "v", "notes_from": "M"}, {"fx": "paw:cabinet", "id": "c", "file": "echo.wav"}]},
            "M": {"kind": "midi", "source": "m.mid"}}}

        def kept_as():
            return daw._level_store(self.root, data, {"track": {"T": "T.wav"}})[1]

        first = kept_as()
        self.assertEqual(kept_as(), first)
        self.impulse("echo.wav", 3000, S)
        second = kept_as()
        self.assertNotEqual(second, first, "the same file name now holds another recording")
        self.midi(self.root / "m.mid", [(0, 1, 60)])
        self.assertNotEqual(kept_as(), second, "the note track now plays another note")

    def test_a_file_in_the_song_folder_is_the_cabinet(self):
        x = np.repeat((0.2 * np.random.default_rng(2).standard_normal(S)).astype(np.float32)[:, None], 2, axis=1)
        self.impulse("echo.wav", 4410)
        s = song("paw:cabinet", {}, file="echo.wav", auto_level=False)
        with self.assertRaisesRegex(ValueError, "there is no sound"):
            export(s, x)
        with native_tools.song_data(self.root):
            out = export(s, x)
        # 4410 samples at 44.1 kHz are 100 ms, converted to 48 kHz by the engine.
        late = np.zeros_like(x)
        late[4800:] = x[:-4800]
        # A 44.1 kHz recording holds nothing above 22.05 kHz, so only what is
        # below 20 kHz is compared.
        def below(y):
            spectrum = np.fft.rfft(y)
            spectrum[np.fft.rfftfreq(len(y), 1 / S) > 20000] = 0
            return np.fft.irfft(spectrum, len(y))

        heard, want = below(out[4800:, 0]), below(late[4800:, 0])
        self.assertGreater(np.corrcoef(heard, want)[0, 1], 0.999)
        self.assertLess(np.corrcoef(heard[2:], want[:-2])[0, 1], 0.5, "two samples late must fail")
        self.assertLess(abs(np.corrcoef(out[4800:, 0], x[4800:, 0])[0, 1]), 0.5, "the dry sound must not pass")
        with native_tools.song_data(self.root):
            for bad in ("none.wav", "../outside.wav"):
                with self.assertRaises(ValueError):
                    export(song("paw:cabinet", {}, file=bad), x)

    def test_notes_come_from_a_midi_track_and_its_clips(self):
        self.midi(self.root / "m.mid", [(0, 1, 57), (1, 1, 64)])
        data = {"bpm": 120, "tracks": {"M": {"kind": "midi", "source": "m.mid"}}}
        self.assertEqual(native_tools.track_notes(self.root, data, "M"), [[0.0, 1.0, 57, 100], [1.0, 1.0, 64, 100]])
        # A clip from half a second into the track, placed at bar 2.
        data["tracks"]["M"]["clips"] = [{"start_bar": 2, "trim_start_s": 0.5, "trim_end_s": 0.75}]
        self.assertEqual(native_tools.track_notes(self.root, data, "M"), [[8.0, 0.5, 64, 100]])
        with self.assertRaisesRegex(ValueError, "MIDI track"):
            native_tools.track_notes(self.root, data, "T")

    def test_the_render_plays_files_and_notes_and_makes_new_sound_when_they_change(self):
        d = self.root / "song"
        project.init_song(d, name="Creative", bpm=120.0, bars=2)
        sf.write(str(d / "stems/sing.wav"), voice(4.0), S, subtype="FLOAT")
        project.add_track(d, "sing", "stem", "stems/sing.wav")
        self.midi(d / "midi" / "tune.mid", [(0, 2, 57), (2, 2, 64)])
        project.add_track(d, "tune", "midi", "midi/tune.mid")
        data = project.load_song(d)
        data["master"]["ceiling_db"] = None
        data["tracks"]["tune"]["mute"] = True
        data["tracks"]["sing"]["fx"] = [{"fx": "paw:vocoder", "id": "v", "notes_from": "tune"}]
        project.save_song(d, data)

        def render(tag):
            receipt = daw.render_song(d, tag=tag, encode_flac=False, measure_loudness=False)
            return receipt, sf.read(d / "renders" / tag / "stems" / "sing.wav", dtype="float32", always_2d=True)[0]

        _, first = render("a")
        self.midi(d / "midi" / "tune.mid", [(0, 2, 60), (2, 2, 67)])
        with self.assertRaisesRegex(ValueError, "stale"):
            daw._export_files(d, "a")
        _, second = render("b")
        self.assertGreater(float(np.abs(first - second).max()), 0.01, "other notes, other sound")
        sf.write(str(d / "room.wav"), np.r_[0.5, np.zeros(999), 0.4].astype(np.float32), S, subtype="FLOAT")
        data["tracks"]["sing"]["fx"].append({"fx": "paw:cabinet", "id": "c", "file": "room.wav"})
        project.save_song(d, data)
        _, third = render("c")
        sf.write(str(d / "room.wav"), np.r_[0.5, np.zeros(999), -0.4].astype(np.float32), S, subtype="FLOAT")
        _, fourth = render("d")
        self.assertGreater(float(np.abs(third - fourth).max()), 0.01, "a changed recording is heard")

    def test_a_printed_vocoder_still_plays_the_notes_of_a_midi_track(self):
        d = self.root / "printed"
        project.init_song(d, name="Printed", bpm=90.0, bars=2)
        sf.write(str(d / "stems/sing.wav"), voice(4.0), S, subtype="FLOAT")
        project.add_track(d, "sing", "stem", "stems/sing.wav")
        self.midi(d / "midi" / "tune.mid", [(0, 2, 57), (2, 2, 64)])
        project.add_track(d, "tune", "midi", "midi/tune.mid")

        def render(tag, *after):
            data = project.load_song(d)
            data["master"]["ceiling_db"] = None
            data["tracks"]["tune"]["mute"] = True
            data["tracks"]["sing"]["fx"] = [{"fx": "paw:vocoder", "id": "v", "notes_from": "tune"}, *after]
            project.save_song(d, data)
            receipt = daw.render_song(d, tag=tag, encode_flac=False, measure_loudness=False)
            self.assertFalse(receipt.get("track_errors"), receipt.get("track_errors"))
            return sf.read(d / "renders" / tag / "stems" / "sing.wav", dtype="float32", always_2d=True)[0]

        native = render("native")
        # A plug-in behind the vocoder prints both into the stem; a gain of 0 dB changes no sound.
        printed = render("printed", {"fx": "Gain", "gain_db": 0.0})
        self.assertGreater(float(np.abs(native).max()), 0.01)
        np.testing.assert_allclose(printed, native, atol=1e-4)

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_the_browser_core_gets_the_same_samples(self):
        x = voice(1.0)
        self.impulse("echo.wav", 2000, S)
        self.midi(self.root / "m.mid", [(0, 1, 57)])
        data = {"bpm": 120, "tracks": {
            "T": {"fx": [{"fx": "paw:vocoder", "id": "v", "notes_from": "M", "auto_level": False},
                         {"fx": "paw:cabinet", "id": "c", "file": "echo.wav", "auto_level": False}]},
            "M": {"kind": "midi", "source": "m.mid"}}}
        with native_tools.song_data(self.root):
            want = export(data, x)
        full, sounds = native_tools.stage_data(self.root, data)
        shutil.copy(CLIENT / "core-host.js", self.root / "core-host.mjs")
        shutil.copy(CLIENT / "core-version.js", self.root / "core-version.js")
        (self.root / "song.json").write_text(json.dumps(full), encoding="utf-8")
        x.tofile(self.root / "x.f32")
        (self.root / "run.mjs").write_text("""
import { readFileSync, writeFileSync } from 'node:fs';
import { Core, BLOCK } from './core-host.mjs';
const [wasm, file, name] = process.argv.slice(2);
const floats = (path) => { const b = readFileSync(path); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
const core = new Core(readFileSync(wasm));
const layout = core.load(JSON.parse(readFileSync('song.json', 'utf8')), name ? [[name, floats(file)]] : []);
const x = floats('x.f32');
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
        name, path = next(iter(sounds.items()))
        subprocess.run(["node", "run.mjs", str(core_host.WASM), str(path), name], cwd=self.root, check=True)
        got = np.fromfile(self.root / "out.f32", dtype=np.float32).reshape(-1, 2)
        self.assertTrue(np.array_equal(got, want))
        failed = subprocess.run(["node", "run.mjs", str(core_host.WASM)], cwd=self.root, capture_output=True, text=True)
        self.assertIn("there is no sound", failed.stderr)


if __name__ == "__main__":
    unittest.main()
