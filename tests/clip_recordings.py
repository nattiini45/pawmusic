"""A recording per clip: a track's clip may play a recording of its own. Everything that asked a
track for its one recording has to ask the clip.
"""
import copy
import hashlib
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "Tools"), str(ROOT / "integrations/minimax-code/miniapp/node")]
import batch
import clip_audio
import clip_edit
import daw
import history
import midi_ops
import pawmusic_helper as helper
import project
import remote
import repair_view
import storage
import versions

S = 48000
BAR = 2.0  # 120 bpm, 4/4


def tone(hz, seconds=6.0, level=0.25):
    t = np.arange(int(seconds * S)) / S
    x = (level * np.sin(2 * np.pi * hz * t)).astype(np.float32)
    return np.stack([x, x], 1)


def hits(seconds=6.0):
    """Clicks on noise: a recording heard as drums, where a tone is not."""
    out = np.random.default_rng(4).standard_normal((int(seconds * S), 2), dtype=np.float32) * 0.01
    for at in range(0, len(out), S // 2):
        out[at : at + 400] += np.linspace(0.8, 0.0, len(out[at : at + 400]), dtype=np.float32)[:, None]
    return out


def pitch(x, at_s, seconds=0.5):
    part = x[int(at_s * S) : int((at_s + seconds) * S), 0]
    return float(np.argmax(np.abs(np.fft.rfft(part * np.hanning(len(part))))) / seconds)


class Songs(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)

    def song(self, a=None, b=None, clips=None, bars=8, bpm=120.0, **extra):
        root = Path(self.temp.name) / f"song{len(list(Path(self.temp.name).iterdir()))}"
        project.init_song(root, bpm=bpm, bars=bars)
        sf.write(root / "takes" / "a.wav", tone(440) if a is None else a, S, subtype="FLOAT")
        sf.write(root / "takes" / "b.wav", tone(880) if b is None else b, S, subtype="FLOAT")
        project.add_track(root, "v", "stem", "takes/a.wav", clips=clips, **extra)
        return root

    def stem(self, root, track="v", frames=16 * S):
        song = project.load_song(root)
        return daw._render_raw_track(root, song["tracks"][track], float(song["bpm"]), 4 * 60 / float(song["bpm"]), frames)

    def clips(self, root):
        return project.load_song(root)["tracks"]["v"]["clips"]

    def add(self, root, start_bar=4, **step):
        step.setdefault("source", "takes/b.wav")
        return clip_edit.edit(root, "v", [{"op": "add", "start_bar": start_bar, **step}])["clips"][-1]


class Playing(Songs):
    def test_a_clip_that_names_its_own_recording_plays_it(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}, {"id": "c2", "start_bar": 4, "trim_end_s": 2.0}])
        clips = self.clips(root)
        clips[1]["source"] = "takes/b.wav"
        project.update_track(root, "v", clips=clips)
        x = self.stem(root)
        self.assertEqual((pitch(x, 0.5), pitch(x, 8.5)), (440.0, 880.0))

    def test_the_export_plays_both_recordings_and_replacing_one_is_heard(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        self.add(root, trim_end_s=2.0)
        daw.render_song(root, tag="one", encode_flac=False, measure_loudness=False)
        x = sf.read(root / "renders/one/stems/v.wav", always_2d=True)[0]
        self.assertEqual((pitch(x, 0.5), pitch(x, 8.5)), (440.0, 880.0))
        sf.write(root / "takes/b.wav", tone(660), S, subtype="FLOAT")
        daw.render_song(root, tag="two", encode_flac=False, measure_loudness=False)
        x = sf.read(root / "renders/two/stems/v.wav", always_2d=True)[0]
        self.assertEqual(pitch(x, 8.5), 660.0)

    def test_every_clip_edit_sounds_as_it_does_on_a_track_of_that_recording(self):
        voice = tone(330) + 0.5 * tone(660)
        edits = {
            "trim": [{"op": "set", "trim_start_s": 0.5, "trim_end_s": 2.0}],
            "fades and gain": [{"op": "set", "fade_in_s": 0.2, "fade_out_s": 0.3, "gain_db": -4.0, "fade_in_shape": "equal_power"}],
            "level line": [{"op": "level", "points": [[0.5, 0.0], [1.5, -9.0]]}],
            "stretch": [{"op": "stretch", "factor": 1.25}],
            "transpose": [{"op": "tune", "transpose": 3}],
            "pitch correction": [{"op": "tune", "amount": 1.0, "key": "C", "scale": "major"}],
            "repair": [{"op": "repair", "add": {"tool": "hum", "params": {}}}],
            "split": [{"op": "split", "at_s": 1.0}],
            "beat lock": [{"op": "set", "trim_end_s": 2.0}],
        }
        for name, ops in edits.items():
            with self.subTest(name):
                extra = {"timebase": "beats", "source_bpm": 100.0} if name == "beat lock" else {}
                alone = self.song(a=voice, **extra)
                sf.write(alone / "takes/a.wav", voice, S, subtype="FLOAT")
                project.update_track(alone, "v", clips=[{"id": "c2", "start_bar": 4, "edit": 1}])
                clip_edit.edit(alone, "v", [{**op, "clip": "c2"} for op in ops])
                both = self.song(b=voice, clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0, "edit": 1}], **extra)
                self.add(both, **({"source_bpm": 100.0} if extra else {}))
                clip_edit.edit(both, "v", [{**op, "clip": "c2"} for op in ops])
                first = self.song(b=voice, clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0, "edit": 1}], **extra)
                got, want = self.stem(both), self.stem(alone) + self.stem(first)
                self.assertGreater(float(np.abs(self.stem(alone)).max()), 0.05)
                self.assertTrue(np.array_equal(got, want), f"{name}: worst sample off by {np.abs(got - want).max()}")

    def test_a_beat_locked_clip_follows_the_tempo_of_its_own_recording(self):
        root = self.song(timebase="beats", clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        project.add_track(root, "slow", "stem", "takes/b.wav", source_bpm=60.0)
        clip = clip_edit.edit(root, "v", [{"op": "add", "from_track": "slow", "start_bar": 4, "trim_end_s": 2.0}])["clips"][-1]
        self.assertEqual((clip["source"], clip["source_bpm"]), ("takes/b.wav", 60.0))
        heard = np.flatnonzero(np.abs(self.stem(root)[8 * S :, 0]) > 1e-4)
        # Two seconds recorded at 60 BPM are two beats: one second at 120.
        self.assertAlmostEqual(heard[-1] / S, 1.0, delta=0.05)

    def test_a_file_of_unknown_tempo_on_a_beat_locked_track_is_not_stretched(self):
        root = self.song(timebase="beats", source_bpm=60.0, clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        self.assertEqual(self.add(root, trim_end_s=2.0)["source_bpm"], 120.0)
        heard = np.flatnonzero(np.abs(self.stem(root)[8 * S :, 0]) > 1e-4)
        self.assertAlmostEqual(heard[-1] / S, 2.0, delta=0.05)

    def test_correcting_the_tracks_tempo_leaves_an_added_recording_as_it_was(self):
        root = self.song(timebase="beats", source_bpm=120.0, clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        self.assertEqual(self.add(root, trim_end_s=2.0)["source_bpm"], 120.0)  # the track's own tempo, kept all the same
        before = self.stem(root)
        project.update_track(root, "v", source_bpm=90.0)
        after = self.stem(root)
        self.assertFalse(np.array_equal(after[: 8 * S], before[: 8 * S]))
        np.testing.assert_array_equal(after[8 * S :], before[8 * S :])

    def test_a_crossfade_between_two_recordings_and_a_split_of_the_second(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        self.add(root, start_bar=1, trim_start_s=1.0, trim_end_s=3.0)
        clip_edit.edit(root, "v", [{"op": "crossfade", "clip": "c1", "with": "c2", "seconds": 0.5}])
        whole = self.stem(root)
        clips = clip_edit.edit(root, "v", [{"op": "split", "clip": "c2", "at_s": 2.0}])["clips"]
        self.assertEqual([c.get("source") for c in clips], [None, "takes/b.wav", "takes/b.wav"])
        self.assertTrue(np.array_equal(self.stem(root), whole))

    def test_only_the_stretches_played_are_read_from_a_clips_recording(self):
        root = self.song(b=tone(880, 40.0), clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        self.add(root, trim_start_s=30.0, trim_end_s=31.0)
        read = []
        real = sf.SoundFile.read

        def counted(handle, frames=-1, **kwargs):
            out = real(handle, frames, **kwargs)
            if str(handle.name).endswith("b.wav"):
                read.append(len(out))
            return out

        with mock.patch.object(sf.SoundFile, "read", counted):
            x = self.stem(root)
        self.assertEqual(read, [S])
        self.assertEqual(pitch(x, 8.2), 880.0)

    def test_a_mono_recording_at_another_rate_plays_in_its_place(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        t = np.arange(44100 * 3) / 44100
        sf.write(root / "takes/m.wav", (0.25 * np.sin(2 * np.pi * 550 * t)).astype(np.float32), 44100, subtype="FLOAT")
        self.add(root, source="takes/m.wav", trim_end_s=2.0)
        x = self.stem(root)
        self.assertEqual(pitch(x, 8.5), 550.0)
        self.assertTrue(np.array_equal(x[8 * S : 10 * S, 0], x[8 * S : 10 * S, 1]))


class Knowing(Songs):
    """Everything besides the sound that has to ask the clip for its recording."""

    def two(self, **kwargs):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}], **kwargs)
        self.add(root)
        return root

    def test_a_locked_track_notices_a_clips_recording_replaced_or_gone(self):
        root = self.two()
        project.lock_track(root, "v")
        self.assertEqual(project.verify_locks(root), ["v"])
        sf.write(root / "takes/b.wav", tone(660), S, subtype="FLOAT")
        with self.assertRaisesRegex(ValueError, "expected"):
            project.verify_locks(root)
        (root / "takes/b.wav").unlink()
        with self.assertRaisesRegex(ValueError, "missing source takes/b.wav"):
            project.verify_locks(root)

    def test_the_song_says_format_3_only_while_a_clip_has_its_own_recording(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0, "edit": 1}])
        plain = (root / "song.json").read_bytes()
        project.save_song(root, project.load_song(root))
        self.assertEqual((root / "song.json").read_bytes(), plain)
        self.assertNotIn("needs", json.loads(plain))
        before = json.loads(plain)["schema_version"]
        self.add(root)
        song = json.loads((root / "song.json").read_bytes())
        self.assertEqual((song["schema_version"], song["needs"]), (3, ["clip-source"]))
        self.assertEqual(project.unknown_content(project.load_song(root)), [])
        with mock.patch.object(project, "_KNOWN_NEEDS", frozenset()):
            with self.assertRaisesRegex(ValueError, "This song uses a recording per clip. Update pawmusic to open it."):
                project.load_song(root)
        clip_edit.edit(root, "v", [{"op": "remove", "clip": "c2"}])
        song = json.loads((root / "song.json").read_bytes())
        self.assertEqual((song["schema_version"], "needs" in song), (before, False))

    def test_the_clip_editor_reads_length_notes_and_repairs_from_the_clips_recording(self):
        root = self.two(b=tone(880, 3.0))
        read = clip_edit.describe(root, "v", notes=True)
        self.assertEqual(read["seconds"], 6.0)
        self.assertEqual(read["recordings"], {"c1": {"source": "takes/a.wav", "seconds": 6.0}, "c2": {"source": "takes/b.wav", "seconds": 3.0}})
        self.assertEqual(round(read["sung"]["c1"]["notes"][0]["pitch"]), 69)
        self.assertEqual(round(read["sung"]["c2"]["notes"][0]["pitch"]), 81)
        with self.assertRaisesRegex(ValueError, "3.000 s long"):
            clip_edit.edit(root, "v", [{"op": "set", "clip": "c2", "trim_start_s": 4.0}])
        heard = repair_view.listen(root, "v", "c2", "before")
        x = sf.read(root / ".paw_cache/clips" / heard["file"], always_2d=True)[0]
        self.assertEqual((heard["seconds"], pitch(x, 0.5)), (3.0, 880.0))
        self.assertEqual(repair_view.problems(root, "v", "c2")["seconds"], 3.0)

    def test_the_method_is_heard_from_the_clips_own_recording(self):
        root = self.song(b=hits(), clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 3.0}])
        self.add(root, trim_end_s=3.0)
        clips = clip_edit.edit(root, "v", [{"op": "stretch", "clip": "c1", "factor": 1.1}, {"op": "stretch", "clip": "c2", "factor": 1.1}])["clips"]
        engine = clip_audio.ClipCore()
        want = [engine.method({"sound": clip_audio.CLIP_SOUND}, 0.0, x[: 3 * S])["method"] for x in (tone(440), hits())]
        self.assertEqual([c["heard"] for c in clips], want)
        self.assertNotEqual(*want)

    def test_warming_and_printing_listen_to_each_clips_own_recording(self):
        root = self.song(a=tone(440, 1.0), b=tone(880, 40.0), clips=[{"id": "c1", "start_bar": 0}])
        self.add(root)
        self.assertEqual(clip_edit.warm(root, "v"), ["c2"])
        clip_edit.edit(root, "v", [{"op": "stretch", "clip": "c2", "factor": 1.2}])
        self.assertEqual(clip_edit.unprinted(root, "v", long=True), ["c2"])
        clip_edit.print_repairs(root, "v", long=True)
        self.assertEqual(clip_edit.unprinted(root, "v", long=True), [])

    def test_repaint_refuses_a_recording_another_tracks_clip_plays(self):
        root = self.two()
        project.add_track(root, "w", "stem", "takes/b.wav")
        client = mock.Mock()
        with self.assertRaisesRegex(ValueError, "needs a separate audio file"):
            remote.remote_repaint(client, root, "w", 0.0, 1.0, "softer")
        client.upload_file.assert_not_called()

    def test_repaint_passes_over_a_reference_outside_the_song(self):
        root = self.two()
        sf.write(root / "takes/c.wav", tone(550), S, subtype="FLOAT")
        project.add_track(root, "w", "stem", "takes/c.wav")
        outside = Path(self.temp.name) / "reference.wav"
        sf.write(outside, tone(330, 1.0), S, subtype="FLOAT")
        song = project.load_song(root)
        song["master"]["reference"] = {"path": str(outside)}
        project.save_song(root, song)
        client = mock.Mock()
        client.upload_file.side_effect = RuntimeError("reached the worker")
        with self.assertRaisesRegex(RuntimeError, "reached the worker"):
            remote.remote_repaint(client, root, "w", 0.0, 1.0, "softer")

    def test_a_voice_sings_a_roll_track_from_the_clips_own_recording(self):
        root = self.song(a=tone(440, 1.0), b=tone(220, 6.0), clips=[{"id": "c1", "start_bar": 0}])
        # The second clip plays a stretch its track's own recording does not reach.
        self.add(root, trim_start_s=2.0, trim_end_s=4.0)
        midi_ops.from_json({"bpm": 120.0, "time_signature": [4, 4], "unit": "beats", "notes": [{"beat": 16, "dur": 2, "pitch": 64, "vel": 90}]},
                           root / "midi/guide.mid")
        project.add_track(root, "guide", "midi", "midi/guide.mid")
        clips = clip_edit.edit(root, "v", [{"op": "harmony", "clip": "c2", "add": {"track": "guide"}}])["clips"]
        note, = clips[1]["harmonies"][0]["notes"]
        self.assertAlmostEqual(note["a"], 2.0, delta=0.01)
        self.assertAlmostEqual(note["b"], 3.0, delta=0.01)

    def test_live_lays_the_parts_into_the_stem_the_export_makes(self):
        root = self.two()
        clip_edit.edit(root, "v", [{"op": "stretch", "clip": "c2", "factor": 1.2}, {"op": "set", "clip": "c2", "gain_db": -2.0, "fade_in_s": 0.1}])
        engine = clip_audio.ClipCore()
        laid = np.zeros((16 * S, 2), dtype=np.float32)
        for part in clip_edit.parts(root, "v")["parts"]:
            audio = sf.read(root / ".paw_cache/clips" / part["file"], always_2d=True, dtype="float32")[0]
            engine.mix(clip_audio.mix_spec(part["clip"], part, 0), audio, laid)
        self.assertTrue(np.array_equal(laid, self.stem(root)))

    def test_the_folders_of_a_clips_recording_are_offered_to_batch_work(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        (root / "extra").mkdir()
        sf.write(root / "extra/c.wav", tone(550), S, subtype="FLOAT")
        self.add(root, source="extra/c.wav")
        self.assertEqual([f["name"] for f in batch.song_folders(root)], ["extra", "takes"])


class Gone(Songs):
    """One clip's recording is not there: the others are still heard."""

    def lost(self):
        root = self.song(a=tone(440, 40.0), b=tone(880, 40.0), clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 36.0}])  # long enough to be warmed
        self.add(root, start_bar=4)
        clip_edit.edit(root, "v", [{"op": "stretch", "clip": "c1", "factor": 1.2}, {"op": "repair", "clip": "c2", "add": {"tool": "hum", "params": {}}},
                                   {"op": "stretch", "clip": "c2", "factor": 1.2}])
        song = project.load_song(root)
        song["tracks"]["v"]["clips"][1].pop("heard", None)  # as a song written by hand may lack it
        project.save_song(root, song)
        (root / "takes/b.wav").unlink()
        return root

    def test_live_gets_the_other_clips_and_the_name_of_the_missing_one(self):
        root = self.lost()
        read = clip_edit.parts(root, "v")
        self.assertEqual([part["clip"]["id"] for part in read["parts"]], ["c1"])
        self.assertEqual(read["missing"], [{"clip": "c2", "source": "takes/b.wav"}])
        heard = sf.read(root / ".paw_cache/clips" / read["parts"][0]["file"], always_2d=True)[0]
        self.assertEqual(pitch(heard, 0.5), 440.0)

    def test_what_is_done_beside_hearing_goes_on_for_the_other_clips(self):
        root = self.lost()
        self.assertEqual(clip_edit.unprinted(root, "v", long=True), ["c1"])
        self.assertEqual(clip_edit.print_repairs(root, "v", long=True), ["c1"])
        self.assertEqual(clip_edit.warm(root, "v"), ["c1"])
        read = clip_edit.describe(root, "v", curves=True)
        self.assertEqual(read["recordings"]["c2"], {"source": "takes/b.wav", "seconds": None})
        self.assertEqual(sorted(read["sung"]), ["c1"])
        self.assertIsNone(read["methods"]["c2"]["plays"])
        clips = clip_edit.edit(root, "v", [{"op": "set", "clip": "c1", "gain_db": -3.0}])["clips"]
        self.assertEqual([c.get("source") for c in clips], [None, "takes/b.wav"])

    def test_the_export_refuses_as_it_does_for_a_missing_track_recording(self):
        root = self.lost()
        with self.assertRaises(FileNotFoundError):
            daw.render_song(root, tag="one", encode_flac=False, measure_loudness=False)

    def test_a_missing_track_recording_is_still_the_whole_tracks_error(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0, "edit": 1}])
        (root / "takes/a.wav").unlink()
        with self.assertRaises((FileNotFoundError, sf.LibsndfileError)):
            clip_edit.parts(root, "v")


class Heard(Songs):
    """Studio's look at whether the render still holds the song, and its print of one track for Live."""

    def ask(self, command, root, **args):
        return getattr(helper, command)({"engine": str(ROOT), "song": str(root), **args})

    def two(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        self.add(root, trim_end_s=2.0)
        return root

    def test_a_replaced_clip_recording_leaves_the_old_render_file(self):
        root = self.two()
        daw.render_song(root, tag="studio", encode_flac=False, measure_loudness=False)
        with mock.patch.object(helper, "_kept_sha256", wraps=helper._kept_sha256) as kept:
            self.assertTrue(self.ask("cmd_live_same", root)["same"])
        self.assertIn("b.wav", [call.args[0].name for call in kept.call_args_list], "hashed once, not after every change")
        sf.write(root / "takes/b.wav", tone(660), S, subtype="FLOAT")
        self.assertFalse(self.ask("cmd_live_same", root)["same"])

    def test_a_lost_clip_recording_leaves_the_old_render_file(self):
        root = self.two()
        daw.render_song(root, tag="studio", encode_flac=False, measure_loudness=False)
        (root / "takes/b.wav").unlink()
        self.assertFalse(self.ask("cmd_live_same", root)["same"])

    def printed(self, root):
        out = self.ask("cmd_live_print", root, track="v")
        return out, sf.read(root / ".paw_cache" / out["file"], dtype="float32", always_2d=True)[0]

    def test_the_live_print_leaves_out_a_lost_clip_and_names_it(self):
        root = self.two()
        whole, both = self.printed(root)
        self.assertNotIn("missing", whole)
        (root / "takes/b.wav").unlink()
        out, x = self.printed(root)
        self.assertEqual(out["missing"], [{"clip": "c2", "source": "takes/b.wav"}])
        np.testing.assert_array_equal(x[: 8 * S], both[: 8 * S])
        self.assertFalse(x[8 * S :].any())

    def test_the_live_print_of_a_track_whose_every_clip_is_lost_is_silent(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0, "source": "takes/b.wav"}])
        (root / "takes/b.wav").unlink()
        out, x = self.printed(root)
        self.assertEqual([m["clip"] for m in out["missing"]], ["c1"])
        self.assertFalse(x.any(), "the track's recording is not played in its place")


class CutLoop(Songs):
    """A loop that cuts at its end cuts a clip's own recording like the track's."""

    def looped(self, a, clips, own=None):
        root = self.song(a=a, clips=clips)
        if own:
            self.add(root, start_bar=own, trim_end_s=4.0)
        song = project.load_song(root)
        song["loop"] = {"enabled": True, "start_bar": 0, "end_bar": 3, "tail_wrap_s": 2.0, "past_end": "cut"}
        project.save_song(root, song)
        return root

    def printed(self, root):
        name = daw.render_track(root, "v")["file"]
        self.assertEqual(daw.print_name(root, "v"), name)
        return sf.read(root / ".paw_cache" / name, dtype="float32", always_2d=True)[0]

    def test_the_print_and_the_export_end_a_clips_recording_at_the_loop_end(self):
        root = self.looped(tone(440), [{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}], own=2)
        printed = self.printed(root)
        self.assertEqual(pitch(printed, 5.0), 880.0)
        self.assertGreater(float(np.abs(printed[5 * S : int(5.9 * S)]).max()), 0.2)
        self.assertFalse(printed[6 * S :].any())
        control = self.looped(tone(880), [{"id": "c1", "start_bar": 2, "trim_end_s": 4.0, "edit": 1}])
        np.testing.assert_array_equal(printed[4 * S :], self.printed(control)[4 * S :])
        daw.render_song(root, tag="t", encode_flac=False, measure_loudness=False)
        stem = sf.read(root / "renders/t/stems/v.wav", always_2d=True)[0]
        self.assertEqual(pitch(stem, 5.0), 880.0)
        self.assertFalse(stem[6 * S :].any())


class Current(Songs):
    """An export is not passed off as current when a clip's recording changed while it was made."""

    LABEL = "the recording takes/b.wav of track v"

    def rendered_while(self, meanwhile):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        self.add(root, trim_end_s=2.0)
        printing, done = daw._render_raw_track, []

        def printed(*args, **kwargs):
            raw = printing(*args, **kwargs)
            if not done:
                done.append(True)
                meanwhile(root)
            return raw

        with mock.patch.object(daw, "_render_raw_track", printed):
            receipt = daw.render_song(root, tag="t", encode_flac=False, measure_loudness=False)
        return root, receipt

    def test_a_clips_recording_replaced_while_the_render_runs_is_noticed(self):
        root, receipt = self.rendered_while(lambda root: sf.write(root / "takes/b.wav", tone(660), S, subtype="FLOAT"))
        self.assertIn(self.LABEL, receipt.get("changed_during_render", []))
        with self.assertRaisesRegex(ValueError, "stale"):
            daw._export_files(root.resolve(), "t")

    def test_a_render_whose_clip_recording_stands_still_is_current(self):
        root, receipt = self.rendered_while(lambda root: None)
        self.assertIsNone(receipt.get("changed_during_render"))
        self.assertEqual(receipt["inputs"][self.LABEL], hashlib.sha256((root / "takes/b.wav").read_bytes()).hexdigest())
        self.assertTrue(daw._export_files(root.resolve(), "t"))


    def test_a_print_made_while_a_clips_recording_was_swapped_and_put_back_is_not_kept(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        self.add(root, trim_end_s=2.0)
        printing, done = daw._render_raw_track, []

        def printed(*args, **kwargs):
            if done:
                return printing(*args, **kwargs)
            done.append(True)
            before = (root / "takes/b.wav").read_bytes()
            sf.write(root / "takes/b.wav", tone(660), S, subtype="FLOAT")
            raw = printing(*args, **kwargs)
            (root / "takes/b.wav").write_bytes(before)
            return raw

        with mock.patch.object(daw, "_render_raw_track", printed):
            name = daw.render_track(root, "v")["file"]
        self.assertEqual(pitch(sf.read(root / ".paw_cache" / name, always_2d=True)[0], 8.5), 880.0)


class Chords(Songs):
    """The chord warning listens to the recording the clip plays."""

    def chords(self, seconds=6.0):
        t = np.arange(int(seconds * S)) / S
        x = sum(0.1 * np.sin(2 * np.pi * f * h * t + h * k) / h for k, f in enumerate((261.63, 329.63, 392.0)) for h in range(1, 10))
        return np.stack([x, x], 1).astype(np.float32)

    def two(self, a=None, b=None):
        root = self.song(a=a, b=self.chords() if b is None else b, clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 4.0}])
        self.add(root, trim_end_s=4.0)
        return root

    def transpose(self, root, clip):
        return clip_edit.edit(root, "v", [{"op": "method", "clip": clip, "method": "voice"}, {"op": "tune", "clip": clip, "transpose": 3}])

    def test_chords_on_a_clips_own_recording_are_warned_about_and_one_note_is_not(self):
        root = self.two()
        self.assertNotIn("warnings", self.transpose(root, "c1"))
        self.assertIn("Clip c2", self.transpose(root, "c2")["warnings"][0])

    def test_one_note_on_a_clips_own_recording_beside_a_track_of_chords(self):
        root = self.two(a=self.chords(), b=tone(880))
        self.assertIn("Clip c1", self.transpose(root, "c1")["warnings"][0])
        self.assertNotIn("warnings", self.transpose(root, "c2"))

    def test_a_missing_clip_recording_does_not_stop_the_others_being_read(self):
        root = self.two()
        self.transpose(root, "c2")
        (root / "takes/b.wav").unlink()
        self.assertNotIn("warnings", clip_edit.describe(root, "v"))
        self.assertNotIn("warnings", self.transpose(root, "c1"))


class Adding(Songs):
    def test_a_recording_of_the_song_another_track_or_a_file_elsewhere(self):
        root = self.song()
        project.add_track(root, "w", "stem", "takes/b.wav")
        first = clip_edit.edit(root, "v", [{"op": "add", "from_track": "w", "start_bar": 4}])["clips"]
        # A track that played its whole recording keeps doing so, as its first clip.
        self.assertEqual([(c["id"], c.get("source")) for c in first], [("c1", None), ("c2", "takes/b.wav")])
        outside = Path(self.temp.name) / "My Take.wav"
        sf.write(outside, tone(550, 2.0), S, subtype="FLOAT")
        kept = outside.read_bytes()
        third = clip_edit.edit(root, "v", [{"op": "add", "file": str(outside), "start_bar": 6}])["clips"][-1]
        self.assertTrue(third["source"].startswith("recordings/My_Take-"), third["source"])
        self.assertTrue((root / third["source"]).is_file())
        self.assertEqual(outside.read_bytes(), kept)
        self.assertEqual(pitch(self.stem(root), 12.5), 550.0)

    def test_the_same_file_twice_is_kept_once(self):
        root = self.song()
        outside = Path(self.temp.name) / "take.wav"
        sf.write(outside, tone(550, 1.0), S, subtype="FLOAT")
        names = [clip_edit.edit(root, "v", [{"op": "add", "file": str(outside), "start_bar": bar}])["clips"][-1]["source"] for bar in (4, 6)]
        self.assertEqual(names[0], names[1])
        self.assertEqual([p.relative_to(root).as_posix() for p in (root / "recordings").iterdir()], [names[0]])
        self.assertEqual([c.get("source") for c in self.clips(root)], [None, names[0], names[0]])

    def test_a_recording_only_a_clip_plays_keeps_its_tempo_when_added_again(self):
        root = self.song(timebase="beats", source_bpm=120.0)
        self.add(root, start_bar=4, source_bpm=100.0)
        again = clip_edit.edit(root, "v", [{"op": "add", "source": "takes/b.wav", "start_bar": 6}])["clips"][-1]
        self.assertEqual(again["source_bpm"], 100.0)

    def test_the_tracks_own_recording_added_again_is_not_named(self):
        root = self.song()
        clip = clip_edit.edit(root, "v", [{"op": "add", "from_track": "v", "start_bar": 4}])["clips"][-1]
        self.assertNotIn("source", clip)
        self.assertNotIn("needs", json.loads((root / "song.json").read_bytes()))

    def test_what_cannot_be_added_saves_nothing(self):
        root = self.song()
        project.add_track(root, "keys", "midi", self.midi(root))
        (root / "renders/x").mkdir(parents=True)
        sf.write(root / "renders/x/y.wav", tone(440), S, subtype="FLOAT")
        outside = Path(self.temp.name) / "notes.txt"
        outside.write_text("not sound", encoding="utf-8")
        sound = Path(self.temp.name) / "ok.wav"
        sf.write(sound, tone(550, 1.0), S, subtype="FLOAT")
        before = (root / "song.json").read_bytes()
        takes = sorted(p.name for p in root.rglob("*.wav"))
        cases = {
            "outside the song": {"source": "../ok.wav"},
            "generated": {"source": "renders/x/y.wav"},
            "missing": {"source": "takes/none.wav"},
            "a note track": {"from_track": "keys"},
            "no such track": {"from_track": "nope"},
            "two of them": {"source": "takes/b.wav", "from_track": "v"},
            "not sound": {"file": str(outside)},
            "trim past the end": {"source": "takes/b.wav", "trim_start_s": 9.0},
        }
        for name, step in cases.items():
            with self.subTest(name), self.assertRaises((ValueError, FileNotFoundError, PermissionError)):
                clip_edit.edit(root, "v", [{"op": "add", "start_bar": 4, **step}])
        with self.assertRaises(ValueError):
            clip_edit.edit(root, "v", [{"op": "add", "start_bar": 4, "file": str(sound)}], base="000000000000")
        project.lock_track(root, "v")
        locked = (root / "song.json").read_bytes()
        with self.assertRaises(PermissionError):
            clip_edit.edit(root, "v", [{"op": "add", "start_bar": 4, "file": str(sound)}])
        self.assertEqual((root / "song.json").read_bytes(), locked)
        self.assertEqual(sorted(p.name for p in root.rglob("*.wav")), takes)
        project.unlock_track(root, "v")
        self.assertEqual(json.loads((root / "song.json").read_bytes())["tracks"]["v"], json.loads(before)["tracks"]["v"])
        with self.assertRaisesRegex(ValueError, "not a recording"):
            project.update_track(root, "keys", clips=[{"id": "c1", "start_bar": 0, "source": "takes/b.wav"}])

    def midi(self, root):
        import midi_ops

        midi_ops.from_json({"bpm": 120.0, "time_signature": [4, 4], "unit": "beats", "notes": [{"beat": 0, "dur": 1, "pitch": 60, "vel": 90}]},
                           root / "midi/keys.mid")
        return "midi/keys.mid"


class Versions(Songs):
    def versioned(self, **extra):
        root = self.song(**extra)
        self.add(root)
        return root

    def heard(self, root):
        x = self.stem(root)
        return pitch(x, 0.5), pitch(x, 8.5)

    def test_the_copy_of_the_working_song_for_comparing_holds_every_recording(self):
        root = self.versioned()
        dest = Path(self.temp.name) / "copy"
        (dest / "takes").mkdir(parents=True)
        versions._working_copy(root, dest)
        self.assertEqual(self.heard(dest), (440.0, 880.0))

    def test_a_saved_version_plays_the_recording_the_clip_had(self):
        root = self.versioned()
        commit = project.snapshot(root, "two recordings")
        sf.write(root / "takes" / "b.wav", tone(660), S, subtype="FLOAT")
        whole = versions.prepare(root, commit)
        self.assertFalse(whole["partial"], whole.get("failed"))
        x = sf.read(versions.audio_path(root, whole["audio"]), dtype="float32", always_2d=True)[0]
        self.assertEqual(pitch(x, 8.5), 880.0)

    def test_a_snapshot_of_the_track_brings_both_recordings_back_and_writes_over_neither(self):
        for locked in (False, True):
            with self.subTest(locked=locked):
                root = self.versioned()
                if locked:
                    project.lock_track(root, "v")
                saved = versions.save_tracks(root, ["v"], "two recordings")
                self.assertNotIn("warning", saved)
                if locked:
                    project.unlock_track(root, "v")
                sf.write(root / "takes" / "b.wav", tone(660), S, subtype="FLOAT")
                clips = self.clips(root)
                clips[1]["gain_db"] = -6.0
                project.update_track(root, "v", clips=clips)
                pane = versions.prepare_pane(root, saved["commit"], ["v"], "mix", fresh=True)
                self.assertFalse(pane["partial"], pane.get("failed"))
                x = sf.read(versions.audio_path(root, pane["audio"]), dtype="float32", always_2d=True)[0]
                self.assertEqual((pitch(x, 0.5), pitch(x, 8.5)), (440.0, 880.0))
                versions.restore_scope(root, saved["commit"], ["v"])
                self.assertEqual(self.heard(root), (440.0, 880.0))
                self.assertTrue(self.clips(root)[1]["source"].startswith("takes/restored/"), self.clips(root))
                self.assertEqual(pitch(sf.read(root / "takes" / "b.wav", dtype="float32", always_2d=True)[0], 0.5), 660.0)
                self.assertEqual(project.verify_locks(root), [] if not locked else ["v"])

    def test_a_comp_over_three_recordings_through_lock_compare_restore_and_clean_up(self):
        root = self.song()
        sf.write(root / "takes" / "c.wav", tone(660), S, subtype="FLOAT")
        self.add(root, start_bar=2)
        self.add(root, start_bar=4, source="takes/c.wav")
        clip_edit.edit(root, "v", [{"op": "crossfade", "clip": "c1", "with": "c2", "shape": "equal_power"},
                                   {"op": "crossfade", "clip": "c2", "with": "c3", "shape": "equal_power"}])
        comp = self.stem(root)
        self.assertEqual((pitch(comp, 1.0), pitch(comp, 7.0), pitch(comp, 11.0)), (440.0, 880.0, 660.0))
        recordings = {name: (root / "takes" / name).read_bytes() for name in ("a.wav", "b.wav", "c.wav")}
        project.lock_track(root, "v")
        self.assertEqual(project.verify_locks(root), ["v"])
        # Compare: the working copy and the saved version both play the comp.
        copy_of = Path(self.temp.name) / "copy"
        (copy_of / "takes").mkdir(parents=True)
        versions._working_copy(root, copy_of)
        np.testing.assert_array_equal(self.stem(copy_of), comp)
        saved = versions.save_tracks(root, ["v"], "the comp")
        self.assertNotIn("warning", saved)
        # Clean up: two renders, the older one given up as far as the list offers.
        for tag in ("old", "studio"):
            daw.render_song(root, tag=tag, measure_loudness=False)
        for tag in ("old", "studio"):
            receipt = root / "renders" / tag / "render_receipt.json"
            then = time.time() - (7200 if tag == "old" else 3600)
            os.utime(receipt, (then, then))
        listed = storage.plan(root, drop=True)
        storage.clean(root, listed["id"], drop=True)
        self.assertEqual({name: (root / "takes" / name).read_bytes() for name in recordings}, recordings)
        np.testing.assert_array_equal(self.stem(root), comp)
        # Restore: the comp comes back after its third clip was taken out.
        project.unlock_track(root, "v")
        clip_edit.edit(root, "v", [{"op": "remove", "clip": "c3"}])
        versions.restore_scope(root, saved["commit"], ["v"])
        np.testing.assert_array_equal(self.stem(root), comp)
        self.assertEqual(project.verify_locks(root), ["v"])


class KeptOnce(Songs):
    """A clip's recording taken into recordings/, which Git does not hold."""

    def added(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        outside = Path(self.temp.name) / "chorus.wav"
        sf.write(outside, tone(550, 2.0), S, subtype="FLOAT")
        clip = clip_edit.edit(root, "v", [{"op": "add", "file": str(outside), "start_bar": 4}])["clips"][-1]
        return root, clip["source"]

    def said(self, root):
        return [(row["kind"], row["text"].split()[0]) for row in project.song_notices(root, project.load_song(root))
                if row["kind"].startswith("recording_")]

    def test_a_missing_or_changed_recording_of_a_clip_is_told(self):
        root, rel = self.added()
        self.assertTrue(rel.startswith("recordings/chorus-"), rel)
        self.assertEqual(self.said(root), [])
        sound = (root / rel).read_bytes()
        (root / rel).unlink()
        self.assertEqual(self.said(root), [("recording_missing", Path(rel).name)])
        sf.write(root / rel, tone(660, 2.0), S, subtype="FLOAT")
        self.assertEqual(self.said(root), [("recording_changed", Path(rel).name)])
        (root / rel).write_bytes(sound)
        self.assertEqual(self.said(root), [])

    def test_a_saved_version_lists_the_recording_of_a_clip_and_needs_it(self):
        root, rel = self.added()
        sound = (root / rel).read_bytes()
        commit = project.snapshot(root, "with the chorus")
        listed = json.loads(project._git(root, "show", f"{commit}:recordings.json").stdout)
        self.assertEqual(listed[rel], {"sha256": hashlib.sha256(sound).hexdigest(), "bytes": len(sound)})
        self.assertEqual(project._git(root, "ls-files", "--", "recordings").stdout, "")
        whole = versions.prepare(root, commit)
        self.assertFalse(whole["partial"], whole.get("failed"))
        x = sf.read(versions.audio_path(root, whole["audio"]), dtype="float32", always_2d=True)[0]
        self.assertEqual(pitch(x, 8.5), 550.0)

    def test_a_track_snapshot_names_the_recording_of_a_clip_and_brings_the_clip_back(self):
        for locked in (False, True):
            with self.subTest(locked=locked):
                root, rel = self.added()
                sound = (root / rel).read_bytes()
                if locked:
                    project.lock_track(root, "v")
                saved = versions.save_tracks(root, ["v"], "with the chorus")
                manifest = versions._manifest(root, versions._resolve(root, saved["commit"]))
                self.assertEqual(manifest["sources"]["v"]["clips"], {rel: hashlib.sha256(sound).hexdigest()})
                self.assertNotIn(rel, project._git(root, "ls-tree", "-r", "--name-only", saved["commit"]).stdout)
                if locked:
                    project.unlock_track(root, "v")
                clip_edit.edit(root, "v", [{"op": "remove", "clip": "c2"}])
                pane = versions.prepare_pane(root, saved["commit"], ["v"], "mix", fresh=True)
                self.assertFalse(pane["partial"], pane.get("failed"))
                (root / rel).unlink()
                before = (root / "song.json").read_bytes()
                with self.assertRaisesRegex(FileNotFoundError, "is missing"):
                    versions.restore_scope(root, saved["commit"], ["v"])
                sf.write(root / rel, tone(660, 2.0), S, subtype="FLOAT")
                with self.assertRaisesRegex(ValueError, "was changed by another program"):
                    versions.restore_scope(root, saved["commit"], ["v"])
                self.assertEqual((root / "song.json").read_bytes(), before)
                (root / rel).write_bytes(sound)
                versions.restore_scope(root, saved["commit"], ["v"])
                self.assertEqual(self.clips(root)[1]["source"], rel)
                self.assertEqual(pitch(self.stem(root), 8.5), 550.0)
                self.assertEqual(project.verify_locks(root), ["v"] if locked else [])


class Steps(Songs):
    """Undo, taking a step back and switching versions, with a clip that has a recording of its own."""

    PERSON = {"kind": "person"}
    AGENT = {"kind": "agent", "name": "Codex", "id": "mcp-1"}

    def heard(self, root):
        x = self.stem(root)
        return pitch(x, 0.5), pitch(x, 8.5)

    def two(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        with history.acting(self.PERSON):
            self.add(root, trim_end_s=2.0)
        return root

    def test_undo_and_redo_of_a_clip_given_its_own_recording(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        plain = (root / "song.json").read_bytes()
        with history.acting(self.PERSON):
            self.add(root, trim_end_s=2.0)
            added = (root / "song.json").read_bytes()
            project.undo(root)
            self.assertEqual((root / "song.json").read_bytes(), plain)
            project.redo(root)
        self.assertEqual((root / "song.json").read_bytes(), added)
        self.assertEqual(self.heard(root), (440.0, 880.0))

    def test_taking_the_clip_back_leaves_another_writers_work(self):
        root = self.song(clips=[{"id": "c1", "start_bar": 0, "trim_end_s": 2.0}])
        with history.acting(self.PERSON):
            self.add(root, trim_end_s=2.0)
        step = project.step_list(root)["last"]
        with history.acting(self.AGENT):
            project.update_track(root, "v", gain_db=-3.0)
        with history.acting(self.PERSON):
            project.take_back(root, [step])
        song = json.loads((root / "song.json").read_bytes())
        self.assertEqual([c["id"] for c in song["tracks"]["v"]["clips"]], ["c1"])
        self.assertEqual((song["tracks"]["v"]["gain_db"], "needs" in song), (-3.0, False))

    def test_an_undo_is_refused_while_the_clips_recording_is_gone(self):
        root = self.two()
        with history.acting(self.PERSON):
            clip_edit.edit(root, "v", [{"op": "remove", "clip": "c2"}])
        with history.acting(self.AGENT):
            project.update_track(root, "v", gain_db=-3.0)  # or the song from before would return as it was
        sound = (root / "takes/b.wav").read_bytes()
        (root / "takes/b.wav").unlink()
        before = (root / "song.json").read_bytes()
        with history.acting(self.PERSON), self.assertRaisesRegex(history.Refused, "its file is gone"):
            project.undo(root)
        self.assertEqual((root / "song.json").read_bytes(), before)
        (root / "takes/b.wav").write_bytes(sound)
        with history.acting(self.PERSON):
            project.undo(root)
        self.assertEqual(self.heard(root), (440.0, 880.0))

    def switched(self):
        """Two saved versions that differ only in the sound of the second clip's recording."""
        root = self.two()
        first = project.snapshot(root, "first")
        sf.write(root / "takes/b.wav", tone(660), S, subtype="FLOAT")
        project.snapshot(root, "second")
        with history.acting(self.PERSON):
            project.restore_snapshot(root, first)
        self.assertEqual(self.heard(root), (440.0, 880.0))
        return root

    def test_undo_of_a_switch_of_versions_brings_the_clips_recording_back_and_redo_again(self):
        root = self.switched()
        with history.acting(self.PERSON):
            project.undo(root)
            self.assertEqual(self.heard(root), (440.0, 660.0))
            project.redo(root)
        self.assertEqual(self.heard(root), (440.0, 880.0))

    def test_a_locked_clips_recording_is_not_replaced_by_an_undo(self):
        root = self.switched()
        with history.acting(self.AGENT):
            project.lock_track(root, "v")
        with history.acting(self.PERSON), self.assertRaisesRegex(history.Refused, "locked"):
            project.undo(root)
        self.assertEqual(self.heard(root), (440.0, 880.0))
        self.assertEqual(project.verify_locks(root), ["v"])


if __name__ == "__main__":
    unittest.main()
