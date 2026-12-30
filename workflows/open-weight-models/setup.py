"""Check an operator-supplied runtime. No network, installer or acceptance of terms."""

import argparse
import hashlib
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
MODELS = json.loads((HERE / "models.json").read_text(encoding="utf-8"))["models"]


def verify(home: Path, family: str):
    home = home.resolve(strict=True)
    if family == "A":
        required = ("acemusic", "models/lm", "models/dit", "models/decoder")
    elif family == "Y":
        required = ("bin/yue-synth", "ftw.gguf", "vae.gguf")
    else:
        raise ValueError("Select exactly one local runtime")
    for item in required:
        path = (home / item).resolve(strict=True)
        if not path.is_relative_to(home):
            raise ValueError("The selected component must stay under the operator's runtime")
        if item.startswith("models/"):
            if not path.is_dir() or not any(path.iterdir()):
                raise ValueError("Missing local model folder")
        elif not path.is_file():
            raise ValueError("Missing local file")
    if family == "Y":
        for name, spec in zip(("ftw.gguf", "vae.gguf"), MODELS[1:3], strict=True):
            with (home / name).open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != spec["sha256"]:
                    raise ValueError("Local file does not match the recorded revision: " + name)
    return list(required)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("home", type=Path)
    parser.add_argument("family", choices=["A", "Y"])
    args = parser.parse_args()
    print("Local layout checked. Verify the executable, model revision and terms separately.")
    print(*verify(args.home, args.family), sep="\n")
