"""Old renders are packed losslessly, come back byte for byte, and nothing he made is lost."""
from __future__ import annotations

import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf

TOOLS = Path(__file__).resolve().parents[1] / "Tools"
sys.path.insert(0, str(TOOLS))
import daw
import midi_ops
import note_check_song
import processed
import project
import recordings
import storage

HOUR = 3600


def digest(path: Path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def snapshot_tree(root: Path, *parts: str) -> dict:
    base = root.joinpath(*parts)
    return {p.relative_to(root).as_posix(): digest(p) for p in sorted(base.rglob("*")) if p.is_file()}


class SongCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / "song"
        project.init_song(self.root, name="Made Up Tune", bars=2)
        self.track("lead", "saw", 69)
        self.track("bass", "sub_bass", 45)
        project.snapshot(self.root, "made up")

    def track(self, name, synth, pitch):
        notes = [midi_ops.Note(beat, 0.5, pitch + beat % 3, 90) for beat in range(8)]
        midi_ops.write_midi(midi_ops.MidiDocument(960, 120, (4, 4), notes, []), self.root / "midi" / f"{name}.mid")
        project.add_track(self.root, name, "midi", f"midi/{name}.mid", engine={"type": "synth", "name": synth})
        song = project.load_song(self.root)
        song["tracks"][name]["sends"] = {"room": -12.0}
        project.save_song(self.root, song)

    def render(self, tag, **kw):
        return daw.render_song(self.root, tag=tag, **dict(dict(measure_loudness=False), **kw))

    def age(self, *tags, hours=2):
        then = time.time() - hours * HOUR
        for tag in tags:
            receipt = self.root / "renders" / tag / "render_receipt.json"
            os.utime(receipt, (then, then))
            mark = self.root / ".pawmusic" / "seen" / tag
            if mark.exists():
                os.utime(mark, (then, then))
            then += 1

    def two_renders(self):
        self.render("old")
        self.render("studio")
        self.age("old", "studio")
        return snapshot_tree(self.root, "renders", "old")

    def wavs(self, tag):
        return sorted(p.relative_to(self.root / "renders" / tag).as_posix()
                      for p in (self.root / "renders" / tag).rglob("*.wav"))

    def clean(self, **kw):
        listed = storage.plan(self.root, **kw)
        return storage.clean(self.root, listed["id"], **kw)


class PackTests(SongCase):
    def test_a_packed_render_comes_back_byte_identical(self):
        before = self.two_renders()
        result = self.clean()
        self.assertEqual(self.wavs("old"), [])
        self.assertTrue((self.root / "renders/old/master.flac").is_file())
        self.assertTrue((self.root / "renders/old/render_receipt.json").is_file())
        self.assertGreater(result["freed"], 0)
        storage.restore(self.root, "old")
        after = snapshot_tree(self.root, "renders", "old")
        after.pop("renders/old/packed.json", None)
        self.assertEqual(after, before)

    def test_identical_track_files_are_stored_once(self):
        self.render("old")
        self.render("older")
        self.render("studio")
        self.age("old", "older", "studio")
        self.clean()
        packs = list((self.root / "renders/.store").glob("*.paw1"))
        self.assertEqual(len(packs), 4)  # two stems, one return, one master for both old renders

    def test_the_newest_render_stays_complete(self):
        self.two_renders()
        before = snapshot_tree(self.root, "renders", "studio")
        self.clean()
        self.assertEqual(snapshot_tree(self.root, "renders", "studio"), before)

    def test_listing_changes_nothing(self):
        self.two_renders()
        before = snapshot_tree(self.root, "renders")
        listed = storage.plan(self.root)
        self.assertEqual(snapshot_tree(self.root, "renders"), before)
        self.assertEqual([a["tag"] for a in listed["actions"] if a["kind"] == "pack"], ["old"])

    def test_a_list_that_no_longer_matches_deletes_nothing(self):
        self.two_renders()
        listed = storage.plan(self.root)
        self.render("another")
        self.age("another")
        self.render("studio")
        self.age("studio")
        with self.assertRaises(storage.StalePlan):
            storage.clean(self.root, listed["id"])
        self.assertTrue(self.wavs("old"))



class RecipeTests(SongCase):
    def test_dropped_track_files_are_rendered_back_byte_identical(self):
        before = self.two_renders()
        self.clean(drop=True)
        folder = self.root / "renders/old"
        self.assertEqual(self.wavs("old"), ["master.wav"] if (folder / "master.wav").is_file() else [])
        self.assertEqual(storage.usage(self.root)["renders"][-1]["state"], "recipe")
        done = storage.restore(self.root, "old")
        self.assertEqual(done["differs"], [])
        after = snapshot_tree(self.root, "renders", "old")
        after.pop("renders/old/packed.json")
        self.assertEqual(after, before)

    def test_an_old_song_state_is_rendered_back_after_the_song_moved_on(self):
        before = self.two_renders()
        song = project.load_song(self.root)
        song["tracks"]["lead"]["gain_db"] = -9.0
        project.save_song(self.root, song)
        midi_ops.write_midi(midi_ops.MidiDocument(960, 120, (4, 4), [midi_ops.Note(0, 2, 72, 100)], []),
                            self.root / "midi/bass.mid")
        self.clean(drop=True)
        storage.restore(self.root, "old")
        self.assertEqual(digest(self.root / "renders/old/stems/lead.wav"), before["renders/old/stems/lead.wav"])
        self.assertEqual(digest(self.root / "renders/old/stems/bass.wav"), before["renders/old/stems/bass.wav"])

    def test_after_an_engine_change_the_tracks_come_back_and_say_they_differ(self):
        before = self.two_renders()
        self.clean(drop=True)
        master = digest(self.root / "renders/old/master.flac")
        real = daw.render_song

        def newer(song_dir, *args, **kw):
            song = project.load_song(Path(song_dir))
            song["tracks"]["lead"]["gain_db"] = -0.5
            project.save_song(Path(song_dir), song)
            return real(song_dir, *args, **kw)

        with patch.object(daw, "render_song", newer):
            done = storage.restore(self.root, "old")
        self.assertIn("stems/lead.wav", done["differs"])
        self.assertNotIn("stems/bass.wav", done["differs"])
        self.assertEqual(digest(self.root / "renders/old/master.flac"), master)
        self.assertEqual(digest(self.root / "renders/old/stems/bass.wav"), before["renders/old/stems/bass.wav"])
        self.age("old", hours=3)
        self.clean()
        self.assertEqual(self.wavs("old"), [])

    def test_the_finished_song_stays_packed_when_its_flac_is_not_the_one_written(self):
        self.two_renders()
        self.clean()
        (self.root / "renders/old/master.flac").write_bytes(b"not the finished song")
        self.clean(drop=True)
        self.assertTrue(storage.entry(self.root / "renders/old", "master.wav")["pack"])
        self.assertIsNone(storage.entry(self.root / "renders/old", "stems/lead.wav")["pack"])

    def test_a_changed_recording_keeps_the_track_files(self):
        tone = np.sin(np.arange(24000) / 9.0)[:, None] * np.array([[0.2, 0.1]])
        sf.write(self.root / "stems" / "voice.wav", tone, 48000, subtype="FLOAT")
        project.add_track(self.root, "voice", "stem", "stems/voice.wav")
        before = self.two_renders()
        sf.write(self.root / "stems" / "voice.wav", tone * 0.5, 48000, subtype="FLOAT")
        self.clean(drop=True)
        storage.restore(self.root, "old")
        self.assertEqual(digest(self.root / "renders/old/stems/voice.wav"), before["renders/old/stems/voice.wav"])

    def test_a_recording_is_kept_with_the_recipe(self):
        tone = np.sin(np.arange(24000) / 9.0)[:, None] * np.array([[0.2, 0.1]])
        sf.write(self.root / "stems" / "voice.wav", tone, 48000, subtype="FLOAT")
        project.add_track(self.root, "voice", "stem", "stems/voice.wav")
        before = self.two_renders()
        self.clean(drop=True)
        self.assertNotIn("stems/voice.wav", self.wavs("old"))
        (self.root / "stems" / "voice.wav").unlink()
        storage.restore(self.root, "old")
        self.assertEqual(digest(self.root / "renders/old/stems/voice.wav"), before["renders/old/stems/voice.wav"])

    def test_a_cleanup_puts_no_recording_into_git_and_names_one_that_is_gone(self):
        noise = (np.random.default_rng(5).standard_normal((480000, 2)) * 0.1).astype(np.float32)
        sf.write(self.root / "stems" / "take.wav", noise, 48000, subtype="FLOAT")
        rel = recordings.keep(self.root, self.root / "stems" / "take.wav", "voice")
        (self.root / "stems" / "take.wav").unlink()
        project.add_track(self.root, "voice", "stem", rel)
        before = self.two_renders()
        recording = self.root / rel
        git = lambda *args: subprocess.run(["git", "-C", str(self.root), *args], capture_output=True, text=True)
        git_bytes = lambda: sum(path.stat().st_size for path in (self.root / ".git").rglob("*") if path.is_file())
        held = git_bytes()
        self.clean(drop=True)
        self.assertNotIn("stems/voice.wav", self.wavs("old"))
        self.assertLess(git_bytes() - held, recording.stat().st_size // 2)
        blob = git("hash-object", "--no-filters", "--", rel).stdout.strip()
        self.assertNotEqual(git("cat-file", "-e", blob).returncode, 0)
        recipe = json.loads((self.root / "renders/old/render_receipt.json").read_text(encoding="utf-8"))["recipe"]
        self.assertEqual(recipe["recordings"], {rel: {"sha256": digest(recording), "bytes": recording.stat().st_size}})

        dropped = snapshot_tree(self.root, "renders", "old")
        aside = self.root.parent / "aside.wav"
        shutil.move(recording, aside)
        with self.assertRaisesRegex(storage.Unrebuildable, recording.name + " is missing"):
            storage.restore(self.root, "old")
        sf.write(recording, noise * 0.5, 48000, subtype="FLOAT")
        with self.assertRaisesRegex(storage.Unrebuildable, recording.name + " has changed"):
            storage.restore(self.root, "old")
        self.assertEqual(snapshot_tree(self.root, "renders", "old"), dropped)
        shutil.move(aside, recording)
        storage.restore(self.root, "old")
        self.assertEqual(digest(self.root / "renders/old/stems/voice.wav"), before["renders/old/stems/voice.wav"])

    def test_a_cleanup_says_a_recording_removed_before_it_is_missing(self):
        tone = np.sin(np.arange(24000) / 9.0)[:, None] * np.array([[0.2, 0.1]])
        sf.write(self.root / "stems" / "take.wav", tone, 48000, subtype="FLOAT")
        rel = recordings.keep(self.root, self.root / "stems" / "take.wav", "voice")
        project.add_track(self.root, "voice", "stem", rel)
        self.two_renders()
        (self.root / rel).unlink()
        result = self.clean(drop=True)
        self.assertIn(Path(rel).name + " is missing", result["failed"][0]["why"])

    def with_a_recording(self):
        tone = np.sin(np.arange(24000) / 9.0)[:, None] * np.array([[0.2, 0.1]])
        sf.write(self.root / "stems" / "voice.wav", tone, 48000, subtype="FLOAT")
        project.add_track(self.root, "voice", "stem", "stems/voice.wav")
        return self.two_renders()

    def git_gives_up_on_recordings(self):
        import versions
        real = versions._git_bytes

        def timed_out(root, *args, **kw):
            if args[0] == "hash-object" and "stems/voice.wav" in args:
                raise RuntimeError("git hash-object timed out")
            return real(root, *args, **kw)

        return patch.object(versions, "_git_bytes", timed_out)

    def test_the_track_files_stay_when_git_does_not_take_a_recording(self):
        before = self.with_a_recording()
        with self.git_gives_up_on_recordings():
            result = self.clean(drop=True)
        self.assertIn("timed out", result["failed"][0]["why"])
        self.assertNotIn("recipe", [row["state"] for row in storage.usage(self.root)["renders"]])
        storage.restore(self.root, "old")
        self.assertEqual(digest(self.root / "renders/old/stems/voice.wav"), before["renders/old/stems/voice.wav"])

    def test_without_a_master_flac_the_finished_song_stays_packed(self):
        self.render("old", encode_flac=False)
        self.render("studio")
        self.age("old", "studio")
        master = digest(self.root / "renders/old/master.wav")
        self.clean(drop=True)
        self.assertEqual(storage.entry(self.root / "renders/old", "master.wav")["pack"], master)
        storage.restore(self.root, "old", ["master.wav"])
        self.assertEqual(digest(self.root / "renders/old/master.wav"), master)

    def test_nothing_is_dropped_when_the_rebuild_does_not_match(self):
        self.two_renders()
        self.clean()
        real = daw.render_song

        def different(song_dir, *args, **kw):
            song = project.load_song(Path(song_dir))
            song["tracks"]["lead"]["gain_db"] = -3.0
            project.save_song(Path(song_dir), song)
            return real(song_dir, *args, **kw)

        with patch.object(daw, "render_song", different):
            result = self.clean(drop=True)
        self.assertTrue(any("did not match" in f["why"] for f in result["failed"]))
        storage.restore(self.root, "old")
        self.assertTrue((self.root / "renders/old/stems/lead.wav").is_file())

    def test_an_outside_instrument_is_never_dropped(self):
        self.two_renders()
        receipt = self.root / "renders/old/render_receipt.json"
        import json
        data = json.loads(receipt.read_text(encoding="utf-8"))
        data["recipe"]["why"] = "lead plays an instrument that may sound different each time"
        receipt.write_text(json.dumps(data), encoding="utf-8")
        self.age("old")
        listed = storage.plan(self.root, drop=True)
        self.assertNotIn("drop", [a["kind"] for a in listed["actions"]])
        self.assertIn("different each time", " ".join(k["why"] for k in listed["kept"]))

    def test_the_recipe_refs_survive_snapshot_branch_checkout_and_restore(self):
        self.two_renders()
        refs = lambda: subprocess.run(["git", "-C", str(self.root), "for-each-ref", "refs/pawmusic/renders/"],
                                      capture_output=True, text=True, check=True).stdout
        had = refs()
        self.assertTrue(had)
        project.snapshot(self.root, "one")
        project.branch(self.root, "try")
        project.snapshot(self.root, "two")
        project.checkout(self.root, "try")
        project.restore_snapshot(self.root, "HEAD~1")
        subprocess.run(["git", "-C", str(self.root), "gc", "--prune=now", "--quiet"], check=True)
        self.assertEqual(refs(), had)
        log = subprocess.run(["git", "-C", str(self.root), "log", "--all", "--oneline"], capture_output=True, text=True)
        self.assertEqual(log.returncode, 0, log.stderr)


class LimitTests(SongCase):
    def make(self):
        for tag in ("first", "second", "studio"):
            self.render(tag)
        self.age("first", "second", "studio")

    def states(self):
        return {row["tag"]: row["state"] for row in storage.usage(self.root)["renders"]}

    def test_without_a_limit_nothing_is_dropped_on_its_own(self):
        self.make()
        self.clean()
        self.render("studio")
        self.age("first", "second", "studio")
        storage.tidy(self.root)
        self.assertNotIn("recipe", self.states().values())

    def test_over_a_chosen_limit_the_oldest_packed_renders_drop_first(self):
        self.make()
        self.clean()
        need = storage.usage(self.root)["total"] - storage._processed_bytes(self.root) - 1
        storage._save_settings(self.root, limit_gb=need / storage.GB)
        storage.tidy(self.root)
        self.assertEqual(self.states(), {"first": "recipe", "second": "packed", "studio": "complete"})

    def test_a_limit_leaves_a_render_whose_drop_fails(self):
        self.make()
        self.clean()
        storage._save_settings(self.root, limit_gb=0.000001)
        for failure in (RuntimeError("git write-tree failed: made up"), OSError(errno.ENOSPC, "No space left on device")):
            import versions
            real = versions._git_bytes

            def failing(root, *args, **kw):
                if args[0] == "ls-tree":
                    raise failure
                return real(root, *args, **kw)

            with patch.object(versions, "_git_bytes", failing):
                result = storage.tidy(self.root)
            self.assertTrue(result["failed"])
            self.assertTrue(result["over_limit"])
            self.assertNotIn("recipe", self.states().values())

    def test_the_list_names_what_a_limit_would_drop(self):
        self.make()
        self.assertEqual(storage.plan(self.root, limit_gb=8)["limit_drops"], [])
        listed = storage.plan(self.root, limit_gb=0.000001)
        self.assertEqual([d["tag"] for d in listed["limit_drops"]], ["first", "second"])
        self.assertGreater(listed["frees"], storage.plan(self.root)["frees"])
        storage.clean(self.root, listed["id"], limit_gb=0.000001)
        self.assertEqual(self.states(), {"first": "recipe", "second": "recipe", "studio": "complete"})

    def test_the_list_counts_a_pack_two_renders_share_only_once(self):
        self.make()
        self.clean()
        listed = storage.plan(self.root, drop=True)
        self.assertEqual(listed["frees"], storage.clean(self.root, listed["id"], drop=True)["freed"])

    def test_the_list_says_what_a_limit_will_really_free(self):
        self.make()
        self.clean()
        listed = storage.plan(self.root, limit_gb=0.000001)
        self.assertEqual(listed["frees"], storage.clean(self.root, listed["id"], limit_gb=0.000001)["freed"])

    def test_a_cleanup_drops_no_render_its_list_did_not_name(self):
        self.make()
        storage._limit_drops, named = (lambda *args: []), storage._limit_drops
        self.addCleanup(setattr, storage, "_limit_drops", named)
        result = self.clean(limit_gb=0.000001)
        self.assertNotIn("recipe", self.states().values())
        self.assertTrue(result["over_limit"])

    def test_a_limit_never_touches_what_stays_complete(self):
        self.make()
        storage.keep(self.root, "first")
        before = snapshot_tree(self.root, "renders", "first")
        self.clean(limit_gb=0.000001)
        self.assertEqual(snapshot_tree(self.root, "renders", "first"), before)
        self.assertEqual(self.states()["studio"], "complete")
        self.assertEqual(self.states()["second"], "recipe")


class NeverTouchedTests(SongCase):
    def test_kept_ai_held_recent_newest_and_studio_renders_stay_complete(self):
        for tag in ("kept", "ai", "held", "recent", "plain", "studio", "newest"):
            self.render(tag)
        self.age("kept", "ai", "held", "recent", "plain", "studio", "newest")
        storage.seen(self.root, "recent")
        storage.keep(self.root, "kept")
        (self.root / "renders/ai/master.ai.wav").write_bytes(b"ai")
        storage.hold(self.root, "held", "an exported LMMS project reads its files")
        self.clean(drop=True)
        complete = {tag for tag in ("kept", "ai", "held", "recent", "plain", "studio", "newest")
                    if "stems/lead.wav" in self.wavs(tag)}
        self.assertEqual(complete, {"kept", "ai", "held", "recent", "studio", "newest"})

    def test_files_pawmusic_did_not_write_stay(self):
        self.two_renders()
        folder = self.root / "renders/old"
        own = folder / "stems" / "my take.wav"
        sf.write(own, np.zeros((200, 2)), 48000, subtype="FLOAT")
        edited = folder / "stems" / "lead.wav"
        sf.write(edited, np.zeros((200, 2)), 48000, subtype="FLOAT")
        (folder / "notes.txt").write_text("mine", encoding="utf-8")
        sources = {self.root / "stems" / "voice.wav": np.ones((300, 2)) * 0.1}
        for path, audio in sources.items():
            sf.write(path, audio, 48000, subtype="FLOAT")
        self.age("old")
        before = {path: digest(path) for path in (own, edited, folder / "notes.txt", *sources)}
        result = self.clean(drop=True)
        self.assertEqual({path: digest(path) for path in before}, before)
        self.assertIn("stems/lead.wav", [f for k in storage.plan(self.root)["kept"] for f in k.get("files", [])])

    def test_a_render_from_before_file_hashes_is_packed_only_when_its_levels_match(self):
        import json
        before = self.two_renders()
        receipt = self.root / "renders/old/render_receipt.json"
        data = json.loads(receipt.read_text(encoding="utf-8"))
        del data["files"], data["recipe"]
        receipt.write_text(json.dumps(data), encoding="utf-8")
        audio, rate = sf.read(self.root / "renders/old/stems/bass.wav", dtype="float32")
        daw._write_wav_atomic(self.root / "renders/old/stems/bass.wav", audio * 0.5)
        changed = digest(self.root / "renders/old/stems/bass.wav")
        self.age("old")
        self.assertIsNone(storage.tidy(self.root))
        self.clean(drop=True)
        self.assertEqual(digest(self.root / "renders/old/stems/bass.wav"), changed)
        self.assertNotIn("stems/lead.wav", self.wavs("old"))
        storage.restore(self.root, "old")
        self.assertEqual(digest(self.root / "renders/old/stems/lead.wav"), before["renders/old/stems/lead.wav"])

    def test_links_and_paths_outside_the_song_are_never_followed(self):
        self.two_renders()
        outside = self.base / "outside"
        outside.mkdir()
        shutil.copytree(self.root / "renders/old", outside / "old")
        os.symlink(outside / "old", self.root / "renders/linked")
        stem = self.root / "renders/old/stems/lead.wav"
        shutil.copyfile(stem, outside / "lead.wav")
        stem.unlink()
        os.symlink(outside / "lead.wav", stem)
        before = snapshot_tree(self.base, "outside")
        self.clean(drop=True)
        self.assertEqual(snapshot_tree(self.base, "outside"), before)
        self.assertTrue(stem.is_symlink())


class InterruptedTests(SongCase):
    def whole(self, before):
        storage.restore(self.root, "old")
        self.age("old", hours=3)
        after = snapshot_tree(self.root, "renders", "old")
        after.pop("renders/old/packed.json", None)
        self.assertEqual({k: v for k, v in after.items() if k in before}, before)

    def test_stopped_at_any_point(self):
        before = self.two_renders()
        real_unlink, real_replace = Path.unlink, os.replace
        for target, name, real in ((Path, "unlink", real_unlink), (storage.os, "replace", real_replace)):
            for stop_at in range(1, 12):
                calls = []

                def interrupted(*args, **kw):
                    calls.append(1)
                    if len(calls) == stop_at:
                        raise KeyboardInterrupt
                    return real(*args, **kw)

                with patch.object(target, name, interrupted):
                    try:
                        self.clean()
                    except (KeyboardInterrupt, storage.StalePlan):
                        pass
                self.whole(before)
        self.clean()
        self.assertEqual(self.wavs("old"), [])
        self.whole(before)

    def test_a_full_disk_leaves_every_file(self):
        before = self.two_renders()

        def full(source, layout, sha, target):
            target.write_bytes(b"PAWPACK1 half")
            raise OSError(errno.ENOSPC, "No space left on device")

        with patch.object(storage, "_write_pack", full):
            result = self.clean()
        self.assertEqual(snapshot_tree(self.root, "renders", "old"), before)
        self.assertTrue(result["failed"])
        self.assertEqual(list((self.root / "renders/.store").glob("*")), [])
        self.clean()

        def full_copy(pack, target):
            target.write_bytes(b"half")
            raise OSError(errno.ENOSPC, "No space left on device")

        with patch.object(storage, "_unpack", full_copy), self.assertRaises(OSError):
            storage.restore(self.root, "old")
        self.assertEqual([p.name for p in (self.root / "renders/old").rglob("*") if p.suffix in (".wav", ".tmp")], [])
        self.whole(before)

    def test_a_file_open_in_another_program_stays_and_is_taken_later(self):
        before = self.two_renders()
        real = Path.unlink

        def locked(path, *args, **kw):
            if path.name == "lead.wav" and path.parent.name == "stems":
                raise PermissionError(errno.EACCES, "in use")
            return real(path, *args, **kw)

        with patch.object(Path, "unlink", locked):
            result = self.clean()
        self.assertEqual(digest(self.root / "renders/old/stems/lead.wav"), before["renders/old/stems/lead.wav"])
        self.assertEqual(result["failed"][0]["file"], "stems/lead.wav")
        self.clean()
        self.assertEqual(self.wavs("old"), [])
        self.whole(before)

    def test_a_second_studio_waits_its_turn(self):
        self.two_renders()
        script = ("import sys, time; sys.path.insert(0, sys.argv[1]); import storage; from pathlib import Path\n"
                  "with storage._song_locked(Path(sys.argv[2])):\n print('held', flush=True); time.sleep(30)")
        other = subprocess.Popen([sys.executable, "-B", "-c", script, str(TOOLS), str(self.root)], stdout=subprocess.PIPE, text=True)
        self.addCleanup(other.stdout.close)
        self.addCleanup(other.kill)
        self.assertEqual(other.stdout.readline().strip(), "held")
        listed = storage.plan(self.root)
        with self.assertRaises(storage.StorageBusy):
            storage.clean(self.root, listed["id"])
        self.assertTrue(self.wavs("old"))
        other.kill()
        other.wait()
        # A venv's python.exe on Windows is a launcher: the process holding the lock ends a moment after it.
        deadline = time.monotonic() + 5
        while True:
            try:
                storage.clean(self.root, listed["id"])
                break
            except storage.StorageBusy:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.05)
        self.assertEqual(self.wavs("old"), [])

    def test_a_packed_render_opens_while_a_cleanup_is_running(self):
        before = self.two_renders()
        self.clean()
        with storage._song_locked(self.root):
            opened = threading.Thread(target=storage.restore, args=(self.root, "old"), daemon=True)
            opened.start()
            opened.join(20)
            self.assertFalse(opened.is_alive(), "it waited for the cleanup to end")
        after = snapshot_tree(self.root, "renders", "old")
        after.pop("renders/old/packed.json", None)
        self.assertEqual(after, before)

    def test_a_render_opened_during_a_cleanup_is_not_packed_away(self):
        self.two_renders()
        store, storage._store = storage._store, lambda *args: (storage.seen(self.root, "old"), store(*args))[1]
        self.addCleanup(setattr, storage, "_store", store)
        self.clean()
        self.assertEqual(len(self.wavs("old")), 4)

    def test_a_cleanup_waits_while_a_song_plays_or_renders(self):
        self.two_renders()
        listed = storage.plan(self.root)
        hold = self.root / storage.HOLD
        hold.parent.mkdir(parents=True, exist_ok=True)
        hold.touch()
        running = threading.Thread(target=storage.clean, args=(self.root, listed["id"]), daemon=True)
        running.start()
        for _ in range(15):
            hold.touch()
            time.sleep(0.2)
        self.assertEqual(len(self.wavs("old")), 4, "it packed during playback")
        hold.unlink()
        running.join(60)
        self.assertEqual(self.wavs("old"), [])

    def test_a_render_over_a_packed_one_forgets_the_old_packs(self):
        self.two_renders()
        self.clean()
        self.render("old")
        self.assertFalse((self.root / "renders/old/packed.json").exists())
        self.assertEqual(storage.restore(self.root, "old")["restored"], [])


class StillWorkingTests(SongCase):
    def test_export_reads_a_packed_and_a_dropped_render(self):
        self.two_renders()
        self.clean(drop=True)
        daw.export_dawproject(self.root, self.base / "song.dawproject", tag="old")
        self.assertTrue((self.base / "song.dawproject").is_file())

    def test_master_candidates_stay_current(self):
        daw.render_master_candidates(self.root, tag="studio")
        tags = [p.name for p in (self.root / "renders").iterdir() if p.name.startswith("studio")]
        self.age(*sorted(tags))
        self.clean()
        ranked = daw.load_master_candidates(self.root, "studio")
        self.assertGreater(len(ranked["candidates"]), 1)

    def test_undo_history_recordings_and_follow_are_left_alone(self):
        self.two_renders()
        with project.edit_transaction(self.root, "quieter"):
            song = project.load_song(self.root)
            song["tracks"]["lead"]["gain_db"] = -4.0
            project.save_song(self.root, song)
        follow = self.root / ".pawmusic/follow/blobs"
        follow.mkdir(parents=True)
        (follow / ("a" * 64)).write_bytes(b"kept state")
        takes = self.root / ".paw_cache/range_takes/t1"
        takes.mkdir(parents=True)
        (takes / "take.json").write_text("{}", encoding="utf-8")
        before = {**snapshot_tree(self.root, ".paw_cache", "undo"), **snapshot_tree(self.root, ".pawmusic", "follow"),
                  **snapshot_tree(self.root, ".paw_cache", "range_takes"), **snapshot_tree(self.root, "midi")}
        self.clean(drop=True)
        after = {**snapshot_tree(self.root, ".paw_cache", "undo"), **snapshot_tree(self.root, ".pawmusic", "follow"),
                 **snapshot_tree(self.root, ".paw_cache", "range_takes"), **snapshot_tree(self.root, "midi")}
        self.assertEqual(after, before)
        project.undo(self.root)
        self.assertEqual(project.load_song(self.root)["tracks"]["lead"].get("gain_db", 0.0), 0.0)

    def test_versions_play_again_after_a_cleanup(self):
        import versions
        self.two_renders()
        entry = versions.prepare(self.root, "current")
        audio = self.root / ".pawmusic/objects" / (entry["audio"] + ".wav")
        then = time.time() - 2 * HOUR
        os.utime(audio, (then, then))
        self.clean()
        self.assertFalse(audio.exists())
        again = versions.prepare(self.root, "current")
        self.assertEqual(again["audio"], entry["audio"])


class TotalLimitTests(SongCase):
    def test_a_song_from_before_keeps_its_cache_until_its_cleanup_is_confirmed(self):
        self.render("old")
        notes = [midi_ops.Note(beat, 0.5, 72 + beat % 3, 90) for beat in range(8)]
        midi_ops.write_midi(midi_ops.MidiDocument(960, 120, (4, 4), notes, []), self.root / "midi/lead.mid")
        self.render("studio")
        for tag in ("old", "studio"):
            path = self.root / "renders" / tag / "render_receipt.json"
            receipt = json.loads(path.read_text(encoding="utf-8"))
            receipt.pop("files")
            receipt.pop("recipe", None)
            path.write_text(json.dumps(receipt), encoding="utf-8")
        self.age("old", "studio")
        then = time.time() - 72 * HOUR
        for path in (self.root / ".paw_cache").glob("*.wav"):
            os.utime(path, (then, then))
        before = snapshot_tree(self.root, ".paw_cache")
        self.assertEqual(storage.trim_all([self.root], limit=0), 0)
        self.assertEqual(snapshot_tree(self.root, ".paw_cache"), before)
        storage._save_settings(self.root, auto=True)
        self.assertGreater(storage.trim_all([self.root], limit=0), 0)


    def two_songs(self):
        """Two songs with export audio, the first used a day ago and the second an hour ago."""
        kept = []
        for root, hours in ((self.root, 24), (self.base / "other", 1)):
            if root != self.root:
                project.init_song(root, name="Another Made Up Tune", bars=2)
            paths = []
            for index, name in enumerate(("ab", "cd")):
                processed.save(root, name * 32, {}, [np.zeros((48000, 2), np.float32)])
                paths.append(root / ".paw_cache" / "processed" / (name * 32 + ".pcm"))
                os.utime(paths[-1], (time.time() - hours * HOUR + index,) * 2)
            os.utime(root / "song.json", (time.time() - hours * HOUR,) * 2)
            kept.append(paths)
        return kept

    def total(self, *roots):
        return sum(p.stat().st_size for root in roots for p in (root / ".paw_cache").rglob("*")
                   if p.is_file() and p.relative_to(root / ".paw_cache").parts[0] not in ("undo", "range_takes"))

    def test_past_the_total_limit_the_song_used_longest_ago_goes_first_and_completely(self):
        older, newer = self.two_songs()
        roots = [self.base / "other", self.root]
        each = older[0].stat().st_size
        self.assertGreaterEqual(storage.usage(self.root)["parts"]["track cache"], 2 * each)
        storage.trim_all(roots, limit=self.total(*roots) - 1)
        self.assertEqual([p.exists() for p in older + newer], [False, True, True, True])
        storage.trim_all(roots, limit=self.total(*roots) - each - 1)
        self.assertEqual([p.exists() for p in older + newer], [False, False, False, True])

    def test_the_open_song_goes_last(self):
        older, newer = self.two_songs()
        roots = [self.root, self.base / "other"]
        storage.trim_all(roots, limit=self.total(*roots) - older[0].stat().st_size - 1, current=self.root)
        self.assertEqual([p.exists() for p in older + newer], [True, True, False, False])

    def test_the_total_limit_is_20_gb_unless_set(self):
        with patch.dict(os.environ):
            os.environ.pop("PAWMUSIC_CACHE_TOTAL_GB", None)
            self.assertEqual(storage.total_limit(), 20 * storage.GB)

class ProcessedCacheTests(SongCase):
    def keep_audio(self, seconds=10):
        processed.save(self.root, "ab" * 32, {}, [np.zeros((48000 * seconds, 2), np.float32)])
        return self.root / ".paw_cache" / "processed" / ("ab" * 32 + ".pcm")

    def packed_song(self):
        self.render("first")
        self.render("studio")
        self.age("first", "studio")
        self.clean()

    def states(self):
        return {row["tag"]: row["state"] for row in storage.usage(self.root)["renders"]}

    def test_a_limit_takes_export_audio_before_any_track_file(self):
        self.packed_song()
        self.keep_audio()
        limit = (storage.usage(self.root)["total"] - 1024**2) / storage.GB
        listed = storage.plan(self.root, limit_gb=limit)
        self.assertEqual([a["kind"] for a in listed["actions"]], ["processed"])
        self.assertEqual(listed["limit_drops"], [])
        result = storage.clean(self.root, listed["id"], limit_gb=limit)
        self.assertLessEqual(storage.usage(self.root)["total"], limit * storage.GB)
        self.assertNotIn("recipe", self.states().values())
        self.assertGreater(result["freed"], 0)
        self.assertNotIn("over_limit", result)

    def test_without_a_limit_a_cleanup_leaves_export_audio(self):
        self.packed_song()
        kept = self.keep_audio()
        self.clean()
        storage.tidy(self.root)
        self.assertTrue(kept.is_file())

    def test_the_total_limit_trims_export_audio(self):
        self.two_renders()
        kept = self.keep_audio()
        storage.trim_all([self.root], limit=storage.GB)
        self.assertTrue(kept.is_file())
        self.assertGreater(storage.trim_all([self.root], limit=0), 3 * 1024**2)
        self.assertFalse(kept.exists())


class FollowCopyTests(SongCase):
    def test_the_total_limit_has_follow_clear_its_own_copies(self):
        self.render("old")
        notes = [midi_ops.Note(beat, 0.5, 72 + beat % 3, 90) for beat in range(8)]
        midi_ops.write_midi(midi_ops.MidiDocument(960, 120, (4, 4), notes, []), self.root / "midi/lead.mid")
        self.render("studio")
        self.age("old", "studio")
        then = time.time() - 72 * HOUR
        for path in (self.root / ".paw_cache").glob("*.wav"):
            os.utime(path, (then, then))
        spec = importlib.util.spec_from_file_location("follow_tools", TOOLS.parent / "integrations/minimax-code/miniapp/node/follow_tools.py")
        follow_tools = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(follow_tools)
        mirror = self.root / ".pawmusic" / "follow" / "live" / "song"
        follow_tools._mirror(self.root, mirror, set())
        daw.render_track(mirror, "lead", song=project.load_song(mirror), check_audio=False, stop=0)
        own = [p for p in (mirror / ".paw_cache").glob("*.wav") if p.stat().st_nlink == 1]
        shared = [p for p in (mirror / ".paw_cache").glob("*.wav") if p.stat().st_nlink > 1]
        self.assertTrue(shared)
        originals = list((self.root / ".paw_cache").glob("*.wav"))
        storage.trim_all([self.root], limit=0)
        self.assertEqual([p for p in shared + own if p.exists()], [])
        storage.trim_all([self.root], limit=0)
        self.assertLess(len(list((self.root / ".paw_cache").glob("*.wav"))), len(originals))
        self.assertTrue((self.root / "renders/studio/master.wav").is_file())


class FollowHistoryTests(SongCase):
    def history(self, entries=5):
        """A Follow history of `entries` changes made yesterday, each with the state after it."""
        follow = self.root / ".pawmusic/follow"
        (follow / "blobs").mkdir(parents=True)
        (follow / "states").mkdir()
        states, lines = [], []
        for index in range(entries + 1):
            song, note = f"song {index}".encode() * 100, f"notes {index // 2}".encode() * 100
            blobs = {hashlib.sha256(data).hexdigest(): data for data in (song, note)}
            manifest = json.dumps({"song": list(blobs)[0], "midi": {"midi/lead.mid": list(blobs)[1]}})
            states.append(hashlib.sha256(manifest.encode()).hexdigest()[:32])
            for name, data in blobs.items():
                (follow / "blobs" / name).write_bytes(data)
            (follow / "states" / f"{states[-1]}.json").write_text(manifest, encoding="utf-8")
            if index:
                lines.append(json.dumps({"seq": index, "before": states[-2], "after": states[-1]}))
        (follow / "history.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
        for number, path in enumerate(sorted(follow.rglob("*"), key=lambda p: p.stat().st_mtime_ns)):
            os.utime(path, (time.time() - 24 * HOUR + number,) * 2)
        return follow, states

    def playable(self, follow, state):
        try:
            manifest = json.loads((follow / "states" / f"{state}.json").read_text(encoding="utf-8"))
        except OSError:
            return False
        return all((follow / "blobs" / name).is_file() for name in [manifest["song"], *manifest["midi"].values()])

    def test_only_a_confirmed_cleanup_takes_what_no_shown_entry_needs(self):
        follow, states = self.history()
        story = (follow / "history.jsonl").read_bytes()
        fresh = follow / "blobs" / ("f" * 64)
        fresh.write_bytes(b"a state is about to name this")
        before = snapshot_tree(self.root, ".pawmusic", "follow")
        with patch.object(storage, "FOLLOW_SHOWN", 2):
            storage.tidy(self.root)
            storage.trim_all([self.root], limit=0)
            self.assertEqual(snapshot_tree(self.root, ".pawmusic", "follow"), before)
            listed = storage.plan(self.root)
            action = next(a for a in listed["actions"] if a["kind"] == "history")
            self.assertEqual(snapshot_tree(self.root, ".pawmusic", "follow"), before)
            storage.clean(self.root, listed["id"])
        # The last two entries need the states from before the older of them on.
        self.assertEqual([self.playable(follow, s) for s in states], [False] * 3 + [True] * 3)
        gone = set(before) - set(snapshot_tree(self.root, ".pawmusic", "follow"))
        self.assertEqual(gone, set(action["files"]))
        self.assertEqual((follow / "history.jsonl").read_bytes(), story)
        self.assertTrue(fresh.is_file())

    def test_a_song_opened_in_studio_loses_nothing_to_a_cleanup_while_its_history_is_short(self):
        follow, states = self.history()
        before = snapshot_tree(self.root, ".pawmusic", "follow")
        self.clean(drop=True)
        self.assertEqual(snapshot_tree(self.root, ".pawmusic", "follow"), before)

    def test_a_chosen_limit_takes_old_follow_copies_oldest_first_and_last(self):
        follow, states = self.history()
        with patch.object(storage, "FOLLOW_SHOWN", 2):
            need = storage.usage(self.root)["total"]
            storage._save_settings(self.root, auto=True, limit_gb=(need - 1) / storage.GB)
            storage.tidy(self.root)
            self.assertEqual([self.playable(follow, s) for s in states], [False] + [True] * 5)
            storage._save_settings(self.root, limit_gb=0.000001)
            storage.tidy(self.root)
        self.assertEqual([self.playable(follow, s) for s in states], [False] * 3 + [True] * 3)

class SharedFileTests(SongCase):
    def test_a_cache_file_a_second_copy_also_holds_is_left_and_not_promised_as_room(self):
        self.render("old")
        notes = [midi_ops.Note(beat, 0.5, 72 + beat % 3, 90) for beat in range(8)]
        midi_ops.write_midi(midi_ops.MidiDocument(960, 120, (4, 4), notes, []), self.root / "midi/lead.mid")
        self.render("studio")
        self.age("old", "studio")
        then = time.time() - 72 * HOUR
        for path in (self.root / ".paw_cache").glob("*.wav"):
            os.utime(path, (then, then))
        mirror = self.root / ".pawmusic" / "follow" / "render"
        mirror.mkdir(parents=True)
        stale = [name for a in storage.plan(self.root)["actions"] if a["kind"] == "cache" for name in a["files"]]
        self.assertTrue(stale)
        for name in stale:
            os.link(self.root / name, mirror / Path(name).name)
        self.assertEqual([a for a in storage.plan(self.root)["actions"] if a["kind"] == "cache"], [])
        storage.trim_all([self.root], limit=0)
        self.assertTrue(all((self.root / name).is_file() for name in stale))


class NoteCheckCacheTests(SongCase):
    def kept_check(self, check, hours):
        folder = note_check_song._folder(self.root)
        folder.mkdir(parents=True, exist_ok=True)
        files = [folder / f"{check}.json", folder / f"hear_{check}{'0' * 8}.wav"]
        files[0].write_text('{"track": "lead"}', encoding="utf-8")
        files[1].write_bytes(b"x" * 4096)
        then = time.time() - hours * HOUR
        for path in files:
            os.utime(path, (then, then))
        return files

    def test_a_cleanup_lists_old_note_checks_and_keeps_recent_ones(self):
        self.two_renders()
        old = self.kept_check("a" * 16, 30)
        recent = self.kept_check("b" * 16, 0)
        listed = storage.plan(self.root)
        named = [name for a in listed["actions"] if a["kind"] == "checks" for name in a["files"]]
        self.assertEqual(sorted(named), sorted(p.relative_to(self.root).as_posix() for p in old))
        storage.clean(self.root, listed["id"])
        self.assertFalse(any(p.exists() for p in old))
        self.assertTrue(all(p.exists() for p in recent))
        with self.assertRaisesRegex(ValueError, "check the notes again"):
            note_check_song.load(self.root, "a" * 16, "lead")

    def test_both_limits_clear_note_checks_and_the_idle_tidy_leaves_them(self):
        self.two_renders()
        old = self.kept_check("a" * 16, 30)
        storage.tidy(self.root)
        self.assertTrue(all(p.exists() for p in old))
        storage.trim_all([self.root], limit=0)
        self.assertFalse(any(p.exists() for p in old))
        old = self.kept_check("c" * 16, 30)
        storage._save_settings(self.root, limit_gb=0.000001)
        storage.tidy(self.root)
        self.assertFalse(any(p.exists() for p in old))


class LiveReturnTests(SongCase):
    def test_what_live_measured_for_a_return_goes_as_old_cache_and_is_measured_again(self):
        sys.path.insert(0, str(TOOLS.parent / "integrations/minimax-code/miniapp/node"))
        import live_returns

        self.two_renders()
        with patch.object(daw, "_whole_mix", lambda song: False):
            first = live_returns.describe(self.root, "studio")
            kept = self.root / ".paw_cache" / first["buses"]["room"]["file"]
            then = time.time() - 72 * HOUR
            os.utime(kept, (then, then))
            self.clean()
            self.assertFalse(kept.exists())
            self.assertEqual(live_returns.describe(self.root, "studio"), first)
        self.assertTrue(kept.is_file())


if __name__ == "__main__":
    unittest.main()
