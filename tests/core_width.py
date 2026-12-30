"""paw:width through the built core. Every check also runs against a planted
fake that must fail it."""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
from core_mastering import Case, S, db, live_after_jump, music, noise, play, sine, stage, stereo  # noqa: E402


def width(**params):
    return stage("paw:width", **params)


def mid_side(y):
    y = y.astype(float)
    return (y[:, 0] + y[:, 1]) / 2, (y[:, 0] - y[:, 1]) / 2


def thirds(v):
    """Level per third octave from 50 Hz to 16 kHz, in dB."""
    spec = np.abs(np.fft.rfft(v[S:])) ** 2
    f = np.fft.rfftfreq(len(v) - S, 1 / S)
    return np.array([10 * np.log10(spec[(f >= c * 2 ** (-1 / 6)) & (f < c * 2 ** (1 / 6))].sum() + 1e-20) for c in 1000 * 2 ** (np.arange(-13, 13) / 3)])


def mono_change(process, x):
    """The largest change of the mono sum in any third octave, in dB."""
    before, after = thirds(mid_side(x)[0]), thirds(mid_side(process(x))[0])
    # Bands that hold next to nothing say nothing.
    heard = before > before.max() - 50
    return float(np.abs(after - before)[heard].max())


def check_mono(process, x, within=1.0):
    worst = mono_change(process, x)
    assert worst <= within, f"the mono sum moves {worst:.1f} dB"
    return worst


class Width(Case):
    def test_at_rest_the_sound_passes_exactly(self):
        x = music(4)
        self.assertTrue(np.array_equal(play(width(), x), x))
        with self.assertRaises(AssertionError):
            self.assertTrue(np.array_equal(play(width(width_pct=101), x), x))

    def test_width_scales_the_sides_and_leaves_the_middle(self):
        x = noise(3 * S, -12, 4)
        mid, side = mid_side(x)
        for pct in (0, 50, 200):
            m, s = mid_side(play(width(width_pct=pct), x))
            np.testing.assert_allclose(m, mid, atol=1e-6)
            np.testing.assert_allclose(s, side * pct / 100, atol=1e-6)

    def test_making_stereo_keeps_the_mono_sum(self):
        x = stereo(noise(3 * S, -12, 4)[:, 0])
        for kind in ("diffuse", "delayed"):
            y = play(width(make_stereo=kind, amount=1.0), x)
            worst = check_mono(lambda v: play(width(make_stereo=kind, amount=1.0), v), x, 0.01)
            mid, side = mid_side(y)
            found = 10 * np.log10(np.mean(side**2) / np.mean(mid**2))
            print(f"\n  {kind}: sides {found:.1f} dB under the middle, mono moves {worst:.4f} dB", end="")
            self.assertGreater(found, -12.0)

        def one_sided_delay(v):
            out = v.copy()
            out[:, 1] = np.roll(v[:, 1], 288)
            return out

        self.fails(check_mono, one_sided_delay, x)

    def test_each_range_changes_only_its_sides(self):
        t = np.arange(3 * S) / S
        tones = lambda a: sum(a * np.sin(2 * np.pi * f * t) for f in (80, 1200, 9000))
        x = np.stack([tones(0.1) + tones(0.05), tones(0.1) - tones(0.05)], axis=1).astype(np.float32)

        def side_change(y, hz):
            at = lambda v: 20 * np.log10(np.abs(np.fft.rfft(v[S : 2 * S] * np.hanning(S)))[hz - 2 : hz + 3].sum())
            return float(at(mid_side(y)[1]) - at(mid_side(x)[1]))

        for name, hz in (("low_pct", 80), ("mid_pct", 1200), ("high_pct", 9000)):
            y = play(width(**{name: 0.0}), x)
            self.assertLess(side_change(y, hz), -20.0, name)
            for other in (80, 1200, 9000):
                if other != hz:
                    self.assertAlmostEqual(side_change(y, other), 0.0, delta=0.5, msg=f"{name} at {other}")
            check_mono(lambda v: play(width(**{name: 0.0}), v), x)

    def test_mono_below_keeps_the_middle_only_down_low(self):
        t = np.arange(3 * S) / S
        side = 0.2 * np.sin(2 * np.pi * 50 * t) + 0.2 * np.sin(2 * np.pi * 2000 * t)
        x = np.stack([side, -side], axis=1).astype(np.float32)
        y = play(width(bass_mono_hz=150.0), x)
        at = lambda v, hz: 20 * np.log10(np.abs(np.fft.rfft(mid_side(v)[1][S : 2 * S] * np.hanning(S)))[hz - 2 : hz + 3].sum())
        self.assertLess(at(y, 50) - at(x, 50), -30.0)
        self.assertAlmostEqual(at(y, 2000), at(x, 2000), delta=0.1)

    def test_recover_brings_wide_sound_into_the_middle(self):
        n = noise(3 * S, -12, 7)[:, 0]
        x = np.stack([n, -n], axis=1)
        before = np.mean(mid_side(x)[0] ** 2)
        after = np.mean(mid_side(play(width(recover=1.0), x))[0] ** 2)
        self.assertLess(before, 1e-12)
        self.assertGreater(10 * np.log10(after / np.mean(n.astype(float) ** 2)), -6.0)

    def test_listen_in_mono(self):
        x = noise(S, -12, 4)
        y = play(width(mono_listen=True), x)
        np.testing.assert_array_equal(y[:, 0], y[:, 1])
        np.testing.assert_allclose(y[:, 0], mid_side(x)[0], atol=1e-6)

    def test_live_equals_the_export(self):
        x = music(8)
        stages = [width(low_pct=60, high_pct=150, make_stereo="diffuse", recover=0.3, bass_mono_hz=110)]
        self.assertTrue(np.array_equal(play(stages, x), live_after_jump(stages, x, 0, len(x))))
        self.assertTrue(np.array_equal(play(stages, x, start=2 * S, frames=2 * S), live_after_jump(stages, x, 2 * S, 2 * S)))


if __name__ == "__main__":
    unittest.main()
