"""Run the real local detector, default forest and ONNX inference on newly synthesized notes.

Requires the already verified optional Note Check runtime in PAWMUSIC_NOTECHECK_HOME.
Produces no audio files, does no network IO and does not open a song.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import note_check as check


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def probe(kind, pitches):
    sr = 44100
    waveform = np.zeros(3 * sr, dtype=np.float32)
    notes = []
    for index, key in enumerate(pitches):
        onset = 0.25 + 0.75 * index
        t = np.arange(sr // 2, dtype=np.float64) / sr
        phase = 2 * np.pi * 440 * 2 ** ((key - 69) / 12) * t
        sound = (np.sin(phase) + 0.28 * np.sin(2 * phase) + 0.09 * np.sin(3 * phase))
        envelope = np.minimum(1, 200 * t) * np.minimum(1, 80 * (0.5 - t)) * np.exp(-3.0 * t)
        start = int(onset * sr)
        waveform[start:start + len(t)] = 0.5 * sound * envelope
        notes.append(dict(beat=2 * onset, dur=1.0, pitch=key))
    # No injected transcriber or forest. The product path loads both its .onnx and its .npz.
    result = check.check(waveform, sr, notes, 120, kind, offset_s=0.0)
    if (result["instrument"] != kind or not result["measured"] or len(result["notes"]) != len(notes)
            or not any(n["verdict"] == "supported" for n in result["notes"])):
        raise ValueError(f"No usable note verdicts for {kind}")
    json.dumps(result, allow_nan=False)
    return {key: result[key] for key in ("counts", "instrument", "offset_s")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if not check.status()["installed"]:
        parser.error("Provide the approved local optional runtime and the packaged forest first")
    if digest(check._model_path()) != check.MODEL["sha256"]:
        parser.error("The local ONNX file differs from its pin")
    result = {"npz_sha256": digest(check.FOREST), "onnx_sha256": digest(check._model_path()),
              "code_sha256": digest(Path(check.__file__)), "probe_sha256": digest(Path(__file__)), "checks": []}
    for kind in check.INSTRUMENTS:
        row = probe(kind, (45, 50, 48) if kind == "bass" else (62, 67, 65))
        print(kind, row["counts"], flush=True)
        result["checks"].append(row)
    with args.out.open("x", encoding="utf-8", newline="\n") as out:
        json.dump(result, out, sort_keys=True, indent=2)
        out.write("\n")


if __name__ == "__main__":
    main()
