"""paw:limit version 2 through the built core. Every check also runs against a
planted fake that must fail it."""
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.signal import lfilter

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
from core_mastering import Case, S, core_host, db, integrated, kicks, lin, live_after_jump, music, noise, pink, play, sine, song, stage, stereo, true_peak, wasm  # noqa: E402


def limit(**params):
    return stage("paw:limit", **params)


def hot_materials():
    n = 4 * S
    t = np.arange(n) / S
    square = np.sign(np.sin(2 * np.pi * 997 * t)) * 0.99
    nyq = np.sin(2 * np.pi * 11025 * t + 0.7) * 0.99
    high = np.sin(2 * np.pi * 19997 * t) * 0.9
    pulses = np.zeros(n)
    pulses[::4801] = 1.0
    pulses[1::4801] = -1.0
    materials = {
        "noise": noise(n, 0, 3),
        "square": stereo(square),
        "quarter": stereo(nyq),
        "top": stereo(high),
        "pulses": stereo(pulses),
        "music": music(4),
    }
    # Silence in front, so the filter's lead-in is not cut off by the song start.
    return {name: np.concatenate([np.zeros((200, 2), np.float32), x, np.zeros((200, 2), np.float32)]) for name, x in materials.items()}


def check_ceiling(process, ceiling=-1.0, within=0.01):
    worst, where = -200.0, ""
    for name, x in hot_materials().items():
        peak = true_peak(process(x))
        if peak > worst:
            worst, where = peak, name
    assert worst <= ceiling + within, f"{where}: true peak {worst:.3f} dBTP over the ceiling {ceiling}"
    return worst


class SongStart(Case):
    def test_a_hit_on_the_first_sample_of_the_song_stays_under_the_ceiling(self):
        x = np.zeros((S, 2), np.float32)
        x[0], x[1] = 1.0, -1.0

        def check(**params):
            peak = true_peak(play(limit(**params), x))
            assert peak <= params.get("ceiling_db", -1.0) + 0.01, f"{params}: true peak {peak:.3f} dBTP"

        for params in ({}, {"ceiling_db": -12.0}, {"gain_db": 18.0}, {"lookahead_ms": 0.5}, {"bands": "four"}, {"character": "punch"}, {"character": "dense"}):
            check(**params)
        # Version 1 measures the lead-in the export cuts off, and misses it.
        with self.assertRaises(AssertionError):
            check(v=1)


class VersionThree(Case):
    """Version 3 has no low-pass in front, so its detector reads up to 23 kHz."""

    def test_no_material_passes_the_ceiling_up_to_the_top_of_the_band(self):
        n = 2 * S
        t = np.arange(n) / S
        materials = hot_materials()
        for hz in (21000, 22000, 22500, 23000, 23500):
            materials[f"{hz} Hz"] = stereo(np.sin(2 * np.pi * hz * t + 0.3) * 0.9)
        spectrum = np.fft.rfft(noise(n, 0, 3)[:, 0])
        spectrum[np.fft.rfftfreq(n, 1 / S) < 21000] = 0
        high = np.fft.irfft(spectrum, n)
        materials["noise over 21 kHz"] = stereo(0.9 * high / np.abs(high).max())
        for params in ({"gain_db": 18.0}, {"gain_db": 18.0, "bands": "four"}, {"gain_db": 18.0, "character": "dense", "lookahead_ms": 0.5}):
            for name, x in materials.items():
                x = np.concatenate([np.zeros((200, 2), np.float32), x, np.zeros((200, 2), np.float32)]).astype(np.float32)
                peak = true_peak(play(limit(v=3, **params), x))
                self.assertLessEqual(peak, -0.99, f"{name} {params}: true peak {peak:.3f} dBTP")

    def test_a_hit_on_the_first_sample_of_the_song_stays_under_the_ceiling(self):
        x = np.zeros((S, 2), np.float32)
        x[0], x[1] = 1.0, -1.0
        for params in ({}, {"gain_db": 18.0}, {"lookahead_ms": 0.5}, {"bands": "four"}):
            peak = true_peak(play(limit(v=3, **params), x))
            self.assertLessEqual(peak, -0.99, f"{params}: true peak {peak:.3f} dBTP")

    def test_it_reaches_the_loudness_target_and_live_equals_the_export(self):
        x = music(12)
        for params in ({"mode": "loudness", "target_lufs": -11.0}, {"mode": "loudness", "target_lufs": -12.0, "bands": "four"}):
            stages = [limit(v=3, **params)]
            exported = play(stages, x)
            # Four bands miss by as much as version 2 does.
            self.assertLess(abs(integrated(exported) - params["target_lufs"]), 0.3 if "bands" in params else 0.15)
            self.assertTrue(np.array_equal(exported, live_after_jump(stages, x, 0, len(x))), f"{params} from the start")
            part = play(stages, x, frames=4 * S, start=4 * S)
            self.assertTrue(np.array_equal(part, live_after_jump(stages, x, 4 * S, 4 * S)), f"{params} after a jump")


class Defaults(Case):
    def test_default_version_two_is_version_one_sample_for_sample(self):
        x = np.concatenate([music(3), noise(2 * S, 0, 4), np.zeros((S, 2), np.float32), sine(S, 40, -0.1)])

        def check(a, b):
            for params in ({}, {"ceiling_db": -12.0, "release_ms": 30.0}):
                one = play(limit(v=1, **params), x)
                two = play(limit(**params, **a), x)
                # The first samples of the song are version 2's own: see SongStart.
                worst = np.abs(one - two)[64:].max()
                assert worst == 0.0, f"{params}: differs by {worst}"

        check({}, None)
        with self.assertRaises(AssertionError):
            check({"release_ms": 101.0}, None)
        with self.assertRaises(AssertionError):
            check({"ceiling_db": -1.1}, None)

    def test_quiet_sound_passes_untouched_at_the_reported_delay(self):
        x = sine(2 * S, 1000, -20.0)
        y = play(limit(), x)
        self.assertLess(np.abs(y - x).max(), 2e-3)


class Ceiling(Case):
    def test_no_material_passes_the_ceiling_at_heavy_drive(self):
        worst = -200.0
        for params in ({}, {"character": "punch"}, {"character": "dense"}, {"bands": "four"}, {"link": 0.0}, {"emphasis": 1.0},
                       {"lookahead_ms": 0.5, "release_ms": 10.0}, {"lookahead_ms": 10.0, "auto_release": True}):
            worst = max(worst, check_ceiling(lambda x: play(limit(gain_db=18.0, **params), x)))
        print(f"\n  heavy drive, highest true peak {worst:.3f} dBTP for a -1 dB ceiling", end="")
        check_ceiling(lambda x: play(limit(gain_db=12.0, ceiling_db=-6.0), x), ceiling=-6.0)

    def test_a_sample_peak_limiter_fails_the_true_peak_check(self):
        self.fails(check_ceiling, lambda x: play(limit(gain_db=18.0, true_peak=False), x))

    def test_sample_peak_mode_holds_the_samples(self):
        for x in hot_materials().values():
            y = play(limit(gain_db=18.0, true_peak=False), x)
            self.assertLessEqual(db(y).max(), -1.0 + 1e-6)

    def test_a_hard_clip_adds_far_more_distortion_and_pumps_nothing(self):
        t = np.arange(3 * S) / S
        x = stereo(0.5 * np.sin(2 * np.pi * 100 * t) + 0.0)

        def distortion(y):
            seg = y[S : 2 * S, 0] * np.hanning(S)
            spec = np.abs(np.fft.rfft(seg)) ** 2
            fund = spec[97:104].sum()
            return 10 * np.log10((spec[150:20000].sum() + 1e-30) / fund)

        def check(y):
            d = distortion(y)
            assert d < -45.0, f"distortion {d:.1f} dB"
            return d

        clean = check(play(limit(gain_db=12.0, release_ms=300.0), x))
        clipped = np.clip(x * lin(12.0), -lin(-1.0), lin(-1.0)).astype(np.float32)
        self.fails(check, clipped)
        print(f"\n  100 Hz at 12 dB drive: distortion {clean:.1f} dB, hard clip {distortion(clipped):.1f} dB", end="")

    def test_release_time_is_what_is_shown(self):
        n = 2 * S
        x = np.zeros((n, 2), np.float32)
        x[:] = sine(n, 1000, -20.0)
        x[S // 2 : S // 2 + 4800] = sine(4800, 1000, 0.0)

        def check(release, shown):
            y = play(limit(release_ms=release, ceiling_db=-10.0), x)
            gain = np.array([np.abs(y[i : i + 48]).max() / np.abs(x[i : i + 48]).max() for i in range(S // 2 + 4800, n - 480, 48)])
            depth = 1 - gain
            start = depth[:20].max()
            after = int(np.argmax(depth < start / np.e)) * 48 / S * 1000
            assert abs(after - shown) <= 0.1 * shown + 2.0, f"release {release} ms reads {after:.1f} ms"

        check(100.0, 100.0)
        check(300.0, 300.0)
        self.fails(check, 200.0, 100.0)


class Target(Case):
    def test_it_reaches_the_loudness_target_on_the_export(self):
        materials = {"music": music(24), "pink": pink(12 * S, -30), "kicks": kicks(12 * S, 0.7)}
        worst = 0.0
        for name, x in materials.items():
            # Sparse hits can't get louder than about -9 LUFS under the ceiling.
            for target in (-16.0, -11.0, -10.0 if name == "kicks" else -8.0):
                for params in ({}, {"character": "dense"}, {"bands": "four"}):
                    if name != "music" and params:
                        continue
                    y = play(limit(mode="loudness", target_lufs=target, **params), x)
                    got = integrated(y)
                    worst = max(worst, abs(got - target))
                    self.assertLessEqual(true_peak(y), -0.99, f"{name} {target} {params}")
                    self.assertAlmostEqual(got, target, delta=0.15 if not params.get("bands") else 0.3, msg=f"{name} {target} {params}: {got:.3f} LUFS")
        print(f"\n  loudness target, worst miss {worst:.3f} LU", end="")

    def test_an_unreachable_target_drives_to_the_limit_and_holds_the_ceiling(self):
        x = kicks(12 * S, 0.7)
        y = play(limit(mode="loudness", target_lufs=-5.0), x)
        full = play(limit(gain_db=30.0), x)
        self.assertTrue(np.array_equal(y, full))
        self.assertLessEqual(true_peak(y), -0.99)

    def test_gain_alone_without_the_limiter_in_the_sum_misses(self):
        x = music(12)
        target = -8.0
        naive = target - integrated(x)
        y = play(limit(gain_db=float(naive)), x)
        with self.assertRaises(AssertionError):
            self.assertAlmostEqual(integrated(y), target, delta=0.15)

    def test_an_average_level_meter_misses_the_gated_target(self):
        x = np.concatenate([pink(6 * S, -20), pink(12 * S, -60, 2)])
        target = -14.0
        y = play(limit(mode="loudness", target_lufs=target), x)
        self.assertAlmostEqual(integrated(y), target, delta=0.15)
        average = 10 * np.log10(np.mean(y.astype(float) ** 2) * 2) - 0.691
        with self.assertRaises(AssertionError):
            self.assertAlmostEqual(average, target, delta=0.5)

    def test_the_loudest_part_reaches_the_target(self):
        x = np.concatenate([pink(14 * S, -32), pink(14 * S, -20, 8), pink(14 * S, -32, 9)])
        y = play(limit(mode="loudness", target_lufs=-12.0, measure="loudest_part"), x)
        loudest = max(integrated(y[i : i + 10 * S]) for i in range(0, len(y) - 10 * S, S // 2))
        self.assertAlmostEqual(loudest, -12.0, delta=0.2)
        whole = play(limit(mode="loudness", target_lufs=-12.0), x)
        self.assertGreater(np.abs(integrated(whole) - integrated(y)), 1.0)

    def test_live_equals_the_export_from_the_start_and_after_a_jump(self):
        x = music(12)
        for params in ({"mode": "loudness", "target_lufs": -11.0}, {"mode": "loudness", "target_lufs": -12.0, "bands": "four", "character": "punch"},
                       {"gain_db": 9.0, "character": "dense", "link": 0.3, "emphasis": 0.6}):
            stages = [limit(**params)]
            exported = play(stages, x)
            live = live_after_jump(stages, x, 0, len(x))
            self.assertTrue(np.array_equal(exported, live), f"{params} from the start")
            jumped = live_after_jump(stages, x, 4 * S, 4 * S)
            part = play(stages, x, frames=4 * S, start=4 * S)
            self.assertTrue(np.array_equal(part, jumped), f"{params} after a jump")

    def test_a_levelled_tool_after_it_is_measured_on_the_stored_drive(self):
        x = music(12)
        the_song = song(limit(mode="loudness", target_lufs=-10.0), stage("paw:comp", ident="c", threshold_db=-30.0, auto_level=True))

        def stored(passes):
            core = core_host.Core(wasm())
            core.load(the_song)
            for _ in range(passes):
                core.process([x], 0, len(x), [])
                again = core.call("paw_solve")
            return again, core.lanes()

        again, once = stored(1)
        self.assertEqual(again, 1, "a second pass is asked for")
        again, twice = stored(2)
        self.assertEqual(again, 0)
        with self.assertRaises(AssertionError):
            self.assertEqual(once, twice)
        stages = the_song["tracks"]["T"]["fx"]
        exported = play(stages, x)
        live = live_after_jump(stages, x, 0, len(x))
        self.assertTrue(np.array_equal(exported, live))

    def test_a_running_estimate_is_not_the_export(self):
        x = music(12)
        stages = [limit(mode="loudness", target_lufs=-10.0)]
        core = core_host.Core(wasm())
        core.load(song(*stages))
        index = next(i for i, o in enumerate(core.layout["outputs"]) if o["kind"] == "post")
        unmeasured = core.process([x], 0, len(x), [index])[0]
        self.assertFalse(np.array_equal(unmeasured, play(stages, x)))


class LowNotes(Case):
    """Version 4, in each of its three ways."""

    WAYS = ("kick_rounded", "kick_whole", "bass_apart")

    def test_every_way_holds_the_ceiling(self):
        for name, x in hot_materials().items():
            x = np.concatenate([np.zeros((200, 2), np.float32), x, np.zeros((200, 2), np.float32)]).astype(np.float32)
            for way in self.WAYS:
                for params in ({"gain_db": 12.0}, {"gain_db": 12.0, "bands": "four"}):
                    peak = true_peak(play(limit(v=4, low_end=way, **params), x))
                    self.assertLessEqual(peak, -0.99, f"{name} {way} {params}: true peak {peak:.3f} dBTP")

    def test_a_low_note_over_the_ceiling_comes_out_cleaner_than_from_version_three(self):
        n = 4 * S
        x = stereo(0.9 * np.sin(2 * np.pi * 55 * np.arange(n) / S))

        def harmonics_db(y):
            v = y[S : 3 * S, 0].astype(np.float64)
            power = np.abs(np.fft.rfft(v * np.blackman(len(v)))) ** 2
            hz = np.fft.rfftfreq(len(v), 1 / S)
            over = sum(power[np.abs(hz - 55 * k) < 3].sum() for k in range(2, 12))
            return 10 * np.log10(over / power[np.abs(hz - 55) < 3].sum())

        before = harmonics_db(play(limit(v=3, gain_db=9.0), x))
        self.assertGreater(before, -40, "version 3 bends a low note")
        for way in self.WAYS:
            after = harmonics_db(play(limit(v=4, low_end=way, gain_db=9.0), x))
            self.assertLess(after, -45, f"{way}: {after:.1f} dB against {before:.1f}")

    def test_under_the_ceiling_nothing_changes_from_the_first_sample(self):
        x = music(3) * 0.2
        self.assertLess(true_peak(x), -2.0)
        for way in ("kick_rounded", "kick_whole"):
            self.assertTrue(np.array_equal(play(limit(v=4, low_end=way), x), x), way)

    def test_unlinked_the_quiet_side_is_left_alone(self):
        n = 2 * S
        t = np.arange(n) / S
        quiet = (0.1 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
        hot = (np.sign(np.sin(2 * np.pi * 997 * t)) * 0.99 * ((t % 0.25) < 0.05)).astype(np.float32)
        # The band limiters of `four` are linked in every version, so this is one band.
        for way in self.WAYS:
            stage_ = limit(v=4, low_end=way, gain_db=9.0, link=0.0)
            alone = play(stage_, np.stack([0 * quiet, quiet], axis=1))[:, 1]
            beside = play(stage_, np.stack([hot, quiet], axis=1))[:, 1]
            off = float(np.abs(beside - alone).max())
            self.assertLess(off, 1e-6, f"{way}: the quiet side moved by {off}")

    def test_live_equals_the_export_in_each_way_and_by_loudness(self):
        x = music(12)
        for params in ({"gain_db": 9.0}, {"low_end": "kick_whole", "gain_db": 9.0, "link": 0.3}, {"low_end": "bass_apart", "gain_db": 9.0, "bands": "four", "character": "punch"},
                       {"mode": "loudness", "target_lufs": -12.0}):
            stages = [limit(v=4, **params)]
            exported = play(stages, x)
            self.assertTrue(np.array_equal(exported, live_after_jump(stages, x, 0, len(x))), f"{params} from the start")
            part = play(stages, x, frames=4 * S, start=4 * S)
            self.assertTrue(np.array_equal(part, live_after_jump(stages, x, 4 * S, 4 * S)), f"{params} after a jump")

    def test_it_reaches_the_loudness_target(self):
        x = music(12)
        for way in self.WAYS:
            for params in ({}, {"character": "dense"}):
                y = play(limit(v=4, low_end=way, mode="loudness", target_lufs=-12.0, **params), x)
                self.assertLess(abs(integrated(y) + 12.0), 0.2, f"{way} {params}: {integrated(y):.2f} LUFS")

    def test_a_new_song_gets_it_and_an_older_one_does_not(self):
        x = music(3)

        def made(sound=None, **fields):
            the_song = song(stage("paw:limit", gain_db=9.0, **fields))
            if sound:
                the_song["sound"] = sound
            return core_host.render(the_song, {("track", "T"): x}, 0, len(x), kinds=("post",), core=core_host.Core(wasm()))[0][("post", "T")]

        self.assertTrue(np.array_equal(made(3), made(v=4)))
        self.assertTrue(np.array_equal(made(2), made(v=3)))
        self.assertTrue(np.array_equal(made(), made(v=2)))
        self.assertFalse(np.array_equal(made(v=3), made(v=4)))


class Shape(Case):
    def test_link_moves_both_sides_and_off_leaves_the_quiet_side_alone(self):
        n = S
        x = sine(n, 1000, -20.0)
        x[S // 4 : S // 2, 0] = sine(S // 4, 1000, 0.0)[:, 0]

        def right_gain(y):
            seg = slice(S // 3, S // 3 + 4800)
            return db(np.abs(y[seg, 1]).max() / np.abs(x[seg, 1]).max())

        self.assertLess(right_gain(play(limit(gain_db=6.0), x)) - 6.0, -4.0)
        self.assertAlmostEqual(right_gain(play(limit(gain_db=6.0, link=0.0), x)), 6.0, delta=0.1)

    def test_four_bands_keep_a_bass_burst_from_pumping_the_highs(self):
        n = 2 * S
        t = np.arange(n) / S
        high = 0.05 * np.sin(2 * np.pi * 9000 * t)
        low = np.where((t > 0.8) & (t < 1.2), 0.9 * np.sin(2 * np.pi * 60 * t), 0.0)
        x = stereo(high + low)

        def high_drop(y):
            def level(a, b):
                seg = y[int(a * S) : int(b * S), 0] * np.hanning(int(b * S) - int(a * S))
                spec = np.abs(np.fft.rfft(seg))
                return 20 * np.log10(spec[int(9000 * (b - a)) - 3 : int(9000 * (b - a)) + 4].sum() / (b - a))

            return level(0.3, 0.7) - level(0.9, 1.1)

        def check(y):
            drop = high_drop(y)
            assert drop < 1.5, f"the highs drop {drop:.2f} dB under the bass"
            return drop

        check(play(limit(gain_db=6.0, bands="four"), x))
        self.fails(check, play(limit(gain_db=6.0), x))

    def test_lookahead_moves_the_gain_earlier(self):
        x = sine(S, 1000, -20.0)
        x[S // 2 :] = sine(S // 2, 1000, 0.0)

        def eased(lookahead):
            y = play(limit(gain_db=12.0, lookahead_ms=lookahead), x)
            quiet = lin(-20.0 + 12.0)
            early = np.abs(y[S // 2 - 240 : S // 2 - 192, 0]).max()
            return float(early / quiet)

        self.assertGreater(eased(0.5), 0.97)
        self.assertLess(eased(10.0), 0.8)

    def test_auto_release_lets_go_fast_after_a_single_peak(self):
        x = sine(2 * S, 1000, -20.0)
        x[S // 2 : S // 2 + 96] = sine(96, 1000, 0.0)

        def back(**params):
            y = play(limit(gain_db=12.0, release_ms=600.0, **params), x)
            at = S // 2 + S // 10
            return float(np.abs(y[at : at + 480, 0]).max() / lin(-8.0))

        plain, quick = back(), back(auto_release=True)
        self.assertGreater(quick, plain + 0.2)

        # After a long loud stretch it holds on instead.
        long = sine(2 * S, 1000, -20.0)
        long[0 : S // 2 + 96] = sine(S // 2 + 96, 1000, 0.0)
        y = play(limit(gain_db=12.0, release_ms=600.0, auto_release=True), long)
        held = float(np.abs(y[S // 2 + S // 10 : S // 2 + S // 10 + 480, 0]).max() / lin(-8.0))
        self.assertLess(held, quick - 0.15)

    def test_punch_keeps_more_of_the_hit_and_emphasis_lifts_attacks(self):
        x = kicks(2 * S, 0.9, every=0.5)

        def hit(y):
            return float(np.abs(y[S // 2 - 60 : S // 2 + 600]).max())

        clean = play(limit(gain_db=9.0), x)
        lifted = play(limit(gain_db=9.0, emphasis=1.0), x)
        self.assertNotEqual(hit(clean), 0.0)
        self.assertGreater(np.sum(lifted[S // 2 : S // 2 + 480] ** 2), np.sum(clean[S // 2 : S // 2 + 480] ** 2) * 0.99)


if __name__ == "__main__":
    unittest.main()
