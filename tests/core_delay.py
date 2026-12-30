"""paw:delay through the built sound core: repeats on the exact sample, sides,
reverse, filters and saturation in the feedback, drift, freeze and ducking.
Every measure also runs on a fake it must reject.

Build the core first: python engine/build.py
"""
import hashlib
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import lfilter, resample

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import core_host

S = 48000
CLEAN = {"lowcut_hz": 20, "highcut_hz": 20000, "dry": False, "amount_db": 0}


def run(x, params=None, key=None, bpm=120, **stage):
    fx = dict({"fx": "paw:delay", "id": "e", "params": params or {}}, **stage)
    tracks = {"T": {"fx": [fx]}}
    inputs = {("track", "T"): x}
    if key is not None:
        fx["key"] = {"track": "K"}
        tracks["K"] = {}
        inputs[("track", "K")] = key
    out, _ = core_host.render({"bpm": bpm, "tracks": tracks}, inputs, 0, len(x), kinds=("post",))
    return out[("post", "T")]


def wet(x, params=None, **kw):
    return run(x, dict(CLEAN, **(params or {})), **kw)


def impulse(seconds, at=100, left=1.0, right=1.0):
    x = np.zeros((int(S * seconds), 2), np.float32)
    x[at] = (left, right)
    return x


def stereo(v):
    return np.stack([v, v], axis=1).astype(np.float32)


def sine(seconds, hz, level=0.5, until=None):
    n = np.arange(int(S * seconds))
    v = level * np.sin(2 * np.pi * hz * n / S)
    if until is not None:
        v = v * (n < until * S)
    return stereo(v)


def arrival(y, near, side=0):
    """Where a repeat lands, to a sixteenth of a sample."""
    lo = int(near) - 32
    piece = resample(y[lo : lo + 64, side].astype(np.float64), 64 * 16)
    return lo + np.argmax(np.abs(piece)) / 16


def peak(y, start, end, side=0):
    return float(np.abs(y[int(start) : int(end), side]).max())


def db(y, start, end):
    v = y[int(start * S) : int(end * S)].astype(np.float64)
    return 10 * np.log10(np.mean(v**2) + 1e-30)


def lufs(x):
    """Gated loudness (ITU-R BS.1770, 48 kHz)."""
    k = x.astype(np.float64)
    k = lfilter([1.53512485958697, -2.69169618940638, 1.19839281085285], [1, -1.69065929318241, 0.73248077421585], k, axis=0)
    k = lfilter([1.0, -2.0, 1.0], [1, -1.99004745483398, 0.99007225036621], k, axis=0)
    size, step = int(0.4 * S), int(0.1 * S)
    power = np.array([np.sum(np.mean(k[i : i + size] ** 2, axis=0)) for i in range(0, len(k) - size + 1, step)])
    loud = power[-0.691 + 10 * np.log10(power + 1e-30) > -70]
    loud = loud[loud > 0.1 * loud.mean()]
    return -0.691 + 10 * np.log10(loud.mean())


def passage(seconds=8.0):
    n = int(S * seconds)
    t = np.arange(n) / S
    rng = np.random.default_rng(5)
    kick = np.sin(2 * np.pi * 55 * (t % 0.5)) * np.exp(-12 * (t % 0.5))
    bass = np.sin(2 * np.pi * np.array([55, 65.4, 73.4, 49])[(t // 1.0).astype(int) % 4] * t) * 0.5
    hat = rng.standard_normal(n) * np.exp(-60 * ((t + 0.25) % 0.5)) * 0.15
    return stereo((kick * 0.7 + bass + hat) * np.where((t // 2) % 2 == 0, 0.25, 0.6))


class DelayTests(unittest.TestCase):
    def test_repeats_land_on_the_exact_sample_at_three_tempos(self):
        notes = {"1/4": 1.0, "1/8d": 0.75, "1/8t": 1 / 3, "1/16": 0.25}
        for bpm in (90, 120, 130):
            for note, quarters in notes.items():
                step = quarters * 60 / bpm * S
                y = wet(impulse(7 * step / S + 0.2), {"note": note, "feedback": 0.8}, bpm=bpm)
                for k in range(1, 7):
                    self.assertLess(abs(arrival(y, 100 + k * step) - (100 + k * step)), 0.13, f"{bpm} {note} repeat {k}")
        # A time rounded to whole samples drifts off.
        step = 60 / 130 / 3 * S
        rounded = np.zeros((int(7 * step), 2), np.float32)
        for k in range(1, 7):
            rounded[100 + k * round(step)] = 0.8 ** (k - 1)
        self.assertGreater(abs(arrival(rounded, 100 + 6 * step) - (100 + 6 * step)), 1)

    def test_each_repeat_falls_by_the_feedback(self):
        def ratios(y):
            return [peak(y, 100 + (k + 1) * 6000, 101 + (k + 1) * 6000) / peak(y, 100 + k * 6000, 101 + k * 6000) for k in (1, 2, 3)]

        x = impulse(1.0)
        once = np.roll(x, 6000, axis=0) + np.roll(x, 12000, axis=0)
        self.assertGreater(abs(ratios(once + 1e-9)[0] - 0.6), 0.1, "a repeat without decay must fail")
        for r in ratios(wet(x, {"note": "1/16", "feedback": 0.6})):
            self.assertAlmostEqual(r, 0.6, places=5)

    def test_sides_ping_pong_and_separate_times(self):
        x = impulse(1.0)
        ping = wet(x, {"note": "1/16", "mode": "ping_pong", "feedback": 0.7})
        side = lambda y, k, c: peak(y, 100 + k * 6000, 101 + k * 6000, c)
        stay = wet(x, {"note": "1/16", "feedback": 0.7})
        bounces = lambda y: side(y, 1, 0) > 0.5 and side(y, 1, 1) == 0 and side(y, 2, 1) > 0.4 and side(y, 2, 0) == 0 and side(y, 3, 0) > 0.3
        self.assertFalse(bounces(stay), "a delay that keeps the sides must fail")
        self.assertTrue(bounces(ping))
        apart = wet(x, {"sync": False, "link": False, "time_ms": 100, "time_r_ms": 150, "feedback": 0})
        self.assertEqual((peak(apart, 4900, 4901, 0), peak(apart, 4900, 4901, 1)), (1.0, 0.0))
        self.assertEqual((peak(apart, 7300, 7301, 0), peak(apart, 7300, 7301, 1)), (0.0, 1.0))
        only_left = wet(impulse(1.0, right=0.0), {"note": "1/16", "feedback": 0.5})
        self.assertEqual(peak(only_left, 0, S, 1), 0.0)

    def test_reverse_plays_each_stretch_backwards(self):
        stretch = 6000
        x = stereo(np.random.default_rng(2).standard_normal(S) * 0.1)

        def mirrored(y):
            worst = 0.0
            for k in range(1, 6):
                j = np.arange(600, stretch - 600)
                worst = max(worst, float(np.abs(y[k * stretch + j, 0] - x[k * stretch - 1 - j, 0]).max()))
            return worst

        self.assertGreater(mirrored(wet(x, {"note": "1/16", "feedback": 0})), 0.05, "a forward delay must fail")
        self.assertLess(mirrored(wet(x, {"note": "1/16", "feedback": 0, "mode": "reverse"})), 1e-6)

    def test_filters_in_the_feedback_work_more_on_every_pass(self):
        def high_loss(y):
            spectrum = lambda k: np.abs(np.fft.rfft(y[100 + k * 6000 - 64 : 100 + k * 6000 + 960, 0], 4096))
            at = lambda k: 20 * np.log10(spectrum(k)[int(8000 / S * 4096)] / spectrum(k)[int(500 / S * 4096)])
            return at(1) - at(3)

        x = impulse(1.0)
        self.assertLess(abs(high_loss(wet(x, {"note": "1/16", "feedback": 0.7}))), 0.1, "no filter must fail")
        self.assertGreater(high_loss(wet(x, {"note": "1/16", "feedback": 0.7, "highcut_hz": 3000})), 8)

    def test_loop_drive_softens_loud_repeats_without_fold_back(self):
        params = {"sync": False, "time_ms": 100, "feedback": 0.0}

        def fold_back(y):
            v = y[S // 2 : S // 2 + S, 0].astype(np.float64)
            m = np.abs(np.fft.rfft(v * np.hanning(S)))
            fundamental = m[4998:5003].max()
            for h in range(0, S // 2 + 1, 5000):
                m[max(0, h - 4) : h + 5] = 0
            return 20 * np.log10(m.max() / fundamental + 1e-30)

        x = sine(2.0, 5000, 10 ** (-6 / 20))
        raw = x * 10 ** (24 / 20)
        raw = raw / np.sqrt(1 + raw * raw) / 10 ** (24 / 20)
        self.assertGreater(fold_back(raw), -40, "a curve without oversampling must fail")
        driven = wet(x, dict(params, loop_drive_db=24))
        self.assertLess(fold_back(driven), -80)
        repeated = wet(x, dict(params, loop_drive_db=24, feedback=0.95, highcut_hz=20000))
        self.assertLess(fold_back(repeated), -80, "every pass through the loop")
        level = lambda y: db(y, 1.0, 1.5)
        loud_loss = level(wet(x, params)) - level(driven)
        quiet = sine(2.0, 500, 0.001)
        quiet_loss = level(wet(quiet, params)) - level(wet(quiet, dict(params, loop_drive_db=24)))
        self.assertGreater(loud_loss, 6)
        self.assertLess(abs(quiet_loss), 0.1)

    def test_drift_moves_the_pitch_of_the_repeats(self):
        x = sine(6.0, 1000, 0.3)

        def spread(y):
            v = y[S:, 0].astype(np.float64)
            up = np.flatnonzero((v[:-1] < 0) & (v[1:] >= 0))
            when = up + v[up] / (v[up] - v[up + 1])
            hz = S * 10 / (when[10:] - when[:-10])
            return 1200 * np.log2(hz.max() / 1000), 1200 * np.log2(hz.min() / 1000)

        still = spread(wet(x, {"note": "1/16", "feedback": 0}))
        self.assertLess(max(map(abs, still)), 1, "a still delay must fail")
        up, down = spread(wet(x, {"note": "1/16", "feedback": 0, "drift_cents": 20, "drift_hz": 1.0}))
        self.assertAlmostEqual(up, 20, delta=2)
        self.assertAlmostEqual(down, -20, delta=2)

    def test_freeze_holds_the_loop(self):
        x = stereo(np.random.default_rng(2).standard_normal(8 * S) * 0.1)
        x[S:] = 0
        song = lambda freeze: {"bpm": 120, "tracks": {"T": {"fx": [{"fx": "paw:delay", "id": "e", "params": dict(CLEAN, note="1/8", feedback=0.4)}], "automation": {"fx": [{"tool": "e", "param": "freeze", "points": [[0.4, 0], [0.45, freeze]]}]}}}}
        play = lambda freeze: core_host.render(song(freeze), {("track", "T"): x}, 0, len(x), kinds=("post",))[0][("post", "T")]
        self.assertLess(db(play(0), 6, 7), db(play(0), 1, 2) - 30)
        held = play(1)
        self.assertGreater(db(held, 2, 3), -40)
        self.assertEqual(db(held, 6, 7), db(held, 2, 3))

    def test_width_zero_is_mono(self):
        x = impulse(1.0, right=0.0)
        self.assertNotEqual(peak(wet(x, {"note": "1/16"}), 6100, 6101, 0), peak(wet(x, {"note": "1/16"}), 6100, 6101, 1))
        mono = wet(x, {"note": "1/16", "width": 0})
        self.assertTrue(np.array_equal(mono[:, 0], mono[:, 1]))

    def test_ducking_follows_the_key(self):
        x = stereo(np.random.default_rng(4).standard_normal(4 * S) * 0.05)
        n = np.arange(len(x))
        key = stereo(0.4 * np.sin(2 * np.pi * 200 * n / S) * ((n / S) % 2 < 1))
        plain = wet(x, {"note": "1/16"})
        ducked = wet(x, {"note": "1/16", "duck_db": 18, "duck_release_ms": 50}, key=key)
        self.assertLess(db(ducked, 2.3, 2.9), db(plain, 2.3, 2.9) - 16)
        self.assertGreater(db(ducked, 3.6, 3.95), db(plain, 3.6, 3.95) - 1.5)
        itself = wet(x, {"note": "1/16", "duck_db": 18})
        self.assertGreater(float(np.abs(itself - plain).max()), 1e-3, "ducking itself is what a silent key must not do")
        self.assertTrue(np.array_equal(wet(x, {"note": "1/16", "duck_db": 18}, key=np.zeros_like(key)), plain))

    def test_the_default_is_no_louder_on_a_passage(self):
        x = passage()
        self.assertGreater(lufs(run(x, {"amount_db": 6, "feedback": 0.8})) - lufs(x), 0.5, "loud repeats must fail")
        y = run(x)
        self.assertLess(lufs(y) - lufs(x), 0.5)
        self.assertGreater(np.abs(y - x).max(), 0.02)

    def test_live_equals_the_export(self):
        x = passage()
        fx = {"fx": "paw:delay", "id": "e", "auto_level": True, "params": {"note": "1/8d", "amount_db": -3, "drift_cents": 6, "duck_db": 9}}
        song = {"bpm": 130, "tracks": {"T": {"fx": [fx]}}}
        measuring = core_host.Core()
        export, _ = core_host.render(song, {("track", "T"): x}, 0, len(x), kinds=("post",), core=measuring)
        live = core_host.Core()
        live.load(song)
        post = next(i for i, o in enumerate(live.layout["outputs"]) if o["kind"] == "post")
        estimate = live.process([x], 0, len(x), [post])[0]
        self.assertFalse(np.array_equal(estimate, export[("post", "T")]), "without the stored values Live differs")
        live.load_lanes(measuring.lanes())
        self.assertTrue(np.array_equal(live.process([x], 0, len(x), [post])[0], export[("post", "T")]))

    def test_the_sound_of_version_one(self):
        x = passage(4.0)
        cases = {
            "plain": {},
            "tape": {"note": "1/8d", "loop_drive_db": 10, "drift_cents": 8, "feedback": 0.6},
            "reverse": {"mode": "reverse", "note": "1/8"},
        }
        golden = {name: hashlib.sha256(run(x, p).tobytes()).hexdigest()[:16] for name, p in cases.items()}
        other = hashlib.sha256(run(x, {"feedback": 0.36}).tobytes()).hexdigest()[:16]
        self.assertNotEqual(other, GOLDEN["plain"])
        self.assertEqual(golden, GOLDEN)


# Renewed when the last oversampler filter and the delay-line read went to
# single precision to lower the load; core_precision.py holds these outputs to
# the agreed bar against the double-precision ones.
GOLDEN = {
    "plain": "80e1def0c2bb9874",
    "tape": "3b61383c351b168a",
    "reverse": "c4e53391786df7e9",
}

if __name__ == "__main__":
    unittest.main()
