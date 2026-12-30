"""Words of a sung take.

whisper.cpp (MIT) finds them and our own alignment sets their edges; typed lyrics
work without any model. Nothing leaves the computer: the program and a model are
downloaded once, from pinned addresses with checked SHA-256, only after someone
asks and confirms the size.
"""
from __future__ import annotations

import difflib
import hashlib
import json
import os
import platform
import re
import subprocess
import sys
import tarfile
import tempfile
import unicodedata
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

import child_process
import layout
import resampling

S = 48000
_RELEASE = "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/"
# Official build b5907, one build-file commit short of whisper.cpp 1.9.6.
ENGINES = {
    "win-x64": {"url": _RELEASE + "whisper-bin-x64.zip", "bytes": 9168428,
                "sha256": "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b",
                "program": "whisper-cli.exe"},
    "linux-x64": {"url": _RELEASE + "whisper-bin-ubuntu-x64.tar.gz", "bytes": 10413708,
                  "sha256": "a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd",
                  "program": "whisper-cli"},
}
# What the program needs from its archive; the rest of it is not unpacked.
_WANTED = re.compile(r"^(whisper-cli(\.exe)?|(lib)?whisper\.(dll|so[.0-9]*)|libwhisper\.so[.0-9]*|(lib)?ggml[-a-z0-9_]*\.(dll|so[.0-9]*))$")
_MODELS = "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/"
MODELS = {
    "standard": {"label": "Standard", "file": "ggml-small-q5_1.bin", "bytes": 190085487, "dtw": "small",
                 "sha256": "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb"},
    "accurate": {"label": "More accurate, larger download", "file": "ggml-large-v3-turbo-q5_0.bin", "bytes": 574041195,
                 "dtw": "large.v3.turbo", "sha256": "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2"},
}
LANGUAGES = {"en": "English", "de": "German", "fr": "French", "es": "Spanish", "it": "Italian", "la": "Latin", "auto": "Detect it"}
# How many sung words came out wrong in our test, and how many of the wrong ones
# were marked unsure (36 % and 16 %). Spanish was not tested.
_WRONG = {
    "standard": {
        "en": "about 1 in 12 sung English words", "fr": "more than 1 in 4 sung French words",
        "it": "more than 1 in 3 sung Italian words", "la": "about 8 in 10 sung Latin words",
        "de": "about 4 in 10 sung German words (with piano)", "auto": "about 1 in 12 sung English words",
    },
    "accurate": {
        "en": "about 1 in 20 sung English words", "fr": "about 1 in 12 sung French words",
        "it": "about 1 in 4 sung Italian words", "la": "about 1 in 9 sung Latin words",
        "de": "more than 1 in 3 sung German words (with piano)", "auto": "about 1 in 20 sung English words",
    },
}
_MARKED = {"standard": "about 1 in 3", "accurate": "about 1 in 6"}
_PASTE = {("standard", code): " Paste the lyrics, or pick More accurate." for code in ("de", "fr", "it", "la")}
_PASTE["accurate", "de"] = " Paste the lyrics to be sure."


def _expect(model: str, language: str) -> str:
    """What to expect of a word finder, so a word without a mark is not taken as right."""
    wrong = _WRONG[model].get(language)
    if wrong is None:
        return f"It can mishear. Sung {LANGUAGES[language]} was not tested, so check every word, marked or not."
    others = ", and far more in some other languages" if language == "auto" else ""
    return (f"It can mishear: in our test {wrong} came out wrong{others}. "
            f"Only {_MARKED[model]} wrong words got a \u201c?\u201d." + _PASTE.get((model, language), ""))


EXPECT = {model: {code: _expect(model, code) for code in LANGUAGES} for model in _WRONG}
# A word the model was less sure of than this is marked.
CONFIDENT = 0.5
# whisper's own word times run late against sung onsets by about this much.
_LATE_S = 0.25


class Missing(ValueError):
    """The program or model is not downloaded yet."""


def home() -> Path:
    return Path(os.environ.get("PAWMUSIC_WORDS_HOME") or layout.D / "words")


def platform_key() -> str | None:
    machine = platform.machine().lower()
    if machine not in ("x86_64", "amd64"):
        return None
    if sys.platform == "win32":
        return "win-x64"
    return "linux-x64" if sys.platform.startswith("linux") else None


def _program() -> Path | None:
    key = platform_key()
    return None if key is None else home() / "engine-b5907" / ENGINES[key]["program"]


def _model_path(name: str) -> Path:
    return home() / "models" / MODELS[name]["file"]


def status() -> dict[str, Any]:
    key = platform_key()
    program = _program()
    engine = {"installed": bool(program and program.is_file()), "bytes": ENGINES[key]["bytes"] if key else 0}
    models = {}
    for name, spec in MODELS.items():
        have = _model_path(name).is_file()
        missing = (0 if engine["installed"] else engine["bytes"]) + (0 if have else spec["bytes"])
        models[name] = {"label": spec["label"], "installed": have, "bytes": spec["bytes"], "to_download": missing}
    return {"supported": key is not None, "engine": engine, "models": models, "languages": LANGUAGES, "expect": EXPECT}


def _fetch(url: str, size: int, sha256: str, dest: Path) -> None:
    """Download to `dest` only when every byte checks out."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as folder:
        part = Path(folder) / "part"
        digest, got = hashlib.sha256(), 0
        with urllib.request.urlopen(url, timeout=60) as reply, open(part, "wb") as out:  # noqa: S310 (pinned https)
            while chunk := reply.read(1 << 20):
                got += len(chunk)
                if got > size:
                    break
                digest.update(chunk)
                out.write(chunk)
        if got != size or digest.hexdigest() != sha256:
            raise ValueError("The download did not match its checksum; nothing was installed. Try again.")
        os.replace(part, dest)


def _unpack(archive: Path, target: Path) -> None:
    """Only the program and its libraries, each by its own name into one folder."""
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as folder:
        out = Path(folder) / "engine"
        out.mkdir()
        if zipfile.is_zipfile(archive):
            with zipfile.ZipFile(archive) as z:
                for member in z.infolist():
                    name = member.filename.rsplit("/", 1)[-1]
                    if _WANTED.match(name):
                        (out / name).write_bytes(z.read(member))
        else:
            with tarfile.open(archive) as t:
                links = []
                for member in t.getmembers():
                    name = member.name.rsplit("/", 1)[-1]
                    if not _WANTED.match(name):
                        continue
                    if member.issym():
                        links.append((name, member.linkname.rsplit("/", 1)[-1]))
                    elif member.isfile():
                        (out / name).write_bytes(t.extractfile(member).read())
                        (out / name).chmod(0o755)
                for name, to in links:
                    if _WANTED.match(to):
                        os.symlink(to, out / name)
        os.replace(out, target)


def download(model: str, confirm_bytes: Any) -> dict[str, Any]:
    """Fetch what `model` still needs. `confirm_bytes` is the size the person saw."""
    key = platform_key()
    if key is None:
        raise ValueError("Finding words runs on 64-bit Windows and Linux. Type or paste the lyrics instead.")
    if model not in MODELS:
        raise ValueError(f"Unknown model '{model}'. Known: {', '.join(MODELS)}.")
    need = status()["models"][model]["to_download"]
    if need and confirm_bytes != need:
        raise ValueError(f"Confirm the download of {need} bytes ({need / 1e6:.0f} MB) to go on.")
    program = _program()
    if not program.is_file():
        engine = ENGINES[key]
        archive = home() / engine["url"].rsplit("/", 1)[-1]
        _fetch(engine["url"], engine["bytes"], engine["sha256"], archive)
        _unpack(archive, program.parent)
        archive.unlink()
    path = _model_path(model)
    if not path.is_file():
        spec = MODELS[model]
        _fetch(_MODELS + spec["file"], spec["bytes"], spec["sha256"], path)
    return status()


# Not part of a word, heard or typed.
_PUNCTUATION = '.,;:!?"()[]{}«»„“”…–—-'


def _normal(text: str) -> str:
    text = text.lower().replace("\u00df", "ss")
    text = unicodedata.normalize("NFKD", text)
    return "".join(c for c in text if c.isalnum())


def transcribe(audio: np.ndarray, language: str, model: str) -> list[dict[str, Any]]:
    """The words whisper hears in `audio` (48 kHz), with its own rough times."""
    program = _program()
    if model not in MODELS:
        raise ValueError(f"Unknown model '{model}'. Known: {', '.join(MODELS)}.")
    if program is None or not program.is_file() or not _model_path(model).is_file():
        raise Missing("Download the word finder first.")
    if language not in LANGUAGES:
        raise ValueError(f"Unknown language '{language}'. Known: {', '.join(LANGUAGES)}.")
    mono = np.asarray(audio, dtype=np.float32)
    if mono.ndim == 2:
        mono = mono.mean(axis=1)
    with tempfile.TemporaryDirectory(prefix="pawmusic-words-") as folder:
        take = Path(folder) / "take.wav"
        # 48 kHz to 16 kHz with the same filter the export uses for rates.
        low = resampling.to_48k(mono, 144000)
        sf.write(take, np.clip(low, -1, 1), 16000, subtype="PCM_16")
        out = Path(folder) / "out"
        threads = max(1, min(8, (os.cpu_count() or 2) // 2))
        run = child_process.run_child(
            [str(program), "-m", str(_model_path(model)), "-f", str(take), "-l", language, "-ml", "1", "-sow", "-ojf",
             "-dtw", MODELS[model]["dtw"], "-mc", "0", "-nfa", "-t", str(threads), "-of", str(out), "-np"],
            capture_output=True, timeout=1700, check=False)
        if run.returncode != 0 or not out.with_suffix(".json").is_file():
            if run.returncode in (0xC0000135, -1073741515):
                raise ValueError("Windows is missing the Microsoft Visual C++ Redistributable (x64); install it and try again.")
            raise ValueError("The word finder stopped before it finished.")
        data = json.loads(out.with_suffix(".json").read_text(encoding="utf-8", errors="replace"))
    words = []
    for item in data["transcription"]:
        tokens = [t for t in item["tokens"] if not t["text"].startswith("[")]
        text = item["text"].strip()
        if not tokens or not _normal(text):
            continue
        dtw = next((t["t_dtw"] / 100 for t in tokens if t.get("t_dtw", -1) >= 0), None)
        words.append({"text": text, "a": item["offsets"]["from"] / 1000, "b": item["offsets"]["to"] / 1000,
                      "dtw": dtw, "p": min(t["p"] for t in tokens)})
    return words


# ---- our own edges ------------------------------------------------------------

def _activity(rms_db: np.ndarray, hop: float) -> np.ndarray:
    """Frames where the voice sounds; gaps and blips under 30 ms are smoothed over."""
    if not len(rms_db):
        return np.zeros(0, bool)
    floor, loud = np.percentile(rms_db, 5), np.percentile(rms_db, 95)
    active = rms_db > max(floor + 10.0, loud - 32.0)
    short = int(round(0.03 / hop))
    for value in (False, True):
        start = None
        for i, now in enumerate(np.append(active, not value)):
            if now == value and start is None:
                start = i
            elif now != value and start is not None:
                if i - start < short and start > 0 and i < len(active):
                    active[start:i] = not value
                start = None
    return active


def _candidates(sound: dict[str, Any], active: np.ndarray) -> list[float]:
    """Where a word can begin: the voice starting, a new note, or a dip between syllables."""
    hop = sound["hop_s"]
    rms = np.asarray(sound["rms_db"], float)
    found = {round(i * hop, 4) for i in range(len(active)) if active[i] and (i == 0 or not active[i - 1])}
    found |= {round(float(n["a"]), 4) for n in sound["notes"]}
    reach = int(round(0.15 / hop))
    for i in range(1, len(rms) - 1):
        lo, hi = max(0, i - reach), min(len(rms), i + reach + 1)
        if active[i] and rms[i] <= rms[max(0, i - 6):i + 7].min() and rms[lo:i].max() - rms[i] >= 6 and rms[i + 1:hi].max() - rms[i] >= 6:
            found.add(round(i * hop, 4))
    return sorted(found)


def _starts(estimates: list[float], candidates: list[float], reach: float = 0.35, own: float = 0.2) -> list[float]:
    """One start per word, in order: a candidate near the estimate, or the estimate itself."""
    options = []
    for e in estimates:
        near = [(c, abs(c - e)) for c in candidates if abs(c - e) <= reach]
        options.append(sorted(near + [(e, own)]))
    best: list[list[tuple[float, int]]] = []
    for i, row in enumerate(options):
        scores = []
        for place, cost in row:
            if i == 0:
                scores.append((cost, -1))
                continue
            before = [(best[i - 1][k][0], k) for k, (p, _) in enumerate(options[i - 1]) if p <= place - 0.03]
            total, k = min(before) if before else (best[i - 1][0][0] + 10.0, 0)
            scores.append((total + cost, k))
        best.append(scores)
    if not best:
        return []
    k = min(range(len(best[-1])), key=lambda j: best[-1][j][0])
    out = []
    for i in range(len(options) - 1, -1, -1):
        out.append(options[i][k][0])
        k = best[i][k][1]
    out.reverse()
    for i in range(1, len(out)):
        out[i] = max(out[i], out[i - 1] + 0.03)
    return out


def _edges(words: list[dict[str, Any]], estimates: list[float], sound: dict[str, Any]) -> list[dict[str, Any]]:
    hop = sound["hop_s"]
    active = _activity(np.asarray(sound["rms_db"], float), hop)
    length = len(active) * hop
    starts = _starts(estimates, _candidates(sound, active))
    silence = int(round(0.15 / hop))
    out = []
    for i, (word, a) in enumerate(zip(words, starts)):
        limit = starts[i + 1] if i + 1 < len(starts) else length
        first, last = int(round(a / hop)), min(len(active), int(round(limit / hop)))
        sounding = np.nonzero(active[first:last])[0]
        if not len(sounding):
            out.append({**word, "a": round(a, 3), "b": round(max(limit, a + 0.03), 3), "unsure": True})
            continue
        a = max(a, (first + sounding[0]) * hop)
        end = sounding[-1] + 1
        gaps = np.nonzero(np.diff(sounding) > silence)[0]
        if len(gaps):
            end = sounding[gaps[0]] + 1
        b = min(limit, (first + end) * hop)
        out.append({**word, "a": round(a, 3), "b": round(max(b, a + 0.03), 3)})
    return out


def align(heard: list[dict[str, Any]], sound: dict[str, Any]) -> list[dict[str, Any]]:
    """Heard words with their edges set on the take itself. `sound` is the engine's
    reading of it: hop_s, rms_db and notes, times from its start."""
    if not heard:
        return []
    estimates = [w["dtw"] - _LATE_S if w.get("dtw") is not None else w["a"] for w in heard]
    estimates = list(np.maximum.accumulate(np.maximum(estimates, 0.0)))
    words = [{"text": w["text"].strip(_PUNCTUATION) or w["text"], "p": round(float(w["p"]), 2), **({"unsure": True} if w["p"] < CONFIDENT else {})} for w in heard]
    return _edges(words, estimates, sound)


def _syllables(word: str, language: str) -> int:
    text = unicodedata.normalize("NFKD", word.lower())
    text = "".join(c for c in text if c.isalpha())
    count = len(re.findall("[aeiouy]+", text))
    if language == "en" and count > 1 and text.endswith("e") and not text.endswith(("le", "ee")):
        count -= 1
    return max(1, count)


def _lyric_words(text: str) -> list[tuple[str, bool]]:
    """The typed words, each with whether it ends its line."""
    out = []
    for line in str(text).splitlines():
        parts = [p.strip(_PUNCTUATION) for p in line.split()]
        parts = [p for p in parts if _normal(p)]
        out += [(p, i == len(parts) - 1) for i, p in enumerate(parts)]
    return out


def _by_notes(typed: list[tuple[str, bool]], sound: dict[str, Any], language: str) -> list[tuple[float, float]]:
    """Without a model: each word takes notes in the measure of its syllables."""
    notes = sorted(sound["notes"], key=lambda n: n["a"])
    syl = np.array([_syllables(w, language) for w, _ in typed], float)
    count, words = len(notes), len(typed)
    if count < words:
        active = _activity(np.asarray(sound["rms_db"], float), sound["hop_s"])
        frames = np.nonzero(active)[0]
        if not len(frames):
            raise ValueError("Nothing sounds in this clip.")
        share = np.concatenate([[0.0], np.cumsum(syl) / syl.sum()])
        at = [frames[min(len(frames) - 1, int(s * len(frames)))] * sound["hop_s"] for s in share[:-1]]
        ends = at[1:] + [(frames[-1] + 1) * sound["hop_s"]]
        return list(zip(at, ends))
    each = count / syl.sum()
    gap = [0.0] + [max(0.0, notes[j]["a"] - notes[j - 1]["b"]) for j in range(1, count)]
    best = np.full((words + 1, count + 1), np.inf)
    took = np.zeros((words + 1, count + 1), int)
    best[0, 0] = 0.0
    for i in range(1, words + 1):
        want = syl[i - 1] * each
        most = int(min(count, max(4, 3 * want + 3, count - words + 1 if words < 3 else 0)))
        for j in range(i, count - (words - i) + 1):
            for k in range(1, min(most, j - i + 1) + 1):
                first = j - k
                if not np.isfinite(best[i - 1, first]):
                    continue
                cost = (k - want) ** 2 / max(1.0, want)
                cost += 3.0 * sum(1 for g in gap[first + 1:j] if g > 0.2)
                if j < count and typed[i - 1][1] and gap[j] > 0.2:
                    cost -= 1.0
                total = best[i - 1, first] + cost
                if total < best[i, j]:
                    best[i, j], took[i, j] = total, k
    j = count if np.isfinite(best[words, count]) else int(np.argmin(best[words]))
    spans = []
    for i in range(words, 0, -1):
        k = took[i, j]
        spans.append((notes[j - k]["a"], notes[j - 1]["b"]))
        j -= k
    return spans[::-1]


def from_lyrics(text: str, sound: dict[str, Any], language: str = "en", heard: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Typed lyrics placed on the take: by the words whisper heard where it heard them,
    by the sung notes where there is no model."""
    typed = _lyric_words(text)
    if not typed:
        raise ValueError("Type or paste the words first.")
    if len(typed) > 2000:
        raise ValueError("That is more than 2000 words; give the words of this clip.")
    if not heard:
        spans = _by_notes(typed, sound, language)
        return [{"text": w, "a": round(float(a), 3), "b": round(float(max(b, a + 0.03)), 3), "unsure": True}
                for (w, _), (a, b) in zip(typed, spans)]
    times = [w["dtw"] - _LATE_S if w.get("dtw") is not None else w["a"] for w in heard]
    matcher = difflib.SequenceMatcher(None, [_normal(w) for w, _ in typed], [_normal(w["text"]) for w in heard], autojunk=False)
    estimates: list[float | None] = [None] * len(typed)
    for block in matcher.get_matching_blocks():
        for k in range(block.size):
            estimates[block.a + k] = max(0.0, times[block.b + k])
    guessed = [e is None for e in estimates]
    share = np.cumsum([_syllables(w, language) for w, _ in typed]).astype(float)
    known = [i for i, e in enumerate(estimates) if e is not None]
    if not known:
        return from_lyrics(text, sound, language)
    end = len(sound["rms_db"]) * sound["hop_s"]
    xs = [0.0] + [share[i] for i in known] + [share[-1] + 1]
    ys = [min(estimates[known[0]], 0.0 if known[0] else estimates[known[0]])] + [estimates[i] for i in known] + [end]
    filled = [e if e is not None else float(np.interp(share[i], xs, ys)) for i, e in enumerate(estimates)]
    filled = list(np.maximum.accumulate(filled))
    words = [{"text": w, **({"unsure": True} if guessed[i] else {})} for i, (w, _) in enumerate(typed)]
    return _edges(words, filled, sound)


# ---- on a clip ----------------------------------------------------------------

def _take(root: Path, track_id: str, clip_id: str | None) -> tuple[np.ndarray, float, dict[str, Any], str]:
    """The clip's stretch of the recording, where it starts in it, and the engine's reading of it."""
    import clip_analysis
    import clip_edit
    import project

    song = project.load_song(root)
    read = clip_edit.describe(root, track_id)
    clip = next((c for c in read["clips"] if c["id"] == (clip_id or read["clips"][0]["id"])), None)
    if clip is None:
        raise ValueError(f"No clip '{clip_id}' on {track_id}.")
    track = song["tracks"][track_id]
    seg, from_s = clip_analysis.trimmed(clip_analysis.source_audio(root, track, clip), clip, root / ".paw_cache")
    found = clip_analysis.analyze(root, track, clip)
    notes = [{**n, "a": max(0.0, n["a"] - from_s), "b": n["b"] - from_s} for n in found["notes"]]
    sound = {"hop_s": found["hop_s"], "rms_db": found["rms_db"], "notes": notes}
    return seg, from_s, sound, clip["id"]


def _placed(clip_id: str, words: list[dict[str, Any]], from_s: float) -> dict[str, Any]:
    return {"clip": clip_id, "words": [{**w, "a": round(w["a"] + from_s, 3), "b": round(w["b"] + from_s, 3)} for w in words]}


def find(root: Path, track_id: str, clip_id: str | None, language: str, model: str) -> dict[str, Any]:
    """The clip's words, in seconds of the recording. Nothing is saved: the caller keeps
    them with the `words` step, so it is one Undo like any other edit."""
    seg, from_s, sound, clip_id = _take(root, track_id, clip_id)
    words = align(transcribe(seg, language, model), sound)
    if not words:
        raise ValueError("No words were heard in this clip. Type or paste the lyrics instead.")
    return _placed(clip_id, words, from_s)


def place_lyrics(root: Path, track_id: str, clip_id: str | None, text: str, language: str,
                 model: str | None = None) -> dict[str, Any]:
    """Typed lyrics on the clip, timed by the model when it is there, else by the notes."""
    _lyric_words(text)
    seg, from_s, sound, clip_id = _take(root, track_id, clip_id)
    heard = None
    if model in MODELS and _model_path(model).is_file() and _program() and _program().is_file():
        heard = transcribe(seg, language if language in LANGUAGES else "auto", model)
    words = from_lyrics(text, sound, language, heard)
    return {**_placed(clip_id, words, from_s), "by": "model" if heard else "notes"}
