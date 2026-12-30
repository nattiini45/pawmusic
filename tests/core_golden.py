"""The sound of each finishing tool's version, and of the playing filter's, held
to the exact sample on fixed material. A change here is a change of sound and needs a new version."""
import hashlib
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
from core_mastering import S, play, stage  # noqa: E402

# Renewed when the last oversampler filter and the delay-line read went to
# single precision to lower the load; core_precision.py holds these outputs to
# the agreed bar against the double-precision ones.
GOLDEN = {
    "limit-1": "11b26281953ef1f4",
    "limit-2": "645b25678d5174fe",
    "clip-1": "4fde8b639391d5cc",
    "tape-1": "4626e2ca98c353c9",
    "tape-2": "393d761e959a8eac",
    "filter-1": "f8fc7a6c907bc5be",
    "filter-2": "ec6fd7185712228d",
    "low-1": "809a36d266bc0efe",
    "width-1": "8e9d115ff642cfa6",
    "dither-1": "1a962b698b7f4e51",
}

SETTINGS = {
    "limit-1": stage("paw:limit", v=1, ceiling_db=-3.0),
    "limit-2": stage("paw:limit", gain_db=12.0, character="punch", bands="four", link=0.5, emphasis=0.5),
    "clip-1": stage("paw:clip", threshold_db=-12.0, knee_db=3.0, bands="three"),
    "tape-1": stage("paw:tape", drive_db=9.0, tuning="two", wow=0.5, hiss=0.3),
    "tape-2": stage("paw:tape", v=2, drive_db=9.0, tuning="two", wow=0.5, hiss=0.3),
    "filter-1": stage("paw:filter", drive_db=30.0, lfo_oct=2.0, resonance_pct=70.0),
    "filter-2": stage("paw:filter", v=2, drive_db=30.0, lfo_oct=2.0, resonance_pct=70.0),
    "low-1": stage("paw:low", level_db=4.0, punch=0.5, sustain=0.3, harmonics=0.5, peaks_db=4.0, mono_below_hz=120.0),
    "width-1": stage("paw:width", low_pct=60.0, high_pct=150.0, make_stereo="diffuse", recover=0.3, bass_mono_hz=110.0),
    "dither-1": stage("paw:dither", shape="ear"),
}


def material():
    """Noise bursts made from whole numbers, so every machine gets the same input."""
    rng = np.random.default_rng(11)
    x = rng.integers(-32768, 32768, (2 * S, 2)).astype(np.float32) / 65536
    x[np.arange(2 * S) % 12000 > 4000] *= 0.0625
    return x


def fingerprint(y):
    return hashlib.sha256(np.ascontiguousarray(y, dtype="<f4").tobytes()).hexdigest()[:16]


class Golden(unittest.TestCase):
    def test_each_version_sounds_as_it_did(self):
        x = material()
        found = {name: fingerprint(play(settings, x)) for name, settings in SETTINGS.items()}
        self.assertEqual(found, GOLDEN)

    def test_a_silent_change_of_sound_is_caught(self):
        x = material()
        moved = stage("paw:limit", v=1, ceiling_db=-3.01)
        self.assertNotEqual(fingerprint(play(moved, x)), GOLDEN["limit-1"])


if __name__ == "__main__":
    unittest.main()
