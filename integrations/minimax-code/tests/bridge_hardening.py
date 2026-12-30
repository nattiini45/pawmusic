"""Bridge hardening: non-finite numbers, engine isolation, pinned setup, atomic state, errors, licence policy.

Run from the repository root:
    python -m unittest integrations/minimax-code/tests/bridge_hardening.py
"""
import builtins
import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
HELPER_PATH = HERE.parent / "miniapp" / "node" / "pawmusic_helper.py"


def load_helper():
    spec = importlib.util.spec_from_file_location("pawmusic_helper_under_test", HELPER_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


helper = load_helper()


class LazyImportPath(type(Path())):
    """A Path that imports while it is built, as PurePath.__init__ does on Python 3.12.3."""

    def __init__(self, *args):
        import ntpath

        super().__init__(*args)


class ImportStorm(BaseException):
    """Stops a re-entering import hook early; the hook's own except Exception cannot swallow it."""


class Numbers(unittest.TestCase):
    """M1: a non-finite number must never reach the protocol stream."""

    def test_num_rejects_non_finite(self):
        for bad in (float("nan"), float("inf"), float("-inf")):
            with self.assertRaises(helper.BridgeError):
                helper._num(bad, 0.0, 300.0, "Tempo")
        self.assertEqual(helper._num(120, 0.0, 300.0, "Tempo"), 120.0)

    def test_answer_never_emits_non_finite_json(self):
        buffer = io.StringIO()
        previous = helper.PROTOCOL_OUT
        helper.PROTOCOL_OUT = buffer
        self.addCleanup(setattr, helper, "PROTOCOL_OUT", previous)
        helper._answer({"id": 7, "ok": True, "data": {"status": {"bpm": float("nan")}}})
        line = buffer.getvalue().strip()
        self.assertNotIn("NaN", line)
        self.assertNotIn("Infinity", line)
        answer = json.loads(line)
        self.assertEqual(answer["id"], 7)
        self.assertIs(answer["ok"], False)
        self.assertEqual(answer["error"]["code"], "non_finite_value")

    def test_non_finite_request_id_gets_one_valid_answer(self):
        buffer = io.StringIO()
        previous_out = helper.PROTOCOL_OUT
        previous_in = helper.sys.stdin
        helper.PROTOCOL_OUT = buffer
        helper.sys.stdin = io.StringIO('{"id": NaN, "cmd": "commands", "args": {}}\n')
        self.addCleanup(setattr, helper, "PROTOCOL_OUT", previous_out)
        self.addCleanup(setattr, helper.sys, "stdin", previous_in)
        helper.serve()
        lines = [line for line in buffer.getvalue().splitlines() if line.strip()]
        self.assertEqual(len(lines), 2)
        for line in lines:
            json.loads(line)
        answer = json.loads(lines[1])
        self.assertIs(answer["ok"], False)
        self.assertEqual(answer["error"]["code"], "invalid_request")
        self.assertNotIn("NaN", buffer.getvalue())
        self.assertNotIn("Infinity", buffer.getvalue())

    def test_serve_answers_a_base_exception(self):
        buffer = io.StringIO()
        previous_out = helper.PROTOCOL_OUT
        previous_in = helper.sys.stdin
        helper.PROTOCOL_OUT = buffer
        helper.COMMANDS["__test_exit"] = lambda args: (_ for _ in ()).throw(SystemExit(3))
        self.addCleanup(helper.COMMANDS.pop, "__test_exit", None)
        helper.sys.stdin = io.StringIO('{"id": 4, "cmd": "__test_exit", "args": {}}\n')
        self.addCleanup(setattr, helper, "PROTOCOL_OUT", previous_out)
        self.addCleanup(setattr, helper.sys, "stdin", previous_in)
        helper.serve()
        lines = [line for line in buffer.getvalue().splitlines() if line.strip()]
        self.assertEqual(len(lines), 2)
        answer = json.loads(lines[1])
        self.assertEqual(answer["id"], 4)
        self.assertIs(answer["ok"], False)
        self.assertEqual(answer["error"]["code"], "helper_failed")

    def test_job_result_is_parseable_when_data_is_not_finite(self):
        with tempfile.TemporaryDirectory() as tmp:
            request = Path(tmp) / "request.json"
            result = Path(tmp) / "result.json"
            request.write_text(
                json.dumps({"cmd": "__test_nan", "args": {}, "result": str(result)}), encoding="utf-8"
            )
            helper.COMMANDS["__test_nan"] = lambda args: {"bpm": float("inf")}
            self.addCleanup(helper.COMMANDS.pop, "__test_nan", None)
            helper.run_job(str(request))
            payload = json.loads(result.read_text(encoding="utf-8"))
            self.assertIs(payload["ok"], False)
            self.assertEqual(payload["error"]["code"], "non_finite_value")


class Engines(unittest.TestCase):
    """M2: a second engine folder must run its own modules."""

    def make_engine(self, root: Path, marker: str) -> Path:
        tools = root / "Tools"
        tools.mkdir(parents=True)
        (tools / "paw.py").write_text("# stub engine\n", encoding="utf-8")
        (tools / "project.py").write_text(
            "MARKER = " + repr(marker) + "\n"
            "def load_song(song_dir):\n"
            "    return {'marker': MARKER}\n",
            encoding="utf-8",
        )
        (tools / "midi_ops.py").write_text("MARKER = " + repr(marker) + "\n", encoding="utf-8")
        return root

    def make_engine_with_remote(self, root: Path, marker: str) -> Path:
        root = self.make_engine(root, marker)
        (root / "Tools" / "remote.py").write_text("MARKER = " + repr(marker) + "\n", encoding="utf-8")
        return root

    def test_missing_module_is_not_borrowed_from_another_engine(self):
        with tempfile.TemporaryDirectory() as tmp:
            first = self.make_engine(Path(tmp) / "engine-a", "A")
            second = self.make_engine_with_remote(Path(tmp) / "engine-b", "B")
            helper._engine(str(first))
            helper._engine(str(second))

            def command(args):
                import remote

                return remote.MARKER

            helper.COMMANDS["__test_import_remote"] = command
            self.addCleanup(helper.COMMANDS.pop, "__test_import_remote", None)
            self.assertEqual(helper.run("__test_import_remote", {"engine": str(second)}), "B")
            with self.assertRaises(helper.BridgeError) as caught:
                helper.run("__test_import_remote", {"engine": str(first)})
            self.assertEqual(caught.exception.code, "engine_module_missing")
            self.assertIn("remote", caught.exception.message)
            self.assertIn("engine-a", caught.exception.message)

    def test_generate_sends_no_licence_flags_to_the_worker(self):
        import importlib

        with tempfile.TemporaryDirectory() as tmp:
            root = self.make_engine(Path(tmp) / "engine-a", "A")
            (root / "Tools" / "remote.py").write_text(
                "RECORDED = {}\n"
                "HEALTH = {'policy': 'all'}\n"
                "class Client:\n"
                "    def health(self): return HEALTH\n"
                "def RemoteClient(url, token, timeout):\n"
                "    return Client()\n"
                "def remote_generate(client, song_dir, track_id, prompt, duration, engine, seed, steps, allow_conditional, allow_noncommercial):\n"
                "    RECORDED['flags'] = (allow_conditional, allow_noncommercial)\n"
                "    return {'track': track_id, 'download': {}, 'job': {'job_id': '1', 'engine': engine, 'license': 'MIT', 'commercial_ok': 'yes', 'status': 'queued'}}\n",
                encoding="utf-8",
            )
            song = Path(tmp) / "song"
            song.mkdir()
            (song / "song.json").write_text("{}", encoding="utf-8")
            data = Path(tmp) / "data"
            data.mkdir()
            (data / "config.json").write_text(
                json.dumps({"licence": {"policy": "all", "allow_conditional": True, "allow_noncommercial": True}}),
                encoding="utf-8",
            )
            args = {
                "engine": str(root),
                "song": str(song),
                "track": "a",
                "role": "generate",
                "prompt": "x",
                "model": "m",
                "data_dir": str(data),
                "seed": 1,
                "steps": 10,
                "url": "http://127.0.0.1:9",
                "token": "stand-in",
            }
            helper.run("generate", args)
            remote = importlib.import_module(helper._engine_namespace(root) + ".remote")
            self.assertEqual(remote.RECORDED["flags"], (False, False))
            for saved, health in (("commercial", {"policy": "all"}), ("all", {"policy": "commercial"}), ("commercial", {})):
                with self.subTest(saved=saved, health=health):
                    remote.RECORDED.clear()
                    remote.HEALTH = health
                    (data / "config.json").write_text(json.dumps({"licence": {"policy": saved}}), encoding="utf-8")
                    with self.assertRaises(helper.BridgeError) as caught:
                        helper.run("generate", args)
                    self.assertEqual(caught.exception.code, "policy_blocked")
                    self.assertEqual(remote.RECORDED, {})

    @contextlib.contextmanager
    def scoped_engines(self):
        """Forget the engines and modules a test loads, so its patched paths never reach a later test."""
        with patch.dict(helper._ENGINE), patch.dict(helper._ENGINE_ROOTS), patch.dict(sys.modules), patch.object(sys, "path", list(sys.path)):
            yield

    def bounded_imports(self, limit: int = 8):
        """Route imports through the engine hook, stopping when imports nest deeper than any real import chain."""
        hook = builtins.__import__
        self.assertIs(hook, helper._engine_import)
        depth = [0]

        def nested(name, *rest, **kwargs):
            depth[0] += 1
            try:
                if depth[0] > limit:
                    raise ImportStorm(f"'{name}' at import depth {depth[0]}; the engine hook keeps re-entering itself")
                return hook(name, *rest, **kwargs)
            finally:
                depth[0] -= 1

        return patch.object(builtins, "__import__", nested)

    def run_bounded(self, cmd: str, args: dict):
        with self.bounded_imports():
            try:
                return helper.run(cmd, args)
            except helper.BridgeError as exc:
                return exc

    def test_import_inside_path_does_not_reenter_the_hook(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(helper, "Path", LazyImportPath), self.scoped_engines():
            first = self.make_engine(Path(tmp) / "engine-a", "A")
            second = self.make_engine_with_remote(Path(tmp) / "engine-b", "B")
            helper._engine(str(first))
            helper._engine(str(second))

            def command(args):
                import json

                import remote

                return json.dumps([remote.MARKER, (LazyImportPath(args["engine"]) / "Tools").name])

            helper.COMMANDS["__test_lazy_path_import"] = command
            self.addCleanup(helper.COMMANDS.pop, "__test_lazy_path_import", None)
            result = self.run_bounded("__test_lazy_path_import", {"engine": str(second)})
            self.assertEqual(json.loads(result), ["B", "Tools"])
            caught = self.run_bounded("__test_lazy_path_import", {"engine": str(first)})
            self.assertIsInstance(caught, helper.BridgeError)
            self.assertEqual(caught.code, "engine_module_missing")
            self.assertIn("engine-a", caught.message)
            self.assertEqual(helper._ENGINE_CHECKING, [])

    def test_engine_modules_still_import_through_the_hook_after_a_path_import(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(helper, "Path", LazyImportPath), self.scoped_engines():
            helper._engine(str(self.make_engine(Path(tmp) / "engine-b", "B")))
            root = self.make_engine(Path(tmp) / "engine-c", "C")
            (root / "Tools" / "project.py").write_text(
                "from pathlib import Path\n"
                "Path('song') / 'song.json'\n"
                "import midi_ops\n"
                "MARKER = midi_ops.MARKER\n"
                "def load_song(song_dir):\n"
                "    return {'marker': MARKER}\n",
                encoding="utf-8",
            )
            with self.bounded_imports():
                project, midi_ops = helper._engine(str(root))
            namespace = helper._engine_namespace(root)
            self.assertEqual(project.__name__, namespace + ".project")
            self.assertIs(project.midi_ops, midi_ops)
            self.assertEqual(midi_ops.__name__, namespace + ".midi_ops")
            self.assertEqual(project.load_song(None)["marker"], "C")
            self.assertEqual(helper._ENGINE_CHECKING, [])

    def test_second_engine_uses_its_own_tools(self):
        with tempfile.TemporaryDirectory() as tmp:
            first = self.make_engine(Path(tmp) / "engine-a", "A")
            second = self.make_engine(Path(tmp) / "engine-b", "B")
            project_a, _ = helper._engine(str(first))
            project_b, _ = helper._engine(str(second))
            self.assertEqual(project_a.load_song(None)["marker"], "A")
            self.assertEqual(project_b.load_song(None)["marker"], "B")
            self.assertTrue(Path(project_b.__file__).is_relative_to(second / "Tools"))
            again, _ = helper._engine(str(first))
            self.assertIs(again, project_a)


class PinnedSetup(unittest.TestCase):
    """M3: setup must use a pinned revision and refuse an unpinned recipe."""

    def test_catalogue_pins_every_cloned_recipe(self):
        catalogue = json.loads((HELPER_PATH.parent / "models.json").read_text(encoding="utf-8"))
        cloned = [entry for entry in catalogue["models"] if (entry.get("recipe") or {}).get("git")]
        self.assertTrue(cloned)
        for entry in cloned:
            revision = entry["recipe"].get("revision", "")
            self.assertRegex(revision, r"^[0-9a-f]{40}$", entry["name"])

    def test_catalogue_pins_every_pip_recipe(self):
        catalogue = json.loads((HELPER_PATH.parent / "models.json").read_text(encoding="utf-8"))
        pip_recipes = [entry for entry in catalogue["models"] if (entry.get("recipe") or {}).get("kind") == "pip-env"]
        self.assertTrue(pip_recipes)
        for entry in pip_recipes:
            for package in entry["recipe"].get("packages") or []:
                self.assertIn("==", package, entry["name"] + " installs " + package)

    def test_python_env_requires_exact_packages_before_setup(self):
        for package in ("mido", "mido==1.*", "mido>=1,==2.*"):
            with self.subTest(package=package), tempfile.TemporaryDirectory() as tmp:
                recipe = {"revision": "0" * 40, "packages": [package]}
                with patch.object(helper, "_run_step") as run_step:
                    with self.assertRaises(helper.BridgeError) as caught:
                        helper._install_python_env(recipe, "model", tmp, Path(tmp), {})
                self.assertEqual(caught.exception.code, "unpinned_recipe")
                run_step.assert_not_called()

    def test_catalogue_python_env_uses_locked_dependencies(self):
        catalogue = json.loads((HELPER_PATH.parent / "models.json").read_text(encoding="utf-8"))
        for entry in catalogue["models"]:
            recipe = entry.get("recipe") or {}
            if recipe.get("kind") != "python-env":
                continue
            with self.subTest(model=entry["name"]), tempfile.TemporaryDirectory() as tmp:
                home = Path(tmp) / "models" / entry["name"]
                python = Path(helper._venv_python(home / "src" / ".venv"))
                python.parent.mkdir(parents=True)
                python.touch()
                with patch.object(helper, "_git", return_value=recipe["revision"]), patch.object(helper, "_run_step") as run:
                    helper._install_python_env(recipe, entry["name"], tmp, home, {"uv": "uv"})
                commands = [call.args[0] for call in run.call_args_list]
                self.assertIn(["uv", "sync", "--locked"], commands)
                install = next(argv for argv in commands if argv[:3] == ["uv", "pip", "install"])
                self.assertIn("--no-deps", install)
                for package in recipe["packages"]:
                    self.assertRegex(package, r"^[\w.-]+==\d+(\.\d+)*$")
                    self.assertIn(package, install)

    def test_unpinned_pip_package_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            steps = []
            with patch.object(helper, "_run_step", lambda *a, **k: steps.append(a)):
                with self.assertRaises(helper.BridgeError) as caught:
                    helper._install_pip_env(
                        {"kind": "pip-env", "packages": ["basic-pitch"], "env": "PAWMUSIC_BASIC_PITCH_PYTHON"},
                        "basic-pitch",
                        tmp,
                        Path(tmp) / "home",
                        {},
                    )
            self.assertEqual(steps, [])
            self.assertIn("==", caught.exception.message)

    def test_unpinned_recipe_is_refused_before_any_command_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            steps = []
            with patch.object(helper, "_run_step", lambda *a, **k: steps.append(a)):
                with self.assertRaises(helper.BridgeError) as caught:
                    helper._install_python_env(
                        {"kind": "python-env", "git": "https://example.invalid/model.git", "packages": []},
                        "model",
                        tmp,
                        Path(tmp) / "home",
                        {"git": "git", "uv": "uv"},
                    )
            self.assertEqual(steps, [])
            self.assertIn("revision", caught.exception.message.lower())

    def test_pinned_recipe_uses_the_pinned_revision(self):
        revision = "0" * 40
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            home.mkdir()
            steps = []

            def fake_step(argv, *a, **k):
                steps.append([str(part) for part in argv])

            with patch.object(helper, "_run_step", fake_step):
                with patch.object(helper, "_git", lambda *a, **k: ""):
                    with self.assertRaises(helper.BridgeError):
                        helper._install_python_env(
                            {
                                "kind": "python-env",
                                "git": "https://example.invalid/model.git",
                                "revision": revision,
                                "packages": [],
                            },
                            "model",
                            tmp,
                            home,
                            {"git": "git", "uv": "uv"},
                        )
            flat = " ".join(" ".join(argv) for argv in steps)
            self.assertIn(revision, flat)
            self.assertNotIn(" clone ", " " + flat + " ")


class AtomicState(unittest.TestCase):
    """M4: runtime.json must survive an interrupted write."""

    def test_failed_replace_keeps_the_previous_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = helper._runtime_file(tmp)
            target.parent.mkdir(parents=True, exist_ok=True)
            previous = {"python": "C:/old/python.exe", "env": {}, "models": ["old"], "enabled": True}
            target.write_text(json.dumps(previous), encoding="utf-8")
            with patch.object(helper.os, "replace", side_effect=OSError("interrupted")):
                with self.assertRaises(OSError):
                    helper._write_runtime(tmp, {"python": "C:/new/python.exe", "env": {}, "models": ["new"], "enabled": True})
            self.assertEqual(json.loads(target.read_text(encoding="utf-8")), previous)
            leftovers = [item.name for item in target.parent.iterdir() if item.name != target.name]
            self.assertEqual(leftovers, [])

    def test_runtime_write_uses_a_unique_temp_and_fsyncs(self):
        with tempfile.TemporaryDirectory() as tmp:
            seen = []
            synced = []
            real_replace = helper.os.replace

            def capture(src, dst):
                seen.append(str(src))
                return real_replace(src, dst)

            with patch.object(helper.os, "replace", capture):
                with patch.object(helper.os, "fsync", lambda fd: synced.append(fd)):
                    helper._write_runtime(tmp, {"models": ["first"]})
                    helper._write_runtime(tmp, {"models": ["second"]})
            self.assertEqual(len(seen), 2)
            self.assertNotEqual(seen[0], seen[1])
            self.assertEqual(len(synced), 2)
            self.assertEqual(json.loads(helper._runtime_file(tmp).read_text(encoding="utf-8")), {"models": ["second"]})

    def test_runtime_write_retries_a_windows_replace(self):
        with tempfile.TemporaryDirectory() as tmp:
            helper._write_runtime(tmp, {"models": ["first"]})
            calls = []
            real_replace = helper.os.replace

            def flaky(src, dst):
                calls.append(1)
                if len(calls) < 3:
                    raise PermissionError(5, "Zugriff verweigert")
                return real_replace(src, dst)

            with patch.object(helper.os, "replace", flaky):
                helper._write_runtime(tmp, {"models": ["second"]})
            self.assertEqual(len(calls), 3)
            self.assertEqual(json.loads(helper._runtime_file(tmp).read_text(encoding="utf-8")), {"models": ["second"]})

            with patch.object(helper.os, "replace", side_effect=PermissionError(5, "denied")):
                with self.assertRaises(PermissionError):
                    helper._write_runtime(tmp, {"models": ["third"]})
            self.assertEqual(json.loads(helper._runtime_file(tmp).read_text(encoding="utf-8")), {"models": ["second"]})

    def test_successful_write_replaces_the_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            payload = {"python": "C:/new/python.exe", "env": {"A": "B"}, "models": ["new"], "enabled": True}
            helper._write_runtime(tmp, payload)
            self.assertEqual(json.loads(helper._runtime_file(tmp).read_text(encoding="utf-8")), payload)


class Errors(unittest.TestCase):
    """M5 and M6: stable codes, safe messages, no local paths and no raw child output."""

    def register(self, name, function):
        helper.COMMANDS[name] = function
        self.addCleanup(helper.COMMANDS.pop, name, None)

    def raise_with(self, error):
        def command(args):
            raise error

        return command

    def test_engine_errors_get_distinct_codes_without_paths(self):
        cases = (
            ("__missing_render", ValueError("No rendered stems available to export in D:\\Music\\tester\\songs\\demo"), "render_missing"),
            ("__unknown_op", ValueError("Unknown operation: remote.nope"), "unknown_operation"),
            ("__plain_value", ValueError("nope"), "invalid_value"),
            ("__bridge_bug", TypeError("unsupported operand type(s) for +: 'int' and 'str'"), "helper_failed"),
            ("__engine_gap", ModuleNotFoundError("No module named 'daw'"), "engine_unavailable"),
            ("__anything", RuntimeError("boom at D:\\Music\\tester\\engine\\Tools\\daw.py"), "helper_failed"),
        )
        for name, error, code in cases:
            self.register(name, self.raise_with(error))
            with self.assertRaises(helper.BridgeError) as caught:
                helper.run(name, {})
            self.assertEqual(caught.exception.code, code, name)
            text = caught.exception.message + " " + caught.exception.detail
            self.assertNotIn("tester", text, name)
            self.assertNotIn("C:", text, name)

    def test_redact_covers_spaced_paths_relative_paths_urls_and_tokens(self):
        text = (
            "Traceback (most recent call last):\n"
            '  File "D:\\Music\\tester\\My Documents\\engine\\Tools\\paw.py", line 3, in <module>\n'
            '  File "C:\\Program Files\\Python312\\Lib\\subprocess.py", line 5, in run\n'
            "    raise RuntimeError('boom in Tools/paw.py and colab/remote.py')\n"
            "worker endpoint http://127.0.0.1:54201/api/x?token=supersecret-token-value\n"
        )
        clean = helper._redact(text)
        for leak in ("My Documents", "Tools\\paw.py", "Program Files", "colab/remote.py", "supersecret-token-value"):
            self.assertNotIn(leak, clean)
        self.assertIn("Traceback", clean)
        self.assertIn("http://127.0.0.1:54201", clean)
        self.assertNotIn("htt[path]", clean)
        self.assertEqual(helper._redact("plain sentence with and/or text"), "plain sentence with and/or text")

    def test_posix_path_last_segment_is_not_leaked(self):
        self.assertEqual(helper._redact("failed at /srv/tester/songs/demo"), "failed at [path]")
        self.assertEqual(helper._redact("key /srv/user/.ssh/id_rsa"), "key [path]")
        self.assertEqual(helper._redact("at /var/log/x"), "at [path]")

    def test_url_userinfo_password_is_redacted(self):
        clean = helper._redact("endpoint http://user:SUPERSECRETPW@127.0.0.1:54201/api/x")
        self.assertNotIn("SUPERSECRETPW", clean)
        self.assertIn("http://user:[redacted]@127.0.0.1:54201", clean)
        without = helper._redact("endpoint http://user@127.0.0.1:54201/api/x")
        self.assertIn("http://user@127.0.0.1:54201", without)
        self.assertNotIn("[redacted]", without)

    def test_bearer_and_env_token_are_redacted(self):
        clean = helper._redact("header Authorization: Bearer SUPERSECRETVALUE")
        self.assertNotIn("SUPERSECRETVALUE", clean)
        env = helper._redact("env PAWMUSIC_WORKER_TOKEN=abc123def456 was set")
        self.assertNotIn("abc123def456", env)

    def test_redact_removes_local_paths(self):
        text = "failed at D:\\Music\\tester\\songs\\demo and /srv/tester/songs/demo and \\\\server\\share\\x"
        clean = helper._redact(text)
        self.assertNotIn("tester", clean)
        self.assertNotIn("D:", clean)
        self.assertNotIn("/srv/", clean)
        self.assertIn("[path]", clean)
        self.assertEqual(helper._redact("plain sentence"), "plain sentence")

    def test_error_payload_never_leaks_paths_or_tokens(self):
        error = helper.BridgeError(
            "job_failed",
            "RuntimeError: upload failed for D:\\Music\\tester\\songs\\demo.wav token=supersecret-token-value",
        )
        payload = helper._error(error)
        text = json.dumps(payload)
        for leak in ("D:\\Music", "tester", "demo.wav", "supersecret-token-value"):
            self.assertNotIn(leak, text)
        self.assertIn("[redacted]", payload["message"])
        buffer = io.StringIO()
        previous = helper.PROTOCOL_OUT
        helper.PROTOCOL_OUT = buffer
        self.addCleanup(setattr, helper, "PROTOCOL_OUT", previous)
        helper._answer({"id": 1, "ok": False, "error": payload})
        line = buffer.getvalue().strip()
        json.loads(line)
        for leak in ("D:\\Music", "tester", "supersecret-token-value"):
            self.assertNotIn(leak, line)

    def test_command_failure_hides_child_output_and_secrets(self):
        error = helper._command_failure(
            "remote.start",
            "",
            "Traceback (most recent call last):\n  File \"D:\\Music\\tester\\engine\\Tools\\paw.py\", line 3\ntoken=secret-value\n",
            ["secret-value"],
        )
        self.assertEqual(error.code, "command_failed")
        self.assertEqual(error.message, "The engine operation failed.")
        text = error.message + " " + error.detail
        self.assertNotIn("tester", text)
        self.assertNotIn("secret-value", text)
        self.assertNotIn("Traceback", error.message)


class LicencePolicy(unittest.TestCase):
    """Residual: licence terms come from saved settings, never from the request."""

    def write_config(self, data_dir, payload):
        (Path(data_dir) / "config.json").write_text(json.dumps(payload), encoding="utf-8")

    def test_default_is_strict(self):
        with tempfile.TemporaryDirectory() as tmp:
            policy = helper._licence_policy(tmp)
            self.assertEqual(policy["policy"], "commercial")
            self.assertIs(policy["allow_conditional"], False)
            self.assertIs(policy["allow_noncommercial"], False)
            self.assertEqual(policy["source"], "default")

    def test_saved_settings_are_used(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.write_config(
                tmp,
                {"engine": "x", "licence": {"policy": "all", "allow_conditional": True, "allow_noncommercial": True}},
            )
            policy = helper._licence_policy(tmp)
            self.assertEqual(policy["policy"], "all")
            self.assertIs(policy["allow_conditional"], True)
            self.assertIs(policy["allow_noncommercial"], True)
            self.assertEqual(policy["source"], "saved")

    def test_bad_saved_values_fall_back_to_strict(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.write_config(
                tmp, {"licence": {"policy": "everything", "allow_conditional": "yes", "allow_noncommercial": 1}}
            )
            policy = helper._licence_policy(tmp)
            self.assertEqual(policy["policy"], "commercial")
            self.assertIs(policy["allow_conditional"], False)
            self.assertIs(policy["allow_noncommercial"], False)

    def test_request_flags_are_not_read_from_the_request(self):
        source = HELPER_PATH.read_text(encoding="utf-8")
        for pattern in ('args.get("allow_conditional")', 'args.get("allow_noncommercial")', 'args.get("policy")'):
            self.assertNotIn(pattern, source)


if __name__ == "__main__":
    unittest.main()
