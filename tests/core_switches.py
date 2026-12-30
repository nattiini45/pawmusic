"""Every switch and choice of every tool, on from the first sample of the song, gives finite sound."""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
import core_host

S = 48000
# Sound from the very first sample, and a song that starts with silence.
INPUTS = {
    "sound": np.random.default_rng(1).uniform(-0.3, 0.3, (S // 2, 2)).astype(np.float32),
    "silence": np.zeros((S // 2, 2), dtype=np.float32),
}


def settings(control):
    if control["scale"] == "switch":
        return [True, False]
    if control["scale"] == "choice":
        return list(control["values"])
    return []


def cases():
    """(tool, version, params) with one switch or choice set, also those of a band or a step."""
    for tool in core_host.Core().describe()["tools"]:
        yield tool["kind"], tool["version"], {}
        for control in tool["controls"]:
            for value in settings(control):
                yield tool["kind"], tool["version"], {control["name"]: value}
        for group in tool.get("groups", []):
            for control in group["controls"]:
                for value in settings(control):
                    yield tool["kind"], tool["version"], {group["name"]: [{"id": "i1", control["name"]: value}]}


class SwitchTests(unittest.TestCase):
    def test_every_switch_and_choice_is_finite_from_the_first_sample(self):
        ran, faults, refused = 0, [], []
        for kind, version, params in cases():
            stage = {"fx": kind, "v": version, "id": "x", "params": params}
            for label, audio in INPUTS.items():
                song = {"bpm": 120, "tracks": {"T": {"fx": [stage]}}}
                try:
                    out, _ = core_host.render(song, {("track", "T"): audio}, 0, len(audio), kinds=("post",))
                except FloatingPointError as exc:
                    faults.append(f"{kind} {version} {params} on {label}: {exc}")
                    continue
                except ValueError as exc:  # the core refuses the stage with a reason
                    refused.append(f"{kind} {params}: {exc}")
                    continue
                ran += 1
                if not np.isfinite(out[("post", "T")]).all():
                    faults.append(f"{kind} {version} {params} on {label}: a sample is not finite")
        self.assertEqual(faults, [])
        self.assertGreater(ran, 300, refused[:10])


if __name__ == "__main__":
    unittest.main()
