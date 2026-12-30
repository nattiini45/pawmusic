"""paw:align and its search through the real core: planted delays, polarity and
phase turns are found and undone, and the neutral setting passes every sample.
Each check also runs against a planted fake that must fail it."""
import unittest

import numpy as np
from scipy.signal import butter, hilbert, sosfilt, sosfiltfilt

from core_shape_common import S, apply, fails, lanes_replay, lin, load, one, rms_db, stage, stereo, wasm

import align_search

KIND = "paw:align"
RANGE = 480
HALF = 24


def source(seconds=4.0, seed=3):
    """A plucked, noisy source with content from 60 Hz to 8 kHz."""
    rng = np.random.default_rng(seed)
    n = int(seconds * S)
    noise = sosfilt(butter(2, [60, 8000], "bandpass", fs=S, output="sos"), rng.standard_normal(n))
    env = np.exp(-((np.arange(n) / S) % 0.5) / 0.12)
    x = noise * env
    return x / np.abs(x).max() * 0.5


def delayed(x, samples):
    """`x` later by any number of samples, computed exactly in the frequency domain."""
    n = 2 * len(x)
    spec = np.fft.rfft(x, n) * np.exp(-2j * np.pi * np.arange(n // 2 + 1) * samples / n)
    return np.fft.irfft(spec, n)[: len(x)]


def rotated(x, degrees):
    """Every frequency turned by the angle, positive meaning earlier in phase."""
    a = np.radians(degrees)
    return np.cos(a) * x - np.sin(a) * np.imag(hilbert(x))


def mics(samples=137.37, invert=False, turn=0.0):
    """Two microphones on one source: the second later (or earlier), maybe flipped
    and turned, and a little duller with its own noise."""
    near = source()
    # Dulled without any delay of its own, so the planted delay is the truth.
    far = delayed(sosfiltfilt(butter(1, 9000, "lowpass", fs=S, output="sos"), near), samples)
    far = rotated(far, turn) if turn else far
    far = -far if invert else far
    far = far + np.random.default_rng(8).standard_normal(len(far)) * lin(-70)
    return {"near": stereo(near), "far": stereo(0.8 * far)}


def found(stems, **options):
    result = align_search.search(stems, "near", core_path=wasm(), **options)
    return result, result["moves"][0]


def check_found(samples, invert, turn, search=found, **options):
    stems = mics(samples, invert, turn)
    result, move = search(stems, **options)
    got = move["delay_ms"] * S / 1000.0
    assert abs(got + samples) < 0.1, f"delay {got:.3f} samples, planted {-samples:.3f}"
    assert move["polarity"] == invert, f"polarity {move['polarity']}, planted {invert}"
    assert abs(move["rotate_deg"] + turn) < 5.0, f"turn {move['rotate_deg']}, planted {-turn}"
    assert result["gain_db"] > 2.0, f"measured gain only {result['gain_db']} dB"
    return result


def flip_only(stems, **options):
    """The fake: tries polarity alone."""
    near, far = stems["near"][:, 0], stems["far"][:, 0]
    best = max((False, True), key=lambda flip: rms_db(near + (-far if flip else far)))
    gain = rms_db(near + (-far if best else far)) - rms_db(near + far)
    move = {"track": "far", "polarity": best, "delay_ms": 0.0, "rotate_deg": 0.0}
    return {"gain_db": gain, "moves": [move]}, move


def check_three(search_ms=10.0):
    near = source()
    stems = {"near": stereo(near), "a": stereo(-0.7 * delayed(near, 90.5)), "b": stereo(0.6 * delayed(near, -33.25))}
    result = align_search.search(stems, "near", search_ms=search_ms, core_path=wasm())
    moves = {m["track"]: m for m in result["moves"]}
    assert abs(moves["a"]["delay_ms"] + 90.5 / 48) < 0.003 and moves["a"]["polarity"], f"a: {moves['a']}"
    assert abs(moves["b"]["delay_ms"] - 33.25 / 48) < 0.003 and not moves["b"]["polarity"], f"b: {moves['b']}"
    # Every track in step: the sum of the three sizes.
    best = rms_db(2.3 * near) - rms_db(sum(a[:, 0].astype(np.float64) for a in stems.values()))
    assert abs(result["gain_db"] - best) < 0.05, f"gain {result['gain_db']}, possible {best:.2f}"


def check_lined_up(late=0.0):
    x = source()
    result = align_search.search({"a": stereo(x), "b": stereo(0.5 * delayed(x, late))}, "a", core_path=wasm())
    assert result["ops"] == [] and result["moves"][0]["delay_ms"] == 0.0, f"moved: {result['moves']}"


def check_whole_samples(off=0):
    x = stereo(source(1.0))
    for delay in (0, 48, -48):
        y = apply(KIND, x, delay_ms=delay / 48.0)
        want = stereo(delayed_whole(x[:, 0], delay + off))
        np.testing.assert_array_equal(y[RANGE:-RANGE], want[RANGE:-RANGE])
    np.testing.assert_array_equal(apply(KIND, x, invert=True), -x)


def check_fraction(samples=10.3):
    x = stereo(source(1.0))
    ideal = delayed(x[:, 0].astype(np.float64), 10.3)
    y = apply(KIND, x, delay_ms=samples / 48.0)
    error = rms_db(y[2000:-2000, 0] - ideal[2000:-2000]) - rms_db(ideal[2000:-2000])
    assert error < -60.0, f"a delay of 10.3 samples is off by {error:.1f} dB"
    return error


def check_turn(degrees, **params):
    x = stereo(source(1.0))
    params = params or dict(rotate_deg=degrees, turning=True)
    y = apply(KIND, x, **params)
    want = rotated(x[:, 0].astype(np.float64), degrees)
    error = rms_db(y[4000:-4000, 0] - want[4000:-4000]) - rms_db(want[4000:-4000])
    assert error < -35.0, f"a turn of {degrees:+.0f} degrees is off by {error:.1f} dB"
    return error


def check_same_in_live(live_delay_ms=1.234):
    x = stereo(source(1.0))
    out, again = lanes_replay(one(stage(KIND, delay_ms=1.234, rotate_deg=33.0, turning=True)), {"T": x}, len(x))
    if live_delay_ms != 1.234:
        again = apply(KIND, x, delay_ms=live_delay_ms, rotate_deg=33.0, turning=True)
    np.testing.assert_array_equal(out, again)


class AlignTests(unittest.TestCase):
    def test_delay_polarity_and_turn_are_found(self):
        gains = []
        for samples, invert, turn in ((137.37, False, 0.0), (-52.5, True, 0.0), (311.8, False, 70.0), (20.25, True, -45.0)):
            result = check_found(samples, invert, turn)
            gains.append(result["gain_db"])
        print("\n  measured gains " + ", ".join(f"{g:.1f}" for g in gains) + " dB", end="")
        fails(self, check_found, 137.37, False, 0.0, search=flip_only)

    def test_three_tracks(self):
        check_three()
        # A search too short to reach the later microphone.
        fails(self, check_three, search_ms=0.5)

    def test_lined_up_tracks_are_left_alone(self):
        check_lined_up()
        fails(self, check_lined_up, late=40.0)

    def test_whole_samples_pass_bit_for_bit(self):
        check_whole_samples()
        fails(self, check_whole_samples, off=1)

    def test_fractions_and_turns_are_accurate(self):
        print(f"\n  delay of 10.3 samples: error {check_fraction():.1f} dB", end="")
        fails(self, check_fraction, 10.0)
        for degrees in (90.0, -135.0, 30.0):
            print(f"; turn {degrees:+.0f}: {check_turn(degrees):.1f} dB", end="")
        # A polarity flip or a delay is not a turn.
        fails(self, check_turn, 90.0, invert=True)
        fails(self, check_turn, 90.0, delay_ms=0.25)

    def test_live_gets_the_same_samples(self):
        check_same_in_live()
        fails(self, check_same_in_live, live_delay_ms=1.235)

    def test_load(self):
        x = stereo(source(10.0))
        for name, params in (("delay", {"delay_ms": 1.2345}), ("delay and turn", {"delay_ms": 1.2345, "rotate_deg": 40.0, "turning": True})):
            mean, p99 = load([stage(KIND, **params)], x)
            print(f"\n  align {name}: {mean:.3f} % mean, {p99:.3f} % p99 per instance", end="")


def delayed_whole(x, samples):
    return np.concatenate([np.zeros(samples), x[: len(x) - samples]]) if samples >= 0 else np.concatenate([x[-samples:], np.zeros(-samples)])


if __name__ == "__main__":
    unittest.main()
