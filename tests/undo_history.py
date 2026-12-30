"""Undo history: every edit is one step, note-only edits count, the newest edits survive
the history limit, an undone track takes its MIDI file with it, and a write stopped part
way leaves the old bytes whole."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import midi_ops
import project


class SongCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "song"
        project.init_song(self.root, name="Made Up", bpm=120.0, bars=4)

    def journal(self):
        return json.loads((self.root / ".paw_cache/undo/journal.json").read_text(encoding="utf-8"))

    def write_notes(self, path, pitches):
        notes = [midi_ops.Note(i, 1, pitch, 100) for i, pitch in enumerate(pitches)]
        midi_ops.write_midi(midi_ops.MidiDocument(960, 120, (4, 4), notes, []), path)

    def test_a_note_only_edit_is_its_own_undo_step(self):
        self.write_notes(self.root / "midi/lead.mid", [60])
        project.add_track(self.root, "lead", "midi", "midi/lead.mid", engine={"type": "synth", "name": "saw"})
        song = project.load_song(self.root)
        song["tracks"]["lead"]["gain_db"] = -6.0
        project.save_song(self.root, song)
        before_notes = (self.root / "midi/lead.mid").read_bytes()
        with project.edit_transaction(self.root, "edit notes"):
            self.write_notes(self.root / "midi/lead.mid", [64, 67, 71])
        after_notes = (self.root / "midi/lead.mid").read_bytes()
        self.assertNotEqual(before_notes, after_notes)
        project.undo(self.root)
        restored = project.load_song(self.root)
        self.assertEqual(restored["tracks"]["lead"]["gain_db"], -6.0, "Undo took back more than the note edit")
        self.assertEqual((self.root / "midi/lead.mid").read_bytes(), before_notes)
        project.redo(self.root)
        self.assertEqual((self.root / "midi/lead.mid").read_bytes(), after_notes)

    def test_undo_removes_the_midi_file_of_an_undone_track(self):
        with project.edit_transaction(self.root, "add a track"):
            self.write_notes(self.root / "midi/extra.mid", [60, 62])
            project.add_track(self.root, "extra", "midi", "midi/extra.mid", engine={"type": "synth", "name": "saw"})
        self.assertTrue((self.root / "midi/extra.mid").is_file())
        project.undo(self.root)
        self.assertEqual(list((self.root / "midi").glob("*.mid")), [])
        self.assertNotIn("extra", project.load_song(self.root)["tracks"])

    def test_the_newest_edits_survive_the_history_limit(self):
        limit = project.HISTORY_LIMIT
        for i in range(1, limit + 2):
            song = project.load_song(self.root)
            song["name"] = f"edit {i}"
            project.save_song(self.root, song)
        for step in (limit, limit - 1, limit - 2):
            project.undo(self.root)
            self.assertEqual(project.load_song(self.root)["name"], f"edit {step}")
            self.assertLessEqual(len(self.journal()["states"]), limit)

    def test_a_write_stopped_part_way_keeps_the_old_bytes(self):
        target = self.root / "midi/atomic.mid"
        old = b"old complete bytes"
        target.write_bytes(old)
        real_fdopen = os.fdopen
        real_open = open

        class Half:
            def __init__(self, handle):
                self.handle = handle

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                self.handle.close()
                return False

            def write(self, data):
                self.handle.write(data[: max(1, len(data) // 2)])
                self.handle.flush()
                raise OSError(28, "No space left on device")

        def writing(mode):
            return "w" in mode or "a" in mode or "+" in mode

        def broken_fdopen(fd, mode="r", *args, **kwargs):
            handle = real_fdopen(fd, mode, *args, **kwargs)
            return Half(handle) if writing(mode) else handle

        def broken_open(path, mode="r", *args, **kwargs):
            handle = real_open(path, mode, *args, **kwargs)
            return Half(handle) if writing(mode) else handle

        with patch("os.fdopen", broken_fdopen), patch("builtins.open", broken_open):
            with self.assertRaises(OSError):
                project._write_bytes(target, b"new bytes " * 100)
        self.assertEqual(target.read_bytes(), old)
        self.assertEqual(list(target.parent.glob(".atomic.mid.*.tmp")), [])


if __name__ == "__main__":
    unittest.main()
