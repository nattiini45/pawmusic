"""pawmusic plug-in kit: build a new named native gain effect from one vetted template.

The agent describes the effect declaratively (stable id, name, one gain parameter). The kit
renders the vetted gain-v1 template, compiles it with a fixed argument list against the
pinned DPF copy verified by runtime.lock.json, and probes the bundle in a child process.
The probe loads the new bundle only in that isolated child. Nothing it builds is staged into a
song, routed, kept in an effect chain or rendered until the operator approves that exact
SHA-256 for that song with this file's command line. The helper exposes no approval command.

Operator command line (run in a terminal, never through the agent) with the Python interpreter
Studio runs for the engine, Python 3.11 or newer. studio_action get.config returns it as "python":
the "python" value of config.json in the Studio data folder when set, otherwise the engine
folder's Windows venv interpreter .venv/Scripts/python.exe. On other systems set "python" in config.json.
  <engine python> plugin_kit.py list    --studio-data DIR
  <engine python> plugin_kit.py approve --studio-data DIR --request rq-... --confirm TRUST
  <engine python> plugin_kit.py deny    --studio-data DIR --request rq-...
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import re
import secrets
import shutil
import subprocess
import sys
import time
from pathlib import Path

KIT_VERSION = "1"
TEMPLATE = "gain-v1"
DPF_COMMIT = "4238e1c7f0351bbe488d79f0899c540543ac7583"
DPF_PREFIX = "Copper/vendor/DPF/"
STAGE_FX = "AgentPlugin"
HERE = Path(__file__).resolve().parent
TEMPLATE_DIR = HERE / "plugin_kit_templates" / TEMPLATE
ID_RE = re.compile(r"^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$")
NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]*(?: [A-Za-z0-9]+)*$")
SYMBOL_RE = re.compile(r"^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$")
BUILD_RE = re.compile(r"^b-[0-9a-f]{12}$")
REQUEST_RE = re.compile(r"^rq-[0-9a-f]{12}$")
RECEIPT_RE = re.compile(r"^rc-[0-9a-f]{16}$")
SONG_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
SPEC_KEYS = {"id", "name", "parameter"}
PARAM_KEYS = {"symbol", "min", "max", "default"}
GAIN_LIMIT = 4.0
UID_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
BUILD_TIMEOUT_S = 300
PROBE_TIMEOUT_S = 120

ERRORS = {
    "invalid_spec": "The plug-in spec is invalid; the message names the field and what it accepts.",
    "identity_conflict": "The id is already bound to another name, parameter or VST3 identity.",
    "unsupported_platform": "This host has no supported native target.",
    "toolchain_missing": "The C++ compiler for this target is not on PATH.",
    "toolkit_missing": "The pinned DPF copy is not installed in the engine runtime.",
    "toolkit_modified": "A DPF file differs from runtime.lock.json, so nothing was compiled.",
    "build_failed": "The compiler rejected the generated source; see log_tail in the build.",
    "validation_failed": "The bundle did not pass the isolated probe; it cannot be staged.",
    "unknown_build": "No build with that id exists.",
    "unknown_request": "No staging request with that id exists.",
    "not_approved": "The operator has not approved this plug-in build for this song.",
    "plugin_changed": "The staged binary no longer matches the approved SHA-256.",
    "invalid_route": "The route request is invalid; the message names the field.",
    "unknown_receipt": "No edit receipt with that id exists for this song.",
    "stale_receipt": "The track changed after that edit, so nothing was rolled back.",
    "already_rolled_back": "That edit was already rolled back.",
    "in_use": "A track in the song still uses the plug-in.",
    "host_unsupported": "This engine cannot load the approved bundle on this platform yet, so the route was refused.",
    "build_busy": "Another plug-in build is running; retry when it finishes.",
}


class KitError(Exception):
    def __init__(self, code: str, message: str, detail: str = ""):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail


# ---- storage -------------------------------------------------------------


def kit_root(value) -> Path:
    if not isinstance(value, str) or not value:
        raise KitError("invalid_spec", "The studio data folder is unknown, so the plug-in kit is unavailable.")
    root = Path(value)
    if not root.is_absolute() or root.name != "plugin-kit":
        raise KitError("invalid_spec", "The plug-in kit folder must be the absolute plugin-kit folder of the studio data.")
    return root


def _write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + "." + secrets.token_hex(4) + ".tmp")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")
    os.replace(tmp, path)


def _read_json(path: Path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def _sha256(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def bundle_sha256(bundle: Path) -> str:
    """One digest over every file name and content in a bundle. Links and special files are refused."""
    h = hashlib.sha256()
    for path in sorted(bundle.rglob("*")):
        rel = path.relative_to(bundle).as_posix()
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise KitError("plugin_changed", "The plug-in bundle holds a link or special file.", rel)
        if path.is_file():
            h.update(rel.encode("utf-8") + b"\0" + _sha256(path).encode("ascii") + b"\n")
    return h.hexdigest()


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _approvals(kit: Path) -> list:
    data = _read_json(kit / "approvals.json", {"version": 1, "approvals": []})
    if not isinstance(data, dict) or not isinstance(data.get("approvals"), list):
        raise KitError("not_approved", "The operator approval ledger is unreadable; nothing is approved.")
    return data["approvals"]


def _builds(kit: Path) -> list:
    folder = kit / "builds"
    out = []
    if folder.is_dir():
        for entry in sorted(folder.iterdir()):
            if BUILD_RE.match(entry.name):
                data = _read_json(entry / "build.json")
                if isinstance(data, dict):
                    out.append(data)
    return out


# ---- spec ----------------------------------------------------------------


def _number(value, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise KitError("invalid_spec", f"{field} must be a finite number between 0 and {GAIN_LIMIT:g}.")
    number = float(value)
    if number < 0.0 or number > GAIN_LIMIT:
        raise KitError("invalid_spec", f"{field} must be between 0 and {GAIN_LIMIT:g} (linear gain).")
    return number


def _check_keys(value, allowed: set, field: str) -> None:
    unknown = sorted(set(value) - allowed)
    if unknown:
        raise KitError("invalid_spec", f"{field}.{unknown[0]} is not a field. Allowed: {', '.join(sorted(allowed))}.")


def clean_spec(spec) -> dict:
    """The only input that reaches the template: an id, a display name and one linear gain parameter."""
    if not isinstance(spec, dict):
        raise KitError("invalid_spec", "spec must be an object with id, name and parameter.")
    _check_keys(spec, SPEC_KEYS, "spec")
    pid = spec.get("id")
    if not isinstance(pid, str) or not 3 <= len(pid) <= 32 or not ID_RE.match(pid):
        raise KitError("invalid_spec", "spec.id must be 3-32 characters of lowercase letters and digits in dash-separated words, starting with a letter (for example half-gain).")
    name = spec.get("name")
    if not isinstance(name, str) or not 2 <= len(name) <= 32 or not NAME_RE.match(name):
        raise KitError("invalid_spec", "spec.name must be 2-32 characters of letters and digits in single-space-separated words, starting with a letter (for example Half Gain).")
    param = spec.get("parameter")
    if not isinstance(param, dict):
        raise KitError("invalid_spec", "spec.parameter must be an object with symbol, min, max and default.")
    _check_keys(param, PARAM_KEYS, "spec.parameter")
    symbol = param.get("symbol")
    if not isinstance(symbol, str) or not 1 <= len(symbol) <= 24 or not SYMBOL_RE.match(symbol):
        raise KitError("invalid_spec", "spec.parameter.symbol must be 1-24 characters of lowercase letters and digits in underscore-separated words (for example gain).")
    low = _number(param.get("min", 0.0), "spec.parameter.min")
    high = _number(param.get("max", 2.0), "spec.parameter.max")
    if high <= low:
        raise KitError("invalid_spec", "spec.parameter.max must be greater than spec.parameter.min.")
    default = _number(param.get("default", min(max(1.0, low), high)), "spec.parameter.default")
    if not low <= default <= high:
        raise KitError("invalid_spec", "spec.parameter.default must be between spec.parameter.min and spec.parameter.max.")
    return {"id": pid, "name": name, "parameter": {"symbol": symbol, "min": low, "max": high, "default": default}}


def file_name(spec: dict) -> str:
    return spec["name"].replace(" ", "")


def parameter_name(symbol: str) -> str:
    return " ".join(word.capitalize() for word in symbol.split("_"))


def unique_id(pid: str) -> str:
    digest = hashlib.sha256(("pawmusic.kit." + pid).encode("utf-8")).digest()
    return "".join(UID_ALPHABET[b % len(UID_ALPHABET)] for b in digest[:4])


def _float(value: float) -> str:
    text = repr(float(value))
    return text if any(c in text for c in ".e") else text + ".0"


def render_template(spec: dict) -> dict:
    values = {
        "@@NAME@@": spec["name"],
        "@@ID@@": spec["id"],
        "@@UID@@": unique_id(spec["id"]),
        "@@LABEL@@": file_name(spec),
        "@@PARAM_NAME@@": parameter_name(spec["parameter"]["symbol"]),
        "@@PARAM_SYMBOL@@": spec["parameter"]["symbol"],
        "@@MIN@@": _float(spec["parameter"]["min"]),
        "@@MAX@@": _float(spec["parameter"]["max"]),
        "@@DEFAULT@@": _float(spec["parameter"]["default"]),
    }
    out = {}
    for template in ("DistrhoPluginInfo.h.in", "Plugin.cpp.in"):
        text = (TEMPLATE_DIR / template).read_text(encoding="utf-8")
        for key, value in values.items():
            text = text.replace(key, value)
        if "@@" in text:
            raise KitError("invalid_spec", "The template has an unfilled field.")
        out[template.removesuffix(".in")] = text
    return out


def template_sha256() -> str:
    h = hashlib.sha256()
    for template in ("DistrhoPluginInfo.h.in", "Plugin.cpp.in"):
        h.update((TEMPLATE_DIR / template).read_bytes())
    return h.hexdigest()


# ---- host target and toolkit ---------------------------------------------


def target() -> dict:
    machine = platform.machine().lower()
    if machine not in ("x86_64", "amd64"):
        raise KitError("unsupported_platform", f"Native builds need an x86_64 host; this host is {machine or 'unknown'}.")
    if sys.platform.startswith("linux"):
        return {"id": "vst3-linux-x86_64", "arch_dir": "x86_64-linux", "suffix": ".so", "compiler": "g++"}
    if sys.platform == "win32":
        return {"id": "vst3-win-x86_64", "arch_dir": "x86_64-win", "suffix": ".vst3", "compiler": "g++"}
    raise KitError("unsupported_platform", "Native builds run on Windows x64 (MSYS2 UCRT64 g++) or Linux x86_64 only; macOS needs an AU/VST3 toolchain the kit does not drive yet.")


def runtime_home(engine: str) -> Path:
    return Path(os.environ.get("PAWMUSIC_HOME") or Path(engine) / ".runtime").resolve()


def _dpf_lock(engine: str) -> dict:
    lock = _read_json(Path(engine) / "runtime.lock.json")
    if not isinstance(lock, dict) or not isinstance(lock.get("files"), dict):
        raise KitError("toolkit_missing", "The engine has no runtime.lock.json, so the pinned DPF copy cannot be verified.")
    wanted = {k: v for k, v in lock["files"].items()
              if k.startswith(DPF_PREFIX + "distrho/") or k.startswith(DPF_PREFIX + "utils/symbols/vst3.") or k == DPF_PREFIX + "LICENSE"}
    if not wanted:
        raise KitError("toolkit_missing", "runtime.lock.json lists no DPF files.")
    return wanted


def toolkit_status(engine: str) -> dict:
    try:
        tgt = target()
    except KitError as exc:
        return {"ready": False, "code": exc.code, "message": exc.message}
    compiler = shutil.which(tgt["compiler"])
    if not compiler:
        return {"ready": False, "target": tgt["id"], "code": "toolchain_missing", "message": ERRORS["toolchain_missing"]}
    try:
        files = _dpf_lock(engine)
    except KitError as exc:
        return {"ready": False, "target": tgt["id"], "code": exc.code, "message": exc.message}
    home = runtime_home(engine)
    missing = [k for k in files if not (home / k).is_file()]
    if missing:
        return {"ready": False, "target": tgt["id"], "code": "toolkit_missing", "message": "Restore the studio runtime: %d pinned DPF files are missing." % len(missing)}
    return {"ready": True, "target": tgt["id"], "dpf_commit": DPF_COMMIT, "dpf_files": len(files)}


def _copy_toolkit(engine: str, dest: Path) -> int:
    """Copy each locked DPF file into the build, hashing the bytes that are written."""
    home = runtime_home(engine)
    files = _dpf_lock(engine)
    for key, digest in files.items():
        source = home / key
        try:
            data = source.read_bytes()
        except FileNotFoundError as exc:
            raise KitError("toolkit_missing", "Restore the studio runtime: the pinned DPF copy is incomplete.") from exc
        if hashlib.sha256(data).hexdigest() != digest:
            raise KitError("toolkit_modified", "A DPF file differs from runtime.lock.json, so nothing was compiled.", key.removeprefix(DPF_PREFIX))
        out = dest / key.removeprefix(DPF_PREFIX)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(data)
    return len(files)


def _build_env() -> dict:
    keep = ("PATH", "SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP", "MSYSTEM")
    env = {k: os.environ[k] for k in keep if k in os.environ}
    env["LC_ALL"] = "C"
    return env


def compile_steps(tgt: dict, fname: str) -> list:
    common = ["g++", "-std=c++17", "-O2", "-DNDEBUG", "-ffile-prefix-map=.=kit", "-Isrc", "-Idpf/distrho", "-DDISTRHO_PLUGIN_TARGET_VST3"]
    binary = f"bundle/{fname}.vst3/Contents/{tgt['arch_dir']}/{fname}{tgt['suffix']}"
    if tgt["id"] == "vst3-linux-x86_64":
        pic = ["-fPIC", "-fvisibility=hidden", "-fvisibility-inlines-hidden"]
        return [
            common + pic + ["-c", "dpf/distrho/DistrhoPluginMain.cpp", "-o", "obj/dpf.o"],
            common + pic + ["-c", "src/Plugin.cpp", "-o", "obj/plugin.o"],
            ["g++", "-shared", "-Wl,--no-undefined", "-Wl,-O1,--as-needed,--gc-sections",
             "-Wl,--version-script=dpf/utils/symbols/vst3.version", "obj/plugin.o", "obj/dpf.o", "-ldl", "-lpthread", "-o", binary],
        ]
    return [
        common + ["-c", "dpf/distrho/DistrhoPluginMain.cpp", "-o", "obj/dpf.o"],
        common + ["-c", "src/Plugin.cpp", "-o", "obj/plugin.o"],
        ["g++", "-O2", "-static", "-shared", "obj/plugin.o", "obj/dpf.o", "dpf/utils/symbols/vst3.def",
         "-lole32", "-luuid", "-lwinmm", "-o", binary],
    ]


def _compiler_version() -> str:
    try:
        out = subprocess.run(["g++", "--version"], capture_output=True, text=True, timeout=20, env=_build_env(), stdin=subprocess.DEVNULL)
        return (out.stdout.splitlines() or [""])[0][:120]
    except (OSError, subprocess.SubprocessError):
        return ""


# ---- build and probe -----------------------------------------------------


def _identity_conflict(kit: Path, spec: dict) -> None:
    uid = unique_id(spec["id"])
    for build in _builds(kit):
        other = build.get("spec") or {}
        if other.get("id") == spec["id"]:
            if other.get("name") != spec["name"] or (other.get("parameter") or {}).get("symbol") != spec["parameter"]["symbol"]:
                raise KitError("identity_conflict", f"spec.id {spec['id']} is already '{other.get('name')}' with parameter '{(other.get('parameter') or {}).get('symbol')}'. Keep the name and parameter symbol, or choose a new id.")
        elif build.get("uid") == uid or (other.get("name") and file_name(other) == file_name(spec)):
            raise KitError("identity_conflict", f"spec.id {spec['id']} or spec.name {spec['name']} collides with existing plug-in {other.get('id')}. Choose another id and name.")


def build(args: dict) -> dict:
    kit = kit_root(args.get("kit"))
    engine = str(args.get("engine") or "")
    spec = clean_spec(args.get("spec"))
    _identity_conflict(kit, spec)
    tgt = target()
    if not shutil.which(tgt["compiler"]):
        raise KitError("toolchain_missing", "Install a C++ compiler for this host: MSYS2 UCRT64 g++ on Windows, g++ on Linux.")
    build_id = "b-" + secrets.token_hex(6)
    folder = kit / "builds" / build_id
    (folder / "src").mkdir(parents=True)
    (folder / "obj").mkdir()
    fname = file_name(spec)
    record = {
        "build": build_id, "kit_version": KIT_VERSION, "template": TEMPLATE, "template_sha256": template_sha256(),
        "spec": spec, "uid": unique_id(spec["id"]), "file": fname, "target": tgt["id"], "dpf_commit": DPF_COMMIT,
        "created": _now(), "status": "building",
    }
    for name, text in render_template(spec).items():
        (folder / "src" / name).write_text(text, encoding="utf-8", newline="\n")
    try:
        record["dpf_files"] = _copy_toolkit(engine, folder / "dpf")
    except KitError:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    bundle = folder / "bundle" / (fname + ".vst3")
    binary_dir = bundle / "Contents" / tgt["arch_dir"]
    binary_dir.mkdir(parents=True)
    record["compiler"] = _compiler_version()
    steps = compile_steps(tgt, fname)
    record["argv"] = steps
    log = []
    for step in steps:
        try:
            done = subprocess.run(step, cwd=folder, env=_build_env(), capture_output=True, text=True,
                                  timeout=BUILD_TIMEOUT_S, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            record.update(status="failed", error="build_failed", log_tail="compiler timed out")
            _write_json(folder / "build.json", record)
            raise KitError("build_failed", "The compiler did not finish in time.", build_id)
        log.append((done.stdout + done.stderr).strip())
        if done.returncode != 0:
            record.update(status="failed", error="build_failed", log_tail="\n".join(log)[-1500:])
            _write_json(folder / "build.json", record)
            raise KitError("build_failed", ERRORS["build_failed"], record["log_tail"][-400:])
    shutil.copyfile(folder / "dpf" / "LICENSE", bundle / "Contents" / "DPF-LICENSE.txt")
    binary = binary_dir / (fname + tgt["suffix"])
    record["binary"] = binary.relative_to(folder).as_posix()
    record["sha256"] = _sha256(binary)
    record["bundle_sha256"] = bundle_sha256(bundle)
    record["bytes"] = binary.stat().st_size
    record["log_tail"] = "\n".join(log)[-1500:]
    shutil.rmtree(folder / "obj", ignore_errors=True)
    shutil.rmtree(folder / "dpf", ignore_errors=True)
    record["validation"] = probe(bundle, spec, Path(engine) / "Tools")
    record["status"] = "validated" if record["validation"]["pass"] else "rejected"
    _write_json(folder / "build.json", record)
    return public_build(record)


def public_build(record: dict) -> dict:
    keys = ("build", "status", "spec", "uid", "file", "target", "template", "template_sha256", "dpf_commit",
            "compiler", "sha256", "bundle_sha256", "bytes", "validation", "created", "error", "log_tail")
    return {k: record[k] for k in keys if k in record}


def probe(bundle: Path, spec: dict, tools: Path) -> dict:
    """Load the bundle in a child process so a crash or hang fails the probe, not the studio."""
    argv = [sys.executable, "-I", "-B", str(Path(__file__).resolve()), "--probe", str(bundle), json.dumps(spec), str(tools)]
    try:
        done = subprocess.run(argv, capture_output=True, text=True, timeout=PROBE_TIMEOUT_S, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        return {"pass": False, "checks": {"loads": False}, "error": "probe timed out"}
    lines = [line for line in done.stdout.splitlines() if line.startswith("{")]
    if done.returncode not in (0, 1) or not lines:
        return {"pass": False, "checks": {"loads": False}, "error": "probe process failed (exit %d)" % done.returncode}
    return json.loads(lines[-1])


def _probe_main(bundle: str, spec_json: str, tools: str) -> int:
    sys.path.insert(0, tools)  # the engine's plug-in host
    import numpy as np
    from plugin_host import load_plugin

    spec = json.loads(spec_json)
    param = spec["parameter"]
    checks: dict = {}
    result = {"pass": False, "checks": checks}
    try:
        plugin = load_plugin(bundle)
    except Exception as exc:
        checks["loads"] = False
        result["error"] = type(exc).__name__
        print(json.dumps(result))
        return 1
    checks["loads"] = True
    checks["is_effect"] = bool(getattr(plugin, "is_effect", False)) and not bool(getattr(plugin, "is_instrument", False))
    checks["name"] = plugin.name == spec["name"]
    checks["parameters"] = sorted(plugin.parameters) == [param["symbol"]]
    checks["latency_samples"] = int(getattr(plugin, "reported_latency_samples", 0) or 0)
    result["reported"] = {"name": plugin.name, "parameters": sorted(plugin.parameters)}
    if not checks["parameters"]:
        print(json.dumps(result))
        return 1
    rng = np.random.default_rng(20261220)
    x = (rng.uniform(-0.5, 0.5, size=(2, 24000))).astype(np.float32)
    worst = 0.0
    finite = True
    values = sorted({param["min"], param["default"], param["max"], min(max(0.5, param["min"]), param["max"])})
    for value in values:
        setattr(plugin, param["symbol"], value)
        for block in (64, 512, 8192):
            y = plugin.process(x, 48000, buffer_size=block, reset=True)
            finite = finite and bool(np.isfinite(y).all())
            worst = max(worst, float(np.max(np.abs(y.astype(np.float64) - value * x.astype(np.float64)))))
    setattr(plugin, param["symbol"], param["default"])
    silence = plugin.process(np.zeros((2, 4800), np.float32), 48000, buffer_size=512, reset=True)
    checks["finite"] = finite
    checks["silence_in_silence_out"] = bool(np.max(np.abs(silence)) == 0.0)
    checks["gain_values"] = values
    checks["bit_exact"] = worst == 0.0
    checks["max_error_dbfs"] = round(20 * math.log10(worst), 2) if worst > 0 else None
    checks["default"] = abs(float(getattr(plugin, param["symbol"])) - param["default"]) <= 1e-4 * max(1.0, param["max"])
    ok = (checks["is_effect"] and checks["name"] and checks["parameters"] and checks["latency_samples"] == 0
          and finite and checks["silence_in_silence_out"] and worst <= 1e-6 and checks["default"])
    result["pass"] = bool(ok)
    print(json.dumps(result))
    return 0 if ok else 1


# ---- staging requests and operator approval ------------------------------


def _load_build(kit: Path, build_id) -> dict:
    if not isinstance(build_id, str) or not BUILD_RE.match(build_id):
        raise KitError("unknown_build", "build must be an id like b-0123456789ab from plugin_build.")
    record = _read_json(kit / "builds" / build_id / "build.json")
    if not isinstance(record, dict):
        raise KitError("unknown_build", "No build with that id exists.")
    return record


def request_staging(args: dict) -> dict:
    kit = kit_root(args.get("kit"))
    song_id = args.get("song_id")
    if not isinstance(song_id, str) or not SONG_ID_RE.match(song_id):
        raise KitError("invalid_route", "songId is required.")
    record = _load_build(kit, args.get("build"))
    if record.get("status") != "validated":
        raise KitError("validation_failed", "Only a build that passed the probe can be staged.", record.get("status", ""))
    binary = kit / "builds" / record["build"] / record["binary"]
    if _sha256(binary) != record["sha256"] or bundle_sha256(kit / "builds" / record["build"] / "bundle" / (record["file"] + ".vst3")) != record["bundle_sha256"]:
        raise KitError("plugin_changed", "The build output changed after validation. Build again.")
    request_id = "rq-" + secrets.token_hex(6)
    request = {
        "request": request_id, "status": "pending_operator", "song_id": song_id, "song_dir": str(args.get("song") or ""),
        "plugin": record["spec"]["id"], "name": record["spec"]["name"], "parameter": record["spec"]["parameter"],
        "build": record["build"], "sha256": record["sha256"], "bundle_sha256": record["bundle_sha256"], "target": record["target"],
        "session": str(args.get("session") or ""), "created": _now(),
    }
    _write_json(kit / "requests" / (request_id + ".json"), request)
    return {**_public_request(request), "operator_action": operator_hint(request_id)}


def operator_hint(request_id: str) -> str:
    return ("Ask the operator to review and approve in a terminal, from the pawmusic connector folder, with the Python "
            "interpreter Studio runs for the engine (Python 3.11 or newer), not whatever bare python is on PATH. "
            "studio_action get.config returns it as \"python\": the \"python\" value of config.json in the Studio data folder "
            "when set, otherwise the engine folder's Windows venv interpreter .venv/Scripts/python.exe. "
            "Command: <engine python> miniapp/node/plugin_kit.py approve "
            "--studio-data <Studio data folder> --request %s --confirm TRUST. "
            "Approval stages this exact build for this song only; the agent cannot approve. "
            "Then call plugin_status to see the approval." % request_id)


def _public_request(request: dict) -> dict:
    keys = ("request", "status", "song_id", "plugin", "name", "parameter", "build", "sha256", "bundle_sha256", "target", "created", "decided")
    return {k: request[k] for k in keys if k in request}


def _load_request(kit: Path, request_id) -> tuple:
    if not isinstance(request_id, str) or not REQUEST_RE.match(request_id):
        raise KitError("unknown_request", "request must be an id like rq-0123456789ab.")
    path = kit / "requests" / (request_id + ".json")
    request = _read_json(path)
    if not isinstance(request, dict):
        raise KitError("unknown_request", "No staging request with that id exists.")
    return path, request


def staged_dir(kit: Path, song_id: str, plugin: str, sha: str) -> Path:
    return kit / "staged" / song_id / plugin / sha[:16]


def approve(kit: Path, request_id: str) -> dict:
    """Operator only: copy the exact validated bytes into the song's staging folder and record the approval."""
    path, request = _load_request(kit, request_id)
    if request.get("status") != "pending_operator":
        raise KitError("unknown_request", "That request is already %s." % request.get("status"))
    record = _load_build(kit, request["build"])
    if record.get("status") != "validated" or record.get("sha256") != request["sha256"]:
        raise KitError("validation_failed", "The build no longer matches the request.")
    source = kit / "builds" / record["build"] / "bundle" / (record["file"] + ".vst3")
    if _sha256(kit / "builds" / record["build"] / record["binary"]) != request["sha256"] or bundle_sha256(source) != record["bundle_sha256"]:
        raise KitError("plugin_changed", "The build output changed after the request.")
    dest = staged_dir(kit, request["song_id"], request["plugin"], request["sha256"])
    if dest.exists():
        shutil.rmtree(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source, dest / source.name)
    binary = dest / Path(record["binary"]).relative_to("bundle")
    if _sha256(binary) != request["sha256"] or bundle_sha256(dest / source.name) != record["bundle_sha256"]:
        shutil.rmtree(dest)
        raise KitError("plugin_changed", "The staged copy does not match the approved SHA-256.")
    approvals = [a for a in _approvals(kit) if not (a.get("song_id") == request["song_id"] and a.get("plugin") == request["plugin"] and a.get("sha256") == request["sha256"])]
    entry = {
        "request": request_id, "song_id": request["song_id"], "plugin": request["plugin"], "name": request["name"],
        "parameter": request["parameter"], "build": request["build"], "sha256": request["sha256"],
        "bundle": str(dest / source.name), "bundle_sha256": record["bundle_sha256"],
        "path": str(binary if sys.platform == "win32" else dest / source.name), "binary": str(binary),
        "approved": _now(), "by": "operator-cli", "revoked": None,
    }
    approvals.append(entry)
    _write_json(kit / "approvals.json", {"version": 1, "approvals": approvals})
    request.update(status="approved", decided=_now())
    _write_json(path, request)
    return entry


def deny(kit: Path, request_id: str) -> dict:
    path, request = _load_request(kit, request_id)
    if request.get("status") != "pending_operator":
        raise KitError("unknown_request", "That request is already %s." % request.get("status"))
    request.update(status="denied", decided=_now())
    _write_json(path, request)
    return _public_request(request)


def active_approval(kit: Path, song_id: str, plugin: str, build_id=None) -> dict:
    matches = [a for a in _approvals(kit) if a.get("song_id") == song_id and a.get("plugin") == plugin and not a.get("revoked")
               and (build_id is None or a.get("build") == build_id)]
    if not matches:
        raise KitError("not_approved", f"The operator has not approved plug-in {plugin} for song {song_id}. Call plugin_request_staging and ask the operator to approve it.")
    approval = matches[-1]
    expected = staged_dir(kit, song_id, plugin, approval["sha256"]).resolve()
    path = Path(approval["path"]).resolve()
    binary = Path(approval.get("binary") or approval["path"]).resolve()
    if (not binary.is_file() or not path.is_relative_to(expected) or not binary.is_relative_to(path if path.is_dir() else path.parent)
            or _sha256(binary) != approval["sha256"]
            or bundle_sha256(Path(approval["bundle"])) != approval["bundle_sha256"]):
        raise KitError("plugin_changed", f"The staged binary of {plugin} no longer matches the approved SHA-256. Ask the operator to approve a fresh build.")
    return approval


def status(args: dict) -> dict:
    kit = kit_root(args.get("kit"))
    song_id = args.get("song_id")
    requests = []
    folder = kit / "requests"
    if folder.is_dir():
        for entry in sorted(folder.glob("rq-*.json")):
            data = _read_json(entry)
            if isinstance(data, dict) and (not song_id or data.get("song_id") == song_id):
                requests.append(_public_request(data))
    approvals = [{k: a.get(k) for k in ("song_id", "plugin", "name", "parameter", "build", "sha256", "bundle_sha256", "approved", "revoked", "request")}
                 for a in _approvals(kit) if not song_id or a.get("song_id") == song_id]
    return {"builds": [public_build(b) for b in _builds(kit)], "requests": requests, "approvals": approvals}


# ---- song routing --------------------------------------------------------


def stage_for(kit: Path, song_id: str, plugin, build_id, params) -> dict:
    if not isinstance(plugin, str) or not ID_RE.match(plugin):
        raise KitError("invalid_route", "plugin must be the spec id of an approved kit plug-in.")
    if build_id is not None and (not isinstance(build_id, str) or not BUILD_RE.match(build_id)):
        raise KitError("invalid_route", "build must be an id like b-0123456789ab.")
    approval = active_approval(kit, song_id, plugin, build_id)
    param = approval["parameter"]
    if params is None:
        params = {}
    if not isinstance(params, dict):
        raise KitError("invalid_route", f"params must be an object with the single key {param['symbol']}.")
    unknown = sorted(set(params) - {param["symbol"]})
    if unknown:
        raise KitError("invalid_route", f"params.{unknown[0]} is not a parameter of {plugin}. Allowed: {param['symbol']}.")
    value = params.get(param["symbol"], param["default"])
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)) or not param["min"] <= float(value) <= param["max"]:
        raise KitError("invalid_route", f"params.{param['symbol']} must be a number between {param['min']:g} and {param['max']:g}.")
    return {"fx": STAGE_FX, "plugin": plugin, "build": approval["build"], "sha256": approval["sha256"],
            "vst_path": approval["path"], "params": {param["symbol"]: float(value)}}


def check_stage(kit_arg, song_id, stage: dict) -> dict:
    """Re-resolve a stored stage from its approval. A path the approval does not name is refused."""
    if kit_arg is None or not isinstance(song_id, str):
        raise KitError("not_approved", "This client cannot verify kit plug-ins; reopen the song in Studio or the MCP connector.")
    kit = kit_root(kit_arg)
    unknown = sorted(set(stage) - {"fx", "plugin", "build", "sha256", "vst_path", "params", "bypass"})
    if unknown:
        raise KitError("invalid_route", f"Kit plug-in stages have no field {unknown[0]}.")
    clean = stage_for(kit, song_id, stage.get("plugin"), stage.get("build"), stage.get("params"))
    for key in ("sha256", "vst_path"):
        if key in stage and stage[key] != clean[key]:
            raise KitError("not_approved", f"The stage's {key} is not the approved one for {clean['plugin']}.")
    if "bypass" in stage:
        if not isinstance(stage["bypass"], bool):
            raise KitError("invalid_route", "Effect bypass must be true or false.")
        clean["bypass"] = stage["bypass"]
    return clean


def render_trust(kit_arg, song_id, song: dict) -> list:
    """The staging folders this song's approved kit stages need, verified now. Raises on any unapproved stage."""
    stages = [st for track in (song.get("tracks") or {}).values() for st in (track.get("fx") or [])
              if isinstance(st, dict) and st.get("fx") == STAGE_FX]
    if not stages:
        return []
    dirs = []
    for stage in stages:
        clean = check_stage(kit_arg, song_id, stage)
        folder = str(Path(clean["vst_path"]).parent)
        if folder not in dirs:
            dirs.append(folder)
    return dirs


def _receipt_path(kit: Path, song_id: str, receipt: str) -> Path:
    return kit / "receipts" / song_id / (receipt + ".json")


def new_receipt(kit: Path, song_id: str, data: dict) -> dict:
    receipt = "rc-" + secrets.token_hex(8)
    entry = {"receipt": receipt, "song_id": song_id, "created": _now(), "rolled_back": None, **data}
    _write_json(_receipt_path(kit, song_id, receipt), entry)
    return entry


def load_receipt(kit: Path, song_id: str, receipt) -> tuple:
    if not isinstance(receipt, str) or not RECEIPT_RE.match(receipt):
        raise KitError("unknown_receipt", "receipt must be an id like rc-0123456789abcdef from plugin_route.")
    path = _receipt_path(kit, song_id, receipt)
    entry = _read_json(path)
    if not isinstance(entry, dict):
        raise KitError("unknown_receipt", "No edit receipt with that id exists for this song.")
    return path, entry


def mark_rolled_back(path: Path, entry: dict, by: str) -> None:
    entry["rolled_back"] = {"at": _now(), "by": by}
    _write_json(path, entry)


def unstage(kit: Path, song_id: str, plugin: str, song: dict) -> dict:
    users = sorted(tid for tid, track in (song.get("tracks") or {}).items()
                   for st in (track.get("fx") or []) if isinstance(st, dict) and st.get("fx") == STAGE_FX and st.get("plugin") == plugin)
    if users:
        raise KitError("in_use", f"Tracks {', '.join(users)} still use {plugin}. Roll back or remove those stages first.")
    approvals = _approvals(kit)
    revoked = []
    for entry in approvals:
        if entry.get("song_id") == song_id and entry.get("plugin") == plugin and not entry.get("revoked"):
            entry["revoked"] = _now()
            revoked.append(entry["sha256"])
    if not revoked:
        raise KitError("not_approved", f"Plug-in {plugin} is not staged for song {song_id}.")
    _write_json(kit / "approvals.json", {"version": 1, "approvals": approvals})
    folder = kit / "staged" / song_id / plugin
    if folder.is_dir():
        shutil.rmtree(folder)
    return {"plugin": plugin, "song_id": song_id, "revoked": revoked, "removed": True}


# ---- helper commands -----------------------------------------------------


class _Helper:
    """The helper's globals, looked up when used, so the helper can register commands before defining all of them."""

    def __init__(self, names: dict):
        self._names = names

    def __getattr__(self, name: str):
        return self._names[name]


def commands(names: dict) -> dict:
    """Bridge commands for pawmusic_helper, given its globals(); song edits go through the engine's project module."""
    h = _Helper(names)

    def wrap(fn):
        def run(args: dict):
            try:
                return fn(args or {})
            except KitError as exc:
                raise h.BridgeError(exc.code, exc.message, h._redact(exc.detail)[:400]) from exc
        return run

    def song_context(args: dict) -> tuple:
        project, _ = h._engine(args.get("engine") or "")
        root = h._song(project, args.get("song") or "")
        song_id = args.get("song_id")
        if not isinstance(song_id, str) or not SONG_ID_RE.match(song_id):
            raise KitError("invalid_route", "songId is required.")
        return project, root, song_id

    def cmd_contract(args):
        return contract(str(args.get("engine") or ""))

    def cmd_build(args):
        return build(args)

    def cmd_request(args):
        _, root, song_id = song_context(args)
        return request_staging({**args, "song": str(root), "song_id": song_id})

    def cmd_status(args):
        return status(args)

    def cmd_route(args):
        kit = kit_root(args.get("kit"))
        project, root, song_id = song_context(args)
        track_id = h._safe(args.get("track") or "", "track")
        song = project.load_song(root)
        track = h._get_track(project, song, track_id)
        stage = stage_for(kit, song_id, args.get("plugin"), args.get("build"), args.get("params"))
        if not isinstance(track.get("fx") or [], list):
            raise KitError("invalid_route", f"Track {track_id} uses the named chain {track.get('fx')!r}. Replace it with explicit stages before adding a kit plug-in.")
        before = list(track.get("fx") or [])
        host_check({**track, "fx": before + [stage]}, args.get("kit"), song_id)
        updated = project.update_track(root, track_id, fx=before + [stage])
        after = project.get_track(project.load_song(root), track_id).get("fx") or []
        entry = new_receipt(kit, song_id, {"kind": "route", "session": str(args.get("session") or ""), "track": track_id,
                                           "plugin": stage["plugin"], "sha256": stage["sha256"], "before_fx": before, "after_fx": after})
        return {"receipt": entry["receipt"], "session": entry["session"], "track": updated, "stage_index": len(before), "before": {"fx": before}}

    def cmd_rollback(args):
        kit = kit_root(args.get("kit"))
        project, root, song_id = song_context(args)
        path, entry = load_receipt(kit, song_id, args.get("receipt"))
        if entry.get("rolled_back"):
            raise KitError("already_rolled_back", "That edit was already rolled back.")
        song = project.load_song(root)
        track = h._get_track(project, song, entry["track"])
        current = track.get("fx") or []
        if current != entry["after_fx"]:
            raise KitError("stale_receipt", f"Track {entry['track']} changed after receipt {entry['receipt']}; nothing was rolled back. Read the track and edit its effects directly.")
        lanes = (track.get("automation") or {}).get("fx") or []
        if any(isinstance(lane, dict) and lane.get("stage", -1) >= len(entry["before_fx"]) for lane in lanes):
            raise KitError("stale_receipt", f"Track {entry['track']} has automation on the routed stage; nothing was rolled back.")
        updated = project.update_track(root, entry["track"], fx=entry["before_fx"])
        mark_rolled_back(path, entry, str(args.get("session") or ""))
        undo = new_receipt(kit, song_id, {"kind": "rollback", "session": str(args.get("session") or ""), "track": entry["track"],
                                          "reverts": entry["receipt"], "before_fx": current, "after_fx": entry["before_fx"]})
        return {"receipt": undo["receipt"], "reverted": entry["receipt"], "session": undo["session"], "track_id": entry["track"], "track": updated, "before": {"fx": current}}

    def cmd_unstage(args):
        kit = kit_root(args.get("kit"))
        project, root, song_id = song_context(args)
        plugin = args.get("plugin")
        if not isinstance(plugin, str) or not ID_RE.match(plugin):
            raise KitError("invalid_route", "plugin must be the spec id of a staged kit plug-in.")
        return unstage(kit, song_id, plugin, project.load_song(root))

    return {name: wrap(fn) for name, fn in {
        "kit_contract": cmd_contract, "kit_build": cmd_build, "kit_request": cmd_request, "kit_status": cmd_status,
        "kit_route": cmd_route, "kit_rollback": cmd_rollback, "kit_unstage": cmd_unstage,
    }.items()}


def host_check(track: dict, kit_arg, song_id: str) -> None:
    """Ask the engine's own render dependency check whether it can load this approved bundle, before writing."""
    import daw

    check = getattr(daw, "_raw_dependencies", None)
    if check is None:
        return
    key = "PAWMUSIC_TRUSTED_PLUGIN_DIRS"
    saved = os.environ.get(key)
    folders = render_trust(kit_arg, song_id, {"tracks": {"track": track}})
    os.environ[key] = json.dumps(json.loads(saved or "[]") + folders)
    try:
        check(track)
    except Exception as exc:
        raise KitError("host_unsupported", ERRORS["host_unsupported"], f"{type(exc).__name__}: {exc}") from exc
    finally:
        if saved is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = saved


def check_chain(names: dict, args: dict, track: dict) -> None:
    """Generic chain edits that add kit stages pass the same host check as plugin_route, before anything is written."""
    if not any(isinstance(st, dict) and st.get("fx") == STAGE_FX for st in (track.get("fx") or [])):
        return
    try:
        host_check(track, args.get("kit"), args.get("song_id"))
    except KitError as exc:
        raise _Helper(names).BridgeError(exc.code, exc.message) from exc


def fx_stage(names: dict, args: dict):
    """A verifier for helper._fx_stages: kit stages are re-resolved from the operator approval."""
    h = _Helper(names)
    def check(stage: dict) -> dict:
        try:
            return check_stage(args.get("kit"), args.get("song_id"), stage)
        except KitError as exc:
            raise h.BridgeError(exc.code, exc.message) from exc
    return check


def trust_render(names: dict, args: dict, song: dict) -> None:
    """Add only the verified staging folders of this song's approved kit stages to this job's trusted folders."""
    h = _Helper(names)
    try:
        extra = render_trust(args.get("kit"), args.get("song_id"), song)
    except KitError as exc:
        raise h.BridgeError(exc.code, exc.message) from exc
    if extra:
        current = json.loads(os.environ.get("PAWMUSIC_TRUSTED_PLUGIN_DIRS", "[]"))
        os.environ["PAWMUSIC_TRUSTED_PLUGIN_DIRS"] = json.dumps(list(current) + extra)


# ---- contract ------------------------------------------------------------


def contract(engine: str = "") -> dict:
    return {
        "kit_version": KIT_VERSION,
        "purpose": "Create a NEW named native stereo gain effect (VST3) from the vetted gain-v1 template, validate it in isolation, and route it into a song after operator approval.",
        "template": {"id": TEMPLATE, "sha256": template_sha256(), "dsp": "out = in * <parameter> per channel; stereo in, stereo out; no latency, state, UI or MIDI",
                     "framework": {"name": "DPF", "commit": DPF_COMMIT, "licence": "ISC", "source": "engine runtime, verified against runtime.lock.json"}},
        "spec_schema": {
            "type": "object", "additionalProperties": False, "required": ["id", "name", "parameter"],
            "properties": {
                "id": {"type": "string", "pattern": ID_RE.pattern, "minLength": 3, "maxLength": 32, "description": "Stable identity. The VST3 class id is derived from it, so keep it for later builds."},
                "name": {"type": "string", "pattern": NAME_RE.pattern, "minLength": 2, "maxLength": 32, "description": "Display name the host shows; the bundle file is the name without spaces."},
                "parameter": {"type": "object", "additionalProperties": False, "required": ["symbol"], "properties": {
                    "symbol": {"type": "string", "pattern": SYMBOL_RE.pattern, "maxLength": 24, "description": "Stable parameter key used in params."},
                    "min": {"type": "number", "minimum": 0, "maximum": GAIN_LIMIT, "default": 0},
                    "max": {"type": "number", "minimum": 0, "maximum": GAIN_LIMIT, "default": 2},
                    "default": {"type": "number", "minimum": 0, "maximum": GAIN_LIMIT, "default": 1}}},
            },
        },
        "example": {"id": "half-gain", "name": "Half Gain", "parameter": {"symbol": "gain", "min": 0, "max": 2, "default": 0.5}},
        "toolchain": toolkit_status(engine) if engine else {"ready": False, "message": "Configure the engine in Studio Settings."},
        "targets": {
            "vst3-linux-x86_64": "g++ with the pinned DPF copy; built and probed on Linux x86_64.",
            "vst3-win-x86_64": "MSYS2 UCRT64 g++ (the same toolchain as instruments.build), static link with vst3.def; argv defined, not yet proven on Windows by this kit.",
            "macos": "unsupported: needs an AU/VST3 build on macOS.",
        },
        "steps": [
            {"tool": "plugin_kit_contract", "does": "Read this contract and check toolchain.ready."},
            {"tool": "plugin_build", "does": "Generate, compile and probe in an isolated build folder. Returns build id, sha256 and validation checks."},
            {"tool": "plugin_request_staging", "does": "Ask to stage one validated build for one song. Returns a request id the operator approves. The probe in plugin_build already loaded the bundle in an isolated child process; approval gates staging into the song, routing, chain edits and renders that use it."},
            {"tool": "(operator)", "does": "The operator runs plugin_kit.py approve in a terminal. The agent cannot approve."},
            {"tool": "plugin_status", "does": "See builds, pending requests and approvals."},
            {"tool": "plugin_route", "does": "Append the approved plug-in to a track's effect chain. Returns an edit receipt."},
            {"tool": "studio_render", "does": "Start a render and get its job id. The render job verifies every kit stage's approval and SHA-256 again."},
            {"tool": "studio_jobs", "does": "Poll until that job id is no longer running. status done is not success: success is status done with verdict.ok true. Otherwise report the job error or the verdict (partial, silent, track_errors) to the user as it is. Do not claim success, and do not roll back on your own."},
            {"tool": "plugin_rollback", "does": "Only when the user asks: undo exactly one route by receipt. Refused when the track changed since."},
            {"tool": "plugin_unstage", "does": "Revoke and delete the staged binary once no track uses it."},
        ],
        "gates": ["spec schema", "identity (id, name, VST3 uid) uniqueness", "pinned DPF hashes", "fixed compiler argv",
                  "isolated probe: loads as effect, declared name and parameter, zero latency, finite, silence, gain error <= -120 dBFS at 64/512/8192 blocks",
                  "operator approval of the exact SHA-256 per song", "re-check of approval and SHA-256 at route, chain edit and render"],
        "errors": ERRORS,
        "not_offered": ["arbitrary C++ or build flags", "file paths in specs or routes", "instruments, MIDI effects or other templates", "global or system install", "approving its own requests"],
    }


# ---- operator command line ----------------------------------------------


def _operator(argv: list) -> int:
    parser = argparse.ArgumentParser(prog="plugin_kit.py", description="Operator review of pawmusic plug-in kit staging requests.")
    parser.add_argument("action", choices=["list", "approve", "deny"])
    parser.add_argument("--studio-data", required=True, help="The Studio data folder (the one with config.json).")
    parser.add_argument("--request")
    parser.add_argument("--confirm", default="")
    ns = parser.parse_args(argv)
    kit = Path(ns.studio_data).resolve() / "plugin-kit"
    try:
        if ns.action == "list":
            print(json.dumps(status({"kit": str(kit)})["requests"], indent=2))
            return 0
        if ns.action == "deny":
            print(json.dumps(deny(kit, ns.request), indent=2))
            return 0
        _, request = _load_request(kit, ns.request)
        if ns.confirm != "TRUST":
            print("Review this native plug-in, then repeat with --confirm TRUST to load it in song %s:" % request.get("song_id"))
            print(json.dumps(_public_request(request), indent=2))
            return 2
        entry = approve(kit, ns.request)
        print(json.dumps({k: entry[k] for k in ("song_id", "plugin", "name", "build", "sha256", "approved")}, indent=2))
        return 0
    except KitError as exc:
        print("%s: %s" % (exc.code, exc.message), file=sys.stderr)
        return 1


if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] == "--probe":
        raise SystemExit(_probe_main(sys.argv[2], sys.argv[3], sys.argv[4]))
    raise SystemExit(_operator(sys.argv[1:]))
