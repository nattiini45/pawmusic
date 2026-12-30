"""paw:multiband through the real core: flat sum, bands that act alone, keys
per band, automatic level and load. Each check also runs against a planted fake
that must fail it."""
import sys
import time
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import butter, sosfilt

sys.path.insert(0, str(Path(__file__).resolve().parent))
from core_comp import S, burst, comp, core_host, db, drums, fails, gain_db, load, lin, lufs, meters, noise, one, run, sine, square, stereo, wasm


def band(ident, **params):
    return dict(id=ident, **params)


def multi(bands, key=None, link=None, ident="c", **fields):
    return comp("paw:multiband", key=key, link=link, ident=ident, bands=bands, **fields)


def flat_bands(n, **extra):
    return [band(f"b{i}", ratio=1.0, **extra) for i in range(n)]


def impulse_response(stage, n=16384, at=4000):
    x = np.zeros((n, 2), dtype=np.float32)
    x[at] = 0.5
    y = run(one(stage), {"T": x})["T"][:, 0]
    return x[:, 0], y


def check_flat(y, x, within=0.05):
    ratio = db(np.fft.rfft(y.astype(np.float64))) - db(np.fft.rfft(x.astype(np.float64)))
    hz = np.fft.rfftfreq(len(y), 1 / S)
    inside = (hz >= 20) & (hz <= 20000)
    worst = float(np.abs(ratio[inside]).max())
    assert worst <= within, f"not flat: {worst:.4f} dB at {hz[inside][np.argmax(np.abs(ratio[inside]))]:.0f} Hz"
    return worst


SPLITS = dict(split1_hz=90.0, split2_hz=400.0, split3_hz=1500.0, split4_hz=5000.0, split5_hz=12000.0)


class SumTests(unittest.TestCase):
    def test_the_bands_add_back_flat_when_nothing_is_compressed(self):
        worst = {}
        for phase in ("minimum", "linear"):
            for slope in ("12", "24", "48"):
                for count in (1, 2, 3, 6):
                    x, y = impulse_response(multi(flat_bands(count), phase=phase, slope=slope, **SPLITS))
                    worst[phase] = max(worst.get(phase, 0.0), check_flat(y, x))
        print(f"\n  flat sum: minimum phase within {worst['minimum']:.5f} dB, linear within {worst['linear']:.5f} dB", end="")

    def test_a_crude_split_and_a_lifted_band_fail_the_flat_check(self):
        x = np.zeros(16384)
        x[100] = 0.5
        low, high = (sosfilt(butter(2, 1000, kind, fs=S, output="sos"), x) for kind in ("low", "high"))
        fails(self, check_flat, low + high, x)
        x, y = impulse_response(multi([band("a", ratio=1.0), band("b", ratio=1.0, makeup_db=0.2, level="off")], split1_hz=1000.0))
        fails(self, check_flat, y, x)

    def test_linear_phase_returns_the_input_to_the_sample(self):
        x = noise(S, -6.0)
        for count in (1, 3, 6):
            core = core_host.Core(wasm())
            y = run(one(multi(flat_bands(count), phase="linear", slope="48", **SPLITS)), {"T": x}, core=core)["T"]
            self.assertEqual(core.layout["latency"], 2175 + 96)
            self.assertLess(float(np.abs(y - x).max()), 1e-6, count)

    def test_one_band_is_the_compressor_sample_for_sample(self):
        x = drums(2 * S)
        settings = dict(threshold_db=-28.0, ratio=4.0, knee_db=3.0, attack_ms=5.0, release_ms=80.0, hold_ms=10.0,
                        second=True, second_threshold_db=-20.0, character="punch", key_hp_hz=80.0, amount=80.0)

        def check(other):
            a = run(one(comp(auto_level=False, **settings)), {"T": x})["T"]
            b = run(one(multi([band("a", level="off", **{**settings, **other})])), {"T": x})["T"]
            assert np.array_equal(a, b), "the band differs from the compressor"

        check({})
        fails(self, check, {"ratio": 4.2})

    def test_every_compressor_control_exists_per_band(self):
        table = {t["kind"]: t for t in core_host.Core(wasm()).describe()["tools"]}
        single = {c["name"] for c in table["paw:comp"]["controls"]}
        per_band = {c["name"] for c in table["paw:multiband"]["groups"][0]["controls"]}
        # Lookahead and listening belong to the whole tool.
        self.assertEqual(single - per_band, {"lookahead_ms", "long_lookahead", "listen"})


def level_of(x, hz, a, b):
    """Level of one frequency between two samples."""
    t = np.arange(a, b)
    w = np.hanning(b - a)
    return float(db(2 * np.abs(np.sum(x[a:b, 0] * w * np.exp(-2j * np.pi * hz * t / S))) / w.sum()))


def change(y, x, hz, a, b):
    return level_of(y, hz, a, b) - level_of(x, hz, a, b)


THREE = dict(split1_hz=300.0, split2_hz=2000.0)


def three(low=None, mid=None, high=None):
    quiet = dict(ratio=1.0)
    return [band("low", **(low or quiet)), band("mid", **(mid or quiet)), band("high", **(high or quiet))]


HARD = dict(threshold_db=-30.0, ratio=10.0, knee_db=0.0, attack_ms=5.0, release_ms=200.0, level="off")


class BandTests(unittest.TestCase):
    def test_a_bass_burst_does_not_lower_the_highs(self):
        x = burst(2 * S, on=S // 2, off=3 * S // 2) * 0
        x += sine(2 * S, 6000, -30.0)
        x[S // 2 : 3 * S // 2] += sine(S, 60, -6.0)

        def check(stage):
            y = run(one(stage), {"T": x})["T"]
            low = change(y, x, 60, S, 3 * S // 2 - 100)
            high = change(y, x, 6000, S, 3 * S // 2 - 100)
            assert low < -12 and abs(high) < 0.1, f"bass {low:.2f} dB, highs {high:.2f} dB"
            return low, high

        for phase in ("minimum", "linear"):
            low, high = check(multi(three(low=HARD), phase=phase, **THREE))
        print(f"\n  bass burst: bass {low:.1f} dB, highs {high:.3f} dB", end="")
        fails(self, check, comp(auto_level=False, threshold_db=-30.0, ratio=10.0, knee_db=0.0))

    def test_threshold_and_ratio_hold_inside_a_band(self):
        levels = np.array([-12.0, -2.0])

        def check(shown, set_to):
            got = []
            for level in levels:
                x = sine(S, 1000, level)
                y = run(one(multi(three(mid={**HARD, "threshold_db": -20.0, "ratio": set_to}), split1_hz=60.0, split2_hz=14000.0)), {"T": x})["T"]
                got.append(db(y[S // 2 : -100, 0]).max())
            ratio = (levels[1] - levels[0]) / (got[1] - got[0])
            assert abs(ratio - shown) / shown <= 0.02, f"ratio {ratio:.3f}, shown {shown}"

        check(4.0, 4.0)
        fails(self, check, 4.0, 4.4)

    def test_solo_and_bypass(self):
        x = sine(S, 80, -12.0) + sine(S, 5000, -12.0)
        solo = run(one(multi(three(low=dict(ratio=1.0, solo=True)), **THREE)), {"T": x})["T"]
        self.assertGreater(change(solo, x, 80, S // 2, S - 100), -0.1)
        self.assertLess(change(solo, x, 5000, S // 2, S - 100), -40)
        hard = run(one(multi(three(low=HARD, high=HARD), **THREE)), {"T": x})["T"]
        passed = run(one(multi(three(low=HARD, high={**HARD, "bypass": True}), **THREE)), {"T": x})["T"]
        self.assertLess(change(hard, x, 5000, S // 2, S - 100), -10)
        self.assertLess(abs(change(passed, x, 5000, S // 2, S - 100)), 0.1)
        self.assertLess(change(passed, x, 80, S // 2, S - 100), -10)

    def test_a_band_can_change_only_the_sides(self):
        x = sine(S, 1000, -12.0)
        x[:, 1] *= 0.25
        mid, side = (x[:, 0] + x[:, 1]) / 2, (x[:, 0] - x[:, 1]) / 2

        def check(scope):
            y = run(one(multi([band("a", scope=scope, **HARD)])), {"T": x})["T"]
            m, s = (y[:, 0] + y[:, 1]) / 2, (y[:, 0] - y[:, 1]) / 2
            assert np.abs(m - mid)[S // 2 :].max() < 1e-6 and np.abs(s)[S // 2 :].max() < 0.7 * np.abs(side).max(), "the middle moved"

        check("side")
        fails(self, check, "stereo")

    def test_each_bands_key_can_be_heard(self):
        kick, bass = kick_and_bass()

        def check(hear):
            bands = [band("low", key={"track": "Kick"}, listen_key=hear), band("high")]
            y = run(one(multi(bands, split1_hz=400.0), "Kick"), {"T": bass, "Kick": kick})["T"]
            span = (S // 4 + S // 2 + 1200, S // 4 + S // 2 + S // 8 - 200)
            assert abs(level_of(y, 50, *span) - level_of(kick, 50, *span)) < 0.1 and level_of(y, 3000, *span) < -60, "not the band's key"

        check(True)
        fails(self, check, False)

    def test_no_bands_passes_the_sound_on_in_time(self):
        x = noise(S, -6.0)
        self.assertTrue(np.array_equal(run(one(multi([])), {"T": x})["T"], x))

    def test_bands_move_together_when_linked(self):
        x = sine(S, 80, -6.0) + sine(S, 5000, -40.0)
        for amount, limit in ((0.0, 0.1), (100.0, None)):
            off = dict(ratio=1.0, level="off")
            y = run(one(multi(three(low=HARD, mid=off, high=off), link_pct=amount, **THREE)), {"T": x})["T"]
            high = change(y, x, 5000, S // 2, S - 100)
            if limit:
                self.assertLess(abs(high), limit)
            else:
                self.assertAlmostEqual(high, change(y, x, 80, S // 2, S - 100), delta=0.3)


def kick_and_bass(n=2 * S):
    """A generated kick: a 50 Hz thump with a bright click, and a steady bass
    with a low note and an upper one."""
    kick = np.zeros((n, 2), dtype=np.float32)
    for at in range(S // 4, n - S // 4, S // 2):
        span = S // 8
        kick[at : at + span] = sine(span, 50, -6.0) + sine(span, 5000, -8.0)
    bass = sine(n, 80, -14.0) + sine(n, 3000, -20.0)
    return kick, bass


def during_and_between(y, x, hz):
    """Change of one frequency while the second kick sounds and before it."""
    at = S // 4 + S // 2
    return change(y, x, hz, at + 1200, at + S // 8 - 200), change(y, x, hz, at - S // 8, at - 200)


class KeyTests(unittest.TestCase):
    KICK = dict(threshold_db=-30.0, ratio=8.0, knee_db=0.0, attack_ms=2.0, release_ms=40.0)

    def test_only_the_kicks_lows_lower_only_the_basses_lows(self):
        kick, bass = kick_and_bass()

        def check(stage, phase="minimum"):
            y = run(one(stage, "Kick"), {"T": bass, "Kick": kick})["T"]
            low, between = during_and_between(y, bass, 80)
            high, _ = during_and_between(y, bass, 3000)
            assert low < -8 and abs(high) < 0.3 and abs(between) < 0.5, f"lows {low:.2f}, highs {high:.2f}, between hits {between:.2f} dB"
            return low, high, between

        for phase in ("minimum", "linear"):
            bands = [band("low", key={"track": "Kick"}, **self.KICK), band("high", ratio=1.0)]
            low, high, between = check(multi(bands, split1_hz=400.0, phase=phase))
            print(f"\n  kick lows on bass lows ({phase}): {low:.1f} dB, highs {high:.3f} dB, between hits {between:.3f} dB", end="")
        fails(self, check, comp(key={"track": "Kick"}, **self.KICK))

    def test_one_key_on_the_tool_reaches_each_band_in_its_own_range(self):
        kick, bass = kick_and_bass()

        def check(stage):
            only_low = kick.copy()
            only_low[:] = sosfilt(butter(8, 200, "low", fs=S, output="sos"), only_low, axis=0)
            y = run(one(stage, "Kick"), {"T": bass, "Kick": only_low})["T"]
            low, _ = during_and_between(y, bass, 80)
            high, _ = during_and_between(y, bass, 3000)
            assert low < -8 and abs(high) < 0.3, f"lows {low:.2f}, highs {high:.2f} dB"

        both = [band("low", **self.KICK), band("high", **self.KICK)]
        check(multi(both, key={"track": "Kick"}, split1_hz=400.0))
        full = [band("low", key_range="full", **self.KICK), band("high", key_range="full", **self.KICK)]
        fails(self, check, multi(full, key={"track": "Kick"}, split1_hz=400.0))

    def test_a_full_range_key_is_matched_to_the_sample_in_both_phases(self):
        target = square(np.full(S, -12.0))
        on = 12345

        def check(phase, shift):
            key = burst(on=on + shift, off=on + 9000 + shift)
            bands = [band("a", key_range="full", **{**self.KICK, "attack_ms": 0.05})]
            y = run(one(multi(bands, key={"track": "K"}, phase=phase), "K"), {"T": target, "K": key})["T"]
            lowered = np.nonzero(gain_db(y, target) < -0.01)[0]
            assert lowered.size and lowered[0] == on, f"first lowered sample {lowered[:1]}, key starts at {on}"

        for phase in ("minimum", "linear"):
            check(phase, 0)
            fails(self, check, phase, 1)

    def test_a_band_that_listens_elsewhere_has_no_auto_level(self):
        kick, bass = kick_and_bass()

        def check(level):
            bands = [band("low", key={"track": "Kick"}, level=level, **self.KICK), band("high", ratio=1.0)]
            y = run(one(multi(bands, split1_hz=400.0), "Kick"), {"T": bass, "Kick": kick})["T"]
            _, between = during_and_between(y, bass, 80)
            assert abs(between) < 0.5, f"between hits the bass moved {between:.2f} dB"

        check("auto")
        fails(self, check, "on")

    def test_a_linked_group_shares_one_detector_per_band(self):
        low, high = sine(S, 80, -6.0), sine(S, 5000, -30.0)

        def check(link):
            stage = lambda: multi(three(low=HARD, high=HARD), link=link, auto_level=False, **THREE)
            song = {"bpm": 120, "tracks": {"A": {"fx": [stage()]}, "B": {"fx": [stage()]}}}
            out = run(song, {"A": low, "B": high + 0.1 * low})
            a = change(out["A"], low, 80, S // 2, S - 100)
            b = change(out["B"], high + 0.1 * low, 80, S // 2, S - 100)
            h = change(out["B"], high + 0.1 * low, 5000, S // 2, S - 100)
            assert a < -10 and abs(b - a) < 0.3 and abs(h) < 0.3, f"lows {a:.2f} and {b:.2f} dB, highs {h:.2f} dB"

        check("bass")
        fails(self, check, None)


class AutomaticTests(unittest.TestCase):
    BANDS = three(*[dict(threshold_db=-36.0, ratio=4.0)] * 3)

    def test_each_band_keeps_its_own_loudness(self):
        x = drums(6 * S)

        def check(level):
            bands = [{**b, "level": level} for b in self.BANDS]
            core = core_host.Core(wasm())
            y = run(one(multi(bands, **THREE)), {"T": x}, core=core)["T"]
            error = lufs(y[S : 5 * S]) - lufs(x[S : 5 * S])
            assert abs(error) <= 0.5, f"loudness moved {error:.2f} LU"
            return error, meters(core)

        error, m = check("auto")
        print(f"\n  three bands with auto level: {error:.2f} LU, corrections {m['auto_db_1']:.1f} / {m['auto_db_2']:.1f} / {m['auto_db_3']:.1f} dB", end="")
        fails(self, check, "off")



def tones(n, *hz, level=-12.0):
    return sum(sine(n, f, level) for f in hz)


def split_bands():
    """Two bands that sound different, so where the split sits can be heard."""
    return [band("low", ratio=1.0, makeup_db=-6.0, level="off"), band("high", ratio=1.0, level="off")]


class SplitTests(unittest.TestCase):
    def test_automatic_splits_go_to_the_quiet_place(self):
        x = tones(3 * S, 90, 130, 180) + tones(3 * S, 2500, 3500, 5000)

        def check(auto):
            core = core_host.Core(wasm())
            run(one(multi(flat_bands(2), auto_split=auto)), {"T": x}, core=core)
            hz = meters(core)["split1_hz"]
            assert 300 < hz < 2000, f"split at {hz:.0f} Hz"
            return hz

        print(f"\n  automatic split between 180 and 2500 Hz: {check(True):.0f} Hz", end="")
        fails(self, check, False)

    def test_automatic_splits_come_from_the_whole_song_and_stay_put(self):
        """The song changes halfway, yet one split serves it all: the output is
        that of the same split set by hand, from the first sample on."""
        x = np.concatenate([tones(3 * S, 90, 2500, 5000), tones(3 * S, 90, 250, 5000)])
        core = core_host.Core(wasm())
        quiet = dict(auto_level=False)
        y = run(one(multi(split_bands(), auto_split=True, **quiet)), {"T": x}, core=core)["T"]
        hz = meters(core)["split1_hz"]

        def check(at):
            by_hand = run(one(multi(split_bands(), split1_hz=at, **quiet)), {"T": x})["T"]
            assert np.array_equal(y, by_hand), f"not the split {at:.0f} Hz held all song"

        check(hz)
        fails(self, check, hz * 1.05)
        first = run(one(multi(split_bands(), auto_split=True, **quiet)), {"T": x[: 3 * S]}, core=(part := core_host.Core(wasm())))
        del first
        self.assertNotEqual(meters(part)["split1_hz"], hz, "the second half did not count")

    def test_the_bands_are_measured_again_under_the_placed_splits(self):
        """The first pass splits where the song was saved; the levels that play must come from the placed splits."""
        x = tones(3 * S, 90, 130, 180) + 0.1 * tones(3 * S, 2500, 3500, 5000)
        bands = [band("low", threshold_db=-24.0, ratio=4.0), band("high", ratio=1.0)]
        core = core_host.Core(wasm())
        # Saved at 150 Hz, which cuts through the low notes; the placed split does not.
        placed = run(one(multi(bands, auto_split=True, split1_hz=150.0)), {"T": x}, core=core)["T"]
        hz = meters(core)["split1_hz"]
        by_hand = run(one(multi(bands, split1_hz=hz)), {"T": x})["T"]

        def check(y):
            worst = float(np.abs(y[S:] - by_hand[S:]).max())
            assert worst < 1e-3, f"{worst:.4f} from the levels of the split held at {hz:.0f} Hz"

        check(placed)
        fails(self, check, placed * 1.01)

    def test_splits_that_arrive_while_playing_are_handed_over_a_few_partitions_later(self):
        """Live gets the stored values mid-song. Linear phase then builds the new
        filters a piece at a time and plays on with the old ones, so no block
        carries the whole build, and afterwards the sound is that of playing
        with the values from the start."""
        x = (tones(3 * S, 90, 130, 180) + tones(3 * S, 2500, 3500, 5000)).astype(np.float32)
        x = np.stack([x, x], axis=1) if x.ndim == 1 else x
        song = one(multi(split_bands(), phase="linear", auto_split=True, auto_level=False))
        export_core = core_host.Core(wasm())
        run(song, {"T": x}, core=export_core)
        lanes = export_core.lanes()
        arrival, blocks = 100, len(x) // 128

        def play(at):
            """The track's output block by block, the values arriving before block `at`."""
            core = core_host.Core(wasm())
            core.load(song)
            core.call("paw_seek", 0.0)
            source = core._view(core.call("paw_input", 0))
            post = next(i for i, o in enumerate(core.layout["outputs"]) if o["kind"] == "post")
            out = core._view(core.call("paw_output", post))
            heard = []
            for b in range(blocks):
                if b == at:
                    core.load_lanes(lanes)
                source[:] = x[b * 128 : b * 128 + 128].T
                core.call("paw_run")
                heard.append(out.copy())
            return np.array(heard)

        without, there, arriving = play(None), play(0), play(arrival)

        def check(y):
            assert np.array_equal(y[: arrival + 8], without[: arrival + 8]), "the splits moved at once"
            assert np.array_equal(y[arrival + 200 :], there[arrival + 200 :]), "the new splits never took over"

        check(arriving)
        fails(self, check, there)
        fails(self, check, without)

    def test_linear_phase_splits_the_first_sample_played_like_any_other(self):
        """The filters leave out the stretch after a start that is never heard.
        The same sound behind a second of silence has no such stretch ahead of
        it, so both must come out alike."""
        x = tones(S, 90, 2500, 5000).astype(np.float32)
        song = one(multi([band("low", ratio=1.0, solo=True), band("high", ratio=1.0)], phase="linear", auto_level=False, split1_hz=400.0))
        at_start = run(song, {"T": x})["T"]
        later = run(song, {"T": np.concatenate([np.zeros_like(x), x])})["T"][S:]

        def check(y):
            assert np.array_equal(y[:8192], later[:8192]), f"the start differs by {np.abs(y[:8192] - later[:8192]).max():.4f}"

        check(at_start)
        fails(self, check, np.roll(at_start, 1, axis=0))

    def test_linked_tools_that_listen_to_the_group_share_their_splits(self):
        a, b = tones(3 * S, 90, 130, 5000), tones(3 * S, 90, 700, 900)

        def check(source):
            stage = lambda: multi(flat_bands(2), link="g", auto_split=True, split_from=source)
            song = {"bpm": 120, "tracks": {"A": {"fx": [stage()]}, "B": {"fx": [stage()]}}}
            core = core_host.Core(wasm())
            run(song, {"A": a, "B": b}, core=core)
            found = [meters(core, "c", t)["split1_hz"] for t in ("A", "B")]
            assert found[0] == found[1], f"splits at {found[0]:.0f} and {found[1]:.0f} Hz"
            return found[0]

        print(f"\n  linked split: {check('key'):.0f} Hz on both", end="")
        fails(self, check, "input")


class RuleTests(unittest.TestCase):
    def stage(self, phase, **fields):
        bands = three(*[dict(threshold_db=-30.0, ratio=4.0, auto_release=True, follow_input=True, second=True)] * 3)
        return multi(bands, phase=phase, lookahead_ms=1.0, auto_level=True, **THREE, **fields)

    def test_bypass_and_delay(self):
        x = noise(S, -6.0)
        for phase in ("minimum", "linear"):
            self.assertTrue(np.array_equal(run(one(self.stage(phase, bypass=True)), {"T": x})["T"], x), phase)
        x, y = impulse_response(multi(flat_bands(3), phase="linear", **THREE))
        self.assertEqual(int(np.argmax(np.abs(y))), int(np.argmax(np.abs(x))))

    def test_live_equals_the_export_with_the_automatic_values(self):
        x = drums(3 * S)
        for phase, auto_split in (("minimum", False), ("linear", False), ("minimum", True), ("linear", True)):
            song = one(self.stage(phase, auto_split=auto_split))
            export_core = core_host.Core(wasm())
            export = run(song, {"T": x}, core=export_core)["T"]
            live = core_host.Core(wasm())
            live.load(song)
            post = [i for i, o in enumerate(live.layout["outputs"]) if o["kind"] == "post"]
            fails(self, lambda: self.assertTrue(np.array_equal(live.process([x], 0, len(x), post)[0], export)))
            live.call("paw_unload")
            live.load(song)
            live.load_lanes(export_core.lanes())
            self.assertTrue(np.array_equal(live.process([x], 0, len(x), post)[0], export), phase)
            jumped = live.process([x], S, S, post)[0]
            fresh = core_host.Core(wasm())
            fresh.load(song)
            fresh.load_lanes(export_core.lanes())
            self.assertTrue(np.array_equal(jumped, fresh.process([x], S, S, post)[0]), phase)

    def test_a_skipped_silence_sounds_like_a_worked_through_one(self):
        """The tools leave out the work once nothing is left of earlier sound. A
        gap of numbers too small to hear, but not zero, is worked through, and
        what follows both gaps must be the same sample for sample."""
        part = drums(S)
        tiny = np.full((7 * S, 2), 1e-30, dtype=np.float32)
        worked = np.concatenate([part, tiny, part])
        skipped = np.concatenate([part, np.zeros_like(tiny), part])
        stages = {
            "comp": comp(threshold_db=-30.0, ratio=4.0, release_ms=40.0, lookahead_ms=1.0, follow_input=True, auto_level=True),
            "comp, automatic times": comp(threshold_db=-30.0, ratio=4.0, auto_attack=True, auto_release=True, detect="rms"),
            "minimum phase": self.stage("minimum"),
            "linear phase": self.stage("linear"),
        }
        after = 8 * S - 4096  # linear phase rings ahead of a sound
        for name, stage in stages.items():
            a = run(one(stage), {"T": worked})["T"]
            b = run(one(stage), {"T": skipped})["T"]
            self.assertTrue(np.array_equal(a[after:], b[after:]), name)
            self.assertTrue(np.array_equal(a[:S], b[:S]), name)
            self.assertLess(float(np.abs(b[2 * S : after]).max()), 1e-9, name)
            self.assertGreater(float(np.abs(b[after:]).max()), 0.05, name)

    def test_bad_input_gives_finite_output_that_falls_silent(self):
        x = np.zeros((3 * S, 2), dtype=np.float32)
        x[:480] = (1.0, -1.0)
        x[960:1440] = 1e-40
        x[1440] = (np.nan, np.inf)
        x[1441:2400] = 0.9
        for phase in ("minimum", "linear"):
            y = run(one(self.stage(phase)), {"T": x})["T"]
            self.assertTrue(np.isfinite(y).all(), phase)
            self.assertLess(float(np.abs(y[2 * S :]).max()), 1e-9, phase)

    def test_a_fast_sweep_of_a_split_or_a_band_adds_no_click(self):
        x = sine(S, 220, -6.0)

        def step(phase, param, points):
            # A split is swept with the bands at rest, so only the split moves.
            bands = three() if param.startswith("split") else three(low=HARD, mid=HARD)
            song = one(multi(bands, phase=phase, auto_level=False, **THREE))
            song["tracks"]["T"]["automation"] = {"fx": [{"tool": "c", "param": param, "points": points}]}
            y = run(song, {"T": x})["T"][:, 0]
            return float(np.abs(np.diff(y[2400:])).max())

        for phase in ("minimum", "linear"):
            for param, a, b in (("split1_hz", 100.0, 800.0), ("bands.low.threshold_db", -40.0, -6.0), ("bands.low.makeup_db", -12.0, 6.0)):
                moving = step(phase, param, [[0.25, a], [0.275, b]])
                allowed = max(step(phase, param, [[0, a]]), step(phase, param, [[0, b]])) * 1.05 + 0.001
                self.assertLessEqual(moving, allowed, f"{phase} {param}")


def song_of_24(phase="minimum", bands=3, per_band=False):
    """Track T00 lowers all others and each also lowers the next, every band
    from its own range of the sources. `per_band` gives each band its own copy of
    the key instead of one key on the tool, the dearest way to say the same."""
    tracks = {"T00": {}}
    for i in range(1, 24):
        key = {"from": [{"track": "T00"}] + ([{"track": f"T{i - 1:02d}"}] if i > 1 else [])}
        names = ["low", "mid", "high"][:bands]
        extra = {"key": key} if per_band else {}
        params = [band(n, threshold_db=-30.0, ratio=3.0, **extra) for n in names]
        tracks[f"T{i:02d}"] = {"fx": [multi(params, key=None if per_band else key, phase=phase, **THREE)]}
    return {"bpm": 120, "tracks": tracks}


class ScaleTests(unittest.TestCase):
    def test_a_24_track_song_keyed_per_band(self):
        inputs = {f"T{i:02d}": noise(S // 2, -18.0, i) for i in range(24)}
        inputs["T00"] = burst(S // 2, -3.0, 4000, 20000)
        core = core_host.Core(wasm())
        out = run(song_of_24(), inputs, core=core)
        self.assertEqual(core.errors(), [])
        for i in (1, 12, 23):
            name = f"T{i:02d}"
            lowered = lufs(out[name][6000:18000]) - lufs(inputs[name][6000:18000])
            self.assertLess(lowered, -3.0, name)
        # Both ways of saying it give the same samples.
        own = run(song_of_24(per_band=True), inputs)
        self.assertLess(max(float(np.abs(own[n] - out[n]).max()) for n in inputs), 2e-3)
        for label, song in (("minimum phase", song_of_24()), ("minimum phase, a key per band", song_of_24(per_band=True)),
                            ("linear phase", song_of_24("linear")), ("one band", song_of_24(bands=1))):
            print("\n  24 tracks, source and chain, %s: %.1f %% of a block on average, %.1f %% at the 99th percentile" % (label, *load(song)), end="")


if __name__ == "__main__":
    unittest.main()
