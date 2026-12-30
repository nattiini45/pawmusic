"""Target level (Tools/finishing.py) and dither and DC removal (paw:dither).
Every check also runs against a planted fake that must fail it."""
import math
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
from core_mastering import Case, S, integrated, kicks, lin, live_after_jump, music, noise, pink, play, sine, stage, stereo, true_peak  # noqa: E402
import compare
import daw
import finishing
import project
import publication  # noqa: F401  (the engine's, before pytest puts tests/publication.py in its way)


def tone_and_noise(y, hz=1000):
    """(highest harmonic, the noise around it), in dB, of a quiet tone."""
    # One second bins of eight averaged one-second stretches, so the noise reads steady.
    power = sum(np.abs(np.fft.rfft(y[k * S : (k + 1) * S, 0].astype(np.float64) * np.hanning(S))) ** 2 for k in range(1, 9))
    # Each harmonic against the noise right around it, which shaping moves.
    over = [power[hz * n - 1 : hz * n + 2].max() / np.median(power[hz * n - 200 : hz * n + 200]) for n in range(2, 12)]
    return float(10 * np.log10(max(over)))


def check_no_harmonics(process):
    x = sine(9 * S, 1000, -90.0)
    worst = tone_and_noise(process(x))
    assert worst < 7.0, f"a harmonic stands {worst:.1f} dB over the noise"
    return worst


class Dither(Case):
    def test_a_very_quiet_tone_keeps_no_harmonics_at_16_bit(self):
        for shape in finishing.SHAPES:
            check_no_harmonics(lambda x: finishing.finish(x, bits=16, shape=shape))

    def test_plain_cutting_fails(self):
        self.fails(check_no_harmonics, lambda x: (np.floor(x * 32768) / 32768).astype(np.float32))
        self.fails(check_no_harmonics, lambda x: (np.round(x * 32768) / 32768).astype(np.float32))

    def test_values_are_exact_steps_of_the_depth(self):
        x = music(4)
        for bits in finishing.BITS:
            y = finishing.finish(x, bits=bits, dc=False).astype(np.float64) * 2 ** (bits - 1)
            self.assertTrue(np.array_equal(y, np.round(y)), bits)
            self.assertGreater(np.abs(y / 2 ** (bits - 1) - x).max(), 0.0)
        self.assertLess(np.abs(finishing.finish(x, bits=16, dc=False) - x).max(), 2 / 32768)

    def test_shaped_noise_is_quieter_where_hearing_is_sharp(self):
        x = sine(3 * S, 100, -60.0)

        def mid_noise(shape):
            y = finishing.finish(x, bits=16, shape=shape)[S : 2 * S, 0] - x[S : 2 * S, 0]
            spec = np.abs(np.fft.rfft(y.astype(np.float64) * np.hanning(S))) ** 2
            return 10 * np.log10(spec[2000:5000].sum())

        flat, ear = mid_noise("flat"), mid_noise("ear")
        self.assertLess(ear, flat - 10.0)
        print(f"\n  noise at 2 to 5 kHz: ear shape {flat - ear:.1f} dB under flat", end="")

    def test_silence_stays_silent_and_dc_goes(self):
        silence = np.zeros((S, 2), np.float32)
        self.assertEqual(np.abs(finishing.finish(silence, bits=16)).max(), 0.0)
        offset = sine(8 * S, 200, -12.0) + 0.05
        y = finishing.finish(offset, bits=None)
        self.assertLess(abs(float(y[-S:].mean())), 1e-4)
        with self.assertRaises(AssertionError):
            self.assertLess(abs(float(finishing.finish(offset, bits=None, dc=False)[-S:].mean())), 1e-4)

    def test_the_same_song_position_gives_the_same_noise(self):
        x = music(6)
        stages = [stage("paw:dither", shape="ear", dc_filter=False)]
        whole = play(stages, x)
        self.assertTrue(np.array_equal(whole, live_after_jump(stages, x, 0, len(x))))
        part = finishing.finish(x[2 * S : 4 * S], bits=16, shape="ear", dc=False, start=2 * S)
        np.testing.assert_array_equal(part[S:], whole[3 * S : 4 * S])


class ExportDither(unittest.TestCase):
    """The 24-bit FLAC beside the float master."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "song"
        project.init_song(self.root, name="Dither", bpm=120.0, bars=2)
        sf.write(str(self.root / "stems/mix.wav"), music(4.0) * 0.3, S, subtype="FLOAT")
        project.add_track(self.root, "mix", "stem", "stems/mix.wav")

    def steps(self, master=None, **more):
        """The FLAC in 24-bit steps, and how far each sample of the 4 s of music
        (not the silent tail) is from the WAV's."""
        if master is not None:
            song = project.load_song(self.root)
            song["master"].update(master)
            project.save_song(self.root, song)
        receipt = daw.render_song(self.root, encode_flac=True, measure_loudness=False, **more)
        self.assertEqual(sf.info(receipt["master_wav"]).subtype, "FLOAT")
        flac = sf.read(receipt["master_flac"], always_2d=True)[0] * 2 ** 23
        wav = sf.read(receipt["master_wav"], always_2d=True)[0] * 2 ** 23
        return flac, (flac - wav)[: 4 * S]

    def test_the_flac_is_dithered_and_the_float_file_is_not(self):
        flac, off = self.steps()
        self.assertLess(np.abs(off).max(), 1.501)
        self.assertGreater(np.mean(off > 0.501), 0.12, "rounding and cutting never land more than half a step above")
        self.assertLess(abs(off.mean()), 0.02)
        self.assertTrue(np.array_equal(self.steps()[0], flac), "the same song gives the same file")
        part = self.steps(start_bar=1, end_bar=1.5)[0]
        self.assertTrue(np.array_equal(part, flac[2 * S : 2 * S + len(part)]), "a range has the noise of its place in the song")

    def test_cutting_without_noise_fails_the_measure(self):
        with patch.object(daw, "_flac_samples", lambda master, *rest: master):
            _, off = self.steps()
        self.assertEqual(np.mean(off > 0.501), 0)
        self.assertLess(off.mean(), -0.4, "without dither the encoder only cuts")

    def test_a_master_that_already_dithers_is_not_dithered_again(self):
        _, off = self.steps({"fx": [{"fx": "paw:dither", "id": "last", "params": {"bits": "16"}}], "gain_db": -3.0})
        self.assertLess(off.max(), 0.01)
        _, off = self.steps({"fx": [{"fx": "paw:dither", "id": "last", "params": {"bits": "off"}}], "gain_db": -3.0})
        self.assertGreater(np.mean(off > 0.501), 0.12)


class TargetLevel(Case):
    def test_the_meter_reads_the_standard_tone_and_agrees_with_another(self):
        self.assertAlmostEqual(finishing.loudness(sine(4 * S, 997, -23.0)), -23.0, delta=0.1)
        x = np.concatenate([pink(6 * S, -20), pink(12 * S, -60, 2)])
        self.assertAlmostEqual(finishing.loudness(x), compare.loudness(x)["lufs"], delta=0.15)
        self.assertAlmostEqual(finishing.true_peak(music(4)), true_peak(music(4)), delta=0.05)
        self.assertEqual(finishing.loudness(np.zeros((S, 2))), -math.inf)

    def test_loudness_targets_with_and_without_the_limiter(self):
        for name, x in (("music", music(12)), ("gated", np.concatenate([pink(6 * S, -20), pink(12 * S, -60, 2)])), ("kicks", kicks(12 * S, 0.7))):
            for target in (-23.0, -14.0, -11.0):
                y, report = finishing.set_level(x, target)
                self.assertTrue(report["within"], f"{name} {target}: {report}")
                self.assertAlmostEqual(integrated(y), target, delta=0.15, msg=f"{name} {target}")
                self.assertLessEqual(true_peak(y), -0.99, f"{name} {target}")
                self.assertEqual(report["after"], finishing.measure(y))

    def test_an_average_level_scaler_misses_the_gated_signal(self):
        x = np.concatenate([pink(6 * S, -20), pink(12 * S, -60, 2)])
        average = 10 * np.log10(np.mean(x.astype(float) ** 2) * 2)
        fake = (x * lin(-23.0 - average)).astype(np.float32)
        with self.assertRaises(AssertionError):
            self.assertAlmostEqual(integrated(fake), -23.0, delta=0.15)

    def test_peak_targets_and_honest_reports(self):
        x = music(4)
        y, report = finishing.set_level(x, -6.0, mode="peak")
        self.assertAlmostEqual(true_peak(y), -6.0, delta=0.05)
        self.assertTrue(report["within"])
        self.assertFalse(report["limited"])
        _, silent = finishing.set_level(np.zeros((S, 2)), -14.0)
        self.assertFalse(silent["within"])
        _, far = finishing.set_level(kicks(12 * S, 0.7), -5.0)
        self.assertFalse(far["within"])
        self.assertIn("note", far)
        for bad in (dict(target=-80.0), dict(target=-14.0, mode="rms"), dict(target=-14.0, ceiling_db=3.0)):
            with self.assertRaises(ValueError):
                finishing.set_level(x, **bad)


if __name__ == "__main__":
    unittest.main()
