"""Sound revisions: an old song keeps its sound until someone moves it over (engine/CONTRACT.md)."""
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
import core_host  # noqa: E402
import daw  # noqa: E402
import levels  # noqa: E402
import native_tools  # noqa: E402
import project  # noqa: E402

EQ = {"fx": "paw:eq", "id": "eq", "params": {"bands": [{"id": "b", "hz": 900, "db": 6, "q": 1}]}}


def load(data):
    return core_host.Core().load(data)


class Revisions(unittest.TestCase):
    def test_the_hosts_and_the_core_agree_on_the_newest(self):
        table = core_host.Core().describe()
        self.assertEqual(table["sound"], project.SOUND_REVISION)
        self.assertEqual(project.default_song("new")["sound"], project.SOUND_REVISION)
        self.assertTrue(all(1 <= tool["since"] <= table["sound"] for tool in table["tools"]))

    def test_the_core_reads_the_mark_and_refuses_what_it_does_not_know(self):
        song = {"bpm": 120, "tracks": {"a": {"fx": [dict(EQ, sound=2)]}}}
        for mark in (None, 1, 2):
            load(song if mark is None else dict(song, sound=mark))
        with self.assertRaisesRegex(ValueError, "newer than this engine"):
            load(dict(song, sound=project.SOUND_REVISION + 1))
        with self.assertRaisesRegex(ValueError, "newer than this engine"):
            load({"bpm": 120, "tracks": {"a": {"fx": [dict(EQ, sound=project.SOUND_REVISION + 1)]}}})
        for bad in (0, 1.5, "two"):
            with self.assertRaises(ValueError):
                load(dict(song, sound=bad))

    def test_a_chain_that_leaves_its_song_takes_the_mark_along(self):
        chain = [{"fx": "compressor"}, dict(EQ), dict(EQ, id="kept", sound=1)]
        for song in ({}, {"sound": 1}):
            self.assertIs(native_tools.marked(chain, song), chain)
        marked = native_tools.marked(chain, {"sound": 2})
        self.assertEqual([stage.get("sound") for stage in marked], [None, 2, 1])
        self.assertNotIn("sound", chain[1])

    def test_moving_a_song_over_prints_its_stems_again_and_an_old_song_keeps_them(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "song"
            project.init_song(root, name="Made Up")
            sf.write(root / "stems" / "a.wav", np.zeros((480, 2), np.float32), 48000, subtype="FLOAT")
            track = {"kind": "stem", "source": "stems/a.wav", "fx": [dict(EQ)]}
            data = json.loads((root / "song.json").read_text(encoding="utf-8"))

            def key(mark):
                stored = {k: v for k, v in data.items() if k != "sound"} | ({} if mark is None else {"sound": mark})
                (root / "song.json").write_text(json.dumps(stored), encoding="utf-8")
                return daw._track_cache_key(root, track, 120.0, 480)

            self.assertEqual(key(None), key(1))
            self.assertNotEqual(key(None), key(2))


def made_mix(seconds=1.5):
    """Kick, bass, hats and a stereo chord, band-limited: sound at every split."""
    n = int(seconds * 48000)
    t = np.arange(n) / 48000
    beat = (t * 2) % 1.0
    low = np.sin(2 * np.pi * (50 + 60 * np.exp(-beat * 30)) * t) * np.exp(-beat * 8) + 0.5 * np.sin(2 * np.pi * 120 * t) + 0.3 * np.sin(2 * np.pi * 150 * t)
    hat = np.random.default_rng(7).normal(0, 1, n) * np.exp(-((t * 4) % 1.0) * 25) * 0.25
    chord = np.stack([sum(np.sin(2 * np.pi * f * t + p) for f, p in ((311, 0), (900, 1), (2500, 2), (4270, 0.5))),
                      sum(np.sin(2 * np.pi * f * t + p) for f, p in ((392, 0.3), (1000, 2), (3187, 1), (6880, 0.2)))]).T * 0.12
    spectrum = np.fft.rfft(chord + (low + hat)[:, None], axis=0)
    spectrum[np.fft.rfftfreq(n, 1 / 48000) > 16000] = 0
    return (np.fft.irfft(spectrum, n, axis=0) * 0.02).astype(np.float32)


def tones(seconds=1.5):
    """A steady tone at every split the tools below use."""
    t = np.arange(int(seconds * 48000)) / 48000
    left = sum(np.sin(2 * np.pi * f * t) for f in (120, 150, 900, 2500))
    right = sum(np.sin(2 * np.pi * f * t + 1) for f in (120, 200, 1000, 3000))
    return (np.stack([left, right], 1) * 0.005).astype(np.float32)


def render(stages, x, sound=None, automation=None):
    track = {"fx": stages}
    if automation:
        track["automation"] = {"fx": [dict(lane, tool=stages[0]["id"]) for lane in automation]}
    song = {"bpm": 120, "sound": project.SOUND_REVISION if sound is None else sound, "tracks": {"a": track}}
    out, _ = core_host.render(song, {("track", "a"): x}, 0, len(x), kinds=("post",), origin=0)
    return out[("post", "a")].astype(np.float64)


def where(diff, reference):
    """The worst sample of a difference, as text: level against the reference's peak, sample, channel, bar."""
    i, c = np.unravel_index(np.argmax(np.abs(diff)), diff.shape)
    level = 20 * np.log10(max(abs(diff[i, c]), 1e-12) / np.abs(reference).max())
    return level, f"{level:.1f} dB at sample {i}, {'left' if c == 0 else 'right'}, bar {1 + i / 96000:.3f}"


def bands(count):
    return [{"id": f"b{i}", "threshold_db": 0, "ratio": 1, "level": "off"} for i in range(count)]


# Tools set so they split the sound and change nothing that can be heard. The second value is true
# where the split only turns the middle ("mono below"): those are fed the same sound on both sides.
SPLITS = [
    ({"fx": "paw:multiband", "params": {"bands": bands(3), "split1_hz": 150, "split2_hz": 2500}}, False),
    ({"fx": "paw:multiband", "params": {"bands": bands(3), "slope": "12"}}, False),
    ({"fx": "paw:multiband", "params": {"bands": bands(6), "slope": "48"}}, False),
    ({"fx": "paw:clip", "params": {"bands": "three"}}, False),
    # Sample peaks: the true-peak mode also filters what it passes, which is a change of its own.
    ({"fx": "paw:limit", "params": {"bands": "four", "true_peak": False}}, False),
    ({"fx": "paw:low", "params": {}}, False),
    ({"fx": "paw:low", "params": {"level_db": 1e-9}}, False),
    ({"fx": "paw:low", "params": {"mono_below_hz": 120}}, True),
    ({"fx": "paw:width", "params": {}}, False),
    ({"fx": "paw:width", "params": {"high_pct": 100.0000001}}, False),
    ({"fx": "paw:width", "params": {"bass_mono_hz": 120}}, True),
    ({"fx": "paw:strip", "params": {"bass_mono_hz": 120}}, True),
]
# Saturation resamples what it passes, so it is held to its level at every third of an octave instead.
DRIVE = {"fx": "paw:drive", "params": {"drive_db": 0, "bands": [{"id": "l", "from_hz": 20}, {"id": "h", "from_hz": 900}]}}
CHOICES = [{"mix": 0.5}, {"scope": "mid"}, {"scope": "side"}, {"scope": "left"}, {"scope": "right"}, {"scope": "attack"},
           {"scope": "sustain"}, {"ranges": [{"id": "r", "lo_hz": 1000, "hi_hz": 4000}]},
           {"mix": 0.5, "scope": "side"}, {"mix": 0.5, "scope": "attack", "ranges": [{"id": "r", "lo_hz": 100, "hi_hz": 3000}]}]


def level_change(out, reference):
    """The third of an octave, from 30 Hz to 14 kHz, where one side of `out` is furthest from `reference` in level."""
    window = np.hanning(len(out))[:, None]
    a, b = (np.abs(np.fft.rfft(y * window, axis=0)) ** 2 for y in (out, reference))
    f = np.fft.rfftfreq(len(out), 1 / 48000)
    worst, text = 0.0, "no change"
    for centre in 1000 * 2 ** (np.arange(-15, 12) / 3):
        inside = (f >= centre * 2 ** (-1 / 6)) & (f < centre * 2 ** (1 / 6))
        for c, side in enumerate(("left", "right")):
            # Where this side holds little, a trace of the other side would count as a change.
            if b[inside, c].sum() > 1e-3 * b[:, c].sum():
                change = 10 * np.log10(a[inside, c].sum() / b[inside, c].sum())
                if abs(change) > abs(worst):
                    worst, text = change, f"{change:+.2f} dB at {centre:.0f} Hz, {side}"
    return abs(worst), text


def parts(seconds=16):
    """A made mix and a tone that are quiet and loud in turn, four seconds each, as verse and chorus are."""
    mix = made_mix(seconds)
    t = np.arange(len(mix)) / 48000
    lift = np.where((t // 4) % 2 == 0, 10 ** (-16 / 20), 1.0)[:, None]
    tone = np.repeat((np.sin(2 * np.pi * 220 * t) * (1 + 0.5 * np.sin(2 * np.pi * 3 * t)))[:, None], 2, 1) * 0.3
    # It ends a little before a step of the measurement does: what a delaying chain still plays past the end then
    # falls into the last step, as it does without the delay.
    return (("mix", (mix * lift * 5)[:-1000].astype(np.float32)), ("tone", (tone * lift)[:-1000].astype(np.float32)))


def comp(name, **params):
    return {"fx": "paw:comp", "id": name, "params": dict({"threshold_db": -30, "ratio": 8}, **params)}


def song_render(tracks, inputs, master=(), sound=None):
    song = {"bpm": 120, "sound": project.SOUND_REVISION if sound is None else sound, "tracks": {name: {"fx": list(fx)} for name, fx in tracks.items()},
            "master": {"fx": list(master)}}
    out, _ = core_host.render(song, {("track", name): x for name, x in inputs.items()}, 0, len(next(iter(inputs.values()))), kinds=("post", "master"), origin=0)
    return out


def one_by_one(chain, x):
    """Each tool alone over the whole song, so every one is measured behind the finished sound of the one before."""
    for stage in chain:
        x = render([stage], x).astype(np.float32)
    return x.astype(np.float64)


# One by one, what still rings when the song ends is cut between the tools, so the last tenth of a second
# is left out. A tool's measured gain also moves by a few thousandths of a dB with what stands before it
# in the chain, even a trim that changes nothing: -60 dB, about 0.01 dB of gain, is the line.
def before_the_end(out, want):
    return (out - want)[:-4800]


def loudness_gap(out, want):
    """The four-second part that is furthest from what it should be, in dB."""
    gaps = [(10 * np.log10(np.mean(out[i:i + 192000] ** 2) / np.mean(want[i:i + 192000] ** 2)), i) for i in range(0, len(out) - 1000, 192000)]
    worst, at = max(gaps, key=lambda g: abs(g[0]))
    return f"{worst:+.2f} dB in the part from bar {1 + at / 96000:.0f}"


class Levels(unittest.TestCase):
    CHAINS = [
        [comp("a"), comp("b")],
        [comp("a", threshold_db=-24, ratio=4), comp("b", threshold_db=-20, ratio=2)],
        [{"fx": "paw:eq", "id": "e", "params": {"bands": [{"id": "l", "hz": 120, "db": 4}]}}, comp("a", threshold_db=-24, ratio=4), {"fx": "paw:drive", "id": "d"}],
        # A tool that keeps levels per band, and one that asks to hear the song twice.
        [comp("a"), {"fx": "paw:multiband", "id": "m", "params": {"bands": [{"id": "l", "threshold_db": -30, "ratio": 4}, {"id": "h", "threshold_db": -36, "ratio": 4}]}}],
        [comp("a"), {"fx": "paw:limit", "id": "l", "params": {"mode": "loudness", "target_lufs": -16}}],
    ]

    def test_each_levelled_tool_of_a_chain_is_measured_behind_the_one_before(self):
        for name, x in parts():
            for chain in self.CHAINS:
                with self.subTest(sound=name, chain=[s["fx"] for s in chain]):
                    out, want = render(chain, x), one_by_one(chain, x)
                    level, text = where(before_the_end(out, want), want)
                    self.assertLess(level, -60, f"{text}; {loudness_gap(out, want)}")

    def test_a_levelled_tool_on_the_master_is_measured_behind_the_tracks(self):
        (_, x), _ = parts()
        track, master = [comp("a")], [comp("m", threshold_db=-24, ratio=4)]
        out = song_render({"a": track}, {"a": x}, master=master)[("master", "Master")].astype(np.float64)
        want = one_by_one(track + master, x)
        level, text = where(before_the_end(out, want), want)
        self.assertLess(level, -60, f"{text}; {loudness_gap(out, want)}")

    def test_what_cannot_change_the_sound_does_not_measure_again(self):
        song = {"bpm": 120, "sound": 2, "bars": 8, "name": "Made Up", "sections": [], "tracks": {"a": {"fx": [comp("a")]}}}
        name = lambda s: levels.name_for("engine", s, [["track", "a", "stem"]])
        self.assertEqual(name(song), name(dict(song, name="Another", sections=[{"name": "Chorus", "start_bar": 2}], key="Am", loop={"enabled": True})))
        for change in ({"bpm": 121}, {"sound": 1}, {"bars": 9}, {"tracks": {"a": {"fx": [comp("a")], "gain_db": -3}}}, {"master": {"gain_db": 1}}):
            self.assertNotEqual(name(song), name(dict(song, **change)), change)
        # Everything the core reads of the song itself counts.
        source = (Path(__file__).resolve().parents[1] / "engine/core/src/session.rs").read_text(encoding="utf-8")
        self.assertLessEqual(set(re.findall(r'\bsong\.get\("(\w+)"\)', source)), set(levels.READ))


class Switches(unittest.TestCase):
    """A switch or a choice automated from one point to the next changes at the point; it does not slide."""
    BAR = 96000

    def lanes(self, tool, param, points, x, sound=None):
        return render([tool], x, sound=sound, automation=[{"param": param, "points": points}])

    def test_bypass_holds_until_its_point_and_fades_there(self):
        t = np.arange(3 * self.BAR) / 48000
        x = np.repeat((0.1 * np.sin(2 * np.pi * 1000 * t))[:, None], 2, 1).astype(np.float32)
        eq = {"fx": "paw:eq", "id": "e", "auto_level": False, "params": {"bands": [{"id": "a", "hz": 1000, "db": 12}]}}
        out = self.lanes(eq, "bypass", [[0.5, 0], [2, 1]], x)
        boosted = render([eq], x)
        at = 2 * self.BAR
        level, text = where(out[4800:at - 16] - boosted[4800:at - 16], boosted)
        self.assertLess(level, -100, "before the point: " + text)
        level, text = where(out[at + 480 + 4800:] - x[at + 480 + 4800:], boosted)
        self.assertLess(level, -90, "after the point: " + text)
        # A fade of 10 ms, not a cut.
        self.assertGreater(np.abs(out[at + 200:at + 280] - x[at + 200:at + 280]).max(), 0.05)
        self.assertLess(np.abs(np.diff(out[at - 100:at + 600, 0])).max(), 1.1 * np.abs(np.diff(boosted[at - 100:at + 600, 0])).max())

    def test_a_choice_holds_until_its_point(self):
        x = made_mix(6)
        low = {"fx": "paw:filter", "id": "f", "auto_level": False, "params": {"type": 0}}
        out = self.lanes(low, "type", [[0.5, 0], [2, 3]], x)
        want = render([low], x)
        level, text = where(out[:2 * self.BAR - 16] - want[:2 * self.BAR - 16], want)
        self.assertLess(level, -100, "before the point: " + text)
        notch = render([dict(low, params={"type": 3})], x)
        level, text = where(out[-self.BAR // 2:] - notch[-self.BAR // 2:], notch)
        self.assertLess(level, -60, "after the point: " + text)

    def test_a_song_of_the_first_sound_still_slides(self):
        x = made_mix(6)
        low = {"fx": "paw:filter", "id": "f", "auto_level": False, "params": {"type": 0}}
        out = self.lanes(low, "type", [[0.5, 0], [2, 3]], x, sound=1)
        want = render([low], x, sound=1)
        self.assertGreater(where(out[self.BAR:self.BAR * 3 // 2] - want[self.BAR:self.BAR * 3 // 2], want)[0], -40)


AUTO_TIMES = {"auto_attack": 1, "auto_release": 1}


class Blocks(unittest.TestCase):
    """Where the host's 128-sample blocks fall changes nothing that can be heard: the same sound at the
    same song position, fed in blocks that start 37 samples apart, with the same stored levels."""
    CASES = [
        {"fx": "paw:comp", "params": dict(AUTO_TIMES, threshold_db=-24, ratio=4)},
        {"fx": "paw:comp", "params": {"mode": 1, "threshold_db": -20, "ratio": 3}},
        {"fx": "paw:comp", "params": {"threshold_db": -24, "ratio": 4, "follow_input": 1}},
        {"fx": "paw:multiband", "params": {"bands": [dict(AUTO_TIMES, id=i, level="off") for i in "abc"]}},
        {"fx": "paw:multiband", "params": {"bands": [{"id": "a"}, {"id": "b"}, {"id": "c"}]}},
        {"fx": "paw:multiband", "params": {"bands": [{"id": "a", "follow_input": 1, "threshold_db": -30, "ratio": 4}, {"id": "b"}]}},
    ]

    @staticmethod
    def apart(tool, sound, x=None):
        t = np.arange(4 * 48000) / 48000
        env = np.exp(-((t % 0.5)) / 0.1)
        noise = np.random.default_rng(2).normal(0, 0.02, (len(t), 2))
        if x is None:
            x = (np.stack([env * (0.5 * np.sin(2 * np.pi * 80 * t) + 0.2 * np.sin(2 * np.pi * 1900 * t)), env * 0.6 * np.sin(2 * np.pi * 83 * t)], 1) + noise).astype(np.float32)
        song = {"bpm": 120, "sound": sound, "tracks": {"a": {"fx": [dict(tool, id="t", auto_level=False)]}}}
        lanes, out = None, []
        for at in (-128, -91):
            core = core_host.Core()
            layout = core.load(song)
            fed = np.concatenate([np.zeros((-at, 2), np.float32), x])
            if core.call("paw_needs_measuring"):
                if lanes is None:
                    core.process([fed], at, len(fed), [], at)
                    while core.call("paw_solve"):
                        core.process([fed], at, len(fed), [], at)
                    lanes = core.lanes()
                    core = core_host.Core()
                    core.load(song)
                core.load_lanes(lanes)
            post = next(i for i, o in enumerate(layout["outputs"]) if o["kind"] == "post")
            out.append(core.process([fed], at, len(fed), [post], at)[0][-at:].astype(np.float64))
        # From 0.1 s on: before that, how much silence came first may still be heard.
        return where((out[0] - out[1])[4800:], out[0])

    def test_compressors_sound_the_same_wherever_the_blocks_fall(self):
        for tool in self.CASES:
            with self.subTest(tool=tool):
                level, text = self.apart(tool, project.SOUND_REVISION)
                self.assertLess(level, -80, text)


class Chop(unittest.TestCase):
    def test_hold_on_from_the_first_sample_holds_nothing_instead_of_stopping_the_render(self):
        x = made_mix(1)
        out = render([{"fx": "paw:chop", "id": "c", "params": {"hold": 1}}], x)
        self.assertEqual(float(np.abs(out).max()), 0.0)


class Reuse(unittest.TestCase):
    def test_a_core_that_has_rendered_takes_the_next_song_as_a_new_core_does(self):
        x = made_mix(0.5)
        eq = lambda name: {"fx": "paw:eq", "id": name, "params": {"phase": "linear", "bands": [{"id": "a", "hz": 300, "db": -6}]}}
        core = core_host.Core()
        render_on = lambda c, name: core_host.render({"bpm": 120, "tracks": {"a": {"fx": [eq(name)]}}}, {("track", "a"): x}, 0, len(x), kinds=("post",), core=c, origin=0)[0][("post", "a")]
        for k in range(4):
            got = render_on(core, f"e{k}")
        fresh = core_host.Core()
        want = render_on(fresh, "e3")
        self.assertEqual(core.layout["stem_latency"], fresh.layout["stem_latency"])
        self.assertEqual(got.tobytes(), want.tobytes())


class Ceiling(unittest.TestCase):
    """The limiter's low-pass, a fault of versions 1 and 2: -10.9 dB at 22 kHz."""

    def materials(self):
        n = 72000
        t = np.arange(n) / 48000
        tone = (np.sin(2 * np.pi * 22000 * t) * 0.1).astype(np.float32)
        air = np.random.default_rng(11).normal(0, 0.01, (n, 2)).astype(np.float32)
        return {"mix": made_mix() + air, "tone": np.stack([tone, tone], 1)}

    def master(self, x, sound):
        song = {"bpm": 120, "sound": sound, "tracks": {"a": {}}, "master": {"limiter": "true_peak", "ceiling_db": -1.0}}
        out, _ = core_host.render(song, {("track", "a"): x}, 0, len(x), kinds=("master",), origin=0)
        return next(iter(out.values()))

    def test_under_the_ceiling_a_new_song_keeps_every_sample(self):
        for name, x in self.materials().items():
            for what, play in (("limiter", lambda sound: render([{"fx": "paw:limit", "id": "l"}], x, sound)), ("ceiling", lambda sound: self.master(x, sound))):
                with self.subTest(sound=name, what=what):
                    new, old = play(2).astype(np.float64), play(1).astype(np.float64)
                    # The first samples hold the end of the old filter's lead-in.
                    diff = (new - x)[64:-64]
                    self.assertEqual(float(np.abs(diff).max()), 0.0, where(diff, x)[1])
                    self.assertGreater(where((old - x)[64:-64], x)[0], -60.0, "the old song lost its filter")

    def test_an_old_song_keeps_version_two_and_its_old_ceiling(self):
        x = self.materials()["mix"] * 8
        hot = {"fx": "paw:limit", "id": "l", "params": {"gain_db": 12}}
        self.assertEqual(render([hot], x, 1).tobytes(), render([dict(hot, v=2)], x, 1).tobytes())
        self.assertEqual(render([hot], x, 2).tobytes(), render([dict(hot, v=3)], x, 2).tobytes())
        self.assertNotEqual(render([hot], x, 1).tobytes(), render([hot], x, 2).tobytes())


class Splits(unittest.TestCase):
    def test_saturation_in_bands_keeps_its_level_in_every_mix_and_channel(self):
        for name, x in (("mix", made_mix()), ("tones", tones())):
            base = dict(DRIVE, id="t", auto_level=False)
            plain = render([base], x)
            for choice in [{}] + CHOICES:
                with self.subTest(sound=name, choice=choice):
                    change, text = level_change(render([dict(base, **choice)], x)[4800:], x[4800:].astype(np.float64))
                    self.assertLess(change, 0.15, text)

    def test_mix_channels_and_ranges_of_a_tool_that_splits_give_the_tool_own_sound(self):
        # A tool that changes nothing must give the same sound whichever part of it is asked for.
        # It turns the phase at its splits, so blending that with the sound as it came in cancels there.
        for name, x in (("mix", made_mix()), ("tones", tones())):
            for tool, middle in SPLITS:
                fed = np.repeat(x.mean(1, keepdims=True), 2, 1) if middle else x
                base = dict(tool, id="t") if tool["fx"] in ("paw:limit", "paw:strip") else dict(tool, id="t", auto_level=False)
                plain = render([base], fed)
                for choice in CHOICES:
                    with self.subTest(sound=name, tool=tool, choice=choice):
                        level, text = where((render([dict(base, **choice)], fed) - plain)[4800:], plain)
                        self.assertLess(level, -100, text)

    def test_a_split_that_switches_in_while_playing_leaves_no_hole(self):
        cases = [
            ({"fx": "paw:low"}, "level_db", 0.1, 120),
            ({"fx": "paw:width"}, "high_pct", 101, 4000),
            ({"fx": "paw:drive", "params": {"drive_db": 0, "bands": [{"id": "l", "from_hz": 20}, {"id": "h", "from_hz": 900}]}}, "bands.h.level_db", 0.5, 900),
        ]
        for tool, control, to, hz in cases:
            tone = (np.sin(2 * np.pi * hz * np.arange(96000) / 48000) * 0.05).astype(np.float32)
            x = np.stack([tone, tone], 1)
            rest = {"level_db": 0.0, "high_pct": 100, "bands.h.level_db": 0.0}[control]
            lanes = [{"param": control, "points": [[0.5, rest], [0.5001, to]]}]
            out = render([dict(tool, id="t", auto_level=False)], x, automation=lanes)
            with self.subTest(tool=tool["fx"]):
                # The loudest sample of every cycle keeps to the input's: no dip while it moves over.
                cycle = 48000 // hz
                peaks = [(np.abs(out[i:i + cycle]).max(axis=0).min(), i) for i in range(4800, len(out) - cycle, cycle)]
                lowest, at = min(peaks)
                self.assertGreater(20 * np.log10(lowest / 0.05), -1.0, f"lowest cycle at sample {at}, bar {1 + at / 96000:.3f}")


if __name__ == "__main__":
    unittest.main()
