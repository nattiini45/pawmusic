"""Repair steps on a clip and the find-problems list. Every check is first run on
a planted fake that must fail it. Needs a core built from this source.
"""
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
sys.path.insert(0, str(ROOT / "Tools"))  # first: tests/ has a clip_edit.py too
import clip_edit
import daw
import project
import repair_find
import repair_material as m
import repair_steps
import repair_view

S = repair_steps.S


def damaged():
    x, _ = m.add_clicks(m.voice(3), 15)
    return m.stereo(x)


class Steps(unittest.TestCase):
    def test_add_set_move_remove(self):
        clip = {"id": "c1"}
        repair_steps.apply_op({"op": "repair", "clip": "c1", "add": {"tool": "hum"}}, clip)
        repair_steps.apply_op({"op": "repair", "clip": "c1", "add": {"tool": "clicks", "params": {"sensitivity": 6}}}, clip)
        self.assertEqual([s["id"] for s in clip["repair"]], ["r1", "r2"])
        repair_steps.apply_op({"op": "repair", "id": "r2", "set": {"on": False, "params": {"sensitivity": None, "kind": "mouth"}}}, clip)
        self.assertEqual(clip["repair"][1]["params"], {"kind": "mouth"})
        repair_steps.apply_op({"op": "repair", "id": "r2", "to": 0}, clip)
        self.assertEqual([s["id"] for s in clip["repair"]], ["r2", "r1"])
        repair_steps.apply_op({"op": "repair", "id": "r2", "remove": True}, clip)
        repair_steps.apply_op({"op": "repair", "id": "r1", "remove": True}, clip)
        self.assertNotIn("repair", clip)

    def test_a_refused_step_changes_nothing(self):
        clip = {"id": "c1", "repair": [{"id": "r1", "tool": "hum", "v": 1, "on": True, "params": {}}]}
        before = [dict(s, params=dict(s["params"])) for s in clip["repair"]]
        for op in (
            {"add": {"tool": "louder"}},
            {"add": {"tool": "hum", "params": {"amount": 3}}},
            {"add": {"tool": "hum", "from": "Drums"}},
            {"id": "r1", "set": {"params": {"base": "55"}}},
            {"id": "r9", "remove": True},
            {"id": "r1"},
        ):
            with self.assertRaises(ValueError, msg=op):
                repair_steps.apply_op({"op": "repair", **op}, clip)
            self.assertEqual(clip["repair"], before)

    def check_hearing(self, listen):
        x = damaged()
        kept = x.copy()
        clip = {"repair": [{"id": "r1", "tool": "clicks", "on": True, "params": {}}, {"id": "r2", "tool": "denoise", "on": False, "params": {}}]}
        for step in (None, "r1", "r2"):
            before, after, removed = (listen(x, clip, hear, step) for hear in ("before", "after", "removed"))
            np.testing.assert_array_equal(removed, before - after)
            self.assertGreater(np.max(np.abs(removed)), 0.01, f"{step}: nothing is heard as removed")
        np.testing.assert_array_equal(x, kept, "the recording was changed")
        # A switched-off step plays no part until it is switched on or listened to.
        np.testing.assert_array_equal(listen(x, clip, "after", None), listen(x, clip, "after", "r1"))

    def test_only_what_is_removed_can_be_heard(self):
        def in_place(x, clip, hear, step):
            out = repair_steps.listen(x, clip, hear, step)
            x *= 0.5
            return out

        def flipped(x, clip, hear, step):
            out = repair_steps.listen(x, clip, "after" if hear == "removed" else hear, step)
            return -out if hear == "removed" else out

        for fake in (in_place, flipped):
            with self.assertRaises(AssertionError):
                self.check_hearing(fake)
        self.check_hearing(repair_steps.listen)

    def test_a_print_is_made_once_and_is_the_same_again(self):
        x = damaged()
        clip = {"repair": [{"id": "r1", "tool": "clicks", "on": True, "params": {}}]}
        with tempfile.TemporaryDirectory() as folder:
            first = repair_steps.source(x, clip, Path(folder))
            files = sorted(Path(folder).rglob("*.wav"))
            self.assertEqual(len(files), 1)
            stamp = files[0].stat().st_mtime_ns
            np.testing.assert_array_equal(repair_steps.source(x, clip, Path(folder)), first)
            self.assertEqual(files[0].stat().st_mtime_ns, stamp)
            np.testing.assert_array_equal(repair_steps.source(x, clip), first)
            other = repair_steps.source(x, {"repair": [dict(clip["repair"][0], params={"sensitivity": 8})]}, Path(folder))
            self.assertEqual(len(list(Path(folder).rglob("*.wav"))), 2)
            self.assertFalse(np.array_equal(other, first))
        self.assertIs(repair_steps.source(x, {}), x)


class Find(unittest.TestCase):
    def check(self, find):
        clean = {"band": m.band(6), "drums": m.drums(4), "voice": m.voice(4), "chords": m.chords(4)}
        for name, x in clean.items():
            self.assertEqual(find(m.stereo(x)), [], f"{name} is clean")
        x = m.voice(6)
        hummed = x + 0.02 * np.sin(2 * np.pi * np.cumsum(np.full(len(x), 50.02)) / S) + 0.01 * np.sin(2 * np.pi * 150.06 * np.arange(len(x)) / S)
        cases = {
            "clicks": m.add_clicks(x, 8)[0],
            "hum": hummed,
            "declip": np.clip(x, -0.2, 0.2),
            "denoise": np.concatenate([np.zeros(S), x]) + 0.003 * np.random.default_rng(1).standard_normal(len(x) + S),
        }
        for tool, bad in cases.items():
            items = find(m.stereo(bad))
            self.assertIn(tool, [i["tool"] for i in items], f"{tool} not found")
            item = next(i for i in items if i["tool"] == tool)
            self.assertTrue(0 < item["confidence"] <= 1 and item["end"] > item["at"] and item["text"])
            repair_steps.check(item["step"])
            self.marked(tool, item, bad)

    def marked(self, tool, item, bad):
        """What the picture draws: one place per click or flat top, the pauses for noise, the hum's frequencies."""
        places = item["places"]
        self.assertTrue(all(item["at"] - 0.01 <= a < b <= item["end"] + 0.01 for a, b in places), places)
        if tool == "clicks":
            self.assertEqual(len(places), int(item["text"].split()[0]), "one place for each click")
        if tool == "declip":
            self.assertEqual(len(places), int(item["text"].split(": ")[1].split()[0]), "one place for each flat top")
        if tool == "denoise":
            self.assertLess(sum(b - a for a, b in places), 0.6 * len(bad) / S, "noise is marked where it is heard alone")
        if tool == "hum":
            self.assertAlmostEqual(item["hz"][0], 50.02, delta=0.05)
            self.assertAlmostEqual(item["hz"][1], 150.06, delta=0.1)

    def test_names_what_is_wrong_and_nothing_on_clean(self):
        everything = [{"tool": t, "at": 0, "end": 1, "confidence": 1, "text": "x", "step": {"tool": t}} for t in repair_find.KINDS]
        with self.assertRaises(AssertionError):
            self.check(lambda x: everything)
        with self.assertRaises(AssertionError):
            self.check(lambda x: [])
        whole = lambda x: [dict(i, places=[[i["at"], i["end"]]]) for i in repair_find.find(x)]
        with self.assertRaises(AssertionError):
            self.check(whole)
        self.check(repair_find.find)

    def test_an_accepted_item_repairs_only_its_own_place(self):
        x, places = m.add_clicks(m.chords(6), 4, seed=2)
        items = [i for i in repair_find.find(m.stereo(x)) if i["tool"] == "clicks"]
        self.assertGreater(len(items), 1)
        out = repair_steps.source(m.stereo(x), {"repair": [{"id": "r1", **items[0]["step"]}]})
        changed = np.flatnonzero(out[:, 0] != np.float32(x))
        self.assertTrue(len(changed))
        self.assertGreaterEqual(changed[0] / S, items[0]["at"] - 0.01)
        self.assertLessEqual(changed[-1] / S, items[0]["end"] + 0.01)


class OnASong(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "song"
        project.init_song(self.root, bpm=120.0, bars=2)
        for name, x in (("take", damaged()), ("drums", m.stereo(m.drums(3)))):
            sf.write(self.root / "stems" / f"{name}.wav", x, S, subtype="FLOAT")
        project.add_track(self.root, "Vocal", "stem", "stems/take.wav")
        project.add_track(self.root, "Drums", "stem", "stems/drums.wav")

    def track(self):
        return project.load_song(self.root)["tracks"]["Vocal"]

    def add(self, step):
        return clip_edit.edit(self.root, "Vocal", [{"op": "repair", "clip": "c1", "add": step}])["clips"]

    def printed(self):
        return daw._render_raw_track(self.root, self.track(), 120.0, 2.0, 4 * S)

    def test_the_export_plays_the_repaired_recording(self):
        def check(render):
            take = damaged()
            self.add({"tool": "clicks"})
            want = repair_steps.source(take, self.track()["clips"][0])
            self.assertGreater(np.max(np.abs(want - take)), 0.01)
            np.testing.assert_array_equal(render()[: len(take)], want)

        with self.assertRaises(AssertionError):
            check(lambda: damaged())
        clip_edit.edit(self.root, "Vocal", [{"op": "reset", "clip": "c1"}])
        self.assertNotIn("repair", self.track()["clips"][0])
        check(self.printed)
        np.testing.assert_array_equal(sf.read(self.root / "stems" / "take.wav", dtype="float32")[0], damaged(), "the recording was changed")

    def test_noise_left_after_a_repair_is_listed_as_what_is_left(self):
        x = np.concatenate([np.zeros(S), m.voice(5)])
        x = m.add_clicks(x + 0.003 * np.random.default_rng(1).standard_normal(len(x)), 3)[0]
        sf.write(self.root / "stems" / "hiss.wav", m.stereo(x), S, subtype="FLOAT")
        project.add_track(self.root, "Hiss", "stem", "stems/hiss.wav")

        def listed():
            return repair_view.problems(self.root, "Hiss")["problems"]

        def repair(change):
            clip_edit.edit(self.root, "Hiss", [{"op": "repair", "clip": "c1", **change}])

        fresh = next(i for i in listed() if i["tool"] == "denoise")
        self.assertIn("confidence", fresh)
        self.assertNotIn("left_db", fresh)
        repair({"add": {"tool": "denoise"}})
        items = listed()
        self.assertEqual([i["tool"] for i in items][-1], "denoise", "what is left comes after the real problems")
        left = items[-1]
        self.assertNotIn("confidence", left)
        self.assertLess(left["left_db"], -55)
        self.assertEqual(left["text"], f"Noise left after repair: {-left['left_db']} dB below full scale. A noise repair is already on this clip; a second one is rarely needed.")
        repair_steps.check(left["step"])
        # Switched off, the noise is a problem again.
        repair({"id": "r1", "set": {"on": False}})
        again = next(i for i in listed() if i["tool"] == "denoise")
        self.assertIn("confidence", again)
        self.assertNotIn("left_db", again)

    def test_clipping_in_the_right_channel_alone_is_listed(self):
        x = np.clip(0.9 * np.sin(2 * np.pi * 220 * np.arange(2 * S) / S), -0.5, 0.5).astype(np.float32)
        sf.write(self.root / "stems" / "right.wav", np.stack([np.zeros_like(x), x], 1), S, subtype="FLOAT")
        project.add_track(self.root, "Right", "stem", "stems/right.wav")
        item, = [i for i in repair_view.problems(self.root, "Right")["problems"] if i["tool"] == "declip"]
        self.assertIn("Clipped at -6.0 dB", item["text"])

    def test_a_learning_stretch_that_is_not_a_pair_is_refused_before_it_is_kept(self):
        for step in ({"tool": "denoise", "params": {"learn": [[0.1, 0.9]]}}, {"tool": "guitar", "params": {"buzz_db": 12, "learn": [0.9]}}):
            with self.subTest(step["tool"]), self.assertRaisesRegex(ValueError, "learn"):
                self.add(step)
        self.assertNotIn("repair", self.track()["clips"][0] if self.track().get("clips") else {})
        self.add({"tool": "denoise", "params": {"learn": [0.1, 0.9]}})
        self.printed()

    def test_a_split_alone_keeps_the_repaired_sound(self):
        self.add({"tool": "clicks"})
        whole = self.printed()

        def check(halves):
            np.testing.assert_array_equal(halves(), whole)

        with self.assertRaises(AssertionError):
            check(lambda: daw._render_raw_track(self.root, dict(self.track(), clips=[{k: v for k, v in self.track()["clips"][0].items() if k != "repair"}]), 120.0, 2.0, 4 * S))
        clip_edit.edit(self.root, "Vocal", [{"op": "split", "clip": "c1", "at_s": 1.3}])
        self.assertEqual([len(clip["repair"]) for clip in self.track()["clips"]], [1, 1])
        check(self.printed)

    def test_a_reader_that_does_not_wait_gets_the_last_print(self):
        self.add({"tool": "clicks"})
        clip_edit.print_repairs(self.root, "Vocal")
        self.assertEqual(clip_edit.unprinted(self.root, "Vocal"), [])
        self.add({"tool": "denoise"})

        def check(read):
            before = sorted((self.root / ".paw_cache" / "repair").glob("*.wav"))
            early = read()
            self.assertEqual(sorted((self.root / ".paw_cache" / "repair").glob("*.wav")), before, "reading printed the repair")
            self.assertEqual((early["printing"], [p.get("printing") for p in early["parts"]]), (["c1"], [True]))
            self.assertEqual(clip_edit.unprinted(self.root, "Vocal"), ["c1"])
            clip_edit.print_repairs(self.root, "Vocal")
            late = read()
            self.assertEqual((late["printing"], clip_edit.unprinted(self.root, "Vocal")), ([], []))
            self.assertNotEqual(late["parts"][0]["file"], early["parts"][0]["file"])
            self.assertEqual(late["parts"][0]["file"], clip_edit.parts(self.root, "Vocal")["parts"][0]["file"])

        with self.assertRaises(AssertionError):
            check(lambda: clip_edit.parts(self.root, "Vocal"))
        clip_edit.edit(self.root, "Vocal", [{"op": "repair", "clip": "c1", "id": "r2", "set": {"params": {"reduction_db": 12}}}])
        check(lambda: clip_edit.parts(self.root, "Vocal", wait=False))

    def test_an_excerpt_that_would_print_says_so(self):
        self.add({"tool": "clicks"})
        ask = lambda **kwargs: repair_view.listen(self.root, "Vocal", "c1", "after", **kwargs)
        self.assertEqual(ask(wait=False), {"pending": True})
        self.assertIn("file", repair_view.listen(self.root, "Vocal", "c1", "before", wait=False))
        self.assertIn("file", ask())
        self.assertIn("file", ask(wait=False))

    def test_a_print_goes_stale_when_the_leaking_recording_changes(self):
        self.add({"tool": "bleed", "from": "Drums"})

        def check(key):
            sf.write(self.root / "stems" / "drums.wav", m.stereo(m.drums(3)), S, subtype="FLOAT")
            before = key()
            sf.write(self.root / "stems" / "drums.wav", m.stereo(m.drums(3, seed=9)), S, subtype="FLOAT")
            self.assertNotEqual(key(), before)

        def forgetful():
            track = self.track()
            for step in track["clips"][0]["repair"]:
                del step["from"]
            return daw._track_cache_key(self.root, track, 120.0, 4 * S)

        with self.assertRaises(AssertionError):
            check(forgetful)
        check(lambda: daw._track_cache_key(self.root, self.track(), 120.0, 4 * S))

    def test_only_another_recording_can_leak_in(self):
        for other in ("Vocal", "Nobody"):
            with self.assertRaisesRegex(ValueError, "'from'", msg=other):
                self.add({"tool": "bleed", "from": other})
        self.assertFalse(self.track().get("clips"))

    def test_problems_and_listening_change_nothing(self):
        before = (self.root / "song.json").read_bytes()
        found = repair_view.problems(self.root, "Vocal")
        step = found["problems"][0]["step"]
        heard = repair_view.listen(self.root, "Vocal", "c1", "removed", add=step)
        self.assertIsNotNone(heard["peak_dbfs"])
        self.assertIsNone(repair_view.listen(self.root, "Vocal", "c1", "removed")["peak_dbfs"], "no step is on the clip yet")
        self.assertEqual((self.root / "song.json").read_bytes(), before)
        self.add(step)
        left = repair_view.problems(self.root, "Vocal")["problems"]
        self.assertNotIn(found["problems"][0]["at"], [p["at"] for p in left], "a kept repair is still listed")


if __name__ == "__main__":
    unittest.main()
