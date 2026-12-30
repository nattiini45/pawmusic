"""pawmusic updated while it is running: what was loaded names what it renders, and Studio's helper restarts.

Works on a copy of the engine, so the checkout is never edited.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[1]
NODE = Path("integrations/minimax-code/miniapp/node")

MAKE = """
import midi_ops, project
project.init_song(SONG, name="Made up", bpm=120, bars=1)
midi_ops.from_json({"bpm": 120, "notes": [{"beat": 0, "dur": 2, "pitch": 57, "vel": 100}]}, SONG / "midi/pad.mid")
project.add_track(SONG, "pad", "midi", "midi/pad.mid", engine={"type": "synth", "name": "pad", "params": {}})
"""
RENDER = 'daw.render_song(SONG, tag="t", encode_flac=False, measure_loudness=False)'
# What an update does to a module this process has already loaded.
UPDATE = 'f = Path("Tools/daw.py"); f.write_text(f.read_text(encoding="utf-8") + "\\n_AN_UPDATE = 1\\n", encoding="utf-8")'


class UpdateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.engine, self.song = self.root / "engine", self.root / "song"
        skip = shutil.ignore_patterns("__pycache__", "node_modules")
        for part in ("Tools", "engine", "presets", "integrations/minimax-code/miniapp"):
            shutil.copytree(REPO / part, self.engine / part, ignore=skip)
        self.env = dict(os.environ, PAWMUSIC_TRUSTED_PLUGIN_DIRS="[]", PYTHONDONTWRITEBYTECODE="1")
        self.run_engine(MAKE)

    def script(self, body: str) -> str:
        return ('import os, sys, json; from pathlib import Path; sys.path.insert(0, "Tools")\n'
                f'os.environ["PAWMUSIC_VST_HOST"] = "process"; SONG = Path({str(self.song)!r})\n' + body)

    def run_engine(self, body: str) -> str:
        done = sp.run([sys.executable, "-B", "-c", self.script(body)], cwd=self.engine, env=self.env,
                      capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout.strip()

    def test_a_running_process_keeps_the_name_of_the_code_it_loaded(self):
        found = json.loads(self.run_engine(
            f"import daw\nbefore = daw._engine_source_hash()\n{UPDATE}\n"
            "print(json.dumps([before, daw._engine_source_hash()]))"))
        self.assertEqual(found[0], found[1])
        self.assertNotEqual(found[0], self.run_engine("import daw\nprint(daw._engine_source_hash())"))

    def test_the_next_start_takes_nothing_rendered_while_the_files_changed(self):
        said = json.loads(self.run_engine(f"import daw\n{UPDATE}\nprint(json.dumps({RENDER}['warnings']))"))
        fresh = json.loads(self.run_engine(
            f"import daw\nr = {RENDER}\nprint(json.dumps([r['cached_tracks'], r['warnings']]))"))
        self.assertEqual(fresh, [[], []])
        self.assertIn("pawmusic was updated while this render ran. Render again.", said)

    def helper(self) -> sp.Popen:
        process = sp.Popen([sys.executable, "-B", str(self.engine / NODE / "pawmusic_helper.py"), "--serve"],
                           cwd=self.engine, env=self.env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL, text=True)
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.wait, 60)
        self.addCleanup(process.stdin.close)
        self.assertTrue(json.loads(process.stdout.readline())["ready"])
        return process

    def ask(self, process: sp.Popen) -> dict:
        args = {"engine": str(self.engine), "song": str(self.song)}
        process.stdin.write(json.dumps({"id": 1, "cmd": "song", "args": args}) + "\n")
        process.stdin.flush()
        return json.loads(process.stdout.readline())

    def test_the_helper_takes_no_work_once_the_engine_changed(self):
        helper = self.helper()
        self.assertTrue(self.ask(helper)["ok"])
        # A rewritten file with the same content is no update.
        daw = self.engine / "Tools/daw.py"
        daw.write_bytes(daw.read_bytes())
        self.assertTrue(self.ask(helper)["ok"])
        daw.write_bytes(daw.read_bytes() + b"\n_AN_UPDATE = 1\n")
        for _ in range(2):
            answer = self.ask(helper)
            self.assertEqual((answer["ok"], answer["error"]["code"]), (False, "engine_updated"), answer)

    def test_the_helper_finishes_its_job_and_says_it_was_updated(self):
        # The update lands while the first request runs.
        other = self.engine / NODE / "seed-config.json"
        code = (f"import sys; sys.path.insert(0, {str(self.engine / NODE)!r}); import pawmusic_helper as h\n"
                "def run(cmd, args):\n"
                f"    open({str(self.engine / NODE / 'mix_tools.py')!r}, 'a').write('\\n')\n"
                "    return {'done': cmd}\n"
                "h.run = run\nraise SystemExit(h.serve())\n")
        self.assertTrue(other.is_file())
        done = sp.run([sys.executable, "-B", "-c", code], cwd=self.engine, env=self.env, capture_output=True, text=True,
                      input='{"id": 1, "cmd": "first"}\n{"id": 2, "cmd": "second"}\n', timeout=120)
        _ready, first, second = map(json.loads, done.stdout.splitlines())
        self.assertEqual((first["ok"], first["data"], first.get("updated")), (True, {"done": "first"}, True))
        self.assertEqual((second["ok"], second["error"]["code"]), (False, "engine_updated"))


if __name__ == "__main__":
    unittest.main()
