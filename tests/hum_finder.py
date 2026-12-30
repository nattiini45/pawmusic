"""The problem finder leaves held and repeated synth notes alone and still finds mains hum under playing."""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
import repair_audio
import repair_find

S = 48000
N = 16 * S


def saws(events, decay=0.0, detune=0.0):
    """Saw notes as (start s, length s, MIDI pitch)."""
    y = np.zeros(N)
    for start, length, pitch in events:
        at = int(start * S)
        u = np.arange(min(N - at, int((length + 0.02) * S))) / S
        env = np.minimum(1, u / 0.004) * np.clip((length + 0.02 - u) / 0.02, 0, 1) * np.exp(-decay * u)
        for cents in (-detune, detune) if detune else (0,):
            f = 440 * 2 ** ((pitch + cents / 100 - 69) / 12)
            y[at : at + len(u)] += 0.12 * env * sum(np.sin(2 * np.pi * f * h * u) / h for h in range(1, min(60, int(15000 / f))))
    return y


def progression(root, step, length):
    return saws([(i * step, length, root + (0, -4, 3, -2)[int(i * step // 4)]) for i in range(int(16 / step))], decay=1.0)


def hum(multiples, db, base=50.03):
    t = np.arange(N) / S
    return 10 ** (db / 20) * sum(a * np.sin(2 * np.pi * base * k * t + k) for k, a in multiples)


class HumTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.core = repair_audio.RepairCore()

    def find(self, x):
        return repair_find.find(np.stack([x, x], axis=1).astype(np.float32), core=self.core, tools=["hum"])

    def test_synth_notes_are_not_hum(self):
        t = np.arange(N) / S
        parts = {f"held saw {p}": saws([(0, 15.9, p)]) for p in (30, 34, 41, 55, 57, 67)}
        parts |= {f"eighths on {r}": saws([(i * 0.25, 0.2, r) for i in range(64)], decay=2.0) for r in (33, 36, 40)}
        parts |= {f"progression {r}": progression(r, 0.25, 0.2) for r in (35, 38)}
        parts |= {f"at 150 bpm {r}": progression(r, 0.2, 0.16) for r in (33, 41)}
        parts |= {f"pad chord {r}": saws([(0, 15.9, r + q) for q in (0, 3, 7)], detune=6) for r in range(57, 69)}
        parts |= {f"organ drone {r}": saws([(0, 15.9, r)]) for r in range(45, 57)}
        parts["decaying 50 Hz sub"] = sum(np.where(t >= a, np.exp(-(t - a) * 4), 0) * np.sin(2 * np.pi * 50 * (t - a)) * 0.3
                                          for a in np.arange(0.0, 16.0, 1.0))
        flagged = {name: (found[0]["confidence"], found[0]["hz"][:3]) for name, x in parts.items() if (found := self.find(x))}
        self.assertEqual(flagged, {})

    def test_hum_under_playing_is_still_found(self):
        bass = progression(33, 0.25, 0.2)
        gated = saws([(i * 2, 1.2, 45 + (0, 3, 5, 7)[i % 4]) for i in range(8)])
        held = saws([(0, 15.9, 45)])
        full = [(1, 1), (2, 0.5), (3, 0.4), (5, 0.2)]
        noise = 1e-4 * np.random.default_rng(3).standard_normal(N)
        for name, x, sure in (
            ("alone over a noise floor", noise + hum(full, -30), 0.75),
            ("only 100 Hz", noise + hum([(2, 1)], -30), 0.5),
            ("under a bass line", bass + hum(full, -30), 0.75),
            ("in the pauses", gated + hum(full, -30), 0.75),
            ("quiet, in the pauses", gated + hum(full, -50), 0.5),
            ("60 Hz", gated + hum([(1, 1), (2, 0.5), (3, 0.4)], -30, 60.04), 0.75),
        ):
            with self.subTest(name):
                found = self.find(x)
                self.assertEqual(len(found), 1, found)
                self.assertGreaterEqual(found[0]["confidence"], sure)
        with self.subTest("never heard alone, so not sure"):
            found = self.find(held + hum(full, -30))
            self.assertEqual(len(found), 1, found)
            self.assertLess(found[0]["confidence"], 0.5)
            self.assertIn("could be a played note", found[0]["text"])
            # The note's own line at 550 Hz is left out, and the repair stops below it.
            self.assertEqual([round(f) for f in found[0]["hz"]], [50, 100, 150])
            self.assertEqual(found[0]["step"]["params"]["harmonics"], 3)


if __name__ == "__main__":
    unittest.main()
