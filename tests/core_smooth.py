"""paw:smooth through the real core: planted ringing and moving tones are tamed
where and when they are, the rest stays, at any level. Each check also runs
against a planted fake that must fail it. All material is made here."""
import unittest

import numpy as np
from scipy.ndimage import maximum_filter1d, minimum_filter1d
from scipy.signal import butter, iirpeak, lfilter, sosfiltfilt

from core_shape_common import S, apply, fails, lin, live_is_export, load, one, rms_db, run, stage, stereo, vowel

KIND = "paw:smooth"
DELAY = 2560


def pink(seconds, level_db=-24.0, seed=2):
    """Noise with equal power per octave."""
    n = int(seconds * S)
    spec = np.fft.rfft(np.random.default_rng(seed).standard_normal(n))
    spec[1:] /= np.sqrt(np.arange(1, len(spec)))
    spec[0] = 0
    x = np.fft.irfft(spec, n)
    return x * lin(level_db) / np.sqrt(np.mean(x**2))


def plain(x, kind=KIND, **params):
    return apply(kind, x, auto_level=False, **params)


def band(x, lo, hi, a=0, b=None):
    y = sosfiltfilt(butter(4, [lo, hi], "bandpass", fs=S, output="sos"), x[:, 0].astype(np.float64))
    return rms_db(y[a:b])


def moving(seconds=4.0, level=0.0):
    """Pink noise with a whistling tone that jumps between 2 and 5 kHz twice a second."""
    n = int(seconds * S)
    x = pink(seconds, -24.0 + level)
    t = np.arange(n) / S
    hz = np.where((t % 1.0) < 0.5, 2000.0, 5000.0)
    x = x + lin(-24.0 + level) * np.sin(2 * np.pi * np.cumsum(hz) / S)
    return stereo(x)


def check_moving(kind=KIND, **params):
    """Each tone is lowered while it sounds; where it is not, that range stays."""
    x = moving()
    y = plain(x, kind, **params)
    cuts, stays = [], []
    for k in range(2, 8):
        a, b = int((k * 0.5 + 0.12) * S), int((k * 0.5 + 0.48) * S)
        here, away = (2000, 5000) if k % 2 == 0 else (5000, 2000)
        cuts.append(band(x, here * 0.98, here * 1.02, a, b) - band(y, here * 0.98, here * 1.02, a, b))
        stays.append(abs(band(y, away * 0.9, away * 1.1, a, b) - band(x, away * 0.9, away * 1.1, a, b)))
    other = abs(band(y, 300, 900, S) - band(x, 300, 900, S))
    assert min(cuts) >= 6.0, f"a tone is only lowered by {min(cuts):.2f} dB"
    assert max(stays) < 1.0 and other < 0.5, f"elsewhere changes: {max(stays):.2f} dB where the tone is not, {other:.2f} dB at 300 to 900 Hz"
    return cuts, stays, other


def ringing(level=0.0, seconds=3.0):
    """Noise with one sharp resonance at 2.8 kHz."""
    base = pink(seconds, -24.0 + level)
    b, a = iirpeak(2800, 30, fs=S)
    return stereo(base + 3.0 * lfilter(b, a, base))


def reduction(x, y, hz, width=0.02):
    return band(x, hz * (1 - width), hz * (1 + width), S // 2) - band(y, hz * (1 - width), hz * (1 + width), S // 2)


def check_levels(kind=KIND, **params):
    a, b = ringing(0.0), ringing(-30.0)
    x, y = plain(a, kind, **params), plain(b, kind, **params)
    worst = 0.0
    for hz in (500, 2800, 6000):
        worst = max(worst, abs(reduction(a, x, hz, 0.1) - reduction(b, y, hz, 0.1)))
    assert worst < 0.1, f"the change differs by {worst:.3f} dB between levels"
    return worst


def check_ringing(kind=KIND, **params):
    x = ringing()
    y = plain(x, kind, **params)
    cut = reduction(x, y, 2800)
    others = max(abs(reduction(x, y, hz, 0.15)) for hz in (400, 1000, 7000))
    assert cut > 5.0 and others < 0.5, f"resonance lowered {cut:.2f} dB, elsewhere {others:.2f} dB"
    return cut, others


def check_vowels(pitches, render=plain):
    """Sung vowels change by less than half a dB."""
    moved = []
    for hz in pitches:
        x = stereo(vowel(1.5, hz, -14))
        y = render(x)
        moved.append(rms_db(y[S // 10 : len(x) - 2400]) - rms_db(x[S // 10 : len(x) - 2400]))
    assert max(map(abs, moved)) < 0.5, "vowels change by " + ", ".join(f"{hz} Hz {m:+.2f} dB" for hz, m in zip(pitches, moved))
    return moved


VOWELS = {
    "a": ((700, 90), (1220, 110), (2600, 160)),
    "i": ((280, 60), (2250, 100), (2890, 150)),
    "u": ((310, 60), (870, 90), (2250, 140)),
    "e": ((500, 70), (1800, 100), (2500, 140)),
    "o": ((450, 70), (800, 80), (2830, 150)),
}
PITCHES = (80, 95, 110, 130, 147, 185, 220, 262, 330, 392, 440, 523, 660, 784, 880, 1000)


def sung(f0, name, vibrato):
    return stereo(vowel(1.5, f0, -14, VOWELS[name], vibrato, folded=False))


def moved(x, y):
    return rms_db(y[S // 10 : len(x) - 2400]) - rms_db(x[S // 10 : len(x) - 2400])


def check_sung(render=plain, pitches=PITCHES, names="aiueo", vibratos=(0.0, 0.015, 0.03)):
    """Five vowels over the range of a voice, straight and with vibrato, change
    by less than half a dB. Returns the worst."""
    worst = (0.0, None)
    for f0 in pitches:
        for name in names:
            for vibrato in vibratos:
                x = sung(f0, name, vibrato)
                change = moved(x, render(x))
                if abs(change) >= abs(worst[0]):
                    worst = (change, f"{name} at {f0} Hz, vibrato {vibrato}")
    assert abs(worst[0]) < 0.5, f"a vowel changes by {worst[0]:+.2f} dB ({worst[1]})"
    return worst


def melody(name, notes, seconds, gap):
    """Notes sung one after the other, with `gap` seconds between them."""
    parts = []
    for f0 in notes:
        parts.append(vowel(seconds, f0, -14, VOWELS[name], 0.015, folded=False))
        parts.append(np.zeros(int(gap * S)))
    return stereo(np.concatenate(parts))


def check_melodies(render=plain, limit=0.5):
    """The same from one note into the next."""
    worst = (0.0, None)
    for name in "aiueo":
        for notes, seconds, gap in (((220, 262, 330, 392, 440, 523, 440, 330), 0.25, 0.0), ((440, 587, 880, 659, 784, 988, 523, 392), 0.18, 0.02), ((110, 165, 220, 147, 196, 131), 0.3, 0.05)):
            x = melody(name, notes, seconds, gap)
            change = moved(x, render(x))
            if abs(change) >= abs(worst[0]):
                worst = (change, f"{name} from {notes[0]} Hz")
    assert abs(worst[0]) < limit, f"a melody changes by {worst[0]:+.2f} dB ({worst[1]})"
    return worst


# Sung pitch and the harmonic a narrow resonance is planted on.
PLANTED = ((110, 4180), (220, 3300), (220, 4180), (330, 4290))


def check_planted(render=plain, least=2.0):
    """A narrow resonance inside a sung vowel is still lowered, and the voice
    around it stays."""
    cuts = []
    for f0, hz in PLANTED:
        base = vowel(1.5, f0, -14, vibrato=0.0, folded=False)
        b, a = iirpeak(hz, 60, fs=S)
        x = stereo(base + 8.0 * lfilter(b, a, base))
        y = render(x)
        cuts.append(reduction(x, y, hz))
        low = band(x, 200, 1500, S // 2) - band(y, 200, 1500, S // 2)
        assert abs(low) < 0.5, f"at {f0} Hz the voice below 1.5 kHz changes by {low:.2f} dB"
    assert min(cuts) >= least, "a planted resonance is only lowered by " + ", ".join(f"{c:.1f}" for c in cuts) + " dB"
    return cuts


def envelope_only(x):
    """A planted fake: every bin against the envelope around it and nothing else,
    which is how the smoother judged before it knew a note from ringing."""
    size, hop, bins = 2048, 512, 1025
    window = np.sqrt(np.hanning(size + 1)[:-1])
    k = np.arange(bins)
    reach = 2 ** (2 ** -1.2925)
    lo = np.minimum((k / reach).astype(int), np.maximum(k - 4, 0))
    hi = np.minimum(np.maximum((k * reach + 1).astype(int), k + 5), bins)
    half = 1 + k // 72
    a, b = np.maximum(k - half, 0), np.minimum(k + half + 1, bins)

    def mean(v, a, b):
        total = np.concatenate([[0], np.cumsum(v)])
        return (total[b] - total[a]) / (b - a)

    mono = x[:, 0].astype(np.float64)
    out = np.zeros(len(x))
    gain, held = np.zeros(bins), None
    for at in range(0, len(x) - size, hop):
        spec = np.fft.rfft(mono[at : at + size] * window)
        power = np.abs(spec) ** 2
        held = power if held is None else held + 0.41 * (power - held)
        level = 10 * np.log10(mean(held, a, b) + 1e-20)
        envelope = minimum_filter1d(maximum_filter1d(level, 63, mode="mirror"), 63, mode="mirror")
        over = envelope - mean(envelope, lo, hi) - 2.0
        want = np.where((over > 0) & (level > level.max() - 60), -np.minimum(over, 12.0), 0.0)
        want[0] = 0
        gain += np.where(np.abs(want) > np.abs(gain), 0.38, 0.065) * (want - gain)
        out[at : at + size] += np.fft.irfft(spec * (10 ** (gain / 20) - 1)) * window * 0.5
    return stereo(mono + out)


def check_noise_and_nothing(render=plain):
    x = moving()
    np.testing.assert_array_equal(render(x, amount=0.0)[: len(x)], x)
    noise = stereo(pink(3.0))
    y = render(noise)
    for hz in (150, 600, 2500, 9000):
        assert abs(reduction(noise, y, hz, 0.3)) < 0.5, f"plain noise changes at {hz} Hz"


def check_hole(direction="both"):
    base = pink(3.0)
    x = stereo(sosfiltfilt(butter(4, [1700, 2300], "bandstop", fs=S, output="sos"), base))
    cut = -reduction(x, plain(x, sharpness=0.0), 2000, 0.05)
    both = -reduction(x, plain(x, sharpness=0.0, mode=direction), 2000, 0.05)
    assert cut < 0.3 and both > 3.0, f"hole: cut only {cut:+.2f} dB, other direction {both:+.2f} dB"
    return cut, both


def check_amounts(render=plain):
    x = ringing()
    assert abs(reduction(x, render(x, mid_amount=0.0, split_high_hz=6000.0), 2800)) < 0.3, "mids at 0 still cut"
    assert abs(reduction(x, render(x, hi_hz=1500.0), 2800)) < 0.3, "a cut outside the action range"
    assert reduction(x, render(x, mid_amount=200.0, range_db=24.0), 2800) > reduction(x, render(x), 2800) + 1.0, "more amount cuts no more"


def check_own_average(target="own average"):
    base = pink(8.0)
    t = np.arange(len(base)) / S
    # A steady whistle belongs to the track; a new one does not.
    steady = lin(-30) * np.sin(2 * np.pi * 700 * t)
    new = lin(-30) * np.sin(2 * np.pi * 3100 * t) * ((t > 6.0) & (t < 6.4))
    x = stereo(base + steady + new)
    y = plain(x, target=target)
    a, b = int(6.1 * S), int(6.35 * S)
    cut_new = band(x, 3040, 3160, a, b) - band(y, 3040, 3160, a, b)
    cut_steady = band(x, 686, 714, a, b) - band(y, 686, 714, a, b)
    assert cut_new > 5.0 and abs(cut_steady) < 1.0, f"new tone {cut_new:.2f} dB, steady tone {cut_steady:.2f} dB"
    return cut_new, cut_steady


def check_targets(reference_target="reference", range_target="range"):
    dull = pink(4.0)
    bright = sosfiltfilt(butter(1, 2500, "highpass", fs=S, output="sos"), pink(4.0, seed=9))
    x = stereo(dull + 1.5 * bright)
    reference = stereo(pink(4.0, seed=5))
    out = run({"bpm": 120, "tracks": {"T": {"fx": [stage(KIND, auto_level=False, target=reference_target, sharpness=0.0, sensitivity=80.0, key={"track": "K"})]}, "K": {}}}, {"T": x, "K": reference})["T"]

    def tilt(sig):
        return band(sig, 4000, 12000, S) - band(sig, 150, 600, S)

    before, after, wanted = tilt(x), tilt(out), tilt(reference)
    ranged = tilt(plain(x, target=range_target, tilt_db_oct=-3.0, width_db=2.0, sharpness=0.0))
    assert after - wanted < (before - wanted) * 0.6, f"toward the reference only {before:.1f} to {after:.1f} (reference {wanted:.1f})"
    assert ranged < before - 2.0, f"toward the range only {before:.1f} to {ranged:.1f}"
    return before, after, wanted, ranged


def ringing_hits():
    """Short hits with a ring of their own at 4 kHz, over quiet noise."""
    rng = np.random.default_rng(6)
    burst = np.zeros(3 * S)
    b, a = iirpeak(4000, 12, fs=S)
    starts = range(S // 2, 3 * S - 4800, S // 2)
    for at in starts:
        hit = rng.standard_normal(2400)
        burst[at : at + 2400] += (hit + 6.0 * lfilter(b, a, hit)) * np.exp(-np.arange(2400) / 900.0) * lin(-14)
    return stereo(burst + pink(3.0, -50.0)), starts


def check_attacks(render=plain):
    x, starts = ringing_hits()

    def lost(keep):
        y = render(x, keep_attacks=keep, speed=100.0)
        return float(np.mean([band(x, 3800, 4200, at, at + 960) - band(y, 3800, 4200, at, at + 960) for at in starts]))

    kept, not_kept = lost(100.0), lost(0.0)
    assert kept < not_kept - 1.0, f"the start of a hit loses {kept:.2f} dB with keep attacks, {not_kept:.2f} dB without"
    return kept, not_kept


def check_difference(listen="difference"):
    x, _ = ringing_hits()
    y = plain(x)
    heard = plain(x, listen=listen)
    assert float(np.abs(x + heard - y).max()) < 1e-6, "what is heard is not the change"


class SmoothTests(unittest.TestCase):
    def test_a_sharp_resonance_is_tamed_and_the_rest_stays(self):
        cut, others = check_ringing()
        print(f"\n  resonance lowered {cut:.1f} dB, elsewhere {others:.2f} dB", end="")
        fails(self, check_ringing, "paw:comp", threshold_db=-30.0, ratio=4.0)

    def test_low_voices_are_left_alone(self):
        moved = check_vowels((90, 130))
        print(f"\n  vowels at 90 and 130 Hz move {moved[0]:+.2f} and {moved[1]:+.2f} dB", end="")
        fails(self, check_vowels, (90, 130), lambda x: plain(x, "paw:eq", bands=[{"id": "a", "hz": 700.0, "db": -6.0, "q": 1.0}]))

    def test_every_voice_is_left_alone_against_its_own_average(self):
        check_vowels((90, 130, 220, 330, 600), lambda x: plain(x, target="own average"))
        fails(self, check_vowels, (220, 330), lambda x: plain(x, target="range", width_db=0.0))

    def test_higher_voices_are_left_alone(self):
        check_vowels((220, 330, 600))
        fails(self, check_vowels, (220, 330, 600), envelope_only)

    def test_sung_vowels_over_the_whole_range_are_left_alone(self):
        change, where = check_sung()
        print(f"\n  five vowels at {PITCHES[0]} to {PITCHES[-1]} Hz move at most {change:+.2f} dB ({where})", end="")
        fails(self, check_sung, envelope_only)

    def test_notes_that_follow_each_other_are_left_alone(self):
        change, where = check_melodies()
        print(f"\n  melodies move at most {change:+.2f} dB ({where})", end="")
        fails(self, check_melodies, envelope_only)

    def test_a_resonance_planted_in_a_vowel_is_still_tamed(self):
        cuts = check_planted()
        print("\n  planted in a vowel, lowered " + ", ".join(f"{c:.1f}" for c in cuts) + " dB", end="")
        fails(self, check_planted, lambda x: x)
        fails(self, check_planted, lambda x: plain(x, "paw:eq", bands=[{"id": "a", "hz": 3300.0, "db": -6.0, "q": 4.0}]))

    def test_moving_tones_are_followed_and_a_static_cut_cannot(self):
        cuts, stays, other = check_moving()
        print(f"\n  moving tones lowered {min(cuts):.1f} to {max(cuts):.1f} dB; elsewhere {max(stays):.2f} / {other:.2f} dB", end="")
        fails(self, check_moving, "paw:eq", bands=[{"id": "a", "hz": 2000.0, "db": -9.0, "q": 8.0}, {"id": "b", "hz": 5000.0, "db": -9.0, "q": 8.0}])

    def test_the_same_at_every_level(self):
        worst = check_levels()
        print(f"\n  loud against 30 dB quieter: {worst:.3f} dB", end="")
        fails(self, check_levels, "paw:comp", threshold_db=-30.0, ratio=4.0)

    def test_neutral_and_plain_noise(self):
        check_noise_and_nothing()
        fails(self, check_noise_and_nothing, lambda x, **params: plain(x, "paw:comp", threshold_db=-40.0, ratio=4.0))

    def test_both_directions_fill_a_hole_that_cut_only_leaves(self):
        cut, both = check_hole()
        print(f"\n  hole: cut only {cut:+.2f} dB, both ways {both:+.2f} dB", end="")
        fails(self, check_hole, "cut")

    def test_amounts_and_action_range(self):
        check_amounts()
        fails(self, check_amounts, lambda x, **params: plain(x))

    def test_own_average_reacts_to_what_is_new(self):
        new, steady = check_own_average()
        print(f"\n  own average: new tone {new:.1f} dB, steady tone {steady:.2f} dB", end="")
        fails(self, check_own_average, "neighbours")

    def test_a_reference_on_the_key_and_a_tonal_range(self):
        before, after, wanted, ranged = check_targets()
        print(f"\n  brightness {before:.1f}: toward reference {after:.1f} (reference {wanted:.1f}), toward range {ranged:.1f}", end="")
        fails(self, check_targets, reference_target="neighbours")
        fails(self, check_targets, range_target="neighbours")

    def test_attacks_are_kept(self):
        kept, not_kept = check_attacks()
        print(f"\n  the first 20 ms of a ringing hit lose {kept:.2f} dB with keep attacks, {not_kept:.2f} dB without", end="")
        fails(self, check_attacks, lambda x, **params: plain(x, speed=100.0))

    def test_the_difference_is_what_changed(self):
        check_difference()
        fails(self, check_difference, "off")

    def test_auto_level_and_live_replay(self):
        x = moving()
        song = one(stage(KIND, amount=80.0, auto_level=True))
        live_is_export(song, x)
        fails(self, live_is_export, song, x, stored=False)

    def test_load(self):
        x = np.tile(moving(), (3, 1))[: 10 * S]
        for name, params in (("default", {}), ("own average", {"target": "own average"}), ("both ways, range", {"target": "range", "mode": "both"})):
            mean, p99 = load([stage(KIND, **params)], x)
            print(f"\n  smooth {name}: {mean:.3f} % mean, {p99:.3f} % p99 per instance", end="")


if __name__ == "__main__":
    unittest.main()
