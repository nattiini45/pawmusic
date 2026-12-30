import argparse
import hashlib
import json
import os
import re
import subprocess as sp
import time
from pathlib import Path

if not __debug__:
    raise RuntimeError('Run without -O: verification requires assertions')

SCRIPT_DIR = Path(__file__).resolve().parent
WORK_DIR = Path(os.environ.get("PAWMUSIC_AUDITION_DIR", ".")).resolve()
dest = Path(os.environ.get("PAWMUSIC_OUT_DIR", ".")).resolve()
score = SCRIPT_DIR / "Exercise.abc"
job = SCRIPT_DIR / "Trials.json"


def sha(f: Path | str) -> str:
    return hashlib.sha256(Path(f).read_bytes()).hexdigest()


def verify_inputs():
    sums = {}
    for line in (SCRIPT_DIR / "SHA256SUMS.txt").read_text(encoding="utf-8").splitlines():
        digest, name = line.split("  ")
        if name in sums or Path(name).name != name or not re.fullmatch("[a-f0-9]{64}", digest):
            raise ValueError("Invalid fixture manifest")
        sums[name] = digest
    for path in (job, score, SCRIPT_DIR / "models.json", SCRIPT_DIR / "setup.py"):
        if sha(path) != sums.get(path.name):
            raise ValueError("Input mismatch: " + path.name)


verify_inputs()
abc = score.read_text(encoding="utf-8")
tasklist = json.loads(job.read_text(encoding="utf-8"))


def run(cmd: list[str], log: str, secs: int) -> None:
    with open(log, "w", encoding="utf-8") as f:
        r = sp.run(cmd, stdout=f, stderr=sp.STDOUT, timeout=secs)
    if r.returncode:
        print(Path(log).read_text(encoding="utf-8", errors="replace")[-1300:], flush=True)
        raise RuntimeError(str(log))


def render(x: dict) -> None:
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    os.chdir(WORK_DIR)
    dest.mkdir(parents=True, exist_ok=True)
    id = x["id"]
    f = dest / (id + ".flac")
    seed = x["seed"]
    start = time.monotonic()
    wav = Path(id + ".wav")
    manifest = dest / (id + ".meta.json")
    assert not f.exists() and not manifest.exists()
    print("Start", id, flush=True)
    if id[0] == "A":
        run(
            [
                "./acemusic",
                "run",
                x["text"],
                "--score",
                str(score),
                "--lyrics",
                "[Instrumental]",
                "--duration",
                str(x["seconds"]),
                "--seed",
                str(seed),
                "--json",
                "--format",
                "flac",
                "-o",
                str(f),
            ],
            id + ".log",
            670,
        )
    else:
        q = dict(
            style=x["text"],
            lyrics="[Instrumental]",
            cot="full",
            abc=abc,
            duration=x["seconds"],
            cfg_scale=2.4,
            cfg_lyrics=1.6,
            semantic_sampling=dict(
                temperature=0.92,
                top_p=0.95,
                top_k=100,
                repetition_penalty=1.3,
                penalty_window=100,
                min_tokens=480,
                max_tokens=520,
            ),
            steps=48,
            solver="multistep",
            output_format="wav24",
        )
        Path(id + ".request").write_text(json.dumps(q), encoding="utf-8")
        run(
            [
                "./bin/yue-synth",
                "--model",
                "ftw.gguf",
                "--vae",
                "vae.gguf",
                "--request",
                id + ".request",
                "--device",
                "CUDA0",
                "--lm-seed",
                str(seed),
                "--seed",
                str(seed),
                "--out",
                str(wav),
            ],
            id + ".log",
            850,
        )
        replay = json.loads(wav.with_suffix(".json").read_text(encoding="utf-8"))
        assert replay["abc"].strip() == abc.strip()
        run(["ffmpeg", "-v", "error", "-i", str(wav), "-map_metadata", "-1", "-c:a", "flac", str(f)], id + ".pack", 60)
    prob = json.loads(
        sp.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=duration,channels,sample_rate,codec_name,bits_per_raw_sample",
                "-of",
                "json",
                str(f),
            ]
        )
    )["streams"][0]
    level = (
        sp.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-i", str(f), "-af", "ebur128=peak=true:framelog=verbose", "-f", "null", "-"],
            capture_output=True,
            text=True,
            check=True,
        )
        .stderr.split("Summary:")[-1]
    )
    I = float(re.search(r"I:\s+(-?[0-9.]+) LUFS", level)[1])
    tp = float(re.search(r"Peak:\s+(-?[0-9.]+) dBFS", level)[1])
    info = dict(id=id, sha=sha(f), score=sha(score), seconds=round(time.monotonic() - start, 1), audio=prob, I=I, tp=tp, seed=seed)
    print(info, flush=True)
    assert abs(float(prob["duration"]) - x["seconds"]) <= 3 and prob["channels"] == 2 and int(prob["sample_rate"]) == 48000 and prob["codec_name"] == "flac" and -50 < I < -3
    manifest.write_text(json.dumps(info), encoding="utf-8")


def batch(which: list[str]) -> None:
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    os.chdir(WORK_DIR)
    selected = [x for x in tasklist if x["id"] in which]
    if any(not re.fullmatch(r"[AY]0[1-9]", item["id"]) or item["id"][0] != item["model"] for item in selected):
        raise ValueError("Invalid trial ID")
    assert len(selected) == len(which) and len({x["model"] for x in selected}) == 1
    isAce = selected[0]["model"] == "A"
    try:
        if isAce:
            run(
                [
                    "./acemusic",
                    "service",
                    "start",
                    "--models",
                    str(WORK_DIR / "models"),
                    "--precision",
                    "bf16",
                    "--backend",
                    "pytorch",
                    "--lm-backend",
                    "vllm",
                ],
                "service.log",
                550,
            )
        for x in selected:
            render(x)
    finally:
        if isAce:
            run(["./acemusic", "service", "stop"], "stop.log", 80)
    print("DONE", which, flush=True)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="List the instrumental trials or run a selected local adapter.")
    parser.add_argument("--run-local", action="store_true", help="Run the operator-supplied runtime after reviewing its terms.")
    parser.add_argument("ids", nargs="*", help="Optional subset of take IDs to render (default: all 18 takes).")
    parser.add_argument(
        "--model",
        action="append",
        choices=["A", "Y"],
        help="Optional model filter ('A' for ACE Music V1 Flash, 'Y' for YuE2-RS-FTW-4.6B).",
    )
    args = parser.parse_args(argv)

    valid_ids = {x["id"] for x in tasklist}
    unknown = [item for item in args.ids if item not in valid_ids]
    if unknown:
        raise ValueError(f"Unknown take ID(s): {', '.join(unknown)}")

    selected = tasklist
    if args.model:
        allowed_models = set(args.model)
        selected = [x for x in selected if x["model"] in allowed_models]
    if args.ids:
        requested = set(args.ids)
        selected = [x for x in selected if x["id"] in requested]

    if not selected:
        raise ValueError("No takes match the requested model and IDs")

    if not args.run_local:
        print(json.dumps(selected, indent=2))
        return
    if not args.model or len(args.model) != 1:
        parser.error("--run-local requires exactly one --model")
    if not os.environ.get("PAWMUSIC_AUDITION_DIR") or not os.environ.get("PAWMUSIC_OUT_DIR"):
        parser.error("Choose the local runtime and a separate output directory")
    if dest.is_relative_to(WORK_DIR) or WORK_DIR.is_relative_to(dest) or dest.exists() and any(dest.iterdir()):
        parser.error("Use a separate, empty output directory")
    import setup

    setup.verify(WORK_DIR, args.model[0])
    batch([x["id"] for x in selected])


if __name__ == "__main__":
    main()
