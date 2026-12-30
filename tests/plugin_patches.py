"""A plug-in's saved sound as a file of the song: what song.json holds, what every version and copy of the song
keeps, and what effects print with it.

The plug-ins are variants of tests/pawtest_plugin.cpp, whose saved state ends in a level no knob shows. A
print that has the sound is that much quieter, so a lost sound shows on every sample.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import subprocess as sp
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
sys.path.insert(0, str(ROOT / "integrations/minimax-code/miniapp/node"))

import daw
import history
import plugin_host
import plugin_paths
import plugin_song
import project
import versions
import vst_host

S, BAR, BEAT, MODES = plugin_song.S, plugin_song.BAR, plugin_song.BEAT, plugin_song.MODES
NOTE = 3 * BEAT + 100  # a sample inside the lead's first note
LOUD = 0.1  # that sample without a saved sound


class Kept(unittest.TestCase):
    song = plugin_song.Told.song
    midi = plugin_song.Told.midi
    audio = plugin_song.Told.audio
    stage = plugin_song.Told.stage
    print_of = plugin_song.Told.print_of
    assert_same = plugin_song.Told.assert_same

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.tmp.name).resolve()
        cls.synth = plugin_song.build(cls.folder, "PawTestLate", "-DPAWTEST_LATE")
        cls.effect = plugin_song.build(cls.folder, "PawTestFx", "-DPAWTEST_EFFECT")
        cls.trust = patch.dict(os.environ, {"PAWMUSIC_TRUSTED_PLUGIN_DIRS": json.dumps([str(cls.folder)])})
        cls.trust.start()

    @classmethod
    def tearDownClass(cls):
        cls.trust.stop()
        cls.tmp.cleanup()

    # ---- helpers --------------------------------------------------------

    def sound(self, plugin, level: float) -> Path:
        """A .vstpreset of the plug-in with a hidden level, as its own window would save it."""
        class_id, chunks = plugin_paths.parse_vstpreset(plugin_host.load_plugin(plugin).preset_data)
        path = self.folder / f"{plugin.stem}-{level}.vstpreset"
        path.write_bytes(plugin_host._preset(class_id, chunks[b"Comp"][:-8] + np.float64(level).tobytes(), b""))
        return path

    def lead(self) -> Path:
        root = self.song()
        self.midi(root, self.synth)
        return root

    def level(self, root) -> float:
        return float(self.print_of(root, "lead")[NOTE, 0]) / LOUD

    def written(self, root) -> dict:
        return json.loads((root / "song.json").read_text(encoding="utf-8"))

    def patch_file(self, root, tid="lead") -> Path:
        state = self.written(root)["tracks"][tid]["engine"]["state"]
        return root / "patches" / (state["sha256"] + ".vstpreset")

    def git(self, root, *args) -> str:
        return project._git(root, *args).stdout

    def inline(self, root, level: float, locked: bool = False) -> None:
        """Write the lead as pawmusic wrote it before: the sound inside song.json, and a lock over that."""
        data = self.written(root)
        track = data["tracks"]["lead"]
        track["engine"]["state"] = plugin_paths.make_state(self.sound(self.synth, level).read_bytes())
        if locked:
            payload = {"track": {k: v for k, v in track.items() if k not in ("locked", "lock_sha256")},
                       "source_sha256": project.file_sha256(root / track["source"])}
            raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
            track.update(locked=True, lock_sha256=hashlib.sha256(raw).hexdigest())
        data["schema_version"] = 1
        (root / "song.json").write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")

    # ---- what the song holds --------------------------------------------

    def test_song_json_names_the_sound_and_the_folder_holds_it(self):
        root = self.lead()
        preset = self.sound(self.synth, 0.25)
        vst_host.capture_sound(root, "lead", preset=preset)
        state = self.written(root)["tracks"]["lead"]["engine"]["state"]
        self.assertNotIn("data", state)
        self.assertEqual(self.written(root)["schema_version"], 3)
        held = self.patch_file(root).read_bytes()
        self.assertEqual(hashlib.sha256(held).hexdigest(), state["sha256"])
        self.assertEqual(len(held), state["bytes"])
        self.assertLess((root / "song.json").stat().st_size, 4000)
        for mode in MODES:
            with self.subTest(mode=mode):
                self.assertAlmostEqual(float(self.print_of(root, "lead", mode)[NOTE, 0]), 0.025, places=6)
        out = root.parent / "back.vstpreset"
        vst_host.export_sound(root, "lead", out)
        self.assertEqual(out.read_bytes(), held)

    def test_a_song_saved_before_moves_its_sound_out_locked_and_sounding_the_same(self):
        root = self.lead()
        self.inline(root, 0.25, locked=True)
        before = self.print_of(root, "lead")
        key = daw._track_cache_key(root, project.load_song(root)["tracks"]["lead"], 90.0, 4 * BAR)
        self.assertEqual(project.verify_locks(root), ["lead"])
        data = project.load_song(root)
        data["master"]["gain_db"] = -1.0
        project.save_song(root, data)
        self.assertNotIn("data", self.written(root)["tracks"]["lead"]["engine"]["state"])
        self.assertTrue(self.patch_file(root).is_file())
        self.assertEqual(project.verify_locks(root), ["lead"])
        self.assertEqual(daw._track_cache_key(root, project.load_song(root)["tracks"]["lead"], 90.0, 4 * BAR), key)
        after = self.print_of(root, "lead")
        self.assertEqual(after.tobytes(), before.tobytes())
        self.patch_file(root).write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "lead"):
            project.verify_locks(root)

    # ---- effects --------------------------------------------------------

    def test_an_effect_keeps_its_sound_on_a_track_a_return_and_the_master(self):
        preset = self.sound(self.effect, 0.25)
        for channel in ("take", "return:echo", "master"):
            with self.subTest(channel=channel):
                root = self.song()
                noise = self.audio(root, [self.stage(self.effect)] if channel == "take" else [])
                data = project.load_song(root)
                if channel == "return:echo":
                    data["returns"] = {"echo": {"chain": [self.stage(self.effect)], "gain_db": 0.0}}
                    data["tracks"]["take"]["sends"] = {"echo": 0.0}
                elif channel == "master":
                    data["master"]["fx"] = [self.stage(self.effect)]
                data["master"]["true_peak_ceiling_dbtp"] = None
                project.save_song(root, data)

                def heard(mode):
                    out = daw.render_song(root, tag="fx", use_cache=False, encode_flac=False,
                                          measure_loudness=False, vst_host_mode=mode)
                    path = Path(out["master_wav"])
                    if channel == "return:echo":
                        path = path.parent / "returns/echo.wav"
                    return sf.read(path, always_2d=True, dtype="float32")[0]

                plain = heard("process")
                told = vst_host.capture_sound(root, channel, stage=0, preset=preset)
                self.assertNotIn(b'"data"', (root / "song.json").read_bytes())
                self.assertTrue((root / "patches" / (told["sha256"] + ".vstpreset")).is_file())
                for mode in MODES:
                    got = heard(mode)
                    error = np.abs(got - 0.25 * plain)
                    self.assertLess(float(error.max()), 2e-6, f"{mode}: worst at sample {int(error.max(axis=1).argmax())}")
                self.assertGreater(float(np.abs(plain).max()), 0.2)
                out = root.parent / "fx.vstpreset"
                vst_host.export_sound(root, channel, out, stage=0)
                self.assertEqual(out.read_bytes(), preset.read_bytes())
                vst_host.forget_sound(root, channel, stage=0)
                self.assertNotIn(b'"state"', (root / "song.json").read_bytes())
                self.assert_same(heard("process"), plain)
                project.undo(root)
                self.assert_same(heard("process"), 0.25 * plain)

    def test_a_locked_recording_comes_back_without_its_sound_being_written_before_the_check(self):
        root = self.song()
        (root / "recordings").mkdir()
        sf.write(root / "recordings/take.wav", np.full((BAR, 2), 0.1, np.float32), S, subtype="FLOAT")
        project.add_track(root, "take", "stem", "recordings/take.wav", fx=[self.stage(self.effect)])
        vst_host.capture_sound(root, "take", stage=0, preset=self.sound(self.effect, 0.25))
        project.lock_track(root, "take")
        saved = versions.save_tracks(root, ["take"], "quiet take")
        ref = saved.get("commit") or saved.get("ref")
        project.unlock_track(root, "take")
        sound = next((root / "patches").glob("*.vstpreset"))
        held = sound.read_bytes()
        vst_host.forget_sound(root, "take", stage=0)
        sound.unlink()  # as in a copy of the song that never had it
        with patch.object(project, "compute_track_lock_sha256", return_value="0" * 64):
            with self.assertRaisesRegex(ValueError, "integrity"):
                versions.restore_scope(root, ref, ["take"])
        self.assertFalse(sound.exists(), "the restore wrote into the song before it was allowed to")
        versions.restore_scope(root, ref, ["take"])
        self.assertEqual(sound.read_bytes(), held)
        project.verify_locks(root)

    def test_an_effect_capture_that_cannot_be_kept_is_refused(self):
        root = self.song()
        self.audio(root, [{"fx": "gain", "gain_db": 0.0}, self.stage(self.effect)])
        before = (root / "song.json").read_bytes()
        preset = self.sound(self.effect, 0.25)
        for channel, stage, why in (("take", 0, "vst_path"), ("take", 2, "no effect stage 2"),
                                    ("nobody", 0, "Unknown channel"), ("return:room", 0, "preset")):
            with self.subTest(channel=channel, stage=stage), self.assertRaisesRegex(ValueError, why):
                vst_host.capture_sound(root, channel, stage=stage, preset=preset)
        project.lock_track(root, "take")
        with self.assertRaises(PermissionError):
            vst_host.capture_sound(root, "take", stage=1, preset=preset)
        project.unlock_track(root, "take")
        self.assertEqual((root / "song.json").read_bytes(), before)

    def test_choosing_the_same_plug_in_again_keeps_the_sound_and_the_export_bytes(self):
        import pawmusic_helper as helper

        root = self.lead()
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        held = project.load_song(root)["tracks"]["lead"]["engine"]
        before = daw.render_song(root, tag="before-same-plugin", use_cache=False, encode_flac=False,
                                 measure_loudness=False, vst_host_mode="in-process")
        before_bytes = Path(before["master_wav"]).read_bytes()
        helper.cmd_track_engine({"engine": str(ROOT), "song": str(root), "track": "lead",
                                 "type": "vst3", "path": str(self.synth)})
        kept = project.load_song(root)["tracks"]["lead"]["engine"]
        self.assertEqual(kept["state"]["sha256"], held["state"]["sha256"])
        self.assertEqual(kept["state"]["bytes"], held["state"]["bytes"])
        self.assertEqual(kept["params"], held["params"])
        after = daw.render_song(root, tag="after-same-plugin", use_cache=False, encode_flac=False,
                                measure_loudness=False, vst_host_mode="in-process")
        self.assertEqual(Path(after["master_wav"]).read_bytes(), before_bytes)

    # ---- versions, undo, copies -----------------------------------------

    def test_undo_and_redo_bring_back_each_sound(self):
        root = self.lead()
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.5))
        self.assertAlmostEqual(self.level(root), 0.5, places=5)
        project.undo(root)
        self.assertAlmostEqual(self.level(root), 0.25, places=5)
        project.redo(root)
        self.assertAlmostEqual(self.level(root), 0.5, places=5)

    def log(self, root) -> str:
        """The step log and everything it stores beside itself."""
        folder = root / ".pawmusic/history"
        return "".join(path.read_bytes().decode("utf-8", "replace") for path in sorted(folder.rglob("*")) if path.is_file())

    def test_a_capture_is_taken_back_under_another_writers_fader_and_redone(self):
        root = self.lead()
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        with history.acting({"kind": "agent", "name": "Codex"}):
            vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.5))
        captured = project.step_list(root)["last"]
        with history.acting({"kind": "person"}):
            project.update_track(root, "lead", gain_db=-3.0)
            project.take_back(root, [captured])
            self.assertAlmostEqual(self.level(root), 0.25, places=5)
            self.assertEqual(self.written(root)["tracks"]["lead"]["gain_db"], -3.0)
            self.assertNotIn('"data"', (root / "song.json").read_text(encoding="utf-8"))
            project.undo(root)
        self.assertAlmostEqual(self.level(root), 0.5, places=5)
        self.assertEqual(self.written(root)["tracks"]["lead"]["gain_db"], -3.0)
        self.assertEqual(self.written(root)["schema_version"], 3)
        self.assertNotIn('"data"', (root / "song.json").read_text(encoding="utf-8"))
        self.assertNotIn('"data":', self.log(root))

    def test_a_sound_that_sat_in_song_json_never_reaches_the_step_log(self):
        root = self.lead()
        self.inline(root, 0.5)
        project.load_song(root)
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        project.update_track(root, "lead", gain_db=-3.0)
        self.assertNotIn('"data":', self.log(root))
        project.undo(root)
        project.undo(root)
        self.assertAlmostEqual(self.level(root), 0.5, places=5)

    def test_undoing_a_switch_of_versions_brings_the_sound_back(self):
        root = self.lead()
        project.snapshot(root, "no sound")
        start = project.current_branch(root)
        project.branch(root, "quiet")
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        project.snapshot(root, "quiet lead")
        held = self.patch_file(root)
        project.checkout(root, start)
        self.assertTrue(held.is_file(), "switching versions removed a saved sound")
        project.undo(root)
        self.assertAlmostEqual(self.level(root), 0.25, places=5)

    def test_versions_keep_the_sound_and_switching_is_not_stopped_by_it(self):
        root = self.lead()
        project.snapshot(root, "no sound")
        start = project.current_branch(root)
        project.branch(root, "quiet")
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        name = "patches/" + self.patch_file(root).name
        project.snapshot(root, "quiet lead")
        self.assertIn(name, self.git(root, "ls-files"))
        project.checkout(root, start)
        self.assertAlmostEqual(self.level(root), 1.0, places=5)
        # The same sound captured and undone here leaves its file untracked beside the version that tracks it.
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        project.undo(root)
        self.assertTrue((root / name).is_file())
        project.checkout(root, "quiet")
        self.assertAlmostEqual(self.level(root), 0.25, places=5)
        project.checkout(root, start)
        self.assertAlmostEqual(self.level(root), 1.0, places=5)

    def test_a_switch_that_fails_leaves_the_sound_that_was_here(self):
        root = self.lead()
        project.snapshot(root, "no sound")
        start = project.current_branch(root)
        project.branch(root, "quiet")
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        project.snapshot(root, "quiet lead")
        project.checkout(root, start)
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        held = self.patch_file(root)
        project.undo(root)
        # A switch is a step of the history, written last.
        with patch.object(project, "_journal_append", side_effect=OSError("the drive went away")):
            with self.assertRaises(Exception):
                project.checkout(root, "quiet")
        self.assertEqual(project.current_branch(root), start)
        self.assertTrue(held.is_file(), "taking the switch back removed the sound file")
        project.redo(root)
        self.assertAlmostEqual(self.level(root), 0.25, places=5)

    def test_a_track_snapshot_brings_its_sound_back(self):
        root = self.lead()
        project.snapshot(root, "no sound")
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        held = self.patch_file(root)
        sound = held.read_bytes()
        saved = versions.save_tracks(root, ["lead"], "quiet lead")
        ref = saved.get("commit") or saved.get("ref")
        self.assertIn("patches/" + held.name, self.git(root, "ls-tree", "-r", "--name-only", ref))
        vst_host.forget_sound(root, "lead")
        held.unlink()  # as in a copy of the song that never had it
        pane = versions.prepare_pane(root, ref)
        audio = sf.read(versions.audio_path(root, pane["audio"]), always_2d=True)[0]
        self.assertAlmostEqual(float(audio[NOTE, 0]), 0.025, places=4)
        versions.restore_scope(root, ref, ["lead"])
        self.assertEqual(held.read_bytes(), sound)
        self.assertAlmostEqual(self.level(root), 0.25, places=5)

    def test_a_whole_version_and_the_working_song_are_compared_with_their_sounds(self):
        root = self.lead()
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        saved = versions.save(root, "quiet lead")
        self.assertNotIn("warning", saved)
        for ref in (saved["commit"], "current"):
            with self.subTest(ref=ref):
                entry = versions.prepare(root, ref)
                self.assertFalse(entry["partial"])
                audio = sf.read(versions.audio_path(root, entry["audio"]), always_2d=True)[0]
                self.assertAlmostEqual(float(audio[NOTE, 0]), 0.025, places=4)

    def test_no_render_or_version_copies_the_sound_anywhere_else(self):
        root = self.lead()
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        sound = self.patch_file(root).read_bytes()
        coded = base64.b64encode(sound)
        out = daw.render_song(root, tag="kept", use_cache=True, encode_flac=False, measure_loudness=False)
        self.assertFalse(out.get("track_errors"))
        versions.save(root, "quiet lead")
        versions.save_tracks(root, ["lead"], "quiet part")
        copied = [path.relative_to(root).as_posix() for path in root.rglob("*")
                  if path.is_file() and ".git" not in path.parts and coded in path.read_bytes()]
        self.assertEqual(copied, [])
        objects = sp.run(["git", "-C", str(root), "cat-file", "--batch-all-objects", "--batch"],
                         capture_output=True, check=True).stdout
        self.assertNotIn(coded, objects, "Git holds the sound a second time, inside a song state")
        recipe = json.loads((root / "renders/kept/render_receipt.json").read_text(encoding="utf-8"))["recipe"]
        self.assertIn("patches/" + self.patch_file(root).name,
                      self.git(root, "ls-tree", "-r", "--name-only", recipe["tree"]).split())

    def test_a_damaged_sound_file_is_replaced_by_the_one_a_snapshot_holds(self):
        for locked in (False, True):
            with self.subTest(locked=locked):
                root = self.lead()
                project.snapshot(root, "no sound")
                vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
                held = self.patch_file(root)
                sound = held.read_bytes()
                if locked:
                    project.lock_track(root, "lead")
                saved = versions.save_tracks(root, ["lead"], "quiet lead")
                if locked:
                    project.unlock_track(root, "lead")
                held.write_bytes(sound[:-1] + b"x")
                told = versions.restore_scope(root, saved.get("commit") or saved.get("ref"), ["lead"])
                self.assertEqual(told["undo"], locked, "only the lock changes the song")
                self.assertEqual(held.read_bytes(), sound)
                self.assertAlmostEqual(self.level(root), 0.25, places=5)

    def test_capture_keeps_the_number_of_a_renamed_knob_also_when_it_is_zero(self):
        folder = Path(tempfile.mkdtemp(dir=self.folder))
        plugin = plugin_song.build(folder, "PawTestKnob", "-DPAWTEST_LATE")
        renamed = plugin_song.build(folder / "later", "PawTestKnob", "-DPAWTEST_LATE", "-DPAWTEST_RENAMED")
        root = self.song()
        self.midi(root, plugin, params={"gain_db": -6.0})
        engine = project.load_song(root)["tracks"]["lead"]["engine"]
        self.assertEqual(engine["param_ids"], {"gain_db": 0})
        shutil.copyfile(plugin_song.binary_of(renamed), plugin_song.binary_of(plugin))
        preset = self.sound(plugin, 0.25)
        vst_host.capture_sound(root, "lead", preset=preset)
        state = project.load_song(root)["tracks"]["lead"]["engine"]["state"]
        self.assertEqual(state.get("param_ids"), {"gain_db": 0})
        self.assertEqual(vst_host.forget_sound(root, "lead"), [])
        self.assertEqual(project.load_song(root)["tracks"]["lead"]["engine"]["params"], {"gain_db": -6.0})

    def test_a_return_that_gets_its_first_plugin_in_studio_prints_the_new_way(self):
        root = self.song()

        def returns(change):
            request, result = root.parent / "request.json", root.parent / "answer.json"
            request.write_text(json.dumps({"cmd": "song_returns", "result": str(result),
                                           "args": {"engine": str(ROOT), "song": str(root), "returns": change}}),
                               encoding="utf-8")
            helper = ROOT / "integrations/minimax-code/miniapp/node/pawmusic_helper.py"
            sp.run([sys.executable, "-B", str(helper), "--job", str(request)], capture_output=True, timeout=300)
            self.assertTrue(json.loads(result.read_text(encoding="utf-8"))["ok"], result.read_text(encoding="utf-8"))
            return self.written(root)["returns"]

        data = project.load_song(root)
        data["returns"]["old"] = {"chain": "Hearth", "gain_db": 0.0}  # as saved before
        project.save_song(root, data)
        got = returns({"new": {"chain": "Hearth"}, "room": {"chain": "Longhall"}, "old": {"chain": "Longhall"},
                       "hall": {"chain": "builtin:plate"}})
        self.assertEqual({bus: spec.get("plugin_print") for bus, spec in got.items()},
                         {"new": 2, "room": 2, "old": None, "hall": None})

    def test_a_copy_for_follow_holds_the_sound(self):
        import follow_tools

        root = self.lead()
        vst_host.capture_sound(root, "lead", preset=self.sound(self.synth, 0.25))
        mirror = root.parent / "mirror"
        follow_tools._mirror(root, mirror, set())
        self.assertEqual(self.patch_file(mirror).read_bytes(), self.patch_file(root).read_bytes())

    # ---- a lost file ----------------------------------------------------

    def test_a_missing_sound_file_stops_only_its_channel_and_capture_brings_it_back(self):
        root = self.lead()
        preset = self.sound(self.synth, 0.25)
        vst_host.capture_sound(root, "lead", preset=preset)
        held = self.patch_file(root)
        held.unlink()
        for mode in MODES:
            with self.subTest(mode=mode), self.assertRaisesRegex(Exception, "patches/" + held.name + ".*missing"):
                self.print_of(root, "lead", mode)
        project.update_track(root, "lead", gain_db=-2.0)
        project.update_track(root, "lead", engine=project.load_song(root)["tracks"]["lead"]["engine"])
        self.assertEqual(self.written(root)["tracks"]["lead"]["engine"]["state"]["sha256"] + ".vstpreset", held.name)
        told = vst_host.capture_sound(root, "lead", preset=preset)
        self.assertIn("missing", " ".join(told["warnings"]))
        self.assertAlmostEqual(self.level(root), 0.25, places=5)

    # ---- Studio ---------------------------------------------------------

    def answer(self, root) -> bytes:
        """What the bridge sends Studio for this song, as one line."""
        request, result = root.parent / "request.json", root.parent / "answer.json"
        request.write_text(json.dumps({"cmd": "song", "args": {"engine": str(ROOT), "song": str(root)},
                                       "result": str(result)}), encoding="utf-8")
        helper = ROOT / "integrations/minimax-code/miniapp/node/pawmusic_helper.py"
        done = sp.run([sys.executable, "-B", str(helper), "--job", str(request)], capture_output=True, text=True,
                      timeout=300)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        return result.read_bytes()

    def test_a_song_with_megabytes_of_saved_sounds_opens(self):
        root = self.song()
        midi_source = self.lead() / "midi/lead.mid"
        shutil.copyfile(midi_source, root / "midi/lead.mid")
        class_id = "0123456789ABCDEF" * 2
        sounds = [plugin_host._preset(class_id, os.urandom(800_000), b"") for _ in range(4)]
        data = self.written(root)
        for index, sound in enumerate(sounds):
            data["tracks"][f"t{index}"] = {
                "id": f"t{index}", "kind": "midi", "source": "midi/lead.mid", "clips": None, "gain_db": 0.0,
                "pan": 0.0, "mute": False, "solo": False, "fx": [], "sends": {}, "automation": {}, "locked": False,
                "lock_sha256": None, "provenance": {"origin": "human"},
                "engine": {"type": "vst3", "path": str(self.synth), "params": {},
                           "state": plugin_paths.make_state(sound)}}
        (root / "song.json").write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        limit = 8 * 1024 * 1024  # lib.mjs ends the helper on a longer line
        answer = self.answer(root)  # as saved before, not yet moved out
        self.assertTrue(json.loads(answer)["ok"])
        self.assertLess(len(answer), limit // 16)
        song = project.load_song(root)
        song["master"]["gain_db"] = -1.0
        project.save_song(root, song)
        self.assertLess((root / "song.json").stat().st_size, 20_000)
        self.assertEqual(sorted(p.read_bytes() for p in (root / "patches").iterdir()), sorted(sounds))
        self.assertLess(len(self.answer(root)), limit // 16)
        history = sum(p.stat().st_size for p in (root / ".paw_cache").rglob("*") if p.is_file())
        for gain in range(5):
            project.update_track(root, "t0", gain_db=-float(gain + 1))
        grown = sum(p.stat().st_size for p in (root / ".paw_cache").rglob("*") if p.is_file()) - history
        self.assertLess(grown, 100_000, "an edit copies the saved sounds into the undo history")


if __name__ == "__main__":
    unittest.main()
