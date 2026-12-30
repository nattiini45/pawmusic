"""paw:comp through the real core: curve, times, keys, groups and automatic
values. Each check also runs against a planted fake that must fail it.

The core is built from the source first (needs Rust); set PAW_CORE_WASM to test
a built file instead."""
import atexit
import ctypes
import json
import os
import sys
import time
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import lfilter

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
sys.path.insert(0, str(ROOT / "engine"))
import core_host

S = 48000
_wasm = None


def wasm() -> Path:
    global _wasm
    if _wasm is None:
        given = os.environ.get("PAW_CORE_WASM")
        if given:
            _wasm = Path(given)
        else:
            import build

            target = ROOT / "engine" / "core" / "target"
            data = build.build(target)
            _wasm = target / f"tested-paw-core-{os.getpid()}.wasm"
            _wasm.write_bytes(data)
            atexit.register(lambda path=_wasm: path.unlink(missing_ok=True))
    return _wasm


def db(x):
    return 20 * np.log10(np.maximum(np.abs(x), 1e-12))


def lin(d):
    return 10 ** (d / 20)


def stereo(mono):
    return np.stack([mono, mono], axis=1).astype(np.float32)


def sine(n, hz, level_db):
    return stereo(lin(level_db) * np.sin(2 * np.pi * hz * np.arange(n) / S))


def square(levels_db, period=8):
    """A square wave whose size follows `levels_db` sample by sample, so the
    detector's level is exact."""
    n = len(levels_db)
    sign = np.where((np.arange(n) % period) < period // 2, 1.0, -1.0)
    return stereo(sign * lin(np.asarray(levels_db, dtype=np.float64)))


def noise(n, level_db, seed=1):
    return (np.random.default_rng(seed).uniform(-1, 1, (n, 2)) * lin(level_db)).astype(np.float32)


def comp(kind="paw:comp", key=None, link=None, ident="c", **fields):
    stage = {"fx": kind, "id": ident}
    for name in ("auto_level", "out_db", "mix", "bypass", "scope"):
        if name in fields:
            stage[name] = fields.pop(name)
    stage["params"] = fields
    if key is not None:
        stage["key"] = key
    if link is not None:
        stage["link"] = link
    return stage


def one(stage, *others):
    """A song with the tool on track "T"; `others` are plain tracks."""
    tracks = {"T": {"fx": [stage]}}
    tracks.update({name: {} for name in others})
    return {"bpm": 120, "tracks": tracks}


def run(song, inputs, frames=None, start=0, core=None, fake=None):
    """{track: audio after its tools} as the export computes it."""
    core = core or core_host.Core(wasm())
    frames = frames or max(len(a) for a in inputs.values()) - start
    out, _ = core_host.render(song, {("track", n): a for n, a in inputs.items()}, start, frames, kinds=("post",), core=core)
    return {name: audio for (_, name), audio in out.items()}


def meters(core, tool="c", track="T"):
    """The meter values of one tool after the last block."""
    for entry in core.layout["tools"]:
        if entry["name"] == f"track:{track}/{tool}":
            values = (ctypes.c_float * core.layout["meter_count"]).from_address(core._base() + core.call("paw_meters"))
            return {name: values[entry["meter_at"] + i] for i, name in enumerate(entry["meters"])}
    raise KeyError(tool)


def gain_db(out, source):
    """Gain the tool applied, sample by sample, for a source that is never zero."""
    return db(out[:, 0]) - db(source[: len(out), 0])


K1 = ([1.53512485958697, -2.69169618940638, 1.19839281085285], [1.0, -1.69065929318241, 0.73248077421585])
K2 = ([1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621])


def lufs(audio):
    """Ungated loudness after ITU-R BS.1770, written apart from the core."""
    y = lfilter(*K2, lfilter(*K1, audio.astype(np.float64), axis=0), axis=0)
    return -0.691 + 10 * np.log10(np.mean(y**2, axis=0).sum())


def fails(test, check, *args, **kwargs):
    with test.assertRaises(AssertionError):
        check(*args, **kwargs)


STEPS = np.arange(-60.0, 7.0, 3.0)


def soft(over, knee):
    over = np.asarray(over, dtype=float)
    out = np.where(over > knee / 2, over, 0.0)
    if knee > 0:
        inside = np.abs(over) <= knee / 2
        out = np.where(inside, (over + knee / 2) ** 2 / (2 * knee), out)
    return out


def static_curve(params, levels=STEPS, hold=S):
    """Output level in dB for each input level, settled, from a stepped 1 kHz tone."""
    tone = np.concatenate([sine(hold, 1000, level) for level in levels])
    y = run(one(comp(auto_level=False, attack_ms=1.0, release_ms=40.0, **params)), {"T": tone})["T"]
    return np.array([db(y[(k + 1) * hold - hold // 4 : (k + 1) * hold - 8, 0]).max() for k in range(len(levels))])


def check_curve(params, expected, within=0.1, levels=STEPS):
    got = static_curve(params, levels)
    worst = int(np.argmax(np.abs(got - expected)))
    assert abs(got[worst] - expected[worst]) <= within, f"{params}: {got[worst]:.3f} dB, expected {expected[worst]:.3f} at {levels[worst]} dB in"
    return float(np.abs(got - expected).max())


def down(threshold, ratio, knee, levels=STEPS, limit=60.0):
    return levels - np.clip((1 - 1 / ratio) * soft(levels - threshold, knee), -limit, limit)


class CurveTests(unittest.TestCase):
    def test_compression_from_gentle_to_limiting_and_expansion(self):
        worst = 0.0
        for threshold, ratio, knee in ((-20.0, 4.0, 0.0), (-30.0, 2.0, 12.0), (-18.0, 100.0, 0.0), (-30.0, 0.5, 6.0)):
            params = dict(threshold_db=threshold, ratio=ratio, knee_db=knee)
            worst = max(worst, check_curve(params, down(threshold, ratio, knee)))
        print(f"\n  static curve, worst error {worst:.3f} dB", end="")

    def test_upward_raises_what_is_quiet_up_to_its_range(self):
        expected = STEPS + np.minimum(0.5 * soft(-30.0 - STEPS, 0.0), 12.0)
        check_curve(dict(threshold_db=-30.0, ratio=2.0, knee_db=0.0, mode="up", up_range_db=12.0), expected)

    def test_range_limits_the_change_and_two_stages_stack(self):
        check_curve(dict(threshold_db=-40.0, ratio=4.0, knee_db=0.0, range_db=9.0), down(-40.0, 4.0, 0.0, limit=9.0))
        first = down(-30.0, 2.0, 0.0)
        check_curve(dict(threshold_db=-30.0, ratio=2.0, knee_db=0.0, second=True, second_threshold_db=-20.0, second_ratio=10.0), first - 0.9 * np.maximum(first + 20.0, 0.0))

    def test_amount_scales_the_reduction_and_average_detection_reads_rms(self):
        half = STEPS - 0.5 * 0.75 * np.maximum(STEPS + 20.0, 0.0)
        check_curve(dict(threshold_db=-20.0, ratio=4.0, knee_db=0.0, amount=50.0), half)
        rms = STEPS - 0.75 * np.maximum(STEPS - 3.0103 + 20.0, 0.0)
        check_curve(dict(threshold_db=-20.0, ratio=4.0, knee_db=0.0, detect="rms"), rms)

    def test_a_low_note_reads_as_its_peak_without_ripple(self):
        def check(**params):
            for hz in (30, 50, 120, 440):
                x = sine(2 * S, hz, -8.0)
                y = run(one(comp(auto_level=False, threshold_db=-20.0, ratio=4.0, knee_db=0.0, attack_ms=0.5, release_ms=20.0, **params)), {"T": x})["T"]
                use = np.abs(x[S:, 0]) > 0.1
                gr = -(db(y[S : 2 * S, 0][use]) - db(x[S:, 0][use]))
                assert abs(gr.mean() - 9.0) < 0.1 and np.ptp(gr) < 0.05, f"{hz} Hz: lowered {gr.mean():.3f} dB, moving {np.ptp(gr):.3f} dB"

        check()
        fails(self, check, detect="rms")

    def test_a_limiter_and_a_fixed_gain_fail_the_curve(self):
        wanted = down(-20.0, 4.0, 0.0)
        fails(self, check_curve, dict(threshold_db=-20.0, ratio=100.0, knee_db=0.0), wanted)
        fails(self, check_curve, dict(threshold_db=0.0, ratio=1.0, knee_db=0.0, out_db=-6.0), wanted)


def measured_threshold_and_ratio(threshold, ratio):
    levels = np.array([threshold + 6.0, threshold + 16.0])
    levels = np.minimum(levels, 3.0)
    got = static_curve(dict(threshold_db=threshold, ratio=ratio, knee_db=0.0), levels)
    slope = (got[1] - got[0]) / (levels[1] - levels[0])
    # Where the line above the threshold meets the line out = in.
    corner = (got[0] - slope * levels[0]) / (1 - slope)
    return corner, 1 / slope


def check_precision(shown_threshold, shown_ratio, set_threshold=None, set_ratio=None):
    corner, ratio = measured_threshold_and_ratio(set_threshold or shown_threshold, set_ratio or shown_ratio)
    errors = abs(corner - shown_threshold) / abs(shown_threshold), abs(ratio - shown_ratio) / shown_ratio
    assert max(errors) <= 0.02, f"shown {shown_threshold} dB {shown_ratio}:1, measured {corner:.3f} dB {ratio:.3f}:1"
    return errors


class PrecisionTests(unittest.TestCase):
    def test_threshold_and_ratio_are_within_two_percent(self):
        worst = [0.0, 0.0]
        for threshold, ratio in ((-8.0, 1.5), (-18.0, 3.0), (-30.0, 8.0), (-24.0, 20.0), (-40.0, 0.75)):
            worst = np.maximum(worst, check_precision(threshold, ratio))
        print(f"\n  threshold within {100 * worst[0]:.3f} %, ratio within {100 * worst[1]:.3f} %", end="")
        fails(self, check_precision, -18.0, 3.0, -18.5)
        fails(self, check_precision, -18.0, 3.0, None, 3.2)


LOW, HIGH = -30.0, -6.0
ON, OFF = S // 2, 2 * S


def step_trace(params):
    """The gain around a level step up at ON and down at OFF."""
    levels = np.full(int(3.5 * S), LOW)
    levels[ON:OFF] = HIGH
    x = square(levels)
    y = run(one(comp(auto_level=False, threshold_db=-20.0, ratio=4.0, knee_db=0.0, **params)), {"T": x})["T"]
    return -gain_db(y, x)


def measured_times(params):
    """(attack, release) in ms: the time to cover 1 - 1/e of the change, read
    between samples."""
    gr = step_trace(params)
    full = 0.75 * (HIGH + 20.0)

    def reach(start, level, rising):
        i = start + int(np.argmax((gr[start:] >= level) if rising else (gr[start:] <= level)))
        frac = (level - gr[i - 1]) / (gr[i] - gr[i - 1]) if i > start else 1.0
        return (i - 1 + frac - (start - 1)) / S * 1000

    return reach(ON, full * (1 - np.exp(-1)), True), reach(OFF, full * np.exp(-1), False)


def check_times(attack, release, set_attack=None, set_release=None):
    a, r = measured_times(dict(attack_ms=set_attack or attack, release_ms=set_release or release))
    errors = abs(a - attack) / attack, abs(r - release) / release
    assert max(errors) <= 0.02, f"shown {attack} / {release} ms, measured {a:.3f} / {r:.3f}"
    return errors


class TimingTests(unittest.TestCase):
    def test_attack_and_release_are_within_two_percent(self):
        worst = [0.0, 0.0]
        for attack, release in ((1.0, 20.0), (5.0, 100.0), (10.0, 120.0), (50.0, 300.0), (100.0, 150.0)):
            worst = np.maximum(worst, check_times(attack, release))
        print(f"\n  attack within {100 * worst[0]:.3f} %, release within {100 * worst[1]:.3f} %", end="")
        fails(self, check_times, 10.0, 120.0, 11.0)
        fails(self, check_times, 10.0, 120.0, None, 126.0)

    def test_the_meters_show_the_times_punch_and_warm_really_take(self):
        # Punch smooths the linear gain and warm listens to its own output, so
        # neither takes the set time. The meters say what it takes.
        worst = 0.0
        for character, ratio, high in (("clean", 4.0, HIGH), ("punch", 4.0, -14.0), ("punch", 4.0, -5.0), ("punch", 20.0, 0.0), ("warm", 4.0, -5.0), ("warm", 10.0, -5.0)):
            levels = np.full(int(3.5 * S), -40.0)
            levels[ON:OFF] = high
            x = square(levels)
            song = one(comp(auto_level=False, threshold_db=-20.0, ratio=ratio, knee_db=0.0, attack_ms=10.0, release_ms=100.0, character=character))
            core = core_host.Core(wasm())
            run(song, {"T": x}, frames=OFF - S // 2, core=core)
            shown = meters(core)
            gr = -gain_db(run(song, {"T": x})["T"], x)
            full = gr[OFF - 480]
            attack = np.argmax(gr[ON:] >= full * (1 - np.exp(-1))) / S * 1000
            release = np.argmax(gr[OFF:] <= full * np.exp(-1)) / S * 1000
            for name, value, measured in (("attack", shown["attack_ms"], attack), ("release", shown["release_ms"], release)):
                off = abs(value - measured)
                self.assertLessEqual(off, 0.05 * measured + 0.1, f"{character} ratio {ratio} at {high} dB: {name} shown {value:.2f} ms, takes {measured:.2f} ms")
                worst = max(worst, off / measured)
        print(f"\n  shown times within {100 * worst:.1f} % of what they take", end="")

    def test_hold_waits_before_the_release(self):
        def check(hold_ms):
            gr = step_trace(dict(attack_ms=1.0, release_ms=20.0, hold_ms=hold_ms))
            held = int(0.099 * S)
            assert gr[OFF + held] > gr[OFF - 1] - 0.01, f"released {gr[OFF - 1] - gr[OFF + held]:.3f} dB during the hold"
            assert gr[OFF + int(0.2 * S)] < 0.1, "did not release"

        check(100.0)
        fails(self, check, 50.0)

    def test_lookahead_moves_the_attack_ahead_and_leaves_the_release(self):
        def check(look_ms, long):
            gr = step_trace(dict(attack_ms=0.05, release_ms=20.0, lookahead_ms=look_ms, long_lookahead=long))
            first = int(np.argmax(gr > 0.01))
            assert first == ON - int(5 * S / 1000), f"reduction starts {ON - first} samples ahead"
            assert gr[OFF - 1] > 10.4 and gr[OFF + 48] < gr[OFF - 1] - 0.3, "release does not start with the drop"
            assert gr[ON] > 10.4, "the loud part's first sample is not caught"

        check(5.0, True)
        fails(self, check, 0.0, True)
        # Without the long reserve, 5 ms is cut to the 2 ms that are reserved.
        fails(self, check, 5.0, False)

    def test_every_instance_reserves_its_lookahead_and_stays_in_place(self):
        x = noise(S, -20.0)
        for long, latency in ((False, 96), (True, 960)):
            core = core_host.Core(wasm())
            y = run(one(comp(ratio=1.0, auto_level=False, long_lookahead=long)), {"T": x}, core=core)["T"]
            self.assertEqual(core.layout["latency"], latency)
            self.assertTrue(np.array_equal(y, x), "not neutral or not in place")


def duck(key, **params):
    base = dict(threshold_db=-30.0, ratio=4.0, knee_db=0.0, attack_ms=2.0, release_ms=60.0)
    base.update(params)
    return comp(key=key, **base)


BURST_ON, BURST_OFF = 12345, 24001


def burst(n=S, level=-6.0, on=BURST_ON, off=BURST_OFF, floor=-200.0):
    levels = np.full(n, floor)
    levels[on:off] = level
    x = square(levels)
    if floor <= -200.0:
        x[levels <= floor] = 0.0
    return x


class KeyTests(unittest.TestCase):
    def check_delay(self, shift, tap_latency):
        """The first sample the key lowers is the first sample the key sounds,
        also when the key's own track has a tool with a long delay."""
        song = one(duck({"track": "K"}, attack_ms=0.05), "K")
        if tap_latency:
            song["tracks"]["K"] = {"fx": [comp(ratio=1.0, auto_level=False, long_lookahead=True)]}
        target = square(np.full(S, -12.0))
        key = burst(on=BURST_ON + shift, off=BURST_OFF + shift)
        y = run(song, {"T": target, "K": key})["T"]
        lowered = np.nonzero(gain_db(y, target) < -0.01)[0]
        assert lowered.size and lowered[0] == BURST_ON, f"first lowered sample {lowered[:1]}, key starts at {BURST_ON}"

    def test_the_key_is_matched_to_the_sample(self):
        for tap_latency in (False, True):
            self.check_delay(0, tap_latency)
            fails(self, self.check_delay, 1, tap_latency)

    def test_a_silent_key_lowers_nothing(self):
        def check(key):
            target = square(np.full(S, -6.0))
            song = one(duck(key), "K") if key else one(duck(None), "K")
            y = run(song, {"T": target, "K": np.zeros_like(target)})["T"]
            assert np.array_equal(y, target), "the track was lowered"

        check({"track": "K"})
        fails(self, check, None)

    def test_listen_gives_the_key_and_what_is_removed(self):
        target, key = noise(S, -12.0), burst()
        inputs = {"T": target, "K": key}
        heard = run(one(duck({"track": "K"}, listen="key"), "K"), inputs)["T"]
        self.assertTrue(np.allclose(heard, key, atol=1e-7))
        plain = run(one(duck({"track": "K"}), "K"), inputs)["T"]
        removed = run(one(duck({"track": "K"}, listen="removed"), "K"), inputs)["T"]
        self.assertTrue(np.allclose(plain + removed, target, atol=1e-6))
        self.assertGreater(np.abs(removed).max(), 0.05)

    def test_key_filters_keep_the_detector_to_a_range(self):
        def lowered(hz, **params):
            target = square(np.full(S, -12.0))
            y = run(one(duck({"track": "K"}, **params), "K"), {"T": target, "K": sine(S, hz, -6.0)})["T"]
            return -gain_db(y, target)[S // 2 :].mean()

        self.assertGreater(lowered(60), 17)
        self.assertLess(lowered(60, key_hp_hz=1000.0), 1.0)
        self.assertGreater(lowered(5000, key_hp_hz=1000.0), 17)
        self.assertLess(lowered(5000, key_lp_hz=300.0), 1.0)


def half_wave_peak(level_db, half=4):
    """The detector holds the peak of the current and the previous half wave."""
    out = level_db.copy()
    for back in range(1, 2 * half):
        older = np.concatenate([np.full(back, -240.0), level_db[:-back]])
        inside = back <= half + np.arange(len(level_db)) % half
        out = np.where(inside, np.maximum(out, older), out)
    return out


def reduction_model(level_db, threshold=-30.0, ratio=4.0, attack_ms=2.0, release_ms=60.0):
    """Gain reduction in dB for a detector level in dB, written apart from the core."""
    target = np.maximum(level_db - threshold, 0.0) * (1 - 1 / ratio)
    a, r = (1 - np.exp(-1 / (ms * 1e-3 * S)) for ms in (attack_ms, release_ms))
    out = np.empty_like(target)
    y = 0.0
    for i, t in enumerate(target.tolist()):
        y += (a if t >= y - 1e-9 else r) * (t - y)
        out[i] = y
    return out


def name(i):
    return f"T{i:02d}"


def band_song(count, keys):
    """`count` tracks, declared from last to first; keys[i] lists what lowers track i."""
    tracks = {}
    for i in reversed(range(count)):
        key = {"from": keys[i]} if keys[i] else None
        tracks[name(i)] = {"fx": [duck(key, ident="d")]} if key else {}
    return {"bpm": 120, "tracks": tracks}


def many_inputs(count, n=S // 2):
    """Square waves whose size is exact; track 0 is the source, in bursts."""
    inputs = {name(0): burst(n, -6.0, 6000, 12000, floor=-80.0)}
    for i in range(1, count):
        levels = np.full(n, -20.0 - (i % 5))
        levels[(i * 400) % n :: 1] += 8.0
        inputs[name(i)] = square(levels)
    return inputs


def expected_outputs(inputs, keys):
    done = {}
    while len(done) < len(inputs):
        for i in range(len(inputs)):
            if i in done or any(int(k["track"][1:]) not in done and k.get("tap", "post") == "post" for k in keys[i]):
                continue
            x = inputs[name(i)]
            if not keys[i]:
                done[i] = x
                continue
            heard = [done[int(k["track"][1:])] if k.get("tap", "post") == "post" else inputs[k["track"]] for k in keys[i]]
            level = half_wave_peak(np.max([db(h[:, 0]) for h in heard], axis=0))
            done[i] = x * lin(-reduction_model(level))[:, None]
    return done


def check_many(keys, model_keys=None):
    """Renders the song and compares every track with the model; returns the
    worst difference in samples."""
    inputs = many_inputs(len(keys))
    core = core_host.Core(wasm())
    out = run(band_song(len(keys), keys), inputs, core=core)
    want = expected_outputs(inputs, model_keys or keys)
    worst = max(float(np.abs(out[name(i)] - want[i]).max()) for i in range(len(keys)))
    assert worst <= 2e-5, f"a track is off the model by {worst}"
    return worst


def key_of(i, **extra):
    return dict(track=name(i), **extra)


def load(song, seconds=4):
    """(average, 99th percentile) of the time per block, in percent of a block,
    around the core's own call."""
    core = core_host.Core(wasm())
    core.load(song)
    signal = noise(128, -12.0).T
    for k in range(len(core.layout["inputs"])):
        core._view(core.call("paw_input", k))[:] = signal
    times = []
    for _ in range(seconds * S // 128):
        a = time.perf_counter()
        core.call("paw_run")
        times.append(time.perf_counter() - a)
    share = np.array(times) / (128 / S) * 100
    return share.mean(), np.percentile(share, 99)


class AcrossTracksTests(unittest.TestCase):
    TRACKS = 24

    def test_one_source_lowers_all_others(self):
        keys = [[]] + [[key_of(0)] for _ in range(1, self.TRACKS)]
        check_many(keys)
        print("\n  one source on 23: %.1f %% of a block on average, %.1f %% at the 99th percentile" % load(band_song(self.TRACKS, keys)), end="")
        fails(self, check_many, keys, [k if i != 7 else [] for i, k in enumerate(keys)])

    def test_a_chain_through_all_runs_in_order(self):
        keys = [[]] + [[key_of(i - 1)] for i in range(1, self.TRACKS)]
        check_many(keys)
        print("\n  chain of 24: %.1f %% of a block on average, %.1f %% at the 99th percentile" % load(band_song(self.TRACKS, keys)), end="")
        fails(self, check_many, keys, [[dict(k, tap="pre") for k in ks] for ks in keys])

    def test_both_together(self):
        keys = [[], [key_of(0)]] + [[key_of(0), key_of(i - 1)] for i in range(2, self.TRACKS)]
        check_many(keys)
        print("\n  source and chain: %.1f %% of a block on average, %.1f %% at the 99th percentile" % load(band_song(self.TRACKS, keys)), end="")
        fails(self, check_many, keys, [ks[:1] for ks in keys])

    def test_weights_of_many_sources_on_one(self):
        inputs = {"T": square(np.full(S, -12.0)), "A": square(np.full(S, -10.0)), "B": square(np.full(S, -16.0))}

        def check(combine, weight_b, expected_level):
            key = {"from": [{"track": "A"}, {"track": "B", "gain_db": weight_b}], "combine": combine}
            y = run(one(duck(key), "A", "B"), inputs)["T"]
            got = -gain_db(y, inputs["T"])[S // 2 :].mean()
            want = 0.75 * (expected_level + 30.0)
            assert abs(got - want) < 0.05, f"{got:.3f} dB, expected {want:.3f}"

        check("max", 0.0, -10.0)
        check("max", 12.0, -4.0)
        check("sum", 0.0, float(db(lin(-10.0) + lin(-16.0))))
        fails(self, check, "max", 0.0, -16.0)

    def test_a_linked_group_keeps_its_balance_with_an_amount_per_track(self):
        inputs = {"T": square(np.full(S, -6.0)), "U": square(np.full(S, -18.0))}

        def check(link, amount_u=100.0):
            song = {"bpm": 120, "tracks": {
                "T": {"fx": [comp(link=link, auto_level=False, threshold_db=-24.0, ratio=4.0, knee_db=0.0)]},
                "U": {"fx": [comp(link=link, auto_level=False, threshold_db=-24.0, ratio=4.0, knee_db=0.0, amount=amount_u)]},
            }}
            out = run(song, inputs)
            t, u = (-gain_db(out[n], inputs[n])[S // 2 :].mean() for n in ("T", "U"))
            assert t > 5.0 and abs(u - t * amount_u / 100.0) < 0.02, f"lowered {t:.2f} and {u:.2f} dB"

        check("band")
        check("band", 50.0)
        fails(self, check, None)


def drums(n=4 * S, level=-6.0):
    """Generated hits: fast noise bursts with a long quiet tail."""
    t = np.arange(n) % (S // 4)
    body = np.exp(-t / 600.0) * lin(level) + lin(level - 40)
    return (noise(n, 0.0, 3) * body[:, None]).astype(np.float32)


def passages(quiet_db=-18.0, n=6 * S):
    """The same generated material twice, the first half lowered by `quiet_db`."""
    loud = drums(n, -6.0)
    return np.concatenate([loud * lin(quiet_db), loud]).astype(np.float32)


def reduction_of(y, x, a, b):
    """Loudness taken away between samples a and b."""
    return lufs(x[a:b]) - lufs(y[a:b])


class AutomaticTests(unittest.TestCase):
    def test_a_following_threshold_treats_quiet_and_loud_alike(self):
        x = passages()
        half = len(x) // 2

        def check(follow):
            y = run(one(comp(auto_level=False, threshold_db=-20.0, ratio=4.0, follow_input=follow)), {"T": x})["T"]
            quiet = reduction_of(y, x, 2 * S, half - 2 * S)
            loud = reduction_of(y, x, half + 2 * S, len(x) - 2 * S)
            assert abs(loud - quiet) <= 0.5 and loud > 2.0, f"quiet part lowered {quiet:.2f} LU, loud part {loud:.2f} LU"
            return quiet, loud

        quiet, loud = check(True)
        print(f"\n  following threshold: quiet {quiet:.2f} LU, loud {loud:.2f} LU", end="")
        fails(self, check, False)

    def test_auto_level_keeps_loudness_where_fixed_makeup_does_not(self):
        def check(x, spans, **params):
            y = run(one(comp(threshold_db=-30.0, ratio=4.0, **params)), {"T": x})["T"]
            errors = [lufs(y[a:b]) - lufs(x[a:b]) for a, b in spans]
            assert max(map(abs, errors)) <= 0.3, f"loudness moved {errors}"
            return max(map(abs, errors))

        steady = drums(6 * S)
        middle = [(S, 5 * S)]
        # Two passages 12 dB apart, each read once it has settled: the core moves
        # the correction by at most 0.5 dB per bar.
        x = passages(-12.0, 12 * S)
        both = [(6 * S, 10 * S), (18 * S, 24 * S)]
        print(f"\n  auto level: steady within {check(steady, middle):.2f} LU, two passages within {check(x, both, follow_input=True):.2f} LU", end="")
        fails(self, lambda: check(steady, middle, auto_level=False, makeup_db=9.0))

    def test_automatic_attack_and_release_follow_the_material_and_hand_values_take_over(self):
        def times(x, auto):
            core = core_host.Core(wasm())
            run(one(comp(auto_attack=auto, auto_release=auto, attack_ms=33.0, release_ms=444.0)), {"T": x}, core=core)
            m = meters(core)
            return m["attack_ms"], m["release_ms"]

        steady = times(sine(S, 220, -12.0), True)
        spiky = np.zeros((S, 2), dtype=np.float32)
        spiky[::4800] = 0.9
        hits = times(spiky, True)
        self.assertLess(hits[0], steady[0] / 4)
        self.assertLess(hits[1], steady[1] / 4)
        for got, want in zip(times(spiky, False), (33.0, 444.0)):
            self.assertAlmostEqual(got, want, places=3)
        print(f"\n  auto times: steady tone {steady[0]:.0f}/{steady[1]:.0f} ms, hits {hits[0]:.1f}/{hits[1]:.0f} ms", end="")

    def test_characters_share_the_static_curve_and_move_differently(self):
        curve = dict(threshold_db=-24.0, ratio=4.0, knee_db=0.0)
        for character in ("punch", "warm"):
            check_curve(dict(character=character, **curve), down(-24.0, 4.0, 0.0), within=0.6)
        x = drums()
        out = {c: run(one(comp(auto_level=False, character=c, **curve)), {"T": x})["T"] for c in ("clean", "punch", "warm")}
        self.assertGreater(np.abs(out["punch"] - out["clean"]).max(), 0.01)
        self.assertGreater(np.abs(out["warm"] - out["clean"]).max(), 0.01)


class RuleTests(unittest.TestCase):
    EVERYTHING = dict(threshold_db=-30.0, ratio=4.0, auto_attack=True, auto_release=True, follow_input=True,
                      second=True, lookahead_ms=1.5, hold_ms=20.0, key_hp_hz=100.0)

    def test_bypass_is_the_input_in_time(self):
        x = noise(S, -6.0)

        def check(bypass):
            y = run(one(comp(bypass=bypass, **self.EVERYTHING)), {"T": x})["T"]
            assert np.array_equal(y, x), "not the input"

        check(True)
        fails(self, check, False)

    def test_live_equals_the_export_with_the_automatic_values(self):
        """Live plays the stored automatic values in another instance of the core
        and feeds it block by block; the samples must be the export's."""
        x = passages(n=3 * S)
        song = one(comp(**self.EVERYTHING))
        export_core = core_host.Core(wasm())
        export = run(song, {"T": x}, core=export_core)["T"]
        live = core_host.Core(wasm())
        live.load(song)
        post = [i for i, o in enumerate(live.layout["outputs"]) if o["kind"] == "post"]

        def play(values):
            if values is not None:
                live.load_lanes(values)
            return live.process([x], 0, len(x), post)[0]

        fails(self, lambda: self.assertTrue(np.array_equal(play(None), export), "no stored values"))
        live.call("paw_unload")
        live.load(song)
        self.assertTrue(np.array_equal(play(export_core.lanes()), export))
        # A jump starts the sound state afresh and keeps the values.
        again = live.process([x], S, S, post)[0]
        fresh = core_host.Core(wasm())
        fresh.load(song)
        fresh.load_lanes(export_core.lanes())
        self.assertTrue(np.array_equal(again, fresh.process([x], S, S, post)[0]))

    def test_bad_input_gives_finite_output_that_falls_silent(self):
        x = np.zeros((3 * S, 2), dtype=np.float32)
        x[:480] = (1.0, -1.0)
        x[480:960] = 0.5
        x[960:1440] = 1e-40
        x[1440] = (np.nan, np.inf)
        x[1441:2400] = 0.9
        for extra in ({}, {"character": "warm"}, {"character": "punch"}, {"mode": "up"}, {"detect": "rms"}):
            y = run(one(comp(**{**self.EVERYTHING, **extra})), {"T": x})["T"]
            self.assertTrue(np.isfinite(y).all(), extra)
            self.assertFalse(y[2 * S :].any(), extra)

    def test_a_fast_sweep_adds_no_click(self):
        x = sine(S, 220, -6.0)

        def check(control, a, b, seconds):
            def render(points):
                song = one(comp(auto_level=False, threshold_db=-30.0, ratio=4.0, attack_ms=5.0))
                song["tracks"]["T"]["automation"] = {"fx": [{"tool": "c", "param": control, "points": points}]}
                return run(song, {"T": x})["T"][:, 0]

            start = 0.25
            moving = render([[start, a], [start + seconds / 2, b]])
            step = lambda y: float(np.abs(np.diff(y)).max())
            allowed = max(step(render([[0, a]])), step(render([[0, b]]))) + 0.001
            assert step(moving) <= allowed, f"{control}: a step of {step(moving):.4f}, the sound itself needs {allowed:.4f}"

        for control, a, b in (("threshold_db", -40.0, -6.0), ("ratio", 1.0, 50.0), ("makeup_db", -12.0, 6.0), ("amount", 0.0, 200.0)):
            check(control, a, b, 0.05)
        # An instant jump with no smoothing at all would be heard.
        def jump():
            y = sine(S, 220, -6.0)[:, 0].copy()
            y[S // 2 + 30 :] *= 0.25
            assert np.abs(np.diff(y)).max() <= np.abs(np.diff(x[:, 0])).max() + 0.001

        fails(self, jump)


if __name__ == "__main__":
    unittest.main()
