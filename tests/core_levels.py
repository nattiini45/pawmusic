"""Automatic levels kept beside a song: measured once, then replayed to the same samples."""
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
import core_host  # noqa: E402
import daw  # noqa: E402
import levels  # noqa: E402
import midi_ops  # noqa: E402
import project  # noqa: E402

S = 48000


def song():
    comp = {"fx": "paw:comp", "id": "comp", "params": {"threshold_db": -30, "ratio": 4}}
    eq = {"fx": "paw:eq", "id": "eq", "params": {"bands": [{"id": "b", "hz": 900, "db": 6, "q": 1}]}}
    return {"bpm": 120, "tracks": {"a": {"fx": [eq, comp]}, "b": {"fx": [comp]}},
            "master": {"fx": [dict(eq, id="m")], "ceiling_db": -1.0, "limiter": "true_peak"}}


def stems():
    rng = np.random.default_rng(5)
    x = (rng.standard_normal((4 * S, 2)) * 0.1).astype(np.float32)
    x[2 * S:] *= 4
    return {("track", "a"): x, ("track", "b"): x[::-1].copy()}


def play(data, store=None):
    outputs, receipt = core_host.render(data, stems(), 0, 4 * S, kinds=("master",), store=store)
    return outputs[("master", "Master")], receipt.get("levels")


class Levels(unittest.TestCase):
    def test_kept_values_replay_the_measured_sound(self):
        with tempfile.TemporaryDirectory() as folder:
            store = (Path(folder), "one")
            plain, how = play(song())
            self.assertEqual(how, "measured")
            first, how = play(song(), store)
            self.assertEqual(how, "measured")
            again, how = play(song(), store)
            self.assertEqual(how, "kept")
            self.assertEqual(plain.tobytes(), first.tobytes())
            self.assertEqual(plain.tobytes(), again.tobytes())
            # The check can fail: kept values that are wrong change the sound.
            kept = levels.load(*store)
            for lane in kept["lanes"]:
                lane["corr"] = [v - 3 for v in lane["corr"]]
            levels.save(*store, kept)
            wrong, how = play(song(), store)
            self.assertEqual(how, "kept")
            self.assertNotEqual(plain.tobytes(), wrong.tobytes())

    def test_values_that_do_not_read_are_measured_again(self):
        with tempfile.TemporaryDirectory() as folder:
            levels.save(Path(folder), "one", {"lanes": []})
            (Path(folder) / ".paw_cache" / "levels" / "one.json.gz").write_bytes(b"cut off")
            self.assertEqual(play(song(), (Path(folder), "one"))[1], "measured")
            self.assertEqual(play(song(), (Path(folder), "one"))[1], "kept")

    def test_the_name_follows_what_the_values_depend_on(self):
        data = song()
        data["tracks"]["b"]["mute"] = True
        files = [["track", "a", "a1.wav"], ["track", "b", "b1.wav"]]
        name = lambda d, f, keys=frozenset(), sha="e": levels.name_for(sha, d, levels.heard(d, f, set(keys)))
        base = name(data, files)
        whole = dict(data, bpm=120.0)
        self.assertEqual(name(whole, files[::-1]), base)
        lane = {"tool": "comp", "param": "threshold_db", "points": [[0, -30]]}
        automated = lambda **more: dict(data, tracks=dict(data["tracks"], a=dict(data["tracks"]["a"], automation={"fx": [dict(lane, **more)]})))
        self.assertEqual(name(automated(stage=1), files), name(automated(), files), "a lane that names its tool")
        self.assertNotEqual(name(automated(), files), base)
        self.assertEqual(name(data, [files[0], ["track", "b", "b2.wav"]]), base, "a muted track is not heard")
        self.assertNotEqual(name(data, [files[0], ["track", "b", "b2.wav"]], {"b"}), name(data, files, {"b"}))
        self.assertNotEqual(name(data, [["track", "a", "a2.wav"], files[1]]), base)
        self.assertNotEqual(name(dict(data, bpm=121), files), base)
        self.assertNotEqual(name(data, files, sha="f"), base)

    def test_only_the_newest_are_kept(self):
        with tempfile.TemporaryDirectory() as folder:
            for k in range(levels.KEEP + 3):
                levels.save(Path(folder), f"n{k}", {"lanes": []})
            self.assertEqual(len(list((Path(folder) / ".paw_cache" / "levels").iterdir())), levels.KEEP)


class KeptByARender(unittest.TestCase):
    def test_a_looped_renders_levels_are_found_under_the_stems_it_hands_live(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "Song"
            project.init_song(root, name="Loop", bpm=120.0, bars=8)
            # Louder and lower from the loop's end on, so levels taken from the loop-cut stem alone would differ.
            notes = [midi_ops.Note(beat, 0.9, 45 if beat >= 16 else 69, 127 if beat >= 16 else 70) for beat in range(32)]
            midi_ops.write_midi(midi_ops.MidiDocument(480, 120, (4, 4), notes, []), root / "midi/lead.mid")
            project.add_track(root, "lead", "midi", "midi/lead.mid")
            data = project.load_song(root)
            data["tracks"]["lead"]["fx"] = [{"fx": "paw:comp", "id": "comp", "params": {"threshold_db": -30, "ratio": 4}}]
            data["loop"] = {"enabled": True, "start_bar": 2, "end_bar": 4, "tail_wrap_s": 1.0}
            project.save_song(root, data)
            receipt = daw.render_song(root, tag="studio", encode_flac=False, measure_loudness=False)

            data = project.load_song(root)
            name = daw._level_store(root, data, {"track": receipt["raw_files"], "return": {}})[1]
            self.assertIsNotNone(levels.load(root, name), "kept under the names the receipt gives")

            # What Live then plays: the loop-cut stem through the tool with those levels.
            cut, _rate = sf.read(root / ".paw_cache" / receipt["raw_files"]["lead"], dtype="float32", always_2d=True)
            heard, how = core_host.render(data, {("track", "lead"): cut}, 0, len(cut), kinds=("post",), store=(root, name))
            self.assertEqual(how.get("levels"), "kept")
            live = daw._track_gain_pan(data["tracks"]["lead"], heard[("post", "lead")], 2.0, 0)
            export, _rate = sf.read(root / "renders/studio/stems/lead.wav", dtype="float32", always_2d=True)
            # The export's first second also carries the tail it wraps round; past it the two are compared.
            start, end = 4 * S, 8 * S
            self.assertLess(float(np.abs(live[start + S:end] - export[S:end - start]).max()), 2 ** -20)


if __name__ == "__main__":
    unittest.main()
