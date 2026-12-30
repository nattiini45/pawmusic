"""paw:gate through the real core: two thresholds, expander curve, times, duck
mode and keys. Each check also runs against a planted fake that must fail it."""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from core_comp import S, burst, comp, core_host, db, fails, gain_db, load, meters, noise, one, run, sine, square, wasm


def gate(key=None, link=None, ident="c", **fields):
    return comp("paw:gate", key=key, link=link, ident=ident, **fields)


def static(params, levels, hold=S):
    tone = np.concatenate([sine(hold, 1000, level) for level in levels])
    y = run(one(gate(**{"release_ms": 20.0, **params})), {"T": tone})["T"]
    return np.array([db(y[(k + 1) * hold - hold // 4 : (k + 1) * hold - 8, 0]).max() for k in range(len(levels))])


def switching(params, x):
    """How often the gate changes between open and closed, read from its gain."""
    y = run(one(gate(**params)), {"T": x})["T"]
    loud = np.abs(x[:, 0]) > 1e-4
    g = np.ones(len(x))
    g[loud] = np.abs(y[loud, 0] / x[loud, 0])
    state = g[loud] > 0.5
    return int(np.count_nonzero(np.diff(state.astype(int))))


class GateTests(unittest.TestCase):
    def test_a_fading_note_closes_the_gate_once(self):
        n = 4 * S
        t = np.arange(n) / S
        level = -20.0 - 10.0 * t + 1.5 * np.sin(2 * np.pi * 6 * t)
        x = (sine(n, 440, 0.0) * (10 ** (level / 20))[:, None]).astype(np.float32)

        def check(open_db, close_db):
            count = switching(dict(open_db=open_db, close_db=close_db, hold_ms=0.0, release_ms=5.0, range_db=60.0), x)
            assert count == 2, f"{count} changes, expected one opening and one closing"

        check(-40.0, -46.0)
        fails(self, check, -40.0, -40.0)

    def test_it_opens_and_closes_at_two_different_levels(self):
        levels = [-60.0, -43.0, -30.0, -43.0, -60.0, -43.0]

        def check(open_db, close_db):
            got = static(dict(open_db=open_db, close_db=close_db), levels)
            passed = got - np.array(levels) > -1.0
            assert list(passed) == [False, False, True, True, False, False], f"passed {list(passed)}"

        check(-40.0, -46.0)
        fails(self, check, -45.0, -46.0)
        fails(self, check, -40.0, -41.0)

    def test_expander_threshold_ratio_and_range(self):
        levels = np.array([-50.0, -40.0, -34.0, -20.0, -6.0])
        worst = 0.0

        def check(ratio, shown=-30.0, set_to=-30.0, set_ratio=None):
            got = static(dict(open_db=set_to, close_db=set_to, ratio=set_ratio or ratio, range_db=90.0, hold_ms=0.0), levels)
            want = levels - np.maximum(shown - levels, 0.0) * (ratio - 1.0)
            error = float(np.abs(got - want).max())
            assert error <= 0.1, f"ratio {ratio}: off by {error:.3f} dB"
            return error

        for ratio in (1.5, 2.0, 3.0):
            worst = max(worst, check(ratio))
        print(f"\n  expander curve, worst error {worst:.3f} dB", end="")
        fails(self, check, 2.0, -30.0, -30.6)
        fails(self, check, 2.0, -30.0, -30.0, 2.05)
        got = static(dict(open_db=-30.0, close_db=-30.0, range_db=12.0), levels)
        self.assertAlmostEqual(float(got[0]), -62.0, delta=0.05)

    def test_attack_hold_and_release_are_the_shown_times(self):
        on, off = S // 2, S
        levels = np.full(2 * S, -60.0)
        levels[on:off] = -10.0
        x = square(levels)

        def times(**params):
            y = run(one(gate(open_db=-30.0, close_db=-36.0, range_db=40.0, **params)), {"T": x})["T"]
            return -gain_db(y, x)

        def check(attack, hold, release, set_attack=None, set_release=None):
            gr = times(attack_ms=set_attack or attack, hold_ms=hold, release_ms=set_release or release)

            def reach(start, level, rising):
                i = start + int(np.argmax((gr[start:] >= level) if rising else (gr[start:] <= level)))
                frac = (level - gr[i - 1]) / (gr[i] - gr[i - 1])
                return (i - 1 + frac - (start - 1)) / S * 1000

            a = reach(on, 40 * np.exp(-1), False)
            # The last half wave of the loud part is still the peak for 4 samples.
            closing = off + int(round(hold * S / 1000)) + 4
            r = reach(closing, 40 * (1 - np.exp(-1)), True)
            errors = abs(a - attack) / attack, abs(r - release) / release
            assert max(errors) <= 0.02, f"shown {attack}/{release} ms, measured {a:.3f}/{r:.3f}"
            assert gr[closing - 2] < 0.01, "closed before the hold ran out"
            return errors

        worst = np.maximum(check(2.0, 0.0, 50.0), check(10.0, 100.0, 120.0))
        print(f"\n  gate attack within {100 * worst[0]:.3f} %, release within {100 * worst[1]:.3f} %", end="")
        fails(self, check, 2.0, 0.0, 50.0, 2.2)
        fails(self, check, 2.0, 0.0, 50.0, None, 53.0)

    def test_duck_mode_lowers_while_the_key_is_heard_and_returns(self):
        target, key = square(np.full(S, -12.0)), burst(floor=-80.0)

        def check(mode):
            y = run(one(gate({"track": "K"}, mode=mode, open_db=-30.0, close_db=-36.0, range_db=18.0, hold_ms=0.0, release_ms=20.0), "K"), {"T": target, "K": key})["T"]
            g = gain_db(y, target)
            assert abs(g[20000] + 18.0) < 0.05 and abs(g[5000]) < 0.05 and abs(g[-100]) < 0.05, f"gain {g[5000]:.2f} / {g[20000]:.2f} / {g[-100]:.2f} dB"

        check("duck")
        fails(self, check, "gate")

    def test_the_key_is_matched_to_the_sample(self):
        target = square(np.full(S, -12.0))
        on = 12345

        def check(shift, tap_latency):
            key = burst(on=on + shift, off=on + 9000 + shift, floor=-80.0)
            song = one(gate({"track": "K"}, mode="duck", open_db=-30.0, attack_ms=0.05), "K")
            if tap_latency:
                song["tracks"]["K"] = {"fx": [comp(ratio=1.0, auto_level=False, long_lookahead=True)]}
            y = run(song, {"T": target, "K": key})["T"]
            lowered = np.nonzero(gain_db(y, target) < -0.01)[0]
            assert lowered.size and lowered[0] == on, f"first lowered sample {lowered[:1]}, key starts at {on}"

        for tap_latency in (False, True):
            check(0, tap_latency)
            fails(self, check, 1, tap_latency)

    def test_lookahead_opens_before_the_sound(self):
        on = S // 2
        levels = np.full(S, -60.0)
        levels[on:] = -10.0
        x = square(levels)

        def check(look):
            y = run(one(gate(open_db=-30.0, range_db=40.0, attack_ms=0.5, lookahead_ms=look, long_lookahead=True)), {"T": x})["T"]
            assert -gain_db(y, x)[on] < 0.01, f"the first loud sample is lowered by {-gain_db(y, x)[on]:.2f} dB"

        check(10.0)
        fails(self, check, 0.0)

    def test_key_filter_and_listen(self):
        target = square(np.full(S, -12.0))

        def lowered(**params):
            y = run(one(gate({"track": "K"}, mode="duck", open_db=-30.0, range_db=18.0, **params), "K"), {"T": target, "K": sine(S, 60, -10.0)})["T"]
            return -gain_db(y, target)[S // 2 :].mean()

        self.assertGreater(lowered(), 17.0)
        self.assertLess(lowered(key_hp_hz=1000.0), 0.5)
        x, key = noise(S, -12.0), burst()
        heard = run(one(gate({"track": "K"}, listen="key"), "K"), {"T": x, "K": key})["T"]
        self.assertTrue(np.allclose(heard, key, atol=1e-7))


class RuleTests(unittest.TestCase):
    STAGE = dict(open_db=-30.0, close_db=-36.0, ratio=4.0, lookahead_ms=1.0, hold_ms=10.0, key_hp_hz=100.0)

    def test_bypass_neutral_and_start_position(self):
        x = noise(S, -12.0)

        def check(**params):
            y = run(one(gate(**params)), {"T": x})["T"]
            assert np.array_equal(y, x), "not the input"

        check(bypass=True, **self.STAGE)
        check(range_db=0.0)
        fails(self, check, open_db=0.0, close_db=0.0)
        song = one(gate(**self.STAGE))
        core = core_host.Core(wasm())
        run(song, {"T": noise(S, 0.0, 9)}, core=core)
        after = core.process([x], S // 2, S // 4, [0])[0]
        fresh = core_host.Core(wasm())
        fresh.load(song)
        self.assertTrue(np.array_equal(after, fresh.process([x], S // 2, S // 4, [0])[0]))

    def test_bad_input_gives_finite_output_that_falls_silent(self):
        x = np.zeros((3 * S, 2), dtype=np.float32)
        x[:480] = (1.0, -1.0)
        x[960:1440] = 1e-40
        x[1440] = (np.nan, np.inf)
        x[1441:2400] = 0.9
        for extra in ({}, {"mode": "duck"}, {"detect": "rms"}):
            y = run(one(gate(**{**self.STAGE, **extra})), {"T": x})["T"]
            self.assertTrue(np.isfinite(y).all(), extra)
            self.assertFalse(y[2 * S :].any(), extra)

    def test_a_fast_sweep_adds_no_click(self):
        x = sine(S, 220, -20.0)

        def step(control, points):
            song = one(gate(open_db=-30.0, close_db=-36.0, ratio=4.0, attack_ms=2.0, release_ms=20.0))
            song["tracks"]["T"]["automation"] = {"fx": [{"tool": "c", "param": control, "points": points}]}
            y = run(song, {"T": x})["T"][:, 0]
            return float(np.abs(np.diff(y[2400:])).max())

        def check(control, a, b, moving=None):
            allowed = max(step(control, [[0, a]]), step(control, [[0, b]])) + 0.001
            got = moving or step(control, [[0.25, a], [0.275, b]])
            assert got <= allowed, f"{control}: a step of {got:.4f}, the sound itself needs {allowed:.4f}"

        for control, a, b in (("open_db", -30.0, -5.0), ("range_db", 0.0, 60.0), ("ratio", 1.0, 20.0)):
            check(control, a, b)
        # A switch with no smoothing would jump by the whole signal.
        fails(self, check, "range_db", 0.0, 60.0, moving=0.1)

    def test_load_on_24_tracks(self):
        song = {"bpm": 120, "tracks": {f"T{i:02d}": {"fx": [gate(**self.STAGE)]} for i in range(24)}}
        print("\n  24 gates: %.1f %% of a block on average, %.1f %% at the 99th percentile" % load(song), end="")


if __name__ == "__main__":
    unittest.main()
