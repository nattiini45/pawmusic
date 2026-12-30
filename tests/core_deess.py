"""paw:deess through the real core: finds planted sharp sounds, leaves vowels
alone, the same at every level. Each check also runs against a planted fake
that must fail it. All material is made here."""
import unittest

import numpy as np
from scipy.signal import butter, sosfiltfilt

from core_shape_common import S, apply, fails, lin, live_is_export, load, one, rms_db, sharp, stage, stereo, vowel

KIND = "paw:deess"
LOOK = 96


def line(level=0.0, seed=1):
    """A sung line: vowels with an "s" after each, the second half 18 dB quieter."""
    parts, marks, at = [], {"vowel": [], "sharp": []}, 0
    for k in range(6):
        down = -18.0 if k >= 3 else 0.0
        for name, sound in (("vowel", vowel(0.4, 120 + 15 * (k % 3), -14 + down + level)), ("sharp", sharp(0.14, level_db=-18 + down + level, seed=seed + k)), ("rest", np.zeros(int(0.1 * S)))):
            if name != "rest":
                marks[name].append((at, at + len(sound)))
            parts.append(sound)
            at += len(sound)
    return stereo(np.concatenate(parts)), marks


def band(x, lo=5200, hi=9500):
    return sosfiltfilt(butter(4, [lo, hi], "bandpass", fs=S, output="sos"), x[:, 0].astype(np.float64))


def plain(x, kind=KIND, **params):
    return apply(kind, x, auto_level=False, **params)


def measure(y, x, marks):
    """(smallest cut of any "s" in its range, largest change of any vowel, taken
    over the whole vowel and over its upper range alone, where dulling shows), dB."""
    by, bx = band(y), band(x)
    edge = int(0.02 * S)
    cuts = [rms_db(bx[a + edge : b - edge]) - rms_db(by[a + edge : b - edge]) for a, b in marks["sharp"]]
    upper_y, upper_x = band(y, 2000, 8000), band(x, 2000, 8000)
    moves = [max(abs(rms_db(y[a + edge : b - edge]) - rms_db(x[a + edge : b - edge])), abs(rms_db(upper_y[a + edge : b - edge]) - rms_db(upper_x[a + edge : b - edge]))) for a, b in marks["vowel"]]
    return cuts, moves


def check_finds(kind=KIND, **params):
    x, marks = line()
    cuts, moves = measure(plain(x, kind, **params), x, marks)
    assert min(cuts) >= 5.0, f"an s is only cut by {min(cuts):.2f} dB (all: {[round(c, 1) for c in cuts]})"
    assert max(moves) < 0.5, f"a vowel changes by {max(moves):.2f} dB"
    return cuts, moves


def check_levels(kind=KIND, **params):
    """The same cut on the loud line and on the same line 30 dB quieter."""
    loud, marks = line(0.0)
    quiet, _ = line(-30.0)
    a, b = plain(loud, kind, **params), plain(quiet, kind, **params)
    worst = 0.0
    for start in range(0, len(loud) - 240, 240):
        if rms_db(loud[start : start + 240]) > -50.0:
            here = rms_db(a[start : start + 240]) - rms_db(loud[start : start + 240])
            there = rms_db(b[start : start + 240]) - rms_db(quiet[start : start + 240])
            worst = max(worst, abs(here - there))
    assert worst < 0.2, f"the cut differs by {worst:.3f} dB between the loud and the quiet line"
    return worst


def check_amount(render=plain):
    x, marks = line()
    for amount, low, high in ((25.0, 2.0, 6.0), (50.0, 5.0, 8.5), (100.0, 9.0, 12.5)):
        cuts, _ = measure(render(x, amount=amount), x, marks)
        assert low <= np.mean(cuts) <= high, f"amount {amount}: mean cut {np.mean(cuts):.2f}"
    np.testing.assert_array_equal(render(x, amount=0.0)[: len(x)], x)


def check_split_and_whole(split_mode="split", whole_mode="whole"):
    """An "s" with a low tone under it: split leaves the tone, whole lowers it."""
    n = int(0.3 * S)
    x = stereo(np.concatenate([np.zeros(S // 10), sharp(0.3, level_db=-18) + lin(-30) * np.sin(2 * np.pi * 250 * np.arange(n) / S)]))
    low = lambda y: rms_db(sosfiltfilt(butter(4, 1000, "lowpass", fs=S, output="sos"), y[S // 10 + 2400 : -2400, 0].astype(np.float64)))
    split, whole = plain(x, mode=split_mode), plain(x, mode=whole_mode)
    assert abs(low(split) - low(x)) < 0.5, f"split moves the tone by {low(split) - low(x):.2f} dB"
    assert low(x) - low(whole) > 5.0, f"whole lowers the tone by only {low(x) - low(whole):.2f} dB"


def check_word(cut=0.0, render=plain):
    """One word set by hand: its "s" stays (or goes further), the others do not."""
    x, marks = line()
    a, b = marks["sharp"][1]
    y = render(x, words=[{"id": "w", "from_s": (a - 960) / S, "to_s": (b + 960) / S, "cut": cut}])
    cuts, _ = measure(y, x, marks)
    assert abs(cuts[1]) < 0.3, f"the word set to 0 is still cut by {cuts[1]:.2f} dB"
    assert min(cuts[0], cuts[2]) >= 5.0, f"the words beside it are cut by {cuts[0]:.2f} and {cuts[2]:.2f} dB"


def check_removed(listen="removed"):
    x, _ = line()
    y = plain(x)
    removed = plain(x, listen=listen)
    assert float(np.abs(removed + y - x).max()) < 1e-6, "what is heard is not what was taken"


class DeessTests(unittest.TestCase):
    def test_finds_every_s_and_leaves_the_vowels(self):
        cuts, moves = check_finds()
        print(f"\n  s cut {min(cuts):.1f} to {max(cuts):.1f} dB, vowels move at most {max(moves):.3f} dB", end="")
        # A static cut of the range lowers the s but also dulls the vowels.
        fails(self, check_finds, "paw:eq", bands=[{"id": "a", "type": "high_shelf", "hz": 2000.0, "db": -8.0}])

    def test_quiet_and_loud_lines_are_treated_alike(self):
        worst = check_levels()
        print(f"\n  loud against 30 dB quieter: {worst:.3f} dB worst", end="")
        fails(self, check_levels, "paw:comp", threshold_db=-30.0, ratio=4.0)

    def test_the_main_control(self):
        check_amount()
        fails(self, check_amount, lambda x, **params: plain(x))

    def test_one_word_can_be_set_by_hand(self):
        check_word()
        fails(self, check_word, cut=100.0)
        fails(self, check_word, render=lambda x, **params: plain(x))

    def test_split_and_whole(self):
        check_split_and_whole()
        fails(self, check_split_and_whole, split_mode="whole")
        fails(self, check_split_and_whole, whole_mode="split")

    def test_listening_to_what_is_removed(self):
        check_removed()
        fails(self, check_removed, listen="detector")

    def test_live_gets_the_same_samples_from_the_stored_values(self):
        x, _ = line()
        song = one(stage(KIND, auto_level=True))
        live_is_export(song, x)
        fails(self, live_is_export, song, x, stored=False)

    def test_load(self):
        x = np.tile(line()[0], (4, 1))[: 10 * S]
        for name, params in (("split", {}), ("whole", {"mode": "whole"}), ("auto level", {"auto_level": True})):
            mean, p99 = load([stage(KIND, **params)], x)
            print(f"\n  de-ess {name}: {mean:.3f} % mean, {p99:.3f} % p99 per instance", end="")


if __name__ == "__main__":
    unittest.main()
