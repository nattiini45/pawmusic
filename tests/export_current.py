"""A receipt says "current" only for the files the sound was made from, and a damaged cached file is made again."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
import daw
import midi_ops
import native_tools
import project

S = daw.S


def tone(hz, seconds=8.0, level=0.3):
    v = (np.sin(2 * np.pi * hz * np.arange(int(seconds * S)) / S) * level).astype(np.float32)
    return np.stack([v, v], axis=1)


class CurrentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for name in ("current_branch", "current_commit"):
            mock = patch.object(project, name, return_value="test")
            mock.start()
            self.addCleanup(mock.stop)

    def song(self, rate=S, core=False):
        d = self.root / "Song"
        project.init_song(d, name="Current", bpm=120.0, bars=4)
        sf.write(str(d / "stems/pad.wav"), tone(220)[:: S // rate], rate, subtype="FLOAT")
        project.add_track(d, "pad", "stem", "stems/pad.wav")
        self.notes(d, 60)
        project.add_track(d, "lead", "midi", "midi/lead.mid", engine={"type": "synth", "name": "saw", "params": {}})
        song = project.load_song(d)
        song["master"]["ceiling_db"] = None
        if core:
            song["master"]["mix"] = "core"
        project.save_song(d, song)
        return d

    def notes(self, d, pitch):
        (d / "midi").mkdir(exist_ok=True)
        midi_ops.from_json({"bpm": 120, "notes": [{"beat": 0, "dur": 8, "pitch": pitch, "vel": 100}]}, d / "midi/lead.mid")

    def render(self, d, tag="t", **options):
        return daw.render_song(d, tag=tag, encode_flac=False, measure_loudness=False, **options)

    def audio(self, d, tag="t", name="master.wav"):
        return sf.read(d / "renders" / tag / name, dtype="float32", always_2d=True)[0]

    def stale(self, d, why):
        with self.assertRaisesRegex(ValueError, why):
            daw._export_files(d.resolve(), "t")

    def test_a_replaced_reference_recording_makes_the_render_stale(self):
        d = self.song()
        sf.write(str(d / "stems/ref.wav"), tone(400), S, subtype="FLOAT")
        song = project.load_song(d)
        song["master"]["reference"] = {"path": "stems/ref.wav", "match": ["rms"], "amount": 1.0}
        project.save_song(d, song)
        self.render(d)
        self.assertEqual(len(daw._export_files(d.resolve(), "t")), 2)
        sf.write(str(d / "stems/ref.wav"), tone(400, level=0.05), S, subtype="FLOAT")
        self.stale(d, "reference recording")

    def test_notes_saved_while_the_render_runs_are_not_passed_off_as_the_sound(self):
        d = self.song()
        printing = daw._render_raw_track
        saved = []

        def save_new_notes_after_the_lead_is_printed(root, track, *args, **kwargs):
            raw = printing(root, track, *args, **kwargs)
            if track["kind"] == "midi" and not saved:
                saved.append(True)
                self.notes(d, 67)
            return raw

        with patch.object(daw, "_render_raw_track", save_new_notes_after_the_lead_is_printed):
            receipt = self.render(d)
        fresh = self.render(d, "fresh", use_cache=False)
        self.assertEqual(fresh.get("changed_during_render"), None)
        heard_new = np.array_equal(self.audio(d), self.audio(d, "fresh"))
        # Either the render holds the new notes and says it changed, or it says it is not current.
        self.assertIn("the notes of track lead", receipt["changed_during_render"])
        self.assertTrue(any("Changed while the render ran" in w for w in receipt["warnings"]))
        self.stale(d, "notes of track lead")
        # The stem kept for the new notes holds the new notes.
        self.assertTrue(heard_new)

    def test_notes_saved_and_taken_back_while_the_render_runs_are_noticed(self):
        d = self.song()
        printing = daw._render_raw_track
        calls = []

        def save_then_undo(root, track, *args, **kwargs):
            if track["kind"] != "midi" or calls:
                return printing(root, track, *args, **kwargs)
            calls.append(True)
            before = (d / "midi/lead.mid").read_bytes()
            self.notes(d, 67)
            raw = printing(root, track, *args, **kwargs)
            (d / "midi/lead.mid").write_bytes(before)
            return raw

        with patch.object(daw, "_render_raw_track", save_then_undo):
            receipt = self.render(d)
        self.render(d, "fresh", use_cache=False)
        same = np.array_equal(self.audio(d), self.audio(d, "fresh"))
        self.assertTrue(same or "the notes of track lead" in receipt.get("changed_during_render", []),
                        "the undone notes are in the export and the receipt calls it current")

    def damage(self, path):
        with sf.SoundFile(str(path)) as f:
            data_bytes = f.frames * f.channels * 4
        with open(path, "r+b") as f:
            f.seek(-data_bytes + data_bytes // 3, 2)
            f.write(bytes(S * 8))  # a second of zeros in the middle

    def check_damaged(self, d, pattern):
        first = self.render(d)
        truth = self.audio(d)
        found = list((d / ".paw_cache").glob(pattern))
        self.assertTrue(found, pattern)
        for path in found:
            self.damage(path)
        second = self.render(d)
        worst = np.abs(self.audio(d) - truth)
        where = np.unravel_index(worst.argmax(), worst.shape)
        self.assertEqual(float(worst.max()), 0.0, f"{pattern}: {worst.max():.4f} at sample {where[0]}, channel {where[1]}")
        self.assertEqual(second["master_peak_dbfs"], first["master_peak_dbfs"])

    def test_a_damaged_stem_is_printed_again(self):
        self.check_damaged(self.song(), "lead_*.wav")

    def test_a_damaged_stem_is_printed_again_in_a_core_mix(self):
        d = self.song(core=True)
        self.check_damaged(d, "pad_*.wav")

    def test_a_damaged_converted_source_is_converted_again(self):
        d = self.song(rate=24000)
        self.render(d)
        for path in (d / ".paw_cache").glob("pad_*.wav"):
            path.unlink()  # so that the stem is printed again, from the converted source
        truth = self.audio(d)
        converted = list((d / ".paw_cache").glob("source48_*.wav"))
        self.assertTrue(converted)
        self.damage(converted[0])
        self.render(d)
        self.assertEqual(float(np.abs(self.audio(d) - truth).max()), 0.0)

    def test_a_damaged_tool_recording_is_made_again(self):
        cache = self.root / "cache"
        cache.mkdir()
        kept = native_tools.keep_sound(cache, tone(300, 0.5))
        truth = kept.read_bytes()
        kept.write_bytes(truth[:100] + bytes(400) + truth[500:])
        self.assertEqual(native_tools.keep_sound(cache, tone(300, 0.5)).read_bytes(), truth)


if __name__ == "__main__":
    unittest.main()
