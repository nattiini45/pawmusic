"""paw:breath through the real core: planted breaths and pops are lowered and
found, consonants and vowels are left alone, the same at every level. Each check
also runs against a planted fake that must fail it. All material is made here."""
import unittest

import numpy as np
from scipy.signal import butter, sosfilt, sosfiltfilt

from core_shape_common import S, apply, core_host, fails, lin, live_is_export, load, one, ramp, rms_db, scaled, sharp, stage, stereo, vowel, wasm

KIND = "paw:breath"


def breath(seconds, level_db=-34.0, seed=11):
    """An intake of air: soft noise around 1.5 kHz that swells and fades."""
    n = int(seconds * S)
    noise = np.random.default_rng(seed).standard_normal(n)
    x = sosfilt(butter(2, [500, 2800], "bandpass", fs=S, output="sos"), noise)
    return scaled(x * np.sin(np.linspace(0.15, np.pi - 0.15, n)), level_db)


def stop(level_db=-24.0, seed=21):
    """A "t" or "k": a 15 ms burst of bright noise."""
    n = int(0.015 * S)
    noise = np.random.default_rng(seed).standard_normal(n)
    x = sosfilt(butter(2, [2500, 7000], "bandpass", fs=S, output="sos"), noise)
    return scaled(x * np.exp(-np.arange(n) / (0.004 * S)), level_db)


def thump(level_db=-12.0):
    """The air of a "p" on the microphone: 40 ms of very low sound."""
    n = int(0.045 * S)
    t = np.arange(n) / S
    return scaled(np.sin(2 * np.pi * 55 * t) * np.sin(np.linspace(0, np.pi, n)), level_db)


def phrase(level=0.0, seed=1):
    """breath, gap, vowel, s, vowel, t, vowel, pause; then "p" with its thump.
    Returns the voice and where everything is."""
    marks = {"breath": [], "vowel": [], "s": [], "t": [], "pop": []}
    parts, at = [], 0

    def add(sound, kind=None):
        nonlocal at
        if kind:
            marks[kind].append((at, at + len(sound)))
        parts.append(sound)
        at += len(sound)

    rest = lambda s: np.zeros(int(s * S))
    add(rest(0.2))
    for k in range(3):
        add(breath(0.28, -34 + level, seed + k), "breath")
        add(rest(0.06))
        add(vowel(0.5, 125 + 10 * k, -14 + level), "vowel")
        add(sharp(0.11, level_db=-22 + level, seed=seed + 40 + k), "s")
        add(vowel(0.35, 150, -15 + level), "vowel")
        add(rest(0.05))
        add(stop(-24 + level, seed + 60 + k), "t")
        add(vowel(0.4, 135, -14 + level), "vowel")
        add(rest(0.35))
    low = thump(-12 + level)
    onset = vowel(0.5, 130, -14 + level)
    burst = np.zeros(max(len(low), len(onset)))
    burst[: len(low)] += low
    burst[: len(onset)] += onset
    burst[: int(0.012 * S)] += stop(-20 + level, seed + 90)[: int(0.012 * S)]
    marks["pop"].append((at, at + len(low)))
    add(burst)
    add(rest(0.3))
    x = np.concatenate(parts)
    noise_floor = np.random.default_rng(seed + 99).standard_normal(len(x)) * lin(-85 + level)
    return stereo(x + noise_floor), marks


def plain(x, kind=KIND, **params):
    if kind != "paw:gate":
        params["auto_level"] = False
    return apply(kind, x, **params)


def change(y, x, a, b, band=None):
    if band:
        sos = butter(4, band, "bandpass" if isinstance(band, list) else "lowpass", fs=S, output="sos")
        y, x = sosfiltfilt(sos, y.astype(np.float64), axis=0), sosfiltfilt(sos, x.astype(np.float64), axis=0)
    return rms_db(y[a:b]) - rms_db(x[a:b])


def check_breaths(kind=KIND, **params):
    """Breaths down by about 12 dB; vowels, "s" and "t" untouched."""
    x, marks = phrase()
    y = plain(x, kind, **params)
    edge = int(0.04 * S)
    cuts = [-change(y, x, a + edge, b - edge) for a, b in marks["breath"]]
    others = {name: max(abs(change(y, x, a + 96, b - 96)) for a, b in marks[name]) for name in ("vowel", "s", "t")}
    assert min(cuts) >= 9.0, f"a breath is only lowered by {min(cuts):.2f} dB"
    assert max(others.values()) < 0.5, f"other sounds change: " + ", ".join(f"{k} {v:.2f} dB" for k, v in others.items())
    return cuts, others


def check_pops(kind=KIND, **params):
    """The thump of the "p" goes down; what is above 500 Hz stays."""
    x, marks = phrase()
    y = plain(x, kind, **params)
    a, b = marks["pop"][0]
    low = -change(y, x, a + 240, b - 240, 90)
    body = abs(change(y, x, a, b, [600, 6000]))
    words = max(abs(change(y, x, s + 960, e - 960, [80, 300])) for s, e in marks["vowel"])
    assert low >= 7.0, f"the pop is only lowered by {low:.2f} dB"
    assert body < 0.5 and words < 0.5, f"above the pop {body:.2f} dB, low range of the vowels {words:.2f} dB"
    return low, body, words


def found(x, **params):
    """The stretches the tool marks, read from the core: {kind: [(start_s, end_s)]}."""
    y = apply(KIND, x, auto_level=False, listen="marks", **params)
    out = {}
    for name, c in (("breath", 0), ("pop", 1)):
        on = np.concatenate([[0], (y[:, c] > 0.5).astype(int), [0]])
        edges = np.flatnonzero(np.diff(on))
        out[name] = [(edges[k] / S, edges[k + 1] / S) for k in range(0, len(edges), 2)]
    return out


def quiet_stretches(x):
    """The fake finder: marks every quiet stretch, judged by level alone."""
    quiet = np.array([rms_db(x[a : a + 480]) < -26.0 for a in range(0, len(x) - 480, 480)])
    on = np.concatenate([[0], quiet.astype(int), [0]])
    edges = np.flatnonzero(np.diff(on))
    return {"breath": [(edges[k] / 100, edges[k + 1] / 100) for k in range(0, len(edges), 2)], "pop": []}


def check_positions(finder=found):
    x, marks = phrase()
    got = finder(x)
    assert len(got["breath"]) == len(marks["breath"]), f"{len(got['breath'])} breaths, {len(marks['breath'])} planted"
    worst = 0.0
    for (start, end), (a, b) in zip(got["breath"], marks["breath"]):
        worst = max(worst, abs(start - a / S), abs(end - b / S))
    assert worst < 0.06, f"a breath edge is {1000 * worst:.0f} ms off"
    assert len(got["pop"]) == 1, f"{len(got['pop'])} pops, 1 planted"
    assert abs(got["pop"][0][0] - marks["pop"][0][0] / S) < 0.04, "the pop is not where it was planted"
    return worst


def check_marks(render=plain):
    """A mark keeps a found breath, another lowers a stretch that was not found."""
    x, marks = phrase()
    a, b = marks["breath"][0]
    kept = render(x, marks=[{"id": "k", "from_s": a / S - 0.1, "to_s": b / S + 0.05, "action": "keep"}])
    assert abs(change(kept, x, a + 1920, b - 1920)) < 0.1, "a kept breath changed"
    a2, b2 = marks["breath"][1]
    assert -change(kept, x, a2 + 1920, b2 - 1920) > 9.0, "the next breath was kept too"
    v, _ = marks["vowel"][0]
    added = render(x, marks=[{"id": "m", "from_s": (v + 4800) / S, "to_s": (v + 14400) / S, "action": "breath"}])
    assert -change(added, x, v + 7200, v + 12000) > 11.0, "the added mark lowered nothing"


def check_measured_twice(kind=KIND):
    """With auto level the song is measured a second time, with the stored loudness."""
    core = core_host.Core(wasm())
    core.load(one(stage(kind, auto_level=True)))
    x = phrase()[0]
    core.process([x], 0, len(x))
    assert core.call("paw_solve") == 1, "measured once only"


def check_brought_to(mode="brought to"):
    """A loud and a soft breath end at the same level; a fixed amount keeps them apart."""
    parts, marks, at = [np.zeros(int(0.2 * S))], [], int(0.2 * S)
    for k, level in enumerate((-28.0, -36.0, -28.0, -36.0)):
        for sound, is_breath in ((breath(0.28, level, 3 + k), True), (np.zeros(int(0.06 * S)), False), (vowel(0.6, 130, -14), False), (np.zeros(int(0.3 * S)), False)):
            if is_breath:
                marks.append((at, at + len(sound)))
            parts.append(sound)
            at += len(sound)
    x = stereo(np.concatenate(parts))
    y = plain(x, breath_mode=mode, breath_to_db=-34.0)
    middle = [rms_db(y[a + (b - a) // 3 : b - (b - a) // 3]) for a, b in marks]
    cuts = [rms_db(x[a + (b - a) // 3 : b - (b - a) // 3]) - m for (a, b), m in zip(marks, middle)]
    apart = max(middle) - min(middle)
    assert apart < 2.5 and min(cuts) > 2.0, f"the breaths end {apart:.2f} dB apart, cut by " + ", ".join(f"{c:.1f}" for c in cuts)
    return apart, cuts


def check_amount_and_listening(nothing=0.0, listen="removed"):
    x, _ = phrase()
    np.testing.assert_array_equal(plain(x, amount=nothing)[: len(x)], x)
    y = plain(x)
    removed = plain(x, listen=listen)
    assert float(np.abs(removed + y - x).max()) < 1e-6, "what is heard is not what was taken"


class BreathTests(unittest.TestCase):
    def test_breaths_go_down_and_consonants_stay(self):
        cuts, others = check_breaths()
        print(f"\n  breaths lowered {min(cuts):.1f} to {max(cuts):.1f} dB; most change elsewhere " + ", ".join(f"{k} {v:.3f}" for k, v in others.items()) + " dB", end="")
        # A gate also lowers the quiet consonants.
        fails(self, check_breaths, "paw:gate", open_db=-28.0, close_db=-30.0, range_db=12.0)

    def test_pops_lose_their_thump_and_keep_the_consonant(self):
        low, body, words = check_pops()
        print(f"\n  pop lowered {low:.1f} dB below 90 Hz, {body:.3f} dB change above it", end="")
        # A high pass takes the low range out of every word.
        fails(self, check_pops, "paw:eq", bands=[{"id": "a", "type": "highpass", "hz": 150.0, "slope": "24"}])

    def test_the_positions_are_found_where_they_were_planted(self):
        worst = check_positions()
        print(f"\n  breath edges found within {1000 * worst:.0f} ms", end="")
        fails(self, check_positions, quiet_stretches)

    def test_the_same_at_every_level(self):
        loud, marks = phrase(0.0)
        quiet, _ = phrase(-24.0)
        a, b = found(loud), found(quiet)
        for name in ("breath", "pop"):
            self.assertEqual(len(a[name]), len(b[name]), (name, a, b))
            for (s1, e1), (s2, e2) in zip(a[name], b[name]):
                self.assertLess(max(abs(s1 - s2), abs(e1 - e2)), 0.011)
        # A fixed threshold finds a different number on the quiet line.
        def gate(x):
            return float(np.mean(np.abs(plain(x, "paw:gate", open_db=-40.0, close_db=-42.0, range_db=12.0)) / (np.abs(x) + 1e-12) < 0.5))

        self.assertGreater(abs(gate(loud) - gate(quiet)), 0.1)

    def test_marks_by_hand_keep_or_add(self):
        check_marks()
        fails(self, check_marks, lambda x, **params: plain(x))

    def test_the_song_is_measured_twice_with_auto_level(self):
        check_measured_twice()
        fails(self, check_measured_twice, "paw:deess")

    def test_breaths_can_be_brought_to_one_level(self):
        apart, cuts = check_brought_to()
        print(f"\n  loud and soft breaths end {apart:.2f} dB apart (cut {min(cuts):.1f} to {max(cuts):.1f} dB)", end="")
        fails(self, check_brought_to, "lowered by")

    def test_amount_and_listening(self):
        check_amount_and_listening()
        fails(self, check_amount_and_listening, nothing=50.0)
        fails(self, check_amount_and_listening, listen="off")

    def test_live_gets_the_same_samples_from_the_stored_values(self):
        x, _ = phrase()
        song = one(stage(KIND, auto_level=True))
        live_is_export(song, x)
        fails(self, live_is_export, song, x, stored=False)

    def test_load(self):
        x = np.tile(phrase()[0], (2, 1))[: 10 * S]
        mean, p99 = load([stage(KIND)], x)
        print(f"\n  breath: {mean:.3f} % mean, {p99:.3f} % p99 per instance", end="")


if __name__ == "__main__":
    unittest.main()
