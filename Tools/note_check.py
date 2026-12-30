"""Check a part's notes against a recording of it.

A transcriber (Spotify Basic Pitch, Apache-2.0) listens to the recording, our own
signal check asks whether each note with its partials starts there, and a small
forest trained on made-up songs with known notes weighs the two. Every note comes
back supported, contradicted or open, with notes that seem to be missing. Nothing
is changed here and nothing leaves the computer: the runtime and the model are
downloaded once, from pinned addresses with checked SHA-256, after someone
confirms the size.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import math
import os
import platform
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any

import numpy as np
from scipy import linalg, ndimage, optimize, signal

import layout
from words import _fetch

RATE = 22050
FPS = 100
_HOP = 220
_ORT = "1.32.0"
_WHEEL = "https://files.pythonhosted.org/packages/"
RUNTIMES = {
    "win-x64": {"url": _WHEEL + "a9/3e/27039badc39a1b01628b6b40b1ff1bf4a886e6dfb2f311c483606b7c86f7/onnxruntime-1.32.0-cp312-cp312-win_amd64.whl",
                "bytes": 16698767, "sha256": "efe7456952c243a05a53d5b8732953625144642c2f3989094277f6217f0c0c40"},
    "linux-x64": {"url": _WHEEL + "a3/81/55845186c20cba59f614991f4065dea148e48eeb9749893768c85ce64327/onnxruntime-1.32.0-cp312-cp312-manylinux_2_28_x86_64.whl",
                  "bytes": 27780211, "sha256": "99e1074c4b2197accd5073052a465361be17b89c093b8ffb6e6bd8f986c52df8"},
}
MODEL = {"url": "https://raw.githubusercontent.com/spotify/basic-pitch/fa5997af0a8210982619003269994a1be25eddf3/basic_pitch/saved_models/icassp_2022/nmp.onnx",
         "bytes": 230444, "sha256": "2c3c1d144bfa61ad236e92e169c13535c880469a12a047d4e73451f2c059a0ec"}
FOREST = Path(__file__).with_name("note_check_model.npz")
# Lowest and highest MIDI note each instrument is looked for in.
INSTRUMENTS = {"guitar": (40, 88), "bass": (23, 67), "keys": (28, 100), "melody": (40, 96)}
# How sure a note that seems to be missing must be. Most false ones are a held note heard again, so
# parts that play one note at a time get none inside a note of the same pitch.
_ADD_FLOOR = {"guitar": 0.9, "bass": 0.95, "keys": 0.95, "melody": 0.95}
_ONE_LINE = ("bass", "melody")
_PITCHES = np.arange(21, 109)


class Missing(ValueError):
    """The runtime or model is not downloaded yet."""


def home() -> Path:
    return Path(os.environ.get("PAWMUSIC_NOTECHECK_HOME") or layout.D / "notecheck")


def platform_key() -> str | None:
    if platform.machine().lower() not in ("x86_64", "amd64") or sys.version_info[:2] != (3, 12):
        return None
    if sys.platform == "win32":
        return "win-x64"
    return "linux-x64" if sys.platform.startswith("linux") else None


def _runtime_dir() -> Path:
    return home() / f"onnxruntime-{_ORT}"


def _model_path() -> Path:
    return home() / "basic-pitch.onnx"


def _model_bytes() -> bytes:
    path = _model_path()
    if path.is_file() and not path.is_symlink() and path.stat().st_size == MODEL["bytes"]:
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() == MODEL["sha256"]:
            return data
    raise Missing("Basic Pitch differs from its pin. Move the local ONNX file aside and reinstall Note Check.")


def _have_runtime() -> bool:
    return (_runtime_dir() / "onnxruntime").is_dir() or importlib.util.find_spec("onnxruntime") is not None


def status() -> dict[str, Any]:
    key = platform_key()
    need = 0 if _have_runtime() or key is None else RUNTIMES[key]["bytes"]
    meta = _forest_meta()
    if _model_path().is_file():
        _model_bytes()
    else:
        need += MODEL["bytes"]
    supported = (key is not None or _have_runtime()) and bool(meta)
    return {"supported": supported, "installed": supported and need == 0, "to_download": need if meta else 0,
            "transcriber": "Basic Pitch 0.4 (Apache-2.0), run by ONNX Runtime (MIT)", "instruments": list(INSTRUMENTS),
            "measured": meta.get("measured", {}), "measured_on": meta.get("measured_on", "")}


def _unpack(wheel: Path, target: Path) -> None:
    with tempfile.TemporaryDirectory(dir=target.parent) as folder:
        out = Path(folder) / "site"
        with zipfile.ZipFile(wheel) as archive:
            for member in archive.infolist():
                parts = member.filename.split("/")
                if member.is_dir() or parts[0] != "onnxruntime" or ".." in parts:
                    continue
                path = out.joinpath(*parts)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(archive.read(member))
        os.replace(out, target)


def download(confirm_bytes: Any) -> dict[str, Any]:
    """Fetch what is still missing. `confirm_bytes` is the size the person saw."""
    if not FOREST.is_file():
        raise Missing("The Note Check forest is missing. Restore the matching pawmusic checkout first.")
    now = status()
    if not now["supported"]:
        raise ValueError("Checking notes runs on 64-bit Windows and Linux with Python 3.12.")
    if now["to_download"] and confirm_bytes != now["to_download"]:
        raise ValueError(f"Confirm the download of {now['to_download']} bytes ({now['to_download'] / 1e6:.1f} MB) to go on.")
    if not _have_runtime():
        spec = RUNTIMES[platform_key()]
        wheel = home() / spec["url"].rsplit("/", 1)[-1]
        _fetch(spec["url"], spec["bytes"], spec["sha256"], wheel)
        _unpack(wheel, _runtime_dir())
        wheel.unlink()
    if not _model_path().is_file():
        _fetch(MODEL["url"], MODEL["bytes"], MODEL["sha256"], _model_path())
    return status()


# ---- transcriber --------------------------------------------------------------

def basic_pitch(audio: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Onset and held-note activations of mono audio at RATE, FPS rows a second, MIDI 21-108."""
    if not _model_path().is_file() or not _have_runtime():
        raise Missing("Download the note checker first.")
    model_data = _model_bytes()
    if (_runtime_dir() / "onnxruntime").is_dir() and str(_runtime_dir()) not in sys.path:
        sys.path.insert(0, str(_runtime_dir()))
    import onnxruntime

    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = max(1, min(8, (os.cpu_count() or 2) // 2))
    options.log_severity_level = 3
    session = onnxruntime.InferenceSession(model_data, options, providers=["CPUExecutionProvider"])
    # The windows, overlap and frame times are those of basic-pitch's own inference.
    hop, window, overlap, trim = 256, RATE * 2 - 256, 30 * 256, 15
    padded = np.concatenate([np.zeros(overlap // 2, np.float32), np.asarray(audio, np.float32)])
    pieces = [np.pad(padded[i:i + window], (0, max(0, window - len(padded[i:i + window])))) for i in range(0, len(padded), window - overlap)]
    name = session.get_inputs()[0].name
    onsets, frames = [], []
    for i in range(0, len(pieces), 16):
        batch = np.stack(pieces[i:i + 16])[..., None].astype(np.float32)
        onset, frame = session.run(["StatefulPartitionedCall:2", "StatefulPartitionedCall:1"], {name: batch})
        onsets.append(onset[:, trim:-trim].reshape(-1, 88))
        frames.append(frame[:, trim:-trim].reshape(-1, 88))
    count = len(audio) * (RATE // hop) // RATE
    onset, frame = np.concatenate(onsets)[:count], np.concatenate(frames)[:count]
    index = np.arange(len(onset))
    times = index * hop / RATE - (index // 172) * ((hop / RATE) * (172 - window / hop) + 0.0018)
    grid = np.arange(int(len(audio) / RATE * FPS) + 1) / FPS
    return tuple(np.stack([np.interp(grid, times, roll[:, k]) for k in range(88)], 1).astype(np.float32) for roll in (onset, frame))


# ---- signal check -------------------------------------------------------------

def _spectrum(x: np.ndarray, size: int, window: int) -> np.ndarray:
    w = np.zeros(size, np.float32)
    w[(size - window) // 2:(size + window) // 2] = signal.windows.hann(window, sym=False)
    padded = np.pad(x, size // 2)
    frames = np.lib.stride_tricks.sliding_window_view(padded, size)[::_HOP]
    return np.concatenate([np.abs(np.fft.rfft(frames[i:i + 512] * w, axis=1)) for i in range(0, len(frames), 512)]).T.astype(np.float32)


def _hz(pitch: float) -> float:
    return 440.0 * 2 ** ((pitch - 69) / 12)


class Signal:
    """Which fundamentals explain each moment (non-negative least squares over
    harmonic combs), and what rises in a note's partials where it should start."""

    def __init__(self, audio: np.ndarray):
        size, top = 4096, 5200.0
        spectrum = _spectrum(audio, size, size)
        bins = int(top / RATE * size)
        freqs = np.arange(bins) * RATE / size
        combs = []
        for pitch in _PITCHES:
            comb = np.zeros(bins)
            for h in range(1, 17):
                if h * _hz(pitch) > top:
                    break
                comb += h ** -0.8 * np.exp(-0.5 * ((freqs - h * _hz(pitch)) / (RATE / size * 1.1)) ** 2)
            combs.append(comb / max(np.linalg.norm(comb), 1e-9))
        for centre in np.linspace(0, bins, 9):
            floor = np.exp(-0.5 * ((np.arange(bins) - centre) / (bins / 14)) ** 2)
            combs.append(floor / np.linalg.norm(floor))
        basis = np.array(combs).T
        values = spectrum[:bins].astype(np.float64)
        values /= (ndimage.uniform_filter1d(values, 81, axis=0) + values.max() * 1e-3 + 1e-12) ** 0.4
        lower = np.linalg.cholesky(basis.T @ basis + 1e-6 * np.eye(basis.shape[1]))
        targets = linalg.solve_triangular(lower, basis.T @ values, lower=True)
        self.share_of = np.zeros((len(_PITCHES), values.shape[1]), np.float32)
        for j in range(values.shape[1]):
            if targets[:, j].any():
                self.share_of[:, j] = optimize.nnls(lower.T, targets[:, j], maxiter=1000)[0][:len(_PITCHES)]
        self.total = self.share_of.sum(0)
        self.scale = float(np.percentile(self.total, 90)) + 1e-9
        self.fine = _spectrum(audio, size, 1536)

    def _span(self, t0: float, t1: float) -> slice:
        i = max(0, int(round(t0 * RATE / _HOP)))
        return slice(i, max(i + 1, int(round(t1 * RATE / _HOP))))

    def level(self, pitch: int, t0: float, t1: float) -> float:
        part = self.share_of[pitch - 21, self._span(t0, t1)] if 21 <= pitch <= 108 else []
        return float(np.mean(part) / self.scale) if len(part) else 0.0

    def share(self, pitch: int, t0: float, t1: float) -> float:
        span = self._span(t0, t1)
        if not 21 <= pitch <= 108 or not len(self.total[span]):
            return 0.0
        return float(self.share_of[pitch - 21, span].sum() / (self.total[span].sum() + 1e-9))

    def _rise(self, t: float) -> np.ndarray | None:
        after, before = self.fine[:, self._span(t + 0.01, t + 0.05)], self.fine[:, self._span(t - 0.06, t - 0.025)]
        if not after.size or not before.size:
            return None
        return np.maximum(after.max(1) - before.min(1), 0)

    def flux(self, pitch: int, t: float, harmonics) -> float:
        rise = self._rise(t)
        if rise is None:
            return 0.0
        got = weight = 0.0
        for h in harmonics:
            f = h * _hz(pitch)
            if f > 6000:
                break
            low = int(f * 2 ** (-0.3 / 12) / RATE * 4096)
            high = int(np.ceil(f * 2 ** (0.3 / 12) / RATE * 4096)) + 1
            got += h ** -0.5 * float(rise[low:high].max())
            weight += h ** -0.5
        local = float(rise[int(60 / RATE * 4096):int(5000 / RATE * 4096)].mean()) + 1e-6
        return float(np.log1p(got / (weight + 1e-9) / local))

    def stroke(self, t: float) -> float:
        rise = self._rise(t)
        if rise is None:
            return 0.0
        return float(rise.sum() / (self.fine[:, self._span(t + 0.01, t + 0.05)].max(1).sum() + 1e-9))


# ---- evidence for one note ----------------------------------------------------

class Heard:
    def __init__(self, audio: np.ndarray, beat_s: float, transcriber):
        self.onset, self.frame = transcriber(audio)
        self.signal = Signal(audio)
        self.beat_s = beat_s

    def _peak(self, roll: np.ndarray, pitch: int, t0: float, t1: float, mean: bool = False) -> float:
        if not 21 <= pitch <= 108:
            return 0.0
        i = max(0, int(round(t0 * FPS)))
        part = roll[i:max(i + 1, int(round(t1 * FPS))), pitch - 21]
        return float(part.mean() if mean else part.max()) if len(part) else 0.0

    def features(self, pitch: int, t: float, dur: float) -> np.ndarray:
        held = t + min(max(dur, 0.1), 0.4)

        def on(p, at=t):
            return self._peak(self.onset, p, at - 0.07, at + 0.07)

        def fr(p):
            return self._peak(self.frame, p, t + 0.02, held, True)

        heard, sounding = on(pitch), fr(pitch)
        sixteenth = self.beat_s / 4
        earlier = max(on(pitch, t - d) for d in (sixteenth, self.beat_s / 2, self.beat_s * 0.75, self.beat_s, 0.357, 0.254))
        out = [heard, sounding, on(pitch - 12), on(pitch + 12), on(pitch - 19), fr(pitch - 12), fr(pitch + 12),
               heard - max(on(pitch - 1), on(pitch + 1)), sounding - max(fr(pitch - 1), fr(pitch + 1)),
               on(pitch - 12) - heard, fr(pitch - 12) - sounding, earlier - heard,
               self._peak(self.frame, pitch, t - 0.1, t - 0.03, True),
               heard - max(on(pitch, t - sixteenth), on(pitch, t + sixteenth)),
               float(self.onset[max(0, int((t - 0.07) * FPS)):max(1, int((t + 0.07) * FPS) + 1)].max(initial=0))]
        s = self.signal
        share = lambda p: s.share(p, t + 0.02, held)
        rise = lambda p: s.level(p, t, t + 0.07) - s.level(p, t - 0.08, t - 0.02)
        out += [share(pitch), share(pitch - 12), share(pitch + 12), share(pitch - 19), share(pitch - 1), share(pitch + 1),
                share(pitch) - max(share(pitch - 1), share(pitch + 1)),
                rise(pitch), rise(pitch - 12), rise(pitch + 12), rise(pitch - 1), rise(pitch + 1), s.level(pitch, t + 0.02, held),
                s.flux(pitch, t, range(1, 9)), s.flux(pitch, t, (1, 3, 5, 7)), s.flux(pitch - 12, t, (1, 3, 5, 7)),
                s.flux(pitch + 12, t, range(1, 9)), s.flux(pitch - 1, t, range(1, 9)), s.flux(pitch + 1, t, range(1, 9)),
                s.stroke(t), s.stroke(t) - max(s.stroke(t - sixteenth), s.stroke(t + sixteenth)),
                pitch, min(dur, 2.0)]
        return np.array(out, np.float32)


# ---- forest -------------------------------------------------------------------

def _forest_meta() -> dict[str, Any]:
    if not FOREST.is_file():
        return {}
    with np.load(FOREST, allow_pickle=False) as data:
        return json.loads(str(data["meta"]))


class Forest:
    """The gradient-boosted trees Tools/note_check_train.py writes, read without its library."""

    def __init__(self, instrument: str, path: Path = FOREST):
        with np.load(path, allow_pickle=False) as data:
            self.nodes = {key: data[f"{instrument}_{key}"] for key in ("feature", "threshold", "left", "right", "value", "root")}
            meta = json.loads(str(data["meta"]))
        self.base = meta["base"][instrument]
        self.low, self.high, self.add = meta["thresholds"][instrument]

    def score(self, rows: np.ndarray) -> np.ndarray:
        n = self.nodes
        at = np.tile(n["root"], (len(rows), 1))
        each = np.arange(len(rows))[:, None]
        while True:
            feature = n["feature"][at]
            inner = feature >= 0
            if not inner.any():
                break
            goes_left = rows[each, np.maximum(feature, 0)] <= n["threshold"][at]
            at = np.where(inner, np.where(goes_left, n["left"][at], n["right"][at]), at)
        return 1.0 / (1.0 + np.exp(-(self.base + n["value"][at].sum(1))))


# ---- the check ----------------------------------------------------------------

def mono(audio: np.ndarray, rate: int) -> np.ndarray:
    x = np.asarray(audio, np.float32)
    if x.ndim == 2:
        x = x.mean(1)
    if rate != RATE:
        step = np.gcd(rate, RATE)
        x = signal.resample_poly(x, RATE // step, rate // step).astype(np.float32)
    return x


def find_offset(onset: np.ndarray, notes: list[dict[str, Any]], reach_s: float = 3.0) -> float:
    """Seconds to add to the notes' times so they land on the recording."""
    rows = np.array([n["pitch"] - 21 for n in notes])
    times = np.array([n["t"] for n in notes])
    wide = ndimage.maximum_filter1d(onset, 5, axis=0)
    best, chosen, still = -1.0, 0.0, 0.0
    for step in range(int(-reach_s * FPS), int(reach_s * FPS) + 1):
        at = np.round(times * FPS).astype(int) + step
        inside = (at >= 0) & (at < len(wide)) & (rows >= 0) & (rows < 88)
        score = float(wide[at[inside], rows[inside]].sum()) / max(1, len(notes))
        if step == 0:
            still = score
        if score > best:
            best, chosen = score, step / FPS
    return 0.0 if still >= 0.9 * best else chosen


def _peaks(onset: np.ndarray, low: int, high: int) -> list[tuple[int, float]]:
    out = []
    for pitch in range(low, high + 1):
        column = onset[:, pitch - 21]
        found, _ = signal.find_peaks(column, height=0.3, distance=8)
        out += [(pitch, i / FPS) for i in found]
    return out


def _held(frame: np.ndarray, pitch: int, t: float) -> float:
    column = frame[int((t + 0.05) * FPS):int((t + 4) * FPS), pitch - 21]
    quiet = np.flatnonzero(column < 0.2)
    return 0.05 + (quiet[0] if len(quiet) else len(column)) / FPS


def check(audio: np.ndarray, rate: int, notes: list[dict[str, Any]], bpm: float, instrument: str,
          others: list[dict[str, Any]] | None = None, offset_s: float | None = None,
          transcriber=None, forest: Forest | None = None, window: tuple[float, float] = (0.0, math.inf)) -> dict[str, Any]:
    """Judge `notes` ({beat, dur, pitch}, beats from the song start) against `audio`,
    which starts at the song start unless offset_s says otherwise. `others` are
    notes of other parts, so their sounds are not reported as missing here. `window`
    is the stretch of the track, in seconds, that the song plays."""
    if instrument not in INSTRUMENTS:
        raise ValueError(f"instrument must be one of {', '.join(INSTRUMENTS)}.")
    if not notes:
        raise ValueError("That track has no notes to check.")
    beat_s = 60.0 / float(bpm)
    sound = mono(audio, rate)
    if len(sound) < RATE // 2 or float(np.abs(sound).max(initial=0)) < 1e-4:
        raise ValueError("The recording is silent or shorter than half a second.")
    sound = sound / float(np.abs(sound).max()) * 0.8
    heard = Heard(sound, beat_s, transcriber or basic_pitch)
    forest = forest or Forest(instrument)
    timed = [{**n, "t": n["beat"] * beat_s, "s": n["dur"] * beat_s} for n in notes]
    offset = find_offset(heard.onset, timed) if offset_s is None else float(offset_s)
    length = len(sound) / RATE
    first, last = window
    inside = [i for i, n in enumerate(timed) if first - 0.001 <= n["t"] < last and 0 <= n["t"] + offset < length - 0.02 and 21 <= n["pitch"] <= 108]
    if not inside:
        raise ValueError("None of the track's notes fall inside the recording.")
    score = forest.score(np.stack([heard.features(timed[i]["pitch"], timed[i]["t"] + offset, timed[i]["s"]) for i in inside]))

    def taken(pitch, t, rows, reach=0.07):
        return any(n["pitch"] == pitch and abs(n["beat"] * beat_s + offset - t) < reach for n in rows)

    low, high = INSTRUMENTS[instrument]
    low = max(low, min(n["pitch"] for n in notes) - 12)
    high = min(high, max(n["pitch"] for n in notes) + 12)
    found = [(p, t) for p, t in _peaks(heard.onset, low, high)
             if first - 0.05 <= t - offset < last and not taken(p, t, notes) and not taken(p, t, others or [], 0.1)]
    extra = forest.score(np.stack([heard.features(p, t, _held(heard.frame, p, t)) for p, t in found])) if found else []

    def beat_of(t):
        beat = max(0.0, (t - offset) / beat_s)
        grid = round(beat * 4) / 4
        return round(grid if abs(grid - beat) * beat_s < 0.05 else beat, 4)

    results, proposals = [], []
    claimed: set[tuple[int, float]] = set()
    for i, value in zip(inside, score):
        note, value = timed[i], float(value)
        verdict = "supported" if value >= forest.high else "contradicted" if value <= forest.low else "open"
        entry = {"note": i, "beat": note["beat"], "pitch": note["pitch"], "dur": note["dur"], "verdict": verdict, "score": round(value, 3)}
        results.append(entry)
        if verdict != "contradicted":
            continue
        t = note["t"] + offset
        moves = [("repitch", note["pitch"] + d, t) for d in (-12, 12, -1, 1, -2, 2)] + [("move", note["pitch"], t + d * beat_s / 4) for d in (-1, 1)]
        moves = [(k, p, at) for k, p, at in moves if low <= p <= high and at >= 0 and first - 0.05 <= at - offset < last and not taken(p, at, notes) and (p, round(at, 2)) not in claimed]
        rated = forest.score(np.stack([heard.features(p, at, note["s"]) for _, p, at in moves])) if moves else []
        best = int(np.argmax(rated)) if len(rated) else -1
        proposal = {"id": f"n{i}", "note": i, "beat": note["beat"], "pitch": note["pitch"], "dur": note["dur"]}
        found_elsewhere = best >= 0 and rated[best] >= forest.high
        # A note an octave or two above another that sounds with it shares all its partials, so
        # silence cannot be told from doubling: without another note to offer, it stays open.
        if not found_elsewhere and any(n["pitch"] in (note["pitch"] - 12, note["pitch"] - 19, note["pitch"] - 24) and abs(n["t"] - note["t"]) < 0.07 for n in timed):
            entry.update(verdict="open", why="doubles a lower note")
            continue
        if found_elsewhere:
            kind, pitch, at = moves[best]
            claimed.add((pitch, round(at, 2)))
            proposal.update(kind=kind, to_pitch=pitch, to_beat=note["beat"] if kind == "repitch" else beat_of(at), confidence=round(float(rated[best]), 3))
        else:
            proposal.update(kind="remove", confidence=round(1 - value, 3))
        proposals.append(proposal)
    for (pitch, t), value in sorted(zip(found, extra), key=lambda pair: pair[0][1]):
        if instrument in _ONE_LINE and any(n["pitch"] == pitch and n["t"] + offset + 0.07 < t < n["t"] + offset + n["s"] - 0.03 for n in timed):
            continue
        if value < max(forest.add, _ADD_FLOOR[instrument]) or (pitch, round(t, 2)) in claimed or any(p == pitch and abs(t - at) < 0.07 for p, at in claimed):
            continue
        beat = beat_of(t)
        proposals.append({"id": f"a{pitch}@{beat:g}", "kind": "add", "to_pitch": pitch, "to_beat": beat,
                          "dur": max(0.25, round(_held(heard.frame, pitch, t) / beat_s * 4) / 4), "confidence": round(float(value), 3)})
    counts = {v: sum(r["verdict"] == v for r in results) for v in ("supported", "contradicted", "open")}
    counts["missing"] = sum(p["kind"] == "add" for p in proposals)
    warnings = []
    if counts["supported"] < 0.3 * len(results):
        warnings.append("Few notes are supported. Check that this is the recording of this part and that it starts where the song starts before trusting any verdict.")
    elif counts["contradicted"] > 0.2 * len(results):
        warnings.append("More than one note in five doesn't match, more than mistakes usually explain. Fast repeated notes, doubled octaves, heavy drive and echoes also read this way: listen before accepting.")
    if len(inside) < len(notes):
        warnings.append(f"{len(notes) - len(inside)} notes lie outside the recording or the clip and were not judged.")
    return {"instrument": instrument, "offset_s": round(offset, 3), "counts": counts, "notes": results,
            "proposals": proposals, "warnings": warnings,
            "measured": _forest_meta().get("measured", {}).get(instrument), "measured_on": _forest_meta().get("measured_on", "")}


def apply(notes: list[dict[str, Any]], proposals: list[dict[str, Any]], accept: list[str]) -> list[dict[str, Any]]:
    """The track's notes with the accepted proposals in; every other note is returned as it was."""
    by_id = {p["id"]: p for p in proposals}
    unknown = [key for key in accept if key not in by_id]
    if unknown:
        raise ValueError(f"Unknown proposal {unknown[0]}.")
    chosen = [by_id[key] for key in dict.fromkeys(accept)]
    out: list[dict[str, Any] | None] = [dict(n) for n in notes]
    for proposal in chosen:
        if proposal["kind"] == "add":
            continue
        i = proposal["note"]
        note = out[i] if 0 <= i < len(out) else None
        if note is None or note["pitch"] != proposal["pitch"] or abs(note["beat"] - proposal["beat"]) > 1e-6:
            raise ValueError("The notes changed since this check; check again.")
        if proposal["kind"] == "remove":
            out[i] = None
        else:
            note.update(pitch=proposal["to_pitch"], beat=proposal["to_beat"])
    kept = [n for n in out if n is not None]
    for proposal in chosen:
        if proposal["kind"] != "add":
            continue
        near = min(kept or notes, key=lambda n: abs(n["beat"] - proposal["to_beat"]))
        kept.append({**near, "beat": proposal["to_beat"], "dur": proposal["dur"], "pitch": proposal["to_pitch"]})
    return sorted(kept, key=lambda n: (n["beat"], n["pitch"]))
