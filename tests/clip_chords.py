"""Transposing a clip that holds chords says so and names the effect that moves chords."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
import clip_edit
import project

S = 48000


def struck(chords, each=1.0, H=16, damped=False):
    """Struck strings, ringing into each other unless `damped` at the next one."""
    n = int(len(chords) * each * S)
    y = np.zeros(n)
    for i, chord in enumerate(chords):
        for pitch in chord:
            at = int((i * each + 0.05) * S)
            u = np.arange(n - at) / S
            f = 440 * 2 ** ((pitch - 69) / 12)
            end = np.minimum(1, np.maximum(0, (each - u) / 0.02)) if damped else 1
            y[at:] += 0.12 * end * sum(np.sin(2 * np.pi * f * h * np.sqrt(1 + 2e-4 * h * h) * u + h) * np.exp(-u * (1 + 0.4 * h)) / h
                                 for h in range(1, H)) * np.minimum(1, u / 0.0015)
    return y


def vowel(f0, seconds=4.0, vibrato=0.01, noise=0.0):
    t = np.arange(int(seconds * S)) / S
    phase = np.cumsum(f0 * (1 + vibrato * np.sin(2 * np.pi * 5 * t))) / S
    amp = lambda f: 1 / (1 + ((f - 600) / 150) ** 2) + 0.6 / (1 + ((f - 1200) / 200) ** 2) + 0.02
    y = sum(amp(f0 * h) * np.sin(2 * np.pi * h * phase) for h in range(1, 30) if f0 * h < 12000)
    return 0.3 * y / np.abs(y).max() + noise * np.random.default_rng(1).standard_normal(len(t))


CHORDS = {
    "sevenths": struck(((60, 64, 67, 71), (57, 60, 64, 69), (53, 57, 60, 65), (55, 59, 62, 67)), 2.0),
    "close triads": struck(((60, 64, 67), (57, 60, 64), (65, 69, 72), (55, 59, 62))),
    "inversions": struck(((64, 67, 72), (60, 64, 69), (57, 60, 65), (59, 62, 67))),
    "held triad": sum(0.1 * np.sin(2 * np.pi * f * h * np.arange(4 * S) / S + h * k) / h
                      for k, f in enumerate((261.63, 329.63, 392.0)) for h in range(1, 10)),
}
ONE_VOICE = {
    "vowel": vowel(220, vibrato=0.02),
    "low vowel": vowel(98),
    "wide vibrato": vowel(330, vibrato=0.04),
    "noisy vowel": vowel(220, vibrato=0.02, noise=0.04),
    "bass line": struck([(40,), (43,), (45,), (47,)] * 2, 0.5, damped=True),
    "melody": struck([(60,), (62,), (64,), (67,)] * 2, 0.5, damped=True),
}


class ChordTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for name in ("current_branch", "current_commit"):
            mock = patch.object(project, name, return_value="test")
            mock.start()
            self.addCleanup(mock.stop)

    def song(self, name, audio):
        d = self.root / name.replace(" ", "-")
        project.init_song(d, name="Chords", bpm=120.0, bars=4)
        sf.write(str(d / "stems" / "take.wav"), np.stack([audio, audio], axis=1).astype(np.float32), S, subtype="FLOAT")
        project.add_track(d, "Keys", "stem", "stems/take.wav")
        return d

    def transpose(self, d, semitones):
        return clip_edit.edit(d, "Keys", [{"op": "tune", "clip": "c1", "transpose": semitones}])

    def assert_named(self, d, found):
        self.assertEqual(len(found), 1, found)
        self.assertTrue(found[0].startswith("Clip c1:"), found)
        self.assertIn('method "chords"', found[0])
        self.assertEqual(clip_edit.describe(d, "Keys").get("warnings"), found)

    def method(self, d, name):
        return clip_edit.edit(d, "Keys", [{"op": "method", "clip": "c1", "method": name}])

    def test_chords_are_named(self):
        for name, audio in CHORDS.items():
            with self.subTest(name):
                d = self.song(name, audio)
                # A clip transposed from now on gets a method that moves chords, so there is nothing to say.
                self.assertNotIn("warnings", self.transpose(d, 3))
                self.assertNotEqual(clip_edit.describe(d, "Keys")["methods"]["c1"]["plays"], "voice")
                self.assert_named(d, self.method(d, "voice").get("warnings", []))
                self.assertNotIn("warnings", self.method(d, "chords"))
                self.assertNotIn("warnings", clip_edit.describe(d, "Keys"))
                self.method(d, "voice")
                self.assertNotIn("warnings", self.transpose(d, 0))
                self.assertNotIn("warnings", clip_edit.describe(d, "Keys"))

    def test_a_clip_that_keeps_the_one_voice_sound_is_named(self):
        d = self.song("kept", CHORDS["held triad"])
        self.transpose(d, 3)
        song = project.load_song(d)
        for key in ("sound", "heard"):
            song["tracks"]["Keys"]["clips"][0].pop(key, None)  # as a clip transposed before there were methods
        project.save_song(d, song)
        self.assert_named(d, clip_edit.describe(d, "Keys").get("warnings", []))

    def test_one_voice_is_left_alone(self):
        for name, audio in ONE_VOICE.items():
            with self.subTest(name):
                d = self.song(name, audio)
                self.assertNotIn("warnings", self.transpose(d, 3))
                self.assertNotIn("warnings", clip_edit.describe(d, "Keys"))


if __name__ == "__main__":
    unittest.main()
