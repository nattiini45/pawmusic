"""Clip editing through the song: what a step writes, what the export then plays,
and that the recording is never touched. Every check also runs once on a planted
fake that must fail it.
"""
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import clip_analysis
import clip_audio
import clip_analysis
import clip_edit
import words
import daw
import project

S = 48000
BAR = 2.0  # 120 bpm, 4/4


def tone(seconds, hz=220.0, level=0.25):
    t = np.arange(int(seconds * S)) / S
    x = (level * np.sin(2 * np.pi * hz * t)).astype(np.float32)
    return np.stack([x, x], 1)


def sung(seconds, midi):
    """A buzzy vowel-like tone whose pitch is known."""
    t = np.arange(int(seconds * S)) / S
    hz = 440.0 * 2 ** ((midi - 69) / 12)
    x = sum(np.sin(2 * np.pi * hz * k * t) / k for k in range(1, 12))
    env = np.minimum(1.0, np.minimum(t / 0.02, (seconds - t) / 0.02))
    x = (0.2 * x * env).astype(np.float32)
    return np.stack([x, x], 1)


class Songs(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)

    def song(self, audio, bars=4, **extra):
        root = Path(self.temp.name) / f"song{len(list(Path(self.temp.name).iterdir()))}"
        project.init_song(root, bpm=120.0, bars=bars)
        sf.write(root / "stems" / "take.wav", audio, S, subtype="FLOAT")
        project.add_track(root, "Vocal", "stem", "stems/take.wav", **extra)
        return root

    def stem(self, root):
        """The track's stem as the export writes it, before its fader."""
        song = project.load_song(root)
        track = song["tracks"]["Vocal"]
        frames = int(round(song["bars"] * BAR * S))
        return daw._render_raw_track(root, track, 120.0, BAR, frames)


class Placing(Songs):
    def test_an_edited_clip_without_changes_plays_the_recording_as_before(self):
        x = tone(3.0)
        clips = [{"start_bar": 0.25, "trim_start_s": 0.1, "trim_end_s": 2.6}]
        before = daw._place_clips(x, clips, BAR, 4 * S)
        after = daw._place_clips(x, [dict(clips[0], edit=1)], BAR, 4 * S)
        self.assertTrue(np.array_equal(before, after))
        # The planted fake: a gain too small to hear is still a change.
        moved = daw._place_clips(x, [dict(clips[0], edit=1, gain_db=0.01)], BAR, 4 * S)
        self.assertFalse(np.array_equal(before, moved))

    def test_gain_and_fades_match_the_old_render_within_a_millionth(self):
        x = tone(3.0)
        clip = {"start_bar": 0.25, "gain_db": -3.0, "fade_in_s": 0.2, "fade_out_s": 0.4}
        before = daw._place_clips(x, [clip], BAR, 4 * S)
        after = daw._place_clips(x, [dict(clip, edit=1)], BAR, 4 * S)
        self.assertLess(float(np.abs(before - after).max()), 1e-6)

    def check_equal_power(self, out, start, length, plain):
        for t in (0.25, 0.5, 0.75):
            i = start + int(t * (length - 1))
            want = float(np.sin(0.5 * np.pi * t))
            got = float(np.abs(out[i - 120:i + 120]).max() / np.abs(plain[i - 120:i + 120]).max())
            self.assertAlmostEqual(got, want, delta=0.02)

    def test_an_equal_power_fade_is_not_a_linear_one(self):
        x = tone(2.0)
        plain = daw._place_clips(x, [{"start_bar": 0, "edit": 1}], BAR, 2 * S)
        fade = {"start_bar": 0, "fade_in_s": 1.0}
        self.check_equal_power(daw._place_clips(x, [dict(fade, fade_in_shape="equal_power")], BAR, 2 * S), 0, S, plain)
        with self.assertRaises(AssertionError):
            self.check_equal_power(daw._place_clips(x, [dict(fade, fade_in_shape="linear")], BAR, 2 * S), 0, S, plain)

    def test_the_level_line_is_heard_where_it_is_drawn(self):
        x = tone(3.0)
        plain = daw._place_clips(x, [{"start_bar": 0.5, "edit": 1}], BAR, 5 * S)
        # Times are of the recording: it starts one second into the song.
        out = daw._place_clips(x, [{"start_bar": 0.5, "trim_start_s": 0.5, "level": [[1.0, 0.0], [1.5, -20.0]]}], BAR, 5 * S)
        base = daw._place_clips(x, [{"start_bar": 0.5, "trim_start_s": 0.5, "edit": 1}], BAR, 5 * S)
        for second, db in ((0.25, 0.0), (0.75, -10.0), (1.5, -20.0)):
            i = S + int(second * S)
            got = 20 * np.log10(np.abs(out[i - 120:i + 120]).max() / np.abs(base[i - 120:i + 120]).max())
            self.assertAlmostEqual(float(got), db, delta=0.3)
        self.assertEqual(float(np.abs(out[:S]).max()), 0.0)
        self.assertEqual(float(np.abs(plain[:S]).max()), 0.0)

    def test_a_crossfade_of_one_take_with_itself_keeps_its_level(self):
        x = tone(4.0)
        root = self.song(x)
        clip_edit.edit(root, "Vocal", [{"op": "split", "clip": "c1", "at_s": 2.0}])
        clip_edit.edit(root, "Vocal", [{"op": "crossfade", "clip": "c1", "with": "c2", "seconds": 0.5}])
        out = self.stem(root)
        clips = project.load_song(root)["tracks"]["Vocal"]["clips"]
        self.assertAlmostEqual(clips[1]["trim_start_s"], 1.5)
        self.assertLess(float(np.abs(out[:len(x)] - x).max()), 1e-6)
        # The planted fake: without the fades the overlap is twice as loud.
        loud = [{k: v for k, v in c.items() if not k.startswith("fade")} for c in clips]
        self.assertGreater(float(np.abs(daw._place_clips(x, loud, BAR, len(x)) - x).max()), 0.2)


class Editing(Songs):
    def test_a_split_is_not_heard(self):
        root = self.song(tone(3.0))
        clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c1", "fade_in_s": 0.3, "fade_out_s": 0.4, "gain_db": -3},
                                       {"op": "level", "clip": "c1", "points": [[0.5, 0], [1.5, -6], [2.0, 0]]}])
        whole = self.stem(root)
        for at in (1.2345, 0.5):
            clip_edit.edit(root, "Vocal", [{"op": "split", "clip": "c1", "at_s": at}])
        self.assertTrue(np.array_equal(self.stem(root), whole))
        # Through a fade the halves would not sound as before, so that is refused.
        for clip, at in (("c1", 0.2), ("c2", 2.8)):
            with self.assertRaisesRegex(ValueError, "outside the fades"):
                clip_edit.edit(root, "Vocal", [{"op": "split", "clip": clip, "at_s": at}])

    def test_a_split_at_half_the_tempo_is_not_heard(self):
        # Every second sample lands between two here, so the last digit of a warp anchor picks where a slice goes.
        noise = (np.random.default_rng(3).standard_normal((3 * S, 2)) * 0.3).astype(np.float32)
        for trim in (0.3, 0.466, 0.7001):
            for mode in ("slices", "stretch"):
                root = self.song(noise, timebase="beats", source_bpm=60.0, warp_mode=mode)
                song = project.load_song(root)
                song["tracks"]["Vocal"]["clips"] = [{"start_bar": 0.5, "trim_start_s": trim}]
                project.save_song(root, song)
                whole = self.stem(root)
                for clip, at in (("c1", 1.7), ("c1", 1.2345)):
                    clip_edit.edit(root, "Vocal", [{"op": "split", "clip": clip, "at_s": at}])
                    self.assertTrue(np.array_equal(self.stem(root), whole), f"{mode}, trim {trim}, cut at {at} s")

    def printed_song(self, ops, **track):
        """Two sung notes with `ops` on the one clip."""
        gap = np.zeros((int(0.1 * S), 2), np.float32)
        root = self.song(np.concatenate([sung(1.2, 57.3), gap, sung(1.2, 60.4)]), **track)
        clip_edit.edit(root, "Vocal", ops)
        return root

    def test_a_split_of_a_printed_voice_is_not_heard(self):
        words = [{"a": 0.1, "b": 0.45, "text": "one"}, {"a": 0.6, "b": 1.1, "text": "two"}, {"a": 1.7, "b": 2.2, "text": "three"}]
        locked = {"timebase": "beats", "source_bpm": 100}
        for name, ops, *track in (
            ("beat-locked", [{"op": "set", "clip": "c1", "gain_db": -1}], locked),
            ("beat-locked correction", [{"op": "tune", "clip": "c1", "amount": 1.0, "speed_ms": 0, "key": "C", "scale": "chromatic"}], locked),
            ("correction", [{"op": "tune", "clip": "c1", "amount": 1.0, "speed_ms": 0, "key": "C", "scale": "chromatic"}]),
            ("harmony", [{"op": "harmony", "clip": "c1", "add": {"steps": 2, "delay_ms": 30, "level_db": -3}}]),
            ("pitch line", [{"op": "pitch_line", "clip": "c1", "points": [[0.0, 0.0], [2.4, 3.0]]}]),
            ("word effects", [{"op": "words", "clip": "c1", "words": words}]
             + [{"op": "word", "clip": "c1", "index": i, "set": {"fx": fx}} for i, fx in enumerate(({"reverse": 0.6, "reverb": 0.5}, {"harmony": 2, "drive": 1.0}, {"echo": 0.8, "pitch": 3}))]),
        ):
            with self.subTest(name):
                root = self.printed_song(ops, **(track[0] if track else {}))
                # Between two samples, where rounding could put the right half one late.
                clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c1", "start_bar": 100.4 / (BAR * S)}])
                whole = self.stem(root)
                # Echo and reverb of the first word ring past the first cut.
                for clip, at in (("c1", 1.25), ("c1", 0.5)) if name == "word effects" else (("c1", 1.2345), ("c1", 0.61)):
                    clip_edit.edit(root, "Vocal", [{"op": "split", "clip": clip, "at_s": at + 0.4 / S}])
                    worst = np.abs(self.stem(root) - whole).max(axis=1)
                    # A word's tail crossing the cut is added by the track: one float step.
                    allowed = 2.0 ** -23 if name == "word effects" else 0.0
                    self.assertLessEqual(float(worst.max()), allowed, f"{name}, cut at {at} s: worst at {np.argmax(worst) / S:.4f} s")
                # A half taken away and brought back sounds as before.
                home = next(c["start_bar"] for c in clip_edit.describe(root, "Vocal")["clips"] if c["id"] == "c2")
                clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c2", "start_bar": home + 2.0}])
                self.assertFalse(np.array_equal(self.stem(root), whole))
                clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c2", "start_bar": home}])
                self.assertLessEqual(float(np.abs(self.stem(root) - whole).max()), allowed)

    def test_a_note_edit_on_one_half_changes_only_that_note(self):
        root = self.printed_song([{"op": "tune", "clip": "c1", "amount": 1.0, "speed_ms": 0, "key": "C", "scale": "chromatic"}])
        clip_edit.edit(root, "Vocal", [{"op": "split", "clip": "c1", "at_s": 0.61}])
        whole = self.stem(root)
        seen = clip_edit.describe(root, "Vocal", notes=True, curves=True)["sung"]
        # Each half shows what is sung in it, the cut note in both.
        self.assertEqual([len(seen[c]["notes"]) for c in ("c1", "c2")], [1, 2])
        for clip in ("c1", "c2"):
            self.assertEqual(len(seen[clip]["sings"]["notes"]), len(seen[clip]["notes"]))
        self.assertAlmostEqual(seen["c2"]["from_s"], 0.61, delta=0.006)
        clip_edit.edit(root, "Vocal", [{"op": "note", "clip": "c2", "note": 1, "to": 64}])
        after = self.stem(root)
        note = seen["c2"]["notes"][1]
        before = int((note["a"] - 0.05) * S)
        self.assertLess(float(np.abs(after[:before] - whole[:before]).max()), 3e-5)
        self.assertGreater(float(np.abs(after - whole).max()), 0.05)

    def test_a_split_through_an_effect_on_a_word_is_refused(self):
        root = self.printed_song([{"op": "words", "clip": "c1", "words": [{"a": 0.3, "b": 0.8, "text": "one"}, {"a": 2.0, "b": 2.3, "text": "two"}]},
                                  {"op": "word", "clip": "c1", "index": 0, "set": {"fx": {"echo": 0.5}}},
                                  {"op": "word", "clip": "c1", "index": 1, "set": {"fx": {"reverse": 0.5}}}])
        # Inside the first word; then where the second word's reverse reverb swells in.
        for at in (0.5, 1.0):
            with self.assertRaisesRegex(ValueError, "effect on"):
                clip_edit.edit(root, "Vocal", [{"op": "split", "clip": "c1", "at_s": at}])

    def test_a_beat_locked_half_takes_a_word_effect_after_the_split(self):
        words = [{"a": 0.1, "b": 0.45, "text": "one"}, {"a": 1.7, "b": 2.2, "text": "two"}]
        root = self.printed_song([{"op": "words", "clip": "c1", "words": words}], timebase="beats", source_bpm=100)
        clip_edit.edit(root, "Vocal", [{"op": "split", "clip": "c1", "at_s": 1.25}])
        whole = self.stem(root)
        clip_edit.edit(root, "Vocal", [{"op": "word", "clip": "c2", "index": 1, "set": {"fx": {"harmony": 2}}}])
        after = self.stem(root)
        # The word starts at 1.7 s of a take recorded at 100 bpm, in a song at 120.
        word = int(1.7 * 100 / 120 * S)
        self.assertTrue(np.array_equal(after[:word - int(0.02 * S)], whole[:word - int(0.02 * S)]))
        changed = np.flatnonzero(np.abs(after - whole).max(axis=1) > 0.01)
        self.assertAlmostEqual(changed[0] / S, word / S, delta=0.03)
        # Before the split the warp would have to be undone to cut the tail, so it is refused.
        with self.assertRaisesRegex(ValueError, "beat-locked"):
            clip_edit.edit(root, "Vocal", [{"op": "split", "clip": "c2", "at_s": 1.5}])

    def test_one_call_is_one_undo_and_the_recording_stays(self):
        root = self.song(tone(3.0))
        take = hashlib.sha256((root / "stems" / "take.wav").read_bytes()).hexdigest()
        before = (root / "song.json").read_bytes()
        first = self.stem(root)
        clip_edit.edit(root, "Vocal", [
            {"op": "set", "clip": "c1", "gain_db": -6, "fade_out_s": 0.5},
            {"op": "level", "clip": "c1", "points": [[0.5, 0.0], [1.0, -12.0]]},
        ])
        self.assertFalse(np.array_equal(first, self.stem(root)))
        project.undo(root)
        self.assertEqual((root / "song.json").read_bytes(), before)
        self.assertTrue(np.array_equal(first, self.stem(root)))
        project.redo(root)
        self.assertNotEqual((root / "song.json").read_bytes(), before)
        self.assertEqual(hashlib.sha256((root / "stems" / "take.wav").read_bytes()).hexdigest(), take)

    def test_a_locked_track_and_a_stale_read_are_refused(self):
        root = self.song(tone(2.0))
        seen = clip_edit.describe(root, "Vocal")["base"]
        clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c1", "gain_db": -3}], base=seen)
        with self.assertRaisesRegex(ValueError, "changed since"):
            clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c1", "gain_db": -9}], base=seen)
        project.lock_track(root, "Vocal")
        locked = (root / "song.json").read_bytes()
        with self.assertRaises(PermissionError):
            clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c1", "gain_db": -9}])
        self.assertEqual((root / "song.json").read_bytes(), locked)

    def test_a_bad_step_saves_nothing_of_the_call(self):
        root = self.song(tone(2.0))
        before = (root / "song.json").read_bytes()
        for bad in ({"op": "set", "clip": "c1", "gain_db": 99}, {"op": "tune", "clip": "c1", "scale": "bogus"},
                    {"op": "stretch", "clip": "c1", "factor": 3}, {"op": "nothing"}, {"op": "set", "clip": "c9", "gain_db": 0}):
            with self.assertRaises(ValueError):
                clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c1", "gain_db": -3}, bad])
        self.assertEqual((root / "song.json").read_bytes(), before)

    def test_the_level_line_is_copied_to_another_clip(self):
        root = self.song(tone(4.0))
        clip_edit.edit(root, "Vocal", [{"op": "split", "clip": "c1", "at_s": 2.0},
                                       {"op": "level", "clip": "c1", "points": [[0.5, -2.0], [1.0, -8.0]]},
                                       {"op": "copy_level", "clip": "c2", "from": "c1"}])
        clips = project.load_song(root)["tracks"]["Vocal"]["clips"]
        self.assertEqual(clips[1]["level"], [[2.5, -2.0], [3.0, -8.0]])


def heard(x, from_s, to_s):
    """The pitch of a stretch of audio as a MIDI number."""
    found = clip_audio.ClipCore().analyze(x[int(from_s * S):int(to_s * S)])
    return float(np.nanmedian(np.array([np.nan if v is None else v for v in found["midi"]])))


class Versions(Songs):
    def test_a_snapshot_keeps_the_clips_and_restoring_it_brings_their_sound_back(self):
        root = self.song(tone(2.0))
        clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c1", "gain_db": -6.0, "fade_in_s": 0.5}])
        kept = project.snapshot(root, "Quiet with a fade")
        kept_sound = self.stem(root)
        kept_clips = clip_edit.describe(root, "Vocal")["clips"]
        clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c1", "gain_db": 0.0}])
        project.snapshot(root, "Loud again")
        # The planted fake: before restoring, the sound is not the kept one.
        self.assertFalse(np.array_equal(self.stem(root), kept_sound))
        project.restore_snapshot(root, kept)
        self.assertEqual(clip_edit.describe(root, "Vocal")["clips"], kept_clips)
        self.assertTrue(np.array_equal(self.stem(root), kept_sound))


class Notes(Songs):
    def phrase(self):
        gap = np.zeros((int(0.1 * S), 2), np.float32)
        return np.concatenate([sung(0.5, 57.3), gap, sung(0.5, 60.0), gap, sung(0.5, 63.6)])

    def test_the_notes_are_found_in_seconds_of_the_recording(self):
        root = self.song(self.phrase())
        clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c1", "trim_start_s": 0.6}])
        found = clip_edit.describe(root, "Vocal", notes=True)["sung"]["c1"]
        self.assertEqual([round(n["pitch"], 1) for n in found["notes"]], [60.0, 63.6])
        self.assertAlmostEqual(found["notes"][1]["a"], 1.2, delta=0.03)

    def test_correction_and_a_moved_note_reach_the_export(self):
        root = self.song(self.phrase())
        clip_edit.edit(root, "Vocal", [{"op": "tune", "clip": "c1", "amount": 1.0, "speed_ms": 0, "scale": "chromatic"},
                                       {"op": "note", "clip": "c1", "note": 1, "to": 62}])
        out = self.stem(root)
        for (a, b), want in zip(((0.1, 0.4), (0.7, 1.0), (1.3, 1.6)), (57.0, 62.0, 64.0)):
            self.assertAlmostEqual(heard(out, a, b), want, delta=0.06)
        # The planted fake: the render before the edit sings the old notes.
        self.assertGreater(abs(heard(self.phrase(), 0.7, 1.0) - 62.0), 1.0)

    def test_each_named_starting_point_sets_its_knobs_is_heard_and_is_one_undo(self):
        sung_as = {}
        for start, named in clip_edit.CORRECTION_STARTS.items():
            root = self.song(self.phrase())
            before = project.load_song(root)["tracks"]["Vocal"]
            clip_edit.edit(root, "Vocal", [{"op": "tune", "clip": "c1", "scale": "chromatic", "start": start}])
            clip = clip_edit.describe(root, "Vocal")["clips"][0]
            for knob, value in named["set"].items():
                self.assertEqual(clip["tune"][knob], value, f"{start} {knob}")
            sung_as[start] = self.stem(root)
            project.undo(root)
            self.assertEqual(project.load_song(root)["tracks"]["Vocal"], before)
        for first, second in (("hard", "firm"), ("firm", "gentle"), ("hard", "gentle")):
            worst = np.abs(sung_as[first] - sung_as[second]).max()
            self.assertGreater(float(worst), 0.02, f"{first} and {second}")
        self.assertEqual(list(clip_edit.describe(root, "Vocal")["correction_starts"]), ["hard", "firm", "gentle"])
        with self.assertRaisesRegex(ValueError, "start is one of"):
            clip_edit.edit(root, "Vocal", [{"op": "tune", "clip": "c1", "start": "wild"}])

    def test_the_curves_show_the_notes_as_they_are_now_sung(self):
        root = self.song(self.phrase())
        plain = clip_edit.describe(root, "Vocal", notes=True)["sung"]["c1"]
        self.assertNotIn("midi", plain)
        clip_edit.edit(root, "Vocal", [{"op": "note", "clip": "c1", "note": 1, "to": 62}])
        sings = clip_edit.describe(root, "Vocal", curves=True)["sung"]["c1"]["sings"]
        self.assertEqual([round(n["pitch"], 1) for n in sings["notes"]], [57.3, 62.0, 63.6])

        def middle(values):
            return float(np.median([v for t, v in zip(sings["t"], values) if v is not None and 0.7 < t < 1.0]))

        self.assertAlmostEqual(middle(sings["midi"]), 62.0, delta=0.06)
        # The planted fake: the pitch as sung is not what is shown now.
        found = clip_edit.describe(root, "Vocal", curves=True)["sung"]["c1"]
        self.assertAlmostEqual(middle(found["midi"]), 60.0, delta=0.06)

    def test_a_voice_print_is_made_once_and_read_back(self):
        root = self.song(self.phrase())
        clip_edit.edit(root, "Vocal", [{"op": "tune", "clip": "c1", "transpose": 2}])
        first = self.stem(root)
        printed = sorted((root / ".paw_cache" / "clips").glob("sung_*.wav"))
        self.assertEqual(len(printed), 1)
        self.assertTrue(np.array_equal(self.stem(root), first))
        self.assertEqual(sorted((root / ".paw_cache" / "clips").glob("sung_*.wav")), printed)

    def test_stretch_makes_the_clip_longer_at_the_same_pitch(self):
        root = self.song(self.phrase())
        clip_edit.edit(root, "Vocal", [{"op": "stretch", "clip": "c1", "factor": 1.5}])
        out = self.stem(root)
        loud = np.flatnonzero(np.abs(out[:, 0]) > 0.01)
        self.assertAlmostEqual(loud[-1] / S, 1.7 * 1.5, delta=0.05)
        self.assertAlmostEqual(heard(out, 1.0, 1.4), 60.0, delta=0.06)

    def test_drawn_pitch_and_stretch_lines_reach_the_export(self):
        root = self.song(sung(2.0, 57.0))
        before = self.stem(root)
        clip_edit.edit(root, "Vocal", [{"op": "pitch_line", "clip": "c1", "points": [[0.8, 0], [1.2, 2]]}])
        bent = self.stem(root)

        def midi(x, a, b):
            found = clip_edit._engine().analyze(np.ascontiguousarray(x[int(a * S):int(b * S)]))
            return float(np.median([n["pitch"] for n in found["notes"]]))

        self.assertAlmostEqual(midi(bent, 0.1, 0.7), 57.0, delta=0.1)
        self.assertAlmostEqual(midi(bent, 1.3, 1.9), 59.0, delta=0.1)
        # The planted fake: the export from before the line was drawn.
        self.assertGreater(abs(midi(before, 1.3, 1.9) - 59.0), 0.5)

        clip_edit.edit(root, "Vocal", [{"op": "pitch_line", "clip": "c1", "points": []},
                                       {"op": "stretch_line", "clip": "c1", "points": [[1.0, 1], [1.001, 2]]}])
        slowed = self.stem(root)
        end = np.flatnonzero(np.abs(slowed[:, 0]) > 1e-3)[-1] / S
        self.assertAlmostEqual(end, 3.0, delta=0.05)
        self.assertAlmostEqual(midi(slowed, 1.3, 2.7), 57.0, delta=0.1)
        self.assertLess(np.flatnonzero(np.abs(before[:, 0]) > 1e-3)[-1] / S, 2.01)

    def test_a_crossfade_counts_a_drawn_stretch(self):
        root = self.song(sung(3.0, 57.0))
        clip_edit.edit(root, "Vocal", [{"op": "split", "clip": "c1", "at_s": 1.5}])
        clip_edit.edit(root, "Vocal", [{"op": "stretch_line", "clip": "c1", "points": [[0, 1.5]]},
                                       {"op": "set", "clip": "c2", "start_bar": 1.0, "trim_start_s": 1.5}])
        out = clip_edit.edit(root, "Vocal", [{"op": "crossfade", "clip": "c1", "with": "c2"}])["clips"]
        # The first clip is 2.25 s long, the second starts at 2 s: they overlap for 0.25 s.
        self.assertAlmostEqual(out[0]["fade_out_s"], 0.25, delta=1e-3)
        with self.assertRaisesRegex(ValueError, "timing"):
            clip_edit.edit(root, "Vocal", [{"op": "split", "clip": "c1", "at_s": 0.7}])

    def test_the_agent_gets_the_same_suggestion_as_the_view(self):
        near = clip_edit.describe(self.song(sung(1.5, 57.05)), "Vocal", notes=True)["sung"]["c1"]["suggest"]
        far = clip_edit.describe(self.song(sung(1.5, 57.45)), "Vocal", notes=True)["sung"]["c1"]["suggest"]
        self.assertAlmostEqual(near["cents"], 5, delta=3)
        self.assertAlmostEqual(far["cents"], 45, delta=3)
        self.assertEqual((near["amount"], near["speed_ms"]), (0.8, 120))
        self.assertEqual((far["amount"], far["speed_ms"]), (1.0, 40))
        self.assertEqual(sorted(far), ["amount", "cents", "key", "scale", "speed_ms"])

    def test_a_voice_sings_the_notes_of_a_roll_track(self):
        root = self.song(sung(2.0, 57.0))
        # One note, G4, from beat 1 to beat 3: 0.5 s to 1.5 s at 120 bpm.
        import mido
        midi = mido.MidiFile(ticks_per_beat=480)
        part = midi.add_track()
        part.append(mido.Message("note_on", note=67, velocity=90, time=480))
        part.append(mido.Message("note_off", note=67, velocity=0, time=960))
        midi.save(root / "guide.mid")
        project.add_track(root, "Guide", "midi", "guide.mid")
        # The clip starts a quarter second into the take, so the recording's clock is not the song's.
        clip_edit.edit(root, "Vocal", [{"op": "set", "clip": "c1", "trim_start_s": 0.25}])
        before = self.stem(root)
        out = clip_edit.edit(root, "Vocal", [{"op": "harmony", "clip": "c1", "add": {"track": "Guide", "level_db": 0}}])
        voice = out["clips"][0]["harmonies"][0]
        self.assertEqual(voice["from_track"], "Guide")
        self.assertAlmostEqual(voice["notes"][0]["a"], 0.75, delta=0.01)
        self.assertAlmostEqual(voice["notes"][0]["b"], 1.75, delta=0.01)
        added = self.stem(root) - before
        self.assertAlmostEqual(heard(added, 0.7, 1.3), 67.0, delta=0.1)
        self.assertLess(float(np.abs(added[int(1.7 * S):]).max()), 1e-4)
        with self.assertRaisesRegex(ValueError, "not a MIDI track"):
            clip_edit.edit(root, "Vocal", [{"op": "harmony", "clip": "c1", "add": {"track": "Vocal"}}])

    def test_a_voice_sings_a_roll_track_where_its_clips_play_it(self):
        root = self.song(sung(2.0, 57.0))
        import mido
        midi = mido.MidiFile(ticks_per_beat=480)
        part = midi.add_track()
        part.append(mido.Message("note_on", note=67, velocity=90, time=480))
        part.append(mido.Message("note_off", note=67, velocity=0, time=960))
        midi.save(root / "guide.mid")
        project.add_track(root, "Guide", "midi", "guide.mid")
        # The roll track's clip starts an eighth of a bar late, so its note sounds at 0.75 s, not 0.5 s.
        song = project.load_song(root)
        song["tracks"]["Guide"]["clips"] = [{"start_bar": 0.125}]
        project.save_song(root, song)
        out = clip_edit.edit(root, "Vocal", [{"op": "harmony", "clip": "c1", "add": {"track": "Guide"}}])
        note, = out["clips"][0]["harmonies"][0]["notes"]
        self.assertAlmostEqual(note["a"], 0.75, delta=0.01)
        self.assertAlmostEqual(note["b"], 1.75, delta=0.01)

    def test_a_harmony_keeps_to_the_song_key(self):
        root = self.song(sung(1.0, 64.0))  # E in a song in C
        clip_edit.edit(root, "Vocal", [{"op": "harmony", "clip": "c1", "add": {"steps": 2, "level_db": 0}}])
        voice = self.stem(root)[:S] - sung(1.0, 64.0)
        self.assertAlmostEqual(heard(voice, 0.3, 0.7), 67.0, delta=0.1)
        # The planted fake: four semitones up, which is G sharp, is not in the key.
        self.assertGreater(abs(68.0 - heard(voice, 0.3, 0.7)), 0.5)


# Three sung words: the first has a consonant gap inside it, the second follows it
# without a break, the third comes after a rest.
TRUTH = [(0.2, 0.9), (0.9, 1.4), (1.7, 2.2)]


def three_words():
    gap = lambda s: np.zeros((int(round(s * S)), 2), np.float32)
    return np.concatenate([gap(0.2), sung(0.3, 60.0), gap(0.08), sung(0.32, 62.0), sung(0.5, 64.0), gap(0.3), sung(0.5, 60.0), gap(0.3)])


def level_db(x, a, b):
    return 10 * np.log10(np.mean(x[int(a * S):int(b * S)] ** 2) + 1e-20)


class Words(Songs):
    def test_every_word_finder_says_how_often_it_mishears(self):
        status = words.status()
        for model in status["models"]:
            self.assertEqual(set(status["expect"][model]), set(status["languages"]))
            self.assertTrue(all("mishear" in line for line in status["expect"][model].values()))

    def sound(self, root):
        song = project.load_song(root)
        found = clip_analysis.analyze(root, song["tracks"]["Vocal"], {})
        return {"hop_s": found["hop_s"], "rms_db": found["rms_db"], "notes": found["notes"]}

    def edges(self, got):
        return max(max(abs(w["a"] - a), abs(w["b"] - b)) for w, (a, b) in zip(got, TRUTH))

    def test_edges_are_set_on_the_take_where_loudness_alone_fails(self):
        sound = self.sound(self.song(three_words()))
        # The word finder's own times are rough: a tenth of a second or more off.
        off = (0.12, -0.15, 0.2)
        heard = [{"text": t, "a": a + d, "b": b, "dtw": a + d + 0.25, "p": p}
                 for t, (a, b), d, p in zip(("tender", "love", "me"), TRUTH, off, (0.9, 0.3, 0.9))]
        got = words.align(heard, sound)
        self.assertEqual([w["text"] for w in got], ["tender", "love", "me"])
        self.assertLess(self.edges(got), 0.06, got)
        self.assertEqual([bool(w.get("unsure")) for w in got], [False, True, False])
        # The planted fake: words cut by loudness alone split "tender" at its gap.
        active = words._activity(np.asarray(sound["rms_db"], float), sound["hop_s"])
        turns = np.nonzero(np.diff(np.concatenate([[0], active.astype(int), [0]])))[0] * sound["hop_s"]
        regions = [{"a": a, "b": b} for a, b in zip(turns[::2], turns[1::2])]
        self.assertGreater(self.edges(regions), 0.2, regions)

    def test_typed_lyrics_take_the_sung_notes_without_a_model(self):
        sound = self.sound(self.song(three_words()))
        got = words.from_lyrics("Tender love,\nme!", sound, "en")
        self.assertEqual([w["text"] for w in got], ["Tender", "love", "me"])
        self.assertLess(self.edges(got), 0.06, got)
        self.assertTrue(all(w["unsure"] for w in got))

    def test_typed_lyrics_follow_the_heard_words_and_mark_the_guessed_ones(self):
        sound = self.sound(self.song(three_words()))
        heard = [{"text": "Tender", "a": 0.45, "b": 0.9, "dtw": 0.45, "p": 0.9}, {"text": "me", "a": 1.9, "b": 2.2, "dtw": 1.95, "p": 0.9}]
        got = words.from_lyrics("tender love me", sound, "en", heard)
        self.assertLess(self.edges(got), 0.06, got)
        self.assertEqual([bool(w.get("unsure")) for w in got], [False, True, False])

    def put(self, root):
        clip_edit.edit(root, "Vocal", [{"op": "words", "clip": "c1", "words": [
            {"a": a, "b": b, "text": t} for t, (a, b) in zip(("tender", "love", "love"), TRUTH)]}])
        return self.stem(root)

    def test_a_word_level_changes_that_word_only(self):
        root = self.song(three_words())
        before = self.put(root)
        clip_edit.edit(root, "Vocal", [{"op": "word", "clip": "c1", "index": 1, "set": {"db": -12.0}}])
        after = self.stem(root)
        self.assertAlmostEqual(level_db(after, 0.95, 1.35) - level_db(before, 0.95, 1.35), -12.0, delta=0.1)
        for a, b in ((0.0, 0.88), (1.42, 2.5)):
            self.assertTrue(np.array_equal(after[int(a * S):int(b * S)], before[int(a * S):int(b * S)]), (a, b))
        clip_edit.edit(root, "Vocal", [{"op": "word", "clip": "c1", "index": 1, "same": True, "set": {"db": -6.0}}])
        saved = clip_edit.describe(root, "Vocal")["clips"][0]["words"]
        self.assertEqual([w.get("db") for w in saved], [None, -6.0, -6.0])

    def test_an_effect_reaches_the_word_and_its_tail_and_nothing_before_it(self):
        root = self.song(three_words(), bars=4)
        before = self.put(root)
        for fx in ({"drive": 1.0}, {"echo": 1.0}, {"reverb": 1.0}, {"pitch": 3}, {"double": 1.0}, {"harmony": 2}):
            clip_edit.edit(root, "Vocal", [{"op": "word", "clip": "c1", "index": 1, "set": {"fx": fx}}])
            after = self.stem(root)
            moved = np.abs(after - before).max(axis=1)
            self.assertLess(float(moved[:int(0.89 * S)].max()), 1e-6, fx)
            self.assertGreater(float(moved[int(0.95 * S):int(1.35 * S)].max()) if "echo" not in fx else float(moved[int(1.45 * S):].max()), 0.01, fx)
            if not {"echo", "reverb"} & set(fx):
                self.assertLess(float(moved[int(1.42 * S):].max()), 1e-6, fx)
            clip_edit.edit(root, "Vocal", [{"op": "word", "clip": "c1", "index": 1, "set": {"fx": {k: 0 for k in fx}}}])
            self.assertTrue(np.array_equal(self.stem(root), before), fx)
        clip_edit.edit(root, "Vocal", [{"op": "word", "clip": "c1", "index": 1, "set": {"fx": {"pitch": 2}}}])
        after = self.stem(root)
        self.assertAlmostEqual(heard(after, 1.0, 1.3), 66.0, delta=0.15)
        self.assertAlmostEqual(heard(after, 1.8, 2.1), 60.0, delta=0.15)
        # A swell before the word, ending as it starts.
        clip_edit.edit(root, "Vocal", [{"op": "word", "clip": "c1", "index": 2, "set": {"fx": {"reverse": 1.0}}}])
        swell = np.abs(self.stem(root) - after).max(axis=1)
        self.assertGreater(float(swell[int(1.5 * S):int(1.69 * S)].max()), 0.01)

    def test_an_echo_on_the_last_word_rings_past_the_end_of_the_take(self):
        root = self.song(three_words(), bars=4)
        self.put(root)
        clip_edit.edit(root, "Vocal", [{"op": "word", "clip": "c1", "index": 2, "set": {"fx": {"echo": 1.0}}}])
        self.assertGreater(float(np.abs(self.stem(root)[int(2.6 * S):int(3.5 * S)]).max()), 0.01)


class Live(Songs):
    """Live lays the parts itself with the same core; this is what it gets."""

    def laid(self, root):
        got = clip_edit.parts(root, "Vocal")
        engine = clip_audio.ClipCore()
        song = project.load_song(root)
        out = np.zeros((int(round(song["bars"] * BAR * S)), 2), np.float32)
        for part in got["parts"]:
            audio, rate = sf.read(root / ".paw_cache" / "clips" / part["file"], dtype="float32", always_2d=True)
            self.assertEqual(rate, S)
            engine.mix(clip_audio.mix_spec(part["clip"], part, 0), audio, out)
        return got, out

    def test_the_parts_make_the_export_sample_for_sample(self):
        x = np.concatenate([sung(1.0, 60.2), sung(1.0, 65.1)])
        locked = {"timebase": "beats", "source_bpm": 100.0}
        for extra, split in (({}, False), (locked, False), ({}, True), (locked, True)):
            root = self.song(x, **extra)
            if split:
                # Both halves are cut from one print; the second keeps a word effect of its own.
                clip_edit.edit(root, "Vocal", [{"op": "split", "clip": "c1", "at_s": 1.0},
                                               {"op": "words", "clip": "c2", "words": [{"a": 1.2, "b": 1.8, "text": "two"}]},
                                               {"op": "word", "clip": "c2", "index": 0, "set": {"fx": {"harmony": 2}}}])
            clip_edit.edit(root, "Vocal", [
                {"op": "tune", "clip": "c1", "amount": 1.0, "scale": "chromatic"},
                {"op": "level", "clip": "c1", "points": [[0.4, 0.0], [0.6, -9.0]]},
                {"op": "set", "clip": "c1", "gain_db": -4.5, "fade_in_s": 0.1, "fade_out_s": 0.3, "start_bar": 0.35},
                {"op": "words", "clip": "c1", "words": [{"a": 0.2, "b": 0.7, "text": "one", "db": -5.0, "fx": {"echo": 0.6}}, {"a": 1.2, "b": 1.8, "text": "two", "fx": {"drive": 0.7}}]},
            ])
            got, out = self.laid(root)
            self.assertTrue(got["live"])
            self.assertTrue(np.array_equal(out, self.stem(root)), f"{extra} split={split}")
            # The planted fake: parts laid without the clip's gain are not the export.
            part = got["parts"][0]
            part["clip"] = dict(part["clip"], gain_db=0.0)
            audio, _ = sf.read(root / ".paw_cache" / "clips" / part["file"], dtype="float32", always_2d=True)
            wrong = np.zeros_like(out)
            clip_audio.ClipCore().mix(clip_audio.mix_spec(part["clip"], part, 0), audio, wrong)
            self.assertFalse(np.array_equal(wrong, out))

    def test_a_plug_in_effect_under_the_clips_keeps_live_on_the_printed_stem(self):
        root = self.song(tone(2.0), fx=[{"fx": "Gain", "gain_db": -1.0}])
        self.assertFalse(clip_edit.parts(root, "Vocal")["live"])


if __name__ == "__main__":
    unittest.main()
