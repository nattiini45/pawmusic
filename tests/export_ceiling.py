"""The own ceiling of a song whose mix runs outside the core: from sound revision 3 it is the core's
limiter, as in a mix in the core; earlier revisions, `earlier` and the maximizer keep the limiter they had."""
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
sys.path.insert(0, str(ROOT / "integrations" / "minimax-code" / "miniapp" / "node"))
import daw
import pawmusic_helper as helper
import project

RATE = 48000
TOOL = {"fx": "paw:eq", "id": "e1", "params": {}}


def db(value):
    return 20 * np.log10(max(float(value), 1e-12))


class OwnCeiling(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.count = 0

    def export(self, revision=None, track=None, master=None, returns=None):
        """A hot two-bar song with one take, and its exported master and receipt."""
        self.count += 1
        root = Path(self.tmp.name) / str(self.count)
        project.init_song(root, name="hot")
        t = np.arange(RATE * 4) / RATE
        hits = np.random.default_rng(5).standard_normal(len(t)) * ((t % 0.5) < 0.05)
        x = (0.8 * np.sin(2 * np.pi * 55 * t) + 0.5 * hits).astype(np.float32)
        (root / "takes").mkdir(exist_ok=True)
        sf.write(root / "takes" / "keys.wav", np.stack([x, x * 0.8], 1), RATE, subtype="FLOAT")
        song = project.load_song(root)
        song.update(bpm=120, bars=2)
        song["tracks"] = {"keys": {"id": "keys", "kind": "stem", "source": "takes/keys.wav", "engine": None, "gain_db": 0.0,
                                   "pan": 0.0, "mute": False, "solo": False, "locked": False,
                                   "clips": [{"start_bar": 0.0}]} | (track or {})}
        song["master"].update(gain_db=9.0)
        song["master"].update(master or {})
        song["returns"].update(returns or {})
        if revision:
            song["sound"] = revision
        project.save_song(root, song)
        self.said = helper.cmd_song({"engine": str(ROOT), "song": str(root)})["status"]["export_ceiling"]
        receipt = daw.render_song(root, tag="check", encode_flac=False, measure_loudness=False)
        audio = sf.read(root / "renders" / "check" / "master.wav", dtype="float32")[0]
        return audio, receipt["master"]["limiter"]

    def test_a_new_song_with_tools_on_tracks_only_gets_the_core_limiter(self):
        for name, track in (("no tool", {}), ("track tool", {"fx": [TOOL]}), ("send", {"sends": {"room": -9.0}})):
            with self.subTest(name):
                outside, info = self.export(track=track)
                self.assertEqual(info.get("in"), "core")
                self.assertLessEqual(daw.true_peak_dbtp(outside), -1.0 + 0.05)
                inside, _ = self.export(track=track, master={"mix": "core"})
                self.assertLess(db(np.abs(outside - inside).max()), -90.0)

    def test_older_master_effects_end_in_the_core_limiter_too(self):
        audio, info = self.export(master={"fx": [{"fx": "Gain", "gain_db": 3.0}]})
        self.assertEqual(info.get("in"), "core")
        self.assertLessEqual(daw.true_peak_dbtp(audio), -1.0 + 0.05)

    def test_the_song_answer_says_what_the_export_ends_in(self):
        core = {"mode": "true_peak", "in": "core"}
        cases = (
            ({}, {"stage": "core_limiter", "low_end": "kick_rounded"}, core),
            ({"master": {"low_end": "bass_apart"}}, {"stage": "core_limiter", "low_end": "bass_apart"}, core),
            ({"track": {"fx": [TOOL]}}, {"stage": "core_limiter", "low_end": "kick_rounded"}, core),
            ({"master": {"low_end": "earlier"}}, {"stage": "true_peak"}, {"mode": "true_peak"}),
            ({"master": {"mix": "core", "low_end": "earlier"}}, {"stage": "core_limiter", "low_end": "earlier"}, core),
            ({"revision": 2}, {"stage": "true_peak"}, {"mode": "true_peak"}),
            ({"revision": 2, "master": {"mix": "core"}}, {"stage": "core_limiter", "low_end": "earlier"}, core),
            ({"revision": 1, "master": {"fx": [TOOL]}}, {"stage": "core_limiter", "low_end": "earlier"}, core),
            ({"master": {"limiter": "maximizer"}}, {"stage": "maximizer"}, {"mode": "maximizer"}),
            ({"master": {"ceiling_db": None}}, {"stage": "none"}, None),
        )
        for args, said, exported in cases:
            with self.subTest(**args):
                _, info = self.export(**args)
                self.assertEqual(self.said, said)
                self.assertEqual(info and {key: info[key] for key in ("mode", "in") if key in info}, exported)

    def test_the_choice_of_low_notes_is_heard(self):
        usual, _ = self.export()
        for way in ("kick_whole", "bass_apart"):
            audio, info = self.export(master={"low_end": way})
            self.assertEqual(info.get("in"), "core")
            self.assertFalse(np.array_equal(audio, usual), way)

    def test_earlier_sounds_and_the_maximizer_keep_their_limiter(self):
        old, info = self.export(revision=2)
        self.assertNotIn("in", info)
        first, info = self.export(revision=1)
        self.assertNotIn("in", info)
        self.assertTrue(np.array_equal(first, old))
        chosen, info = self.export(master={"low_end": "earlier"})
        self.assertNotIn("in", info)
        self.assertTrue(np.array_equal(chosen, old), "earlier is the older limiter, sample for sample")
        loud, info = self.export(master={"limiter": "maximizer"})
        self.assertEqual(info["mode"], "maximizer")
        self.assertTrue(np.array_equal(loud, self.export(revision=2, master={"limiter": "maximizer"})[0]))


if __name__ == "__main__":
    unittest.main()
