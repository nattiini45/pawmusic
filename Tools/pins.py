"""Content pins for the portable runtime, shared by setup and packaging."""

import hashlib
import json
from layout import ROOT

lock = ROOT / "runtime.lock.json"
refs = json.loads((ROOT / "sources.json").read_text(encoding="utf-8"))


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()
