"""The scopes "attack" and "sustain" of any tool, through the real core. Each
check also runs against a planted fake that must fail it. All material is made
here."""
import unittest

import numpy as np

from core_shape_common import S, apply, core_host, fails, hits, lin, load, one, rms_db, run, stage, stereo, tone, wasm, window_gain
from core_shape_rules import _knob_move, material, played

SCOPES = ("attack", "sustain")
# Tools with a delay, at settings that change nothing.
NEUTRAL = {
    "paw:smooth": dict(amount=0.0, auto_level=False),
    "paw:deess": dict(amount=0.0, auto_level=False),
    "paw:breath": dict(amount=0.0, auto_level=False),
    "paw:trim": dict(gain_db=0.0),
}
# The same tools doing something.
BUSY = {
    "paw:smooth": dict(amount=90.0, auto_level=False),
    "paw:deess": dict(amount=100.0, threshold_db=-25.0, auto_level=False),
    "paw:trim": dict(gain_db=-12.0),
}


def same(got, want, within=0.0):
    worst = float(np.abs(got - want).max())
    assert worst <= within, f"differs by {worst}"


def gain(x, scope, db=-12.0):
    """A plain gain with a delay, on one scope."""
    return apply("paw:trim", x, gain_db=db, scope=scope)


def reloaded(x, before, after):
    """Plays `x` and loads the changed song half way, as an edit in Studio does."""
    core = core_host.Core(wasm())
    core.load(before)
    out = np.empty((len(x) // 128 * 128, 2), dtype=np.float32)
    feed = heard = None
    for b in range(len(x) // 128):
        if b == len(x) // 256:
            core.load(after)
            feed = None
        if feed is None:
            post = next(i for i, o in enumerate(core.layout["outputs"]) if o["kind"] == "post")
            feed, heard = core._view(core.call("paw_input", 0)), core._view(core.call("paw_output", post))
        if b == 0:
            core.call("paw_seek", 0.0)
        feed[0][:] = x[b * 128 : b * 128 + 128, 0]
        feed[1][:] = x[b * 128 : b * 128 + 128, 1]
        core.call("paw_run")
        out[b * 128 : b * 128 + 128] = heard.T
    return out[core.layout["stem_latency"] :]


def check_neutral(x, render):
    for kind, settings in NEUTRAL.items():
        for scope in SCOPES:
            same(render(kind, x, scope, settings), x)


def check_apart(render):
    """Clicks with known tails: each scope changes its own part and leaves the
    other. Returns the change at the start and in the tail for both scopes."""
    x, onsets = hits(8, 0.5, tau=0.08)
    out = {}
    for scope in SCOPES:
        y = render(x, scope)
        out[scope] = window_gain(y, x, onsets, 0.002, 0.012), window_gain(y, x, onsets, 0.15, 0.35)
    (start_a, tail_a), (start_s, tail_s) = out["attack"], out["sustain"]
    assert start_a < -8.0 and abs(tail_a) < 0.5, f"attack only: the start moves {start_a:.2f} dB, the tail {tail_a:.2f} dB"
    assert tail_s < -10.0 and start_s > -2.0, f"sustain only: the start moves {start_s:.2f} dB, the tail {tail_s:.2f} dB"
    return out


def check_parts(x, render):
    """What the two scopes change adds up to what the tool changes on the whole."""
    a, s, whole = (render(x, scope).astype(np.float64) for scope in ("attack", "sustain", "stereo"))
    same(a + s - x[: len(a)], whole, 1e-6)


class AttackScopeTests(unittest.TestCase):
    def test_a_tool_that_changes_nothing_passes_every_sample(self):
        x = material()
        check_neutral(x, lambda kind, x, scope, settings: apply(kind, x, scope=scope, **settings))
        # The fake: the part is taken off again one sample late.
        fails(self, check_neutral, x, lambda kind, x, scope, settings: x + 0.5 * (x - np.roll(x, 1, axis=0)))

    def test_attack_and_sustain_act_apart(self):
        out = check_apart(gain)
        print("\n  -12 dB on " + "; on ".join(f"{k}: start {a:.1f} dB, tail {b:.2f} dB" for k, (a, b) in out.items()), end="")
        fails(self, check_apart, lambda x, scope: gain(x, "stereo"))
        fails(self, check_apart, lambda x, scope: apply("paw:comp", x, threshold_db=-30.0, ratio=4.0, auto_level=False))

    def test_the_parts_add_back(self):
        x = material()
        check_parts(x, gain)
        fails(self, check_parts, x, lambda x, scope: gain(x, "attack" if scope == "sustain" else scope))

    def test_a_fresh_start_and_a_jump_give_the_same(self):
        x = material()
        junk = (np.random.default_rng(9).uniform(-1, 1, (S, 2))).astype(np.float32)
        for kind, settings in BUSY.items():
            for scope in SCOPES:
                with self.subTest((kind, scope)):
                    song = one(stage(kind, scope=scope, **settings))
                    fresh = played(song, x, S, S // 2)
                    same(played(song, x, S, S // 2, junk=junk), fresh)
                    fails(self, same, played(song, x, S, S // 2, junk=junk, fake_jump=True), fresh)

    def test_blocks_and_rest_do_not_matter(self):
        # The silence is long enough for the detector and the tool to rest.
        gap = np.zeros((8 * S + 3, 2), dtype=np.float32)
        x = np.concatenate([np.zeros((S + 5, 2), dtype=np.float32), material()[:-7], gap, material()[:S]])
        later = len(x) - S - S // 2
        for kind, settings in BUSY.items():
            for scope in SCOPES:
                with self.subTest((kind, scope)):
                    song = one(stage(kind, scope=scope, **settings))
                    whole = played(song, x, len(x), 0)
                    self.assertGreater(float(np.abs(whole[later:] - x[later : len(whole)]).max()), 0.001)
                    # Cut into blocks elsewhere, and started inside the rest.
                    same(played(song, x, len(x) - (S // 2 + 7), S // 2 + 7), whole[S // 2 + 7 :])
                    # The smoother remembers how loud the song was, with or
                    # without a scope, so only the others may start there.
                    if kind != "paw:smooth":
                        same(played(song, x, len(x) - later, later), whole[later:])
                    fails(self, same, whole[S // 2 + 8 :], whole[S // 2 + 7 : -1])

    def test_a_scope_changed_while_playing_neither_drops_out_nor_doubles(self):
        x = stereo(tone(1.0, 220.0, -6.0))

        def check(y):
            size = S // 100
            levels = [rms_db(y[a : a + size]) - rms_db(x[a : a + size]) for a in range(S // 10, len(y) - size, size)]
            assert -12.6 < min(levels) and max(levels) < 0.1, f"the level runs from {min(levels):.1f} to {max(levels):.1f} dB"

        for before, after in (("stereo", "attack"), ("attack", "stereo"), ("sustain", "attack"), ("mid", "sustain")):
            with self.subTest((before, after)):
                core = core_host.Core(wasm())
                node = core.load(one(stage("paw:trim", gain_db=-12.0, scope=before)))["tools"][0]["node"]
                y = _knob_move(core, x, node, "scope", float(("stereo", "mid", "side", "left", "right", "attack", "sustain").index(after)))
                check(y)
                core = core_host.Core(wasm())
                node = core.load(one(stage("paw:smooth", amount=0.0, auto_level=False, scope=before)))["tools"][0]["node"]
                y = _knob_move(core, x, node, "scope", float(("stereo", "mid", "side", "left", "right", "attack", "sustain").index(after)))
                same(y, x[: len(y)])
        fails(self, check, np.where((np.arange(len(x)) // (S // 4) == 2)[:, None], 0, x))
        fails(self, check, x * 2)

    def test_a_scope_changed_by_loading_the_song_again_passes_every_sample(self):
        x = stereo(tone(1.0, 220.0, -6.0))
        for before, after in (("stereo", "attack"), ("attack", "stereo"), ("attack", "sustain")):
            with self.subTest((before, after)):
                songs = [one(stage("paw:smooth", amount=0.0, auto_level=False, scope=scope)) for scope in (before, after)]
                y = reloaded(x, *songs)
                same(y, x[: len(y)])
        fails(self, same, reloaded(x, one(stage("paw:trim")), one(stage("paw:trim", gain_db=-12.0)))[-4800:], x[-4800:])

    def test_load(self):
        x = np.tile(material(), (4, 1))[: 10 * S]
        for scope in ("stereo", "attack"):
            mean, p99 = load([stage("paw:trim", gain_db=-3.0, scope=scope)], x)
            print(f"\n  a gain on {scope}: {mean:.3f} % mean, {p99:.3f} % p99 per instance", end="")


if __name__ == "__main__":
    unittest.main()
