"""Every choice between sounds: each value has its line, `earlier` is the version before bit for bit, the
master's ceiling takes the limiter's and gives back an older song's export, and switching while the song plays
leaves no hole."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
sys.path.insert(0, str(ROOT / "integrations" / "minimax-code" / "miniapp" / "node"))
import core_host
import daw
import pawmusic_helper as helper
import project
from core_mastering import Case, S, music, stereo  # noqa: E402

BLOCK = core_host.BLOCK
RETURN_TOOL = [{"fx": "paw:reverb", "id": "r1", "params": {"dry": False}}]
# kind: (newest version, its choice, settings under which the sounds differ)
CHOICES = {
    "paw:tape": (2, "detail", {"drive_db": 9.0}),
    "paw:filter": (2, "detail", {"drive_db": 30.0, "resonance_pct": 70.0}),
    "paw:reverb": (2, "tail", {}),
    "paw:limit": (4, "low_end", {"gain_db": 9.0}),
}


def table():
    return {(t["kind"], t["version"]): t for t in core_host.Core().describe()["tools"]}


def one(kind, params, **fields):
    stage = {"fx": kind, "id": "t", "params": params, **fields}
    return {"bpm": 120, "sound": 3, "tracks": {"T": {"fx": [stage]}}}


def post(song, x):
    return core_host.render(song, {("track", "T"): x}, 0, len(x), kinds=("post",))[0][("post", "T")]


def edited_while_playing(before, after, x, at):
    """x through `before`, and from sample `at` through `after`, loaded over it while it plays."""
    core = core_host.Core()
    core.call("paw_rest")
    core._send("paw_load", json.dumps(before))
    core.call("paw_seek", 0.0)
    out = np.zeros((len(x) // BLOCK * BLOCK, 2), np.float32)
    for n in range(len(x) // BLOCK):
        if n in (0, at // BLOCK):
            if n:
                core._send("paw_load", json.dumps(after))
            layout = json.loads(core._text(core.call("paw_layout")))
            which = next(i for i, o in enumerate(layout["outputs"]) if o["kind"] == "post")
        core._view(core.call("paw_input", 0))[:] = x[n * BLOCK : (n + 1) * BLOCK].T
        core.call("paw_run")
        out[n * BLOCK : (n + 1) * BLOCK] = core._view(core.call("paw_output", which)).T
    return out


class SoundChoices(Case):
    def test_every_value_has_a_name_and_a_line(self):
        for kind, (version, name, _) in CHOICES.items():
            control = next(c for c in table()[kind, version]["controls"] if c["name"] == name)
            self.assertEqual(len(control["lines"]), len(control["values"]), kind)
            self.assertIn("earlier", control["values"], kind)
            self.assertTrue(all(control["lines"]), kind)

    def test_earlier_is_the_version_before_and_the_others_are_not(self):
        x = music(3)
        for kind, (version, name, params) in CHOICES.items():
            values = next(c for c in table()[kind, version]["controls"] if c["name"] == name)["values"]
            before = post(one(kind, params, v=version - 1), x)
            self.assertTrue(np.array_equal(post(one(kind, {**params, name: "earlier"}, v=version), x), before), kind)
            heard = [post(one(kind, {**params, name: value}, v=version), x) for value in values]
            for i, a in enumerate(heard):
                for j in range(i + 1, len(heard)):
                    self.assertFalse(np.array_equal(a, heard[j]), f"{kind}: {values[i]} and {values[j]} are the same sound")

    def test_the_master_ceiling_takes_the_limiters_choice(self):
        x = music(3)

        def master(sound=3, **given):
            song = {"bpm": 120, "sound": sound, "tracks": {"T": {}},
                    "master": {"mix": "core", "limiter": "true_peak", "ceiling_db": -1.0, "gain_db": 9.0, **given}}
            out = core_host.render(song, {("track", "T"): x}, 0, len(x), kinds=("master",))[0]
            return next(iter(out.values()))

        usual = master()
        self.assertTrue(np.array_equal(master(low_end="kick_rounded"), usual))
        self.assertTrue(np.array_equal(master(2, low_end="kick_rounded"), usual), "a song of an earlier sound takes it too")
        self.assertTrue(np.array_equal(master(low_end="earlier"), master(2)))
        for way in ("kick_whole", "bass_apart"):
            self.assertFalse(np.array_equal(master(low_end=way), usual), way)
        with self.assertRaisesRegex(ValueError, "low_end"):
            master(low_end="loud")

    def test_switching_while_playing_leaves_no_hole_in_a_reverb_tail(self):
        x = stereo((0.12 * np.random.default_rng(3).standard_normal(6 * S)).astype(np.float32))
        wet = {"space": "hall", "dry": False, "amount_db": 0.0}
        a, b = (one("paw:reverb", {**wet, "tail": t}, v=2, auto_level=False) for t in ("in_tune", "earlier"))
        for first, second in ((a, b), (b, a)):
            y = edited_while_playing(first, second, x, 2 * S)
            alone = [post(first, x), post(second, x)]
            n = S // 20
            for i in range(2 * S - n, 5 * S, n // 2):
                level = lambda s: 10 * np.log10(np.mean(s[i : i + n].astype(np.float64) ** 2) + 1e-30)
                self.assertGreater(level(y) - min(level(s) for s in alone), -1.0, f"the tail drops at sample {i}")

    def test_switching_while_playing_never_drops_the_sound_out(self):
        tone = (0.25 * np.sin(2 * np.pi * 220 * np.arange(4 * S) / S)).astype(np.float32)
        x = stereo(tone)
        for kind, (version, name, _) in CHOICES.items():
            values = next(c for c in table()[kind, version]["controls"] if c["name"] == name)["values"]
            for first, second in zip(values, values[1:] + values[:1]):
                stages = [one(kind, {name: value}, v=version) for value in (first, second)]
                y = edited_while_playing(*stages, x, 2 * S)[:, 0]
                steady = min(np.abs(y[S : 2 * S]).max(), np.abs(y[-S // 2 :]).max())
                cycle = S // 220 + 2
                quietest = min(np.abs(y[i : i + cycle]).max() for i in range(2 * S - S // 10, 3 * S, cycle))
                self.assertGreater(20 * np.log10(quietest / steady), -6.0, f"{kind}: {first} to {second}")


class CeilingRoundTrip(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def song(self, name, revision, core_by):
        root = Path(self.tmp.name) / name
        project.init_song(root, name=name)
        t = np.arange(48000 * 4) / 48000
        x = (0.8 * np.sin(2 * np.pi * 55 * t) + 0.5 * np.random.default_rng(5).standard_normal(len(t)) * ((t % 0.5) < 0.05)).astype(np.float32)
        (root / "takes").mkdir(exist_ok=True)
        sf.write(root / "takes" / "keys.wav", np.stack([x, x], 1), 48000, subtype="FLOAT")
        song = project.load_song(root)
        song.update(bpm=120, bars=2)
        song["tracks"] = {"keys": {"id": "keys", "kind": "stem", "source": "takes/keys.wav", "clips": [{"start_bar": 0.0}]}}
        song["master"].update(limiter="true_peak", ceiling_db=-1.0, gain_db=12.0)
        if core_by == "mix":
            song["master"]["mix"] = "core"
        else:
            song["returns"]["room"]["chain"] = RETURN_TOOL
        if revision == 1:
            del song["sound"]
        else:
            song["sound"] = revision
        project.save_song(root, song)
        return root

    def pick(self, root, way):
        song = project.load_song(root)
        song["master"], _before = helper._clean_master(project, root, song, {"low_end": way, "mix": "core"})
        project.save_song(root, song)
        return project.load_song(root)["master"].get("low_end")

    def export(self, root):
        daw.render_song(root, tag="check", encode_flac=False, measure_loudness=False)
        return (root / "renders" / "check" / "master.wav").read_bytes()

    def test_earlier_gives_back_the_export_of_an_older_song(self):
        for revision in (1, 2):
            for core_by in ("mix", "return"):
                with self.subTest(revision=revision, core_by=core_by):
                    root = self.song(f"old-{revision}-{core_by}", revision, core_by)
                    before = self.export(root)
                    self.assertEqual(self.pick(root, "kick_rounded"), "kick_rounded")
                    self.assertNotEqual(self.export(root), before)
                    self.assertIsNone(self.pick(root, "earlier"), "the song's own sound decides again")
                    self.assertEqual(self.export(root), before)

    def test_a_current_song_keeps_earlier_as_its_choice(self):
        root = self.song("new", project.SOUND_REVISION, "mix")
        before = self.export(root)
        self.assertEqual(self.pick(root, "earlier"), "earlier")
        self.assertNotEqual(self.export(root), before)


if __name__ == "__main__":
    unittest.main()
