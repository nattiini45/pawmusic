"""Many files at once: every file gets the work or the report says so, the
originals stay, and microphones of one take keep their balance. Needs a core
built from this source (python engine/build.py).
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
sys.path.insert(0, str(ROOT / "Tools"))
import batch
import project
import repair_material as m

S = 48000
CLICKS = [{"tool": "clicks"}]


def files_of(folder):
    return {p.name: p.read_bytes() for p in folder.iterdir() if p.is_file()}


def tone(rate, seconds=2.0, level=0.3, f=220.0):
    t = np.arange(int(rate * seconds)) / rate
    return (level * np.sin(2 * np.pi * f * t)).astype(np.float32)


def clicked(rate, seed=0):
    x = tone(rate).copy()
    rng = np.random.default_rng(seed)
    at = rng.choice(np.arange(rate // 10, len(x) - rate // 10), 12, replace=False)
    for i in at:
        x[i : i + 2] += 0.5 * rng.choice((-1.0, 1.0))
    return x, at


def ebur128(path):
    """Integrated loudness by ffmpeg's meter, which shares no code with ours."""
    # No console input: ffmpeg would otherwise stop when the tests run in a background terminal.
    told = subprocess.run(["ffmpeg", "-nostdin", "-nostats", "-i", str(path), "-filter_complex", "ebur128", "-f", "null", "-"],
                          capture_output=True, text=True, check=True, stdin=subprocess.DEVNULL).stderr
    return float(told.rsplit("I:", 1)[1].split("LUFS")[0])


class Batch(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.folder = Path(self.temp.name) / "takes"
        self.out = Path(self.temp.name) / "done"
        self.folder.mkdir()

    def tearDown(self):
        self.temp.cleanup()

    def put(self, name, audio, rate=S, subtype="PCM_24"):
        sf.write(str(self.folder / name), audio, rate, subtype=subtype)

    def job(self, **extra):
        return {"folder": str(self.folder), "out": str(self.out), **extra}

    def read(self, name):
        return sf.read(str(self.out / name), dtype="float32", always_2d=True)

    def test_every_file_is_repaired_in_its_own_form_and_the_originals_stay(self):
        clicks = {}
        for name, rate, subtype in (("a.wav", 44100, "PCM_16"), ("b.wav", S, "PCM_24"), ("c.flac", 32000, "PCM_16")):
            x, at = clicked(rate, len(name))
            self.put(name, x, rate, subtype)
            clicks[name] = (rate, subtype, at)
        before = files_of(self.folder)
        told = batch.run(self.job(repairs=CLICKS))
        self.assertTrue(told["ok"], told["files"])
        self.assertEqual(files_of(self.folder), before)
        for name, (rate, subtype, at) in clicks.items():
            info = sf.info(str(self.out / name))
            self.assertEqual((info.samplerate, info.subtype, info.channels), (rate, subtype, 1))
            got, _ = self.read(name)
            source = sf.read(str(self.folder / name), dtype="float32", always_2d=True)[0]
            clean = tone(rate)[:, None]
            self.assertEqual(len(got), len(source))
            self.assertLess(np.abs(got - clean).max(), 0.2 * np.abs(source - clean).max(), name)
            # Away from the clicks the file's own samples are kept, at any rate.
            far = np.ones(len(source), bool)
            for i in at:
                far[max(0, i - rate // 50) : i + rate // 50] = False
            self.assertTrue(np.array_equal(got[far], source[far]), name)

    def test_one_file_that_is_not_processed_fails_the_report(self):
        self.put("a.wav", tone(S))
        (self.folder / "b.wav").write_bytes(b"not sound at all")
        self.put("c.wav", tone(S))
        told = batch.run(self.job(repairs=CLICKS))
        self.assertFalse(told["ok"])
        self.assertEqual((told["done"], told["failed"]), (2, 1))
        bad = next(e for e in told["files"] if e["file"] == "b.wav")
        self.assertEqual(bad["status"], "failed")
        self.assertIn("could not be read", bad["reason"])
        self.assertEqual(json.loads((self.out / batch.REPORT).read_text(encoding="utf-8"))["ok"], False)
        # A file named that is not there fails it too, and so does a result that has since gone.
        self.put("b.wav", tone(S))
        self.assertTrue(batch.run(self.job(repairs=CLICKS))["ok"])
        (self.out / "c.wav").unlink()
        self.assertFalse(batch.plan(self.job(repairs=CLICKS))["ok"])
        self.assertTrue(batch.run(self.job(repairs=CLICKS))["ok"])
        self.assertTrue((self.out / "c.wav").is_file())
        told = batch.run({**self.job(repairs=CLICKS), "files": ["a.wav", "gone.wav"]})
        self.assertFalse(told["ok"])

    def test_a_run_stops_and_carries_on(self):
        self.put("a.wav", tone(S))
        (self.folder / "b.wav").write_bytes(b"broken")
        self.put("c.wav", tone(S))
        self.put("d.wav", tone(S))
        job = self.job(repairs=CLICKS)
        first = batch.run(job, limit=2)
        self.assertEqual((first["done"], first["failed"], first["waiting"], first["complete"], first["ok"]), (1, 1, 2, False, False))
        stamp = (self.out / "a.wav").stat().st_mtime_ns
        # The file that keeps failing does not hold up the ones not tried yet.
        second = batch.run(job, limit=2)
        self.assertEqual((second["done"], second["waiting"], second["complete"], second["ok"]), (3, 0, True, False))
        self.assertEqual((self.out / "a.wav").stat().st_mtime_ns, stamp)
        # A source changed since is done again only into a free name, never over the old result.
        old = (self.out / "a.wav").read_bytes()
        self.put("a.wav", tone(S, level=0.1))
        third = batch.run(job)
        entry = next(e for e in third["files"] if e["file"] == "a.wav")
        self.assertEqual(entry["status"], "failed")
        self.assertEqual((self.out / "a.wav").read_bytes(), old)

    def test_nothing_is_written_over(self):
        self.put("a.wav", tone(S))
        with self.assertRaisesRegex(ValueError, "never written over"):
            batch.run({"folder": str(self.folder), "out": str(self.folder), "repairs": CLICKS})
        self.out.mkdir()
        (self.out / "a.wav").write_bytes(b"someone else's")
        told = batch.run(self.job(repairs=CLICKS))
        self.assertFalse(told["ok"])
        self.assertEqual((self.out / "a.wav").read_bytes(), b"someone else's")
        with self.assertRaisesRegex(ValueError, "different job"):
            batch.run(self.job(repairs=[{"tool": "hum"}]))
        self.put("a.flac", tone(S))
        with self.assertRaisesRegex(ValueError, "both be written"):
            batch.plan({**self.job(out=None), "out": str(self.out) + "2", "format": "wav"})

    def test_a_saved_setting_is_applied_and_a_missing_key_is_named(self):
        library = Path(self.temp.name) / "settings"
        library.mkdir()
        saved = {"format": 1, "id": "s0123456789ab", "what": "channel", "name": "Half", "folder": "", "notes": "", "tags": [],
                 "stages": [{"fx": "paw:trim", "id": "t", "v": 1, "params": {"gain_db": -6.0206}}]}
        (library / "s0123456789ab.json").write_text(json.dumps(saved), encoding="utf-8")
        (library / "other.json").write_text("{", encoding="utf-8")
        setting = batch.load_setting([library], "half")
        self.put("a.wav", tone(S))
        self.assertTrue(batch.run(self.job(stages=setting["stages"]))["ok"])
        got, _ = self.read("a.wav")
        self.assertLess(np.abs(got[:, 0] - 0.5 * tone(S)).max(), 1e-3)
        with self.assertRaisesRegex(ValueError, "Saved: Half"):
            batch.load_setting([library], "Other")
        keyed = [{"fx": "paw:comp", "id": "c", "v": 1, "key": {"track": "Kick"}, "params": {}}]
        with self.assertRaisesRegex(ValueError, "Kick"):
            batch.plan({**self.job(stages=keyed), "out": str(self.out) + "2"})
        told = batch.run({**self.job(stages=keyed, without_keys=True), "out": str(self.out) + "2"})
        self.assertTrue(told["ok"], told["files"])

    def test_a_level_target_is_met_on_mono_and_stereo(self):
        noise = np.random.default_rng(3).standard_normal((S * 6, 2)).astype(np.float32)
        self.put("mono.wav", 0.02 * noise[:, 0])
        self.put("stereo.wav", 0.02 * noise)
        self.put("peaky.wav", 0.01 * noise[:, 0] + 0.6 * (np.arange(len(noise)) % (S // 2) == 0))
        told = batch.run(self.job(target={"mode": "loudness", "value": -20, "ceiling_db": -1}))
        self.assertTrue(told["ok"], told["files"])
        for name in ("mono.wav", "stereo.wav", "peaky.wav"):
            self.assertAlmostEqual(ebur128(self.out / name), -20.0, delta=0.35, msg=name)
            self.assertLessEqual(np.abs(self.read(name)[0]).max(), 10 ** (-1 / 20) + 1e-3, name)
        self.assertEqual(sf.info(str(self.out / "mono.wav")).channels, 1)

    def test_microphones_of_one_take_keep_their_balance(self):
        t = np.arange(S * 4) / S
        loud = ((t % 1.0) < 0.5).astype(np.float32)
        close = (np.sin(2 * np.pi * 220 * t) * (0.05 + 0.6 * loud)).astype(np.float32)
        room = (np.sin(2 * np.pi * 330 * t) * 0.05).astype(np.float32)
        self.put("close.wav", close)
        self.put("room.wav", room)
        squash = [{"fx": "paw:comp", "id": "c", "v": 1, "params": {"threshold_db": -30, "ratio": 8}}]
        target = {"mode": "loudness", "value": -18}

        def gains(out):
            """How much each file's level moved, in the loud and the quiet half seconds."""
            moved = []
            for name, was in (("close.wav", close), ("room.wav", room)):
                got = sf.read(str(out / name), dtype="float32", always_2d=True)[0][:, 0]
                for start in (1.2, 1.7, 2.2, 2.7):
                    at = slice(int(start * S), int((start + 0.25) * S))
                    moved.append(10 * np.log10(np.mean(got[at] ** 2) / np.mean(was[at] ** 2)))
            return np.array(moved).reshape(2, 4)

        apart = Path(self.temp.name) / "apart"
        self.assertTrue(batch.run({**self.job(stages=squash, target=target), "out": str(apart)})["ok"])
        told = batch.run(self.job(stages=squash, target=target, together=True), limit=1)
        self.assertTrue(told["ok"], told["files"])
        together = gains(self.out)
        # One detector: at every moment both microphones move by the same amount.
        self.assertLess(np.abs(together[0] - together[1]).max(), 0.2, together)
        # Done one by one they would not, so the check above can tell.
        alone = gains(apart)
        self.assertGreater(np.abs(alone[0] - alone[1]).max(), 3.0, alone)
        # The set may not change under a folder made together.
        self.put("third.wav", room)
        with self.assertRaisesRegex(ValueError, "processed together"):
            batch.run(self.job(stages=squash, target=target, together=True))

    def test_nothing_is_cut_off_at_full_scale(self):
        self.put("a.wav", tone(S, level=0.8), subtype="PCM_16")
        boost = [{"fx": "paw:trim", "id": "t", "v": 1, "params": {"gain_db": 12}}]
        told = batch.run(self.job(stages=boost))
        entry = told["files"][0]
        got, _ = self.read("a.wav")
        self.assertLess(np.sum(np.abs(got) > 0.9999), 2)
        self.assertIn("Lowered by", " ".join(entry["notes"]))
        told = batch.run({**self.job(stages=boost, bits="float"), "out": str(self.out) + "2"})
        self.assertAlmostEqual(float(np.abs(sf.read(str(Path(str(self.out) + "2") / "a.wav"))[0]).max()), 0.8 * 10 ** 0.6, delta=0.02)


class SongFolders(unittest.TestCase):
    """What "Many files" offers without typing: the folders the song's recordings stand in."""

    def test_the_folders_the_recordings_stand_in_and_their_sound_files(self):
        def check(folders):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp) / "song"
                project.init_song(root, bpm=120.0, bars=2)
                (root / "stems" / "more").mkdir()
                for name in ("stems/a.wav", "stems/b.wav", "stems/more/c.wav"):
                    sf.write(root / name, np.zeros((480, 2)), 48000)
                (root / "stems" / "notes.txt").write_text("not sound", encoding="utf-8")
                project.add_track(root, "A", "stem", "stems/a.wav")
                project.add_track(root, "C", "stem", "stems/more/c.wav")
                found = folders(root)
                self.assertEqual([(f["name"], f["files"]) for f in found], [("stems", 2), ("stems/more", 1)])
                self.assertTrue(all(Path(f["path"]).is_absolute() and Path(f["path"]).is_dir() for f in found))

        with self.assertRaises(AssertionError):
            check(lambda root: [])
        check(batch.song_folders)


if __name__ == "__main__":
    unittest.main()
