"""Which version of a built-in instrument a track plays, and what choosing a variant changes."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "Tools"), str(ROOT / "integrations/minimax-code/miniapp/node")]
import daw  # noqa: E402
import midi_ops  # noqa: E402
import pawmusic_helper as helper  # noqa: E402
import perform  # noqa: E402
import plugin_host  # noqa: E402
import plugin_paths  # noqa: E402
import project  # noqa: E402
import vst_host  # noqa: E402


class Versions(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "song"
        project.init_song(self.root, "versions", bpm=120.0, bars=1)
        midi_ops.write_midi(midi_ops.MidiDocument(960, 120.0, (4, 4), [midi_ops.Note(0, 1, 60, 100)], []),
                            self.root / "midi/a.mid")

    def add(self, track, engine):
        project.add_track(self.root, track, "midi", "midi/a.mid", engine=engine)

    def from_before(self):
        """Take the mark away, as in a song made before the current sound."""
        path = self.root / "song.json"
        song = json.loads(path.read_text(encoding="utf-8"))
        song.pop("sound", None)
        for track in song["tracks"].values():
            track["engine"].pop("sound", None)
        song["schema_version"] = project.SCHEMA_VERSION
        path.write_text(json.dumps(song), encoding="utf-8")

    def engine(self, track):
        return project.load_song(self.root)["tracks"][track]["engine"]

    def current(self, track):
        return project.current_instrument(project.load_song(self.root), self.engine(track))

    def choose(self, track, kind, name, **params):
        args = {"engine": str(ROOT), "song": str(self.root), "track": track, "type": kind, "name": name}
        helper.cmd_track_engine({**args, "params": params} if params else args)

    def stem(self, track):
        item = project.load_song(self.root)["tracks"][track]
        return daw._render_raw_track(self.root, item, 120.0, 2.0, 96000)

    def test_a_variant_moves_only_its_own_track_and_undo_brings_the_earlier_sound_back(self):
        self.add("lead", {"type": "synth", "name": "saw"})
        self.add("bass", {"type": "synth", "name": "saw"})
        self.from_before()
        earlier = self.stem("lead")
        self.choose("lead", "synth", "saw")
        self.assertFalse(self.current("lead"), "picking the same instrument again keeps the earlier sound")
        self.choose("lead", "synth", "saw", tone="full")
        self.assertTrue(self.current("lead"))
        self.assertFalse(self.current("bass"))
        self.assertFalse(np.array_equal(self.stem("lead"), earlier))
        np.testing.assert_array_equal(self.stem("bass"), earlier)
        project.undo(self.root)
        np.testing.assert_array_equal(self.stem("lead"), earlier)

    def test_an_older_song_with_only_instruments_is_offered_the_current_sound(self):
        self.add("lead", {"type": "synth", "name": "saw"})
        # Without the newer true-peak ceiling, only the instrument carries an earlier sound.
        song = project.load_song(self.root)
        song["master"]["ceiling_db"] = None
        project.save_song(self.root, song)
        self.assertFalse(project.earlier_sound(project.load_song(self.root)))
        self.from_before()
        self.assertTrue(project.earlier_sound(project.load_song(self.root)))
        self.choose("lead", "synth", "saw", tone="warm")
        self.assertFalse(project.earlier_sound(project.load_song(self.root)))

    def test_original_tuning_keeps_the_earlier_pluck_until_an_attack_is_chosen(self):
        self.add("keys", {"type": "synth", "name": "pluck"})
        current = self.stem("keys")
        self.choose("keys", "synth", "pluck", tuning="original")
        self.assertFalse(self.current("keys"))
        self.assertFalse(np.array_equal(self.stem("keys"), current))
        self.choose("keys", "synth", "pluck", attack="steady")
        self.assertEqual(self.engine("keys")["params"], {"tuning": "tuned", "attack": "steady"})
        self.assertTrue(self.current("keys"))
        self.choose("keys", "synth", "pluck", tuning="original")
        self.assertEqual(self.engine("keys")["params"], {"tuning": "original"})

    def test_a_setting_of_another_instrument_is_refused(self):
        self.add("drums", {"type": "synth", "name": "kit"})
        for params in ({"tone": "full"}, {"kit": "huge"}):
            with self.assertRaisesRegex(helper.BridgeError, "is for"):
                self.choose("drums", "synth", "kit", **params)

    def test_the_echo_setting_keeps_the_tracks_other_knobs(self):
        self.add("echo", {"type": "paw", "name": "Copper", "preset": None, "params": {"gain": 0.4}})
        self.from_before()
        rack = [{"name": "Copper", "playable": True}]
        with mock.patch.object(helper, "_paw_instruments", return_value=rack):
            self.choose("echo", "paw", "Copper", echo=2)
            self.assertEqual(self.engine("echo")["params"], {"gain": 0.4, "echo": 2})
            self.assertTrue(self.current("echo"))
            with self.assertRaisesRegex(helper.BridgeError, "echo setting"):
                self.choose("echo", "paw", "Copper", echo=7)

    def test_a_plugins_knob_named_like_a_synth_setting_is_its_own(self):
        maple = {"type": "paw", "name": "Maple", "preset": None, "params": {}}
        self.add("flute", maple)
        self.from_before()
        project.update_track(self.root, "flute", engine={**maple, "params": {"tone": 0.5, "attack": 0.2}})
        self.assertEqual(self.engine("flute")["params"], {"tone": 0.5, "attack": 0.2})
        self.assertFalse(self.current("flute"), "turning a knob keeps the earlier instrument")
        self.add("lead", {"type": "synth", "name": "saw"})
        with self.assertRaisesRegex(ValueError, "must be one of"):
            project.update_track(self.root, "lead", engine={"type": "synth", "name": "saw", "params": {"tone": 0.5}})

    def test_picking_a_variant_moves_a_track_that_is_marked_or_already_holds_one(self):
        self.add("marked", {"type": "synth", "name": "saw", "sound": 2})
        self.add("held", {"type": "synth", "name": "saw"})
        self.add("echo", {"type": "paw", "name": "Copper", "preset": None, "params": {}, "sound": 2})
        path = self.root / "song.json"
        song = json.loads(path.read_text(encoding="utf-8"))
        song.pop("sound")
        song["tracks"]["held"]["engine"] = {"type": "synth", "name": "saw", "params": {"tone": "warm"}}
        path.write_text(json.dumps(song), encoding="utf-8")
        self.choose("marked", "synth", "saw", tone="full")
        self.choose("held", "synth", "saw", tone="full")
        with mock.patch.object(helper, "_paw_instruments", return_value=[{"name": "Copper", "playable": True}]):
            self.choose("echo", "paw", "Copper", echo=2)
        self.assertEqual([t for t in ("marked", "held", "echo") if not self.current(t)], [])

    def test_a_copper_built_before_the_echo_setting_still_plays_and_says_so(self):
        class EarlierCopper:
            is_instrument = True
            parameters = {"gain": None}

            def __call__(self, messages, duration, sample_rate, **kwargs):
                return np.zeros((2, int(duration * sample_rate)), dtype="f")

        self.add("echo", {"type": "paw", "name": "Copper", "preset": None, "params": {"echo": 2}})
        item = project.load_song(self.root)["tracks"]["echo"]
        with mock.patch.object(perform, "load_plugin", return_value=EarlierCopper()), \
                mock.patch.object(plugin_paths, "rack_file", return_value=self.root / "Copper.vst3"), \
                vst_host.collect_notes() as said:
            daw._render_raw_track(self.root, item, 120.0, 2.0, 96000, vst_host_mode="in-process")
        self.assertIn("echo", " ".join(said))
        request = {"rack_name": "Copper", "params": {}, "optional": {"echo": 2}, "messages": [], "duration_s": 1.0,
                   "sample_rate": 48000, "num_channels": 2, "buffer_size": 512}
        with mock.patch.object(plugin_host, "load_plugin", return_value=EarlierCopper()), \
                mock.patch.object(plugin_paths, "rack_file", return_value=self.root / "Copper.vst3"), \
                vst_host.collect_notes() as said:
            vst_host._render_plugin(request)
        self.assertIn("echo", " ".join(said))

    def test_a_variant_on_an_older_song_keeps_older_copies_from_opening_it(self):
        self.add("lead", {"type": "synth", "name": "saw"})
        self.from_before()
        self.assertEqual(project.load_song(self.root)["schema_version"], project.SCHEMA_VERSION)
        self.choose("lead", "synth", "saw", tone="full")
        self.assertEqual(project.load_song(self.root)["schema_version"], project.NEWER_SCHEMA_VERSION)

    def test_every_variant_has_a_name_and_the_engine_takes_it(self):
        named = helper._variants()
        rows = [row for row in named if "of" in row]
        for settings in (project.INSTRUMENT_CHOICES, project.STRING_CHOICES, *project.PLUGIN_CHOICES.values()):
            for key, values in settings.items():
                told = {row["engine"]["params"][key] for row in rows if key in row["engine"]["params"]}
                self.assertEqual(told, set(values), key)
        versioned = {row["engine"]["name"] for row in rows if row["engine"]["type"] == "paw"}
        self.assertEqual(versioned, set(project.VERSIONED_PLUGINS))
        self.assertEqual(len({row["name"] for row in named}), len(named), "a name stands for one thing")
        rack = [{"name": name, "playable": True} for name in project.VERSIONED_PLUGINS]
        with mock.patch.object(helper, "_paw_instruments", return_value=rack), mock.patch("string_parts.check"):
            for row in rows:
                spec, _ = helper._engine_spec(project, {**row["engine"], "engine": str(ROOT)}, None)
                wanted = row["engine"]["params"]
                self.assertEqual(spec.get("sound", 3) < 3, wanted.get("version") == "earlier", row["id"])

    def panel(self, track, **fields):
        """A write of the strings panel, which states every field and clears what the engine lacks."""
        helper.cmd_track_engine({"engine": str(ROOT), "song": str(self.root), "track": track, "type": "strings",
                                 "preset": "", "bank": "", "path": "", "tuning": "", "settings": {}, **fields})

    def test_the_sound_of_strings_stays_through_a_change_and_another_starting_point_starts_fresh(self):
        with mock.patch("string_parts.check"):
            for older in (True, False):
                with self.subTest(older=older):
                    track = "old" if older else "new"
                    self.add(track, {"type": "strings", "name": "recorded", "preset": "clean-arpeggio"})
                    if older:
                        self.from_before()
                        self.panel(track, name="recorded", preset="clean-arpeggio", tuning="drop-d")
                        self.assertFalse(self.current(track), "a setting is not another instrument")
                    self.choose(track, "strings", "recorded", high_notes="soft")
                    self.assertTrue(self.current(track))
                    self.choose(track, "strings", "recorded", version="earlier")
                    held = self.engine(track)
                    self.assertEqual((held["sound"], held["preset"], held["settings"]["high_notes"]), (2, "clean-arpeggio", "soft"))
                    self.panel(track, name="recorded", preset="clean-arpeggio", tuning="drop-d", settings={"tone": 0.3})
                    held = self.engine(track)
                    self.assertEqual((held["sound"], held["tuning"], held["settings"]), (2, "drop-d", {"tone": 0.3}))
                    self.panel(track, name="recorded", preset="strumming")
                    held = self.engine(track)
                    self.assertEqual((held["preset"], held.get("tuning"), held.get("settings")), ("strumming", None, None))
                    self.assertTrue(self.current(track), "another starting point plays the current sound")

    def test_choosing_the_instrument_a_track_already_plays_changes_nothing(self):
        rack = [{"name": name, "playable": True} for name in ("Copper", "Maple", "Cedar")]
        held = {
            "lead": {"type": "synth", "name": "saw", "params": {"tone": "full", "release_s": 0.4}},
            "keys": {"type": "synth", "name": "pluck", "params": {"tuning": "tuned", "attack": "steady"}, "sound": 2},
            "drums": {"type": "synth", "name": "kit", "params": {"kit": "big"}},
            "riff": {"type": "paw", "name": "Copper", "preset": None, "params": {"echo": 2, "drive": 0.7}},
            "low": {"type": "paw", "name": "Maple", "preset": None, "params": {"fade": 1}},
            "warm": {"type": "paw", "name": "Cedar", "preset": "Fireside", "params": {"tone": 0.4}},
            "ring": {"type": "strings", "name": "recorded", "preset": "clean-strum", "settings": {"high_notes": "soft"}},
        }
        with mock.patch("string_parts.check"):
            for track, engine in held.items():
                self.add(track, engine)
            with mock.patch.object(helper, "_paw_instruments", return_value=rack):
                for track, engine in held.items():
                    before = self.engine(track)
                    args = {"preset": engine["preset"]} if engine["type"] == "strings" else {}
                    helper.cmd_track_engine({"engine": str(ROOT), "song": str(self.root), "track": track,
                                             "type": engine["type"], "name": engine["name"], **args})
                    self.assertEqual(self.engine(track), before, track)
                self.choose("warm", "paw", "Cedar", )
                helper.cmd_track_engine({"engine": str(ROOT), "song": str(self.root), "track": "warm",
                                         "type": "paw", "name": "Cedar", "preset": None})
                self.assertEqual(self.engine("warm")["params"], {}, "asking for no preset is another choice")
                self.choose("lead", "synth", "square")
                self.assertFalse(self.engine("lead").get("params"), "another instrument starts fresh")


if __name__ == "__main__":
    unittest.main()
