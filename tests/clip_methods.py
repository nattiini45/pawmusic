"""Which method makes a clip's length and pitch: the mark a clip carries, what is
heard in its recording, the step that changes it, and what the export then plays.
"""
import copy
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import clip_audio
import clip_edit
import daw
import project

S = 48000
BAR = 2.0  # 120 bpm, 4/4


def chords(seconds):
    """Held triads that change every second, a little different left and right."""
    t = np.arange(int(seconds * S)) / S
    out = np.zeros((len(t), 2))
    for start, root in enumerate((48, 53, 55, 50, 48, 53)):
        on = (t >= start) & (t < start + 1)
        local = t[on] - start
        shape = np.minimum(1.0, local / 0.01) * np.exp(-0.6 * local)
        for note in (root, root + 4, root + 7, root + 12):
            hz = 440.0 * 2 ** ((note - 69) / 12)
            for side, detune in enumerate((0.999, 1.001)):
                out[on, side] += shape * sum(np.sin(2 * np.pi * hz * detune * k * local) / k ** 1.5 for k in range(1, 6))
    return (0.06 * out).astype(np.float32)


def drums(seconds):
    """A kick on every beat and a noise hit between them."""
    noise = np.random.default_rng(5).standard_normal(int(0.2 * S))
    t = np.arange(int(0.3 * S)) / S
    kick = np.sin(2 * np.pi * (50 * t + 80 * 0.03 * (1 - np.exp(-t / 0.03)))) * np.exp(-t / 0.08)
    hit = noise * np.exp(-np.arange(len(noise)) / S / 0.04)
    out = np.zeros(int(seconds * S))
    for beat in range(int(seconds * 2)):
        for at, sound, level in ((beat * 0.5, kick, 0.6), (beat * 0.5 + 0.25, hit, 0.15)):
            i = int(at * S)
            out[i:i + len(sound)] += level * sound[: len(out) - i]
    return np.stack([out, out], 1).astype(np.float32)


def voice(seconds):
    """One line with vibrato that moves from note to note."""
    t = np.arange(int(seconds * S)) / S
    notes = np.array([57, 60, 62, 59, 57, 64, 62, 60, 59, 57, 60, 62])
    midi = notes[np.minimum((t * 2).astype(int), len(notes) - 1)] + 0.4 * np.sin(2 * np.pi * 5.5 * t)
    phase = 2 * np.pi * np.cumsum(440.0 * 2 ** ((midi - 69) / 12)) / S
    x = sum(np.sin(k * phase) / k for k in range(1, 14))
    x = (0.18 * x * np.minimum(1.0, (t % 0.5) / 0.03)).astype(np.float32)
    return np.stack([x, x], 1)


class Songs(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)

    def song(self, audio, **extra):
        root = Path(self.temp.name) / f"song{len(list(Path(self.temp.name).iterdir()))}"
        project.init_song(root, bpm=120.0, bars=4)
        sf.write(root / "stems" / "take.wav", audio, S, subtype="FLOAT")
        project.add_track(root, "Loop", "stem", "stems/take.wav", **extra)
        return root

    def stem(self, root, bpm=120.0):
        song = project.load_song(root)
        bar = 4 * 60.0 / bpm
        return daw._render_raw_track(root, song["tracks"]["Loop"], bpm, bar, int(round(song["bars"] * bar * S)))

    def clip(self, root, index=0):
        return project.load_song(root)["tracks"]["Loop"]["clips"][index]

    def methods(self, root):
        return clip_edit.describe(root, "Loop")["methods"]

    def do(self, root, *ops):
        return clip_edit.edit(root, "Loop", list(ops))


def stretch(factor, clip="c1"):
    return {"op": "stretch", "clip": clip, "factor": factor}


def method(name, clip="c1"):
    return {"op": "method", "clip": clip, "method": name}


class Choice(Songs):
    def test_a_first_stretch_takes_the_method_that_suits_the_recording(self):
        for audio, want in ((chords(6.0), "chords"), (drums(6.0), "drums"), (voice(6.0), "voice")):
            root = self.song(audio)
            self.assertIsNone(self.methods(root)["c1"]["plays"])
            self.do(root, stretch(1.2))
            self.assertEqual(self.clip(root)["heard"], want)
            self.assertEqual(self.methods(root)["c1"], {"chosen": "auto", "plays": want, "kept": False})

    def test_a_first_transpose_and_a_pitch_line_count_like_a_stretch(self):
        for op in ({"op": "tune", "clip": "c1", "transpose": 2}, {"op": "pitch_line", "clip": "c1", "points": [[0.0, 2.0]]}):
            root = self.song(chords(4.0))
            self.do(root, op)
            self.assertEqual(self.methods(root)["c1"]["plays"], "chords")

    def test_an_edit_that_keeps_length_and_pitch_leaves_no_mark(self):
        root = self.song(chords(4.0))
        self.do(root, {"op": "set", "clip": "c1", "gain_db": -3.0})
        self.assertNotIn("sound", self.clip(root))

    def test_a_marked_clip_is_saved_as_a_format_an_older_copy_refuses(self):
        root = self.song(chords(4.0))
        format_of = lambda: project.load_song(root)["schema_version"]
        # A new song's own ceiling is itself a reason for the newer format.
        song = project.load_song(root)
        song["master"]["ceiling_db"] = None
        project.save_song(root, song)
        self.do(root, {"op": "set", "clip": "c1", "gain_db": -3.0})
        self.assertLess(format_of(), project.NEWER_SCHEMA_VERSION)
        self.do(root, stretch(1.2))
        self.assertEqual(format_of(), project.NEWER_SCHEMA_VERSION)
        self.assertEqual(project.unknown_content(project.load_song(root)), [])

    def test_a_clip_stretched_before_keeps_its_sound_until_a_method_is_picked(self):
        root = self.song(chords(4.0))
        song = project.load_song(root)
        song["tracks"]["Loop"]["clips"] = [{"id": "c1", "start_bar": 0.0, "stretch": 1.2, "edit": 1}]
        project.save_song(root, song)
        kept = self.stem(root)
        self.assertEqual(self.methods(root)["c1"], {"chosen": "auto", "plays": "voice", "kept": True})
        self.do(root, stretch(1.3))
        self.assertNotIn("sound", self.clip(root), "changing the amount keeps the sound it had")
        self.do(root, stretch(1.2))
        self.assertTrue(np.array_equal(self.stem(root), kept))
        self.do(root, method("auto"))
        self.assertEqual(self.methods(root)["c1"], {"chosen": "auto", "plays": "chords", "kept": False})
        self.assertGreater(float(np.abs(self.stem(root) - kept).max()), 0.01)
        self.do(root, method("voice"))
        self.assertTrue(np.array_equal(self.stem(root), kept), "'voice' is the pass it had")

    def test_a_trim_or_a_split_does_not_change_what_was_heard(self):
        root = self.song(np.concatenate([chords(4.0), drums(4.0)]))
        self.do(root, stretch(1.1))
        heard = self.clip(root)["heard"]
        self.do(root, {"op": "set", "clip": "c1", "trim_start_s": 4.0})
        self.assertEqual(self.clip(root)["heard"], heard)

    def test_a_split_of_a_transposed_clip_sounds_as_before(self):
        root = self.song(chords(4.0))
        self.do(root, {"op": "tune", "clip": "c1", "transpose": 3})
        before = self.stem(root)
        self.do(root, {"op": "split", "clip": "c1", "at_s": 1.7})
        self.assertTrue(np.array_equal(self.stem(root), before))
        self.assertEqual([m["plays"] for m in self.methods(root).values()], ["chords", "chords"])

    def test_reset_takes_the_mark_away(self):
        root = self.song(chords(4.0))
        self.do(root, method("smooth"), stretch(1.2))
        self.do(root, {"op": "reset", "clip": "c1"})
        self.assertFalse(set(self.clip(root)) & {"method", "heard", "sound", "stretch"})

    def test_a_method_that_cannot_do_the_edit_is_refused(self):
        root = self.song(voice(4.0))
        with self.assertRaisesRegex(ValueError, "'method' is one of"):
            self.do(root, method("best"))
        with self.assertRaisesRegex(ValueError, "need the method 'voice'"):
            self.do(root, method("chords"), {"op": "tune", "clip": "c1", "amount": 1.0})
        self.do(root, {"op": "tune", "clip": "c1", "amount": 1.0}, stretch(1.1))
        self.assertEqual(self.methods(root)["c1"]["plays"], "voice")

    def test_each_method_gives_its_own_sound(self):
        root = self.song(chords(4.0))
        self.do(root, stretch(1.25))
        made = {}
        for name in clip_audio.METHODS[1:]:
            self.do(root, method(name))
            made[name] = self.stem(root)
        for a in made:
            for b in made:
                if a < b:
                    self.assertGreater(float(np.abs(made[a] - made[b]).max()), 1e-3, (a, b))


class Sound(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = clip_audio.ClipCore()

    def clips(self, name, **edits):
        return dict(edits, sound=clip_audio.CLIP_SOUND, method=name)

    def test_length_is_exact_and_apart_from_pitch(self):
        x = chords(3.0)
        for name in ("chords", "smooth", "waveform", "drums"):
            for factor, semis in ((1.3, 0), (0.7, 0), (1.0, 4), (1.2, -5)):
                out = self.engine.voice(self.clips(name, stretch=factor, tune={"transpose": semis}), 0.0, x)
                self.assertEqual(len(out), int(round(len(x) * factor)), (name, factor, semis))
                self.assertTrue(np.isfinite(out).all())

    def test_a_part_made_on_its_own_is_that_part_of_the_whole(self):
        x = np.concatenate([chords(6.0), drums(6.0)])
        for name in ("chords", "smooth", "waveform", "drums"):
            clip = self.clips(name, stretch=1.15, tune={"transpose": 2})
            whole = self.engine.voice(clip, 0.0, x)
            for first, count in ((0, 4800), (333333, 24000), (len(whole) - 777, 777)):
                part = self.engine.voice_range(clip, 0.0, x, first, count)
                self.assertTrue(np.array_equal(part, whole[first:first + count]), (name, first))

    def test_a_silent_side_stays_silent(self):
        x = chords(3.0)
        x[:, 1] = 0.0
        for name in ("chords", "smooth", "waveform", "drums"):
            out = self.engine.voice(self.clips(name, stretch=1.2, tune={"transpose": 3}), 0.0, x)
            self.assertLess(float(np.abs(out[:, 1]).max()), 1e-6, name)
            self.assertGreater(float(np.abs(out[:, 0]).max()), 0.05, name)

    def test_no_change_is_the_recording(self):
        x = drums(2.0)
        for name in clip_audio.METHODS:
            self.assertTrue(np.array_equal(self.engine.voice(self.clips(name), 0.0, x), x), name)

    def test_a_transposed_mix_keeps_the_pitch_of_what_hits(self):
        # Short bursts of noise between 2 and 3 kHz over a held chord far below them.
        noise = np.random.default_rng(9).standard_normal(2400)
        spectrum = np.fft.rfft(noise)
        hz = np.fft.rfftfreq(len(noise), 1 / S)
        spectrum[(hz < 2000) | (hz > 3000)] = 0
        burst = (0.5 * np.fft.irfft(spectrum) * np.exp(-np.arange(2400) / S / 0.008)).astype(np.float32)
        x = 0.3 * chords(4.0)
        for at in range(S // 4, len(x) - S // 4, S // 2):
            x[at:at + 2400] += burst[:, None]

        def centre(y):
            spectrum = np.abs(np.fft.rfft(y[:, 0])) ** 2
            hz = np.fft.rfftfreq(len(y), 1 / S)
            band = (hz > 1500) & (hz < 5000)
            return float((hz[band] * spectrum[band]).sum() / spectrum[band].sum())

        out = self.engine.voice(self.clips("chords", tune={"transpose": 5}), 0.0, x)
        moved = self.engine.voice(self.clips("smooth", tune={"transpose": 5}), 0.0, x)
        self.assertAlmostEqual(centre(out), centre(x), delta=150.0)
        # The planted fake: a method that moves everything does move the bursts.
        self.assertGreater(centre(moved) - centre(x), 500.0)


    def test_a_longer_drum_clip_brings_no_hit_forward(self):
        # A kick, then a noise burst, each gone before the next starts 0.5 s later.
        noise = np.random.default_rng(4).standard_normal(int(0.3 * S))
        t = np.arange(int(0.3 * S)) / S
        kick = 0.7 * np.sin(2 * np.pi * (50 * t + 8 * (1 - np.exp(-30 * t)))) * np.exp(-14 * t)
        x = np.zeros(int(4.1 * S))
        for i in range(8):
            i0 = int((0.1 + 0.5 * i) * S)
            x[i0:i0 + len(t)] += kick if i % 2 == 0 else 0.5 * noise * np.exp(-22 * t)
        x = np.stack([x, x], 1).astype(np.float32)
        for factor in (1.05, 1.25, 1.5):
            out = self.engine.voice(self.clips("drums", stretch=factor), 0.0, x)[:, 0]
            for i in range(1, 8):
                at = int((0.1 + 0.5 * i) * factor * S)
                self.assertLess(float(np.abs(out[at - int(0.04 * S):at - int(0.006 * S)]).max()), 1e-3, (factor, i))
                self.assertGreater(float(np.abs(out[at:at + int(0.02 * S)]).max()), 0.2, (factor, i))


    def test_a_trim_leaves_a_pitch_line_where_it_was(self):
        x = chords(4.0)[2 * S:3 * S]
        for name in ("chords", "smooth", "waveform", "drums"):
            # The line rises from 2 s before the piece to 2 s after its start: +6 to +9 over the piece.
            drawn = self.engine.voice(self.clips(name, pitch_line=[[0.0, 0.0], [4.0, 12.0]]), 2.0, x)
            inside = self.engine.voice(self.clips(name, pitch_line=[[2.0, 6.0], [3.0, 9.0]]), 2.0, x)
            self.assertTrue(np.array_equal(drawn, inside), name)


class BeatLock(Songs):
    def locked(self, clips):
        root = self.song(chords(4.0), clips=clips)
        song = project.load_song(root)
        song["tracks"]["Loop"].update(timebase="beats", source_bpm=100.0)
        project.save_song(root, song)
        return root

    def part(self, root):
        part = clip_edit.parts(root, "Loop")["parts"][0]
        audio, _ = sf.read(str(root / ".paw_cache" / "clips" / part["file"]), dtype="float32", always_2d=True)
        return part, audio

    def test_a_switched_clip_is_stretched_and_beat_locked_in_one_pass(self):
        root = self.locked([{"start_bar": 0.0, "id": "c1"}])
        self.do(root, stretch(1.2))
        part, audio = self.part(root)
        self.assertAlmostEqual(len(audio), 4.0 * S * 1.2 * 100 / 120, delta=2)
        clip = dict(self.clip(root))
        engine = clip_audio.ClipCore()
        x, _ = sf.read(str(root / "stems" / "take.wav"), dtype="float32", always_2d=True)
        one = engine.voice(clip, 0.0, x, part["warp"])
        self.assertTrue(np.array_equal(audio, one))

    def test_a_split_of_a_beat_locked_clip_sounds_as_before(self):
        for name in ("chords", "waveform", "drums"):
            root = self.locked([{"start_bar": 0.0, "id": "c1"}])
            self.do(root, method(name), {"op": "tune", "clip": "c1", "transpose": 2})
            before = self.stem(root)
            self.do(root, {"op": "split", "clip": "c1", "at_s": 1.7})
            self.assertEqual(float(np.abs(self.stem(root) - before).max()), 0.0, name)

    def test_a_clip_that_kept_its_sound_is_beat_locked_as_before(self):
        root = self.locked([{"start_bar": 0.0, "id": "c1", "stretch": 1.2, "edit": 1}])
        _part, audio = self.part(root)
        engine = clip_audio.ClipCore()
        x, _ = sf.read(str(root / "stems" / "take.wav"), dtype="float32", always_2d=True)
        clip_timing = daw._clip_timing(project.load_song(root)["tracks"]["Loop"], 120.0)
        want, _ = clip_audio._warped(engine.voice(self.clip(root), 0.0, x), self.clip(root), BAR, clip_timing)
        self.assertTrue(np.array_equal(audio, want))


class Playhead(Songs):
    """A long clip's new print is not waited for: Live gets the part at the playhead."""

    def read(self, root, part):
        audio, _ = sf.read(str(root / ".paw_cache" / "clips" / part["file"]), dtype="float32", always_2d=True)
        return audio

    def test_the_part_at_the_playhead_comes_first_and_is_that_part_of_the_print(self):
        root = self.song(np.tile(chords(6.0), (7, 1)))
        self.do(root, stretch(1.1))
        first = clip_edit.parts(root, "Loop", wait=False, at_s=25.0)
        part = first["parts"][0]
        self.assertEqual((first["printing"], part["printing"]), (["c1"], True))
        self.assertEqual(part["window"], {"first": 24 * S, "frames": 20 * S})
        heard = self.read(root, part)
        self.assertEqual(clip_edit.unprinted(root, "Loop"), [], "nothing else waits for a long print")
        self.assertEqual(clip_edit.unprinted(root, "Loop", long=True), ["c1"])
        self.assertEqual(clip_edit.print_repairs(root, "Loop", long=True), ["c1"])
        whole = clip_edit.parts(root, "Loop", wait=False, at_s=25.0)
        self.assertEqual(whole["printing"], [])
        full = whole["parts"][0]
        self.assertNotIn("window", full)
        self.assertEqual(full["frames"], part["frames"])
        inside = slice(480, len(heard) - 480)
        self.assertTrue(np.array_equal(heard[inside], self.read(root, full)[24 * S:44 * S][inside]))
        self.assertEqual(clip_edit.unprinted(root, "Loop", long=True), [])

    def test_a_short_clip_is_printed_whole_at_once(self):
        root = self.song(chords(6.0))
        self.do(root, stretch(1.1))
        out = clip_edit.parts(root, "Loop", wait=False, at_s=2.0)
        self.assertEqual(out["printing"], [])
        self.assertNotIn("window", out["parts"][0])


if __name__ == "__main__":
    unittest.main()
