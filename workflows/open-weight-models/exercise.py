"""Generate and validate the original diagnostic exercise with the actual pawmusic CLI."""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
COLOURS = ("dry piano", "soft struck keys", "muted strings", "short plucks", "sine tones",
           "marimba", "wooden percussion", "glassy bells", "pizzicato strings")


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def cli(*args):
    return subprocess.check_output([sys.executable, "-B", ROOT / "Tools/paw.py", *args], cwd=ROOT, text=True)


def exercise():
    with tempfile.TemporaryDirectory() as work:
        midi = Path(work) / "Exercise.mid"
        score = HERE / "Exercise.abc"
        cli("midi", "abc-to-midi", score, midi)
        check = json.loads(cli("midi", "validate", midi))
        if not check["valid"]:
            raise ValueError("Invalid reference exercise")
        sys.path.insert(0, str(ROOT / "Tools"))
        import midi_ops
        doc = midi_ops.read_midi(midi)
        notes = [[note.start_beat, note.dur_beat, note.pitch, note.velocity] for note in doc.notes]
        if doc.bpm != 96 or not notes or max(start + length for start, length, _, _ in notes) > 32:
            raise ValueError("Unexpected tempo, length or empty exercise")
        trials = [{"id": f"{code}{i:02}", "model": code, "seconds": 20, "seed": 31000 + i,
                   "text": f"Instrumental interval exercise, {colour}, 96 bpm, leave the written rests audible."}
                  for code in ("A", "Y") for i, colour in enumerate(COLOURS, 1)]
        raw = midi.read_bytes()
        proof = dict(abc_sha256=sha(score.read_bytes()), midi_sha256=sha(raw), bpm=doc.bpm, bars=8, seconds=20,
                     notes=len(notes), first_beat=notes[0][0], last_release=max(row[0] + row[1] for row in notes),
                     event_sha256=sha(json.dumps(notes, separators=(",", ":")).encode()),
                     accepted_by="paw.py midi abc-to-midi and midi validate", external_inference=False)
        return {"Exercise.mid": raw, "Trials.json": (json.dumps(trials, indent=2) + "\n").encode(),
                "exercise-proof.json": (json.dumps(proof, indent=2, sort_keys=True) + "\n").encode()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()
    outputs = exercise()
    files = ("Exercise.abc", *outputs, "exercise.py", "models.json", "render.py", "setup.py", "run_audition.ipynb", "README.md")
    if args.write:
        for name, raw in outputs.items():
            (HERE / name).write_bytes(raw)
    for name, raw in outputs.items():
        if (HERE / name).read_bytes() != raw:
            raise ValueError("Exercise differs from source: " + name)
    sums = "".join(f"{sha((HERE / name).read_bytes())}  {name}\n" for name in sorted(files))
    if args.write:
        (HERE / "SHA256SUMS.txt").write_text(sums, encoding="utf-8", newline="\n")
    if (HERE / "SHA256SUMS.txt").read_bytes() != sums.encode():
        raise ValueError("Workflow checksum mismatch")
    print(outputs["exercise-proof.json"].decode())


if __name__ == "__main__":
    main()
