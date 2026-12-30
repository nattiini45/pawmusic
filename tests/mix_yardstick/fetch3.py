"""Fetch the recordings of the third yardstick into PAWMUSIC_YARDSTICK_DATA. None
of them was used to train the mix model or to develop the rules. Nothing of them
is committed or shipped; tests/mix_model/SOURCES.md lists licences and authors.
"""

from __future__ import annotations

import csv
import hashlib

import numpy as np

import fetch2 as F
import sounds as S

_HITS = "Idiophones/Struck Idiophones/(Cabasa|Claves|Cowbells|Guiro|Shaker, Large|Shaker, Small|Tambourine 1|Tambourine 2|Woodblock)"
_SKINS = "Membranophones/Struck Membranophones/(Bongos|Conga|Darbuka|Frame Drum)"

# set -> (repository, pinned commit, which files)
REPOS = {
    "third-nakeddrums": ("https://github.com/sfzinstruments/WilkinsonAudio.NakedDrums", "407732a548606ac715ad8f3fbac63d9f4df77c0d",
                         r"(-OH_Black_D2_\d0_one-(H05H|35AH|YFZG|DSR6|Q5Q2|UD4F|ZUBL|YSQC|HF7Z|QGEQ)"
                         r"|-OH_D3_\d0_one-(K58E|SCPM|E1OL|C75T|6XRU|G8NW|9AG1|OJXT|AATE|MKLJ|K1TI|AW1C|38X2|1KRF|ZWA5)"
                         r"|OH_D3_\d0_one-(KXMA|NF8L|2HUY|H2DR|CX1I|W5TF)|OH_A2_\d0_one-(CWG6|4I2D|PF2U)"
                         r"|OH_F2_\d0_one-(UFYV|GZYD|KL3V)|OH_D2_\d0_one-(KK98|ZD4X|AB2U))\.flac$"),
    "third-smdrums": ("https://github.com/sfzinstruments/SMDrums", "32cfbff5df7f33226dfd64d021a58beed8c71ba6",
                      r"(Kik_Stereo|Snare65_Reg_Stereo|Toms_Stereo/Tom[1-4]|Hi-Hat \(Samples\)/(01 Hat Tight 1|03 Hat, Open)"
                      r"|Ride 17 \(Samples\)|Crash 16 \(Samples\))/RR1/.*\.wav$"),
    "third-vcsl": ("https://github.com/sgossner/VCSL", "c1ea7bcc3c7309650ab0da9d15c9cd1fbc4a4c7e",
                   rf"^({_HITS}|{_SKINS})/[^/]+\.wav$"
                   r"|Grand Piano, Kawai/Sustains/.*_v[23]_rr1_.*\.wav$"
                   r"|Tenor Saxophone/Non-Vibrato/.*_vl3_rr1\.wav$|(Alto|Tenor) Recorder/SusVib/.*_rr1_.*\.wav$"),
    "third-lieder": ("https://github.com/OpenScore/Lieder", "38c5db510224d9facdc4b08d741fc788cfb58ea8",
                     r"(lc5079539|lc6247913|lc6650166|lc5908953|lc5092551|lc6215563|lc6609481|lc6650388|lc6210474|lc6679725)\.mscx$"),
}
ARCHIVES = {
    "third-metabass": ("https://github.com/facebookincubator/Meta-open-sound/releases/download/meta-electric-bass-v1.0.0/meta-open-sound-meta-electric-bass-wav.zip",
                       "8716e83cd2047b5e8fa6b2a39fbd73f1518bcb53d14edeb38844077fad7719df"),
    "third-vocadito": ("https://zenodo.org/api/records/5578807/files/vocadito.zip/content",
                       "e0d6b99d3f9c594afe5ae5c4d7bdacebe569e53b809e90b89d1c771c4f9990e3"),
}
# Five guitar dataset (Zenodo 4988354), direct recordings.
GUITAR = {
    "Lily_Eastman_108_DI.wav": "fc8e273f4248026e4fabd3e59295959caf6f2878695b38ecb18af428421ae0f7",
    "Lily_Epiphone_108_DI.wav": "17e7f7f2faa826ce876102958a60ee4f1249d624959f8b248f9615f7abc06277",
    "Lily_Ibanez_108_DI.wav": "34998b3e3042d593dcb05aa685e50f4311fc4735a7cfe297638d41de8e6d1835",
    "Lily_Larrivee_108_DI.wav": "f4641682c8e706e4f8215cdcd0abdcbb0386f4d5e53e29fe0d8af60bb71cd9e0",
    "Lily_Telecaster_108_DI.wav": "29f5a700b1f221c518eaa8f57e4fdfdf1e794619d526f8900d7371c0420ce3ef",
    "Mountain_Eastman_104_DI.wav": "f63358ae8c5a9eca761bb4c14be10b2a82dce54532738ce66c53c38a7def3c5e",
    "Mountain_Epiphone_104_DI.wav": "c3e73c601816d913f2e9e17371dcd3bcf5405ce986e95044c70065779584d992",
    "Mountain_Ibanez_104_DI.wav": "0a5972e828af30e80e59a20d56cff45b33a90c537a7b78e42f71d2df3ac5cb86",
    "Mountain_Larrivee_104_DI.wav": "3db7d157530dc159407728f4a8a630a9f3bc898190b755d6cad9c816748839f0",
    "Mountain_Telecaster_104_DI.wav": "edfe0e5baffd078187d6fed9a3a36e3decaecf96e3aa4a1ebbb662ec9d9f830b",
    "Train_Eastman_112_DI.wav": "cf74687fe7ced303761d2d5a33fcdc92e99fbd08de1cea9b2b098cb6195fe1c6",
    "Train_Epiphone_112_DI.wav": "749760c96baf8bc9152d21b1498ddb09f8b80166c19dd51b547162d519011feb",
    "Train_Ibanez_112_DI.wav": "a22c992516a3d3e6a585b8dd92bfeca622ce6fa92f029220538892277ed2adda",
    "Train_Larrivee_112_DI.wav": "7e7cd015e2e5ae017d586aa6f8219a1f2225cf0dc76dc67483ead12374a8e1d6",
    "Train_Telecaster_112_DI.wav": "d177f414428d50e05ae98d5dd17bdb1b1ea87552e131eaee80c519d785ccadbc",
}


def guitars() -> None:
    folder = S.DATA / "third-fiveguitar"
    folder.mkdir(parents=True, exist_ok=True)
    for name, want in GUITAR.items():
        path = folder / name
        if not path.exists():
            F.download(f"https://zenodo.org/api/records/4988354/files/{name}/content", path)
        if hashlib.sha256(path.read_bytes()).hexdigest() != want:
            raise SystemExit(f"{name}: the download does not match its recorded digest")


def held_notes() -> None:
    """Vocadito has sung phrases; the long notes in them are cut out, one file per note."""
    import soundfile as sf

    base = S.DATA / "third-vocadito"
    target = base / "held"
    if (target / ".done").exists():
        return
    target.mkdir(parents=True, exist_ok=True)
    with open(base / "vocadito_metadata.csv", newline="", encoding="utf-8") as handle:
        singers = {row["track_id"]: row["singer_id"] for row in csv.DictReader(handle)}
    for track, singer in singers.items():
        x, rate = sf.read(base / "Audio" / f"vocadito_{track}.wav", dtype="float32", always_2d=True)
        x = x.mean(axis=1)
        with open(base / "Annotations" / "Notes" / f"vocadito_{track}_notesA1.csv", newline="", encoding="utf-8") as handle:
            for n, row in enumerate(csv.reader(handle)):
                start, _hz, length = (float(v) for v in row[:3])
                if length < 0.55:
                    continue
                piece = x[int((start + 0.03) * rate) : int((start + length - 0.03) * rate)]
                if len(piece) > rate // 3 and np.abs(piece).max() > 0.02:
                    sf.write(target / f"{singer}_{track}_{n}.wav", piece, rate)
    (target / ".done").write_text("ok", encoding="utf-8")


if __name__ == "__main__":
    for name, (url, want) in ARCHIVES.items():
        F.fetch_file(name, url, want)
    for name, (url, commit, pattern) in REPOS.items():
        F.fetch_repo(name, url, commit, pattern)
    guitars()
    held_notes()
    print("third material is in place")
