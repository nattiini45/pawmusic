"""The suggestions for smooth, de-ess, attack and sustain, align and breaths:
each finds its planted problem with a measured reason, says nothing about clean
material, and its ops play in the real core. A fixed answer must fail."""
import unittest

import numpy as np

from core_shape_common import S, apply, fails, hits, lin, one, rms_db, run, stage, stereo, wasm
from core_align import mics, source
from core_breath import phrase
from core_deess import line
from core_smooth import pink, ringing

import shape_suggest


def problem(kind):
    if kind == "smooth":
        return {"T": ringing(seconds=4.0)}
    if kind == "deess":
        return {"T": line()[0]}
    if kind == "transient":
        # Hits that ring on almost as loud as they start.
        x, _ = hits(count=6, every=1.2, tau=0.6)
        return {"T": x}
    if kind == "align":
        return mics(137.0, True)
    return {"T": phrase()[0]}


def clean(kind):
    if kind == "align":
        # Two different parts: nothing to line up.
        return {"a": stereo(source(3.0, 1)), "b": stereo(source(3.0, 2))}
    if kind == "transient":
        x, _ = hits(count=10, every=0.4, tau=0.05)
        return {"T": x}
    # Plain noise with equal power per octave.
    return {"T": stereo(pink(4.0))}


def check(kind, suggest):
    found = suggest(problem(kind))
    assert found["findings"] and found["ops"], f"{kind}: nothing found on the planted problem"
    assert all(f["reason"] and any(c.isdigit() for c in f["reason"]) for f in found["findings"]), f"{kind}: a reason without a number"
    nothing = suggest(clean(kind))
    assert not nothing["findings"] and not nothing["ops"], f"{kind}: found {nothing['findings']} on clean material"
    return found


def play(found, stems):
    """Every op as a stage on its track; the song must load and change the sound."""
    for op in found["ops"]:
        name = op["target"].split(":", 1)[1]
        x = stems[name]
        out = run(one(stage(op["tool"], **op["params"])), {"T": x})["T"]
        assert float(np.abs(out - x).max()) > 1e-4, f"{op['tool']} changes nothing"


class SuggestTests(unittest.TestCase):
    def test_each_finds_its_problem_and_nothing_else(self):
        for kind, rule in shape_suggest.RULES.items():
            with self.subTest(kind):
                found = check(kind, lambda stems: rule(stems, core_path=wasm()))
                print("\n  " + found["findings"][0]["reason"], end="")
                play(found, problem(kind))

    def test_a_fixed_answer_fails(self):
        for kind in shape_suggest.RULES:
            fixed = {"findings": [{"track": "T", "reason": "Turn it down by 3 dB."}], "ops": [{"op": "add", "target": "track:T", "tool": "paw:" + kind, "params": {}}]}
            fails(self, check, kind, lambda stems: fixed)

    def test_breath_marks_are_readable(self):
        x, marks = phrase()
        got = shape_suggest.breath_marks(x, core_path=wasm())
        self.assertEqual([m["kind"] for m in got], ["breath"] * 3 + ["pop"], got)


if __name__ == "__main__":
    unittest.main()
