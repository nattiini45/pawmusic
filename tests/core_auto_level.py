"""Automatic level of sound revision 3: exact however deep a tool cuts, and the
same for a quieter recording. Every material is made here; loudness is read by
Tools/finishing.py, which shares no code with the core.

The core is built from the source first (needs Rust); set PAW_CORE_WASM to test
a built file instead."""
import unittest

import numpy as np
from scipy.signal import lfilter

from core_comp import S, comp, core_host, one, run, wasm

from finishing import loudness

BPM = 120
BAR = 2 * S


def _place(out, sound, at):
    a = int(round(at * S))
    n = min(len(sound), len(out) - a)
    out[a : a + n] += sound[:n]


def _decay(n, tau):
    return np.exp(-np.arange(n) / (tau * S))


def _stereo(mono, peak_db):
    mono = mono * 10 ** (peak_db / 20) / np.abs(mono).max()
    return np.stack([mono, mono], axis=1).astype(np.float32)


def drum_pattern(bars=4):
    """Kick, snare and hat on the beats, silence between them."""
    rng = np.random.default_rng(7)
    out = np.zeros(bars * BAR)
    beat = 0.5
    n = int(0.35 * S)
    f = 45 + 90 * _decay(n, 0.02)
    kick = np.sin(2 * np.pi * np.cumsum(f) / S) * _decay(n, 0.09)
    n = int(0.3 * S)
    snare = (0.7 * rng.standard_normal(n) * _decay(n, 0.05) + 0.5 * np.sin(2 * np.pi * 190 * np.arange(n) / S) * _decay(n, 0.07)) * 0.6
    n = int(0.08 * S)
    hat = np.diff(rng.standard_normal(n + 1)) * _decay(n, 0.012) * 0.25
    for b in range(bars * 4):
        t = b * beat
        _place(out, kick if b % 2 == 0 else snare, t)
        _place(out, hat, t)
        _place(out, hat * 0.6, t + beat / 2)
        if b % 4 == 2:
            _place(out, kick * 0.7, t + beat / 2)
    return _stereo(out, -6.0)


def steady_noise(bars=4):
    return (np.random.default_rng(1).uniform(-1, 1, (bars * BAR, 2)) * 0.1).astype(np.float32)


def phrases(level_db=-31.0, noise_db=-66.0):
    """Five sung-like phrases that fade out, with room noise in the pauses."""
    rng = np.random.default_rng(5)
    out = np.zeros(24 * S)
    t = np.arange(int(2.4 * S)) / S
    for i, at in enumerate([0.5, 5.0, 9.5, 15.0, 19.5]):
        f = [220, 247, 196, 262, 233][i]
        p = sum(np.sin(2 * np.pi * f * k * t + k) / k**1.3 for k in range(1, 12))
        p *= (0.35 + 0.65 * np.abs(np.sin(np.pi * t * 3.3)) ** 0.7) * [1, 0.5, 1.3, 0.7, 0.9][i]
        p[:480] *= np.linspace(0, 1, 480)
        p[-S:] *= 10 ** (np.linspace(0, -60, S) / 20)
        _place(out, p, at)
    x = _stereo(out, 0.0)
    x *= 10 ** ((level_db - loudness(x)) / 20)
    return x + (rng.standard_normal(x.shape) * 10 ** (noise_db / 20)).astype(np.float32)


def played(stage, x, sound=3, bpm=BPM):
    """The sound after the tool, and the core that made it."""
    song = one(stage)
    song.update({"bpm": bpm, **({"sound": sound} if sound else {})})
    core = core_host.Core(wasm())
    return run(song, {"T": x}, core=core)["T"][: len(x)], core


def change(stage, x, sound=3):
    """Loudness after minus before, in LU."""
    return loudness(played(stage, x, sound)[0]) - loudness(x)


def solves(stage, x, sound=3):
    """The stored values of the tool after each pass over the song."""
    core = core_host.Core(wasm())
    core.load(dict(one(stage), bpm=BPM, sound=sound))
    core.call("paw_needs_measuring")
    into = core._view(core.call("paw_input", 0))
    lanes = []
    while True:
        core.call("paw_seek", 0.0)
        for a in range(0, len(x) + S, 128):
            piece = np.zeros((128, 2), np.float32)
            piece[: len(x[a : a + 128])] = x[a : a + 128]
            into[:] = piece.T
            core.call("paw_run")
        more = core.call("paw_solve")
        lanes.append(core.lanes()["lanes"][0])
        if not more:
            return lanes


def squash(lookahead=2.0, **more):
    return comp(kind="paw:comp", threshold_db=-36, ratio=12, attack_ms=3, release_ms=320, follow_input=1, lookahead_ms=lookahead, **more)


class Deep(unittest.TestCase):
    def test_a_heavy_compressor_with_lookahead_keeps_the_level(self):
        for lookahead in (0.0, 0.5, 2.0):
            with self.subTest(lookahead=lookahead):
                self.assertLess(abs(change(squash(lookahead), drum_pattern())), 0.5)
                self.assertLess(abs(change(squash(lookahead), steady_noise())), 0.3)

    def test_what_takes_away_far_more_than_24_db_is_made_up(self):
        noise = steady_noise()
        flat = comp(threshold_db=-60, ratio=100, attack_ms=0.05, release_ms=50, long_lookahead=1, lookahead_ms=20)
        lowered = {"fx": "paw:trim", "id": "c", "auto_level": 1, "params": {"gain_db": -48}}
        for name, stage in (("a compressor at its limit", flat), ("a trim of 48 dB", lowered)):
            with self.subTest(name):
                self.assertLess(abs(change(stage, noise)), 0.3)
        self.assertLess(abs(change(flat, drum_pattern())), 0.5)

    def test_bands_and_the_whole_tool_keep_the_level_together(self):
        band = {"threshold_db": -60, "ratio": 100, "attack_ms": 0.05, "release_ms": 50}
        for whole in (0, 1):
            with self.subTest(auto_level=whole):
                stage = {"fx": "paw:multiband", "id": "c", "v": 2, "auto_level": whole, "params": {"long_lookahead": 1, "lookahead_ms": 20, "bands": [dict(band, id=f"b{i}") for i in range(3)]}}
                self.assertLess(abs(change(stage, drum_pattern())), 0.5)
                self.assertLess(abs(change(stage, steady_noise())), 0.5)

    def test_the_whole_tool_hears_what_its_bands_really_send_out(self):
        x = steady_noise(8)
        x[:, 0] *= 0.1
        half = len(x) // 2

        def apart(automation=(), **band):
            stage = {"fx": "paw:multiband", "id": "c", "v": 2, "auto_level": 1, "params": {"bands": [dict({"id": "b0"}, **band)]}}
            song = dict(one(stage), bpm=BPM, sound=3)
            if automation:
                song["tracks"]["T"]["automation"] = {"fx": [{"tool": "c", "param": f"bands.b0.{name}", "points": points} for name, points in automation]}
            y = run(song, {"T": x})["T"][: len(x)]
            return max(abs(loudness(y[a:b]) - loudness(x[a:b])) for a, b in ((0, half - BAR), (half + BAR, len(x))))

        same = {"ratio": 1, "level": "off"}
        hard = {"threshold_db": -60, "ratio": 100, "attack_ms": 0.05, "release_ms": 50, "level": "on"}
        up = [[0, 0], [3.999, 0], [4, 100], [8, 100]]
        on = [[0, 0], [3.999, 0], [4, 1], [8, 1]]
        for name, band, automation in (
            ("one channel, nothing to do", dict(same, scope="left"), ()),
            ("one channel, pressed hard", dict(hard, scope="left"), ()),
            ("the middle, pressed hard", dict(hard, scope="mid"), ()),
            ("a mix that comes up", dict(same, makeup_db=-20), [("mix", up)]),
            ("a mix that comes up, pressed hard", hard, [("mix", up)]),
            ("a bypass that comes on", dict(same, makeup_db=-20), [("bypass", on)]),
            ("a bypass that comes on, pressed hard", hard, [("bypass", on)]),
        ):
            with self.subTest(name):
                self.assertLess(apart(automation, **band), 0.3)

    def test_a_passage_counts_the_hit_it_starts_on(self):
        cut = {"fx": "paw:eq", "id": "c", "auto_level": 1, "params": {"phase": "linear", "bands": [{"id": "a", "type": "lowpass", "hz": 150, "slope": "48"}, {"id": "b", "type": "low_shelf", "hz": 120, "db": -24}]}}
        self.assertLess(abs(change(cut, drum_pattern())), 0.5)

    def test_the_level_holds_inside_a_bar(self):
        x = drum_pattern(8)
        core = played(squash(), x)[1]
        lane = core.lanes()["lanes"][0]
        corr = np.array(lane["corr"])
        per_bar = BAR // 4800
        moved = [np.ptp(corr[a : a + per_bar]) for a in range(0, len(x) // 4800 - per_bar, 1)]
        self.assertLessEqual(max(moved), 0.5 + 1e-3)
        # The check can fail: the correction needed here is far past 24 dB.
        self.assertGreater(corr.max(), 25)

    def test_a_deep_cut_on_the_bar_line_starts_a_passage(self):
        # At 106 BPM the bar line cuts a measuring step, and the sound before it
        # in that step is far louder after the tool than what follows.
        bar = 4 * 60 / 106 * S
        x = steady_noise(9)[: int(8 * bar)]
        for at, gain in ((4, -13), (4, -40), (5, -24), (5, -40)):
            with self.subTest(at_bar=at, gain_db=gain):
                song = dict(one({"fx": "paw:trim", "id": "c", "auto_level": 1, "params": {}}), bpm=106, sound=3)
                song["tracks"]["T"]["automation"] = {"fx": [{"tool": "c", "param": "gain_db", "points": [[0, 0], [at - 0.001, 0], [at, gain], [8, gain]]}]}
                y = run(song, {"T": x})["T"][: len(x)]
                for a, b in ((0, int((at - 1) * bar)), (int((at + 1) * bar), len(x))):
                    self.assertLess(abs(loudness(y[a:b]) - loudness(x[a:b])), 0.3)

    def test_the_same_bar_again_is_no_new_passage(self):
        # At 106 BPM a beat is no whole number of the 100 ms steps.
        bar = int(4 * 60 / 106 * S)
        one_bar = drum_pattern(1)
        x = np.concatenate([np.interp(np.arange(bar) * len(one_bar) / bar, np.arange(len(one_bar)), one_bar[:, 0])] * 8)
        x = np.stack([x, x], axis=1).astype(np.float32)
        narrow = {"fx": "paw:cabinet", "id": "c", "auto_level": 1, "params": {"source": "speaker", "distance_pct": 100, "low_hz": 2000}}
        for name, stage in (("a heavy compressor", squash()), ("a small speaker", narrow)):
            with self.subTest(name):
                core = played(stage, x, bpm=106)[1]
                lane = core.lanes()["lanes"][0]
                corr = np.array(lane["corr"])[23 : len(x) // 4800 - 23]
                self.assertEqual([j for j in lane.get("jumps", []) if bar < j < len(x) - bar], [])
                self.assertLessEqual(max(np.ptp(corr[a : a + 23]) for a in range(len(corr) - 22)), 0.5 + 1e-3)

    def test_older_revisions_keep_their_levels(self):
        x = drum_pattern()
        for sound in (None, 2):
            with self.subTest(sound=sound):
                out, core = played(squash(), x, sound)
                self.assertEqual(max(core.lanes()["lanes"][0]["corr"]), 24)
                self.assertLess(loudness(out) - loudness(x), -1.5)

    def test_a_quieter_recording_comes_out_the_same(self):
        x = phrases()
        quiet = 10 ** (-12 / 20)
        sung = np.sqrt(np.mean(x[: len(x) // 4800 * 4800].reshape(-1, 4800, 2) ** 2, axis=(1, 2)))
        sung = sung > sung.max() * 10 ** (-35 / 20)

        def apart(sound, **more):
            stage = comp(threshold_db=-24, ratio=8, attack_ms=3, release_ms=150, lookahead_ms=2, follow_input=1, **more)
            steps = lambda y: 10 * np.log10(np.mean(y[: len(sung) * 4800].reshape(-1, 4800, 2).astype(np.float64) ** 2, axis=(1, 2)) + 1e-20)
            loud = played(stage, x, sound)[0]
            soft = played(stage, (x * quiet).astype(np.float32), sound)[0] / quiet
            return np.abs(steps(loud) - steps(soft))[sung].max()

        for auto in (0, 1):
            with self.subTest(auto_level=auto):
                self.assertLess(apart(3, auto_level=auto), 0.5)
        # The check can fail: revision 2 follows what is under -70 LUFS only in the louder take.
        self.assertGreater(apart(2, auto_level=0), 6)

    def test_the_followed_level_is_the_one_that_was_measured(self):
        # A following threshold makes the song be heard twice. The correction
        # needed differs between the two, and so do the passages it asks for.
        x = drum_pattern(8)
        x = (x * (1 + 0.8 * np.sin(2 * np.pi * np.arange(len(x)) / (3 * BAR)))[:, None]).astype(np.float32)
        for name, character, ratio, threshold, attack, release in (("pressed flat", "warm", 100, -30, 0.5, 800), ("slow and deep", "warm", 20, -48, 10, 2000), ("glued", "warm_glue", 12, -36, 3, 320)):
            with self.subTest(name):
                stage = comp(threshold_db=threshold, ratio=ratio, attack_ms=attack, release_ms=release, follow_input=1, lookahead_ms=2, character=character)
                first, second = solves(stage, x)
                np.testing.assert_allclose(second["input"], first["input"], atol=1e-3)
                self.assertEqual(second.get("input_jumps"), first.get("input_jumps"))

    def test_kept_values_give_the_same_samples(self):
        x = drum_pattern()
        stage = squash()
        first, core = played(stage, x)
        again = core_host.Core(wasm())
        song = dict(one(stage), bpm=BPM, sound=3)
        again.load(song)
        again.load_lanes(core.lanes())
        replay = again.process([x], 0, len(x), [o for o, out in enumerate(again.layout["outputs"]) if out["kind"] == "post"])[0]
        self.assertEqual(first.tobytes(), replay.tobytes())


if __name__ == "__main__":
    unittest.main()
