"""Two writers in separate processes edit one song: every acknowledged edit lands and is its own Undo step.

The held cases pause one real process inside its save, after it has read the song, and start the
other writer meanwhile. That is the interleaving a Studio click and an agent call can hit by chance.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ROOT / "Tools"
HELPER = ROOT / "integrations/minimax-code/miniapp/node"
sys.path[:0] = [str(TOOLS), str(HELPER)]
import midi_ops
import pawmusic_helper as helper
import project

CHILD = r"""
import json, os, sys, time
from pathlib import Path
tools, helper_dir, song, hold, mode, payload = sys.argv[1:7]
answer = os.fdopen(os.dup(1), "w", encoding="utf-8")
sys.path[:0] = [tools, helper_dir]
import project
if mode == "helper":
    import pawmusic_helper as helper
    project, _ = helper._engine(str(Path(tools).parent))
if hold != "-":
    name = "_capture_state" if mode == "load" else "save_song"
    real = getattr(project, name)
    def held(*args, **kwargs):
        Path(hold + ".ready").write_text("1", encoding="utf-8")
        deadline = time.monotonic() + 30
        while not Path(hold + ".go").exists() and time.monotonic() < deadline:
            time.sleep(0.005)
        return real(*args, **kwargs)
    setattr(project, name, held)
spec = json.loads(payload)
if spec.get("started"):
    Path(spec["started"]).write_text("1", encoding="utf-8")
if mode == "helper":
    try:
        out = {"ok": True, "data": helper.run(spec["cmd"], dict(spec["args"], engine=str(Path(tools).parent), song=song))}
    except helper.BridgeError as exc:
        out = {"ok": False, "code": exc.code}
elif mode == "load":
    project.load_song(Path(song))
    out = {"ok": True}
elif mode == "updates":
    for step in spec["steps"]:
        project.update_track(Path(song), spec["track"], **step)
    out = {"ok": True}
elif mode == "hold":
    with project.song_edit(Path(song)):
        Path(spec["ready"]).write_text("1", encoding="utf-8")
        time.sleep(spec["seconds"])
    out = {"ok": True}
else:
    if "timeout" in spec:
        project.SONG_LOCK_TIMEOUT_S = spec["timeout"]
    try:
        out = {"ok": True, "data": project.update_track(Path(song), spec["track"], **spec["updates"])}
    except Exception as exc:
        out = {"ok": False, "error": type(exc).__name__}
print(json.dumps(out), file=answer, flush=True)
"""


def bass(song_dir: Path) -> dict:
    track = project.load_song(song_dir)["tracks"]["bass"]
    return {"engine": track["engine"]["name"], "mute": track["mute"], "gain_db": track["gain_db"]}


class ConcurrentEdits(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.tmp = Path(temp.name)
        self.song = self.make_song("song")

    def make_song(self, name: str) -> Path:
        root = self.tmp / name
        project.save_song(root, project.default_song("Synthetic Harbor", bars=2))
        midi_ops.from_json({"bpm": 120.0, "time_signature": [4, 4], "unit": "beats",
                            "notes": [{"beat": 0, "dur": 1, "pitch": 40, "vel": 90}]}, root / "midi/bass.mid")
        project.add_track(root, "bass", "midi", "midi/bass.mid",
                          engine={"type": "synth", "name": "sub_bass", "preset": None, "params": {}})
        project.update_track(root, "bass", mute=True)
        return root

    def start(self, mode: str, spec: dict, hold: str = "-", song: Path | None = None) -> subprocess.Popen:
        return subprocess.Popen(
            [sys.executable, "-B", "-c", CHILD, str(TOOLS), str(HELPER), str(song or self.song), hold, mode, json.dumps(spec)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")

    def finish(self, proc: subprocess.Popen) -> dict:
        out, err = proc.communicate(timeout=60)
        self.assertEqual(proc.returncode, 0, err)
        return json.loads(out.strip().splitlines()[-1])

    def wait_for(self, path: Path, proc: subprocess.Popen) -> None:
        deadline = time.monotonic() + 30
        while not path.exists():
            if proc.poll() is not None:
                self.fail(f"{path.name} never appeared: {proc.communicate()}")
            self.assertLess(time.monotonic(), deadline, f"{path.name} never appeared")
            time.sleep(0.005)

    def held(self, first: tuple, second: tuple) -> tuple[dict, dict]:
        """Pause the first writer after it read the song, run the second meanwhile, then let the first save."""
        hold = str(self.tmp / "hold")
        a = self.start(*first, hold=hold)
        self.wait_for(Path(hold + ".ready"), a)
        started = self.tmp / "second-started"
        b = self.start(second[0], dict(second[1], started=str(started)))
        self.wait_for(started, b)
        try:
            b.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            pass
        Path(hold + ".go").write_text("1", encoding="utf-8")
        return self.finish(a), self.finish(b)

    def assert_two_clean_steps(self, start: dict, end: dict) -> None:
        """The last two Undo steps each change one property, in commit order, and Redo restores both."""
        journal = project._journal_load(self.song)
        self.assertEqual(journal["index"], len(journal["states"]) - 1)
        middle = project.undo(self.song)["song"]["tracks"]["bass"]
        middle = {"engine": middle["engine"]["name"], "mute": middle["mute"], "gain_db": middle["gain_db"]}
        changed = [k for k in start if start[k] != end[k]]
        self.assertEqual(len(changed), 2, (start, end))
        self.assertEqual(sum(middle[k] != start[k] for k in changed), 1, (start, middle, end))
        self.assertEqual(sum(middle[k] != end[k] for k in changed), 1, (start, middle, end))
        project.undo(self.song)
        self.assertEqual(bass(self.song), start)
        project.redo(self.song)
        self.assertEqual(bass(self.song), middle)
        project.redo(self.song)
        self.assertEqual(bass(self.song), end)

    def test_held_studio_unmute_keeps_agent_engine(self):
        start = bass(self.song)
        unmute, engine = self.held(
            ("helper", {"cmd": "track_update", "args": {"track": "bass", "mute": False}}),
            ("helper", {"cmd": "track_engine", "args": {"track": "bass", "type": "synth", "name": "sine"}}),
        )
        self.assertTrue(unmute["ok"] and engine["ok"], (unmute, engine))
        end = {"engine": "sine", "mute": False, "gain_db": start["gain_db"]}
        self.assertEqual(bass(self.song), end)
        self.assertEqual(unmute["data"]["before"], {"mute": True})
        self.assertFalse(engine["data"]["track"]["mute"])
        self.assertEqual(engine["data"]["before"]["engine"]["name"], "sub_bass")
        self.assert_two_clean_steps(start, end)

    def test_held_agent_engine_keeps_studio_unmute(self):
        start = bass(self.song)
        engine, unmute = self.held(
            ("helper", {"cmd": "track_engine", "args": {"track": "bass", "type": "synth", "name": "sine"}}),
            ("helper", {"cmd": "track_update", "args": {"track": "bass", "mute": False}}),
        )
        self.assertTrue(unmute["ok"] and engine["ok"], (unmute, engine))
        end = {"engine": "sine", "mute": False, "gain_db": start["gain_db"]}
        self.assertEqual(bass(self.song), end)
        self.assertEqual(unmute["data"]["track"]["engine"]["name"], "sine")
        self.assert_two_clean_steps(start, end)

    def test_song_level_helper_edit_reads_under_the_lock(self):
        held, unmute = self.held(
            ("helper", {"cmd": "song_master", "args": {"master": {"gain_db": -2.0}}}),
            ("helper", {"cmd": "track_update", "args": {"track": "bass", "mute": False}}),
        )
        self.assertTrue(held["ok"] and unmute["ok"], (held, unmute))
        song = project.load_song(self.song)
        self.assertEqual(song["master"]["gain_db"], -2.0)
        self.assertFalse(song["tracks"]["bass"]["mute"])

    def test_cli_writer_waits_for_a_held_studio_edit(self):
        start = bass(self.song)
        hold = str(self.tmp / "hold")
        a = self.start("helper", {"cmd": "track_update", "args": {"track": "bass", "mute": False}}, hold=hold)
        self.wait_for(Path(hold + ".ready"), a)
        cli = subprocess.Popen([sys.executable, "-B", str(TOOLS / "project.py"), "update-track", str(self.song), "--id", "bass", "--gain-db", "-3"],
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")
        try:
            cli.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            pass
        Path(hold + ".go").write_text("1", encoding="utf-8")
        self.assertTrue(self.finish(a)["ok"])
        _, err = cli.communicate(timeout=60)
        self.assertEqual(cli.returncode, 0, err)
        end = {"engine": "sub_bass", "mute": False, "gain_db": -3.0}
        self.assertEqual(bass(self.song), end)
        self.assert_two_clean_steps(start, end)

    def test_unheld_writers_racing_keep_every_edit(self):
        for round_ in range(4):
            song = self.make_song(f"race{round_}")
            steps = len(project._journal_load(song)["states"])
            procs = [self.start("update", {"track": "bass", "updates": {"mute": False}}, song=song),
                     self.start("update", {"track": "bass", "updates": {"gain_db": -4.0}}, song=song),
                     self.start("update", {"track": "bass", "updates": {"engine": {"type": "synth", "name": "sine", "preset": None, "params": {}}}}, song=song)]
            self.assertTrue(all(self.finish(p)["ok"] for p in procs))
            self.assertEqual(bass(song), {"engine": "sine", "mute": False, "gain_db": -4.0}, f"round {round_}")
            journal = project._journal_load(song)
            self.assertEqual(len(journal["states"]), steps + 3, f"round {round_}")

    def test_an_edit_of_a_folder_without_a_song_leaves_it_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "new"
            folder.mkdir()
            with self.assertRaises(FileNotFoundError):
                project.set_sections(folder, [])
            with self.assertRaises(FileNotFoundError):
                project.undo(folder)
            self.assertEqual(list(folder.iterdir()), [])
            project.init_song(folder)

    def test_a_busy_song_refuses_without_writing(self):
        ready = self.tmp / "holding"
        holder = self.start("hold", {"ready": str(ready), "seconds": 3})
        self.wait_for(ready, holder)
        before = (self.song / "song.json").read_bytes()
        history = project._journal_load(self.song)
        busy = self.finish(self.start("update", {"track": "bass", "updates": {"mute": False}, "timeout": 0.2}))
        self.assertEqual(busy, {"ok": False, "error": "SongBusyError"})
        self.assertEqual((self.song / "song.json").read_bytes(), before)
        self.assertEqual(project._journal_load(self.song), history)
        self.finish(holder)

    def test_helper_reports_a_busy_song(self):
        ready = self.tmp / "holding"
        holder = self.start("hold", {"ready": str(ready), "seconds": 3})
        self.wait_for(ready, holder)
        code = """
import sys; sys.path[:0] = [sys.argv[1], sys.argv[2]]
import pawmusic_helper as helper
helper._engine(sys.argv[3])[0].SONG_LOCK_TIMEOUT_S = 0.2
try:
    helper.run("track_update", {"engine": sys.argv[3], "song": sys.argv[4], "track": "bass", "mute": False})
    print("written", file=helper.PROTOCOL_OUT)
except helper.BridgeError as exc:
    print(exc.code, file=helper.PROTOCOL_OUT)
helper.PROTOCOL_OUT.flush()
"""
        out = subprocess.run([sys.executable, "-B", "-c", code, str(TOOLS), str(HELPER), str(ROOT), str(self.song)],
                             capture_output=True, text=True, encoding="utf-8", timeout=60)
        self.assertEqual(out.stdout.strip(), "song_busy", out.stderr)
        self.assertTrue(bass(self.song)["mute"])
        self.finish(holder)

    def test_a_killed_writer_releases_the_song(self):
        ready = self.tmp / "holding"
        holder = self.start("hold", {"ready": str(ready), "seconds": 60})
        self.wait_for(ready, holder)
        holder.kill()
        holder.communicate(timeout=30)
        started = time.monotonic()
        result = self.finish(self.start("update", {"track": "bass", "updates": {"mute": False}, "timeout": 5}))
        self.assertTrue(result["ok"], result)
        self.assertLess(time.monotonic() - started, 4.0)
        self.assertFalse(bass(self.song)["mute"])

    def test_another_song_does_not_wait(self):
        other = self.make_song("other")
        ready = self.tmp / "holding"
        holder = self.start("hold", {"ready": str(ready), "seconds": 3})
        self.wait_for(ready, holder)
        result = self.finish(self.start("update", {"track": "bass", "updates": {"mute": False}, "timeout": 0.5}, song=other))
        self.assertTrue(result["ok"], result)
        self.assertTrue(bass(self.song)["mute"])
        self.finish(holder)

    def test_a_first_read_keeps_history_written_meanwhile(self):
        start = bass(self.song)
        shutil.rmtree(self.song / ".paw_cache" / "undo")
        hold = str(self.tmp / "hold")
        reader = self.start("load", {}, hold=hold)
        self.wait_for(Path(hold + ".ready"), reader)
        started = self.tmp / "second-started"
        writer = self.start("updates", {"track": "bass", "steps": [{"mute": False}, {"gain_db": -6.0}], "started": str(started)})
        self.wait_for(started, writer)
        try:
            writer.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            pass
        Path(hold + ".go").write_text("1", encoding="utf-8")
        self.assertTrue(self.finish(reader)["ok"])
        self.assertTrue(self.finish(writer)["ok"])
        self.assertEqual(bass(self.song), dict(start, mute=False, gain_db=-6.0))
        project.undo(self.song)
        self.assertEqual(bass(self.song), dict(start, mute=False))
        project.undo(self.song)
        self.assertEqual(bass(self.song), start)

    def test_reads_work_where_the_song_cannot_be_written(self):
        shutil.rmtree(self.song / ".paw_cache")
        (self.song / ".paw_cache").write_text("not a folder", encoding="utf-8")
        args = {"engine": str(ROOT), "song": str(self.song)}
        self.assertEqual(helper.run("sections", args), {"sections": []})
        self.assertEqual(helper.run("track_automation", dict(args, track="bass")), {"automation": {}})
        self.assertIsNone(helper.run("master_reference", args)["reference"])
        with self.assertRaises(helper.BridgeError):
            helper.run("track_update", dict(args, track="bass", mute=False))
        self.assertTrue(bass(self.song)["mute"])

    def test_nested_edits_in_one_process_reenter_the_lock(self):
        with project.song_edit(self.song):
            with project.edit_transaction(self.song, "two changes"):
                project.update_track(self.song, "bass", mute=False)
                project.update_track(self.song, "bass", gain_db=-5.0)
        self.assertEqual(bass(self.song), {"engine": "sub_bass", "mute": False, "gain_db": -5.0})
        project.undo(self.song)
        self.assertEqual(bass(self.song), {"engine": "sub_bass", "mute": True, "gain_db": 0.0})
        lock = self.song / ".paw_cache" / "song.lock"
        self.assertTrue(lock.is_file())
        result = self.finish(self.start("update", {"track": "bass", "updates": {"mute": False}, "timeout": 0.5}))
        self.assertTrue(result["ok"], result)

    def test_a_midi_read_names_the_bytes_its_notes_came_from(self):
        """Another writer replaces the file while a read decodes it: the notes and file_sha stay one version."""
        source = self.song / "midi/bass.mid"
        before = source.read_bytes()
        other = self.tmp / "other.mid"
        midi_ops.from_json({"bpm": 120.0, "time_signature": [4, 4], "unit": "beats",
                            "notes": [{"beat": 0, "dur": 1, "pitch": 47, "vel": 90}]}, other)
        _, engine_midi = helper._engine(str(ROOT))
        real = engine_midi.to_json_dict

        def replaced_meanwhile(path):
            if other.exists():
                os.replace(other, source)
            return real(path)

        with mock.patch.object(engine_midi, "to_json_dict", replaced_meanwhile):
            data = helper.run("midi", {"engine": str(ROOT), "song": str(self.song), "track": "bass"})
        shown = [n["pitch"] for n in data["to_json"]["notes"]]
        sha = {40: hashlib.sha256(before).hexdigest(), 47: hashlib.sha256(source.read_bytes()).hexdigest()}[shown[0]]
        self.assertEqual(data["file_sha"], sha, shown)
        self.assertEqual(data["inspect"]["pitch_min"], shown[0])


if __name__ == "__main__":
    unittest.main()
