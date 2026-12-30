"""A song with content an older pawmusic would leave out of the sound is saved in a newer format.

Released copies refuse any format but 1, so they refuse these songs instead of rendering them wrong.
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
import project

PLAIN_CLIP = {"start_bar": 0.0, "gain_db": -3.0, "fade_in_s": 0.1, "fade_out_s": 0.1, "trim_start_s": 0.0, "edit": 1}


class SongFormat(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "song"
        project.init_song(self.root, name="format")
        song = project.load_song(self.root)
        song["tracks"] = {"keys": {"id": "keys", "kind": "stem", "source": "takes/keys.wav", "fx": [{"fx": "Gain", "gain_db": -1}],
                                   "clips": [dict(PLAIN_CLIP)]}}
        song["master"]["limiter"] = "true_peak"
        # The cases below are about a song of the first sound revision.
        del song["sound"]
        project.save_song(self.root, song)

    def tearDown(self):
        self.tmp.cleanup()

    def written(self):
        return (self.root / "song.json").read_bytes()

    def saved(self, change):
        song = project.load_song(self.root)
        change(song)
        project.save_song(self.root, song)
        return json.loads(self.written())["schema_version"]

    def test_a_song_that_needs_something_unknown_is_refused_and_left_as_it_is(self):
        song = json.loads(self.written())
        cases = {("later-thing",): "This song uses later-thing. Update pawmusic to open it.",
                 ("tempo-list", "later-thing"): "This song uses tempo changes and later-thing. Update pawmusic to open it."}
        for needs, message in cases.items():
            with self.subTest(needs):
                (self.root / "song.json").write_text(json.dumps(dict(song, schema_version=3, needs=list(needs))), encoding="utf-8")
                before = self.written()
                with self.assertRaises(ValueError) as refused:
                    project.load_song(self.root)
                self.assertEqual(str(refused.exception), message)
                with self.assertRaises(ValueError):
                    project.update_track(self.root, "keys", gain_db=-6.0)
                self.assertEqual(self.written(), before)

    def test_a_song_that_needs_nothing_opens(self):
        song = json.loads(self.written())
        (self.root / "song.json").write_text(json.dumps(dict(song, needs=[])), encoding="utf-8")
        self.assertEqual(project.unknown_content(project.load_song(self.root)), [])

    def test_old_content_stays_as_it_was_byte_for_byte(self):
        before = self.written()
        self.assertEqual(json.loads(before)["schema_version"], 1)
        project.save_song(self.root, project.load_song(self.root))
        self.assertEqual(self.written(), before)

    def test_each_newer_content_marks_the_song_and_removing_it_unmarks_it(self):
        tool = {"fx": "paw:eq", "id": "t1", "params": {}}
        cases = {
            "track tool": lambda s: s["tracks"]["keys"]["fx"].append(dict(tool)),
            "return tool": lambda s: s["returns"]["room"].update(chain=[dict(tool)]),
            "master tool": lambda s: s["master"].update(fx=[dict(tool)]),
            "core mix": lambda s: s["master"].update(mix="core"),
            "string instrument": lambda s: s["tracks"].update(lead={"id": "lead", "kind": "midi", "source": "midi/lead.mid",
                                                                   "engine": {"type": "strings", "preset": "clean-arpeggio"}}),
        }
        values = {"tune": {"amount": 1.0}, "notes": [{"to": 60}], "stretch": 1.5, "harmonies": [{"steps": 3}],
                  "pitch_line": [[0.0, 60.0]], "stretch_line": [[0.0, 0.0]], "words": [{"a": 0.0, "b": 1.0}],
                  "level": [[0.0, -3.0]], "fade_in_shape": "slow", "fade_out_shape": "fast",
                  "repair": [{"id": "r1", "tool": "clicks"}],
                  "print": [0.0, 4.0]}
        for key, value in values.items():
            cases["clip " + key] = lambda s, key=key, value=value: s["tracks"]["keys"]["clips"][0].update({key: value})
        original = self.written()
        for name, change in cases.items():
            with self.subTest(name):
                (self.root / "song.json").write_bytes(original)
                self.assertEqual(self.saved(change), 2)
                self.assertEqual(project.load_song(self.root)["schema_version"], 2)
                (self.root / "song.json").write_bytes(original)
                self.assertEqual(self.saved(lambda s: None), 1)

    def test_taking_the_content_out_makes_the_song_readable_everywhere_again(self):
        self.assertEqual(self.saved(lambda s: s["master"].update(fx=[{"fx": "paw:eq"}])), 2)
        self.assertEqual(self.saved(lambda s: s["master"].update(fx=[])), 1)

    def test_built_in_tools_playing_a_newer_sound_are_refused_by_older_copies(self):
        eq = {"fx": "paw:eq"}
        # The mark alone changes nothing an older copy would play differently.
        self.assertEqual(self.saved(lambda s: s.update(sound=2)), 1)
        self.assertEqual(project.unknown_content(project.load_song(self.root)), [])
        self.assertEqual(self.saved(lambda s: s["master"].update(fx=[eq])), 3)
        self.assertEqual(self.saved(lambda s: s.pop("sound")), 2)
        # A tool's own mark counts in an older song.
        self.assertEqual(self.saved(lambda s: s["master"].update(fx=[dict(eq, sound=2)])), 3)
        self.assertEqual(self.saved(lambda s: s["master"].update(fx=[])), 1)

    def test_the_core_ceiling_of_a_newer_sound_is_refused_by_older_copies(self):
        # No built-in tool: the song's own ceiling in a core mix is what plays the newer limiter.
        def core(s, **master):
            s["master"].update({"mix": "core", "limiter": "true_peak", "ceiling_db": -1.0} | master)

        self.assertEqual(self.saved(core), 2)
        self.assertFalse(project.earlier_sound(json.loads(self.written()) | {"sound": project.SOUND_REVISION}))
        self.assertTrue(project.earlier_sound(json.loads(self.written()) | {"sound": 2}))
        self.assertTrue(project.earlier_sound(json.loads(self.written())))
        self.assertEqual(self.saved(lambda s: s.update(sound=2)), 3)
        # Where the core does not limit, the mark changes nothing.
        self.assertEqual(self.saved(lambda s: core(s, ceiling_db=None)), 2)
        self.assertEqual(self.saved(lambda s: core(s, limiter="maximizer")), 2)
        self.assertEqual(self.saved(lambda s: (core(s), s["master"].pop("mix"))), 1)
        # A chosen sound of the ceiling is one an older copy would not play, at any revision.
        self.assertEqual(self.saved(lambda s: core(s, low_end="earlier")), 3)
        self.assertFalse(project.earlier_sound(json.loads(self.written())))

    def test_the_own_ceiling_of_a_newer_sound_outside_the_core_is_refused_by_older_copies(self):
        # The mix runs outside the core, and from sound 3 the core limits it at its end.
        def own(s, **master):
            s["sound"] = project.SOUND_REVISION
            s["master"].update({"limiter": "true_peak", "ceiling_db": -1.0} | master)

        self.assertEqual(self.saved(own), 3)
        self.assertFalse(project.earlier_sound(json.loads(self.written())))
        self.assertEqual(self.saved(lambda s: own(s, ceiling_db=None)), 1)
        self.assertEqual(self.saved(lambda s: own(s, limiter="maximizer")), 1)
        # An older sound keeps its limiter and says that there is a newer one.
        self.assertEqual(self.saved(lambda s: (own(s), s.update(sound=2))), 1)
        self.assertTrue(project.earlier_sound(json.loads(self.written())))

    def test_a_master_or_compressor_choice_an_older_copy_lacks_is_refused_by_it(self):
        def comp(character, fx="paw:comp"):
            params = {"bands": [{"id": "b1"}, {"id": "b2", "character": character}]} if fx == "paw:multiband" else {"character": character}
            return {"fx": fx, "id": "c", "params": params}

        def track(stage):
            return lambda s: s["tracks"]["keys"]["fx"].append(stage)

        self.assertEqual(self.saved(lambda s: s["master"].update(limiter="fixed_gain")), 3)
        self.assertEqual(self.saved(lambda s: s["master"].update(limiter="true_peak")), 1)
        original = self.written()
        kept = {"c": {"now": "A", "kept": {"B": {"c": comp("warm_hold")}}}}
        cases = {f"{character} on a compressor": track(comp(character)) for character in ("punch_steady", "punch_late", "warm_hold", "warm_glue", 3)}
        cases |= {
            "a band": track(comp("warm_glue", "paw:multiband")),
            "a return": lambda s: s["returns"]["room"].update(chain=[comp("punch_late")]),
            "the master": lambda s: s["master"].update(fx=[comp("punch_late")]),
            "a kept state": lambda s: (track(comp("punch"))(s), s["tracks"]["keys"].update(quick_states=kept)),
        }
        for name, change in cases.items():
            with self.subTest(name):
                (self.root / "song.json").write_bytes(original)
                self.assertEqual(self.saved(change), 3)
        for name, stage in (("old movement", comp("warm")), ("old number", comp(2)), ("old band", comp("punch", "paw:multiband"))):
            with self.subTest(name):
                (self.root / "song.json").write_bytes(original)
                self.assertEqual(self.saved(track(stage)), 2)

    def test_a_new_song_with_an_instrument_that_sounds_different_now_is_refused_by_older_copies(self):
        # Nothing on the track says it: the song's own revision is what plays the current instrument.
        # A new song's own ceiling is itself a reason for the newer format.
        lead = {"id": "lead", "kind": "midi", "source": "midi/lead.mid"}
        clear = lambda s: s["master"].update(ceiling_db=None)
        for engine in ({"type": "synth", "name": "saw"}, {"type": "synth", "name": "pluck"}, {"type": "synth", "name": "kit"}):
            with self.subTest(engine["name"]):
                add = lambda s, engine=engine: s["tracks"].update(lead=dict(lead, engine=dict(engine)))
                self.assertEqual(self.saved(lambda s: (clear(s), s.update(sound=3), add(s))), 3)
                # The earlier instrument, chosen for the track, plays the same in an older copy.
                self.assertEqual(self.saved(lambda s: s["tracks"]["lead"]["engine"].update(sound=2)), 1)
                self.assertEqual(self.saved(lambda s: (s["tracks"].pop("lead"), s.pop("sound"))), 1)
        # A stem has no instrument.
        self.assertEqual(self.saved(lambda s: (clear(s), s.update(sound=3))), 1)

    def test_a_later_format_is_refused_in_words(self):
        song = json.loads(self.written())
        song["schema_version"] = 4
        (self.root / "song.json").write_text(json.dumps(song), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "needs a newer version of pawmusic"):
            project.load_song(self.root)

    def test_undo_and_redo_carry_the_format_with_the_content(self):
        self.saved(lambda s: s["master"].update(fx=[{"fx": "paw:eq"}]))
        self.assertEqual(project.undo(self.root)["song"]["schema_version"], 1)
        self.assertEqual(project.redo(self.root)["song"]["schema_version"], 2)


if __name__ == "__main__":
    unittest.main()
