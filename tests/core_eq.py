"""The sound core's EQ, measured on what the built file does to audio. Every
check is first run on a planted fake that must fail it.

Reference curves are the analog prototypes written out again here, so the core
is not compared with its own arithmetic.
"""
import ctypes
import json
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import lfilter

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import core_host

S = core_host.RATE
FULL = np.sqrt(0.5)


def eq(bands, auto=False, **params):
    stage = {"fx": "paw:eq", "id": "eq", "params": dict(params, bands=[dict(b, id=b.get("id", f"b{i}")) for i, b in enumerate(bands)])}
    if auto is not None:
        stage["auto_level"] = auto
    return stage


def song(stage, others=(), automation=None):
    track = {"fx": [stage]}
    if automation:
        track["automation"] = {"fx": automation}
    return {"bpm": 120.0, "tracks": {"T": track, **{name: {} for name in others}}}


def stereo(x, y=None):
    return np.stack([x, x if y is None else y], axis=1).astype(np.float32)


def play(stage, x, frames=None, start=0, automation=None, **keys):
    """The track after its tool, as the export computes it."""
    inputs = {("track", "T"): x, **{("track", k): v for k, v in keys.items()}}
    out, _ = core_host.render(song(stage, keys, automation), inputs, start, frames or len(x) - start, kinds=("post",))
    return out[("post", "T")]


# Analog prototypes: bell and shelves as ratios of s = jf/f0, Butterworth passes.
def analog(band, f, amount=1.0):
    kind = band.get("type", "bell")
    f0, q = band.get("hz", 1000.0), band.get("q", np.sqrt(0.5))
    db, cut = band.get("db", 0.0) * amount, band.get("cut_db", 0.0) * amount
    s = 1j * f / f0

    def bell(q):
        a = 10 ** (db / 40)
        return (s * s + s * a / q + 1) / (s * s + s / (a * q) + 1)

    def shelf(high, f0, db, q):
        s = 1j * f / f0
        a = 10 ** (db / 40)
        r = np.sqrt(a) / q
        if high:
            return a * (a * s * s + r * s + 1) / (s * s + r * s + a)
        return a * (s * s + r * s + a) / (a * s * s + r * s + 1)

    if kind == "bell":
        return bell(q)
    if kind == "prop_bell":
        return bell(q * (0.5 + abs(db) / 24))
    if kind in ("low_shelf", "high_shelf"):
        return shelf(kind == "high_shelf", f0, db, min(q, 2.0))
    if kind == "tilt":
        g = 10 ** (db / 40)
        return (g * s + 1) / (s + g)
    if kind == "band_shelf":
        half = 1 / (2 * q) + np.sqrt(1 / (4 * q * q) + 1)
        return shelf(True, max(f0 / half, 5.0), db, FULL) * shelf(True, min(f0 * half, 22000.0), -db, FULL)
    if kind == "notch":
        return (s * s + 1) / (s * s + s / q + 1)
    if kind in ("highpass", "lowpass"):
        n = int(band.get("slope", "12")) // 6
        high = kind == "highpass"
        h = np.ones_like(s)
        qs = sorted(1 / (2 * np.sin(np.pi * (2 * k + 1) / (2 * n))) for k in range(n // 2))
        if qs:
            qs[-1] *= q / FULL
        for section_q in qs:
            h *= (s * s if high else 1) / (s * s + s / section_q + 1)
        if n % 2:
            h *= (s if high else 1) / (s + 1)
        return h
    if kind == "low_pair":
        return shelf(False, f0, db, 0.5) * shelf(False, min(f0 * 3, 20000.0), -cut, 0.5)
    return shelf(True, f0, db, 0.5) * shelf(True, min(f0 * 2, 22000.0), -cut, 0.5)


def ideal_db(bands, f, amount=1.0):
    h = np.ones_like(f, dtype=complex)
    for band in bands:
        h = h * analog(band, f, amount)
    return 20 * np.log10(np.maximum(np.abs(h), 1e-12))


LENGTH = 1 << 17
AT = 40000


def response(process):
    """(frequencies, complex response) of anything that filters (N, 2) audio."""
    x = np.zeros((LENGTH, 2), dtype=np.float32)
    x[AT] = 0.25
    y = process(x)
    return np.fft.rfftfreq(LENGTH, 1 / S), np.fft.rfft(np.roll(y[:, 0].astype(np.float64), -AT)) / 0.25


def curve_miss(process, bands, amount=1.0, floor=-50.0):
    """(worst miss in dB, at Hz) against the analog ideal from 10 Hz to 18 kHz."""
    f, h = response(process)
    keep = (f >= 10) & (f <= 18000)
    f, h = f[keep], h[keep]
    want = ideal_db(bands, f, amount)
    miss = np.where(want > floor, np.abs(20 * np.log10(np.maximum(np.abs(h), 1e-12)) - want), 0)
    worst = int(np.argmax(miss))
    return float(miss[worst]), float(f[worst])


CURVES = [
    [{"hz": 30, "db": 9, "q": 1.4}],
    [{"hz": 1000, "db": -18, "q": 8}],
    [{"hz": 9000, "db": 12, "q": 3}],
    [{"hz": 12000, "db": 9, "q": 2}],
    [{"hz": 16000, "db": -15, "q": 1}],
    [{"hz": 20000, "db": 18, "q": 0.7}],
    [{"type": "prop_bell", "hz": 7000, "db": 4, "q": 2}],
    [{"type": "prop_bell", "hz": 15000, "db": -20, "q": 2}],
    [{"type": "low_shelf", "hz": 120, "db": 8}],
    [{"type": "low_shelf", "hz": 14000, "db": -12, "q": 2}],
    [{"type": "high_shelf", "hz": 10000, "db": 12}],
    [{"type": "high_shelf", "hz": 18000, "db": -18, "q": 1.5}],
    [{"type": "tilt", "hz": 700, "db": 9}],
    [{"type": "tilt", "hz": 12000, "db": -24}],
    [{"type": "band_shelf", "hz": 3000, "db": 7, "q": 0.7}],
    [{"type": "band_shelf", "hz": 11000, "db": -9, "q": 2}],
    [{"type": "notch", "hz": 440, "q": 6}],
    [{"type": "notch", "hz": 14000, "q": 1}],
    *[[{"type": "highpass", "hz": 80, "slope": str(s)}] for s in (6, 12, 18, 24, 30, 36, 42, 48)],
    *[[{"type": "lowpass", "hz": 11000, "slope": str(s)}] for s in (6, 12, 18, 24, 30, 36, 42, 48)],
    [{"type": "highpass", "hz": 2000, "slope": "24", "q": 4}],
    [{"type": "lowpass", "hz": 18000, "slope": "12", "q": 3}],
    [{"type": "low_pair", "hz": 90, "db": 9, "cut_db": 8}],
    [{"type": "high_pair", "hz": 9000, "db": 6, "cut_db": 10}],
    [{"type": "highpass", "hz": 35, "slope": "18"}, {"hz": 320, "db": -3, "q": 1.2}, {"hz": 4200, "db": 2.5, "q": 0.9}, {"type": "high_shelf", "hz": 12000, "db": 3}],
]


class CurveTests(unittest.TestCase):
    def check(self, process, bands, amount=1.0):
        miss, at = curve_miss(process, bands, amount)
        self.assertLessEqual(miss, 0.1, f"{bands}: {miss:.3f} dB off at {at:.0f} Hz")
        return miss

    def test_every_shape_and_slope_is_within_a_tenth_of_the_analog_ideal(self):
        worst = (0.0, None)
        for bands in CURVES:
            miss = self.check(lambda x: play(eq(bands), x), bands)
            worst = max(worst, (miss, str(bands)), key=lambda v: v[0])
        print(f"\n    worst curve miss {worst[0]:.4f} dB in {len(CURVES)} curves: {worst[1]}")

    def test_fake_a_plain_digital_bell_narrows_at_the_top(self):
        band = {"hz": 12000, "db": 9, "q": 2}
        a, w = 10 ** (9 / 40), 2 * np.pi * 12000 / S
        alpha = np.sin(w) / 4
        b, den = [1 + alpha * a, -2 * np.cos(w), 1 - alpha * a], [1 + alpha / a, -2 * np.cos(w), 1 - alpha / a]
        with self.assertRaises(AssertionError):
            self.check(lambda x: lfilter(b, den, x, axis=0), [band])

    def test_fake_the_wrong_slope(self):
        with self.assertRaises(AssertionError):
            self.check(lambda x: play(eq([{"type": "highpass", "hz": 80, "slope": "12"}]), x), [{"type": "highpass", "hz": 80, "slope": "24"}])

    def test_amount_scales_gains_and_leaves_filters(self):
        bands = [{"type": "highpass", "hz": 60, "slope": "12"}, {"hz": 900, "db": 8, "q": 1}]
        for percent in (0, 50, 200):
            scaled = [bands[0], dict(bands[1], db=8 * percent / 100)]
            self.check(lambda x: play(eq(bands, amount_pct=percent), x), scaled)
        with self.assertRaises(AssertionError):
            self.check(lambda x: play(eq(bands), x), [bands[0], dict(bands[1], db=16)])

    def test_linear_phase_has_the_same_curve_and_one_delay_at_every_frequency(self):
        sets = [
            [{"hz": 1000, "db": 9, "q": 1}, {"type": "high_shelf", "hz": 10000, "db": -6}],
            [{"hz": 12000, "db": 9, "q": 2}],
            [{"type": "highpass", "hz": 80, "slope": "24"}, {"type": "lowpass", "hz": 16000, "slope": "24"}],
            [{"hz": 100, "db": -8, "q": 2}],
        ]

        def linear(x, bands, **more):
            return play(eq(bands, phase="linear", **more), x)

        def check(process, bands):
            self.check(process, bands)
            f, h = response(process)
            keep = (f >= 20) & (f <= 18000) & (np.abs(h) > 0.05)
            self.assertLess(np.max(np.abs(np.angle(h[keep]))), 1e-3, "delay differs between frequencies")

        for bands in sets:
            check(lambda x: linear(x, bands), bands)
        with self.assertRaises(AssertionError):
            check(lambda x: play(eq(sets[0]), x), sets[0])
        # Narrow and low needs the longest filter.
        narrow = [{"hz": 40, "db": 9, "q": 3}]
        check(lambda x: linear(x, narrow, resolution="high"), narrow)
        with self.assertRaises(AssertionError):
            check(lambda x: linear(x, narrow, resolution="low"), narrow)

    def test_linear_phase_delay_is_reported_and_tracks_stay_aligned(self):
        x = np.zeros((48000, 2), dtype=np.float32)
        x[20000] = 0.5

        def check(stage, name):
            out, receipt = core_host.render(song(stage, ["K"]), {("track", "T"): x, ("track", "K"): x}, 0, len(x))
            master = out[("master", "Master")]
            self.assertEqual(int(np.argmax(np.abs(master[:, 0]))), 20000, name)
            self.assertAlmostEqual(float(master[20000, 0]), 1.0, places=4, msg=f"{name}: the tracks do not meet")
            return receipt["latency"]

        delays = {}
        for name, params in (("minimum", {}), ("low", {"phase": "linear", "resolution": "low"}), ("medium", {"phase": "linear"}), ("high", {"phase": "linear", "resolution": "high"})):
            delays[name] = check(eq([], **params), name)
        print(f"\n    delay in samples: {delays}")
        self.assertEqual(delays["minimum"], 0)
        self.assertEqual(delays["medium"], 16384 // 2 + 512)
        # Fake: a delay that is not reported leaves the tracks apart.
        with self.assertRaises(AssertionError):
            check({"fx": "paw:strip", "id": "s", "params": {"delay_l_samples": 96, "delay_r_samples": 96}}, "unreported")


class ChannelTests(unittest.TestCase):
    """Mid, side, left and right bands change their part and nothing else."""

    def test_each_part_is_changed_alone(self):
        n = 24000
        t = np.arange(n) / S
        a, b = 0.2 * np.sin(2 * np.pi * 1000 * t), 0.2 * np.sin(2 * np.pi * 1000 * t + 1.0)
        x = stereo(a, b)
        mid, side = (a + b) / 2, (a - b) / 2
        band = {"hz": 1000, "db": 12, "q": 1}

        def parts(y):
            y = y.astype(np.float64)
            return {"mid": (y[:, 0] + y[:, 1]) / 2, "side": (y[:, 0] - y[:, 1]) / 2, "left": y[:, 0], "right": y[:, 1]}

        dry = {"mid": mid, "side": side, "left": a, "right": b}
        gain = 10 ** (12 / 20)

        def check(y, channel):
            got = parts(y)
            other = {"mid": "side", "side": "mid", "left": "right", "right": "left"}[channel]
            keep = slice(12000, 20000)
            self.assertLess(np.max(np.abs(got[other][keep] - dry[other][keep])), 1e-4, f"{channel} moved {other}")
            ratio = np.sqrt(np.mean(got[channel][keep] ** 2) / np.mean(dry[channel][keep] ** 2))
            self.assertAlmostEqual(20 * np.log10(ratio), 12.0, delta=0.05)

        for channel in ("mid", "side", "left", "right"):
            for phase in ("minimum", "linear"):
                check(play(eq([dict(band, channel=channel)], phase=phase), x), channel)
            with self.assertRaises(AssertionError):
                check(play(eq([band]), x), channel)
        self.assertAlmostEqual(gain, 3.981, places=2)

    def test_solo_plays_only_the_range_of_the_band(self):
        t = np.arange(48000) / S
        x = stereo(0.2 * np.sin(2 * np.pi * 100 * t) + 0.2 * np.sin(2 * np.pi * 3000 * t))

        def check(y):
            spectrum = np.abs(np.fft.rfft(y[24000:, 0])) / 12000
            f = np.fft.rfftfreq(24000, 1 / S)
            self.assertAlmostEqual(spectrum[f == 3000][0], 0.2, delta=0.005)
            self.assertLess(spectrum[f == 100][0], 0.002)

        bands = [{"hz": 3000, "db": 0, "q": 4, "solo": True}, {"hz": 100, "db": 6}]
        check(play(eq(bands), x))
        with self.assertRaises(AssertionError):
            check(play(eq([dict(bands[0], solo=False), bands[1]]), x))


def tone_steps(levels, hz=1000, seconds=1.0):
    """A tone that holds each peak level in dB for `seconds`."""
    n = int(seconds * S)
    amp = np.concatenate([np.full(n, 10 ** (db / 20)) for db in levels])
    return amp * np.sin(2 * np.pi * hz * np.arange(len(amp)) / S)


def gain_db(y, x, hz, window=48):
    """Gain over time of the part at `hz`, in dB."""
    carrier = np.exp(-2j * np.pi * hz * np.arange(len(x)) / S)
    box = np.ones(window) / window

    def part(v):
        return np.abs(np.convolve(v * carrier, box, mode="same"))

    return 20 * np.log10(np.maximum(part(y), 1e-9) / np.maximum(part(x), 1e-9))


def time_constant(g, onset, start, end):
    """Time constant in ms of an exponential move from `start` to `end` dB,
    from the moments it has covered 30 and 80 percent."""
    # The windows that straddle the step itself are left out.
    covered = (g[onset + 96:] - start) / (end - start)
    first, second = (int(np.argmax(covered >= p)) for p in (0.3, 0.8))
    return (second - first) / np.log(0.7 / 0.2) / S * 1000


def moving_band(**more):
    band = {"hz": 1000, "q": 1, "moves": True, "threshold_db": -30, "range_db": -24, "ratio": 2, "knee_db": 0, "attack_ms": 50, "release_ms": 200}
    return dict(band, **more)


class MovingBandTests(unittest.TestCase):
    def check_settled(self, stage, level, want, delta=0.1):
        x = tone_steps([level], seconds=2.0)
        y = play(stage, stereo(x))[:, 0].astype(np.float64)
        got = float(np.mean(gain_db(y, x, 1000)[72000:90000]))
        self.assertAlmostEqual(got, want, delta=delta, msg=f"at {level} dB")

    def test_threshold_ratio_range_and_knee(self):
        for ratio, rng in ((2, -24), (4, -24), (4, -6), (2, 24)):
            for level in (-40, -30, -24, -18, -6):
                over = max(level + 30, 0)
                want = np.sign(rng) * min(over * (1 - 1 / ratio), abs(rng))
                self.check_settled(eq([moving_band(ratio=ratio, range_db=rng)]), level, want)
        # A soft knee moves a little before the threshold: (over + w/2)^2 / 2w.
        self.check_settled(eq([moving_band(knee_db=12, ratio=4)]), -30, -0.75 * 36 / 24)
        # Below the threshold instead of above it.
        self.check_settled(eq([moving_band(direction="below", range_db=9)]), -42, 6.0)
        self.check_settled(eq([moving_band(direction="below", range_db=9)]), -18, 0.0)
        # Fake: a still band with the average cut does not follow the level.
        with self.assertRaises(AssertionError):
            for level, want in ((-40, 0.0), (-10, -10.0)):
                self.check_settled(eq([{"hz": 1000, "q": 1, "db": -5}]), level, want)

    def check_times(self, stage, attack, release):
        x = tone_steps([-40, -10, -40, -40, -40], seconds=2.0)
        y = play(stage, stereo(x))[:, 0].astype(np.float64)
        g = gain_db(y, x, 1000)
        step = 2 * S
        got = time_constant(g, step, 0.0, -10.0), time_constant(g, 2 * step, -10.0, 0.0)
        self.assertLess(abs(got[0] / attack - 1), 0.02, f"attack {got[0]:.2f} ms for {attack}")
        self.assertLess(abs(got[1] / release - 1), 0.02, f"release {got[1]:.2f} ms for {release}")
        self.assertLess(np.max(np.abs(g[int(1.9 * S):step - 96])), 0.01, "moved before the burst")
        self.assertLess(np.max(np.abs(g[int(9.75 * S):int(9.9 * S)])), 0.01, "did not return fully")
        return got

    def test_attack_and_release_are_the_shown_times(self):
        for attack, release in ((20, 100), (50, 200), (150, 800)):
            got = self.check_times(eq([moving_band(attack_ms=attack, release_ms=release, range_db=-24)]), attack, release)
            print(f"\n    attack {attack} ms measured {got[0]:.2f}, release {release} ms measured {got[1]:.2f}")
        with self.assertRaises(AssertionError):
            self.check_times(eq([moving_band(attack_ms=55, release_ms=200)]), 50, 200)

    def test_only_the_band_moves(self):
        x = tone_steps([-40, -10, -40]) + tone_steps([-20, -20, -20], hz=100)
        y = play(eq([moving_band(q=2)]), stereo(x))[:, 0].astype(np.float64)

        def check(y):
            low, high = gain_db(y, x, 100, 960), gain_db(y, x, 1000, 960)
            loud = slice(int(1.5 * S), int(1.9 * S))
            self.assertAlmostEqual(float(np.mean(high[loud])), -10.0, delta=0.3)
            self.assertLess(np.max(np.abs(low[loud])), 0.1, "the low tone moved too")

        check(y)
        with self.assertRaises(AssertionError):
            check(y * 10 ** (-10 / 20))

    def test_a_key_from_another_track_and_from_another_band(self):
        t = np.arange(3 * S) / S
        steady = 10 ** (-40 / 20) * np.sin(2 * np.pi * 1000 * t)
        kick = tone_steps([-90, -10, -90])

        def check(y):
            g = gain_db(y[:, 0].astype(np.float64), steady, 1000)
            self.assertAlmostEqual(float(np.mean(g[int(1.5 * S):int(1.9 * S)])), -10.0, delta=0.2)
            self.assertAlmostEqual(float(np.mean(g[int(0.5 * S):int(0.9 * S)])), 0.0, delta=0.05)

        keyed = eq([moving_band(key={"track": "K"})])
        check(play(keyed, stereo(steady), K=stereo(kick)))
        with self.assertRaises(AssertionError):
            check(play(eq([moving_band()]), stereo(steady), K=stereo(kick)))

        # The 3 kHz band listens where the 100 Hz band sits.
        low = tone_steps([-90, -10, -90], hz=100)
        high = 10 ** (-40 / 20) * np.sin(2 * np.pi * 3000 * t)
        x = stereo(low + high)

        def check_band(y):
            g = gain_db(y[:, 0].astype(np.float64), high, 3000, 480)
            self.assertAlmostEqual(float(np.mean(g[int(1.5 * S):int(1.9 * S)])), -10.0, delta=0.3)

        watch = {"hz": 100, "q": 2}
        check_band(play(eq([watch, moving_band(hz=3000, q=2, key_band=1)]), x))
        with self.assertRaises(AssertionError):
            check_band(play(eq([watch, moving_band(hz=3000, q=2)]), x))

    def test_moving_in_linear_phase_keeps_the_same_times(self):
        self.check_settled(eq([moving_band()], phase="linear"), -10, -10.0)
        got = self.check_times(eq([moving_band()], phase="linear"), 50, 200)
        print(f"\n    linear phase: attack measured {got[0]:.2f} ms, release {got[1]:.2f} ms")


# Loudness of ITU-R BS.1770: its two filters at 48 kHz and the mean square.
def weighted(x):
    y = lfilter([1.53512485958697, -2.69169618940638, 1.19839281085285], [1.0, -1.69065929318241, 0.73248077421585], x, axis=0)
    return lfilter([1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621], y, axis=0)


def lufs(x):
    return -0.691 + 10 * np.log10(np.sum(np.mean(weighted(x) ** 2, axis=0)) + 1e-30)


BAR = 2 * S


def arrangement(seed=7):
    """Generated material in sections of eight bars: a quiet verse, a louder
    chorus with more low end, a sparse bridge and the chorus again."""
    rng = np.random.default_rng(seed)
    n = 8 * BAR
    t = np.arange(n) / S
    beat = S // 2

    def hits(period, length, tone, level, noise=0.0):
        out = np.zeros(n)
        k = np.arange(length) / S
        for at in range(0, n - length, period):
            body = np.sin(2 * np.pi * tone * k) * (1 - noise) + rng.standard_normal(length) * noise * 0.4
            out[at:at + length] += level * body * np.exp(-k * 18)
        return out

    def chord(notes, level):
        swell = 0.75 + 0.25 * np.sin(2 * np.pi * t / 4)
        return level * swell * sum(np.sin(2 * np.pi * f * h * t) / h for f in notes for h in (1, 2, 3, 5, 9))

    air = rng.standard_normal(n)
    hat = hits(beat // 2, 1200, 7000, 0.05, noise=0.95)
    verse = hits(beat * 2, 9000, 70, 0.12) + chord((196, 247, 294), 0.016) + 0.5 * hat + 0.001 * air
    chorus = hits(beat, 9000, 60, 0.4) + hits(beat * 2, 5000, 190, 0.25, noise=0.6) + chord((110, 220, 277, 330, 440), 0.03) + 2 * hat + 0.01 * air
    bridge = chord((440, 554, 659), 0.016) + 0.5 * hat + 0.002 * air
    mono = [verse, chorus, bridge, chorus]
    parts = [stereo(v, v * 0.9 + 0.001 * rng.standard_normal(n)) for v in mono]
    return np.concatenate(parts)


HARD = [
    {"type": "highpass", "hz": 90, "slope": "24"},
    {"type": "low_shelf", "hz": 160, "db": 5},
    {"hz": 320, "db": -4, "q": 1.2},
    {"hz": 3000, "db": 5, "q": 0.8},
    {"type": "high_shelf", "hz": 9000, "db": 6},
    {"hz": 2500, "q": 1, "moves": True, "range_db": -9, "threshold_db": -34, "ratio": 4},
]


class AutomaticLevelTests(unittest.TestCase):
    def misses(self, x, y):
        """Loudness after minus before for each section, leaving out the bar a
        change of section starts in."""
        section = 8 * BAR
        return [float(lufs(y[at + BAR:at + section]) - lufs(x[at + BAR:at + section])) for at in range(0, len(x), section)]

    def test_steady_sound_comes_out_as_loud_as_it_went_in(self):
        rng = np.random.default_rng(3)
        x = stereo(rng.standard_normal(12 * S) * 0.08, rng.standard_normal(12 * S) * 0.08)

        def check(y):
            miss = float(lufs(y[2 * S:10 * S]) - lufs(x[2 * S:10 * S]))
            self.assertLess(abs(miss), 0.3, f"{miss:+.2f} LU")
            return miss

        for phase in ("minimum", "linear"):
            print(f"\n    steady, {phase}: {check(play(eq(HARD, auto=True, phase=phase), x)):+.3f} LU")
        with self.assertRaises(AssertionError):
            check(play(eq(HARD), x))

    def test_real_passages_keep_their_loudness_while_bands_move(self):
        x = arrangement()

        def check(y):
            misses = self.misses(x, y)
            self.assertLess(max(map(abs, misses)), 0.5, f"LU per section: {[round(m, 2) for m in misses]}")
            return misses

        print(f"\n    LU per section: {[round(m, 3) for m in check(play(eq(HARD, auto=True), x))]}")
        # Fake: one fixed makeup, even the best one, cannot serve every section.
        flat = play(eq(HARD), x)
        best = -float(np.mean(self.misses(x, flat)))
        fixed = dict(eq(HARD), out_db=round(best, 1))
        with self.assertRaises(AssertionError):
            check(play(fixed, x))

    def test_the_correction_moves_no_more_than_half_a_db_in_a_bar(self):
        x = arrangement()
        core = core_host.Core()
        core.load(song(eq(HARD, auto=True)))
        core.process([x], 0, len(x), [])
        core.call("paw_solve")
        lanes = core.lanes()
        lane = next(l for l in lanes["lanes"] if l["lane"] == 0)
        corr = np.array(lane["corr"])
        per_bar = BAR // lanes["hop"]
        # It changes at once where a section does, and only there.
        self.assertEqual(lane["jumps"], [8 * BAR, 16 * BAR, 24 * BAR])
        edges = [0, *(j // lanes["hop"] for j in lane["jumps"]), len(corr)]

        def moved(v):
            return max(float(np.ptp(v[i:i + per_bar + 1])) for a, b in zip(edges, edges[1:]) for i in range(a, b - per_bar))

        self.assertLessEqual(moved(corr), 0.5 + 1e-4)
        self.assertGreater(float(np.ptp(corr)), 0.3, "the passages never needed a correction")
        with self.assertRaises(AssertionError):
            jumpy = corr + np.where(np.arange(len(corr)) % (2 * per_bar) < per_bar, 0.4, -0.4)
            self.assertLessEqual(moved(jumpy), 0.5 + 1e-4)
        print(f"\n    correction from {corr.min():.2f} to {corr.max():.2f} dB, most in one bar {moved(corr):.3f} dB")


class LiveEqualsExportTests(unittest.TestCase):
    """A second core, loading the stored values as Live does, plays the same samples."""

    def test_sample_for_sample_with_automation_moving_bands_and_automatic_level(self):
        x = arrangement()[: 16 * BAR]
        key = np.roll(x, S // 3, axis=0)
        lanes = [
            {"tool": "eq", "param": "bands.b1.db", "points": [[1, 0], [5, 9], [9, -6]]},
            {"tool": "eq", "param": "bands.b2.hz", "points": [[2, 250], [6, 900]]},
            {"tool": "eq", "param": "amount_pct", "points": [[8, 100], [12, 160]]},
        ]
        bands = HARD + [{"id": "k", "hz": 400, "q": 1, "moves": True, "range_db": -6, "threshold_db": -40, "key": {"track": "K"}}]
        for phase in ("minimum", "linear"):
            stage = eq(bands, auto=True, phase=phase)
            inputs = {("track", "T"): x, ("track", "K"): key}
            full = song(stage, ["K"], lanes)
            export, _ = core_host.render(full, inputs, 0, len(x), kinds=("post",))
            first = core_host.Core()
            layout = first.load(full)
            sources = [inputs[(i["kind"], i["name"])] for i in layout["inputs"]]
            first.process(sources, 0, len(x), [])
            first.call("paw_solve")
            stored = first.lanes()
            at = [i for i, o in enumerate(layout["outputs"]) if o["kind"] == "post" and o["name"] == "T"]

            def live(start, values):
                core = core_host.Core()
                core.load(full)
                if values:
                    core.load_lanes(values)
                return core.process(sources, start, len(x) - start, at)[0]

            want = export[("post", "T")]
            self.assertTrue(np.array_equal(live(0, stored), want), f"{phase}: Live differs from the export")
            start = 5 * BAR + 4321
            ranged, _ = core_host.render(full, inputs, start, len(x) - start, kinds=("post",))
            self.assertTrue(np.array_equal(live(start, stored), ranged[("post", "T")]), f"{phase}: after a jump")
            self.assertFalse(np.array_equal(live(0, None), want), "without the stored values Live cannot match")


    def test_on_a_return_and_the_master_too(self):
        x = arrangement()[: 12 * BAR]
        full = {
            "bpm": 120.0,
            "tracks": {"T": {"sends": {"Room": -6}, "fx": [eq(HARD, auto=True)]}},
            "returns": {"Room": {"chain": [eq([{"type": "highpass", "hz": 250}, {"hz": 2500, "db": -3}], auto=True)], "gain_db": 0}},
            "master": {"fx": [dict(eq([{"type": "low_shelf", "hz": 90, "db": 3}, {"hz": 3000, "q": 1, "moves": True, "range_db": -4, "threshold_db": -30}], auto=True, phase="linear"), id="m")]},
        }
        inputs = {("track", "T"): x}
        export, _ = core_host.render(full, inputs, 0, len(x), kinds=("master",))
        first = core_host.Core()
        layout = first.load(full)
        sources = [inputs.get((i["kind"], i["name"])) for i in layout["inputs"]]
        first.process(sources, 0, len(x), [])
        first.call("paw_solve")
        stored = first.lanes()
        self.assertEqual(len({l["name"] for l in stored["lanes"]}), 3)
        at = [i for i, o in enumerate(layout["outputs"]) if o["kind"] == "master"]

        def live(values):
            core = core_host.Core()
            core.load(full)
            if values:
                core.load_lanes(values)
            return core.process(sources, 0, len(x), at)[0]

        want = export[("master", "Master")]
        self.assertTrue(np.array_equal(live(stored), want))
        self.assertFalse(np.array_equal(live(None), want))


class CurveFunctionTests(unittest.TestCase):
    """`paw_eq_curve` gives a picture or an agent the curve that is heard."""

    def curve(self, stage, freqs):
        core = core_host.Core()
        text = json.dumps(stage).encode()
        f = np.asarray(freqs, dtype=np.float32)
        sizes = (len(text), 4 * len(f), 16 * len(f))
        pointers = [core.call("paw_alloc", size) for size in sizes]
        try:
            ctypes.memmove(core._base() + pointers[0], text, len(text))
            ctypes.memmove(core._base() + pointers[1], f.tobytes(), sizes[1])
            self.assertEqual(core.call("paw_eq_curve", pointers[0], len(text), pointers[1], len(f), pointers[2]), 0)
            return np.frombuffer(ctypes.string_at(core._base() + pointers[2], sizes[2]), dtype=np.float32).reshape(-1, 4)
        finally:
            for pointer, size in zip(pointers, sizes):
                core.call("paw_free", pointer, size)

    def test_it_matches_the_sound(self):
        bins = np.array([30, 200, 1000, 2700, 7000, 12000, 16000])
        bands = [{"hz": 1000, "db": 6, "q": 1}, {"type": "high_shelf", "hz": 9000, "db": -5, "channel": "side"}, {"type": "highpass", "hz": 60, "slope": "24"}, {"hz": 3000, "db": 4, "channel": "left"}]

        def check(stage, told):
            t = np.zeros((LENGTH, 2), dtype=np.float32)
            for column, (left, right) in enumerate(((1, 0), (0, 1), (1, 1), (1, -1))):
                t[:] = 0
                t[AT] = (0.25 * left, 0.25 * right)
                y = np.roll(play(stage, t).astype(np.float64), -AT, axis=0)
                heard = {0: y[:, 0], 1: y[:, 1], 2: (y[:, 0] + y[:, 1]) / 2, 3: (y[:, 0] - y[:, 1]) / 2}[column]
                h = np.abs(np.fft.rfft(heard)) / 0.25
                index = np.round(bins * LENGTH / S).astype(int)
                np.testing.assert_allclose(told[:, column], 20 * np.log10(h[index]), atol=0.02)

        exact = np.round(bins * LENGTH / S) * S / LENGTH
        for phase in ("minimum", "linear"):
            stage = eq(bands, phase=phase)
            check(stage, self.curve(stage, exact))
        with self.assertRaises(AssertionError):
            check(eq(bands), self.curve(eq(bands[:-1]), exact))


class RefusalTests(unittest.TestCase):
    def test_wrong_names_and_values_are_refused(self):
        for stage, reason in (
            (eq([{"hz": 30000}]), "between 10 and 20000 Hz"),
            (eq([{"type": "wobble"}]), "must be one of bell"),
            (eq([{"gain": 1}]), "unknown control 'bands.gain'"),
            (eq([{}] * 25), "at most 24 bands"),
        ):
            with self.assertRaisesRegex(ValueError, reason):
                core_host.Core().load(song(stage))


if __name__ == "__main__":
    unittest.main()
