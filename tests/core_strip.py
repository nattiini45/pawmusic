"""The sound core's channel strip, measured on what the built file does to
audio. Every check is first run on a planted fake that must fail it: mostly a
strip that can only pan.
"""
import sys
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import core_host

S = core_host.RATE


def strip(**params):
    return {"fx": "paw:strip", "id": "strip", "params": params}


def play(stage, x, automation=None):
    track = {"fx": [stage]}
    if automation:
        track["automation"] = {"fx": automation}
    out, _ = core_host.render({"bpm": 120.0, "tracks": {"T": track}}, {("track", "T"): x}, 0, len(x), kinds=("post",))
    return out[("post", "T")]


def noise(n=S, seed=1):
    rng = np.random.default_rng(seed)
    return (rng.standard_normal((n, 2)) * 0.1).astype(np.float32)


def pan_only(x, pan=0.3):
    return x * np.array([1 - pan, 1 + pan], dtype=np.float32)


def delayed(v, samples):
    return np.concatenate([np.zeros(samples, dtype=v.dtype), v[: len(v) - samples]])


class StripTests(unittest.TestCase):
    def same(self, got, want, within=1e-6, what=""):
        worst = float(np.max(np.abs(got - want)))
        self.assertLessEqual(worst, within, f"{what} differs by {worst}")

    def check(self, params, want, within=1e-6):
        """The strip equals `want(x)`; a strip that only pans does not."""
        x = noise()
        self.same(play(strip(**params), x), want(x), within, str(params))
        with self.assertRaises(AssertionError):
            self.same(pan_only(x), want(x), within)

    def test_neutral_passes_every_sample_unchanged(self):
        x = noise()
        self.assertTrue(np.array_equal(play(strip(), x), x))
        with self.assertRaises(AssertionError):
            self.same(play(strip(width_pct=101), x), x, 0.0)

    def test_trim_and_output_level(self):
        g = 10 ** (-6 / 20)
        self.check({"trim_db": -6}, lambda x: x * np.float32(g))
        self.check({"output_db": -6}, lambda x: x * np.float32(g))

    def test_width_and_mono(self):
        def width(w):
            def want(x):
                mid, side = (x[:, 0] + x[:, 1]) / 2, (x[:, 0] - x[:, 1]) / 2 * w
                return np.stack([mid + side, mid - side], axis=1)
            return want

        for percent in (0, 50, 200):
            self.check({"width_pct": percent}, width(percent / 100))
        self.check({"mono": True}, width(0))

    def test_swap_and_polarity(self):
        self.check({"swap": True}, lambda x: x[:, ::-1])
        self.check({"polarity_l": True}, lambda x: x * np.array([-1, 1], dtype=np.float32))
        self.check({"polarity_r": True}, lambda x: x * np.array([1, -1], dtype=np.float32))
        # Flips belong to the input side, then the sides trade places.
        self.check({"swap": True, "polarity_l": True}, lambda x: np.stack([x[:, 1], -x[:, 0]], axis=1))

    def test_delay_of_one_side_is_exact_to_the_sample(self):
        for params, left, right in (
            ({"delay_l_samples": 1}, 1, 0),
            ({"delay_r_ms": 7}, 0, 336),
            ({"delay_l_ms": 1.5, "delay_l_samples": 3}, 75, 0),
            ({"delay_r_ms": 100, "delay_r_samples": 4800}, 0, 9600),
        ):
            self.check(params, lambda x, l=left, r=right: np.stack([delayed(x[:, 0], l), delayed(x[:, 1], r)], axis=1), 0.0)

    def test_bass_mono(self):
        t = np.arange(2 * S) / S

        def tone(hz, left, right):
            v = 0.2 * np.sin(2 * np.pi * hz * t)
            return np.stack([left * v, right * v], axis=1).astype(np.float32)

        def check(process):
            # Far below: both sides carry the same. Far above: untouched width.
            low = process(tone(30, 1, -1))[S:]
            high = process(tone(2000, 1, -1))[S:]
            self.assertLess(np.sqrt(np.mean(((low[:, 0] - low[:, 1]) / 2) ** 2)), 0.2 * 0.707 * 0.01)
            self.assertAlmostEqual(float(np.sqrt(np.mean(((high[:, 0] - high[:, 1]) / 2) ** 2))), 0.2 * 0.707, delta=0.001)
            # The sum keeps its level at every frequency, the crossover included.
            for hz in (30, 150, 2000):
                both = process(tone(hz, 1, 1))[S:]
                self.assertAlmostEqual(float(np.sqrt(np.mean(both[:, 0] ** 2))), 0.2 * 0.707, delta=0.001, msg=f"{hz} Hz")
                self.assertLess(np.max(np.abs(both[:, 0] - both[:, 1])), 1e-6)

        check(lambda x: play(strip(bass_mono_hz=150), x))
        for fake in (lambda x: x, lambda x: np.repeat(x.mean(axis=1, keepdims=True), 2, axis=1)):
            with self.assertRaises(AssertionError):
                check(fake)

    def test_automation_and_switches_move_without_a_step(self):
        t = np.arange(2 * S) / S
        v = (0.4 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
        x = np.stack([v, -0.5 * v], axis=1)
        own = float(np.max(np.abs(np.diff(x.astype(np.float64), axis=0)))) * 2

        def check(y, name="cut"):
            step = float(np.max(np.abs(np.diff(y.astype(np.float64), axis=0))))
            self.assertLess(step, own + 0.002, f"{name}: a step of {step}")

        for param, a, b in (("width_pct", 0, 200), ("swap", 0, 1), ("polarity_l", 0, 1), ("mono", 0, 1), ("trim_db", -48, 0), ("delay_l_ms", 0, 5), ("bass_mono_hz", 0, 300)):
            lane = [{"tool": "strip", "param": param, "points": [[0.2, a], [0.225, b], [0.6, b], [0.625, a]]}]
            check(play(strip(), x, lane), param)
        with self.assertRaises(AssertionError):
            cut = x.copy()
            cut[len(x) // 2 + 100:] *= -1
            check(cut)


if __name__ == "__main__":
    unittest.main()
