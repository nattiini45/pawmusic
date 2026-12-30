"""paw:reverb through the built sound core: decay per range, echo density, no
ringing tones, early and late parts, ducking, Clear, gate and freeze. Every
measure also runs on a fake it must reject.

Build the core first: python engine/build.py
"""
import hashlib
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import butter, lfilter, sosfilt, sosfiltfilt, welch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import core_host

S = 48000
SPACES = ("room", "hall", "plate", "chamber")
TUNINGS = ("one", "two", "three")
# The stage fields every render here adds; empty is a song from before sound revisions.
STAGE = {}


def run(x, params=None, key=None, bpm=120, **stage):
    fx = dict({"fx": "paw:reverb", "id": "r", "params": params or {}}, **dict(STAGE, **stage))
    tracks = {"T": {"fx": [fx]}}
    inputs = {("track", "T"): x}
    if key is not None:
        fx["key"] = {"track": "K"}
        tracks["K"] = {}
        inputs[("track", "K")] = key
    out, _ = core_host.render({"bpm": bpm, "tracks": tracks}, inputs, 0, len(x), kinds=("post",))
    return out[("post", "T")]


def wet(x, params=None, **kw):
    return run(x, dict({"dry": False, "amount_db": 0}, **(params or {})), **kw)


def impulse(seconds):
    x = np.zeros((int(S * seconds), 2), np.float32)
    x[100] = 1
    return x


def stereo(v):
    return np.stack([v, v], axis=1).astype(np.float32)


def noise(seconds, level=0.1, seed=3):
    return stereo(level * np.random.default_rng(seed).standard_normal(int(S * seconds)))


def tone_bursts(seconds, hz=300, level=0.3, on=0.4, every=1.0):
    n = np.arange(int(S * seconds))
    return stereo(level * np.sin(2 * np.pi * hz * n / S) * ((n / S) % every < on))


def band_db(y, lo, hi, start=0.0, end=None):
    v = y[int(start * S) : None if end is None else int(end * S), 0]
    sos = butter(4, [lo, hi], "bandpass", fs=S, output="sos")
    return 10 * np.log10(np.mean(sosfilt(sos, v) ** 2) + 1e-30)


def db(y, start=0.0, end=None):
    v = y[int(start * S) : None if end is None else int(end * S)]
    return 10 * np.log10(np.mean(v.astype(np.float64) ** 2) + 1e-30)


def t30(h, centre):
    """Decay time of an octave by backward integration (Schroeder 1965)."""
    sos = butter(4, [centre / 2**0.5, centre * 2**0.5], "bandpass", fs=S, output="sos")
    f = sosfiltfilt(sos, h.astype(np.float64))
    energy = np.cumsum((f**2)[::-1])[::-1]
    curve = 10 * np.log10(energy / energy[0] + 1e-30)
    a, b = np.argmax(curve <= -5), np.argmax(curve <= -35)
    slope = np.polyfit(np.arange(a, b) / S, curve[a:b], 1)[0]
    return -60 / slope


def echo_density(h, at_s):
    """Share of samples outside one standard deviation, against Gaussian noise
    (Abel and Huang, "A simple, robust measure of reverberation echo density",
    AES 2006). Near 1 means fully dense."""
    half = int(0.01 * S)
    piece = h[int(at_s * S) - half : int(at_s * S) + half]
    return np.mean(np.abs(piece) > np.std(piece)) / 0.3173


def ringing(h, start, end):
    """Most one frequency stands above its neighbours late in a tail, in dB."""
    piece = h[int(start * S) : int(end * S)].astype(np.float64)
    # A rising weight makes up for the decay, so every moment counts alike.
    piece *= 10 ** (np.arange(len(piece)) / S * 60 / 3.0 / 20)
    # 0.7 s windows resolve single resonances; each bin against 120 Hz either side.
    f, p = welch(piece, S, "hann", nperseg=32768)
    p = 10 * np.log10(p + 1e-30)
    worst = 0.0
    for i in np.flatnonzero((f >= 150) & (f <= 8000)):
        around = np.r_[p[i - 80 : i - 3], p[i + 4 : i + 81]]
        worst = max(worst, p[i] - np.median(around))
    return worst


def comb_reverb(x, seconds=2.0):
    """A plain Schroeder reverb: four combs and two all-passes, one decay."""
    v = x[:, 0].astype(np.float64)
    out = 0
    for d in (1557, 1617, 1491, 1422):
        a = np.zeros(d + 1)
        a[0], a[d] = 1, -(10 ** (-3 * d / (S * seconds)))
        out = out + lfilter([1.0], a, v)
    for d in (225, 556):
        b, a = np.zeros(d + 1), np.zeros(d + 1)
        b[0], b[d] = -0.5, 1
        a[0], a[d] = 1, -0.5
        out = lfilter(b, a, out)
    return stereo(out * 0.25)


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


class ReverbTests(unittest.TestCase):
    def test_decay_per_range_is_within_ten_percent(self):
        want = {125: 3.0, 1000: 2.0, 8000: 1.0}

        def off(h):
            return max(abs(t30(h[:, 0], f) / s - 1) for f, s in want.items())

        self.assertGreater(off(comb_reverb(impulse(6))), 0.1, "one decay for every range must fail")
        params = {"decay_s": 2.0, "low_decay": 1.5, "high_decay": 0.5, "damping": 0.0, "early_late": 1.0}
        for space in SPACES:
            for tuning in TUNINGS:
                for size in (0.2, 0.9) if tuning == "one" else (0.5,):
                    h = wet(impulse(6), dict(params, space=space, tuning=tuning, size=size))
                    self.assertLess(off(h), 0.1, f"{space} {tuning} size {size}: {[t30(h[:, 0], f) for f in want]}")

    def test_the_tail_is_dense_and_rings_on_no_single_tone(self):
        fake = comb_reverb(impulse(4), 3.0)[:, 0]
        self.assertLess(echo_density(fake, 0.15), 0.85)
        self.assertGreater(ringing(fake, 1.0, 3.0), 12)
        for space in SPACES:
            for tuning in TUNINGS:
                h = wet(impulse(4), {"space": space, "tuning": tuning, "decay_s": 3.0, "low_decay": 1.0, "early_late": 1.0, "damping": 0.0, "high_decay": 1.0})[:, 0]
                self.assertGreater(echo_density(h, 0.3 if space == "hall" else 0.15), 0.85, f"{space} {tuning}")
                self.assertLess(ringing(h, 1.0, 3.0), 12, f"{space} {tuning}")

    def test_early_reflections_and_tail_are_separate_parts(self):
        def shares(h):
            first = db(h, 100 / S, 100 / S + 0.006)
            late = db(h, 0.5, 1.0)
            return first, late

        both = comb_reverb(impulse(2), 2.0)
        self.assertGreater(shares(both)[1], -200)
        for space in SPACES:
            early = wet(impulse(2), {"space": space, "early_late": 0.0, "decay_s": 2.0, "predelay_ms": 0})
            late = wet(impulse(2), {"space": space, "early_late": 1.0, "decay_s": 2.0, "predelay_ms": 0})
            self.assertGreater(np.abs(early[100 : 100 + int(0.2 * S)]).max(), 0.02, space)
            self.assertLess(db(early, 0.7, 1.2), -200, f"{space}: the early part has no tail")
            self.assertGreater(db(late, 0.7, 1.2), -80, space)
            # The tail has nothing before its shortest line has passed once.
            self.assertLess(np.abs(late[: 100 + int(0.004 * S)]).max(), 1e-6, space)
            self.assertGreater(np.abs(early[: 100 + int(0.012 * S)]).max(), 1e-3, space)

    def test_the_default_is_no_louder_on_a_passage(self):
        x = passage()
        self.assertGreater(lufs(run(x, {"amount_db": 0})) - lufs(x), 0.5, "a full-level reverb must fail")
        for space in SPACES:
            y = run(x, {"space": space})
            self.assertLess(lufs(y) - lufs(x), 0.5, space)
            self.assertGreater(np.abs(y - x).max(), 0.01, f"{space}: still heard")

    def test_note_pre_delay_is_exact_to_the_sample(self):
        base = {"early_late": 1.0, "mod_depth": 0.0, "predelay_ms": 0.0}
        x = impulse(2)
        h = wet(x, base)
        # A sixteenth at 100 bpm is 7200 samples.
        noted = wet(x, dict(base, predelay_sync="1/16"), bpm=100)
        late = wet(x, dict(base, predelay_ms=7201 / 48), bpm=100)
        shift = lambda y: float(np.abs(y[7200:] - h[:-7200]).max())
        self.assertGreater(shift(late), 1e-3, "one sample off must fail")
        self.assertLess(shift(noted), 1e-6)

    def test_ducking_follows_the_dry_sound_or_the_key(self):
        x = noise(6, 0.05)
        key = tone_bursts(6, level=0.5, on=1.0, every=2.0)
        silent = np.zeros_like(key)
        base = {"decay_s": 1.0}
        plain = wet(x, base)
        ducked = wet(x, dict(base, duck_db=18, duck_release_ms=50), key=key)
        during = lambda y: db(y, 2.3, 2.9)
        between = lambda y: db(y, 3.6, 3.95)
        self.assertLess(during(ducked), during(plain) - 16)
        self.assertGreater(between(ducked), between(plain) - 1.5)
        # A silent key ducks nothing; a reverb ducking itself instead would.
        itself = wet(x, dict(base, duck_db=18))
        self.assertGreater(float(np.abs(itself - plain).max()), 1e-3)
        self.assertTrue(np.array_equal(wet(x, dict(base, duck_db=18), key=silent), plain))

    def test_automatic_duck_level_treats_quiet_and_loud_keys_alike(self):
        x = noise(4, 0.05)
        plain = wet(x, {"decay_s": 1.0})

        def depth(level, auto):
            key = tone_bursts(4, level=level, on=1.0, every=2.0)
            y = wet(x, {"decay_s": 1.0, "duck_db": 18, "duck_auto": auto, "duck_threshold_db": -20}, key=key)
            return db(plain, 2.3, 2.9) - db(y, 2.3, 2.9)

        self.assertGreater(abs(depth(0.5, False) - depth(0.02, False)), 10, "a fixed threshold must fail")
        self.assertLess(abs(depth(0.5, True) - depth(0.02, True)), 1.0)
        self.assertGreater(depth(0.02, True), 16)

    def test_clear_lowers_only_the_range_in_use(self):
        x = noise(4, 0.05)
        key = tone_bursts(4, hz=300, level=0.4, on=4, every=4)
        base = {"decay_s": 1.0}
        plain = wet(x, base)

        def cut(y):
            return tuple(band_db(plain, lo, hi, 1.0) - band_db(y, lo, hi, 1.0) for lo, hi in ((260, 350), (4000, 6000)))

        low, high = cut(wet(x, dict(base, duck_db=9), key=key))
        self.assertGreater(high, 4, "ducking the whole reverb must fail")
        low, high = cut(wet(x, dict(base, clear=1.0, clear_max_db=12), key=key))
        self.assertGreater(low, 6)
        self.assertLess(high, 1.0)
        removed = wet(x, dict(base, clear=1.0, clear_max_db=12, listen_removed=True), key=key)
        kept = wet(x, dict(base, clear=1.0, clear_max_db=12), key=key)
        self.assertLess(float(np.abs(removed + kept - plain).max()), 1e-5)

    def test_freeze_holds_the_tail(self):
        x = noise(8, 0.05)
        x[S:] = 0
        stage = dict({"fx": "paw:reverb", "id": "r", "params": {"decay_s": 1.0, "dry": False, "amount_db": 0}}, **STAGE)
        song = lambda freeze: {"bpm": 120, "tracks": {"T": {"fx": [stage], "automation": {"fx": [{"tool": "r", "param": "freeze", "points": [[0.4, 0], [0.45, freeze]]}]}}}}
        play = lambda freeze: core_host.render(song(freeze), {("track", "T"): x}, 0, len(x), kinds=("post",))[0][("post", "T")]
        fades = play(0)
        self.assertLess(db(fades, 6, 7), db(fades, 2, 3) - 30)
        held = play(1)
        self.assertGreater(db(held, 2, 3), -60)
        self.assertLess(abs(db(held, 6, 7) - db(held, 2, 3)), 1.0)

    def test_the_gate_cuts_the_tail(self):
        x = tone_bursts(3, level=0.5, on=0.3, every=3)
        open_ = wet(x, {"decay_s": 3.0})
        gated = wet(x, {"decay_s": 3.0, "gate": True, "gate_threshold_db": -30, "gate_hold_ms": 200, "gate_release_ms": 20})
        self.assertGreater(db(open_, 1.0, 1.5), -60, "without a gate the tail goes on")
        self.assertGreater(db(gated, 0.2, 0.45), db(open_, 0.2, 0.45) - 1)
        self.assertLess(db(gated, 1.0, 1.5), -100)

    def test_width_and_a_second_space(self):
        x = noise(2)
        self.assertGreater(float(np.abs(np.diff(wet(x)[S:], axis=1)).max()), 1e-3)
        mono = wet(x, {"width": 0})
        self.assertTrue(np.array_equal(mono[:, 0], mono[:, 1]))
        hall = wet(x, {"space": "hall"})
        self.assertGreater(float(np.abs(wet(x, {"space_b": "hall", "blend": 0.0}) - hall).max()), 1e-2)
        self.assertLess(float(np.abs(wet(x, {"space_b": "hall", "blend": 1.0}) - hall).max()), 1e-6)

    def test_live_equals_the_export(self):
        x = passage()
        fx = dict({"fx": "paw:reverb", "id": "r", "auto_level": True, "params": {"space": "hall", "amount_db": -3, "duck_db": 9, "clear": 0.5}}, **STAGE)
        song = {"bpm": 120, "tracks": {"T": {"fx": [fx]}}}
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
        golden = {space: hashlib.sha256(run(x, {"space": space}).tobytes()).hexdigest()[:16] for space in SPACES}
        other = hashlib.sha256(run(x, {"space": "room", "decay_s": 0.61}).tobytes()).hexdigest()[:16]
        self.assertNotEqual(other, GOLDEN["room"])
        self.assertEqual(golden, GOLDEN)


class VersionTwoTests(ReverbTests):
    """Every check above again on version 2, then what it is for."""

    test_the_sound_of_version_one = None

    def setUp(self):
        STAGE["v"] = 2

    def tearDown(self):
        STAGE.clear()

    def test_no_noise_around_a_high_tone(self):
        x = stereo(0.5 * np.sin(2 * np.pi * 6000 * np.arange(6 * S) / S))

        def noise_db(params, **stage):
            y = wet(x, dict({"space": "hall", "early_late": 1}, **params), **stage)[2 * S :, 0].astype(np.float64)
            power = np.abs(np.fft.rfft(y * np.blackman(len(y)))) ** 2
            hz = np.fft.rfftfreq(len(y), 1 / S)
            return 10 * np.log10(power[(np.abs(hz - 6000) > 300) & (hz > 30)].sum() / power.sum())

        self.assertGreater(noise_db({}, v=1), -60, "version 1 adds noise when its lines move")
        for tail in ("in_tune", "drifting", "open_start"):
            self.assertLess(noise_db({"tail": tail}), -90, tail)

    def test_the_tail_is_dense_early(self):
        def density(space, **stage):
            return echo_density(wet(impulse(2), {"space": space, "early_late": 1}, **stage)[:, 0], 0.08)

        for space in ("room", "hall", "plate"):
            self.assertLess(density(space, v=1), 0.75, space)
            self.assertGreater(density(space, v=2), 0.8, space)

    def test_a_long_freeze_loses_nothing_at_the_most_movement(self):
        x = noise(61, 0.05)
        x[S:] = 0
        for tail in ("in_tune", "drifting", "open_start"):
            stage = dict({"fx": "paw:reverb", "id": "r", "v": 2, "params": {"tail": tail, "mod_depth": 1.0, "mod_rate_hz": 5.0, "dry": False, "amount_db": 0}})
            song = {"bpm": 120, "tracks": {"T": {"fx": [stage], "automation": {"fx": [{"tool": "r", "param": "freeze", "points": [[0.4, 0], [0.45, 1]]}]}}}}
            held = core_host.render(song, {("track", "T"): x}, 0, len(x), kinds=("post",))[0][("post", "T")]
            self.assertLess(abs(db(held, 57, 60) - db(held, 3, 6)), 0.5, f"{tail}: {db(held, 3, 6):.2f} then {db(held, 57, 60):.2f}")

    def test_the_sound_of_version_two(self):
        x = passage(4.0)
        golden = {}
        for space in SPACES:
            golden[space] = hashlib.sha256(run(x, {"space": space}).tobytes()).hexdigest()[:16]
        for tail in ("drifting", "open_start"):
            golden[tail] = hashlib.sha256(run(x, {"space": "hall", "tail": tail}).tobytes()).hexdigest()[:16]
        self.assertEqual(golden, GOLDEN_TWO)

    def test_a_new_song_gets_it_and_an_older_one_does_not(self):
        STAGE.clear()
        x = passage(2.0)

        def play(sound=None, **stage):
            song = {"bpm": 120, "tracks": {"T": {"fx": [dict({"fx": "paw:reverb", "id": "r", "params": {}}, **stage)]}}}
            if sound:
                song["sound"] = sound
            return core_host.render(song, {("track", "T"): x}, 0, len(x), kinds=("post",))[0][("post", "T")]

        self.assertTrue(np.array_equal(play(3), play(v=2)))
        self.assertTrue(np.array_equal(play(), play(v=1)))
        self.assertTrue(np.array_equal(play(2), play(v=1)))
        self.assertFalse(np.array_equal(play(v=1), play(v=2)))


GOLDEN_TWO = {
    "room": "ebbc6cb3bd32a70a",
    "hall": "5eff2422ba711a25",
    "plate": "c6760104cbcbdb42",
    "chamber": "10b063f41c8d9461",
    "drifting": "51cfcea25af5a99b",
    "open_start": "cdbbc15d9709132b",
}

GOLDEN = {
    "room": "4a10459d7ba01714",
    "hall": "3af9b5840f7d8ba4",
    "plate": "fa1bb3fdd8f589ef",
    "chamber": "c17c7be729a502ca",
}

if __name__ == "__main__":
    unittest.main()
