"""Collision analysis on generated material: which tracks fight, in which range,
in which bars, how strongly. The hearing model is approximate; these tests hold
it to cases where the answer is known.

Every check also runs against a stand-in that must fail it, such as a warning
that is always on. Needs a built core (python engine/build.py).
"""

from __future__ import annotations

import ctypes
import json
import sys
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
sys.path.insert(0, str(ROOT / "tests"))
import core_host
from core_room import MASKERS, S, bands, parts, probe, stereo

CAPACITY = 4096


def analyse(tracks, options=None, bar_seconds=2.0, piece=CAPACITY, core=None, start_seconds=0.0):
    """Feed each track (mono or stereo, after its fader) and read the report."""
    core = core or core_host.Core()
    core._send("paw_collide_open", json.dumps({"tracks": list(tracks), "bar_seconds": bar_seconds, "beats_per_bar": 4, "start_seconds": start_seconds}))
    for at in range(0, max(len(x) for x in tracks.values()), piece):
        for index, x in enumerate(tracks.values()):
            part = x[at : at + piece]
            part = stereo(part) if part.ndim == 1 else part
            pointer = core.call("paw_collide_buffer")
            buffer = np.ctypeslib.as_array((ctypes.c_float * (2 * CAPACITY)).from_address(core._base() + pointer)).reshape(2, CAPACITY)
            buffer[:, : len(part)] = part.T
            assert core.call("paw_collide_add", index, len(part)) == 0
    data = json.dumps(options or {}).encode()
    pointer = core.call("paw_alloc", len(data))
    ctypes.memmove(core._base() + pointer, data, len(data))
    text = core.call("paw_collide_report", pointer, len(data))
    core.call("paw_free", pointer, len(data))
    report = json.loads(ctypes.string_at(core._base() + text, core.call("paw_collide_text_len")))
    core.call("paw_collide_close")
    if "error" in report:
        raise ValueError(report["error"])
    return report


def always_on(tracks, options=None):
    """The stand-in: warns about any two tracks that both make sound, over the
    whole song and the whole spectrum."""
    names = [k for k, x in tracks.items() if np.abs(x).max() > 0]
    bars = int(len(next(iter(tracks.values()))) / S / 2)
    pairs = [
        {"covered": a, "by": b, "strength": 0.5, "reverse_strength": 0.5, "bars": [{"from": 0, "to": bars, "strength": 0.5}], "ranges": [{"lo_hz": 20, "hi_hz": 20000, "share": 1}]}
        for i, a in enumerate(names)
        for b in names[i + 1 :]
    ]
    return {"nothing_found": not pairs, "pairs": pairs}


def during(x, first_bar, last_bar, bar=2.0):
    """The sound only from bar `first_bar` up to `last_bar`."""
    out = np.zeros_like(x)
    a, b = int(first_bar * bar * S), int(last_bar * bar * S)
    out[a:b] = x[a:b]
    return out


def long(lo, hi, seed, level=-20):
    return bands(lo, hi, seed, level, 16 * S)


def check_quiet_on_separate_parts(report):
    tones = {"low": probe(200, -12, 8 * S), "high": probe(3000, -12, 8 * S)}
    noise = {"low": bands(200, 400, 1, -20, 8 * S), "high": bands(1600, 3200, 2, -20, 8 * S)}
    octave = {"low": probe(400, -12, 8 * S), "high": probe(800, -12, 8 * S)}
    for name, tracks in [("tones", tones), ("noise", noise), ("an octave apart", octave)]:
        got = report(tracks)
        assert got["nothing_found"] and not got["pairs"], f"{name}: {got['pairs']}"


def shared_tracks():
    """Two sounds in the same range, together only in bars 2 and 3."""
    return {"keys": long(500, 1000, 3), "guitar": during(long(500, 1000, 4), 2, 4)}


def check_bars_and_range(report):
    got = report(shared_tracks())
    assert len(got["pairs"]) == 1, got["pairs"]
    pair = got["pairs"][0]
    bars = [(b["from"], b["to"]) for b in pair["bars"]]
    assert bars == [(2, 4)], f"bars {bars}"
    lo, hi = pair["ranges"][0]["lo_hz"], pair["ranges"][0]["hi_hz"]
    assert 300 <= lo <= 600 and 900 <= hi <= 1500, f"range {lo} to {hi}"
    assert 0.4 <= pair["strength"] <= 0.65, f"strength {pair['strength']}"


class Separate(unittest.TestCase):
    def test_separate_parts_report_nothing(self):
        check_quiet_on_separate_parts(analyse)
        with self.assertRaises(AssertionError):
            check_quiet_on_separate_parts(always_on)

    def test_silence_reports_nothing(self):
        got = analyse({"a": np.zeros(4 * S), "b": np.zeros(4 * S)})
        self.assertTrue(got["nothing_found"])
        got = analyse({"a": long(500, 1000, 3), "b": np.zeros(16 * S)})
        self.assertTrue(got["nothing_found"], "a silent track is in nobody's way")


class Shared(unittest.TestCase):
    def test_which_bars_which_range_how_strongly(self):
        check_bars_and_range(analyse)
        with self.assertRaisesRegex(AssertionError, "bars"):
            check_bars_and_range(always_on)

    def test_who_covers_whom(self):
        tracks = {"quiet": long(500, 1000, 5, -35), "loud": long(500, 1000, 6, -20)}

        def check(pair):
            self.assertEqual((pair["covered"], pair["by"]), ("quiet", "loud"))
            self.assertGreater(pair["strength"], 0.85)
            self.assertLess(pair["reverse_strength"], 0.2)

        check(analyse(tracks)["pairs"][0])
        with self.assertRaises(AssertionError):
            check(always_on(tracks)["pairs"][0])

    def test_picture_and_moments_sit_where_the_fight_is(self):
        got = analyse(shared_tracks())
        pair = got["pairs"][0]
        self.assertEqual((got["first_bar"], got["bar_count"]), (0, 8))
        self.assertEqual(len(pair["history"]), 8)
        self.assertEqual([len(row) for row in pair["picture"]], [len(got["picture_hz"])] * 8)

        def placed(history, picture, moments):
            lit = [bar for bar, row in enumerate(picture) if max(row) > 0.05]
            strong = [bar for bar, h in enumerate(history) if h > 0.05]
            return lit == strong == [2, 3] and bool(moments) and all(2 <= m["bar"] < 4 for m in moments)

        self.assertTrue(placed(pair["history"], pair["picture"], pair["moments"]))
        self.assertFalse(placed([0.5] * 8, [[0.5] * 9] * 8, [{"bar": 0.0}]))
        octaves = dict(zip(got["picture_hz"], pair["picture"][2]))
        self.assertGreater(octaves[1000] + octaves[500], 10 * (octaves[4000] + octaves[125] + 0.001))

    def test_passage_pairs_range_and_sensitivity(self):
        tracks = shared_tracks() | {"bass": long(60, 120, 7)}
        self.assertTrue(analyse(tracks, {"start_bar": 0, "end_bar": 2})["nothing_found"])
        part = analyse(tracks, {"start_bar": 3, "end_bar": 6})
        self.assertEqual((part["first_bar"], part["bar_count"]), (3, 3))
        self.assertEqual([(b["from"], b["to"]) for b in part["pairs"][0]["bars"]], [(3, 4)])
        self.assertTrue(analyse(tracks, {"pairs": [["keys", "bass"]]})["nothing_found"])
        self.assertFalse(analyse(tracks, {"pairs": [["guitar", "keys"]]})["nothing_found"])
        self.assertTrue(analyse(tracks, {"lo_hz": 2000, "hi_hz": 8000})["nothing_found"])
        self.assertTrue(analyse(tracks, {"sensitivity": 0.9})["nothing_found"])
        self.assertFalse(analyse(tracks, {"sensitivity": 0.3})["nothing_found"])

    def test_a_passage_fed_on_its_own_keeps_the_songs_bar_numbers(self):
        passage = {k: x[4 * S : 8 * S] for k, x in shared_tracks().items()}

        def bars(start_seconds):
            got = analyse(passage, start_seconds=start_seconds)
            return got["first_bar"], [(b["from"], b["to"]) for b in got["pairs"][0]["bars"]]

        self.assertEqual(bars(4.0), (2, [(2, 4)]))
        self.assertNotEqual(bars(0.0), (2, [(2, 4)]), "without the offset the bars are wrong")

    def test_a_short_report_on_request(self):
        tracks = shared_tracks() | {"third": long(500, 1000, 8)}
        full = analyse(tracks)
        short = analyse(tracks, {"limit": 1, "picture": False, "moments": 0})
        self.assertEqual((len(full["pairs"]), full["pairs_found"]), (3, 3))
        self.assertEqual((len(short["pairs"]), short["pairs_found"]), (1, 3))
        self.assertNotIn("picture", short["pairs"][0])
        self.assertEqual(short["pairs"][0]["moments"], [])
        self.assertIn("picture", full["pairs"][0])
        self.assertEqual(short["pairs"][0]["strength"], full["pairs"][0]["strength"])
        self.assertLess(len(json.dumps(short)), len(json.dumps(full)) / 2)

    def test_the_report_is_labelled_and_mistakes_are_named(self):
        got = analyse(shared_tracks())
        self.assertIs(got["approximate"], True)
        self.assertIn("96 dB SPL", got["model"])
        with self.assertRaisesRegex(ValueError, "no track called 'drums'"):
            analyse(shared_tracks(), {"pairs": [["drums", "keys"]]})
        with self.assertRaisesRegex(ValueError, "unknown option 'bars'; valid: start_bar"):
            analyse(shared_tracks(), {"bars": 2})
        with self.assertRaises(ValueError):
            analyse({"only": long(500, 1000, 3)})

    def test_the_size_of_the_pieces_changes_nothing(self):
        whole = analyse(shared_tracks())
        self.assertEqual(analyse(shared_tracks(), piece=128), whole)
        self.assertEqual(analyse(shared_tracks(), piece=1777), whole)
        other = shared_tracks() | {"guitar": during(long(500, 1000, 4), 2, 5)}
        self.assertNotEqual(analyse(other, piece=128), whole)


class OnTheMix(unittest.TestCase):
    def test_the_voice_is_covered_by_the_guitar_where_it_sings(self):
        tracks = parts()
        got = analyse({k: tracks[k].astype(np.float32) for k in ("voice", *MASKERS)})

        def check(report):
            pair = next(p for p in report["pairs"] if (p["covered"], p["by"]) == ("voice", "guitar"))
            bars = [(b["from"], b["to"]) for b in pair["bars"]]
            assert bars == [(1, 3), (5, 7)], bars
            assert pair["ranges"][0]["lo_hz"] <= 500 and pair["ranges"][0]["hi_hz"] >= 2000, pair["ranges"]
            assert not any("hats" in (p["covered"], p["by"]) for p in report["pairs"]), "nothing is near the hats"

        check(got)
        with self.assertRaises(AssertionError):
            check(always_on({k: tracks[k] for k in ("voice", *MASKERS)}))


if __name__ == "__main__":
    unittest.main()
