"""Fetch the openly licensed recordings the yardstick uses, into
PAWMUSIC_YARDSTICK_DATA (default ~/.cache/pawmusic-yardstick). Nothing of it is
committed or shipped.

    VocalSet 1.1            CC BY 4.0   J. Wilkins, P. Seetharaman, A. Wahl, B. Pardo
                                        https://zenodo.org/records/1442513
    GuitarSet (mic)         CC BY 4.0   Q. Xi, R. Bittner, J. Pauwels, X. Ye, J. P. Bello
                                        https://zenodo.org/records/3371780
    VSCO 2 Community Ed.    CC0 1.0     https://github.com/sgossner/VSCO-2-CE
"""

from __future__ import annotations

import hashlib
import subprocess
import urllib.request
import zipfile

import sounds as S

ZIPS = {
    "vocalset": ("https://zenodo.org/api/records/1442513/files/VocalSet11.zip/content", "df3dbe37b3dd840dce4bf7a4d2545d36daf38abc63a368f0e2003764aa7fa124"),
    "guitarset": ("https://zenodo.org/api/records/3371780/files/audio_mono-mic.zip/content", "237cdc58353d25c3c9683f4565a0f1cf2db30a9051abca545a919f8f1296dc28"),
}
VSCO = ("https://github.com/sgossner/VSCO-2-CE", "440300901dfe9275fd84e0b7763af1f8443ae62e")
VSCO_PATHS = ["LICENSE", "Strings/Violin Section/susVib", "Strings/Cello Section/susvib", "Brass/Trumpet/sus", "Brass/F Horn/sus",
              "Woodwinds/Flute/susvib", "Keys/Upright Nr1"]
VSCO_PERCUSSION = ("BDrumNewhit", "Snare2-Hit", "cymbal", "Tamb1-Hit", "Conga-", "Tumba", "Quinto")


def fetch_zip(name: str, url: str, want: str) -> None:
    folder = S.DATA / name
    done = folder / ".done"
    if done.exists():
        return
    folder.mkdir(parents=True, exist_ok=True)
    archive = next(folder.glob("*.zip"), folder / "download.zip")
    if not archive.exists():
        print("fetching", name)
        urllib.request.urlretrieve(url, archive)
    found = hashlib.sha256()
    with open(archive, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 22), b""):
            found.update(block)
    if found.hexdigest() != want:
        raise SystemExit(f"{name}: the download does not match its recorded digest")
    with zipfile.ZipFile(archive) as z:
        for member in z.infolist():
            path = member.filename
            if path.endswith(".wav") and "__MACOSX" not in path and ".." not in path and not path.startswith("/"):
                z.extract(member, folder)
    archive.unlink()
    done.write_text("ok", encoding="utf-8")


def fetch_vsco() -> None:
    folder = S.DATA / "vsco"
    if (folder / ".done").exists():
        return
    if not (folder / ".git").exists():
        subprocess.run(["git", "clone", "-q", "--filter=blob:none", "--no-checkout", VSCO[0], str(folder)], check=True)
    listed = subprocess.run(["git", "-C", str(folder), "ls-tree", "-r", "--name-only", VSCO[1]], check=True, capture_output=True, text=True).stdout.splitlines()
    drums = [p for p in listed if p.startswith("Percussion/") and p.count("/") == 1 and p.split("/")[1].startswith(VSCO_PERCUSSION) and p.endswith(".wav")]
    subprocess.run(["git", "-C", str(folder), "checkout", "-q", VSCO[1], "--", *VSCO_PATHS, *drums], check=True)
    (folder / ".done").write_text("ok", encoding="utf-8")


if __name__ == "__main__":
    for name, (url, digest) in ZIPS.items():
        fetch_zip(name, url, digest)
    fetch_vsco()
    print("recordings are in place")
