"""Train the mix model (mix_model.npz) from the yardstick's `train` pool.

    python tests/mix_yardstick/fetch.py && python tests/mix_yardstick/fetch2.py
    python tests/mix_model/train.py make --out <data folder> --count 28000 --jobs 4
    python tests/mix_model/train.py fit --data <data folder>

Every example is one generated track from a seed, so a run repeats exactly. No
song of the yardstick and none of its `dev` or `held` recordings is used.
"""

from __future__ import annotations

import argparse
import functools
import math
from multiprocessing import get_context
from pathlib import Path
import sys

import numpy as np

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "tests" / "mix_yardstick"))
sys.path.insert(0, str(REPO / "integrations" / "minimax-code" / "miniapp" / "node"))

import mix_model as N  # noqa: E402
import scores  # noqa: E402

# Keep every quartet movement read: an example picks one at random.
scores.parts = functools.lru_cache(maxsize=None)(scores.parts.__wrapped__)

CHUNK = 500
# the network's job -> the generator's roles that do it
PLAYED = {"vocal": ("lead_vocal", "lead_vocal", "backing_vocal"), "lead": ("lead",), "kick": ("kick",), "snare": ("snare", "snare", "clap"),
          "hats": ("hats", "hats", "ride", "crash"), "percussion": ("shaker", "tambourine", "perc", "perc"), "drums": ("kit", "kit", "toms"),
          "bass": ("bass",), "guitar": ("guitar",), "keys": ("keys", "piano", "piano", "pluck"), "pad": ("pad",), "strings": ("strings",),
          "brass": ("brass", "woodwind"), "fx": ("riser", "impact")}
_TONE_KEYS = ("ltas", "steady", "heard", "f0", "moving", "harmonic", "flatness")


def example(i: int) -> tuple:
    """(job, description, tone measurements, fault (kind, hz) or None) of example i."""
    import generate as G
    import generate2 as G2
    import mix_features as F
    import sounds as S

    rng = np.random.default_rng(7_000_000 + i)
    job = N.JOBS[i % len(N.JOBS)]
    for _attempt in range(8):
        style = str(rng.choice(list(G.STYLES)))
        bpm = float(int(rng.uniform(*G.STYLES[style][0])))
        bars = max(2, int(round(rng.uniform(9, 22) / (240.0 / bpm) / 2)) * 2)
        sections = [("verse", 0, bars // 2), ("chorus", bars // 2, bars)] if bars >= 4 else [("chorus", 0, bars)]
        song = G.Song(i, style, bpm, 4, sections, False, [], [])
        song.frames = int((bars * song.bar_s + 0.5) * S.RATE)
        ctx = G2.context(rng, song, int(rng.integers(53, 68)), style, "train")
        role = str(rng.choice(PLAYED[job]))
        active = [bool(rng.random() < 0.85) for _ in sections]
        active[-1] = True
        layer = int(rng.integers(3))
        real = bool(role in G2.REAL_ROLES and rng.random() < 0.65)
        if role == "kit":
            canvas = G.Canvas(song.frames)
            for piece in ("kick", "snare", "hats"):
                G2.PARTS[piece](ctx, canvas, active, real or bool(rng.random() < 0.3), layer)
            audio = G2.colour(canvas.x, rng) if np.any(canvas.x) else None
        else:
            audio = G2.make_track(ctx, role, real, active, layer)
        if audio is not None and np.abs(audio).max() > 1e-4:
            break
    else:
        raise RuntimeError(f"example {i}: nothing sounded")
    x = np.asarray(audio, np.float64)
    if rng.random() < 0.3:
        x = G2.colour(x, rng)
    if rng.random() < 0.08 and job in ("pad", "keys", "bass", "strings", "guitar"):
        x = x * G.pump(song, float(rng.uniform(3, 14)), float(rng.uniform(0.08, 0.22)))
    if rng.random() < 0.25:
        mid, side = x.mean(axis=1, keepdims=True), (x[:, :1] - x[:, 1:]) / 2
        width = float(rng.uniform(0, 1.8))
        x = np.concatenate([mid + side * width, mid - side * width], axis=1)

    fault = None
    if job != "fx" and rng.random() < 0.4:
        bands = G.thirds(x)
        kind = "resonance" if rng.random() < 0.6 else "harsh"
        if kind == "resonance":
            found = G._energy_near(bands, 150, 3200, 18)
            if found:
                hz = float(found[int(rng.integers(len(found)))] * 2 ** rng.uniform(-0.17, 0.17))
                x = G.peaking(x, hz, float(rng.uniform(9, 18)), float(rng.uniform(1.1, 9)))
                fault = (kind, hz)
        elif G._energy_near(bands, 2500, 5200, 26):
            hz = float(rng.uniform(2600, 5600))
            x = G.peaking(x, hz, float(rng.uniform(8, 16)), float(rng.uniform(0.8, 2.8)))
            fault = (kind, hz)
    x = (x / max(float(np.abs(x).max()), 1e-9) * 10 ** (rng.uniform(-30, -3) / 20)).astype(np.float32)
    feat = F.analyse(x)
    return N.JOBS.index(job), N.describe(x), {k: np.asarray(feat[k]) for k in _TONE_KEYS}, fault


def make_chunk(job: tuple) -> int:
    out, at = job
    path = Path(out) / f"{at:05d}.npz"
    if path.exists():
        return at
    rows = [example(i) for i in range(at * CHUNK, (at + 1) * CHUNK)]
    data = {"job": np.array([r[0] for r in rows], np.int8), "description": np.stack([r[1] for r in rows]),
            "fault_hz": np.array([r[3][1] if r[3] else 0.0 for r in rows], np.float32)}
    for key in _TONE_KEYS:
        data[key] = np.stack([r[2][key] for r in rows]).astype(np.float32)
    temp = path.with_suffix(".tmp.npz")
    np.savez(temp, **data)
    temp.replace(path)
    return at


def train_network(x: np.ndarray, y: np.ndarray, sizes: tuple, outputs: int, *, epochs: int, seed: int, noise: float, decay: float,
                  check: np.ndarray, classes: bool) -> dict:
    """Adam on rectified layers. `y` is class numbers, or 0/1 with one output."""
    rng = np.random.default_rng(seed)
    train = np.nonzero(~check)[0]
    mean, std = x[train].mean(axis=0), x[train].std(axis=0) + 1e-3
    z = ((x - mean) / std).astype(np.float32)
    dims = (x.shape[1], *sizes, outputs)
    w = [(rng.standard_normal((a, b)) * math.sqrt(2 / a)).astype(np.float32) for a, b in zip(dims, dims[1:])]
    b = [np.zeros(n, np.float32) for n in dims[1:]]
    params = w + b
    m, v = [np.zeros_like(p) for p in params], [np.zeros_like(p) for p in params]
    batch, step = 256, 0
    total = epochs * (len(train) // batch)

    def run(rows):
        h = z[rows]
        for k in range(len(w)):
            h = h @ w[k] + b[k]
            if k < len(w) - 1:
                h = np.maximum(h, 0)
        return h

    best = None
    for epoch in range(epochs):
        order = rng.permutation(train)
        for start in range(0, len(order) - batch + 1, batch):
            rows = order[start : start + batch]
            h = z[rows] + (noise * rng.standard_normal((batch, x.shape[1]))).astype(np.float32)
            stack, masks = [h], []
            for k in range(len(w)):
                h = h @ w[k] + b[k]
                if k < len(w) - 1:
                    keep = (rng.random(h.shape) > 0.2).astype(np.float32) / 0.8
                    h = np.maximum(h, 0) * keep
                    masks.append(keep)
                    stack.append(h)
            if classes:
                p = np.exp(h - h.max(axis=1, keepdims=True))
                p /= p.sum(axis=1, keepdims=True)
                p[np.arange(batch), y[rows]] -= 1
                grad = p / batch
            else:
                p = 1 / (1 + np.exp(-h))
                grad = (p - y[rows, None]) / batch
            gw, gb = [None] * len(w), [None] * len(w)
            for k in range(len(w) - 1, -1, -1):
                gw[k] = stack[k].T @ grad + decay * w[k]
                gb[k] = grad.sum(axis=0)
                if k:
                    grad = (grad @ w[k].T) * masks[k - 1] * (stack[k] > 0)
            step += 1
            rate = 1.5e-3 * (0.5 + 0.5 * math.cos(math.pi * step / max(total, 1)))
            for i, g in enumerate(gw + gb):
                m[i] = 0.9 * m[i] + 0.1 * g
                v[i] = 0.999 * v[i] + 0.001 * g * g
                params[i] -= (rate * (m[i] / (1 - 0.9 ** step)) / (np.sqrt(v[i] / (1 - 0.999 ** step)) + 1e-8)).astype(np.float32)
        out = run(np.nonzero(check)[0])
        if classes:
            logp = out - out.max(axis=1, keepdims=True)
            logp -= np.log(np.exp(logp).sum(axis=1, keepdims=True))
            loss = float(-logp[np.arange(len(out)), y[check]].mean())
            score = f"accuracy {float((out.argmax(axis=1) == y[check]).mean()):.3f}"
        else:
            p = np.clip(1 / (1 + np.exp(-out[:, 0])), 1e-6, 1 - 1e-6)
            loss = float(-(y[check] * np.log(p) + (1 - y[check]) * np.log(1 - p)).mean())
            hit = p > 0.5
            score = f"precision {float(y[check][hit].mean()) if hit.any() else 0:.3f} recall {float(hit[y[check] > 0].mean()):.3f}"
        if epoch % 5 == 4 or epoch == epochs - 1:
            print(f"epoch {epoch + 1} loss {loss:.4f} {score}", flush=True)
        if best is None or loss < best[0]:
            best = (loss, [p.copy() for p in params], out.copy())
    params = best[1]
    n = len(w)
    weights = {"mean": mean.astype(np.float32), "std": std.astype(np.float32)}
    weights |= {f"w{k}": params[k] for k in range(n)} | {f"b{k}": params[n + k] for k in range(n)}
    return {"weights": weights, "out": best[2]}


def fit(data_dir: Path, out: Path, epochs: int) -> None:
    chunks = sorted(data_dir.glob("[0-9]*.npz"))
    data: dict = {}
    for path in chunks:
        with np.load(path) as part:
            for k in part.files:
                data.setdefault(k, []).append(part[k])
    data = {k: np.concatenate(v) for k, v in data.items()}
    n = len(data["job"])
    check = (np.arange(n) // len(N.JOBS)) % 12 == 11
    job = data["job"].astype(np.int64)
    print(n, "examples", int(check.sum()), "held back for checking")
    first = train_network(data["description"], job, (192, 96), len(N.JOBS), epochs=epochs, seed=1, noise=0.15, decay=2e-4, check=check, classes=True)
    logits = first["out"]
    best = None
    for t in np.arange(0.8, 3.01, 0.1):
        z = logits / t
        z = z - z.max(axis=1, keepdims=True)
        z -= np.log(np.exp(z).sum(axis=1, keepdims=True))
        loss = float(-z[np.arange(len(z)), job[check]].mean())
        best = (loss, float(t)) if best is None or loss < best[0] else best
    store = {f"job_{k}": v for k, v in first["weights"].items()} | {"job_temperature": np.float32(best[1])}

    # The tone network reads the job network's own answers, and the usual spectrum per job.
    x = (data["description"] - first["weights"]["mean"]) / first["weights"]["std"]
    w = first["weights"]
    h = np.maximum(x @ w["w0"] + w["b0"], 0)
    h = np.maximum(h @ w["w1"] + w["b1"], 0)
    h = (h @ w["w2"] + w["b2"]) / best[1]
    odds = np.exp(h - h.max(axis=1, keepdims=True))
    odds = (odds / odds.sum(axis=1, keepdims=True)).astype(np.float32)
    feats = [{k: data[k][i] for k in (*_TONE_KEYS, "description")} for i in range(n)]
    shapes = np.stack([N.shape_of(f) for f in feats])
    plain = (data["fault_hz"] == 0) & ~check
    typical = np.stack([shapes[plain & (job == c)].mean(axis=0) for c in range(len(N.JOBS))]).astype(np.float32)
    rows, labels, held = [], [], []
    for i, feat in enumerate(feats):
        for excess, at, _against in N.candidates(feat, odds[i], typical):
            hz = 55.0 * 2 ** (at / 12)
            rows.append(N.tone_row(feat, at, excess, odds[i], typical))
            labels.append(float(data["fault_hz"][i] > 0 and abs(math.log2(hz / data["fault_hz"][i])) <= 0.34))
            held.append(bool(check[i]))
    rows, labels, held = np.stack(rows), np.array(labels, np.float32), np.array(held)
    print(len(rows), "ranges,", int(labels.sum()), "of them planted faults")
    second = train_network(rows, labels, (64, 48), 1, epochs=epochs, seed=2, noise=0.1, decay=3e-4, check=held, classes=False)
    store |= {f"tone_{k}": v for k, v in second["weights"].items()} | {"typical": typical}
    np.savez_compressed(out, **{k: v.astype(np.float16) if v.dtype == np.float32 and v.ndim else v for k, v in store.items()})
    print("wrote", out, out.stat().st_size, "bytes")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("step", choices=["make", "fit"])
    parser.add_argument("--out", type=Path)
    parser.add_argument("--data", type=Path)
    parser.add_argument("--count", type=int, default=28000)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--epochs", type=int, default=40)
    args = parser.parse_args()
    if args.step == "make":
        args.out.mkdir(parents=True, exist_ok=True)
        todo = [(str(args.out), at) for at in range(args.count // CHUNK)]
        with get_context("spawn").Pool(args.jobs, maxtasksperchild=3) as pool:
            for at in pool.imap_unordered(make_chunk, todo):
                print("chunk", at, flush=True)
    else:
        fit(args.data, args.out or N.WEIGHTS, args.epochs)


if __name__ == "__main__":
    main()
