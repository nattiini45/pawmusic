"""Use generated PCM to exercise the listening-reel checker, including its command line."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
import soundfile as sf

from check_reel import verify


class CueChecks(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        home = Path(temporary.name)
        self.plan, self.output = home / "order.json", home / "mix.flac"
        self.origins = []
        self.rows = []
        self.sections = []
        rng = np.random.default_rng(954)
        for label in ("Left", "Right"):
            raw = rng.integers(-16000, 16000, size=(97000, 2), dtype=np.int32) * 65536
            src = home / (label + ".wav")
            self.origins.append(src)
            sf.write(src, raw, 44100, subtype="PCM_24", format="WAVEX" if label == "Right" else "WAV")
        pos = 0
        for label, item, start, size in (("x", 1, 200, 88000), ("y", 0, 0, 3000), ("z", 1, 200, 88000)):
            src = self.origins[item]
            data, _ = sf.read(src, start=start, frames=size, dtype="int32")
            self.sections.append(data)
            self.rows.append(dict(label=label, at=pos, source=src.name, frames=size, first=start,
                                  sha256=hashlib.sha256(src.read_bytes()).hexdigest()))
            pos += size
        self.mix = np.concatenate(self.sections)
        self.plan.write_text(json.dumps(self.rows), encoding="utf-8")
        sf.write(self.output, self.mix, 44100, subtype="PCM_24")

    def cli(self):
        return subprocess.run([sys.executable, "-B", Path(__file__).with_name("check_reel.py"), self.plan,
                               self.output], text=True, capture_output=True, timeout=90)

    def test_exact_repeat_and_extensible_input(self):
        self.assertEqual(verify(self.plan, self.output), (3, len(self.mix), 44100))
        result = self.cli()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"{len(self.mix)} frames", result.stdout)
        self.assertNotIn(str(self.output.parent), result.stdout)

    def test_wrong_order_is_a_failure_at_cli(self):
        sf.write(self.output, np.roll(self.mix, 3000, axis=0), 44100, subtype="PCM_24")
        result = self.cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("PCM", result.stderr)

    def test_one_bit_after_two_blocks(self):
        self.mix[65540, 1] ^= 256
        sf.write(self.output, self.mix, 44100, subtype="PCM_24")
        with self.assertRaisesRegex(ValueError, "65540"):
            verify(self.plan, self.output)

    def test_full_source_is_bound(self):
        self.origins[1].write_bytes(self.origins[1].read_bytes() + b"extra")
        with self.assertRaisesRegex(ValueError, "digest"):
            verify(self.plan, self.output)

    def test_labels_locations_and_ranges(self):
        for field in ({"label": ""}, {"label": "Y"}, {"at": 1}, {"frames": 0}, {"first": -1},
                      {"first": True}, {"first": 96999}, {"at": 0.0}, {"sha256": None}, {"level": 1},
                      {"source": ""}, {"source": "../Right.wav"}, {"source": "C:Right.wav"},
                      {"source": "con.wav"}, {"source": "mix.flac"}):
            self.plan.write_text(json.dumps([self.rows[0] | field, *self.rows[1:]]), encoding="utf-8")
            with self.subTest(field=field), self.assertRaises(ValueError):
                verify(self.plan, self.output)

    def test_duplicate_keys_and_invalid_documents(self):
        duplicate = json.dumps(self.rows).replace('"label": "x"', '"label":"x","label":"x"')
        for raw in ("[]", "true", "{}", "[[]]", "[0]", duplicate):
            self.plan.write_text(raw, encoding="utf-8")
            with self.subTest(prefix=raw[:12]), self.assertRaises(ValueError):
                verify(self.plan, self.output)

    def test_reject_incomplete_or_incompatible_reel(self):
        for data, rate, subtype in [(self.mix, 48000, "PCM_24"), (self.mix[:, 0], 44100, "PCM_24"),
                                    (self.mix, 44100, "PCM_16"), (self.mix[:-1], 44100, "PCM_24"),
                                    (self.mix, 44100, "FLOAT"), (np.concatenate([self.mix, self.mix[:1]]), 44100, "PCM_24")]:
            path = self.output.with_suffix(".wav")
            sf.write(path, data, rate, subtype=subtype)
            with self.subTest(shape=data.shape, rate=rate, subtype=subtype), self.assertRaises(ValueError):
                verify(self.plan, path)


if __name__ == "__main__":
    unittest.main()
