"""The last oversampler filter down and the delay-line read work in single
precision, to lower the load of saturation, tape, clipper, echo and whatever
else uses them. No single-precision version holds -120 dBFS at every level, so
the agreed bar against the same filters in double precision is: below -120 dBFS
for output up to +6 dBFS, and at least 120 dB under the output's own peak above
that.

precision_reference.npz holds every 97th frame of each output as the core gave
it before the change, and that output's peak. It was written with
python tests/core_precision.py --write <that core>.wasm

Build the core first: python engine/build.py
"""
import sys
import unittest
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "Tools"))
import core_delay  # noqa: E402
import core_drive  # noqa: E402
import core_golden  # noqa: E402
import core_host  # noqa: E402

REFERENCE = HERE / "precision_reference.npz"
STEP = 97


def through(kind, params, x, core, auto_level=False):
    fx = {"fx": "paw:" + kind, "id": "s", "params": params, "auto_level": auto_level}
    out, _ = core_host.render({"bpm": 120, "tracks": {"T": {"fx": [fx]}}}, {("track", "T"): x}, 0, len(x), kinds=("post",), core=core)
    return out[("post", "T")]


def cases(core=None):
    """Name to output: the material behind each renewed fixed hash, then the same
    tools far above full scale."""
    made = core or core_host.Core
    passage = core_drive.passage(4.0)
    for character in core_drive.CHARACTERS:
        yield f"drive {character}", through("drive", {"drive_db": 15, "character": character, "bias": 0.2}, passage, made())
    material = core_golden.material()
    for name in ("clip-1", "tape-1"):
        yield name, core_golden.play(core_golden.SETTINGS[name], material, core=made())
    tape = {"note": "1/8d", "loop_drive_db": 10, "drift_cents": 8, "feedback": 0.6}
    yield "echo tape", through("delay", tape, core_delay.passage(4.0), made())
    loud = (np.random.default_rng(1).uniform(-4, 4, (4 * core_drive.S, 2))).astype(np.float32)
    yield "drive loud", through("drive", {"drive_db": 24, "character": "warm"}, loud, made(), True)
    yield "tape loud", through("tape", {"drive_db": 9, "tuning": "two", "wow": 0.5}, loud, made(), True)
    yield "clip loud", through("clip", {"threshold_db": -12, "knee_db": 3, "bands": "three"}, loud, made(), True)
    yield "echo loud", through("delay", {"time_ms": 123.4567, "drift_cents": 20, "feedback": 0.95, "loop_drive_db": 18}, loud, made())


def limit(peak):
    return 1e-6 if peak <= 10 ** (6 / 20) else peak * 1e-6


def check(name, y, reference):
    peak = float(reference[name + " peak"])
    worst = float(np.abs(y[::STEP].astype(np.float64) - reference[name]).max())
    assert worst < limit(peak), f"{name}: {20 * np.log10(worst):.1f} dBFS from double precision, output peak {20 * np.log10(peak):.1f}"


def write(path):
    held = {}
    for name, y in cases(lambda: core_host.Core(Path(path))):
        held[name], held[name + " peak"] = y[::STEP], np.abs(y).max()
    np.savez_compressed(REFERENCE, **held)


class Precision(unittest.TestCase):
    def test_single_precision_stays_within_the_bar_of_double(self):
        reference = np.load(REFERENCE)
        loudest = 0.0
        for name, y in cases():
            with self.subTest(name):
                check(name, y, reference)
                loudest = max(loudest, float(reference[name + " peak"]))
        self.assertGreater(loudest, 10 ** (12 / 20), "nothing far above full scale was checked")

    def test_a_difference_past_the_bar_is_caught(self):
        reference = np.load(REFERENCE)
        moved = through("drive", {"drive_db": 15.0002, "character": "soft", "bias": 0.2}, core_drive.passage(4.0), core_host.Core())
        with self.assertRaises(AssertionError):
            check("drive soft", moved, reference)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--write"]:
        write(sys.argv[2])
    else:
        unittest.main()
