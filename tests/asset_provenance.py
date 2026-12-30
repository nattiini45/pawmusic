"""Offline provenance and real numerical inference checks, independent of user recordings."""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "integrations/minimax-code"
sys.path[:0] = [str(ROOT / "Tools"), str(APP / "miniapp/node")]
import mix_model
import note_check
import note_check_train

FOREST = "Tools/note_check_model.npz"
MIX = "integrations/minimax-code/miniapp/node/mix_model.npz"
REFERENCE = "tests/precision_reference.npz"
EXERCISE = "workflows/open-weight-models/Exercise.mid"
ASSETS = {FOREST, MIX, REFERENCE, EXERCISE, "engine/paw-core.wasm", "engine/classic-fx.wasm",
          "integrations/minimax-code/icon.png", "integrations/minimax-code/miniapp/client/grain.png"}


class Assets(unittest.TestCase):
    def test_exact_files_and_credits(self):
        inventory = json.loads((ROOT / "assets.json").read_bytes())
        self.assertEqual(set(inventory), ASSETS)
        for name, info in inventory.items():
            with self.subTest(asset=name):
                asset = ROOT / name
                self.assertFalse(asset.is_symlink())
                raw = asset.read_bytes()
                self.assertEqual(len(raw), info["bytes"])
                self.assertEqual(hashlib.sha256(raw).hexdigest(), info["sha256"])
                self.assertTrue(info["licence"].startswith("MIT"))
                for key in ("recipe", "credits"):
                    path = (ROOT / info[key]).resolve(strict=True)
                    self.assertTrue(path.is_file() and path.is_relative_to(ROOT))

    def test_clean_arrays_only_without_pickle_or_trailing_data(self):
        for name, count in ((FOREST, 25), (MIX, 18), (REFERENCE, 22)):
            with self.subTest(asset=name), zipfile.ZipFile(ROOT / name) as archive:
                self.assertFalse(archive.comment)
                self.assertEqual(len(archive.infolist()), count)
                self.assertEqual(len(set(archive.namelist())), count)
                for member in archive.infolist():
                    self.assertLess(member.file_size, 32 * 1024 * 1024)
                    self.assertRegex(member.filename, r"^[A-Za-z0-9_ .+-]+\.npy$")
                    self.assertFalse(member.comment)
                    raw = io.BytesIO(archive.read(member))
                    array = np.load(raw, allow_pickle=False)
                    self.assertFalse(raw.read(1))
                    if member.filename == "meta.npy":
                        self.assertEqual(name, FOREST)
                        metrics = json.loads(str(array))["measured"]
                        self.assertEqual(set(metrics), set(note_check.INSTRUMENTS))
                        for group in metrics.values():
                            self.assertGreater(group["notes"], 0)
                            self.assertNotIn("minutes_per_4_minutes", group)
                    else:
                        self.assertIn(array.dtype.kind, "iuf")
                        self.assertTrue(np.all(np.isfinite(array)))

    def test_real_forests_have_reachable_acyclic_nodes_and_usable_scores(self):
        for kind in note_check.INSTRUMENTS:
            with self.subTest(instrument=kind):
                model = note_check.Forest(kind)
                nodes = model.nodes
                self.assertEqual(len(nodes["root"]), 250)
                ends = np.append(nodes["root"][1:], len(nodes["feature"]))
                self.assertEqual(nodes["root"][0], 0)
                self.assertTrue(np.all(nodes["root"] < ends))
                upper = np.repeat(ends, ends - nodes["root"])
                inner = np.flatnonzero(nodes["feature"] >= 0)
                self.assertTrue(len(inner))
                reached = np.zeros(len(upper), dtype=np.int32)
                reached[nodes["root"]] += 1
                for way in ("left", "right"):
                    children = nodes[way][inner]
                    self.assertTrue(np.all(children > inner) and np.all(children < upper[inner]))
                    np.add.at(reached, children, 1)
                self.assertTrue(np.all(reached == 1))
                width = int(nodes["feature"].max()) + 1
                self.assertLess(width, 2048)
                scores = model.score(np.array([[0.] * width, [1.] * width]))
                self.assertTrue(np.all((scores >= 0) & (scores <= 1)))
                self.assertLess(model.low, model.high)

    def test_training_clock_is_not_part_of_the_serialized_model(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "demo.npz"
            meta = {"measured": {"keys": {"notes": 10}}}
            data = {"test": np.ones(2)}
            note_check_train.save_forest(path, meta, data)
            first = path.read_bytes()
            meta["measured"]["keys"]["minutes_per_4_minutes"] = 7.5
            note_check_train.save_forest(path, meta, data)
            self.assertEqual(first, path.read_bytes())

    def test_missing_forest_cannot_report_ready_or_trigger_a_download(self):
        with tempfile.TemporaryDirectory() as work, mock.patch.object(note_check, "home", return_value=Path(work)), \
                mock.patch.object(note_check, "FOREST", Path(work) / "absent.npz"), \
                mock.patch.object(note_check, "_fetch") as fetch:
            self.assertFalse(note_check.status()["installed"])
            with self.assertRaisesRegex(note_check.Missing, "forest"):
                note_check.download(0)
            fetch.assert_not_called()

    def test_a_replaced_onnx_file_is_refused_before_inference(self):
        with tempfile.TemporaryDirectory() as work, mock.patch.object(note_check, "home", return_value=Path(work)), \
                mock.patch.object(note_check, "_have_runtime", return_value=True):
            note_check._model_path().write_bytes(b"X" * note_check.MODEL["bytes"])
            with self.assertRaisesRegex(note_check.Missing, "differs from its pin"):
                note_check.basic_pitch(np.zeros(4, np.float32))

    def test_real_mix_networks_on_deterministic_local_input(self):
        t = np.arange(2 * mix_model.RATE) / mix_model.RATE
        signal = (0.25 * np.sin(2 * np.pi * 311 * t) * np.exp(-2 * t)).astype(np.float32)
        description = mix_model.describe(signal)
        probs = mix_model.job_odds(description)
        self.assertIsNotNone(probs)
        self.assertEqual(probs.shape, (len(mix_model.JOBS),))
        self.assertAlmostEqual(float(np.sum(probs)), 1.0, places=5)
        self.assertTrue(np.all((probs >= 0) & (probs <= 1)))
        self.assertTrue(np.array_equal(probs, mix_model.job_odds(description)))
        weights = mix_model._weights()
        tone = mix_model.forward(weights, "tone_", np.zeros((2, len(weights["tone_mean"]))))
        self.assertEqual(tone.shape, (2, 1))
        self.assertTrue(np.isfinite(tone).all())


if __name__ == "__main__":
    unittest.main()
