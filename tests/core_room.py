"""paw:room on generated material: a voice and instruments that mask it.

What "clearer" and "clear" mean here, measured with a spectrum analysis of its
own (third octaves, 4096 samples), not with the tool's detector:

- **Audibility of the voice** follows the speech intelligibility index
  (ANSI S3.5-1997): in every third octave the voice counts from nothing, 15 dB
  under what covers it, to fully, 15 dB over it, and the bands are weighted by
  their importance for speech. What covers it is the sum of the other tracks,
  spread upward by 10 dB per third octave.
- **Covered cells** are where the voice sounds and another track is within
  12 dB of it or louder.
- **Clear** is every moment the voice is silent, and every range the voice never
  reaches: probe tones at 55 Hz and 15 kHz, and the hi-hats from 12.5 kHz up.

Every check also runs against a stand-in that must fail it: plain ducking
(paw:trim), a cut that is always on, and no processing at all.

Needs a built core (python engine/build.py).
"""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import os
import unittest
from functools import lru_cache
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf
from scipy import signal

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import core_host
import daw
import project

S = 48000
BAR = 2.0
DUR = 16.0
SINGING = [(2.0, 6.0), (10.0, 14.0)]
MASKERS = ("guitar", "pad", "bass", "hats")


def rms_to(x, db):
    loud = x[x != 0]
    return x / np.sqrt(np.mean(loud**2)) * 10 ** (db / 20)


def voice(dur=DUR, active=SINGING):
    """Sung syllables: harmonics shaped by vowel formants, with a few sharp consonants."""
    x = np.zeros(int(dur * S))
    r = np.random.default_rng(11)
    vowels = [
        [(700, 110, 1.0), (1150, 120, 0.6), (2600, 160, 0.3), (3500, 200, 0.2)],
        [(300, 90, 1.0), (2300, 130, 0.5), (3000, 170, 0.35), (3700, 200, 0.2)],
        [(500, 100, 1.0), (900, 110, 0.7), (2500, 160, 0.25), (3400, 200, 0.15)],
    ]
    sharp = signal.butter(4, [5000, 8000], "bandpass", fs=S, output="sos")
    for a, b in active:
        t = a
        while t < b - 0.15:
            d = min(r.uniform(0.18, 0.36), b - t)
            formants = vowels[r.integers(3)]
            f0 = r.choice([196, 220, 247, 262])
            m = int(d * S)
            tt = np.arange(m) / S
            phase = 2 * np.pi * np.cumsum(f0 * (1 + 0.012 * np.sin(2 * np.pi * 5.5 * tt))) / S
            syllable = np.zeros(m)
            for h in range(1, 40):
                if h * f0 > 6000:
                    break
                gain = sum(amp / np.sqrt(1 + ((h * f0 - f) / (width / 2)) ** 2) for f, width, amp in formants)
                syllable += gain * np.sin(h * phase) / h**0.4
            syllable *= np.minimum(1, tt / 0.02) * np.minimum(1, (d - tt) / 0.05)
            if r.random() < 0.4:
                k = int(0.07 * S)
                hiss = signal.sosfilt(sharp, r.standard_normal(k)) * np.hanning(k)
                syllable[:k] = syllable[:k] * 0.2 + hiss * 0.6
            i = int(t * S)
            x[i : i + m] += syllable[: len(x) - i]
            t += d + r.uniform(0.03, 0.09)
    return rms_to(x, -20)


def guitar():
    x = np.zeros(int(DUR * S))
    chords = [[110, 164.8, 220, 277.2, 329.6], [98, 146.8, 196, 246.9, 293.7], [87.3, 130.8, 174.6, 220, 261.6], [110, 164.8, 220, 261.6, 329.6]]
    for k in range(int(DUR / 0.5)):
        tt = np.arange(S // 2) / S
        strum = sum(np.sin(2 * np.pi * f * h * tt + h) * np.exp(-tt * (2 + h * 0.3)) / h**0.8 for f in chords[(k // 4) % 4] for h in range(1, 30) if f * h <= 5000)
        x[k * S // 2 : (k + 1) * S // 2] += strum * np.minimum(1, tt / 0.003)
    return rms_to(x, -18)


def pad():
    t = np.arange(int(DUR * S)) / S
    x = sum(np.sin(2 * np.pi * f * h * t + f * h) / h**1.2 for f in (220.0, 277.18, 329.63, 440.0) for h in range(1, 20) if f * h <= 3500)
    return rms_to(x, -22)


def bass():
    x = np.zeros(int(DUR * S))
    for k in range(int(DUR / BAR)):
        f = [55.0, 49.0, 43.65, 55.0][k % 4]
        tt = np.arange(int(BAR * S)) / S
        note = (np.sin(2 * np.pi * f * tt) + 0.4 * np.sin(4 * np.pi * f * tt)) * np.minimum(1, tt / 0.01) * np.minimum(1, (BAR - tt) / 0.02)
        x[k * len(tt) : (k + 1) * len(tt)] = note
    return rms_to(x, -18)


def hats():
    n = int(DUR * S)
    x = signal.sosfilt(signal.butter(8, 11000, "highpass", fs=S, output="sos"), np.random.default_rng(3).standard_normal(n))
    return rms_to(x * np.exp(-((np.arange(n) / S) % 0.25) / 0.04), -30)


def probe(hz, db, n=int(DUR * S)):
    return 10 ** (db / 20) * np.sin(2 * np.pi * hz * np.arange(n) / S)


@lru_cache(maxsize=1)
def parts():
    """The voice and four instruments, as they are."""
    return {"voice": voice(), "guitar": guitar(), "pad": pad(), "bass": bass(), "hats": hats()}


@lru_cache(maxsize=1)
def material():
    """The same parts with probe tones in the ranges the voice never reaches."""
    tracks = dict(parts())
    # Tones far under and far over everything the voice has.
    tracks["guitar"] = tracks["guitar"] + probe(55, -30) + probe(15000, -34)
    tracks["pad"] = tracks["pad"] + probe(55, -30) + probe(15000, -34)
    tracks["bass"] = tracks["bass"] + probe(15000, -34)
    return {k: v.astype(np.float32) for k, v in tracks.items()}


# ---- running the core ----

def stereo(x):
    return np.stack([x, x], axis=1).astype(np.float32)


def room(leads=("voice",), tool="paw:room", combine=None, **params):
    stage = {"fx": tool, "id": "r", "params": params}
    if leads:
        key = {"from": [{"track": name, "tap": "fader"} for name in leads]}
        if combine:
            key["combine"] = combine
        stage["key"] = key
    return stage


def song_of(tracks, stages, automation=None, faders=None):
    song = {"bpm": 120, "tracks": {name: {} for name in tracks}}
    for name, gain_db in (faders or {}).items():
        song["tracks"][name]["gain_db"] = gain_db
    for name, stage in stages.items():
        song["tracks"][name]["fx"] = [stage]
    for name, lanes in (automation or {}).items():
        song["tracks"][name]["automation"] = {"fx": lanes}
    return song


def run(tracks, stages, automation=None, faders=None):
    """The left channel of each track after its tools, with any delay removed."""
    n = len(next(iter(tracks.values())))
    inputs = {("track", k): stereo(v) for k, v in tracks.items()}
    out, receipt = core_host.render(song_of(tracks, stages, automation, faders), inputs, 0, n, kinds=("post",))
    if all(s["fx"] == "paw:room" for s in stages.values()):
        assert receipt["latency"] == 0, f"paw:room adds {receipt['latency']} samples of delay"
    return {k: out[("post", k)][:, 0] for k in tracks}


# ---- measuring ----

CENTRES = np.array([50 * 2 ** (k / 3) for k in range(26)])
NOMINAL = [50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000]
IMPORTANCE = {160: 0.0083, 200: 0.0095, 250: 0.0150, 315: 0.0289, 400: 0.0440, 500: 0.0578, 630: 0.0653, 800: 0.0711, 1000: 0.0818, 1250: 0.0844, 1600: 0.0882, 2000: 0.0898, 2500: 0.0868, 3150: 0.0844, 4000: 0.0771, 5000: 0.0527, 6300: 0.0364, 8000: 0.0185}
SIZE, STEP = 4096, 1024


def thirds(x):
    """Energy per third octave (rows) and frame (columns)."""
    f, _, z = signal.stft(np.asarray(x, dtype=np.float64), S, window="hann", nperseg=SIZE, noverlap=SIZE - STEP, boundary=None, padded=False)
    power = np.abs(z) ** 2 * 2
    return np.stack([power[(f >= c * 2 ** (-1 / 6)) & (f < c * 2 ** (1 / 6))].sum(0) for c in CENTRES])


def db(power):
    return 10 * np.log10(power + 1e-20)


def voiced(v):
    level = db(v)
    return (level > level.max(0) - 25) & (level > -60)


def audibility(v, others):
    cover = db(sum(others))
    spread = cover.copy()
    for k in range(1, 6):
        spread[k:] = np.maximum(spread[k:], cover[:-k] - 10 * k)
    weights = np.array([IMPORTANCE.get(f, 0.0) for f in NOMINAL])
    heard = np.clip((db(v) - spread + 15) / 30, 0, 1)
    return float((weights / weights.sum() @ heard[:, voiced(v).any(0)]).mean())


def silent_frames(x):
    """Frames at least 0.6 s after the voice stopped and 0.1 s before it starts."""
    frames = 1 + (len(x) - SIZE) // STEP
    quiet = np.ones(frames, bool)
    for i in range(frames):
        if np.abs(x[i * STEP : i * STEP + SIZE]).max() > 1e-4:
            quiet[max(0, i - int(0.1 * S / STEP)) : i + int(0.6 * S / STEP) + 1] = False
    return quiet


def lockin(x, hz, a, b, window=0.1):
    """Level of one tone in dB, window by window."""
    out = []
    for start in np.arange(a, b - window / 2, window):
        i, m = int(round(start * S)), int(window * S)
        w = np.hanning(m)
        turn = np.exp(-2j * np.pi * hz * (np.arange(m) + i) / S)
        out.append(20 * np.log10(abs(np.sum(x[i : i + m] * w * turn)) * 2 / w.sum() + 1e-12))
    return np.array(out)


def change(before, after, hz, a, b, window=0.1):
    return lockin(after, hz, a, b, window) - lockin(before, hz, a, b, window)


# ---- the checks ----

def check_covered_clearer(tracks, out):
    v = thirds(tracks["voice"])
    before = audibility(v, [thirds(tracks[k]) for k in MASKERS])
    after = audibility(v, [thirds(out[k]) for k in MASKERS])
    assert after - before >= 0.07, f"audibility of the voice {before:.3f} -> {after:.3f}"
    for name in ("guitar", "pad"):
        g = thirds(tracks[name])
        covered = voiced(v) & (db(g) > db(v) - 12)
        cut = float((db(g) - db(thirds(out[name])))[covered].mean())
        assert cut >= 3.0, f"{name}: covered cells are only cut by {cut:.2f} dB"


def check_clear_time(tracks, out):
    quiet = silent_frames(tracks["voice"])
    for name in MASKERS:
        g = db(thirds(tracks[name]))
        heard = (g > g.max() - 50) & (g > g.max(0) - 30) & quiet[None, :]
        worst = float(np.abs(db(thirds(out[name])) - g)[heard].max())
        assert worst <= 0.2, f"{name}: {worst:.2f} dB while the voice is silent"


CENTRES_HZ = [63 * 2 ** (k / 3) for k in range(-1, 24)]  # 50 Hz to 13 kHz
WINDOW = int(0.1 * S)


def tone_gain(tracks, stages, name):
    """The gain in dB the tool gives each third octave of one track, every 50 ms.

    Tiny tones are added to the track, once as they are and once upside down.
    Half the difference of the two results is what the tool did to the tones,
    with the rest of the track taken out."""
    n = len(tracks[name])
    t = np.arange(n) / S
    gain = np.full((len(CENTRES_HZ), (n - WINDOW) // (WINDOW // 2) + 1), np.nan)
    w = np.hanning(WINDOW)
    for group in range(3):  # an octave apart, so one tone is not read as another
        which = range(group, len(CENTRES_HZ), 3)
        tones = sum(10 ** (-55 / 20) * np.sin(2 * np.pi * CENTRES_HZ[i] * t + i) for i in which).astype(np.float32)
        up, down = (run(tracks | {name: tracks[name] + sign * tones}, stages)[name].astype(np.float64) for sign in (1, -1))
        for i in which:
            turn = w * np.exp(-2j * np.pi * CENTRES_HZ[i] * t[:WINDOW])
            for j in range(gain.shape[1]):
                a = j * WINDOW // 2
                phase = np.exp(-2j * np.pi * CENTRES_HZ[i] * t[a])
                got = abs(np.sum((up - down)[a : a + WINDOW] / 2 * turn * phase))
                gain[i, j] = 20 * np.log10(got / abs(np.sum(tones[a : a + WINDOW] * turn * phase)) + 1e-12)
    return gain


def check_uncovered(gain, lead, settle=0.55):
    """Every third octave the lead has nothing in stays within 0.2 dB, at every
    moment: neighbours of its range included. A range counts as covered while
    the lead is within 45 dB of its loudest there, and for `settle` seconds
    after, the time the default release needs to let an 18 dB cut go."""
    level = db(thirds(lead))
    present = level > max(level.max() - 45, -70)
    worst = (0.0, 0, 0.0)
    for j in range(gain.shape[1]):
        start = j * WINDOW / 2 / S
        a, b = max(int((start - settle) * S - SIZE) // STEP, 0), int((start + WINDOW / S) * S / STEP) + 1
        covered = present[:, a:b].any(1)
        for i in range(len(CENTRES_HZ)):
            if not covered[i] and abs(gain[i, j]) > worst[0]:
                worst = (abs(float(gain[i, j])), round(CENTRES_HZ[i]), start)
    assert worst[0] <= 0.2, f"{worst[1]} Hz, which the lead does not cover, changes {worst[0]:.2f} dB at {worst[2]:.2f} s"


def check_clear_ranges(tracks, out):
    for name, hz in [("guitar", 55), ("guitar", 15000), ("pad", 55), ("pad", 15000), ("bass", 15000)]:
        for a, b in SINGING:
            worst = float(np.abs(change(tracks[name], out[name], hz, a, b)).max())
            assert worst <= 0.2, f"{name}: the {hz} Hz tone moves {worst:.2f} dB"
    # The voice's consonants reach 10 kHz. From 12.5 kHz up it has nothing.
    top = NOMINAL.index(12500)
    g = db(thirds(tracks["hats"]))
    worst = float(np.abs(db(thirds(out["hats"])) - g)[top:][g[top:] > g.max() - 50].max())
    assert worst <= 0.2, f"hats: {worst:.2f} dB"


def bands(lo, hi, seed, level=-20, n=4 * S):
    x = signal.sosfilt(signal.butter(8, [lo, hi], "bandpass", fs=S, output="sos"), np.random.default_rng(seed).standard_normal(n))
    return rms_to(x, level).astype(np.float32)


def bursts(x, on=0.5, off=0.5):
    t = np.arange(len(x)) / S
    return (x * (t % (on + off) >= off)).astype(np.float32)


def noise(seed, level=-20, n=4 * S):
    return rms_to(np.random.default_rng(seed).standard_normal(n), level).astype(np.float32)


def band_change(before, after, on=0.5, off=0.5):
    """Change in dB per third octave, over the frames where a burst is on (after 0.1 s)."""
    a, b = thirds(before), thirds(after)
    middle = (np.arange(a.shape[1]) * STEP + SIZE / 2) / S
    phase = middle % (on + off)
    sounding = (phase >= off + 0.1 + SIZE / 2 / S) & (phase <= on + off - SIZE / 2 / S)
    return {f: float(db(b[k, sounding].sum()) - db(a[k, sounding].sum())) for k, f in enumerate(NOMINAL)}


def check_selective(change_db, cut=(7.0, 9.5), covered=(630, 800), clear_below=160, clear_above=2500):
    """The lead has 250 Hz to 1.6 kHz, rolling off into the third on each side.
    Every third octave beyond those is clear."""
    for f in covered:
        assert cut[0] <= -change_db[f] <= cut[1], f"covered {f} Hz cut by {-change_db[f]:.2f} dB"
    worst = max((abs(v), f) for f, v in change_db.items() if f <= clear_below or f >= clear_above)
    assert worst[0] <= 0.2, f"clear {worst[1]} Hz moved {worst[0]:.2f} dB"


class OnTheMix(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tracks = material()
        cls.made = run(cls.tracks, {k: room() for k in MASKERS})
        cls.ducked = run(cls.tracks, {k: room(tool="paw:trim", duck_db=6.0, threshold_db=-40.0) for k in MASKERS})
        cls.static = run(cls.tracks, {k: room(mode="fixed", only_while_lead=False) for k in MASKERS})

    def test_covered_ranges_get_clearer(self):
        check_covered_clearer(self.tracks, self.made)
        with self.assertRaises(AssertionError):
            check_covered_clearer(self.tracks, self.tracks)

    def test_moments_without_the_voice_are_untouched(self):
        check_clear_time(self.tracks, self.made)
        with self.assertRaisesRegex(AssertionError, "while the voice is silent"):
            check_clear_time(self.tracks, self.static)
        # Before the first note every sample is the same.
        self.assertTrue(np.array_equal(self.made["guitar"][: int(1.9 * S)], self.tracks["guitar"][: int(1.9 * S)]))

    def test_every_range_the_lead_does_not_cover_stays_within_a_fifth_of_a_decibel(self):
        """Per moment and per third octave, at the default and the largest cut."""
        for cut in (6.0, 18.0):
            stages = {k: room(max_cut_db=cut) for k in MASKERS}
            for name in ("guitar", "pad"):
                check_uncovered(tone_gain(self.tracks, stages, name), self.tracks["voice"])
        # A fixed cut and plain ducking both reach ranges the voice does not have.
        for fake in (room(mode="fixed"), room(tool="paw:trim", duck_db=6.0, threshold_db=-40.0)):
            with self.assertRaisesRegex(AssertionError, "does not cover"):
                check_uncovered(tone_gain(self.tracks, {k: fake for k in MASKERS}, "guitar"), self.tracks["voice"])

    def test_ranges_the_voice_never_reaches_are_untouched(self):
        check_clear_ranges(self.tracks, self.made)
        # Plain ducking also makes the voice clearer, and lowers everything to do it.
        check_covered_clearer(self.tracks, self.ducked)
        with self.assertRaisesRegex(AssertionError, "Hz tone moves"):
            check_clear_ranges(self.tracks, self.ducked)
        with self.assertRaises(AssertionError):
            check_clear_time(self.tracks, self.tracks | {"guitar": self.tracks["guitar"] * 0.9})


class Selective(unittest.TestCase):
    """A lead that is one band of noise, and a track that is all of them."""

    def setUp(self):
        # Nine third octaves, 250 Hz to 1.6 kHz.
        self.tracks = {"lead": bursts(bands(224, 1782, 1, -32)), "other": noise(2, -8)}

    def changes(self, stage):
        out = run(self.tracks, {"other": stage})
        return band_change(self.tracks["other"], out["other"])

    def test_only_the_leads_range_is_cut(self):
        check_selective(self.changes(room(("lead",), max_cut_db=9.0)))
        with self.assertRaisesRegex(AssertionError, "clear"):
            check_selective(self.changes(room(("lead",), tool="paw:trim", duck_db=8.0, threshold_db=-40.0)))
        with self.assertRaisesRegex(AssertionError, "covered"):
            check_selective(self.changes(room(("lead",), max_cut_db=9.0, lo_hz=3000.0)))

    def test_amount_and_maximum_cut(self):
        full = self.changes(room(("lead",), max_cut_db=8.0))[800]
        half = self.changes(room(("lead",), max_cut_db=8.0, amount=50.0))[800]
        is_half = lambda x: abs(x / full - 0.5) <= 0.1
        self.assertTrue(is_half(half), (half, full))
        self.assertFalse(is_half(full))
        for limit in (3.0, 6.0, 12.0):
            got = self.changes(room(("lead",), max_cut_db=limit))
            self.assertLessEqual(max(-v for v in got.values()), limit + 0.5)
            self.assertGreaterEqual(-got[800], limit - 1.5)
        self.assertGreater(max(-v for v in self.changes(room(("lead",), max_cut_db=6.0)).values()), 3.5, "a 3 dB limit would not hold a 6 dB cut")

    def test_nothing_to_do_gives_the_same_samples(self):
        same = lambda stage: np.array_equal(run(self.tracks, {"other": stage})["other"], self.tracks["other"])
        self.assertTrue(same(room(("lead",), amount=0.0)))
        self.assertTrue(same(room(("lead",), max_cut_db=0.0)))
        self.assertTrue(same(room(())), "nothing connected")
        self.assertFalse(same(room(("lead",))), "the same check fails on a cut")

    def test_both_faders_count_as_heard(self):
        def cut(**faders):
            out = run(self.tracks, {"other": room(("lead",), max_cut_db=18.0, margin_db=-6.0)}, faders=faders)["other"]
            return -band_change(self.tracks["other"], out)[800]

        level = cut()
        less = lambda got: got < level - 3.0
        self.assertTrue(less(cut(other=-9.0)), "a track turned down covers less")
        self.assertTrue(less(cut(lead=9.0)), "a lead turned up is covered less")
        self.assertGreater(cut(lead=-9.0), level + 3.0)
        self.assertFalse(less(cut(other=0.0)))
        out = run(self.tracks, {"other": room(("lead",))}, faders={"other": -60.0})["other"]
        self.assertTrue(np.array_equal(out, self.tracks["other"]), "a track 60 dB down covers nothing")

    def test_range_and_cut_shape(self):
        tracks = {"lead": bursts(noise(4, -24)), "other": noise(2, -14)}
        out = run(tracks, {"other": room(("lead",), lo_hz=2000.0, hi_hz=4000.0)})
        inside = lambda got: -got[2500] > 4 and -got[3150] > 4 and abs(got[500]) <= 0.2 and abs(got[10000]) <= 0.2
        self.assertTrue(inside(band_change(tracks["other"], out["other"])))
        wide = run(tracks, {"other": room(("lead",))})
        self.assertFalse(inside(band_change(tracks["other"], wide["other"])))
        # A fixed shape lowers the whole range, covered or not.
        moving = self.changes(room(("lead",), lo_hz=200.0, hi_hz=5000.0))
        fixed = self.changes(room(("lead",), lo_hz=200.0, hi_hz=5000.0, mode="fixed"))
        self.assertLess(-moving[4000], 0.2)
        self.assertGreater(-fixed[4000], 5.0)
        self.assertGreater(-fixed[250], 5.0)

    def test_speed(self):
        t = np.arange(2 * S) / S
        lead = bands(224, 2245, 1, -26, 2 * S) * ((t >= 0.5) & (t < 1.0)).astype(np.float32)
        tracks = {"lead": lead, "other": probe(800, -12, 2 * S).astype(np.float32)}

        def cut(a, b, **params):
            out = run(tracks, {"other": room(("lead",), **params)})["other"]
            return float(-change(tracks["other"], out, 800, a, b, b - a)[0])

        # The cut starts 32 ms after the lead does, then follows the attack.
        self.assertLess(cut(0.505, 0.525, attack_ms=1.0), 0.5)
        faster = lambda a, b: a > b + 2.0
        self.assertTrue(faster(cut(0.545, 0.565, attack_ms=1.0), cut(0.545, 0.565, attack_ms=150.0)))
        self.assertTrue(faster(cut(1.15, 1.17, release_ms=1500.0), cut(1.15, 1.17, release_ms=20.0)), "a slow release holds on")
        # A tool that ignores the speed would read the same twice.
        same = cut(0.545, 0.565, attack_ms=20.0)
        self.assertFalse(faster(same, cut(0.545, 0.565, attack_ms=20.0)))

    def test_a_narrow_lead_gets_a_small_cut(self):
        """A third-octave filter reaches its neighbours, so a lead one or two
        third octaves wide is given 2 dB at most."""
        def cut(lead):
            tracks = {"lead": lead.astype(np.float32), "other": noise(2, -8)}
            out = run(tracks, {"other": room(("lead",), max_cut_db=18.0, margin_db=18.0)})["other"]
            return -change_in(tracks["other"], out)

        def change_in(before, after):
            a, b = thirds(before), thirds(after)
            late = slice(a.shape[1] // 2, None)
            return float(db(b[NOMINAL.index(800), late].sum()) - db(a[NOMINAL.index(800), late].sum()))

        narrow = lambda got: 1.0 <= got <= 2.5
        self.assertTrue(narrow(cut(probe(800, -20, 4 * S))), cut(probe(800, -20, 4 * S)))
        self.assertFalse(narrow(cut(bands(224, 2245, 1, -20))))

    def test_listening_to_the_cuts(self):
        out = run(self.tracks, {"other": room(("lead",))})["other"]
        heard = run(self.tracks, {"other": room(("lead",), listen=True)})["other"]
        adds_back = lambda removed: float(np.abs(removed + out - self.tracks["other"]).max())
        self.assertLess(adds_back(heard), 1e-6)
        self.assertGreater(adds_back(out), 0.01, "the processed sound is not what was removed")
        self.assertEqual(float(np.abs(heard[: S // 2]).max()), 0.0, "silent while nothing is cut")
        self.assertGreater(float(np.abs(heard[S // 2 :]).max()), 0.01)

    def test_automation_of_the_amount_follows_the_bars(self):
        lanes = {"other": [{"tool": "r", "param": "amount", "points": [[0.99, 0], [1.0, 100]]}]}
        automated = run(self.tracks, {"other": room(("lead",))}, automation=lanes)["other"]
        steady = run(self.tracks, {"other": room(("lead",))})["other"]
        untouched_first_bar = lambda out: np.array_equal(out[: int(1.98 * S)], self.tracks["other"][: int(1.98 * S)])
        self.assertTrue(untouched_first_bar(automated))
        self.assertFalse(untouched_first_bar(steady), "without the lane the first bar is cut")
        self.assertFalse(np.array_equal(automated[int(2.5 * S) : 3 * S], self.tracks["other"][int(2.5 * S) : 3 * S]))


class ManyTracks(unittest.TestCase):
    def test_five_leads_and_twelve_tracks_that_give_way(self):
        # Four third octaves each, with one free between them.
        ranges = [(71, 180), (224, 561), (708, 1782), (2245, 5657), (7127, 14254)]
        leads = {f"lead{i}": bursts(bands(lo, hi, 10 + i, -32)) for i, (lo, hi) in enumerate(ranges)}
        others = {f"other{i:02}": noise(40 + i, -8) for i in range(12)}
        tracks = leads | others
        covered = (125, 400, 1250, 4000, 10000)

        def check(out):
            for name in others:
                got = band_change(tracks[name], out[name])
                for f in covered:
                    assert -got[f] >= 4.0, f"{name}: {f} Hz cut by {-got[f]:.2f} dB"

        check(run(tracks, {name: room(tuple(leads), combine="sum") for name in others}))
        with self.assertRaisesRegex(AssertionError, "Hz cut by"):
            check(run(tracks, {name: room(("lead0",)) for name in others}))


class Hosts(unittest.TestCase):
    def setUp(self):
        self.tracks = {"lead": bursts(bands(300, 3000, 1, -30, 2 * S), 0.2, 0.2), "other": noise(2, -8, 2 * S)}
        self.song = song_of(self.tracks, {"other": room(("lead",), max_cut_db=9.0)})

    def played(self, core, start, frames):
        inputs = [stereo(self.tracks[e["name"]]) for e in core.layout["inputs"]]
        index = next(i for i, o in enumerate(core.layout["outputs"]) if o["kind"] == "post" and o["name"] == "other")
        return core.process(inputs, start, frames, [index])[0]

    def test_a_jump_sounds_like_a_fresh_start(self):
        fresh = core_host.Core()
        fresh.load(self.song)
        expected = self.played(fresh, S // 2, S)
        used = core_host.Core()
        used.load(self.song)
        self.played(used, 0, S)
        self.assertTrue(np.array_equal(self.played(used, S // 2, S), expected))
        # Moving the position without forgetting leaves the old cut behind.
        used.call("paw_jump", float(S // 2))
        used.call("paw_run")
        kept = next(i for i, o in enumerate(used.layout["outputs"]) if o["kind"] == "post" and o["name"] == "other")
        block = used._view(used.call("paw_output", kept))[0]
        self.assertFalse(np.array_equal(block, expected[: core_host.BLOCK, 0]))

    def test_bad_input_stays_finite_and_ends_in_silence(self):
        n = 6 * S
        x = np.zeros(n, np.float32)
        x[:480], x[480:960], x[960:1440], x[1441:4800] = 1.0, 0.5, 1e-40, 0.9
        x[1440] = np.nan
        sound = lambda y: bool(np.isfinite(y).all() and np.abs(y[-S:]).max() == 0.0)
        for lead in (x, noise(1, -20, n)):
            out = run({"lead": lead, "other": x}, {"other": room(("lead",), max_cut_db=18.0, margin_db=18.0)})["other"]
            self.assertTrue(sound(out))
        self.assertFalse(sound(x), "the bad number itself must fail")

    @unittest.skipUnless(shutil.which("node"), "needs Node")
    def test_the_same_samples_in_a_second_host(self):
        """The export runs the core in Python; this runs the same file in the
        engine browsers use, block by block as Live does."""
        core = core_host.Core()
        core.load(self.song)
        exported = self.played(core, 0, S)
        script = """
const fs = require('fs'), crypto = require('crypto');
const [wasm, song, dir, frames] = process.argv.slice(1);
const core = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(wasm)), {}).exports;
const send = (name, text) => { const b = Buffer.from(text), p = core.paw_alloc(b.length);
  new Uint8Array(core.memory.buffer, p, b.length).set(b); if (core[name](p, b.length)) throw new Error(name); };
const read = p => Buffer.from(core.memory.buffer, p, core.paw_text_len()).toString();
send('paw_load', fs.readFileSync(song, 'utf8'));
const layout = JSON.parse(read(core.paw_layout()));
const inputs = layout.inputs.map(i => { const b = fs.readFileSync(dir + '/' + i.name); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); });
const out = layout.outputs.findIndex(o => o.kind === 'post' && o.name === 'other');
core.paw_seek(0);
const got = new Float32Array(+frames);
for (let at = 0; at < +frames; at += 128) {
  inputs.forEach((x, k) => { const v = new Float32Array(core.memory.buffer, core.paw_input(k), 256);
    v.set(x.subarray(at, at + 128), 0); v.set(x.subarray(at, at + 128), 128); });
  core.paw_run();
  got.set(new Float32Array(core.memory.buffer, core.paw_output(out), 128).subarray(0, Math.min(128, +frames - at)), at);
}
process.stdout.write(crypto.createHash('sha256').update(Buffer.from(got.buffer)).digest('hex'));
"""
        with tempfile.TemporaryDirectory() as tmp:
            for name, x in self.tracks.items():
                x.astype("<f4").tofile(Path(tmp) / name)

            def node(song):
                path = Path(tmp) / "song.json"
                path.write_text(json.dumps(song), encoding="utf-8")
                return subprocess.run(["node", "-e", script, str(core_host.WASM), str(path), tmp, str(S)], capture_output=True, text=True, check=True).stdout

            digest = hashlib.sha256(exported[:, 0].astype("<f4").tobytes()).hexdigest()
            self.assertEqual(node(self.song), digest)
            other = song_of(self.tracks, {"other": room(("lead",), max_cut_db=8.9)})
            self.assertNotEqual(node(other), digest)

    def test_the_settings_are_ordinary_and_checked(self):
        table = next(t for t in core_host.Core().describe()["tools"] if t["kind"] == "paw:room")
        self.assertEqual(table["status"], "ready")
        self.assertTrue(table["key"])
        self.assertFalse(table["auto_level"], "a level correction would undo the cut")
        for control in table["controls"]:
            self.assertTrue(control["help"].endswith("."), control["name"])
        with self.assertRaisesRegex(ValueError, "unknown control 'depth'; valid: amount, max_cut_db"):
            core_host.Core().load(song_of(self.tracks, {"other": room(("lead",), depth=1)}))
        with self.assertRaisesRegex(ValueError, "between 0 and 18"):
            core_host.Core().load(song_of(self.tracks, {"other": room(("lead",), max_cut_db=40)}))


class Export(unittest.TestCase):
    """The whole export path: a saved song, rendered by the engine."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        policy = patch.dict(os.environ, {"PAWMUSIC_TRUSTED_PLUGIN_DIRS": json.dumps([tmp.name])})
        policy.start()
        self.addCleanup(policy.stop)
        for name in ("current_branch", "current_commit"):
            mock = patch.object(project, name, return_value="test")
            mock.start()
            self.addCleanup(mock.stop)

    def again(self, name, tag):
        d = self.root / name
        daw.render_song(d, tag=tag, encode_flac=False, measure_loudness=False)
        return sf.read(d / f"renders/{tag}/stems/guitar.wav", dtype="float32", always_2d=True)[0][:, 0]

    def test_a_saved_and_reloaded_song_gives_the_same_settings_and_samples(self):
        stage = room(max_cut_db=8.94)
        first = self.render("kept", stage)
        d = self.root / "kept"
        project.save_song(d, project.load_song(d))
        self.assertEqual(project.load_song(d)["tracks"]["guitar"]["fx"], [stage])
        self.assertTrue(np.array_equal(self.again("kept", "u"), first))
        # A setting rounded on the way is a different sound.
        self.assertFalse(np.array_equal(self.render("rounded", room(max_cut_db=8.9)), first))

    def render(self, name, stage):
        d = self.root / name
        project.init_song(d, name="Room", bpm=120.0, bars=4)
        for track in ("voice", "guitar"):
            sf.write(str(d / f"stems/{track}.wav"), stereo(parts()[track][: 8 * S]), S, subtype="FLOAT")
            project.add_track(d, track, "stem", f"stems/{track}.wav")
        song = project.load_song(d)
        song["master"]["ceiling_db"] = None
        song["tracks"]["guitar"]["fx"] = [stage]
        project.save_song(d, song)
        daw.render_song(d, tag="t", encode_flac=False, measure_loudness=False)
        return sf.read(d / "renders/t/stems/guitar.wav", dtype="float32", always_2d=True)[0][:, 0]

    def test_the_export_carries_the_cut_only_where_the_voice_sings(self):
        made = self.render("made", room())
        dry = self.render("dry", room(amount=0.0))

        def cut_where_sung(out):
            quiet = np.array_equal(out[: int(1.9 * S)], dry[: int(1.9 * S)])
            sung = float(np.abs(out[2 * S : 6 * S] - dry[2 * S : 6 * S]).max())
            return quiet and sung > 0.01

        self.assertTrue(cut_where_sung(made))
        self.assertFalse(cut_where_sung(dry))
        self.assertFalse(cut_where_sung(self.render("static", room(mode="fixed", only_while_lead=False))))


if __name__ == "__main__":
    unittest.main()
