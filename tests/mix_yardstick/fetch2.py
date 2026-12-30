"""Fetch the further openly licensed material the second yardstick and the mix
model use, into PAWMUSIC_YARDSTICK_DATA. Run fetch.py first. Nothing of it is
committed or shipped; SOURCES.md lists each set with its licence and authors.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import hashlib
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import time
import urllib.parse
import urllib.request
import zipfile

import sounds as S

# set -> (repository, pinned commit, which files)
REPOS = {
    "virtuosity": ("https://github.com/sfzinstruments/virtuosity_drums", "9f04cf9a734527edfbb0a4eee1f674e45bbf71bc",
                   r"Samples/(kickmic/kick|snaremic/snare|oh/(hh|ride|crash|htom|ltom|snare|kick))/[^/]+\.flac$|Samples/perc/close/(conga|bongoh|bongol|tumba|cabasa|shaker|tambourine|cowbell)/"),
    "gogodze": ("https://github.com/sfzinstruments/karoryfer.gogodze-phu-vol-ii", "69a0274cdc39c99c3098cde1bc3789690de86d62",
                r"Samples/(kick_mic/ks|snare_mic/se|oh_mic/(hh|hc|ho|th|tl))_vl\d+_rr[12]\.wav$"),
    "muldjord": ("https://github.com/sfzinstruments/DrumGizmo.MuldjordKit", "fc165714974aa843125ce88597f341b31376e1d5", r"\.(wav|flac)$"),
    "bigrusty": ("https://github.com/sfzinstruments/karoryfer.big-rusty-drums", "f07ce00df34a46b6b08375be56fe116cf15782bc",
                 r"Samples/kick_24/kick/kick/k_vl\d+_rr1\.flac$|Samples/(snare_14/center|tom_15/center|tom_18/center|hihat_14|ride_22|crash_17)/.*(vl\d+_rr1)\.flac$"),
    "growlybass": ("https://github.com/sfzinstruments/karoryfer.growlybass", "4f483268fc66b5a6d5781d421c0d11b8d08d3fc6", r"^sustain/.*_(mf|f|ff|p)_rr1\.wav$"),
    "swagbass": ("https://github.com/sfzinstruments/karoryfer.swagbass", "9d10fcae71af1975988ddecd5af1c95d372c7355", r"^notes/.*_rr1\.wav$"),
    "pastabass": ("https://github.com/sfzinstruments/karoryfer.pastabass", "90135cd026db5d4fa0fe538240b4203f085f5244", r"^samples/.*_vl\d_rr1\.wav$"),
    "fashionbass": ("https://github.com/sfzinstruments/karoryfer.fashionbass", "0703973b300a6bacb837602be9b588ab64732a72", r"^notes/.*_(mf|f|ff|p)_rr1\.wav$"),
    "blueblack": ("https://github.com/sfzinstruments/karoryfer.black-and-blue-basses", "6e7d674cdb41be7a54dbccb15472401ad01099b9",
                  r"^Samples/(darkblack|babyblue)/reg/.*_(mf|f|mp)_rr1\.wav$"),
    "salamander": ("https://github.com/sfzinstruments/SalamanderGrandPiano", "3382bf9496bba2486f5ab0de55a264d1dfc38404", r"^Samples/[A-G]#?\dv(6|10|13)\.flac$"),
    "quartets": ("https://github.com/OpenScore/StringQuartets", "2614b0b2958dd1ce3f52e172a43e5f4d0e29570f", r"\.mscx$"),
}
VSCO_MORE = ["Strings/Viola Section/susvib", "Strings/Solo Violin/Arco Vib", "Strings/Solo Contrabass/SusVib", "Brass/Tenor Trombone/sus", "Brass/Tuba/sus",
             "Woodwinds/Oboe/Sus", "Woodwinds/Clarinet/susLong", "Woodwinds/Bassoon/sus"]
# file -> (address, sha256, or "" to print it)
FILES = {
    "tinysol": ("https://zenodo.org/api/records/3685367/files/TinySOL.tar.gz/content", ""),
    "gmd": ("https://storage.googleapis.com/magentadata/datasets/groove/groove-v1.0.0-midionly.zip", ""),
}


def download(url: str, path: Path, headers: dict | None = None) -> None:
    for attempt in range(6):
        try:
            request = urllib.request.Request(url, headers=headers or {})
            with urllib.request.urlopen(request, timeout=120) as reply:
                path.write_bytes(reply.read())
            return
        except OSError:
            if attempt == 5:
                raise
            time.sleep(2 ** attempt)


def fetch_repo(name: str, url: str, commit: str, pattern: str) -> None:
    folder = S.DATA / name
    if (folder / ".done").exists():
        return
    index = folder / "index.git"
    if not index.exists():
        subprocess.run(["git", "clone", "-q", "--bare", "--filter=blob:none", url, str(index)], check=True)
    listed = subprocess.run(["git", "-C", str(index), "ls-tree", "-r", "--name-only", "-z", commit], check=True, capture_output=True).stdout
    names = [p for p in listed.decode("utf-8", "surrogateescape").split("\0") if p]
    wanted = [p for p in names if re.search(pattern, p)]
    if not wanted:
        raise SystemExit(f"{name}: nothing matches {pattern}")
    wanted += [p for p in names if re.match(r"(?i)license(\.txt)?$", p)]
    raw = url.replace("https://github.com/", "https://raw.githubusercontent.com/") + "/" + commit + "/"

    def one(path: str) -> None:
        target = folder / path
        if ".." in Path(path).parts or path.startswith("/") or target.exists():
            return
        target.parent.mkdir(parents=True, exist_ok=True)
        download(raw + urllib.parse.quote(path), target.with_name(target.name + ".part"))
        target.with_name(target.name + ".part").replace(target)

    with ThreadPoolExecutor(16) as pool:
        list(pool.map(one, wanted))
    shutil.rmtree(index)
    (folder / ".done").write_text(f"{len(wanted)} files\n", encoding="utf-8")
    print(name, len(wanted), "files", flush=True)


def fetch_in_parts(url: str, path: Path, parts: int = 12) -> None:
    """A large download over several connections, where the server allows ranges."""
    with urllib.request.urlopen(urllib.request.Request(url, headers={"Range": "bytes=0-0"}), timeout=120) as reply:
        total = reply.headers.get("Content-Range", "/0").rsplit("/", 1)[-1]
    size = int(total) if total.isdigit() else 0
    if size < 1 << 24:
        download(url, path)
        return
    step = size // parts + 1
    pieces = [path.with_name(f"{path.name}.{i}") for i in range(parts)]

    def one(i: int) -> None:
        low, high = i * step, min(size, (i + 1) * step) - 1
        if not (pieces[i].exists() and pieces[i].stat().st_size == high - low + 1):
            download(url, pieces[i], {"Range": f"bytes={low}-{high}"})

    with ThreadPoolExecutor(parts) as pool:
        list(pool.map(one, range(parts)))
    with open(path, "wb") as out:
        for piece in pieces:
            out.write(piece.read_bytes())
            piece.unlink()


def fetch_file(name: str, url: str, want: str) -> None:
    folder = S.DATA / name
    if (folder / ".done").exists():
        return
    folder.mkdir(parents=True, exist_ok=True)
    archive = folder / "download"
    fetch_in_parts(url, archive)
    found = hashlib.sha256(archive.read_bytes()).hexdigest()
    if want and found != want:
        raise SystemExit(f"{name}: the download does not match its recorded digest")
    print(name, "sha256", found)
    if "tar" in url:
        with tarfile.open(archive) as t:
            t.extractall(folder, filter="data")
    else:
        with zipfile.ZipFile(archive) as z:
            for member in z.infolist():
                if ".." not in member.filename and not member.filename.startswith("/"):
                    z.extract(member, folder)
    archive.unlink()
    (folder / ".done").write_text(found + "\n", encoding="utf-8")


def fetch_vsco_more() -> None:
    folder = S.DATA / "vsco"
    if (folder / ".done2").exists():
        return
    subprocess.run(["git", "-C", str(folder), "checkout", "-q", "440300901dfe9275fd84e0b7763af1f8443ae62e", "--", *VSCO_MORE], check=True)
    (folder / ".done2").write_text("ok", encoding="utf-8")


if __name__ == "__main__":
    import fetch

    for name, (url, digest) in fetch.ZIPS.items():
        done = S.DATA / name / ".done"
        if not done.exists():
            (S.DATA / name).mkdir(parents=True, exist_ok=True)
            fetch_in_parts(url, S.DATA / name / "download.zip")
    fetch.fetch_vsco()
    for name, (url, digest) in fetch.ZIPS.items():
        fetch.fetch_zip(name, url, digest)
    fetch_vsco_more()
    for name, (url, want) in FILES.items():
        fetch_file(name, url, want)
    for name, (url, commit, pattern) in REPOS.items():
        fetch_repo(name, url, commit, pattern)
    print("material is in place")
