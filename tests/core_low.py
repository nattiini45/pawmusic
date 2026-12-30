"""paw:low through the built core. Every check also runs against a planted fake
that must fail it."""
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import butter, sosfilt

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
from core_mastering import Case, S, db, kicks, lin, live_after_jump, music, noise, play, sine, stage, stereo  # noqa: E402


def low(**params):
    return stage("paw:low", **params)


def lows(y, hz=200):
    return sosfilt(butter(4, hz, fs=S, output="sos"), y[:, 0].astype(float))


def crest(y):
    """Peak over average of the low band in dB, after the start."""
    v = lows(y)[S:]
    return float(20 * np.log10(np.abs(v).max() / np.sqrt(np.mean(v**2))))


def level(y, hz):
    spec = np.abs(np.fft.rfft(y[S : 2 * S, 0].astype(float) * np.hanning(S)))
    return float(20 * np.log10(spec[hz - 2 : hz + 3].sum() + 1e-12))


def low_shelf(x, amount_db=6.0):
    return (x + (lin(amount_db) - 1) * sosfilt(butter(1, 120, fs=S, output="sos"), x, axis=0)).astype(np.float32)


class LowEnd(Case):
    def test_at_rest_the_sound_passes_exactly(self):
        x = music(4)
        self.assertTrue(np.array_equal(play(low(), x), x))
        with self.assertRaises(AssertionError):
            self.assertTrue(np.array_equal(play(low(level_db=0.5), x), x))

    def test_punch_and_peaks_change_the_shape_not_only_the_level(self):
        x = kicks(6 * S, 0.5)

        def check(process, at_least=1.0):
            moved = crest(process(x)) - crest(x)
            assert abs(moved) >= at_least, f"peak over average moved {moved:+.2f} dB"
            return moved

        more = check(lambda v: play(low(punch=1.0), v))
        less = check(lambda v: play(low(punch=-1.0), v))
        # Holding peaks down also lowers some of the average, so less moves.
        cut = check(lambda v: play(low(peaks_db=9.0), v), 0.7)
        hit = lambda v: 20 * np.log10(np.abs(lows(v)[S:]).max())
        self.assertLess(hit(play(low(peaks_db=9.0), x)) - hit(x), -5.0)
        print(f"\n  low peak over average: punch +1 {more:+.1f} dB, punch -1 {less:+.1f} dB, peaks 9 {cut:+.1f} dB", end="")
        self.assertGreater(more, 0)
        self.assertLess(less, 0)
        self.assertLess(cut, 0)
        self.fails(check, low_shelf)

    def test_peak_control_takes_off_what_it_says_and_leaves_the_body(self):
        def lows_of(x, **params):
            v = play(low(listen_low=True, **params), x)[S:, 0].astype(float)
            return 20 * np.log10(np.abs(v).max()), 10 * np.log10(np.mean(v**2))

        x = kicks(8 * S, 0.5)
        uneven = x.copy()
        for k in range(0, len(x), 7 * S // 2):
            uneven[k : k + S // 2] *= 2.0

        def check(process, material, amount, at_least):
            (peak0, mean0), (peak1, mean1) = lows_of(material), process(material, amount)
            off, crest = peak0 - peak1, (peak1 - mean1) - (peak0 - mean0)
            assert abs(off - amount) <= 0.5 and crest <= -at_least, f"asked {amount}: peak -{off:.1f} dB, peak over average {crest:+.1f} dB"
            return crest

        peaks = lambda v, n: lows_of(v, peaks_db=n)
        found = [check(peaks, m, n, least) for m in (x, uneven) for n, least in ((3.0, 1.2), (6.0, 2.2), (12.0, 3.5))]
        print(f"\n  peak control 3 / 6 / 12 dB, peak over average: {[round(float(v), 1) for v in found]} dB", end="")
        # Turning the lows down takes the peaks off and the body with them.
        self.fails(check, lambda v, n: lows_of(v, level_db=-n), x, 6.0, 2.2)

    def test_peak_control_on_a_steady_note_only_turns_it_down(self):
        x = sine(4 * S, 55, -6.0)

        def check(y):
            seg = y[2 * S : 3 * S, 0].astype(float) * np.hanning(S)
            spec = np.abs(np.fft.rfft(seg)) ** 2
            rest = 10 * np.log10((spec[90:2000].sum() + 1e-30) / spec[52:59].sum())
            assert rest < -60.0, f"added {rest:.1f} dB"
            return rest

        added = check(play(low(peaks_db=6.0), x))
        print(f"\n  55 Hz held 6 dB down: everything added {added:.1f} dB under it", end="")
        self.fails(check, play(low(peaks_db=6.0, peak_style="gritty"), x))

    def test_sustain_lengthens_and_shortens_tails(self):
        x = kicks(6 * S, 0.5)

        def tail(y):
            v = lows(y)
            hit = S + int(0.0 * S)
            return float(10 * np.log10(np.mean(v[hit + S // 8 : hit + S // 4] ** 2) / np.mean(v[hit : hit + S // 16] ** 2)))

        longer, shorter = tail(play(low(sustain=1.0), x)), tail(play(low(sustain=-1.0), x))
        self.assertGreater(longer, tail(x) + 1.0)
        self.assertLess(shorter, tail(x) - 1.0)

    def test_the_weight_moves_the_lows_and_leaves_the_highs(self):
        x = (sine(3 * S, 60, -18.0) + sine(3 * S, 3000, -18.0)).astype(np.float32)
        y = play(low(level_db=6.0), x)
        self.assertAlmostEqual(level(y, 60) - level(x, 60), 6.0, delta=0.4)
        self.assertAlmostEqual(level(y, 3000), level(x, 3000), delta=0.1)
        only = play(low(listen_low=True), x)
        self.assertLess(level(only, 3000) - level(x, 3000), -40.0)

    def test_harmonics_are_added_above_the_lows(self):
        x = sine(3 * S, 60, -12.0)

        def check(y):
            found = max(level(y, 120), level(y, 180)) - level(y, 60)
            assert found > -30.0, f"overtones only {found:.1f} dB under the note"
            return found

        check(play(low(harmonics=1.0), x))
        self.fails(check, play(low(level_db=6.0), x))

    def test_mono_below_keeps_the_middle_only_down_low(self):
        t = np.arange(3 * S) / S
        side = 0.2 * np.sin(2 * np.pi * 50 * t) + 0.2 * np.sin(2 * np.pi * 2000 * t)
        x = np.stack([side, -side], axis=1).astype(np.float32)
        y = play(low(mono_below_hz=150.0), x)
        self.assertLess(level(y, 50) - level(x, 50), -30.0)
        self.assertAlmostEqual(level(y, 2000), level(x, 2000), delta=0.1)

    def test_live_equals_the_export(self):
        x = music(8)
        stages = [low(level_db=4, punch=0.6, harmonics=0.4, peaks_db=4, mono_below_hz=120, peak_style="gritty")]
        self.assertTrue(np.array_equal(play(stages, x), live_after_jump(stages, x, 0, len(x))))
        self.assertTrue(np.array_equal(play(stages, x, start=2 * S, frames=2 * S), live_after_jump(stages, x, 2 * S, 2 * S)))


if __name__ == "__main__":
    unittest.main()
