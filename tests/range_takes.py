"""Range takes: rework selected bars of a recorded drum track into alternative takes.

Every check builds its own synthetic drum recording. Nothing here reads user
music, a model or the network.
"""
import json
import math
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf
from scipy import signal

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
import commands
import midi_ops
import project
import range_takes as rt

RNG_SEED = 7


def _env(n, sr, tau):
    return np.exp(-np.arange(n) / (tau * sr))


def _hit(voice, vel, sr, rng):
    t = np.arange(int(0.5 * sr)) / sr
    n = len(t)
    noise = rng.standard_normal(n)
    if voice == "kick":
        f = 48 + 90 * np.exp(-t / 0.03)
        sig = np.sin(2 * np.pi * np.cumsum(f) / sr) * _env(n, sr, 0.12)
        pan = 0.0
    elif voice == "snare":
        wires = signal.sosfilt(signal.butter(2, [1000, 8000], btype="bandpass", fs=sr, output="sos"), noise)
        sig = 0.6 * np.sin(2 * np.pi * 190 * t) * _env(n, sr, 0.05) + 1.2 * wires * _env(n, sr, 0.08)
        pan = 0.1
    elif voice == "hat":
        sig = np.diff(np.diff(noise, prepend=0), prepend=0) * 0.35 * _env(n, sr, 0.02)
        pan = 0.4
    elif voice == "tom":
        f = 140 * (1 + 0.3 * np.exp(-t / 0.03))
        stick = signal.sosfilt(signal.butter(2, [900, 5000], btype="bandpass", fs=sr, output="sos"), noise)
        sig = np.sin(2 * np.pi * np.cumsum(f) / sr) * _env(n, sr, 0.25) + 0.5 * stick * _env(n, sr, 0.01)
        pan = -0.3
    else:
        raise ValueError(voice)
    sig = sig * vel * 0.5
    th = (pan + 1) * math.pi / 4
    return np.stack([sig * math.cos(th), sig * math.sin(th)], axis=1)


def drum_take(sr=48000, bpm=120.0, bars=4, channels=2, early_downbeat_ms=0.0, ring_into=None, seed=RNG_SEED):
    """A groove with a fill in bar bars-2 and a downbeat hit on the last bar."""
    rng = np.random.default_rng(seed)
    spb = 60.0 / bpm
    total = int(round((bars * 4 * spb + 1.0) * sr))
    out = np.zeros((total, 2))
    score = []

    def add(beat, voice, vel, late_ms=0.0):
        t = beat * spb + late_ms / 1000.0
        i = max(0, int(round(t * sr)))
        h = _hit(voice, vel, sr, rng)
        n = min(len(h), total - i)
        out[i:i + n] += h[:n]
        score.append((t, voice))

    for bar in range(bars - 1):
        for e in range(8):
            add(bar * 4 + e * 0.5, "hat", 0.6 if e % 2 == 0 else 0.4, 1.0 * ((e * 7) % 3 - 1))
        add(bar * 4, "kick", 0.9)
        add(bar * 4 + 2.5, "kick", 0.7)
        add(bar * 4 + 1, "snare", 0.85, 7.0)
        add(bar * 4 + 3, "snare", 0.8, 7.0)
        if bar == bars - 2:
            for b in (3.0, 3.25, 3.5, 3.75):
                add(bar * 4 + b, "tom", 0.75)
    if ring_into is not None:
        add(ring_into, "tom", 1.0)
        add((bars - 1) * 4 + 2.5, "tom", 0.9)
    add((bars - 1) * 4, "kick", 0.95, -early_downbeat_ms)
    add((bars - 1) * 4 + 1, "snare", 0.85)
    out *= 0.6 / np.max(np.abs(out))
    if channels == 1:
        out = out.mean(axis=1, keepdims=True)
    return out, score


def write(path, audio, sr, subtype):
    sf.write(str(path), audio, sr, subtype=subtype)
    data, _ = sf.read(str(path), always_2d=True, dtype="float64")
    return data


def raw_ints(path):
    info = sf.info(str(path))
    if info.subtype == "FLOAT":
        return sf.read(str(path), always_2d=True, dtype="float32")[0].view(np.int32)
    return sf.read(str(path), always_2d=True, dtype="int32")[0]


class AnalysisTests(unittest.TestCase):
    def test_finds_take_hits_and_names_kit_voices(self):
        audio, score = drum_take()
        found = rt.analyze_audio(audio, 48000, bpm=120.0)
        onsets = np.array([h["frame"] for h in found["hits"]]) / 48000
        clusters = []
        for t in sorted(t for t, _ in score):
            if clusters and t - clusters[-1][-1] < 0.015:
                clusters[-1].append(t)
            else:
                clusters.append([t])
        matched = [min(min(abs(onsets - t)) for t in c) for c in clusters]
        self.assertLess(max(matched), 0.003, "every played hit (hits within 15 ms count once) is found within 3 ms")
        self.assertLessEqual(len(onsets), len(clusters) + 2, "no phantom hits in ringing tails")
        voices = {h["voice"] for h in found["hits"]}
        self.assertTrue({"kick", "snare", "hat"} <= voices, voices)
        self.assertTrue(any(v.startswith("tom") for v in voices), voices)
        kit = rt.harvest_kit(audio, 48000, found)
        for voice in ("kick", "snare", "hat"):
            self.assertGreater(len(kit[voice]), 0)

    def test_a_take_with_one_channel_inverted_is_read_like_the_centred_one(self):
        audio, _ = drum_take()
        centred = np.stack([audio[:, 0], audio[:, 0]], axis=1)
        inverted = np.stack([audio[:, 0], -audio[:, 0]], axis=1)
        heard = [[(h["frame"], h["voice"]) for h in rt.analyze_audio(x, 48000, bpm=120.0)["hits"]]
                 for x in (centred, inverted)]
        self.assertEqual(heard[1], heard[0])

    def test_spectral_flux_by_blocks_equals_one_stft_over_the_take(self):
        audio, _ = drum_take(sr=44100, bpm=93.7)
        x = audio.mean(axis=1) / np.max(np.abs(audio.mean(axis=1)))
        hop, nfft = 110, 1024
        _, _, z = signal.stft(x, 44100, window="hann", nperseg=nfft, noverlap=nfft - hop, boundary=None, padded=True)
        mag = np.log1p(200.0 * np.abs(z))
        flux = np.concatenate([[0.0], np.mean(np.maximum(0.0, np.diff(mag, axis=1)), axis=0)])
        for block in (1, 7, 64, 100000):
            got, level = rt._spectral_flux(x, 44100, hop, nfft, block=block)
            self.assertTrue(np.array_equal(got, flux), block)
            self.assertTrue(np.array_equal(level, np.sum(np.abs(z) ** 2, axis=0)), block)

    def test_analytic_magnitude_is_scipys_hilbert_bit_for_bit(self):
        rng = np.random.default_rng(5)
        for n in (1, 2, 7, 4800, 4801, 96001):
            x = rng.standard_normal(n)
            self.assertTrue(np.array_equal(rt._analytic_magnitude(x), np.abs(signal.hilbert(x))), n)

    def test_a_hit_in_the_first_moments_of_the_take_is_analyzed(self):
        x = np.random.default_rng(1).standard_normal(48000 * 3) * 0.01
        for onset in range(1900, 1990):
            with self.subTest(onset=onset):
                got = rt._cluster_start([x], 48000, onset)
                self.assertLessEqual(got, onset)

    def test_sustained_material_is_refused_as_unsupported(self):
        t = np.arange(48000 * 4) / 48000
        pad = 0.2 * np.stack([np.sin(2 * np.pi * 220 * t), np.sin(2 * np.pi * 330 * t)], axis=1)
        found = rt.analyze_audio(pad, 48000, bpm=120.0)
        self.assertFalse(found["support"]["drums"], found["support"])


class RenderTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def take(self, sr, bpm, subtype, channels=2, start_bar=2.0, end_bar=3.0, **kw):
        audio, _ = drum_take(sr=sr, bpm=bpm, channels=channels, **kw)
        src = self.dir / f"src-{sr}-{subtype}-{channels}.wav"
        audio = write(src, audio, sr, subtype)
        plan = rt.plan_range(audio, sr, bpm=bpm, beats_per_bar=4, start_bar=start_bar, end_bar=end_bar)
        return src, audio, plan

    def assert_outside_identical(self, src, out_path, span):
        a, b = raw_ints(src), raw_ints(out_path)
        self.assertEqual(a.shape, b.shape)
        s, e = span
        self.assertTrue(np.array_equal(a[:s], b[:s]), "samples before the span are bit-identical")
        self.assertTrue(np.array_equal(a[e:], b[e:]), "samples after the span are bit-identical")
        diff = np.flatnonzero(np.any(a != b, axis=1))
        self.assertGreater(len(diff), 0)
        self.assertGreaterEqual(diff[0], s)
        self.assertLess(diff[-1], e)

    def test_only_the_declared_span_changes_across_formats_rates_and_channels(self):
        for sr, bpm, subtype, ch in [(48000, 120.0, "FLOAT", 2), (44100, 93.7, "PCM_24", 2),
                                     (44100, 93.7, "PCM_16", 1), (96000, 101.3, "PCM_24", 2)]:
            with self.subTest(sr=sr, subtype=subtype, channels=ch):
                src, audio, plan = self.take(sr, bpm, subtype, channels=ch)
                for style in ("sparse", "active"):
                    recipe = rt.propose_recipe(plan, style, seed=3)
                    take = rt.render_take(audio, sr, plan, recipe)
                    out = self.dir / f"out-{sr}-{subtype}-{ch}-{style}.wav"
                    rt.write_like(src, out, take["audio"])
                    info_a, info_b = sf.info(str(src)), sf.info(str(out))
                    self.assertEqual((info_a.samplerate, info_a.channels, info_a.subtype, info_a.frames),
                                     (info_b.samplerate, info_b.channels, info_b.subtype, info_b.frames))
                    self.assert_outside_identical(src, out, take["span"])
                    self.assertTrue(np.all(np.isfinite(take["audio"])))
                    self.assertLess(np.max(np.abs(take["audio"])), 1.0)

    def test_hits_land_on_the_noninteger_frame_clock(self):
        sr, bpm = 44100, 93.7
        src, audio, plan = self.take(sr, bpm, "FLOAT")
        recipe = {"name": "probe", "groove": "straight", "hits": [{"beat": 1.25, "voice": "snare", "vel": 0.9}]}
        take = rt.render_take(audio, sr, plan, recipe)
        placed = take["hits"][0]
        exact = (2 * 4 + 1.25) * 60.0 / bpm * sr
        self.assertAlmostEqual(placed["frame"], exact, delta=1e-6)
        self.assertNotEqual(exact, round(exact), "the probe sits between samples")
        found = rt.analyze_audio(take["audio"], sr, bpm=bpm)["hits"]
        near = min(found, key=lambda h: abs(h["frame"] - exact))
        self.assertLess(abs(near["frame"] - exact) / sr, 0.002, "an independent re-detection agrees within 2 ms")

    def test_early_downbeat_attack_stays_original(self):
        sr = 48000
        src, audio, plan = self.take(sr, 120.0, "FLOAT", early_downbeat_ms=4.0)
        downbeat = int(round(3 * 4 * 0.5 * sr)) - int(round(0.004 * sr))
        self.assertLess(plan["exit_frame"], downbeat, plan)
        for style in ("sparse", "active"):
            take = rt.render_take(audio, sr, plan, rt.propose_recipe(plan, style, seed=1))
            after = slice(plan["exit_frame"], len(audio))
            self.assertTrue(np.array_equal(take["audio"][after], audio[after]),
                            "from the exit on, through the early downbeat attack, the take is the recording")

    def test_nothing_outside_the_selection_changes_across_formats_rates_and_channels(self):
        for sr, bpm, subtype, ch in [(48000, 120.0, "FLOAT", 2), (44100, 93.7, "PCM_24", 2),
                                     (44100, 93.7, "PCM_16", 1), (88200, 93.7, "FLOAT", 2),
                                     (96000, 101.3, "PCM_24", 2)]:
            with self.subTest(sr=sr, subtype=subtype, channels=ch):
                src, audio, plan = self.take(sr, bpm, subtype, channels=ch, start_bar=1.75, end_bar=3.0)
                if bpm != 120.0:
                    self.assertNotEqual(plan["start_frame"], math.floor(plan["start_frame"]))
                first, protected = math.ceil(plan["start_frame"]), plan["exit_frame"]
                recipes = [rt.propose_recipe(plan, style, seed=3) for style in ("sparse", "active")]
                recipes.append({"name": "from the first beat", "groove": "take",
                                "hits": [{"beat": 0.25, "voice": "snare", "vel": 0.6}, {"beat": 4.75, "voice": "kick", "vel": 0.8}]})
                for recipe in recipes:
                    take = rt.render_take(audio, sr, plan, recipe)
                    out = self.dir / f"sel-{sr}-{subtype}-{ch}.wav"
                    rt.write_like(src, out, take["audio"])
                    a, b = raw_ints(src), raw_ints(out)
                    changed = np.flatnonzero(np.any(a != b, axis=1))
                    self.assertGreater(len(changed), 0)
                    self.assertGreaterEqual(changed[0], first, recipe["name"])
                    self.assertLess(changed[-1], protected, recipe["name"])
                    self.assertGreaterEqual(take["span"][0], first)
                    self.assertLessEqual(take["span"][1], protected)

    def test_an_early_downbeat_the_detector_misses_stays_the_recording(self):
        sr = 48000
        clean, _ = drum_take(sr=sr, early_downbeat_ms=9.0)
        attack = int(round((3 * 4 * 0.5 - 0.009) * sr))
        quantized = write(self.dir / "u8.wav", clean, sr, "PCM_U8")
        for name, subtype in (("u8.wav", "PCM_U8"), ("s8.aiff", "PCM_S8"), ("u8-in-float.wav", "FLOAT"),
                              ("u8-in-16.wav", "PCM_16")):
            with self.subTest(source=name):
                src = self.dir / name
                audio = write(src, quantized, sr, subtype)
                plan = rt.plan_range(audio, sr, bpm=120.0, beats_per_bar=4, start_bar=2.0, end_bar=3.0)
                self.assertLessEqual(plan["exit_frame"], attack)
                self.assertTrue(any("not among the detected hits" in w for w in plan["warnings"]), plan["warnings"])
                for style in ("sparse", "active"):
                    take = rt.render_take(audio, sr, plan, rt.propose_recipe(plan, style, seed=3))
                    out = self.dir / f"out-{style}-{name}"
                    rt.write_like(src, out, take["audio"])
                    a, b = raw_ints(src), raw_ints(out)
                    self.assertTrue(np.array_equal(a[attack:], b[attack:]), "the early downbeat stays the recording")
                    self.assertTrue(np.array_equal(a[:int(math.ceil(plan["start_frame"]))],
                                                   b[:int(math.ceil(plan["start_frame"]))]))

    def test_detected_and_quiet_exits_are_left_alone(self):
        sr = 48000
        audio, _ = drum_take(sr=sr, early_downbeat_ms=9.0)
        audio = write(self.dir / "detected.wav", audio, sr, "PCM_16")
        plan = rt.plan_range(audio, sr, bpm=120.0, beats_per_bar=4, start_bar=2.0, end_bar=3.0)
        self.assertIsNotNone(plan["exit_onset"])
        self.assertIsNone(plan["exit_attack"])
        self.assertEqual(plan["exit_frame"], plan["exit_onset"] - int(round(rt.GUARD_S * sr)))
        quiet = rt.plan_range(audio, sr, bpm=120.0, beats_per_bar=4, start_bar=1.0, end_bar=1.6875)
        self.assertIsNone(quiet["exit_onset"])
        self.assertIsNone(quiet["exit_attack"])
        self.assertEqual(quiet["exit_frame"], int(math.floor(quiet["end_frame"])))

    def test_the_fill_decays_into_the_downbeat(self):
        sr = 48000
        src, audio, plan = self.take(sr, 120.0, "FLOAT", early_downbeat_ms=4.0)
        recipe = {"name": "late", "groove": "straight", "hits": [{"beat": 3.5, "voice": "snare", "vel": 1.0}]}
        take = rt.render_take(audio, sr, plan, recipe)
        ending = take["exit"]
        self.assertEqual(ending["ending"], "decay")
        last = take["hits"][-1]["frame"]
        self.assertEqual(ending["decay_from"], math.ceil(last + rt.DECAY_HOLD_S * sr))
        fade = int(round(rt.ENDING_FADE_S * sr))
        def rms(a, b):
            return float(np.sqrt(np.mean(take["audio"][a:b] ** 2)))
        held = rms(ending["decay_from"] - int(0.005 * sr), ending["decay_from"])
        gone = rms(plan["exit_frame"] - fade - int(0.005 * sr), plan["exit_frame"] - fade)
        self.assertLess(20 * math.log10(gone / held), -20.0, "the fill has decayed before the original returns")

    def test_a_short_fade_lets_the_fill_ring_until_the_downbeat(self):
        sr = 48000
        src, audio, plan = self.take(sr, 120.0, "FLOAT")
        recipe = {"name": "late", "groove": "straight", "hits": [{"beat": 3.5, "voice": "snare", "vel": 1.0}]}
        decay = rt.render_take(audio, sr, plan, recipe)
        short = rt.render_take(audio, sr, plan, {**recipe, "ending": "short_fade"})
        self.assertEqual((decay["exit"]["ending"], short["exit"]["ending"]), ("decay", "short_fade"))
        self.assertIsNone(short["exit"]["decay_from"])
        fade = int(round(rt.ENDING_FADE_S * sr))
        tail = slice(plan["exit_frame"] - fade - int(0.02 * sr), plan["exit_frame"] - fade)
        def rms(take):
            return float(np.sqrt(np.mean(take["audio"][tail] ** 2)))
        self.assertGreater(20 * math.log10(rms(short) / rms(decay)), 12.0)
        np.testing.assert_array_equal(short["audio"][plan["exit_frame"]:], decay["audio"][plan["exit_frame"]:])
        with self.assertRaisesRegex(ValueError, "ending"):
            rt.render_take(audio, sr, plan, {**recipe, "ending": "cut"})

    def test_a_hit_that_would_start_before_the_selection_is_refused(self):
        sr = 48000
        src, audio, plan = self.take(sr, 120.0, "FLOAT", start_bar=1.75)
        recipe = {"name": "early", "groove": "straight", "hits": [{"beat": 0.0, "voice": "snare", "vel": 0.6}]}
        with self.assertRaises(ValueError):
            rt.render_take(audio, sr, plan, recipe)

    def test_ringing_hit_continues_across_the_entry(self):
        sr = 48000
        src, audio, plan = self.take(sr, 120.0, "FLOAT", ring_into=7.75)
        recipe = {"name": "rest", "groove": "straight", "hits": [{"beat": 2.0, "voice": "snare", "vel": 0.6}]}
        take = rt.render_take(audio, sr, plan, recipe)
        y = take["audio"].mean(axis=1)
        s0 = take["span"][0]
        w = int(0.004 * sr)
        before = np.sqrt(np.mean(y[s0 - w:s0] ** 2))
        after = np.sqrt(np.mean(y[s0 + 2 * w:s0 + 3 * w] ** 2))
        self.assertGreater(after, before * 0.25, "the ringing tom is not gated at the entry")
        step = np.max(np.abs(np.diff(y[s0 - w:s0 + 3 * w])))
        typical = np.percentile(np.abs(np.diff(y[s0 - 4 * w:s0])), 99)
        self.assertLess(step, 4 * typical + 1e-6, "no click at the join")

    def test_sparse_and_active_are_different_and_lead_into_the_downbeat(self):
        src, audio, plan = self.take(48000, 120.0, "FLOAT")
        sparse = rt.propose_recipe(plan, "sparse", seed=1)
        active = rt.propose_recipe(plan, "active", seed=1)
        self.assertGreaterEqual(len(active["hits"]), 2 * len(sparse["hits"]))
        for recipe in (sparse, active):
            self.assertTrue(any(h["beat"] >= plan["beats"] - 1 for h in recipe["hits"]), recipe)
            self.assertTrue(all(0 <= h["beat"] < plan["beats"] for h in recipe["hits"]))
        other = rt.propose_recipe(plan, "active", seed=2)
        self.assertNotEqual(active["hits"], other["hits"], "a seed explores, not a fixed preset")

    def test_kept_groove_plays_the_recording_until_the_fill(self):
        sr = 48000
        src, audio, plan = self.take(sr, 120.0, "FLOAT")
        recipe = {"keep_until_beat": 2.0, "hits": [{"beat": 3.5, "voice": "snare", "vel": 0.7}]}
        take = rt.render_take(audio, sr, plan, recipe)
        beat2 = plan["start_frame"] + 2 * 0.5 * sr
        self.assertGreater(take["span"][0], beat2 - rt.SNAP_S * sr)
        self.assertTrue(np.array_equal(take["audio"][:take["span"][0]], audio[:take["span"][0]]))

    def test_a_join_never_splits_a_flam(self):
        sr = 48000
        audio, score = drum_take(sr=sr)
        src = self.dir / "flam.wav"
        audio = write(src, audio, sr, "FLOAT")
        plan = rt.plan_range(audio, sr, bpm=120.0, beats_per_bar=4, start_bar=2.0, end_bar=3.0)
        take = rt.render_take(audio, sr, plan, {"keep_until_beat": 1.0, "hits": [{"beat": 2.0, "voice": "snare", "vel": 0.7}]})
        beat = (2 * 4 + 1) * 0.5
        flam = sorted(t for t, _ in score if abs(t - beat) < 0.015)
        self.assertGreater(len(flam), 1, "the fixture plays a hat a few ms before the snare")
        self.assertLess(take["entry"]["frame"], int(flam[0] * sr), "the join sits before the first attack of the flam")

    def test_bad_recipes_are_refused(self):
        src, audio, plan = self.take(48000, 120.0, "FLOAT")
        bad = [
            {"hits": [{"beat": 0.0, "voice": "cowbell", "vel": 0.5}]},
            {"hits": [{"beat": 4.0, "voice": "snare", "vel": 0.5}]},
            {"hits": [{"beat": -0.25, "voice": "snare", "vel": 0.5}]},
            {"hits": [{"beat": 1.0, "voice": "snare", "vel": float("nan")}]},
            {"hits": [{"beat": 1.0, "voice": "snare", "vel": 1.5}]},
            {"hits": [{"beat": 1.001, "voice": "snare", "vel": 0.5}]},
            {"hits": [{"beat": i / 24, "voice": "snare", "vel": 0.5} for i in range(96)]},
            {"hits": []},
            {"hits": [{"beat": 1.0, "voice": "snare", "vel": 0.5}], "groove": "shuffle-ish"},
            {"hits": [{"beat": 1.0, "voice": "snare", "vel": 0.5}], "keep_until_beat": 2.0},
            {"hits": [{"beat": 3.0, "voice": "snare", "vel": 0.5}], "keep_until_beat": 4.0},
        ]
        for recipe in bad:
            with self.subTest(recipe=json.dumps(recipe)[:80]):
                with self.assertRaises(ValueError):
                    rt.render_take(audio, 48000, plan, recipe)

    def test_a_take_that_would_clip_a_fixed_point_file_is_refused(self):
        src, audio, plan = self.take(48000, 120.0, "PCM_24")
        loud = audio * (0.999 / np.max(np.abs(audio)))
        plan = rt.plan_range(loud, 48000, bpm=120.0, beats_per_bar=4, start_bar=2.0, end_bar=3.0)
        recipe = {"hits": [{"beat": b / 4, "voice": v, "vel": 1.0} for b in range(1, 16) for v in ("kick", "snare")]}
        take = rt.render_take(loud, 48000, plan, recipe)
        with self.assertRaises(ValueError):
            rt.write_like(src, self.dir / "clip.wav", take["audio"])

    def test_negative_full_scale_pcm_is_not_clipping(self):
        sr = 48000
        audio, _ = drum_take(sr=sr)
        audio[100, 0] = -1.0
        src = self.dir / "full-scale.wav"
        audio = write(src, audio, sr, "PCM_16")
        self.assertEqual(audio[100, 0], -1.0)
        plan = rt.plan_range(audio, sr, bpm=120.0, beats_per_bar=4, start_bar=2.0, end_bar=3.0)
        take = rt.render_take(audio, sr, plan, rt.propose_recipe(plan, "sparse", seed=3))
        out = self.dir / "full-scale-out.wav"
        rt.write_like(src, out, take["audio"])
        self.assert_outside_identical(src, out, take["span"])

    def test_timing_offsets_cannot_move_a_hit_past_the_exit(self):
        src, audio, plan = self.take(48000, 120.0, "FLOAT")
        recipe = {"groove": "straight", "hits": [{"beat": 383 / 96, "voice": "snare", "vel": 0.8, "offset_ms": 30}]}
        with self.assertRaises(ValueError):
            rt.render_take(audio, 48000, plan, recipe)
        recipe["hits"][0]["offset_ms"] = -30
        self.assertEqual(len(rt.render_take(audio, 48000, plan, recipe)["hits"]), 1)


class SessionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "Song"
        for name in ("current_branch", "current_commit"):
            mock = patch.object(project, name, return_value="test")
            mock.start()
            self.addCleanup(mock.stop)
        project.init_song(self.root, name="Range Take", bpm=120.0, bars=4)
        audio, _ = drum_take()
        sf.write(str(self.root / "takes/drums.wav"), audio, 48000, subtype="FLOAT")
        sf.write(str(self.root / "takes/keys.wav"), audio[:, :1] * 0.1, 48000, subtype="FLOAT")
        project.add_track(self.root, "drums", "stem", "takes/drums.wav")
        project.add_track(self.root, "keys", "stem", "takes/keys.wav")

    def state(self):
        files = {p.relative_to(self.root).as_posix(): project.file_sha256(p)
                 for p in sorted(self.root.rglob("*")) if p.is_file() and ".git" not in p.parts
                 and ".paw_cache" not in p.parts}
        return files, (self.root / ".paw_cache/undo/journal.json").read_bytes()

    def test_proposing_and_auditioning_never_edit_the_song(self):
        before = self.state()
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse", "active"], seed=4)
        self.assertEqual(sorted(made["variants"]), ["B", "C"])
        self.assertEqual(self.state(), before)
        for v in ("B", "C"):
            self.assertTrue((self.root / made["variants"][v]["file"]).is_file())
        listed = rt.list_takes(self.root)
        self.assertEqual([t["id"] for t in listed], [made["id"]])

    def test_accept_is_one_undo_step_and_keeps_the_original_file(self):
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse", "active"], seed=4)
        original = project.file_sha256(self.root / "takes/drums.wav")
        done = rt.accept(self.root, made["id"], "C")
        song = project.load_song(self.root)
        self.assertNotEqual(song["tracks"]["drums"]["source"], "takes/drums.wav")
        self.assertEqual(project.file_sha256(self.root / song["tracks"]["drums"]["source"]), made["variants"]["C"]["sha256"])
        self.assertEqual(project.file_sha256(self.root / "takes/drums.wav"), original)
        self.assertEqual(song["tracks"]["drums"]["provenance"]["origin"], "range_take")
        self.assertEqual(done["track"]["source"], song["tracks"]["drums"]["source"])
        project.undo(self.root)
        self.assertEqual(project.load_song(self.root)["tracks"]["drums"]["source"], "takes/drums.wav")
        project.redo(self.root)
        self.assertEqual(project.load_song(self.root)["tracks"]["drums"]["source"], done["track"]["source"])

    def test_stale_source_tempo_or_lock_refuses_accept(self):
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        project.set_tempo(self.root, 121.0)
        with self.assertRaises(rt.StaleTake):
            rt.accept(self.root, made["id"], "B")
        project.undo(self.root)
        path = self.root / "takes/drums.wav"
        original = path.read_bytes()
        audio, sr = sf.read(str(path), always_2d=True)
        sf.write(str(path), audio * 0.5, sr, subtype="FLOAT")
        with self.assertRaises(rt.StaleTake):
            rt.accept(self.root, made["id"], "B")
        path.write_bytes(original)
        rt.accept(self.root, made["id"], "B")
        project.undo(self.root)
        project.lock_track(self.root, "drums")
        with self.assertRaises(PermissionError):
            rt.accept(self.root, made["id"], "B")
        with self.assertRaises(KeyError):
            rt.accept(self.root, made["id"], "D")

    def test_tampered_candidate_is_refused(self):
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        path = self.root / made["variants"]["B"]["file"]
        data, sr = sf.read(str(path), always_2d=True)
        sf.write(str(path), data * 0.9, sr, subtype="FLOAT")
        with self.assertRaises(rt.StaleTake):
            rt.accept(self.root, made["id"], "B")

    def test_unrelated_edits_survive_accept_undo_and_revert(self):
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["active"], seed=4)
        project.update_track(self.root, "keys", gain_db=-7.0)
        project.update_track(self.root, "drums", gain_db=-2.0)
        rt.accept(self.root, made["id"], "B")
        song = project.load_song(self.root)
        self.assertEqual(song["tracks"]["keys"]["gain_db"], -7.0)
        self.assertEqual(song["tracks"]["drums"]["gain_db"], -2.0)
        project.undo(self.root)
        song = project.load_song(self.root)
        self.assertEqual(song["tracks"]["drums"]["source"], "takes/drums.wav")
        self.assertEqual((song["tracks"]["keys"]["gain_db"], song["tracks"]["drums"]["gain_db"]), (-7.0, -2.0))
        project.redo(self.root)
        project.update_track(self.root, "keys", pan=0.3)
        rt.revert(self.root, "drums")
        song = project.load_song(self.root)
        self.assertEqual(song["tracks"]["drums"]["source"], "takes/drums.wav")
        self.assertEqual(song["tracks"]["keys"]["pan"], 0.3)
        self.assertEqual(song["tracks"]["drums"]["gain_db"], -2.0)
        with self.assertRaises(ValueError):
            rt.revert(self.root, "drums")

    def test_discard_removes_only_that_take(self):
        a = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        b = rt.propose(self.root, "drums", 1.5, 2.0, styles=["active"], seed=5)
        before = self.state()
        rt.discard(self.root, a["id"])
        self.assertEqual([t["id"] for t in rt.list_takes(self.root)], [b["id"]])
        self.assertEqual(self.state(), before)
        with self.assertRaises(KeyError):
            rt.discard(self.root, "../undo")

    def test_unsupported_track_layouts_are_refused(self):
        project.update_track(self.root, "drums", clips=[{"start_bar": 0.0}])
        with self.assertRaises(ValueError):
            rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        with self.assertRaises(ValueError):
            rt.propose(self.root, "keys", 3.5, 3.0, styles=["sparse"], seed=4)

    def test_lossy_sources_are_refused_before_anything_is_written(self):
        audio, _ = drum_take()
        for name, fmt, subtype in (("drums.ogg", "OGG", "VORBIS"), ("drums-adpcm.wav", "WAV", "IMA_ADPCM")):
            with self.subTest(subtype=subtype):
                sf.write(str(self.root / "takes" / name), audio, 48000, format=fmt, subtype=subtype)
                project.update_track(self.root, "drums", source=f"takes/{name}")
                before = self.state()
                with self.assertRaisesRegex(ValueError, "lossless"):
                    rt.analyze(self.root, "drums", 2.0, 3.0)
                with self.assertRaisesRegex(ValueError, "lossless"):
                    rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
                self.assertEqual(self.state(), before)

    def test_agent_recipe_is_taken_verbatim(self):
        recipe = {"name": "agent pickup", "groove": "take",
                  "hits": [{"beat": 3.5, "voice": "kick", "vel": 0.8}, {"beat": 3.75, "voice": "snare", "vel": 0.7}]}
        made = rt.propose(self.root, "drums", 2.0, 3.0, recipes=[recipe], seed=4)
        self.assertEqual(made["variants"]["B"]["recipe"]["hits"], recipe["hits"])


class IdentityTests(unittest.TestCase):
    """Audition and accept refer to the exact recorded bytes a take was made from, even when a file is
    replaced in place with the same size and modification time, or changes between a check and a write."""

    setUp = SessionTests.setUp

    def swap(self, path):
        before = path.stat()
        audio, sr = sf.read(str(path), always_2d=True)
        sf.write(str(path), audio * 0.5, sr, subtype=sf.info(str(path)).subtype)
        os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
        after = path.stat()
        self.assertEqual((after.st_size, after.st_mtime_ns), (before.st_size, before.st_mtime_ns))

    def once(self, path, real):
        """Wrap real so that path is replaced in place right after its first use."""
        done = []

        def wrapped(*args, **kwargs):
            result = real(*args, **kwargs)
            if not done:
                done.append(True)
                self.swap(path)
            return result
        return wrapped

    def song_and_history(self):
        return (self.root / "song.json").read_bytes(), (self.root / ".paw_cache/undo/journal.json").read_bytes()

    def accepted_files(self):
        return sorted(p.name for p in (self.root / "takes").iterdir() if p.name not in ("drums.wav", "keys.wav"))

    def test_source_replaced_in_place_with_same_size_and_time_is_refused(self):
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        self.swap(self.root / "takes/drums.wav")
        before = self.song_and_history()
        with self.assertRaises(rt.StaleTake):
            rt.audition(self.root, made["id"], lead_bars=0.5, after_bars=0.0)
        with self.assertRaises(rt.StaleTake):
            rt.accept(self.root, made["id"], "B")
        self.assertEqual(self.song_and_history(), before)
        self.assertEqual(self.accepted_files(), [])

    def test_audition_refuses_a_candidate_replaced_in_place(self):
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        self.swap(self.root / made["variants"]["B"]["file"])
        with self.assertRaises(rt.StaleTake):
            rt.audition(self.root, made["id"], lead_bars=0.5, after_bars=0.0)

    def test_source_changed_while_proposing_is_never_bound_to_the_take(self):
        source = self.root / "takes/drums.wav"
        with patch.object(rt, "plan_range", self.once(source, rt.plan_range)):
            made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        before = self.song_and_history()
        with self.assertRaises(rt.StaleTake):
            rt.accept(self.root, made["id"], "B")
        self.assertEqual(self.song_and_history(), before)

    def test_source_changed_while_auditioning_is_refused(self):
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        with patch.object(rt, "_check_current", self.once(self.root / "takes/drums.wav", rt._check_current)):
            with self.assertRaises(rt.StaleTake):
                rt.audition(self.root, made["id"], lead_bars=0.5, after_bars=0.0)

    def test_candidate_changed_while_accepting_never_lands(self):
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        cand = (self.root / made["variants"]["B"]["file"]).resolve()
        real_sha, real_read = project.file_sha256, Path.read_bytes
        hit = []

        def after(path):
            if Path(path).resolve() == cand and not hit:
                hit.append(True)
                self.swap(cand)

        def sha(path):
            digest = real_sha(path)
            after(path)
            return digest

        def read(path):
            data = real_read(path)
            after(path)
            return data

        before = self.song_and_history()
        with patch.object(project, "file_sha256", sha), patch.object(Path, "read_bytes", read):
            try:
                done = rt.accept(self.root, made["id"], "B")
            except rt.StaleTake:
                done = None
        self.assertTrue(hit)
        if done is None:
            self.assertEqual(self.song_and_history(), before)
            self.assertEqual(self.accepted_files(), [])
        else:
            self.assertEqual(project.file_sha256(self.root / done["source"]), made["variants"]["B"]["sha256"])

    def test_source_changed_while_accepting_is_refused_without_a_trace(self):
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        before = self.song_and_history()
        with patch.object(rt, "_check_current", self.once(self.root / "takes/drums.wav", rt._check_current)):
            with self.assertRaises(rt.StaleTake):
                rt.accept(self.root, made["id"], "B")
        self.assertEqual(self.song_and_history(), before)
        self.assertEqual(self.accepted_files(), [])

    def test_failed_write_leaves_no_partial_file_or_undo_step(self):
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        before = self.song_and_history()
        with patch.object(rt.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                rt.accept(self.root, made["id"], "B")
        self.assertEqual(self.song_and_history(), before)
        self.assertEqual(sorted(p.name for p in (self.root / "takes").iterdir()), ["drums.wav", "keys.wav"])

    def test_original_changed_while_reverting_is_refused_without_a_trace(self):
        made = rt.propose(self.root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
        rt.accept(self.root, made["id"], "B")
        before = self.song_and_history()
        with patch.object(project, "file_sha256", self.once(self.root / "takes/drums.wav", project.file_sha256)):
            with self.assertRaises(rt.StaleTake):
                rt.revert(self.root, "drums")
        self.assertEqual(self.song_and_history(), before)


class AuditionTests(unittest.TestCase):
    def song(self, tmp, source="takes/drums.wav"):
        root = Path(tmp) / "Song"
        project.init_song(root, name="Reel", bpm=120.0, bars=4)
        audio, _ = drum_take()
        sf.write(str(root / source), audio, 48000, subtype="FLOAT")
        project.add_track(root, "drums", "stem", source)
        return root

    def edit_song(self, root, change):
        song = json.loads((root / "song.json").read_text(encoding="utf-8"))
        change(song)
        (root / "song.json").write_text(json.dumps(song, indent=2) + "\n", encoding="utf-8")

    def test_audition_never_writes_through_to_a_song_file(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(project, "current_branch", return_value="t"), \
                patch.object(project, "current_commit", return_value="t"):
            root = self.song(tmp, source="takes/.audition.wav")
            made = rt.propose(root, "drums", 2.0, 3.0, styles=["sparse", "active"], seed=4)
            before = project.file_sha256(root / "takes/.audition.wav")
            rt.audition(root, made["id"], lead_bars=0.5, after_bars=0.0)
            self.assertEqual(project.file_sha256(root / "takes/.audition.wav"), before)

    def test_the_audition_copy_shares_no_midi_file_with_the_song(self):
        # MIDI files are rewritten where they are, so a linked copy would carry a write into the song.
        with tempfile.TemporaryDirectory() as tmp, patch.object(project, "current_branch", return_value="t"), \
                patch.object(project, "current_commit", return_value="t"):
            root = self.song(tmp)
            tune = root / "midi/keys.mid"
            midi_ops.write_midi(midi_ops.MidiDocument(960, 120.0, (4, 4), [midi_ops.Note(0, 1, 60, 90, 0, 0)], []), tune)
            project.add_track(root, "keys", "midi", "midi/keys.mid")
            before = tune.read_bytes()
            made = rt.propose(root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
            rt.audition(root, made["id"], lead_bars=0.5, after_bars=0.0)
            self.assertEqual(tune.read_bytes(), before)
            stage = Path(tmp) / "stage"
            rt._stage(root, stage, "drums", b"candidate", ".wav")
            midi_ops.write_midi(midi_ops.MidiDocument(960, 120.0, (4, 4), [midi_ops.Note(0, 1, 72, 90, 0, 0)], []),
                                stage / "midi/keys.mid")
            self.assertEqual(tune.read_bytes(), before)

    def test_drums_outside_takes_can_be_auditioned(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(project, "current_branch", return_value="t"), \
                patch.object(project, "current_commit", return_value="t"):
            root = self.song(tmp, source="stems/drums.wav")
            self.assertEqual(list((root / "takes").iterdir()), [])
            made = rt.propose(root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
            reel = rt.audition(root, made["id"], lead_bars=0.5, after_bars=0.0)
            self.assertEqual([s["variant"] for s in reel["segments"]], ["A", "B"])

    def test_every_other_track_plays_its_own_file_in_the_audition(self):
        import daw

        with tempfile.TemporaryDirectory() as tmp, patch.object(project, "current_branch", return_value="t"), \
                patch.object(project, "current_commit", return_value="t"):
            root = self.song(tmp)
            frames = sf.info(str(root / "takes/drums.wav")).frames
            tone = 0.25 * np.sin(2 * np.pi * 600.0 * np.arange(frames) / 48000)
            sf.write(str(root / "takes/.audition.wav"), np.stack([tone, tone], 1), 48000, subtype="FLOAT")
            project.add_track(root, "pad", "stem", "takes/.audition.wav")
            made = rt.propose(root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
            reel = rt.audition(root, made["id"], lead_bars=0.5, after_bars=0.0)
            linear = daw.render_song(root, tag="linear", encode_flac=False, measure_loudness=False, final=False)
            full = sf.read(linear["master_wav"], always_2d=True, dtype="float32")[0]
            mix = sf.read(reel["mix"], always_2d=True, dtype="float32")[0]
            a = reel["segments"][0]
            heard = mix[int(round(a["start_s"] * 48000)):int(round(a["end_s"] * 48000))]
            s0 = int(round(a["song_start_s"] * 48000))
            self.assertTrue(np.array_equal(heard, full[s0:s0 + len(heard)]), "A is the song as it renders")

    def test_loop_settings_do_not_move_the_audition(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(project, "current_branch", return_value="t"), \
                patch.object(project, "current_commit", return_value="t"):
            root = self.song(tmp)
            made = rt.propose(root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
            linear = rt.audition(root, made["id"], lead_bars=0.0, after_bars=0.0)
            expected = sf.read(linear["mix"], always_2d=True)[0]
            self.edit_song(root, lambda s: s.update(loop={**(s.get("loop") or {}), "enabled": True,
                                                          "start_bar": 2, "end_bar": 4}))
            looped = rt.audition(root, made["id"], lead_bars=0.0, after_bars=0.0)
            got = sf.read(looped["mix"], always_2d=True)[0]
            self.assertEqual(looped["segments"], linear["segments"])
            self.assertGreater(len(expected), 0)
            self.assertTrue(np.array_equal(got, expected))

    def test_a_song_relative_master_reference_is_rendered(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(project, "current_branch", return_value="t"), \
                patch.object(project, "current_commit", return_value="t"):
            root = self.song(tmp)
            (root / "refs").mkdir()
            audio, _ = drum_take(seed=11)
            sf.write(str(root / "refs/reference.wav"), audio, 48000, subtype="FLOAT")
            self.edit_song(root, lambda s: s.setdefault("master", {}).update(reference={"path": "refs/reference.wav"}))
            made = rt.propose(root, "drums", 2.0, 3.0, styles=["sparse"], seed=4)
            reel = rt.audition(root, made["id"], lead_bars=0.5, after_bars=0.0)
            self.assertEqual([s["variant"] for s in reel["segments"]], ["A", "B"])

    def test_reel_plays_a_b_c_one_at_a_time_over_the_same_bars(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(project, "current_branch", return_value="t"), \
                patch.object(project, "current_commit", return_value="t"):
            root = Path(tmp) / "Song"
            project.init_song(root, name="Reel", bpm=120.0, bars=4)
            audio, _ = drum_take()
            sf.write(str(root / "takes/drums.wav"), audio, 48000, subtype="FLOAT")
            project.add_track(root, "drums", "stem", "takes/drums.wav")
            made = rt.propose(root, "drums", 2.0, 3.0, styles=["sparse", "active"], seed=4)
            before = project.file_sha256(root / "song.json")
            reel = rt.audition(root, made["id"], lead_bars=1.0, after_bars=0.5)
            self.assertEqual(project.file_sha256(root / "song.json"), before)
            self.assertEqual([s["variant"] for s in reel["segments"]], ["A", "B", "C"])
            lengths = {s["end_s"] - s["start_s"] for s in reel["segments"]}
            self.assertEqual(len(lengths), 1)
            for kind, segs in (("mix", reel["segments"]), ("dry", reel["dry_segments"])):
                data, sr = sf.read(reel[kind], always_2d=True)
                for a, b in zip(segs, segs[1:]):
                    gap = data[int(round(a["end_s"] * sr)):int(round(b["start_s"] * sr))]
                    self.assertTrue(np.all(gap == 0), "silence between versions; never blended")
            dry, sr = sf.read(reel["dry"], always_2d=True, dtype="float32")
            src, _ = sf.read(str(root / "takes/drums.wav"), always_2d=True, dtype="float32")
            a = reel["dry_segments"][0]
            s0 = int(round(a["song_start_s"] * sr))
            n = int(round((a["end_s"] - a["start_s"]) * sr))
            seg = dry[int(round(a["start_s"] * sr)):int(round(a["start_s"] * sr)) + n]
            self.assertTrue(np.array_equal(seg, src[s0:s0 + n]), "A is the untouched source")

    def test_earlier_versions_are_released_before_the_next_one_renders(self):
        import tracemalloc

        import daw

        with tempfile.TemporaryDirectory() as tmp, patch.object(project, "current_branch", return_value="t"), \
                patch.object(project, "current_commit", return_value="t"):
            root = Path(tmp) / "Song"
            project.init_song(root, name="Reel", bpm=120.0, bars=12)
            audio, _ = drum_take(bars=12)
            sf.write(str(root / "takes/drums.wav"), audio, 48000, subtype="FLOAT")
            project.add_track(root, "drums", "stem", "takes/drums.wav")
            made = rt.propose(root, "drums", 10.0, 11.0, styles=["sparse", "active"], seed=4)
            size = (root / "takes/drums.wav").stat().st_size
            render, held = daw.render_song, []

            def measured(*args, **kwargs):
                held.append(tracemalloc.get_traced_memory()[0])
                return render(*args, **kwargs)

            tracemalloc.start()
            try:
                with patch.object(daw, "render_song", measured):
                    reel = rt.audition(root, made["id"], lead_bars=0.5, after_bars=0.0)
            finally:
                tracemalloc.stop()
            self.assertEqual(reel["order"], ["A", "B", "C"])
            for letter, before, now in zip("BC", held, held[1:]):
                self.assertLess(now, before - size // 2,
                                f"{letter} renders while an earlier version's audio or file is still held")


class DiscoveryTests(unittest.TestCase):
    def test_parser_is_readable_by_the_command_registry(self):
        real = commands.constant

        def groups(module, key):
            value = real(module, key)
            return {**value, "takes": "range_takes.py"} if key == "GROUPS" else value

        with patch.object(commands, "constant", side_effect=groups):
            registry = commands.discover()
        ops = {op for op in registry if op.startswith("takes.")}
        self.assertEqual(ops, {"takes." + v for v in ("analyze", "propose", "audition", "accept", "revert", "discard", "list")})
        schema = commands.connector(registry)["takes.propose"]
        self.assertIn("track", schema["required"])
        args = commands.compile_args(registry, "takes.accept", {"song_dir": "song", "take": "rt-1", "variant": "B"})
        self.assertEqual(args[:2], ["takes", "accept"])


if __name__ == "__main__":
    unittest.main()
