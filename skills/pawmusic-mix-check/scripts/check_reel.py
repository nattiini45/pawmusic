"""Verify the cue order of an integer PCM listening file, without disclosing source names."""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path, PureWindowsPath
import re

import numpy as np
import soundfile as sf


@dataclass(frozen=True)
class Cue:
    label: str
    source: str
    sha256: str
    first: int
    frames: int
    at: int

    def validate(self, position, used):
        if not isinstance(self.label, str) or not re.fullmatch(r"[a-zA-Z0-9_-]+", self.label):
            raise ValueError("Invalid cue label")
        key = self.label.casefold()
        if key in used:
            raise ValueError("Duplicate cue label")
        used.add(key)
        if not all(type(v) is int and v >= 0 for v in (self.first, self.at, self.frames)):
            raise ValueError("Expected integer frame offsets and lengths")
        if self.at != position or self.frames == 0:
            raise ValueError("Cues must be nonempty and contiguous")
        if (not isinstance(self.source, str) or not re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9 _.-]*\.(wav|flac)",
                                                                self.source, re.IGNORECASE | re.ASCII)
                or PureWindowsPath(self.source).is_reserved()):
            raise ValueError("Source must be a local WAV or FLAC filename")
        if not isinstance(self.sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", self.sha256):
            raise ValueError("Invalid source digest")

    def compare(self, output, folder, reel):
        path = folder / self.source
        if not path.is_file() or path.is_symlink() or path.samefile(reel):
            raise ValueError("An independent regular source file is required")
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != self.sha256:
                raise ValueError(f"{self.label} source digest changed")
            stream.seek(0)
            with sf.SoundFile(stream) as origin:
                if format_id(origin) != format_id(output):
                    raise ValueError(f"{self.label} PCM format differs")
                if self.first + self.frames > origin.frames:
                    raise ValueError("Cue runs past the source")
                origin.seek(self.first)
                for offset in range(0, self.frames, 32768):
                    size = min(32768, self.frames - offset)
                    lhs, rhs = [file.read(size, dtype="int32", always_2d=True) for file in (origin, output)]
                    if min(len(lhs), len(rhs)) != size:
                        raise ValueError("Incomplete audio")
                    bad = np.flatnonzero((lhs != rhs).any(axis=1))
                    if bad.size:
                        raise ValueError(f"{self.label} PCM differs at frame {self.at + offset + int(bad[0])}")


def format_id(audio):
    if audio.format not in {"WAVEX", "WAV", "FLAC"} or audio.subtype not in {"PCM_24", "PCM_16"}:
        raise ValueError("Use lossless 16-bit or 24-bit PCM")
    return audio.samplerate, audio.channels, audio.subtype


def parse_cue(items):
    values = dict(items)
    if len(values) != len(items) or values.keys() != Cue.__annotations__.keys():
        raise ValueError("Invalid or repeated cue fields")
    return Cue(**values)


def verify(plan: Path, reel: Path):
    cues = json.loads(plan.read_bytes(), object_pairs_hook=parse_cue)
    if not isinstance(cues, list) or not cues or not all(isinstance(item, Cue) for item in cues):
        raise ValueError("Provide at least one cue")
    used = set()
    length = 0
    for cue in cues:
        cue.validate(length, used)
        length += cue.frames
    with sf.SoundFile(reel) as output:
        rate, _, _ = format_id(output)
        if length != len(output):
            raise ValueError("Reel duration differs from the cue list")
        for cue in cues:
            cue.compare(output, plan.parent, reel)
    return len(cues), length, rate


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("plan", type=Path)
    cli.add_argument("reel", type=Path)
    args = cli.parse_args()
    try:
        count, total, rate = verify(args.plan, args.reel)
    except (OSError, sf.SoundFileError):
        cli.error("A required file could not be opened")
    except ValueError as exc:
        cli.error(str(exc))
    print(f"PCM verified for {count} cues over {total} frames at {rate} Hz.")
