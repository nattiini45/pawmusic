"""paw:clip through the built core. Every check also runs against a planted fake
that must fail it."""
import ctypes
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
from core_mastering import Case, S, core_host, db, kicks, lin, live_after_jump, music, noise, play, sine, song, stage, stereo, true_peak, wasm  # noqa: E402


def clip(**params):
    return stage("paw:clip", **params)


def folded(y, hz=5000):
    """The loudest part of the spectrum that is no harmonic of `hz`, in dB under the tone."""
    seg = y[S : 2 * S, 0].astype(float) * np.kaiser(S, 20)
    spec = np.abs(np.fft.rfft(seg))
    keep = np.ones(len(spec), bool)
    for h in range(0, S // 2 + hz, hz):
        keep[max(h - 30, 0) : h + 31] = False
    return float(20 * np.log10(spec[keep].max() / spec[hz - 10 : hz + 11].max()))


def check_fold_back(process, within=-80.0):
    worst = folded(process(sine(3 * S, 5000, -6.0)))
    assert worst <= within, f"fold-back at {worst:.1f} dB"
    return worst


class Clipper(Case):
    def test_below_the_threshold_the_output_is_the_input_exactly(self):
        # White noise swings well above its samples between them.
        x = noise(2 * S, -16, 2)
        for params in ({}, {"threshold_db": -6.0}, {"threshold_db": -6.0, "oversampling": "8x", "knee_db": 3.0}):
            y = play(clip(**params), x)
            self.assertTrue(np.array_equal(y, x), params)
        with self.assertRaises(AssertionError):
            self.assertTrue(np.array_equal(play(clip(threshold_db=-12.0), x), x))

    def test_fold_back_stays_down_at_the_hardest_setting(self):
        worst = -200.0
        for params in ({"threshold_db": -24.0}, {"threshold_db": -18.0}, {"threshold_db": -12.0, "knee_db": 6.0}, {"threshold_db": -24.0, "oversampling": "8x"}):
            worst = max(worst, check_fold_back(lambda x: play(clip(**params), x)))
        print(f"\n  5 kHz clipped, worst fold-back {worst:.1f} dB", end="")

    def test_a_clipper_without_oversampling_fails_the_fold_back_check(self):
        self.fails(check_fold_back, lambda x: np.clip(x, -lin(-18.0), lin(-18.0)))

    def test_it_holds_the_threshold_within_the_filter_overshoot(self):
        x = sine(2 * S, 997, 0.0)

        def check(threshold, within, process):
            y = process(x)[S // 2 :]
            assert abs(db(y).max() - threshold) <= within, f"peaks at {db(y).max():.2f} dB, threshold {threshold}"

        check(-6.0, 0.6, lambda v: play(clip(threshold_db=-6.0), v))
        check(-12.0, 0.8, lambda v: play(clip(threshold_db=-12.0), v))
        self.fails(check, -6.0, 0.6, lambda v: play(clip(threshold_db=-3.0), v))

    def test_listen_and_output_add_up_to_the_input(self):
        x = music(3)
        y = play(clip(threshold_db=-9.0), x)
        taken = play(clip(threshold_db=-9.0, listen="clipped"), x)
        self.assertGreater(np.abs(taken).max(), 0.01)
        self.assertLess(np.abs(y + taken - x).max(), 1e-6)

    def test_three_bands_are_flat_when_nothing_clips_and_clip_their_own_band(self):
        click = np.zeros((S, 2), np.float32)
        click[4800] = 0.1

        def check_flat(process):
            spectrum = np.abs(np.fft.rfft(process(click)[:, 0])) / 0.1
            worst = np.abs(20 * np.log10(spectrum[20:20000] + 1e-12)).max()
            assert worst < 0.05, f"{worst:.2f} dB from flat"

        check_flat(lambda v: play(clip(bands="three"), v))
        check_flat(lambda v: play(clip(bands="two"), v))
        self.fails(check_flat, lambda v: play(clip(bands="three", threshold_db=-24.0, high_db=-12.0), v))
        t = np.arange(2 * S) / S
        both = stereo(0.7 * np.sin(2 * np.pi * 60 * t) + 0.05 * np.sin(2 * np.pi * 9000 * t))
        low = play(clip(bands="three", threshold_db=-12.0, high_db=12.0, mid_db=12.0), both)

        def level(v, hz):
            return 20 * np.log10(np.abs(np.fft.rfft(v[S:, 0] * np.hanning(S)))[hz - 2 : hz + 3].sum())

        self.assertLess(level(low, 60) - level(both, 60), -5.0)
        self.assertAlmostEqual(level(low, 9000), level(both, 9000), delta=0.3)
        # One band clips the highs along with the bass.
        one = play(clip(threshold_db=-12.0), both)
        with self.assertRaises(AssertionError):
            self.assertAlmostEqual(level(one, 9000), level(both, 9000), delta=0.3)

    def test_the_resting_clipper_wakes_without_a_seam(self):
        x = np.zeros((2 * S, 2), np.float32)
        x[:] = sine(2 * S, 300, -30.0)
        x[S : S + 4800] = sine(4800, 300, 0.0)
        y = play(clip(threshold_db=-12.0), x)
        self.assertTrue(np.array_equal(y[: S - 4800], x[: S - 4800]))
        self.assertLess(np.abs(np.diff(y[:, 0])).max(), 0.05)
        # The same hit after a long rest and after none gives the same samples.
        busy = x.copy()
        busy[S // 2 : S // 2 + 4800] = sine(4800, 300, 0.0)
        z = play(clip(threshold_db=-12.0), busy)
        self.assertTrue(np.array_equal(z[S - 100 : S + 6000], y[S - 100 : S + 6000]))

    def test_the_meter_shows_what_is_shaved_off(self):
        x = sine(S, 200, 0.0)

        # The meter rests on the last piece played, so stop inside the sound.
        def shaved(**params):
            core = core_host.Core(wasm())
            core.load(song(clip(**params)))
            out = [i for i, o in enumerate(core.layout["outputs"]) if o["kind"] == "post"]
            core.process([x], 0, S // 2, out)
            entry = core.layout["tools"][0]
            values = (ctypes.c_float * core.layout["meter_count"]).from_address(core._base() + core.call("paw_meters"))
            return values[entry["meter_at"] + entry["meters"].index("shaved_db")]

        self.assertAlmostEqual(shaved(threshold_db=-6.0), 6.0, delta=0.5)
        self.assertEqual(shaved(), 0.0)

    def test_on_the_middle_or_the_sides_the_other_is_untouched(self):
        t = np.arange(2 * S) / S
        mid, side = 0.7 * np.sin(2 * np.pi * 100 * t), 0.2 * np.sin(2 * np.pi * 700 * t)
        x = np.stack([mid + side, mid - side], axis=1).astype(np.float32)
        parts = lambda v: ((v[:, 0] + v[:, 1]) / 2, (v[:, 0] - v[:, 1]) / 2)
        for scope, kept, changed in (("mid", 1, 0), ("side", 0, 1)):
            y = play(clip(threshold_db=-18.0, scope=scope), x)
            np.testing.assert_allclose(parts(y)[kept], parts(x)[kept], atol=1e-6)
            self.assertGreater(np.abs(parts(y)[changed] - parts(x)[changed]).max(), 0.01)

    def test_live_equals_the_export(self):
        x = music(8)
        stages = [clip(threshold_db=-10.0, bands="three", knee_db=2.0)]
        self.assertTrue(np.array_equal(play(stages, x), live_after_jump(stages, x, 0, len(x))))
        self.assertTrue(np.array_equal(play(stages, x, start=2 * S, frames=2 * S), live_after_jump(stages, x, 2 * S, 2 * S)))


if __name__ == "__main__":
    unittest.main()
