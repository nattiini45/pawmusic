"""Find problems: what is wrong in a recording, where, how strongly, and the
repair step that would fix it. It changes nothing.

Each item's ``step`` can be added to a clip as it is. ``places`` are the stretches to mark in a picture (the hum's frequencies are in
``hz``). A detector reports only
what it can point at, so a clean recording gets an empty list.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np

import repair_steps

S = repair_steps.S

# The order repairs should run in: flat tops first, steady faults next, then short ones.
KINDS = ("declip", "hum", "denoise", "clicks")
# Looked for only when asked: it needs to be a guitar.
ASKED = ("guitar",)
# Faults closer than this are listed as one passage.
JOIN_S = 0.75
CRACKLE_PER_S = 8.0


def _passages(marks: list[dict[str, Any]], join: float = JOIN_S) -> list[list[dict[str, Any]]]:
    out: list[list[dict[str, Any]]] = []
    for mark in sorted(marks, key=lambda m: m["at"]):
        if out and mark["at"] - out[-1][-1]["end"] <= join:
            out[-1].append(mark)
        else:
            out.append([mark])
    return out


def _confidence(value: float, unsure: float, sure: float) -> float:
    return round(float(np.clip(0.5 + 0.5 * (value - unsure) / (sure - unsure), 0.05, 0.99)), 2)


def _item(
    tool: str, at: float, end: float, strength: float, confidence: float, text: str, params: dict[str, Any],
    places: list[tuple[float, float]] | None = None,
) -> dict[str, Any]:
    return {
        "tool": tool, "at": round(at, 4), "end": round(end, 4), "strength": round(float(strength), 2),
        "confidence": confidence, "text": text, "step": {"tool": tool, "params": params},
        "places": [[round(float(a), 5), round(float(b), 5)] for a, b in (places or [(at, end)])],
    }


def _count(n: int, one: str) -> str:
    return f"{n} {one}" if n == 1 else f"{n} {one}s"


def _clipped(audio: np.ndarray, core) -> list[dict[str, Any]]:
    found = core.find({"tool": "declip"}, audio)
    out = []
    for group in _passages(found["marks"]):
        samples = sum(m["strength"] for m in group)
        if samples < 6:
            continue
        levels = [v for v in (found["info"]["level_up_db"], found["info"]["level_down_db"]) if v is not None]
        at, end = group[0]["at"], group[-1]["end"]
        out.append(_item(
            "declip", at, end, samples, _confidence(len(group), 1, 8),
            f"Clipped at {max(levels):.1f} dB: {_count(len(group), 'flat top')}",
            {"only": [[round(at, 4), round(end, 4)]]},
            [(m["at"], m["end"]) for m in group],
        ))
    return out


def _of_a_note(power: np.ndarray, step: float, line: float, base: float) -> bool:
    """True when the line at `line` Hz is an overtone of a stronger tone that is no multiple of the mains."""

    def top(hz: float, reach: float) -> float:
        return float(power[max(1, int((hz - reach) / step)) : int((hz + reach) / step) + 2].max())

    own = top(line, max(0.4, 0.003 * line))
    for n in range(2, 25):
        root = line / n
        if root < 30.0:
            break
        if round(root / base) and abs(root - base * round(root / base)) < 0.6:
            continue
        reach = max(0.4, 0.004 * root)
        if top(root, reach) >= 3.0 * own:
            return True
    return False


def _hum_lines(mono: np.ndarray, lines: list[float], base: float) -> tuple[list[int], bool]:
    """Which of `lines` stay when the played notes are left aside, and whether they are heard with nothing else playing.

    Held notes can sit still on a multiple of the mains, and exact repeats leave steady lines there too. Mains
    hum is no overtone of a played tone and goes on through the pauses between notes."""
    heard = np.flatnonzero(np.abs(mono) > 1e-6)
    mono = mono[heard[0] : heard[-1] + 1].astype(np.float64)
    size = 1 << 17
    hop = size // 2
    window = np.hanning(size)
    starts = range(0, max(1, len(mono) - hop), hop)
    power = 0.0
    for at in starts:
        piece = mono[at : at + size]
        power = power + np.abs(np.fft.rfft(piece * window[: len(piece)], size)) ** 2
    frame = S // 50
    count = max(1, len(mono) // frame)
    frames = mono[: count * frame]
    rms = np.sqrt(np.mean(frames.reshape(count, -1) ** 2, axis=1)) if len(frames) >= frame else np.zeros(1)
    quiet = np.sort(np.argsort(rms, kind="stable")[: max(16, count * 2 // 25)])
    paused = np.zeros(len(mono), bool)
    for i in quiet:
        paused[i * frame : (i + 1) * frame] = True
    block, t = S // 2, np.arange(len(mono)) / S
    kept, level = [], 0.0
    for k, line in enumerate(lines):
        if _of_a_note(power, S / size, line, base):
            continue
        turned = mono * np.exp(-2j * np.pi * line * t)
        inside, all_of = [], []
        for at in range(0, len(mono), block):
            pause = paused[at : at + block]
            if pause.sum() < frame:
                continue
            piece = turned[at : at + block]
            inside.append(2 * abs(piece[pause].mean()))
            all_of.append(2 * abs(piece.mean()))
        if inside and np.median(inside) >= 0.5 * np.median(all_of):
            kept.append(k)
            level += float(np.median(all_of)) ** 2 / 2
    # A pause is clearly quieter than the rest; a recording that is mostly the hum needs none.
    alone = float(np.median(rms[quiet])) <= 0.5 * float(np.median(rms)) or level >= 0.5 * float(np.mean(mono**2))
    return kept, alone


def _hum(audio: np.ndarray, core) -> list[dict[str, Any]]:
    found = core.find({"tool": "hum"}, audio)
    if not found["marks"]:
        return []
    info, mark = found["info"], found["marks"][0]
    found_hz = float(info["found_hz"])
    overtones = sorted({int(v) for v in info["overtones"]})
    lines, heard = _hum_lines(audio.mean(axis=1), [found_hz * k for k in overtones], float(info["base_hz"]))
    kept = [overtones[i] for i in lines]
    # Hum shows at the mains or a low multiple of it; high lines on their own are tones.
    if not kept or kept[0] > 5:
        return []
    drift = f", wandering by {info['drift_hz']:.2f} Hz" if info["drift_hz"] >= 0.05 else ""
    sure = _confidence(len(kept), 1, 4)
    params = {"base": str(int(info["base_hz"]))}
    if overtones[-1] > kept[-1]:
        # Stop below the lines that belong to notes, so the repair leaves them alone.
        params["harmonics"] = kept[-1]
    item = _item(
        "hum", mark["at"], mark["end"], mark["strength"], sure if heard else min(sure, 0.3),
        f"Mains hum at {found_hz:.2f} Hz{drift} ({_count(len(kept), 'overtone')})"
        + ("" if heard else ", but it was not heard in a pause, so it could be a played note"),
        params,
    )
    item["hz"] = [round(found_hz * k, 2) for k in kept]
    return [item]


def _levels(mono: np.ndarray, size: int) -> np.ndarray:
    frames = len(mono) // size
    power = np.mean(mono[: frames * size].reshape(frames, size).astype(np.float64) ** 2, axis=1)
    return 10 * np.log10(power + 1e-20)


def _runs(indices: list[int]) -> list[list[int]]:
    out: list[list[int]] = []
    for i in indices:
        if out and i == out[-1][-1] + 1:
            out[-1].append(i)
        else:
            out.append([i])
    return out


def _noise(audio: np.ndarray, core, repaired: bool = False) -> list[dict[str, Any]]:
    """Noise is reported only when the quietest moments are noise and nothing else:
    broad, steady, and loud enough to be heard. Under a noise repair what is found
    is what the repair left, said with its level and not rated as a new fault."""
    mono = audio.mean(axis=1)
    size = S // 20
    level = _levels(mono, size)
    heard = level[level > -110]
    if len(heard) < 10:
        return []
    low, loud = np.percentile(heard, [3, 95])
    if low < -78 or loud - low < 6:
        # Too quiet to matter, or nothing ever pauses, so nothing can be measured.
        return []
    quiet = [i for i, v in enumerate(level) if -110 < v <= low + 3]
    if len(quiet) < max(5, len(heard) // 40):
        return []
    window = np.hanning(size)
    spectrum = np.mean([np.abs(np.fft.rfft(mono[i * size:(i + 1) * size] * window)) ** 2 for i in quiet], axis=0)
    band = spectrum[int(200 * size / S): int(14000 * size / S)] + 1e-20
    # 1 for white noise, near 0 for tones.
    flat = float(np.exp(np.mean(np.log(band))) / np.mean(band))
    steady = float(np.std(level[quiet]))
    if flat < 0.12 or steady > 2.0 or loud - low > 55:
        return []
    found = core.find({"tool": "denoise"}, audio)
    if not found["marks"]:
        return []
    item = _item(
        "denoise", 0.0, len(audio) / S, loud - low, _confidence(flat * 3 + (2 - steady) / 2, 0.6, 2.4),
        f"Steady noise at {low:.0f} dB, {loud - low:.0f} dB under the loud parts", {},
        # Marked where it can be heard by itself: the pauses it was measured in.
        [(group[0] * size / S, (group[-1] + 1) * size / S) for group in _runs(quiet)],
    )
    if repaired:
        del item["confidence"]
        item["left_db"] = round(float(low))
        item["text"] = (f"Noise left after repair: {-item['left_db']} dB below full scale. "
                        "A noise repair is already on this clip; a second one is rarely needed.")
    return [item]


def _clicks(audio: np.ndarray, core, avoid: list[tuple[float, float]]) -> list[dict[str, Any]]:
    marks = core.find({"tool": "clicks"}, audio)["marks"]
    # Flat tops have corners that look like clicks; they belong to declip.
    marks = [m for m in marks if m["strength"] >= 14 and not any(m["at"] < b and m["end"] > a for a, b in avoid)]
    if not marks:
        return []
    seconds = len(audio) / S
    if len(marks) / seconds >= CRACKLE_PER_S:
        return [_item(
            "clicks", marks[0]["at"], marks[-1]["end"], len(marks) / seconds, _confidence(len(marks) / seconds, 2, 20),
            f"Crackle: about {len(marks) / seconds:.0f} ticks a second", {"kind": "crackle"},
            [(m["at"], m["end"]) for m in marks],
        )]
    out = []
    for group in _passages(marks):
        at, end = group[0]["at"], group[-1]["end"]
        strongest = max(m["strength"] for m in group)
        out.append(_item(
            "clicks", at, end, strongest, _confidence(strongest, 14, 40), _count(len(group), "click"),
            {"only": [[round(m["at"], 5), round(m["end"], 5)] for m in group]},
            [(m["at"], m["end"]) for m in group],
        ))
    return out


def _squeaks(audio: np.ndarray, core) -> list[dict[str, Any]]:
    return [
        _item(
            "guitar", m["at"], m["end"], m["strength"], _confidence(m["strength"], 6, 20), "Finger squeak",
            {"only": [[round(m["at"], 4), round(m["end"], 4)]]},
        )
        for m in core.find({"tool": "guitar"}, audio)["marks"]
    ]


def find(
    audio: np.ndarray,
    clip: dict[str, Any] | None = None,
    tools: list[str] | None = None,
    core=None,
    cache_dir: Path | None = None,
    other: repair_steps.Other | None = None,
) -> list[dict[str, Any]]:
    """Problems in `audio` (the whole recording, frames x 2), as the clip's repairs
    leave it, in the order they should be fixed. Noise left after a noise repair
    comes last."""
    core = core or repair_steps.engine()
    wanted = KINDS if tools is None else tuple(tools)
    unknown = [t for t in wanted if t not in KINDS + ASKED]
    if unknown:
        raise ValueError(f"Problems can be looked for with {', '.join(KINDS + ASKED)}")
    heard = repair_steps.source(np.ascontiguousarray(audio, dtype=np.float32), clip or {}, cache_dir, core, other)
    out: list[dict[str, Any]] = []
    left: list[dict[str, Any]] = []
    cleaned = any(s.get("tool") == "denoise" and s.get("on", True) for s in (clip or {}).get("repair") or [])
    if "declip" in wanted:
        out += _clipped(heard, core)
    if "hum" in wanted:
        out += _hum(heard, core)
    if "denoise" in wanted:
        (left if cleaned else out).extend(_noise(heard, core, cleaned))
    if "clicks" in wanted:
        out += _clicks(heard, core, [(i["at"], i["end"]) for i in out if i["tool"] == "declip"])
    if "guitar" in wanted:
        out += _squeaks(heard, core)
    return out + left
