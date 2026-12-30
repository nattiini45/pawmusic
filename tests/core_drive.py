"""paw:drive through the built sound core: fold-back, harmonics, bands, keeping
dynamics, automatic level. Every measure also runs on a fake it must reject.

Build the core first: python engine/build.py
"""
import hashlib
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import butter, lfilter, sosfilt

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import core_host

S = 48000
CHARACTERS = ("soft", "warm", "crisp", "hard")
TUNINGS = ("one", "two", "three")


def run(x, params=None, **stage):
    fx = dict({"fx": "paw:drive", "id": "d", "params": params or {}}, **stage)
    out, _ = core_host.render({"bpm": 120, "tracks": {"T": {"fx": [fx]}}}, {("track", "T"): x}, 0, len(x), kinds=("post",))
    return out[("post", "T")]


def stereo(v):
    return np.stack([v, v], axis=1).astype(np.float32)


def sine(hz, level_db, seconds=2.0):
    n = np.arange(int(S * seconds))
    return stereo(10 ** (level_db / 20) * np.sin(2 * np.pi * hz * n / S))


def spectrum(y):
    """Magnitude of the last second of the left side, 1 Hz per bin."""
    v = y[-S:, 0].astype(np.float64)
    return np.abs(np.fft.rfft(v * np.hanning(S)))


def at(y, hz, ref):
    """Level of one frequency in dB against another."""
    m = spectrum(y)
    return 20 * np.log10(m[hz - 2 : hz + 3].max() / m[ref - 2 : ref + 3].max() + 1e-30)


def fold_back(y, hz):
    """Strongest part that is no harmonic of hz, in dB against the tone."""
    m = spectrum(y)
    fundamental = m[hz - 2 : hz + 3].max()
    for h in range(0, S // 2 + 1, hz):
        m[max(0, h - 4) : h + 5] = 0
    return 20 * np.log10(m.max() / fundamental + 1e-30)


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


def noise(seconds, level=0.1, seed=3):
    return stereo(level * np.random.default_rng(seed).standard_normal(int(S * seconds)))


def passage(seconds=8.0, quiet=0.45):
    """A made-up groove: kick, bass notes and a hat; every other bar softer."""
    n = int(S * seconds)
    t = np.arange(n) / S
    rng = np.random.default_rng(5)
    kick = np.sin(2 * np.pi * 55 * (t % 0.5)) * np.exp(-12 * (t % 0.5))
    bass = np.sin(2 * np.pi * np.array([55, 65.4, 73.4, 49])[(t // 1.0).astype(int) % 4] * t) * 0.5
    hat = rng.standard_normal(n) * np.exp(-60 * ((t + 0.25) % 0.5)) * 0.15
    level = np.where((t // 2) % 2 == 0, quiet, 0.6)
    return stereo((kick * 0.7 + bass + hat) * level)


class DriveTests(unittest.TestCase):
    def test_fold_back_stays_80_db_under_the_tone_at_full_drive(self):
        x = sine(5000, -6)
        raw = np.tanh(x * 10 ** (30 / 20))
        self.assertGreater(fold_back(raw, 5000), -40, "a curve without oversampling must fail")
        for character in CHARACTERS:
            for tuning in TUNINGS:
                y = run(x, {"drive_db": 30, "character": character, "tuning": tuning}, auto_level=False)
                self.assertLessEqual(fold_back(y, 5000), -80, f"{character} {tuning}")
        y = run(x, {"drive_db": 30, "character": "warm", "character_b": "hard", "blend": 0.5, "bias": 0.5}, auto_level=False)
        self.assertLessEqual(fold_back(y, 5000), -80, "blend with bias")

    def test_named_harmonics_rise_with_drive(self):
        drives = (0, 6, 12, 18, 24, 30)

        def rises(process, hz, harmonic, x):
            levels = [at(process(x, d), harmonic, hz) for d in drives]
            return all(b > a - 0.05 for a, b in zip(levels, levels[1:])) and levels[-1] > levels[1] + 3

        # A fixed curve whose drive only turns it up.
        fixed = lambda x, d: np.tanh(2 * x) * 10 ** (d / 60)
        self.assertFalse(rises(fixed, 1000, 3000, sine(1000, -12)))
        for character in CHARACTERS:
            tool = lambda x, d, c=character: run(x, {"drive_db": d, "character": c}, auto_level=False)
            for hz in (50, 200, 1000, 5000):
                self.assertTrue(rises(tool, hz, 3 * hz, sine(hz, -18)), f"{character} third harmonic of {hz} Hz")
            # Two tones: the difference product 2 x 1000 - 1300.
            two = stereo(sine(1000, -18)[:, 0] + sine(1300, -18)[:, 0])
            levels = [at(tool(two, d), 700, 1000) for d in drives]
            self.assertTrue(all(b > a - 0.05 for a, b in zip(levels, levels[1:])), f"{character} two tones")
        warm = lambda x, d: run(x, {"drive_db": d, "character": "warm"}, auto_level=False)
        # Uneven sides: the second harmonic climbs to 24 dB of drive. Beyond that
        # both sides are flat tops and it eases back a little, as it must.
        even = [at(warm(sine(1000, -18), d), 2000, 1000) for d in drives]
        self.assertTrue(all(b > a for a, b in zip(even[:5], even[1:5])), even)
        self.assertGreater(even[5], even[4] - 3)
        self.assertGreater(at(warm(sine(10000, -12), 18), 20000, 10000), -40, "second harmonic of 10 kHz")

    def test_four_bands_add_back_flat(self):
        impulse = np.zeros((S, 2), np.float32)
        impulse[100] = 1
        frequencies = np.fft.rfftfreq(S, 1 / S)
        heard = (frequencies >= 30) & (frequencies <= 18000)

        def unevenness(y):
            db = 20 * np.log10(np.abs(np.fft.rfft(y[:, 0])) + 1e-30)[heard]
            return db.max() - db.min()

        # Split in two ways at each crossover without the matching all-passes.
        rest = impulse[:, 0].astype(np.float64)
        total = 0
        for hz in (200, 800, 3200):
            low, high = (butter(2, hz, kind, fs=S, output="sos") for kind in ("lowpass", "highpass"))
            total = total + sosfilt(low, sosfilt(low, rest))
            rest = sosfilt(high, sosfilt(high, rest))
        self.assertGreater(unevenness(stereo(total + rest)), 0.05)

        bands = [{"id": f"b{i}", "from_hz": hz, "level_db": 0.6} for i, hz in enumerate((20, 200, 800, 3200))]
        y = run(impulse, {"drive_db": 0, "bands": bands}, auto_level=False)
        self.assertLess(unevenness(y), 0.05)
        self.assertAlmostEqual(20 * np.log10(np.abs(np.fft.rfft(y[:, 0]))[1000]), 0.6, delta=0.05)

    def test_only_the_driven_band_gets_harmonics(self):
        x = stereo(sine(100, -12)[:, 0] + sine(6000, -18)[:, 0])
        bands = [{"id": "low", "from_hz": 20, "drive_db": -30}, {"id": "top", "from_hz": 2000}]
        whole = run(x, {"drive_db": 24}, auto_level=False)
        excited = run(x, {"drive_db": 24, "bands": bands}, auto_level=False)
        self.assertGreater(at(whole, 300, 100), -30, "a full-band drive distorts the low note")
        self.assertLess(at(excited, 300, 100), -60)
        self.assertGreater(at(excited, 18000, 6000), -30)

    def test_keeping_dynamics_drives_quiet_and_loud_alike(self):
        def measure(keep):
            ys = [run(sine(1000, level), {"drive_db": 18, "keep_dynamics": keep}, auto_level=False) for level in (-6, -30)]
            colour = abs(at(ys[0], 3000, 1000) - at(ys[1], 3000, 1000))
            level = 20 * np.log10(np.abs(ys[0][-S:]).max() / np.abs(ys[1][-S:]).max())
            return colour, level

        colour, level = measure(False)
        self.assertTrue(colour > 10 and level < 18, "the plain mode squashes and colours by level")
        colour, level = measure(True)
        self.assertLess(colour, 1.0)
        self.assertAlmostEqual(level, 24, delta=1.0)

    def test_bias_adds_even_harmonics_and_no_offset(self):
        x = sine(1000, -12)
        self.assertLess(at(run(x, {"drive_db": 18}, auto_level=False), 2000, 1000), -80)
        y = run(x, {"drive_db": 18, "bias": 0.6}, auto_level=False)
        self.assertGreater(at(y, 2000, 1000), -35)
        self.assertLess(abs(float(np.mean(y[-S:, 0]))), 1e-3)

    def test_automatic_level_keeps_loudness(self):
        for name, x, limit in (("steady", noise(8), 0.3), ("passage", passage(quiet=0.6) * 0.2, 0.5), ("quiet and loud bars", passage(), 0.5)):
            for character in CHARACTERS:
                params = {"drive_db": 24, "character": character}
                fixed = run(x, params, auto_level=False)
                self.assertGreater(abs(lufs(fixed) - lufs(x)), limit, f"{name} {character}: a fixed level must fail")
                self.assertLess(abs(lufs(run(x, params)) - lufs(x)), limit, f"{name} {character}")

    def test_the_default_is_no_louder(self):
        x = passage()
        self.assertGreater(lufs(run(x, {"drive_db": 24}, auto_level=False)) - lufs(x), 0.5)
        self.assertLess(abs(lufs(run(x)) - lufs(x)), 0.5)

    def test_live_equals_the_export(self):
        x = passage()
        song = {"bpm": 120, "tracks": {"T": {"fx": [{"fx": "paw:drive", "id": "d", "params": {"drive_db": 18}}]}}}
        inputs = {("track", "T"): x}
        measuring = core_host.Core()
        export, _ = core_host.render(song, inputs, 0, len(x), kinds=("post",), core=measuring)
        live = core_host.Core()
        live.load(song)
        post = next(i for i, o in enumerate(live.layout["outputs"]) if o["kind"] == "post")
        estimate = live.process([x], 0, len(x), [post])[0]
        self.assertFalse(np.array_equal(estimate, export[("post", "T")]), "without the stored values Live differs")
        live.load_lanes(measuring.lanes())
        played = live.process([x], 0, len(x), [post])[0]
        self.assertTrue(np.array_equal(played, export[("post", "T")]))

    def test_the_sound_of_version_one(self):
        x = passage(4.0)
        golden = {}
        for character in CHARACTERS:
            y = run(x, {"drive_db": 15, "character": character, "bias": 0.2}, auto_level=False)
            golden[character] = hashlib.sha256(y.tobytes()).hexdigest()[:16]
        other = run(x, {"drive_db": 15.1, "character": "soft", "bias": 0.2}, auto_level=False)
        self.assertNotEqual(hashlib.sha256(other.tobytes()).hexdigest()[:16], GOLDEN["soft"])
        self.assertEqual(golden, GOLDEN)


# Renewed when the last oversampler filter and the delay-line read went to
# single precision to lower the load; core_precision.py holds these outputs to
# the agreed bar against the double-precision ones.
GOLDEN = {
    "soft": "047348580855a289",
    "warm": "19ec215a02f72e41",
    "crisp": "4631b3d2da66656a",
    "hard": "0e71e34f95929725",
}

if __name__ == "__main__":
    unittest.main()
