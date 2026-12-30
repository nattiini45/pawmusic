"""paw:tape through the built core. Every check also runs against a planted fake
that must fail it."""
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import lfilter

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
from core_mastering import Case, S, db, lin, live_after_jump, music, noise, play, sine, stage, stereo  # noqa: E402
from core_clip import folded


def tape(**params):
    fields = {"auto_level": False}
    fields.update(params)
    return stage("paw:tape", **fields)


def tone_level(y, hz):
    seg = y[S // 2 : S, 0].astype(float) * np.hanning(S // 2)
    bin_ = hz // 2
    return float(20 * np.log10(np.abs(np.fft.rfft(seg))[bin_ - 3 : bin_ + 4].sum()))


def top_against_low(process, level):
    """How much the level of 10 kHz falls behind 200 Hz, each tone on its own."""
    gain = lambda hz: tone_level(process(sine(S, hz, level)), hz) - tone_level(sine(S, hz, level), hz)
    return gain(10000) - gain(200)


def check_level_and_tone(process, least=2.0):
    quiet, loud = top_against_low(process, -30.0), top_against_low(process, -4.0)
    assert quiet - loud >= least, f"loud highs fall only {quiet - loud:.2f} dB further than quiet ones"
    return quiet - loud


def false_tone(y, hz):
    """The loudest part that is neither the tone nor a harmonic of it, in dB under the tone."""
    n = 1 << 16
    w = np.kaiser(n, 24)
    spec = np.abs(np.fft.rfft(y[-n:, 0].astype(float) * w))
    tone = spec[round(hz * n / S) - 3 : round(hz * n / S) + 4].max()
    keep = np.ones(len(spec), bool)
    keep[:40] = False
    for h in range(1, S // 2 // hz + 2):
        k = round(h * hz * n / S)
        keep[max(0, k - 32) : k + 33] = False
    return float(20 * np.log10(spec[keep].max() / tone))


def harmonics(y, hz, n):
    seg = y[S // 2 : S, 0].astype(float) * np.hanning(S // 2)
    spec = np.abs(np.fft.rfft(seg))
    at = lambda f: spec[f // 2 - 3 : f // 2 + 4].sum()
    return float(20 * np.log10(at(hz * n) / at(hz) + 1e-12))


class Tape(Case):
    def test_level_and_tone_change_together(self):
        for speed in ("7.5", "15", "30"):
            drop = check_level_and_tone(lambda x: play(tape(speed=speed, drive_db=6.0), x), 1.5)
            print(f"\n  {speed} ips: loud highs fall {drop:.1f} dB further", end="")

    def test_a_curve_followed_by_an_equaliser_fails(self):
        def fake(x):
            shaped = np.tanh(x * 2.0) / 2.0
            return lfilter([0.3], [1.0, -0.7], shaped, axis=0).astype(np.float32)

        self.fails(check_level_and_tone, fake)

    def test_harmonics_rise_steadily_with_drive(self):
        found = []
        for drive in (-6.0, 0.0, 6.0, 12.0, 18.0):
            y = play(tape(drive_db=drive), sine(S, 200, -12.0))
            found.append(harmonics(y, 200, 3))
        print(f"\n  third harmonic by drive: {[round(v) for v in found]} dB", end="")
        self.assertTrue(all(b > a + 2 for a, b in zip(found, found[1:])), found)

    def test_quiet_sound_stays_linear(self):
        y = play(tape(drive_db=0.0), sine(S, 200, -46.0))
        self.assertLess(harmonics(y, 200, 3), -60.0)

    def test_speed_changes_the_tone(self):
        x = noise(2 * S, -30, 4)

        def band(y, lo, hi):
            spec = np.abs(np.fft.rfft(y[S:, 0])) ** 2
            return 10 * np.log10(spec[lo:hi].sum())

        out = {speed: play(tape(speed=speed), x) for speed in ("7.5", "15", "30")}
        self.assertLess(band(out["7.5"], 14000, 18000) - band(out["30"], 14000, 18000), -4.0)
        self.assertGreater(band(out["7.5"], 30, 70) - band(out["30"], 30, 70), 1.0)

    def test_fold_back_stays_down(self):
        worst = -200.0
        for params in ({"drive_db": 18.0}, {"drive_db": 6.0}, {"drive_db": 18.0, "bias": -1.0}, {"drive_db": 18.0, "bias": 1.0, "tuning": "three"}):
            worst = max(worst, folded(play(tape(**params), sine(3 * S, 5000, -6.0))))
        print(f"\n  5 kHz into tape, worst fold-back {worst:.1f} dB", end="")
        self.assertLessEqual(worst, -80.0)

    def test_version_2_folds_far_less_back_from_high_notes(self):
        worst = {v: max(false_tone(play(tape(v=v), sine(3 * S, hz, -12.0)), hz) for hz in (7001, 9001, 11003)) for v in (1, 2)}
        print(f"\n  worst false tone at default settings: version 1 {worst[1]:.1f} dB, version 2 {worst[2]:.1f} dB", end="")
        self.assertLessEqual(worst[2], -68.0)
        self.assertGreater(worst[1], -68.0)

    def test_a_curve_without_oversampling_fails_the_fold_back_check(self):
        x = sine(3 * S, 5000, -6.0)
        self.assertGreater(folded((np.tanh(x * 8.0) / 8.0).astype(np.float32)), -80.0)

    def test_hiss_and_wow_are_off_by_default_and_repeat_exactly_when_on(self):
        silence = np.zeros((S, 2), np.float32)
        self.assertEqual(np.abs(play(tape(), silence)).max(), 0.0)
        hissing = play(tape(hiss=0.5), silence)
        level = 20 * np.log10(np.std(hissing[4800:]))
        self.assertGreater(level, -90.0)
        self.assertLess(level, -55.0)
        x = sine(2 * S, 1000, -12.0)
        steady, moving = play(tape(), x), play(tape(wow=1.0), x)

        def pitch_spread(y):
            crossings = np.flatnonzero((y[:-1, 0] < 0) & (y[1:, 0] >= 0))
            fine = crossings + -y[crossings, 0] / (y[crossings + 1, 0] - y[crossings, 0])
            periods = np.diff(fine[100:])
            return periods.std() / periods.mean()

        self.assertLess(pitch_spread(steady), 2e-4)
        self.assertGreater(pitch_spread(moving), 5e-4)
        stages = [tape(wow=0.6, hiss=0.4, drive_db=6.0)]
        x = music(6)
        self.assertTrue(np.array_equal(play(stages, x, start=2 * S, frames=2 * S), live_after_jump(stages, x, 2 * S, 2 * S)))

    def test_live_equals_the_export_with_auto_level(self):
        x = music(8)
        stages = [stage("paw:tape", drive_db=9.0)]
        self.assertTrue(np.array_equal(play(stages, x), live_after_jump(stages, x, 0, len(x))))

    def test_auto_level_keeps_the_loudness(self):
        from core_mastering import integrated

        x = music(12)
        y = play(stage("paw:tape", drive_db=12.0), x)
        self.assertAlmostEqual(integrated(y), integrated(x), delta=0.5)
        with self.assertRaises(AssertionError):
            self.assertAlmostEqual(integrated(play(tape(drive_db=12.0), x)), integrated(x), delta=0.5)


if __name__ == "__main__":
    unittest.main()
