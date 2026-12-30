"""The rules every tool keeps (bypass, neutral, delay, start position, bad input,
moving controls, Live equals export), for smooth, de-ess, attack and sustain,
align and breaths. Every check runs once against a planted fake that must fail
it."""
import hashlib
import unittest

import numpy as np

from core_shape_common import S, apply, core_host, fails, lin, one, run, stage, stereo, tone, wasm
from core_breath import phrase

# Tool: (busy settings, neutral settings, delay in samples, the control swept and its range, seconds of tail)
TOOLS = {
    "paw:smooth": (dict(amount=90.0), dict(amount=0.0), 2560, ("amount", 0.0, 100.0), 1),
    "paw:deess": (dict(amount=100.0, threshold_db=-25.0), dict(amount=0.0), 96, ("amount", 0.0, 100.0), 1),
    "paw:transient": (dict(punch=80.0, bands="3", low_attack_db=6.0), dict(bands="3"), 0, ("punch", -100.0, 100.0), 4),
    "paw:align": (dict(delay_ms=2.3456, invert=True, rotate_deg=50.0, turning=True), {}, None, ("rotate_deg", -180.0, 180.0), 1),
    "paw:breath": (dict(sensitivity=80.0, breath_db=30.0), dict(amount=0.0), 5760, ("amount", 0.0, 100.0), 1),
}


def material(seconds=3.0):
    x = phrase()[0]
    rng = np.random.default_rng(3)
    x = x + (rng.uniform(-1, 1, x.shape) * lin(-45)).astype(np.float32)
    return x[: int(seconds * S)]


# The output of every tool for fixed settings on fixed material, per version.
# A change here is a change of sound: it needs a new version of the tool.
GOLDEN = {
    "paw:smooth": "44d30d671540e227",
    "paw:deess": "5bac459f2272ee8a",
    "paw:transient": "86510d18f605a905",
    "paw:align": "b74989716a46f549",
    "paw:breath": "9add0d07be7977e8",
}
# One small change of one setting each, which the fixed hash must notice.
NUDGE = {
    "paw:smooth": {"sensitivity": 50.5},
    "paw:deess": {"threshold_db": -25.1},
    "paw:transient": {"punch": 80.1},
    "paw:align": {"delay_ms": 2.3457},
    "paw:breath": {"breath_db": 30.1},
}


def fixed_material():
    """Three seconds made with whole numbers only, so every machine gets the same
    samples: a buzzing "voice", soft dull noise like a breath, bright noise like
    an "s" and a low thump."""
    n = 3 * S
    state = 1
    noise = np.empty(n, dtype=np.int64)
    for i in range(n):
        state = (state * 1103515245 + 12345) % 2147483648
        noise[i] = (state >> 15) - 32768
    at = np.arange(n, dtype=np.int64)
    buzz = ((at * 131) % S - S // 2) // 6
    dull = np.convolve(noise, np.ones(12, dtype=np.int64), "same") // 96
    bright = np.diff(noise, prepend=0) // 16
    thump = (np.abs((at % 873) - 436) - 218) * 40
    part = (at * 10 // S) % 10
    x = np.where(part < 4, buzz, 0) + np.where((part == 5) | (part == 6), dull, 0) + np.where(part == 7, bright, 0) + np.where(part == 8, thump, 0) + noise // 512
    return stereo((x / 32768.0).astype(np.float32))


def sound(kind, x, **settings):
    extra = {} if kind == "paw:align" else {"auto_level": False}
    out = apply(kind, x, **{**TOOLS[kind][0], **extra, **settings})
    assert float(np.abs(out - x[: len(out)]).max()) > 0.001, "the tool did nothing"
    return hashlib.sha256(out.tobytes()).hexdigest()[:16]


def is_golden(kind, got):
    assert got == GOLDEN[kind], f"{kind} version 1 sounds different: {got}"


def same(got, want, what, within=0.0):
    worst = float(np.abs(got - want).max())
    assert worst <= within, f"{what}: differs by {worst}"


def arrives_at(y, at):
    peak = int(np.argmax(np.abs(y[:, 0])))
    assert peak == at, f"the impulse arrived {peak - at} samples off"


def decays(y, tail_from):
    assert np.isfinite(y).all(), "a bad number came out"
    left = np.flatnonzero(np.abs(y[tail_from:]).max(axis=1))
    assert not len(left), f"not silent {left[-1]} samples after the tail"


def no_step(moving, low, high):
    step = lambda y: float(np.abs(np.diff(y[:, 0])).max())
    allowed = max(step(low), step(high)) + 0.001
    assert step(moving) <= allowed, f"a step of {step(moving)}, the sound itself needs {allowed}"


def played(song, inputs, frames, begin, junk=None, fake_jump=False):
    """Output of "T" from `begin`, on a core that first played `junk`."""
    core = core_host.Core(wasm())
    core.load(song)
    post = next(i for i, o in enumerate(core.layout["outputs"]) if o["kind"] == "post")
    if junk is not None:
        core.process([junk], 0, len(junk) - 8192, outputs=[post])
    if fake_jump:
        # The fake: move there without forgetting what was heard.
        seek = core.call
        core.call = lambda name, *args: seek("paw_jump" if name == "paw_seek" else name, *args)
    return core.process([inputs], begin, frames, outputs=[post])[0]


class RuleTests(unittest.TestCase):
    def test_bypass_is_the_input_in_time(self):
        x = material()
        for kind, (busy, *_rest) in TOOLS.items():
            with self.subTest(kind):
                out = run(one(stage(kind, bypass=True, **busy)), {"T": x})["T"]
                same(out, x, "bypass")
                fails(self, same, run(one(stage(kind, **busy)), {"T": x})["T"], x, "not bypassed")

    def test_neutral_settings_pass_every_sample(self):
        x = material()
        for kind, (busy, neutral, *_rest) in TOOLS.items():
            with self.subTest(kind):
                extra = {} if kind == "paw:align" else {"auto_level": False}
                same(apply(kind, x, **neutral, **extra), x, "neutral")
                fails(self, same, apply(kind, x, **busy, **extra), x, "busy")

    def test_an_impulse_arrives_where_the_delay_says(self):
        x = np.zeros((9600, 2), dtype=np.float32)
        x[2000] = 0.5
        for kind, (_busy, neutral, delay, *_rest) in TOOLS.items():
            with self.subTest(kind):
                y = apply(kind, x, **neutral)
                arrives_at(y, 2000)
                fails(self, arrives_at, np.roll(y, 1, axis=0), 2000)
                core = core_host.Core(wasm())
                layout = core.load(one(stage(kind, **neutral)))
                want = 480 + 24 if delay is None else delay
                self.assertEqual(layout["latency"], want)

    def test_a_fresh_start_and_a_jump_give_the_same(self):
        x = material()
        junk = (np.random.default_rng(9).uniform(-1, 1, (S, 2))).astype(np.float32)
        for kind, (busy, *_rest) in TOOLS.items():
            with self.subTest(kind):
                extra = {} if kind == "paw:align" else {"auto_level": False}
                song = one(stage(kind, **busy, **extra))
                fresh = played(song, x, S, S // 2)
                same(played(song, x, S, S // 2, junk=junk), fresh, "after a jump")
                fails(self, same, played(song, x, S, S // 2, junk=junk, fake_jump=True), fresh, "without forgetting")

    def test_fixed_settings_give_the_recorded_sound(self):
        x = fixed_material()
        for kind in TOOLS:
            with self.subTest(kind):
                is_golden(kind, sound(kind, x))
                fails(self, is_golden, kind, sound(kind, x, **NUDGE[kind]))

    def test_where_the_host_blocks_fall_does_not_matter(self):
        # Both renders hear only silence until the sound starts, but their blocks
        # of 128 are cut at different samples. The sound starts and stops off the
        # grids, and the silence between is long enough for every tool to rest.
        gap = np.zeros((8 * S + 3, 2), dtype=np.float32)
        x = np.concatenate([np.zeros((S + 5, 2), dtype=np.float32), material()[:-7], gap, material()[:S]])
        for kind, (busy, *_rest) in TOOLS.items():
            with self.subTest(kind):
                extra = {} if kind == "paw:align" else {"auto_level": False}
                song = one(stage(kind, **busy, **extra))
                whole = played(song, x, len(x), 0)
                same(played(song, x, len(x) - (S // 2 + 7), S // 2 + 7), whole[S // 2 + 7 :], "other block edges")
                # Starting after the sound has begun is not the same.
                fails(self, same, played(song, x, len(x) - (S + S // 2 + 7), S + S // 2 + 7), whole[S + S // 2 + 7 :], "missed sound")

    def test_bad_input_stays_finite_and_ends_in_exact_silence(self):
        for kind, (busy, _neutral, _delay, _sweep, tail) in TOOLS.items():
            with self.subTest(kind):
                x = np.zeros((4800 + tail * S, 2), dtype=np.float32)
                x[0:480] = (1.0, -1.0)
                x[480:960] = 0.5
                x[960:1440] = (1e-40, -1e-40)
                x[1440] = (np.nan, np.inf)
                x[1441:2400] = (0.9, -0.9)
                y = apply(kind, x, **busy)
                decays(y, 2400 + tail * S)
                fails(self, decays, x, 2400 + tail * S)
                fails(self, decays, y + 1e-9, 2400 + tail * S)

    def test_a_control_moved_in_25_ms_does_not_click(self):
        x = stereo(tone(1.0, 220.0, -6.0))
        for kind, (busy, _neutral, _delay, (name, a, b), _tail) in TOOLS.items():
            with self.subTest(kind):
                def render(start, end):
                    song = one(stage(kind, **busy))
                    song["tracks"]["T"]["automation"] = {"fx": [{"tool": "x", "param": name, "points": [[0.25, start], [0.275, end]]}]}
                    return run(song, {"T": x})["T"]

                moving, low, high = render(a, b), render(a, a), render(b, b)
                no_step(moving, low, high)
                # The fake: the new setting from one sample to the next.
                spliced = np.concatenate([low[: S // 2 + 27], -high[S // 2 + 27 :]])
                fails(self, no_step, spliced, low, high)

    def test_switches_that_change_the_sound_do_not_click(self):
        x = stereo(tone(1.0, 220.0, -6.0))
        song = one(stage("paw:align"))
        core = core_host.Core(wasm())
        node = core.load(song)["tools"][0]["node"]
        flipped = _knob_move(core, x, node, "invert", 1.0)
        no_step(flipped, x, -x)
        np.testing.assert_allclose(flipped[-4800:], -x[len(flipped) - 4800 : len(flipped)], atol=1e-6)
        # The fake: the wave turned over from one sample to the next.
        spliced = np.concatenate([x[: S // 2 + 27], -x[S // 2 + 27 :]])
        fails(self, no_step, spliced, x, -x)

    def test_live_uses_the_stored_values_and_needs_them(self):
        x = material()
        for kind, (busy, *_rest) in TOOLS.items():
            if kind in ("paw:align",):
                continue
            with self.subTest(kind):
                song = one(stage(kind, **busy, auto_level=True))
                first = core_host.Core(wasm())
                out = run(song, {"T": x}, core=first)["T"]
                second = core_host.Core(wasm())
                second.load(song)
                second.load_lanes(first.lanes())
                same(second.process([x], 0, len(x))[_post(second)], out, "with the stored values")
                third = core_host.Core(wasm())
                third.load(song)
                fails(self, same, third.process([x], 0, len(x))[_post(third)], out, "without the stored values")


def _post(core):
    return next(i for i, o in enumerate(core.layout["outputs"]) if o["kind"] == "post")


def _knob_move(core, x, node, name, value):
    """Plays `x` and moves one control half way, the way a hand does in Live."""
    post = _post(core)
    core.call("paw_seek", 0.0)
    feed = core._view(core.call("paw_input", 0))
    heard = core._view(core.call("paw_output", post))
    out = np.empty((len(x) // 128 * 128, 2), dtype=np.float32)
    data = name.encode()
    pointer = core.call("paw_alloc", len(data))
    import ctypes

    ctypes.memmove(core._base() + pointer, data, len(data))
    for b in range(len(x) // 128):
        if b == len(x) // 256:
            assert core.call("paw_set", node, pointer, len(data), value) == 0
        feed[0][:] = x[b * 128 : b * 128 + 128, 0]
        feed[1][:] = x[b * 128 : b * 128 + 128, 1]
        core.call("paw_run")
        out[b * 128 : b * 128 + 128] = heard.T
    latency = core.layout["stem_latency"]
    return out[latency:]


if __name__ == "__main__":
    unittest.main()
