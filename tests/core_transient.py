"""paw:transient through the real core: attack and sustain act apart, the same at
every level, and add back to the input. Each check also runs against a planted
fake that must fail it."""
import unittest

import numpy as np

from core_shape_common import S, apply, fails, hits, lin, live_is_export, load, one, rms_db, stage, stereo, tone, window_gain

KIND = "paw:transient"


def plain(audio, kind=KIND, **params):
    return apply(kind, audio, auto_level=False, **params)


def check_apart(kind=KIND, **extra):
    """Attack up and sustain down at once; each alone leaves the other alone."""
    x, onsets = hits()
    attack = plain(x, kind, attack_db=9.0, **extra)
    start, tail = window_gain(attack, x, onsets, 0.0, 0.012), window_gain(attack, x, onsets, 0.12, 0.3)
    assert start > 6.0 and abs(tail) < 0.5, f"attack +9: start {start:.2f} dB, tail {tail:.2f} dB"
    sustain = plain(x, kind, sustain_db=9.0, **extra)
    start2, tail2 = window_gain(sustain, x, onsets, 0.0, 0.012), window_gain(sustain, x, onsets, 0.12, 0.3)
    assert abs(start2) < 1.0 and tail2 > 6.0, f"sustain +9: start {start2:.2f} dB, tail {tail2:.2f} dB"
    both = plain(x, kind, attack_db=9.0, sustain_db=-9.0, **extra)
    start3, tail3 = window_gain(both, x, onsets, 0.0, 0.012), window_gain(both, x, onsets, 0.12, 0.3)
    assert start3 > 6.0 and tail3 < -6.0, f"attack +9 sustain -9: start {start3:.2f} dB, tail {tail3:.2f} dB"
    return start, tail, start2, tail2, start3, tail3


def gains(kind, level_db, **params):
    """Level change in dB per 5 ms window, where the material is within 45 dB of its peak."""
    x, _ = hits(level_db=level_db)
    y = plain(x, kind, **params)
    out = []
    for at in range(0, len(x) - 240, 240):
        if rms_db(x[at : at + 240]) > level_db - 45.0:
            out.append(rms_db(y[at : at + 240]) - rms_db(x[at : at + 240]))
    return np.array(out)


def check_levels(kind=KIND, **params):
    params = params or dict(attack_db=9.0, sustain_db=-6.0)
    loud = gains(kind, -4.0, **params)
    worst = 0.0
    for level in (-24.0, -44.0):
        quiet = gains(kind, level, **params)
        n = min(len(loud), len(quiet))
        worst = max(worst, float(np.abs(loud[:n] - quiet[:n]).max()))
    assert worst < 0.1, f"the gain differs by {worst:.3f} dB between levels"
    return worst


def check_steady(kind=KIND, **params):
    params = params or dict(attack_db=12.0, sustain_db=12.0)
    worst = 0.0
    for hz in (40, 100, 1000, 8000):
        x = stereo(tone(2.0, hz, -10.0))
        y = plain(x, kind, **params)
        worst = max(worst, float(np.abs(y[S:] - x[S:]).max() / lin(-10.0)))
    assert worst < 0.01, f"a steady tone changes by {100 * worst:.2f} percent"
    return worst


def material(seconds=3.0, seed=4):
    rng = np.random.default_rng(seed)
    x, _ = hits(count=6, every=0.45)
    x = x + (rng.uniform(-1, 1, x.shape) * lin(-30.0)).astype(np.float32)
    return x


def check_neutral(kind=KIND, **params):
    x = material()
    worst = float(np.abs(apply(kind, x, **params) - x).max())
    assert worst == 0.0, f"the neutral setting changes the sound by {worst}"


def thump_and_tick():
    """A 60 Hz thump and an 8 kHz tick, never at the same time."""
    n = int(4 * S)
    low, high, lows, highs = np.zeros(n), np.zeros(n), [], []
    for k in range(4):
        for at, hz, out, onsets in ((int((0.2 + k) * S), 60.0, low, lows), (int((0.7 + k) * S), 9000.0, high, highs)):
            t = np.arange(int(0.25 * S)) / S
            out[at : at + len(t)] += lin(-10.0) * np.minimum(t / 0.001, 1.0) * np.exp(-t / 0.05) * np.sin(2 * np.pi * hz * t)
            onsets.append(at)
    return stereo(low + high), lows, highs


def check_low_band_only(**params):
    x, lows, highs = thump_and_tick()
    y = plain(x, **params)
    low, high = window_gain(y, x, lows, 0.0, 0.02), window_gain(y, x, highs, 0.0, 0.02)
    assert low > 5.0 and abs(high) < 0.5, f"low attack: thump {low:.2f} dB, tick {high:.2f} dB"
    return low, high


def check_punch_and_guard(punch=80.0, guard=True):
    x, onsets = hits(level_db=-2.0)
    y = plain(x, punch=punch)
    start, tail = window_gain(y, x, onsets, 0.0, 0.012), window_gain(y, x, onsets, 0.12, 0.3)
    assert start > 6.0 and tail < -3.0, f"punch: start {start:.2f} dB, tail {tail:.2f} dB"
    assert np.abs(y).max() > 1.0, "nothing for the guard to hold"
    guarded = float(np.abs(plain(x, punch=punch, clip_guard=guard)).max())
    assert guarded <= lin(-0.09), f"the guarded peak is {guarded:.3f}"


def check_difference(listen="difference"):
    x, _ = hits()
    y = plain(x, attack_db=9.0)
    heard = plain(x, attack_db=9.0, listen=listen)
    assert float(np.abs(heard - (y - x)).max()) < 1e-6, "what is heard is not the difference"


class TransientTests(unittest.TestCase):
    def test_attack_and_sustain_act_apart_and_a_compressor_cannot(self):
        got = check_apart()
        print("\n  attack/sustain windows dB: " + " ".join(f"{g:+.1f}" for g in got), end="")
        x, onsets = hits()
        for params in (dict(threshold_db=-30.0, ratio=4.0, attack_ms=30.0, release_ms=60.0), dict(threshold_db=-30.0, ratio=4.0, attack_ms=1.0, release_ms=30.0)):
            y = plain(x, "paw:comp", out_db=9.0, **params)
            start, tail = window_gain(y, x, onsets, 0.0, 0.012), window_gain(y, x, onsets, 0.12, 0.3)
            self.assertFalse(start > 6.0 and tail < -6.0, "a compressor passed: start up and tail down")

    def test_the_same_at_every_level(self):
        worst = check_levels()
        check_levels(bands="3", low_attack_db=9.0, high_sustain_db=-9.0)
        print(f"\n  level independence: {worst:.4f} dB worst", end="")
        fails(self, check_levels, "paw:comp", threshold_db=-30.0, ratio=4.0)

    def test_a_steady_tone_is_left_alone_down_to_40_hz(self):
        worst = check_steady()
        print(f"\n  steady tones change at most {100 * worst:.3f} percent", end="")
        fails(self, check_steady, "paw:comp", threshold_db=-30.0, ratio=4.0)

    def test_the_parts_add_back_to_the_input_sample_for_sample(self):
        check_neutral()
        check_neutral(bands="2")
        check_neutral(bands="3")
        # A split that only adds back in level, not in time, must fail.
        fails(self, check_neutral, "paw:multiband", bands=[{"id": "a"}, {"id": "b"}, {"id": "c"}])

    def test_a_band_acts_only_on_its_range(self):
        low, high = check_low_band_only(bands="3", low_attack_db=9.0, split_low_hz=300.0, split_high_hz=4000.0)
        check_low_band_only(bands="2", low_attack_db=9.0, split_low_hz=600.0)
        print(f"\n  low band only: thump {low:+.1f} dB, tick {high:+.2f} dB", end="")
        fails(self, check_low_band_only, attack_db=9.0)

    def test_punch_moves_both_and_the_guard_holds_the_peaks(self):
        check_punch_and_guard()
        fails(self, check_punch_and_guard, punch=-80.0)
        fails(self, check_punch_and_guard, guard=False)

    def test_listening_to_the_difference(self):
        check_difference()
        fails(self, check_difference, listen="off")

    def test_live_gets_the_same_samples_from_the_stored_values(self):
        x = material()
        song = one(stage(KIND, auto_level=True, attack_db=9.0, sustain_db=-9.0, bands="3", low_attack_db=4.0))
        live_is_export(song, x)
        fails(self, live_is_export, song, x, stored=False)

    def test_load(self):
        x = material(10.0)
        x = np.tile(x, (4, 1))[: 10 * S]
        for name, params in (("whole", dict(punch=50.0)), ("three bands", dict(punch=50.0, bands="3"))):
            mean, p99 = load([stage(KIND, **params)], x)
            print(f"\n  transient {name}: {mean:.3f} % mean, {p99:.3f} % p99 per instance", end="")


if __name__ == "__main__":
    unittest.main()
