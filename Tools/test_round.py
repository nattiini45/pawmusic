#!/usr/bin/env python3
"""One test command for pawmusic: finds every suite, runs them in parallel, writes a receipt.

    python -B Tools/test_round.py            full round: every suite found in the repository
    python -B Tools/test_round.py --short    quick round: sound check, Rust tests and the
                                             suites of the changed area (against --base)
    python -B Tools/test_round.py --list     show the suites, their kind and any skip reason

Found by itself:
  * Rust: `cargo test --release` in engine/core and `engine/build.py --check` (the committed
    sound core must match its source)
  * Python: tests/*.py that run something, plus the extra suites under skills/, workflows/,
    and integrations/minimax-code/tests/
  * Node: integrations/minimax-code/tests/*.test.mjs and tests/edit_client.mjs
  * Browser: integrations/minimax-code/tests/*.browser.mjs (needs Chrome/Chromium)
  * The sound check: tests/sound_prints.py

Order: the Rust suites run first, alone. Then everything else runs in parallel (`--jobs`),
except browser suites, which run one at a time inside that phase so two Chrome sessions
do not starve the machine, and suites that measure time or play audio, which run one at a
time at the end. browser:tool-controls is split into four balanced shards by tool, so its
long control sweep shares the machine and never hits the suite timeout.
Failures can be repeated with `--repeat-failures N`.

A suite that cannot run on this machine (missing toolchain, browser or sample rack) is
listed under "skipped" with the reason, never left out silently. Test-level skips found in a
suite's log are listed too.

Outputs, under --out (default <repo>/.paw_cache/test-round/<mode>-<UTC time>):
  logs/<suite>.log   one log per suite
  receipt.json       exact commit, clean/dirty, machine cores, counts, every suite and skip
  receipt.md         the same for reading
  summary.json/.md   older name of the same files, kept for existing readers
"""
from __future__ import annotations

import argparse
import ast
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

DEFAULT_CHROME = "/usr/local/bin/chromium"
HIDDEN = getattr(subprocess, "CREATE_NO_WINDOW", 0)
CHROME_CANDIDATES = (
    "/usr/local/bin/chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
)

# Suites that measure time or play/record audio run one at a time, alone.
EXCLUSIVE_PY = {
    "py:ai_master",
    "py:concurrent_edits",
    "py:engine_child_timeouts",
    "py:engine_command_safety",
    "py:midi_ops",
}
EXCLUSIVE_NODE = {
    "node:open-window",
}
EXCLUSIVE_BROWSER = {
    "browser:agent-render",
    "browser:creative",
    "browser:creative.live",
    "browser:field-focus",
    "browser:follow",
    "browser:history-after-edit-failure",
    "browser:heard",
    "browser:loop",
    "browser:learn",
    "browser:learn-view",
    "browser:live.core",
    "browser:live.late",
    "browser:live.long",
    "browser:live.monitor",
    "browser:live.returns",
    "browser:page-goodbye",
    "browser:playable",
    "browser:repair",
    "browser:track-select",
    "browser:versions",
}
# Suites known to take longer than the normal timeout.
LONG_SUITES = {
    # Full clip editing traverses both desktop and touch layouts and multiple audio renders.
    "browser:clip": 3600,
    # Context exercises multiple real tabs and the maximizer runs separate rendered songs.
    "browser:context": 3600,
    "browser:maximizer": 3600,
    "browser:agent-render": 2400,
    "browser:creative": 2400,
    # Both field reload paths, rendered-song focus and every key/press permutation.
    "browser:field-focus": 4200,
    "browser:tools": 1800,
    "browser:midi-review": 1800,
    "browser:live.long": 1800,
    "browser:live.core": 1500,
    "py:vst_host": 1500,
    "py:plugin_host": 1500,
    "py:instruments": 1500,
    "py:accept": 1200,
    "py:versions": 1500,
    # Starts an independent interpreter at each simulated interruption point.
    "py:song_saves": 3600,
    # Recording edits run through the real renderer and repeated independent project loads.
    "py:clip_recordings": 2400,
    # The independent 32x peak meter and loudness passes can take over an hour on a shared runner.
    "py:core_limit": 7200,
    "py:core_proposals": 7200,
    "node:mix-tools": 1800,
    # The guitar suite measures each preset, and mix-answers exports two groups of three masters.
    "node:machine-guitar": 3600,
    "node:mix-answers": 4200,
    "core:cargo-test": 1800,
    "core:build-check": 1800,
}

EXTRA_PY = [
    ("py:check-reel", "skills/pawmusic-mix-check/scripts/test_check_reel.py", ["-B"]),
    ("py:snapshot-lessons", "workflows/snapshot-lessons/test_snapshot_lessons.py", ["-B"]),
    ("py:bridge-hardening", "integrations/minimax-code/tests/bridge_hardening.py", ["-B"]),
]

RUST_SUITES = ("core:cargo-test", "core:build-check")
SOUND_CHECK = "py:sound_prints"


def runnable_python(path: Path) -> bool:
    """False for a module that only defines helpers (no top-level work)."""
    try:
        tree = ast.parse(path.read_text(encoding="utf-8", errors="ignore"))
    except SyntaxError:
        return True
    for node in tree.body:
        if isinstance(
            node,
            (
                ast.FunctionDef,
                ast.AsyncFunctionDef,
                ast.ClassDef,
                ast.Import,
                ast.ImportFrom,
                ast.Assign,
                ast.AnnAssign,
                ast.Expr,
            ),
        ):
            if isinstance(node, ast.Expr) and not isinstance(node.value, ast.Constant):
                return True
            continue
        return True
    return False


def slug(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", name)


def chrome_candidates() -> list[str]:
    candidates = list(CHROME_CANDIDATES)
    if os.name == "nt":
        for env_name, rel in (
            ("PROGRAMFILES", Path("Google/Chrome/Application/chrome.exe")),
            ("PROGRAMFILES(X86)", Path("Google/Chrome/Application/chrome.exe")),
            ("LOCALAPPDATA", Path("Google/Chrome/Application/chrome.exe")),
            ("PROGRAMFILES(X86)", Path("Microsoft/Edge/Application/msedge.exe")),
            ("PROGRAMFILES", Path("Microsoft/Edge/Application/msedge.exe")),
            ("LOCALAPPDATA", Path("Microsoft/Edge/Application/msedge.exe")),
        ):
            root = os.environ.get(env_name)
            if root:
                candidates.append(str(Path(root) / rel))
    return candidates


def first_chrome() -> str | None:
    env = os.environ.get("CHROME_PATH")
    if env and Path(env).is_file():
        return env
    for path in chrome_candidates():
        if Path(path).is_file():
            return path
    for name in ("chromium", "chromium-browser", "google-chrome", "chrome", "msedge"):
        found = shutil.which(name)
        if found:
            return found
    return None


def default_python(repo: Path) -> Path:
    order = (".venv/Scripts/python.exe", ".venv/bin/python") if os.name == "nt" else (".venv/bin/python", ".venv/Scripts/python.exe")
    for rel in order:
        candidate = repo / rel
        if candidate.is_file():
            return candidate
    return Path(os.environ.get("PAWMUSIC_TEST_PYTHON", sys.executable))


def prepend_path(folder: Path, current: str) -> str:
    return os.pathsep.join([str(folder), current]) if current else str(folder)


def kill_tree(proc: subprocess.Popen) -> None:
    if os.name == "nt":
        root = Path(os.environ.get("SystemRoot") or "")
        taskkill = str(root / "System32" / "taskkill.exe") if root.is_absolute() and (root / "System32" / "taskkill.exe").is_file() else "taskkill.exe"
        try:
            subprocess.run(
                [taskkill, "/PID", str(proc.pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=15,
                creationflags=HIDDEN,
            )
        except (OSError, subprocess.SubprocessError):
            pass
        if proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass
        return
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        if proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass


def has_wasm_target() -> bool:
    try:
        done = subprocess.run(["rustup", "target", "list", "--installed"], capture_output=True, text=True, timeout=20, creationflags=HIDDEN)
    except (OSError, subprocess.SubprocessError):
        return False
    return done.returncode == 0 and "wasm32-unknown-unknown" in done.stdout.split()


def tools_dir(repo: Path) -> Path:
    return repo / "Tools"


def site_dir(repo: Path) -> Path:
    """The installed rack root, read the way Tools/layout.py reads it."""
    return Path(os.environ.get("PAWMUSIC_HOME", repo / ".runtime")).resolve()


def skip_reason(repo: Path, name: str, kind: str) -> str | None:
    """Why a suite cannot run on this machine, or None when it can."""
    if kind == "core":
        if not shutil.which("cargo"):
            return "cargo is not installed"
        if name == "core:build-check" and not has_wasm_target():
            return "Rust target wasm32-unknown-unknown is not installed (rustup target add wasm32-unknown-unknown)"
        return None
    if kind == "browser":
        if not shutil.which("node"):
            return "node is not installed"
        if not first_chrome():
            return "no Chrome or Chromium browser found (set CHROME_PATH)"
        return None
    if kind == "node":
        if not shutil.which("node"):
            return "node is not installed"
        return None
    if name == "py:chains":
        if not (site_dir(repo) / "Dragonfly").is_dir():
            return "needs the plug-in rack (Dragonfly under PAWMUSIC_HOME or .runtime) installed"
    if name == "py:colours":
        if not (site_dir(repo) / "Electric").is_dir():
            return "needs the sample rack (Electric under PAWMUSIC_HOME or .runtime) installed"
    if name == "py:instruments":
        built = list((repo / "build").glob("*.latest")) if (repo / "build").is_dir() else []
        # A fresh portable installation uses revisioned VSTs, with no developer build pointers.
        if not built and not (site_dir(repo) / ".studio-distribution").is_file():
            return "needs the installed Studio instruments or developer builds"
    if name == "py:accept":
        if not (site_dir(repo) / "Copper").is_dir():
            return "needs the installed instrument and sample rack (Copper, Breaker, Piano under PAWMUSIC_HOME or .runtime)"
    return None


def tool_control_shards(repo: Path) -> list[list[str]]:
    """Tools of engine/tools.json in four chunks with about the same number of controls."""
    try:
        table = json.loads((repo / "engine/tools.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    kinds: list[str] = []
    weights: dict[str, int] = {}
    for tool in table.get("tools", []):
        kind = tool.get("kind")
        if not kind or tool.get("status") == "stub" or not tool.get("controls"):
            continue
        if kind not in weights:
            kinds.append(kind)
            weights[kind] = 0
        weights[kind] += len(tool.get("controls") or [])
    if len(kinds) < 8:
        return []
    chunks: list[list[str]] = [[] for _ in range(4)]
    loads = [0] * 4
    for kind in sorted(kinds, key=lambda k: -weights[k]):
        i = min(range(4), key=lambda j: loads[j])
        chunks[i].append(kind)
        loads[i] += max(1, weights[kind])
    return [chunk for chunk in chunks if chunk]


def discover(repo: Path) -> list[dict]:
    suites: list[dict] = []

    def add(name, kind, cmd, cwd, exclusive=False, timeout=None, env=None):
        suites.append(
            {
                "name": name,
                "kind": kind,
                "cmd": cmd,
                "cwd": cwd,
                "exclusive": exclusive,
                "timeout": timeout or LONG_SUITES.get(name, 1200),
                "slug": slug(name),
                "env": env or {},
            }
        )

    # Heavy engine suites run first, alone.
    add("core:cargo-test", "core", ["cargo", "test", "--release"], repo / "engine/core", exclusive=True)
    add("core:build-check", "core", ["{python}", "engine/build.py", "--check"], repo, exclusive=True)

    tests = repo / "tests"
    for path in sorted(tests.glob("*.py")):
        if not runnable_python(path):
            continue
        name = f"py:{path.stem}"
        add(name, "python", ["{python}", "-B", str(path)], repo, name in EXCLUSIVE_PY)
    for name, rel, flags in EXTRA_PY:
        path = repo / rel
        if path.is_file():
            add(name, "python", ["{python}", *flags, str(path)], repo, name in EXCLUSIVE_PY)

    itests = repo / "integrations/minimax-code/tests"
    for path in sorted(itests.glob("*.test.mjs")):
        name = f"node:{path.stem.removesuffix('.test')}"
        add(name, "node", ["node", "--test", str(path)], repo, name in EXCLUSIVE_NODE)
    edit_client = repo / "tests/edit_client.mjs"
    if edit_client.is_file():
        add("node:edit_client", "node", ["node", str(edit_client)], repo, False)
    for path in sorted(itests.glob("*.browser.mjs")):
        name = f"browser:{path.stem.removesuffix('.browser')}"
        if name == "browser:tool-controls":
            chunks = tool_control_shards(repo)
            if chunks:
                for i, chunk in enumerate(chunks, 1):
                    add(f"browser:tool-controls#{i}", "browser", ["node", str(path)], repo, False, 1800, {"TOOLS": ",".join(chunk)})
                continue
        add(name, "browser", ["node", str(path)], repo, name in EXCLUSIVE_BROWSER)
    return suites


def resolve_cmd(cmd: list[str], python: Path) -> list[str]:
    return [str(python) if part == "{python}" else part for part in cmd]


def test_level_skips(text: str) -> list[str]:
    """Skip reasons printed inside a suite's log (unittest and node:test forms)."""
    found = re.findall(r"skipped '([^']+)'", text)
    for line in re.findall(r"^\s*SKIP\s+(.+)$", text, re.M):
        found.append(line.strip())
    return sorted(set(found))


def run_one(suite: dict, repo: Path, out: Path, base_env: dict, work: Path, suffix: str = "") -> dict:
    log = out / "logs" / f"{suite['slug']}{suffix}.log"
    tmp = work / "tmp" / f"{suite['slug']}{suffix}"
    if os.name == "posix" and suite["kind"] == "browser" and len(os.fsencode(tmp.resolve())) > 44:
        # Chromium appends a random directory and SingletonSocket. Unix sockets have a short path limit.
        tmp = Path(tempfile.mkdtemp(prefix="paw-", dir="/tmp"))
    else:
        tmp.mkdir(parents=True, exist_ok=False)
    env = dict(base_env)
    env.update(suite.get("env") or {})
    env["TMPDIR"] = str(tmp)
    if os.name == "nt":
        env["TEMP"] = str(tmp)
        env["TMP"] = str(tmp)
    cmd = resolve_cmd(suite["cmd"], Path(base_env["PAWMUSIC_TEST_PYTHON"]))
    start = time.monotonic()
    with open(log, "wb") as fh:
        header = f"$ (cd {suite['cwd']} && {' '.join(cmd)})\n# suite: {suite['name']}\n\n"
        fh.write(header.encode())
        fh.flush()
        proc = subprocess.Popen(
            cmd,
            cwd=str(suite["cwd"]),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=fh,
            stderr=subprocess.STDOUT,
            start_new_session=(os.name != "nt"),
            creationflags=HIDDEN | (getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) if os.name == "nt" else 0),
        )
        timed_out = False
        try:
            rc = proc.wait(timeout=suite["timeout"])
        except subprocess.TimeoutExpired:
            timed_out = True
            rc = None
            kill_tree(proc)
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                except OSError:
                    pass
        seconds = round(time.monotonic() - start, 2)
        fh.write(f"\n# exit={rc} status={'timeout' if timed_out else ('passed' if rc == 0 else 'failed')} seconds={seconds}\n".encode())
    # Kill anything left behind by a test (browser, studio) still in the suite's process group.
    if timed_out and (os.name != "nt" or proc.poll() is None):
        kill_tree(proc)
    status = "timeout" if timed_out else ("passed" if rc == 0 else "failed")
    tail = ""
    inner_skips: list[str] = []
    try:
        text = log.read_text(encoding="utf-8", errors="replace")
        tail = "\n".join(text.splitlines()[-15:])
        inner_skips = test_level_skips(text)
    except OSError:
        pass
    shutil.rmtree(tmp, ignore_errors=True)
    return {
        "name": suite["name"],
        "kind": suite["kind"],
        "exclusive": suite["exclusive"],
        "status": status,
        "exit": rc,
        "seconds": seconds,
        "log": str(log),
        "tail": tail,
        "test_skips": inner_skips,
    }


def git_out(repo: Path, *args: str, strip: bool = True) -> str:
    done = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, creationflags=HIDDEN)
    if done.returncode == 1 and args[0] == "merge-base":
        return ""  # two available tips with no common ancestor in this checkout
    if done.returncode != 0:
        # A failed comparison or status check cannot certify an empty diff or a clean checkout.
        # Avoid echoing Git diagnostics that may contain local paths or remote credentials.
        raise RuntimeError(f"git {args[0]} failed (exit {done.returncode}). Check the test checkout.")
    if "-z" in args:
        return done.stdout
    return done.stdout.strip() if strip else done.stdout.rstrip("\r\n")


def commit_state(repo: Path) -> dict:
    if not (repo / ".git").exists():
        # A source archive can run a full local round but cannot produce a clean commit receipt.
        return {"sha": "", "branch": "", "dirty": True, "dirty_files": ["no Git checkout"]}
    sha = git_out(repo, "rev-parse", "HEAD")
    branch = git_out(repo, "rev-parse", "--abbrev-ref", "HEAD")
    dirty = git_out(repo, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all")
    files = [entry[3:] for entry in dirty.split("\0") if entry]
    return {"sha": sha, "branch": branch, "dirty": bool(files), "dirty_files": files}


def changed_files(repo: Path, base: str, files: list[str] | None) -> tuple[list[str], str]:
    if files:
        return files, "given on the command line"
    ref = base
    if not ref or ref.startswith("-") or not (repo / ".git").exists():
        raise RuntimeError("The short round needs a Git checkout and a valid base, or explicit --files.")
    checked = subprocess.run(["git", "-C", str(repo), "rev-parse", "--verify", "--quiet", ref],
                             capture_output=True, creationflags=HIDDEN)
    if checked.returncode not in (0, 1):
        raise RuntimeError(f"git rev-parse failed (exit {checked.returncode}). Check the comparison branch.")
    if checked.returncode == 1:
        # A local main checkout is not evidence that the remote base was fetched.
        # Treat files as new when the requested ref cannot be resolved.
        tracked = git_out(repo, "ls-files", "-z")
        reason = f"all files (missing {ref})"
    else:
        merge = git_out(repo, "merge-base", ref, "HEAD")
        if not merge:
            # A shallow PR checkout may have both endpoints and no common ancestor.
            # Comparing a clean checkout to HEAD would silently miss the entire PR.
            merge = git_out(repo, "rev-parse", "--verify", ref)
            if not merge:
                raise RuntimeError(f"No comparison commit for {ref}. Fetch the base branch or run the full round.")
        # Count both sides of moves. Rename detection can otherwise require old blobs,
        # turning a path-only check into a network request on a partial clone.
        tracked = git_out(repo, "diff", "--name-only", "--no-renames", "-z", merge, "--")
        reason = f"diff against {ref} (comparison {merge[:12]})"
    untracked = git_out(repo, "ls-files", "-z", "--others", "--exclude-standard")
    found = sorted((set(tracked.split("\0")) | set(untracked.split("\0"))) - {""})
    if checked.returncode == 1 and not found:
        raise RuntimeError(f"No comparison files for {ref}. Fetch the base branch or run the full round.")
    return found, reason


def node_dependencies(repo: Path) -> dict[Path, set[str]]:
    """Index local imports once for this checkout, without reading an imported path outside it."""
    repo = repo.resolve()
    roots = repo / "integrations/minimax-code"
    tests = sorted((roots / "tests").glob("*.test.mjs"))
    found: dict[Path, set[str]] = {}
    edges: dict[Path, set[Path]] = {}
    pattern = re.compile(r"""['"`/]((?:[\w.-]+/)*[\w.-]+\.m?js)['"`]""")
    for test in tests:
        suite = "node:" + test.name.removesuffix(".test.mjs")
        stack = [test.resolve()]
        while stack:
            path = stack.pop()
            if not path.is_relative_to(repo) or suite in found.get(path, set()) or not path.is_file():
                continue
            found.setdefault(path, set()).add(suite)
            if path not in edges:
                imports = set()
                text = path.read_text(encoding="utf-8", errors="replace")
                for rel in set(pattern.findall(text)):
                    for folder in (path.parent, roots / "miniapp/node", roots / "miniapp/client", roots, repo):
                        candidate = (folder / rel).resolve()
                        if candidate.is_relative_to(repo) and candidate.is_file():
                            imports.add(candidate)
                edges[path] = imports
            stack.extend(edges[path])
    return found


def browser_for_client(rel: str, names: set[str]) -> set[str]:
    """Browser suites of the area a client script belongs to."""
    browsers = {n for n in names if n.startswith("browser:")}
    stem = Path(rel).stem
    rules = [
        (("live", "core-live", "stream", "preview-synth", "follow.live"), ("browser:live.", "browser:playable", "browser:creative.live", "browser:follow")),
        (("midi",), ("browser:history-midi-edit", "browser:history-after-edit-failure", "browser:midi-review", "browser:clip")),
        (("clip",), ("browser:clip", "browser:midi-review")),
        (("learn",), ("browser:learn", "browser:learn-review", "browser:learn-view")),
        (("tool", "insert", "channel", "strip", "fx"), ("browser:tools", "browser:tool-controls", "browser:strip-effects", "browser:channel-add")),
        (("track", "timeline", "song", "transport"), ("browser:track-select", "browser:track-save-failure", "browser:timeline-scroll", "browser:song-param", "browser:window-refresh", "browser:batch")),
    ]
    chosen: set[str] = set()
    for keys, prefixes in rules:
        if any(k in stem.lower() for k in keys):
            for name in browsers:
                if any(name == p or name.startswith(p) for p in prefixes):
                    chosen.add(name)
    if chosen:
        return chosen
    return browsers


def short_areas(repo: Path, changed: list[str], names: set[str]) -> tuple[set[str], list[str]]:
    """Suites of the changed area, plus the sound check and the Rust tests."""
    want = {n for n in (SOUND_CHECK, *RUST_SUITES) if n in names}
    notes: list[str] = []
    unknown: list[str] = []
    dependencies = None
    py_tests = {n[3:]: n for n in names if n.startswith("py:")}
    py_text = {}
    for suite in py_tests:
        for rel in (f"tests/{suite}.py",):
            path = repo / rel
            if path.is_file():
                py_text[suite] = path.read_text(encoding="utf-8", errors="ignore")

    def add(*items: str) -> None:
        want.update(i for i in items if i in names)

    def prefix(start: str) -> None:
        want.update(n for n in names if n.startswith(start))

    def modules_of_tools(rel: str) -> None:
        stem = Path(rel).stem
        matched = {n for n, text in py_text.items() if re.search(rf"\b{re.escape(stem)}\b", text)}
        if matched:
            want.update(matched)
        elif rel.startswith("Tools/"):
            unknown.append(rel)
        else:
            unknown.append(rel)

    docs = {
        "AGENTS.md", "README.md", "STUDIO.md", "PACKAGE.md", "DECISIONS.md", "LICENSE", "THIRD_PARTY.md",
        "requirements.txt", "sources.json", "pawstack-pack.json",
    }
    for raw in changed:
        rel = raw.strip().replace("\\", "/")
        if not rel:
            continue
        if rel in docs or rel.startswith((".agents/", "skills/")) or rel.endswith(".md"):
            if rel.startswith("skills/pawmusic-mix-check/"):
                add("py:check-reel")
            continue
        if rel.startswith("workflows/snapshot-lessons/"):
            add("py:snapshot-lessons")
            continue
        if rel == "Tools/test_round.py" or rel == ".github/workflows/portable.yml" or rel == "tests/sound_prints.json":
            # The test round itself, its data or the gate: run everything.
            want.update(names)
            notes.append(f"{rel}: the test runner or its data - full suite")
            continue
        if rel.startswith("tests/"):
            if rel.endswith(".py"):
                add(f"py:{Path(rel).stem}")
            elif rel == "tests/edit_client.mjs":
                add("node:edit_client")
            elif rel.endswith(".cpp"):
                add("py:instruments", "py:plugin_host")
            elif rel.startswith(("tests/mix_model", "tests/mix_yardstick")):
                add("py:mix_judgement", "py:producer", "py:producer_safety", "py:producer_upgrade")
            else:
                unknown.append(rel)
            continue
        if rel.startswith("integrations/minimax-code/tests/"):
            base = rel.split("/")[-1]
            if base.endswith(".test.mjs"):
                add("node:" + base.removesuffix(".test.mjs"))
            elif base.endswith(".browser.mjs"):
                stem = "browser:" + base.removesuffix(".browser.mjs")
                want.update(n for n in names if n == stem or n.startswith(stem + "#"))
            elif base == "bridge_hardening.py":
                add("py:bridge-hardening")
            else:
                unknown.append(rel)
            continue
        if rel.startswith("integrations/minimax-code/"):
            if rel.startswith("integrations/minimax-code/tests/"):
                unknown.append(rel)
                continue
            # A missing rule already selects the entire suite. Avoid rewalking the
            # module graph for each path of a large change or full root import.
            if not unknown and "/miniapp/node/" not in rel and not rel.endswith("plugin.json"):
                if dependencies is None:
                    dependencies = node_dependencies(repo)
                want.update(dependencies.get((repo / rel).resolve(), set()))
            if "/miniapp/client/" in rel:
                want.update(browser_for_client(rel, names))
            if "/miniapp/node/" in rel or rel.endswith("plugin.json"):
                prefix("node:")
                if rel.endswith(("server.mjs", "lib.mjs", "pawmusic_helper.py", "session.mjs", "plugin.json")):
                    want.update(n for n in names if n.startswith("browser:"))
            if rel.endswith((".md", ".json", ".html", ".css")):
                add("node:connector-names", "node:production-skills", "node:static", "node:static.smoke", "node:ui-sdk-vendor")
            if not want - {n for n in (SOUND_CHECK, *RUST_SUITES)}:
                unknown.append(rel)
            continue
        if rel.startswith("engine/") or rel in ("Tools/native_tools.py", "Tools/native_mix.py", "Tools/core_host.py", "Tools/levels.py"):
            prefix("py:core_")
            add("py:native_core", "py:daw", "py:daw_parity", "py:daw_candidates", "py:render_fixes", "py:engine_cache_key",
                "py:engine_cache_bound", "py:engine_loop_tail", "py:engine_beat_clips", "py:engine_sidechain_parity",
                "py:engine_program_change", "py:sidechain_range", "py:pluck_tuning", "py:resampling", "py:cache_key_fields")
            continue
        if rel.startswith("Tools/classic_fx.py") or rel.startswith("Tools/classic/"):
            add("py:classic_fx", "py:daw", "py:daw_parity", "py:render_fixes")
            continue
        tools_rules = {
            "Tools/daw.py": ("py:daw", "py:daw_parity", "py:daw_candidates", "py:render_fixes", "py:engine_cache_key",
                             "py:engine_cache_bound", "py:engine_loop_tail", "py:engine_beat_clips", "py:native_core",
                             "py:sidechain_range", "py:engine_sidechain_parity", "py:pluck_tuning", "py:song_format",
                             "py:engine_program_change", "py:cache_key_fields"),
            "Tools/midi_ops.py": ("py:midi_ops", "py:song_format", "py:daw", "py:engine_beat_clips", "py:engine_cache_key", "py:cache_key_fields"),
            "Tools/project.py": ("py:safe_save", "py:edit_safety", "py:concurrent_edits", "py:commands", "py:batch",
                                 "py:midi_ops", "py:song_format", "py:recovery", "py:engine_cache_key", "py:versions",
                                 "py:producer_safety", "py:clip_edit", "py:cache_key_fields", "py:undo_history"),
            "Tools/safe_save.py": ("py:safe_save", "py:concurrent_edits", "py:edit_safety", "py:commands", "py:batch", "py:recovery"),
            "Tools/perform.py": ("py:plugin_host", "py:fx_host", "py:plugin_trust", "py:package_layout", "py:distribution",
                                 "py:vst_host", "py:classic_fx", "py:chains", "py:daw", "py:daw_parity"),
            "Tools/plugin_host.py": ("py:plugin_host", "py:fx_host", "py:vst_host", "py:plugin_trust", "py:engine_cache_key"),
            "Tools/vst_host.py": ("py:vst_host", "py:plugin_host", "py:fx_host", "py:plugin_trust", "py:engine_cache_key"),
            "Tools/fx_host.py": ("py:fx_host", "py:plugin_host", "py:vst_host", "py:plugin_trust"),
            "Tools/plugin_paths.py": ("py:plugin_trust", "py:package_layout", "py:plugin_host", "py:vst_host", "py:distribution"),
            "Tools/repair_audio.py": ("py:repair_clip_steps", "py:repair_tools", "py:render_fixes", "py:daw"),
            "Tools/repair_steps.py": ("py:repair_clip_steps", "py:repair_tools", "py:daw", "py:render_fixes"),
            "Tools/clip_audio.py": ("py:clip_edit", "py:engine_beat_clips", "py:repair_clip_steps", "py:daw", "py:daw_parity"),
            "Tools/clip_edit.py": ("py:clip_edit", "py:engine_beat_clips", "py:repair_clip_steps", "py:daw"),
            "Tools/guitar.py": ("py:engine_loop_tail", "py:plugin_host", "py:render_fixes", "py:daw"),
            "Tools/string_parts.py": ("py:song_format", "py:package_layout", "py:daw"),
            "Tools/studio_dist.py": ("py:distribution", "py:package_layout", "py:versions", "py:publication"),
            "Tools/publication.py": ("py:publication", "py:package_layout", "py:public_copy"),
            "Tools/storage.py": ("py:distribution", "py:package_layout"),
            "Tools/ingest.py": ("py:ingest", "py:commands", "py:engine_commands"),
            "Tools/paw.py": ("py:commands", "py:engine_commands", "py:engine_command_safety", "py:safe_save", "py:edit_safety"),
            "Tools/ai_master.py": ("py:ai_master", "py:daw"),
            "Tools/compare.py": ("py:engine_cache_key", "py:daw"),
            "Tools/resampling.py": ("py:resampling", "py:daw"),
            "Tools/versions.py": ("py:versions", "py:engine_cache_key", "py:distribution"),
            "Tools/producer.py": ("py:producer", "py:producer_safety", "py:producer_upgrade"),
        }
        if rel in tools_rules:
            add(*tools_rules[rel])
            continue
        if rel.startswith("Tools/"):
            modules_of_tools(rel)
            continue
        if rel.startswith("presets/") or rel.startswith("plugins/"):
            add("py:package_layout", "py:distribution", "py:publication", "py:instruments", "py:chains", "py:classic_fx", "py:daw")
            continue
        if rel.startswith(("locks/", "colab/", "scripts/")) or rel in ("runtime.lock.json", "studio.lock.json", "setup.cmd"):
            add("py:distribution", "py:package_layout", "py:versions", "py:publication")
            continue
        unknown.append(rel)
    if unknown:
        # A path without a short rule runs everything, so nothing can fall between the rules.
        want.update(names)
        notes.append("no short rule for " + ", ".join(sorted(set(unknown))) + " - full suite")
    return want, notes


def write_receipt(out: Path, label: str, mode: str, repo: Path, state: dict, results: list[dict], skipped: list[dict],
                  retries: dict, started: float, args, changed: list[str], change_source: str, notes: list[str],
                  *, started_utc: float) -> None:
    total = round(time.monotonic() - started, 1)
    counts = {"passed": 0, "failed": 0, "timeout": 0, "skipped": len(skipped)}
    for r in results:
        counts[r["status"]] = counts.get(r["status"], 0) + 1
    payload = {
        "tool": "Tools/test_round.py",
        "label": label,
        "mode": mode,
        "repo": str(repo),
        "commit": state,
        "cores": os.cpu_count(),
        "jobs": args.jobs,
        "started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started_utc)),
        "finished": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "seconds": total,
        "counts": counts,
        "changed": changed,
        "changed_source": change_source,
        "selection_notes": notes,
        "suites": results,
        "skipped": skipped,
        "retries": retries,
    }
    text = json.dumps(payload, indent=1) + "\n"
    for name in ("receipt.json", "summary.json"):
        (out / name).write_text(text, encoding="utf-8")

    lines = [
        f"# Test round {label} ({mode})",
        "",
        f"- commit: `{state['sha']}`" + (" (dirty: " + ", ".join(state["dirty_files"][:8]) + ")" if state["dirty"] else " (clean)"),
        f"- branch: `{state['branch']}`",
        f"- machine: {os.cpu_count()} cores, {args.jobs} jobs",
        f"- finished: {payload['finished']}",
        f"- wall time: {total} s ({total / 60:.1f} min)",
        f"- passed: {counts.get('passed', 0)}, failed: {counts.get('failed', 0)}, timeout: {counts.get('timeout', 0)}, skipped: {counts['skipped']}",
        "",
    ]
    if mode == "short":
        lines += [f"- changed area: {change_source}", f"- changed files: {', '.join(changed) if changed else 'none'}"]
        lines += [f"- note: {n}" for n in notes]
        lines.append("")
    bad = [r for r in results if r["status"] != "passed"]
    if bad:
        lines += ["## Failed", "", "| suite | status | time (s) | retries | log |", "| --- | --- | ---: | --- | --- |"]
        for r in sorted(bad, key=lambda x: (x["status"] != "timeout", x["name"])):
            rst = ""
            if r["name"] in retries:
                rst = ", ".join(f"{x['status']} ({x['seconds']}s)" for x in retries[r["name"]])
            lines.append(f"| {r['name']} | {r['status']} | {r['seconds']} | {rst} | `{r['log']}` |")
        lines.append("")
        for r in sorted(bad, key=lambda x: x["name"]):
            lines += [f"### {r['name']} ({r['status']}, {r['seconds']} s)", "", "```", r.get("tail", ""), "```", ""]
    lines += ["## All suites", "", "| suite | kind | exclusive | status | time (s) | retries |", "| --- | --- | --- | --- | ---: | --- |"]
    for r in sorted(results, key=lambda x: (x["status"] == "passed", x["name"])):
        rst = ""
        if r["name"] in retries:
            rst = ", ".join(f"{x['status']} ({x['seconds']}s)" for x in retries[r["name"]])
        lines.append(f"| {r['name']} | {r['kind']} | {r['exclusive']} | {r['status']} | {r['seconds']} | {rst} |")
    lines.append("")
    if skipped:
        lines += ["## Skipped, with reason", "", "| suite | reason |", "| --- | --- |"]
        for s in sorted(skipped, key=lambda x: x["name"]):
            lines.append(f"| {s['name']} | {s['reason']} |")
        lines.append("")
    inner = [(r["name"], reason) for r in sorted(results, key=lambda x: x["name"]) for reason in r.get("test_skips", [])]
    if inner:
        lines += ["## Tests skipped inside passing suites", ""]
        for name, reason in inner:
            lines.append(f"- {name}: {reason}")
        lines.append("")
    if retries:
        lines += ["## Retry logs", ""]
        for name, attempts in sorted(retries.items()):
            for a in attempts:
                lines.append(f"- {name} {a['attempt_label']}: {a['status']} in {a['seconds']} s (`{a['log']}`)")
        lines.append("")
    text_md = "\n".join(lines)
    for name in ("receipt.md", "summary.md"):
        (out / name).write_text(text_md, encoding="utf-8")


RACK_SUITES = frozenset({"py:chains", "py:colours", "py:instruments", "py:accept"})


def shard_spec(value: str) -> tuple[int, int]:
    if not re.fullmatch(r"[1-9][0-9]?/[1-9][0-9]?", value):
        raise argparse.ArgumentTypeError("Use i/n, with 1 <= i <= n <= 64.")
    index, count = map(int, value.split("/"))
    if not index <= count <= 64:
        raise argparse.ArgumentTypeError("Use i/n, with 1 <= i <= n <= 64.")
    return index, count


def shard_names(suites, shard: tuple[int, int]) -> set[str]:
    """Partition the complete ordered inventory before comparing changes or machine capabilities."""
    index, count = shard
    names = [suite["name"] for suite in suites]
    if len(set(names)) != len(names):
        raise ValueError("Duplicate suite in test inventory")
    return set(names[index - 1::count])


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[1])
    ap.add_argument("--out", type=Path, default=None, help="output folder (default <repo>/.paw_cache/test-round/<mode>-<UTC time>)")
    ap.add_argument("--label", default="")
    ap.add_argument("--jobs", type=int, default=max(1, min(4, os.cpu_count() or 2)), help="parallel suites (default: machine cores, at most 4)")
    ap.add_argument("--repeat-failures", type=int, default=0)
    ap.add_argument("--only", default=None, help="comma-separated suite names or substrings")
    ap.add_argument("--skip", default=None, help="comma-separated suite names or substrings")
    ap.add_argument("--short", action="store_true", help="sound check, Rust tests and the suites of the changed area")
    ap.add_argument("--shard", type=shard_spec, default=(1, 1), help="CI partition i/n of the complete inventory")
    ap.add_argument("--require-portable", action="store_true", help="fail if any selected non-rack suite lacks a prerequisite")
    ap.add_argument("--base", default="origin/main", help="what --short compares the tree against (default origin/main)")
    ap.add_argument("--files", default=None, help="comma-separated changed files for --short instead of reading git")
    ap.add_argument("--extra-dir", type=Path, default=None, help="also run cache_edits.py / chop_hold.py from this folder if present")
    ap.add_argument("--work", type=Path, default=None, help="scratch folder for per-suite TMPDIR")
    ap.add_argument("--list", action="store_true")
    args = ap.parse_args()

    repo = args.repo.resolve()
    python = default_python(repo)
    suites = discover(repo)
    if args.extra_dir and args.extra_dir.is_dir():
        for filename, name in (("cache_edits.py", "extra:cache-edits"), ("chop_hold.py", "extra:chop-hold")):
            path = args.extra_dir / filename
            if path.is_file():
                suites.append({
                    "name": name, "kind": "extra", "cmd": [str(python), "-B", str(path), str(repo)], "cwd": repo,
                    "exclusive": False, "timeout": 600, "slug": slug(name),
                })
    all_suites = suites
    names = {s["name"] for s in all_suites}

    mode = "short" if args.short else "full"
    changed: list[str] = []
    change_source = ""
    notes: list[str] = []
    wanted = set(names)
    if args.short and not args.only:
        wanted_files = [f.strip() for f in args.files.split(",") if f.strip()] if args.files else None
        changed, change_source = changed_files(repo, args.base, wanted_files)
        wanted, notes = short_areas(repo, changed, names)
    assigned = shard_names(all_suites, args.shard)
    shard = "/".join(map(str, args.shard))
    if args.shard[1] > 1:
        notes.append(f"CI partition {shard}")
    only_subs = [s.strip() for s in args.only.split(",") if s.strip()] if args.only else []
    skip_subs = [s.strip() for s in args.skip.split(",") if s.strip()] if args.skip else []

    skipped: list[dict] = []
    runnable: list[dict] = []
    for suite in all_suites:
        name = suite["name"]
        reason = None
        if name not in wanted:
            reason = f"not in the changed area ({change_source})"
        elif name not in assigned:
            reason = f"outside CI partition {shard}"
        elif only_subs and not any(sub == name or sub in name for sub in only_subs):
            reason = f"not selected by --only {args.only}"
        elif skip_subs and any(sub == name or sub in name for sub in skip_subs):
            reason = f"left out by --skip {args.skip}"
        else:
            reason = skip_reason(repo, name, suite["kind"])
            if reason is not None and args.require_portable and name not in RACK_SUITES:
                ap.error(f"{name} cannot run: {reason}")
        if reason is not None:
            skipped.append({"name": name, "reason": reason})
        else:
            runnable.append(suite)

    if args.list:
        reasons = {s["name"]: s["reason"] for s in skipped}
        for s in all_suites:
            why = "" if s["name"] not in reasons else f"  # skipped: {reasons[s['name']]}"
            print(f"{'X' if s['exclusive'] else ' '} {s['name']} ({s['kind']}){why}")
        print(f"{len(all_suites)} suites, {sum(1 for s in all_suites if s['exclusive'])} exclusive, {len(skipped)} skipped", file=sys.stderr)
        return 0

    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    out = args.out or (repo / ".paw_cache/test-round" / f"{mode}-{stamp}")
    out.mkdir(parents=True, exist_ok=True)
    (out / "logs").mkdir(exist_ok=True)
    work = args.work or Path(tempfile.mkdtemp(prefix="pawmusic-test-round-"))
    work.mkdir(parents=True, exist_ok=True)
    state = commit_state(repo)
    if not args.label:
        args.label = mode
    base_env = os.environ.copy()
    # Compiled Wasm can contain native code. Share it only within this run, in a fresh,
    # owner-only directory outside the checkout. Never read a cache supplied by a PR.
    compiler = tempfile.TemporaryDirectory(prefix="pawmusic-compiler-")
    config = Path(compiler.name) / "config.toml"
    directory = (config.parent / "cache").as_posix()
    config.write_text('[cache]\ndirectory = ' + json.dumps(directory, ensure_ascii=False) + '\n',
                      encoding="utf-8")
    base_env["PAWMUSIC_TEST_COMPILER_CONFIG"] = str(config)
    base_env["PATH"] = prepend_path(python.parent, base_env.get("PATH", ""))
    base_env["PAWMUSIC_TEST_PYTHON"] = str(python)
    base_env["PYTHONDONTWRITEBYTECODE"] = "1"
    base_env.setdefault("OPENBLAS_NUM_THREADS", "1")
    base_env.setdefault("OMP_NUM_THREADS", "1")
    base_env.setdefault("MKL_NUM_THREADS", "1")
    base_env.setdefault("NO_COLOR", "1")
    chrome = first_chrome()
    if not base_env.get("CHROME_PATH") and chrome:
        base_env["CHROME_PATH"] = chrome

    started_utc = time.time()
    started = time.monotonic()
    results: list[dict] = []

    def emit(r: dict) -> None:
        results.append(r)
        print(f"{r['status'].upper():7s} {r['name']:32s} {r['seconds']:7.1f}s", flush=True)

    heavy = [s for s in runnable if s["kind"] == "core"]
    parallel = [s for s in runnable if s["kind"] != "core" and not s["exclusive"]]
    exclusive = [s for s in runnable if s["kind"] != "core" and s["exclusive"]]

    print(
        f"round {args.label} ({mode}): {len(runnable)} suites (heavy {len(heavy)}, parallel {len(parallel)}, exclusive {len(exclusive)}), "
        f"{len(skipped)} skipped, repo {repo} at {state['sha'][:12]}{' dirty' if state['dirty'] else ''}",
        flush=True,
    )
    for suite in heavy:
        emit(run_one(suite, repo, out, base_env, work))
    if parallel:
        browser_lock = threading.Lock()

        def run_parallel(suite: dict) -> dict:
            if suite["kind"] == "browser":
                with browser_lock:
                    return run_one(suite, repo, out, base_env, work)
            return run_one(suite, repo, out, base_env, work)

        with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
            futures = [pool.submit(run_parallel, s) for s in parallel]
            for fut in as_completed(futures):
                emit(fut.result())
    for suite in exclusive:
        emit(run_one(suite, repo, out, base_env, work))

    retries: dict[str, list[dict]] = {}
    if args.repeat_failures > 0:
        failed = [s for s in runnable if any(r["name"] == s["name"] and r["status"] != "passed" for r in results)]
        for suite in failed:
            attempts = []
            for i in range(1, args.repeat_failures + 1):
                label = f".retry{i}"
                print(f"RETRY {suite['name']} {i}/{args.repeat_failures}", flush=True)
                rr = run_one(suite, repo, out, base_env, work, suffix=label)
                rr["attempt_label"] = f"retry{i}"
                attempts.append(rr)
                print(f"  {rr['status'].upper():7s} {suite['name']} retry{i} {rr['seconds']:.1f}s", flush=True)
            retries[suite["name"]] = attempts

    compiler.cleanup()
    if args.work is None:
        shutil.rmtree(work, ignore_errors=True)
    write_receipt(out, args.label, mode, repo, state, results, skipped, retries, started, args, changed, change_source, notes,
                  started_utc=started_utc)
    counts = {k: sum(1 for r in results if r["status"] == k) for k in ("passed", "failed", "timeout")}
    counts["skipped"] = len(skipped)
    print(f"done: {counts} in {time.monotonic() - started:.1f}s -> {out / 'receipt.md'}", flush=True)
    return 1 if counts.get("failed", 0) or counts.get("timeout", 0) else 0


if __name__ == "__main__":
    sys.exit(main())
