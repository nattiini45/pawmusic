"""Windows and cross-platform checks for Tools/test_round.py."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import test_round


class TestRoundWindowsChecks(unittest.TestCase):
    def test_first_chrome_finds_windows_chrome_without_env_or_which(self):
        win_chrome = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
        orig_is_file = Path.is_file

        def fake_is_file(self: Path) -> bool:
            if str(self).replace("/", "\\").lower() == win_chrome.lower():
                return True
            if str(self).replace("\\", "/").startswith(("/usr/", "/Applications/")):
                return False
            return orig_is_file(self)

        with patch.dict(os.environ, {"CHROME_PATH": ""}, clear=False), \
                patch.object(test_round.shutil, "which", return_value=None), \
                patch.object(Path, "is_file", fake_is_file):
            found = test_round.first_chrome()
        self.assertIsNotNone(found)
        self.assertEqual(found.replace("/", "\\").lower(), win_chrome.lower())

    def test_first_chrome_finds_windows_edge_when_chrome_missing(self):
        win_edge = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"

        def fake_is_file(self: Path) -> bool:
            return str(self).replace("/", "\\").lower() == win_edge.lower()

        with patch.dict(os.environ, {"CHROME_PATH": ""}, clear=False), \
                patch.object(test_round.shutil, "which", return_value=None), \
                patch.object(Path, "is_file", fake_is_file):
            found = test_round.first_chrome()
        self.assertIsNotNone(found)
        self.assertEqual(found.replace("/", "\\").lower(), win_edge.lower())

    def test_first_chrome_checks_localappdata_on_windows(self):
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp) / "Google" / "Chrome" / "Application" / "chrome.exe"
            exe.parent.mkdir(parents=True)
            exe.write_bytes(b"")
            # Keep pathlib on the host filesystem while selecting the Windows lookup branch.
            with patch.object(test_round, "os", SimpleNamespace(name="nt", environ=os.environ)), \
                    patch.dict(os.environ, {"CHROME_PATH": "", "LOCALAPPDATA": tmp, "PROGRAMFILES": "", "PROGRAMFILES(X86)": ""}, clear=False), \
                    patch.object(test_round, "CHROME_CANDIDATES", ()), \
                    patch.object(test_round.shutil, "which", return_value=None):
                found = test_round.first_chrome()
            self.assertIsNotNone(found)
            self.assertEqual(Path(found).resolve(), exe.resolve())

    def test_run_one_timeout_and_temp_env_on_windows(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "work"
            out = Path(tmp) / "out"
            (out / "logs").mkdir(parents=True)
            probe = [
                sys.executable,
                "-B",
                "-c",
                "import os; print('TEMP=' + os.environ.get('TEMP', '')); print('TMP=' + os.environ.get('TMP', ''))",
            ]
            suite = {
                "name": "py:temp-probe",
                "kind": "python",
                "cmd": probe,
                "cwd": ROOT,
                "exclusive": False,
                "timeout": 30,
                "slug": "py_temp-probe",
                "env": {},
            }
            base_env = {**os.environ, "PAWMUSIC_TEST_PYTHON": sys.executable}
            res = test_round.run_one(suite, ROOT, out, base_env, work)
            self.assertEqual(res["status"], "passed")
            log_text = Path(res["log"]).read_text(encoding="utf-8")
            expected_tmp = str(work / "tmp" / "py_temp-probe")
            if os.name == "nt":
                self.assertIn(f"TEMP={expected_tmp}", log_text)
                self.assertIn(f"TMP={expected_tmp}", log_text)

            sleeper = {
                "name": "py:timeout-probe",
                "kind": "python",
                "cmd": [sys.executable, "-B", "-c", "import time; time.sleep(30)"],
                "cwd": ROOT,
                "exclusive": False,
                "timeout": 0.5,
                "slug": "py_timeout-probe",
                "env": {},
            }
            t_res = test_round.run_one(sleeper, ROOT, out, base_env, work)
            self.assertEqual(t_res["status"], "timeout")

    def test_prepend_path_uses_os_pathsep(self):
        self.assertTrue(hasattr(test_round, "prepend_path"))
        joined = test_round.prepend_path(Path(r"D:\repo\.venv\Scripts"), r"C:\Windows\System32")
        self.assertEqual(joined, os.pathsep.join([str(Path(r"D:\repo\.venv\Scripts")), r"C:\Windows\System32"]))

    def test_default_python_prefers_windows_venv_script(self):
        self.assertTrue(hasattr(test_round, "default_python"))
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            py = repo / ".venv" / "Scripts" / "python.exe"
            py.parent.mkdir(parents=True)
            py.write_bytes(b"")
            with patch.object(test_round.os, "name", "nt"):
                self.assertEqual(test_round.default_python(repo), py)

    @unittest.skipUnless(os.name == "posix", "Unix socket length limit")
    def test_browser_temp_dir_leaves_room_for_the_chromium_socket(self):
        with tempfile.TemporaryDirectory() as name:
            out = Path(name)
            (out / "logs").mkdir()
            work = out / ("nested-" * 12)
            suite = {
                "name": "browser:startup", "kind": "browser", "cwd": ROOT,
                "exclusive": True, "timeout": 30, "slug": "browser_startup",
                "cmd": [sys.executable, "-B", "-c",
                        "import os; p=os.environ['TMPDIR']; print(p); assert len(os.fsencode(p)) <= 44; "
                        "assert os.stat(p).st_mode & 0o077 == 0"],
            }
            env = {**os.environ, "PAWMUSIC_TEST_PYTHON": sys.executable}
            result = test_round.run_one(suite, ROOT, out, env, work)
            self.assertEqual(result["status"], "passed")
            folder = next(line for line in Path(result["log"]).read_text().splitlines() if line.startswith("/tmp/paw-"))
            self.assertFalse(Path(folder).exists())

    def test_missing_comparison_branch_never_selects_an_empty_change_set(self):
        with patch.object(Path, "exists", return_value=True), \
                patch.object(test_round.subprocess, "run", return_value=SimpleNamespace(returncode=1)), \
                patch.object(test_round, "git_out", side_effect=["Tools/paw.py", "tests/new.py"]):
            files, reason = test_round.changed_files(ROOT, "origin/main", None)
        self.assertIn("missing", reason)
        self.assertEqual(files, ["Tools/paw.py", "tests/new.py"])

    def test_short_round_compares_available_tip_if_shallow_history_hides_merge_base(self):
        base = "a" * 40
        outputs = {
            ("merge-base", "origin/main", "HEAD"): "",
            ("rev-parse", "--verify", "origin/main"): base,
            ("diff", "--name-only", "--no-renames", "-z", base, "--"): "Tools/paw.py\0",
            ("ls-files", "-z", "--others", "--exclude-standard"): "",
        }
        with patch.object(Path, "exists", return_value=True), \
                patch.object(test_round.subprocess, "run", return_value=SimpleNamespace(returncode=0)), \
                patch.object(test_round, "git_out", side_effect=lambda repo, *args: outputs[args]):
            found, _ = test_round.changed_files(ROOT, "origin/main", None)
        self.assertEqual(found, ["Tools/paw.py"])

    def test_unavailable_git_data_cannot_pass_as_a_clean_or_empty_diff(self):
        broken = SimpleNamespace(returncode=128, stdout="", stderr="private diagnostics")
        for operation in ("status", "diff", "ls-files", "merge-base"):
            with self.subTest(operation), patch.object(test_round.subprocess, "run", return_value=broken):
                with self.assertRaisesRegex(RuntimeError, f"git {operation} failed") as error:
                    test_round.git_out(ROOT, operation)
                self.assertNotIn("private diagnostics", str(error.exception))
        with patch.object(Path, "exists", return_value=True), patch.object(test_round.subprocess, "run", return_value=broken):
            with self.assertRaisesRegex(RuntimeError, "git rev-parse failed"):
                test_round.changed_files(ROOT, "origin/main", None)

    def test_failed_comparison_stops_the_short_round(self):
        answers = [SimpleNamespace(returncode=0), SimpleNamespace(returncode=0, stdout="a" * 40),
                   SimpleNamespace(returncode=128, stdout="")]
        with patch.object(Path, "exists", return_value=True), patch.object(test_round.subprocess, "run", side_effect=answers):
            with self.assertRaisesRegex(RuntimeError, "git diff failed"):
                test_round.changed_files(ROOT, "origin/main", None)

    def test_unversioned_archive_cannot_report_a_clean_commit(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertTrue(test_round.commit_state(root)["dirty"])
            with self.assertRaisesRegex(RuntimeError, "Git checkout"):
                test_round.changed_files(root, "origin/main", None)
            self.assertEqual(test_round.changed_files(root, "origin/main", ["README.md"])[0], ["README.md"])

    def test_short_round_covers_both_areas_of_a_rename_and_untracked_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
                       GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="file")
            for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"):
                env.pop(key, None)

            def git(*args):
                subprocess.run(["git", "-c", "core.hooksPath=" + os.devnull, *args], cwd=root,
                               capture_output=True, check=True, env=env, timeout=30)

            git("init", "--quiet", "--template=", "-b", "main")
            (root / "Tools").mkdir()
            (root / "Tools/paw.py").write_text("print(1)\n")
            git("add", "Tools/paw.py")
            git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                "commit", "-m", "fixture")
            with patch.dict(os.environ, env, clear=True):
                self.assertEqual(test_round.changed_files(root, "main", None)[0], [])
                git("mv", "Tools/paw.py", "moved test.py")
                (root / "new file.md").write_text("entry")
                self.assertEqual(test_round.changed_files(root, "main", None)[0],
                                 ["Tools/paw.py", "moved test.py", "new file.md"])
                self.assertTrue(test_round.commit_state(root)["dirty"])

    def test_import_index_handles_cycles_shared_modules_and_paths_outside_repository(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "root"
            folder = root / "integrations/minimax-code/tests"
            folder.mkdir(parents=True)
            external = Path(tmp) / "external.mjs"
            external.write_text('import "./root/integrations/minimax-code/tests/unrelated.mjs";', encoding="utf-8")
            (folder / "a.test.mjs").write_text('import "./helper.mjs"; import "../../../../external.mjs";', encoding="utf-8")
            (folder / "b.test.mjs").write_text('import "./helper.mjs";', encoding="utf-8")
            (folder / "helper.mjs").write_text('import "./cycle.mjs";', encoding="utf-8")
            (folder / "cycle.mjs").write_text('import "./helper.mjs";', encoding="utf-8")
            (folder / "unrelated.mjs").write_text("", encoding="utf-8")
            found = test_round.node_dependencies(root)
            self.assertEqual(found[(folder / "cycle.mjs").resolve()], {"node:a", "node:b"})
            self.assertNotIn(external.resolve(), found)
            self.assertNotIn((folder / "unrelated.mjs").resolve(), found)

    def test_full_selection_skips_import_traversal(self):
        names = {"py:sound_prints", "node:a", "browser:b"}
        changes = ["unmatched.data", "integrations/minimax-code/miniapp/client/app.js"]
        with patch.object(test_round, "node_dependencies", side_effect=AssertionError):
            selected, _ = test_round.short_areas(ROOT, changes, names)
        self.assertEqual(selected, names)

    def test_receipt_uses_utc_for_dates_and_monotonic_for_elapsed_time(self):
        state = {"sha": "a" * 40, "branch": "main", "dirty": False, "dirty_files": []}
        with tempfile.TemporaryDirectory() as tmp, patch.object(test_round.time, "monotonic", return_value=125.5):
            out = Path(tmp)
            test_round.write_receipt(out, "clock", "full", ROOT, state, [], [], {}, 120.0,
                                     SimpleNamespace(jobs=1), [], "", [], started_utc=1767225600)
            row = json.loads((out / "receipt.json").read_bytes())
        self.assertEqual(row["started"], "2026-01-01T00:00:00Z")
        self.assertEqual(row["seconds"], 5.5)

    def test_commit_state_preserves_first_filename_with_leading_space(self):
        fake_outputs = {
            ("rev-parse", "HEAD"): "abc123\n",
            ("rev-parse", "--abbrev-ref", "HEAD"): "fixture/sound-check\n",
            ("status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"): " M AGENTS.md\0?? tests/test_round.py\0",
        }

        def fake_run(cmd, **_kwargs):
            key = tuple(cmd[3:])
            return type("Done", (), {"returncode": 0, "stdout": fake_outputs[key]})()

        with patch.object(Path, "exists", return_value=True), patch.object(test_round.subprocess, "run", side_effect=fake_run):
            state = test_round.commit_state(ROOT)
        self.assertEqual(state["dirty_files"], ["AGENTS.md", "tests/test_round.py"])


class PortableCI(unittest.TestCase):
    def test_exact_partition_of_the_current_inventory(self):
        suites = test_round.discover(ROOT)
        all_names = {s["name"] for s in suites}
        for selection in (all_names, {"core:cargo-test", "py:workflow"}, set()):
            parts = [test_round.shard_names(suites, (i, 6)) & selection for i in range(1, 7)]
            self.assertEqual(set.union(*parts), selection)
            self.assertEqual(sum(map(len, parts)), len(selection))
        self.assertEqual(all_names, test_round.shard_names(suites, (1, 1)))
        with self.assertRaises(ValueError):
            test_round.shard_names(suites + suites[:1], (1, 1))

    def test_malformed_shards_cannot_silently_exclude_suites(self):
        for value in ("0/6", "5/3", "1/65", "1/0", "1", "2/2 ", "3/2/6"):
            with self.assertRaises(argparse.ArgumentTypeError):
                test_round.shard_spec(value)
        self.assertEqual(test_round.shard_spec("6/6"), (6, 6))

    def test_portable_rack_does_not_need_developer_pointers(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {"PAWMUSIC_HOME": temp}):
            root = Path(temp)
            self.assertIsNotNone(test_round.skip_reason(root, "py:instruments", "python"))
            (root / ".studio-distribution").touch()
            self.assertIsNone(test_round.skip_reason(root, "py:instruments", "python"))

    def test_ci_fails_for_a_missing_selected_toolchain(self):
        from contextlib import redirect_stderr
        import io
        with patch.object(sys, "argv", ["test_round", "--require-portable", "--only", "core:cargo-test", "--list"]), \
                patch.object(test_round, "skip_reason", return_value="no cargo"), \
                redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as exc:
            test_round.main()
        self.assertEqual(exc.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
