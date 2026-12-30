"""The repair tools, measured against the clean original of damage made on
purpose. Every check is first run on a planted fake that must fail it.

Each tool must beat doing nothing and leave undamaged material alone. Needs a
core built from this source (python engine/build.py).
"""
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import butter, iirnotch, lfilter, sosfiltfilt

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
sys.path.insert(0, str(ROOT / "tests"))
import repair_audio
import repair_material as m

S = repair_audio.S
CORE = repair_audio.RepairCore()


def through(tool, **params):
    def run(x):
        out, _ = CORE.run({"tool": tool, "params": params}, m.stereo(x))
        return out[:, 0].astype(np.float64)

    return run


def materials():
    return {
        "drums": m.drums(4),
        "voice": m.voice(4),
        "plucks": np.concatenate([0.4 * m.pluck(h, 0.5, i) for i, h in enumerate((196, 330, 247, 392, 262, 440, 220, 349))]),
        "chords": 0.8 * m.chords(4),
    }


class Clicks(unittest.TestCase):
    def check(self, repair):
        gains = []
        for name, clean in materials().items():
            damaged, _ = m.add_clicks(clean, 25)
            gain = m.sdr(clean, repair(damaged)) - m.sdr(clean, damaged)
            gains.append(gain)
            self.assertGreater(gain, 5.0, f"{name}: {gain:.1f} dB better than doing nothing")
            self.assertLess(m.changed_db(clean, repair(clean)), -40.0, f"{name}: the clean original changed")

        self.assertGreater(np.mean(gains), 6.0)

    def test_faults_go_and_attacks_stay(self):
        low = butter(4, 6000, "low", fs=S, output="sos")
        with self.assertRaises(AssertionError):
            self.check(lambda x: sosfiltfilt(low, x))
        self.check(through("clicks"))

    def test_dropped_marks_are_left_alone(self):
        clean = m.chords(4)
        damaged, places = m.add_clicks(clean, 12)
        a, b = places[0]
        span = [[(a - 100) / S, (b + 100) / S]]
        for params, kept in (({"skip": span}, True), ({"only": span}, False)):
            out = through("clicks", **params)(damaged)
            first = np.array_equal(out[a:b], damaged[a:b].astype(np.float32))
            rest = all(np.array_equal(out[c:d], damaged[c:d].astype(np.float32)) for c, d in places[1:])
            self.assertEqual((first, rest), (kept, not kept))


def hum(n, base=50.0, drift=0.25, level=0.03):
    t = np.arange(n) / S
    phase = np.cumsum(base + drift * np.sin(2 * np.pi * t / 7 + 1)) / S * 2 * np.pi
    g = np.random.default_rng(9)
    return sum(level / k ** 0.8 * (1 + 0.15 * np.sin(2 * np.pi * t / 5 + k)) * np.sin(k * phase + g.uniform(0, 6.28)) for k in range(1, 15))


class Hum(unittest.TestCase):
    def check(self, repair):
        for name, clean in (("band", np.tile(m.band(6), 2)), ("chords", np.tile(m.chords(6), 2))):
            damaged = clean + hum(len(clean))
            gain = m.sdr(clean, repair(damaged)) - m.sdr(clean, damaged)
            self.assertGreater(gain, 5.0, f"{name}: {gain:.1f} dB better than doing nothing")
            self.assertLess(m.changed_db(clean, repair(clean)), -60.0, f"{name}: the clean original changed")

    def test_drifting_overtones_go(self):
        b, a = iirnotch(50, 30, fs=S)
        with self.assertRaises(AssertionError):
            self.check(lambda x: lfilter(b, a, x))
        self.check(through("hum"))


def clip_to(x, sdr_db):
    peak = np.max(np.abs(x))
    low, high = 0.0, 1.0
    for _ in range(40):
        level = (low + high) / 2
        if m.sdr(x, np.clip(x, -level * peak, level * peak)) > sdr_db:
            high = level
        else:
            low = level
    return np.clip(x, -level * peak, level * peak)


class Declip(unittest.TestCase):
    def check(self, repair):
        for name, clean in (("voice", m.voice(2)), ("chords", 0.8 * m.chords(2))):
            for start in (7, 15):
                damaged = clip_to(clean, start).astype(np.float32)
                out = repair(damaged)
                self.assertGreater(m.sdr(clean, out) - m.sdr(clean, damaged), 4.0, f"{name} at {start} dB")
                sound = np.abs(damaged) < np.max(np.abs(damaged)) * 0.999
                np.testing.assert_array_equal(np.float32(out)[sound], damaged[sound], "a sample below the clip level changed")
            self.assertEqual(m.changed_db(clean, repair(clean)) < -100, True, f"{name}: the clean original changed")

    def test_flat_tops_are_rebuilt(self):
        with self.assertRaises(AssertionError):
            self.check(lambda x: 0.8 * x)
        with self.assertRaises(AssertionError):
            self.check(lambda x: 0.6 * np.tanh(x / 0.6))
        self.check(through("declip"))


class Denoise(unittest.TestCase):
    def check(self, repair):
        for name, clean in (("voice", m.voice(4)), ("chords", 0.8 * m.chords(4))):
            clean = np.concatenate([np.zeros(S // 2), clean])
            noise = np.random.default_rng(2).standard_normal(len(clean))
            noise *= np.sqrt(np.mean(clean ** 2)) * 10 ** (-15 / 20)
            damaged = clean + noise
            out = repair(damaged)
            self.assertGreater(m.sdr(clean, out) - m.sdr(clean, damaged), 5.0, name)
        clean = m.voice(4)
        self.assertLess(m.changed_db(clean, repair(clean)), -25.0, "the clean voice changed")

    def test_noise_under_the_notes_goes(self):
        def gate(x):
            size = 480
            out = x.copy()
            level = np.sqrt(np.mean(x[: S // 2] ** 2))
            for a in range(0, len(x), size):
                if np.sqrt(np.mean(x[a:a + size] ** 2)) < 2 * level:
                    out[a:a + size] = 0
            return out

        with self.assertRaises(AssertionError):
            self.check(gate)
        self.check(through("denoise"))

    def test_a_pointed_at_stretch_is_learned(self):
        clean = np.concatenate([np.zeros(S), 0.8 * m.chords(4)])
        noisy = clean + 0.02 * np.random.default_rng(4).standard_normal(len(clean))
        out = through("denoise", learn=[0.05, 0.9])(noisy)
        self.assertGreater(m.sdr(clean, out) - m.sdr(clean, noisy), 8.0)
        with self.assertRaisesRegex(ValueError, "learn"):
            through("denoise", learn=[0.9, 0.95])(noisy)


class Paint(unittest.TestCase):
    A, B = int(2.6 * S), int(2.64 * S)

    def check(self, fill):
        clean = 0.8 * m.chords(4)
        damaged = clean.copy()
        damaged[self.A:self.B] = 0
        out = fill(damaged)
        self.assertGreater(m.sdr(clean[self.A:self.B], out[self.A:self.B]), 12.0, "the gap is still a hole")
        far = np.r_[0:self.A - 4800, self.B + 4800:len(clean)]
        np.testing.assert_array_equal(np.float32(out)[far], np.float32(damaged)[far], "sound far from the area changed")
        step = np.max(np.abs(np.diff(out[self.A - 480:self.B + 480])))
        self.assertLess(step, 2 * np.max(np.abs(np.diff(clean))), "a click at an edge")

    def test_a_gap_is_filled_from_around_it(self):
        with self.assertRaises(AssertionError):
            self.check(lambda x: x.copy())
        self.check(through("paint", regions=[{"t0": self.A / S, "t1": self.B / S}]))

    def test_only_the_painted_range_is_removed(self):
        t = np.arange(3 * S) / S
        low, high = 0.3 * np.sin(2 * np.pi * 220 * t), 0.2 * np.sin(2 * np.pi * 3000 * t)
        for shape in (
            {"t0": 1.0, "t1": 2.0, "lo_hz": 2500, "hi_hz": 3500},
            {"points": [[1.0, 2500], [2.0, 2500], [2.0, 3500], [1.0, 3500]]},
            {"path": [[1.0, 3000], [2.0, 3000]], "width_hz": 600, "width_s": 0.1},
            {"t0": 1.0, "t1": 2.0, "lo_hz": 2500 / 3, "hi_hz": 3500 / 3, "overtones": 3},
        ):
            out = through("paint", mode="remove", regions=[shape])(low + high)
            middle = slice(int(1.2 * S), int(1.8 * S))
            self.assertGreater(m.sdr(low[middle], out[middle]), 30.0, shape)
            np.testing.assert_array_equal(out[: S // 2], np.float32(low + high)[: S // 2])
        kept = through("paint", mode="lower", amount_db=6.0, regions=[{"t0": 1.0, "t1": 2.0, "lo_hz": 2500, "hi_hz": 3500}])(high)
        level = 20 * np.log10(np.std(kept[int(1.2 * S):int(1.8 * S)]) / np.std(high))
        self.assertAlmostEqual(level, -6.0, delta=0.3)


class Guitar(unittest.TestCase):
    def check_squeaks(self, repair):
        for seed, notes in ((1, (110, 147, 196, 165)), (3, (330, 392, 440, 494))):
            clean = m.guitar(seed, notes)
            damaged, where = m.add_squeaks(clean, seed)
            out = repair(damaged)
            truth, before, after = (np.concatenate([x[a:b] for a, b in where]) for x in (clean, damaged, out))
            self.assertGreater(m.sdr(truth, after) - m.sdr(truth, before), 3.0, "the squeaks stay")
            self.assertLess(m.changed_db(clean, repair(clean)), -40.0, "the clean guitar changed")

    def test_squeaks_go_and_the_notes_stay(self):
        low = butter(4, 2000, "low", fs=S, output="sos")
        with self.assertRaises(AssertionError):
            self.check_squeaks(lambda x: sosfiltfilt(low, x))
        self.check_squeaks(through("guitar"))

    def check_buzz(self, repair):
        clean = np.concatenate([np.zeros(S), m.guitar(1, (110, 147, 196, 165))])
        t = np.arange(len(clean)) / S
        g = np.random.default_rng(5)
        buzz = sum(np.sin(2 * np.pi * 50 * k * t + g.uniform(0, 6)) / k ** 0.7 for k in range(1, 60, 2))
        damaged = clean + 0.012 * buzz / np.std(buzz) + 0.002 * g.standard_normal(len(t))
        self.assertGreater(m.sdr(clean, repair(damaged)) - m.sdr(clean, damaged), 2.5, "the buzz stays")

    def test_buzz_goes_with_its_measured_spectrum(self):
        with self.assertRaises(AssertionError):
            self.check_buzz(lambda x: x.copy())
        self.check_buzz(through("guitar", squeak_db=0.0, buzz_db=20.0, learn=[0.05, 0.95]))


class Bleed(unittest.TestCase):
    def pairs(self):
        return (("voice", m.voice(5), m.drums(5)), ("voice", m.voice(5), 0.8 * m.chords(5)), ("drums", m.drums(5), m.voice(5)))

    def check(self, repair):
        for i, (name, wanted, other) in enumerate(self.pairs()):
            heard = wanted + m.heard_at(other, m.room_path(i + 1, 7.0, -8))
            gain = m.sdr(wanted, repair(heard, other)) - m.sdr(wanted, heard)
            self.assertGreater(gain, 8.0, f"{name}: {gain:.1f} dB better than doing nothing")
            self.assertLess(m.changed_db(wanted, repair(wanted, other)), -40.0, f"{name}: changed with no leak")

    def core(self, x, other):
        out, _ = CORE.run({"tool": "bleed", "params": {}}, m.stereo(x), m.stereo(other))
        return out[:, 0].astype(np.float64)

    def test_the_other_instrument_goes_while_both_play(self):
        def gate(x, other):
            return np.where(np.abs(x) > 0.1, x, 0.0)

        with self.assertRaises(AssertionError):
            self.check(gate)
        self.check(self.core)

    def check_both_ways(self, repair):
        """The other track heard some of this one too."""
        for i, (name, wanted, other) in enumerate(self.pairs()):
            heard = wanted + m.heard_at(other, m.room_path(i + 1, 7.0, -10))
            reference = other + m.heard_at(wanted, m.room_path(i + 9, 7.0, -14))
            gain = m.sdr(wanted, repair(heard, reference)) - m.sdr(wanted, heard)
            self.assertGreater(gain, 3.0, f"{name}: {gain:.1f} dB better than doing nothing")

    def test_the_wanted_sound_is_kept_when_the_other_track_heard_it(self):
        def plain_least_squares(x, other):
            taps = 2048
            r = np.stack([np.concatenate([np.zeros(k), other[: len(other) - k]]) for k in range(0, taps, 4)], axis=1)
            return x - r @ np.linalg.lstsq(r, x, rcond=None)[0]

        with self.assertRaises(AssertionError):
            self.check_both_ways(plain_least_squares)
        self.check_both_ways(self.core)


class Every(unittest.TestCase):
    def test_the_same_recording_gives_the_same_print(self):
        x, _ = m.add_clicks(m.voice(2) + hum(2 * S), 10)
        for tool in ("clicks", "hum", "declip", "denoise"):
            a, _ = CORE.run({"tool": tool}, m.stereo(x))
            b, _ = repair_audio.RepairCore().run({"tool": tool}, m.stereo(x))
            np.testing.assert_array_equal(a, b, tool)

    def test_settings_are_checked(self):
        x = m.stereo(np.zeros(S))
        for step, words in (
            ({"tool": "clicks", "params": {"sensitivty": 3}}, "no setting"),
            ({"tool": "hum", "params": {"base": "55"}}, "one of"),
            ({"tool": "denoise", "params": {"reduction_db": 99}}, "from 0 to 40"),
            ({"tool": "paint", "params": {"regions": [{"t0": 2, "t1": 1}]}}, "region"),
            ({"tool": "nope"}, "Unknown repair"),
        ):
            with self.assertRaisesRegex(ValueError, words):
                CORE.run(step, x)

    def test_bad_numbers_and_silence_stay_quiet(self):
        x = m.stereo(np.zeros(S))
        x[100] = np.nan
        x[200] = np.inf
        for tool in ("clicks", "hum", "declip", "denoise"):
            out, _ = CORE.run({"tool": tool}, x)
            self.assertTrue(np.all(out == 0), tool)
        for other in (x, m.stereo(np.zeros(1)), m.stereo(m.drums(2))):
            out, _ = CORE.run({"tool": "bleed"}, x, other)
            self.assertTrue(np.all(out == 0), "bleed")
        out, _ = CORE.run({"tool": "bleed"}, m.stereo(np.ones(3) * 0.1), m.stereo(m.drums(2)))
        self.assertTrue(np.all(np.isfinite(out)))


if __name__ == "__main__":
    unittest.main()
