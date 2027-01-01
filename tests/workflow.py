"""Offline smoke tests of the independent instrumental exercise. Never run external inference."""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1] / "workflows/open-weight-models"
sys.path.insert(0, str(ROOT))
import exercise
import render
import setup


class Workflow(unittest.TestCase):
    def test_release(self):
        asset = json.loads((ROOT / "models.json").read_bytes())["models"][0]["release_asset"]
        self.assertEqual(asset["sha256"], "18c667f4dda826b607d6a63b0c9fc77d96eb96348a46732e1e4828f76bf5c960")
        self.assertEqual(setup.MODELS[0]["release_asset"], asset)
        with tempfile.TemporaryDirectory() as work:
            for model in ("A", "Y"):
                with self.assertRaises(FileNotFoundError):
                    setup.verify(Path(work), model)

    def test_integrity(self):
        files = set()
        for line in (ROOT / "SHA256SUMS.txt").read_text(encoding="utf-8").splitlines():
            expected, path = line.split("  ")
            self.assertEqual(Path(path).name, path)
            self.assertNotIn(path, files)
            files.add(path)
            self.assertEqual(hashlib.sha256((ROOT / path).read_bytes()).hexdigest(), expected, path)
        self.assertEqual(files, {p.name for p in ROOT.iterdir() if p.is_file()} - {"SHA256SUMS.txt"})
        for name, raw in exercise.exercise().items():
            self.assertEqual((ROOT / name).read_bytes(), raw)
        proof = json.loads((ROOT / "exercise-proof.json").read_bytes())
        self.assertFalse(proof["external_inference"])
        self.assertEqual((proof["bars"], proof["notes"], proof["bpm"]), (8, 30, 96))
        import mido
        midi = mido.MidiFile(ROOT / "Exercise.mid")
        self.assertTrue(all(m.type not in ("lyrics", "text", "sysex") for m in midi))

    def test_filters_and_opt_in(self):
        out = io.StringIO()
        with patch.object(render, "batch") as batch, contextlib.redirect_stdout(out):
            with self.assertRaises(ValueError):
                render.main(["--model", "A", "Y01"])
            render.main([])
            batch.assert_not_called()
            self.assertEqual(len(json.loads(out.getvalue())), 18)
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                render.main(["--run-local"])
            batch.assert_not_called()
            with tempfile.TemporaryDirectory() as home, tempfile.TemporaryDirectory() as dest, \
                    patch.dict(render.os.environ, PAWMUSIC_AUDITION_DIR=home, PAWMUSIC_OUT_DIR=dest), \
                    patch.object(render, "WORK_DIR", Path(home)), patch.object(render, "dest", Path(dest)), \
                    patch.object(setup, "verify") as verify:
                for model in ("A", "Y"):
                    render.main(["--model", model, "--run-local"])
                    verify.assert_called_with(Path(home), model)
                self.assertEqual([len(c.args[0]) for c in batch.call_args_list], [9, 9])


if __name__ == "__main__":
    unittest.main()
