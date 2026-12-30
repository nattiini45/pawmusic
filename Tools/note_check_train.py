"""Train and measure the note checker on made-up songs whose notes are known.

Every song is synthesised here, so no recording and no one's music goes into the
forest. Needs scikit-learn besides the checker's own runtime:

    python -B Tools/note_check_train.py work/notecheck-train

The folder keeps the features of each song, so a rerun continues where it stopped.
It writes Tools/note_check_model.npz with the trees, thresholds and measured rates.
"""
from __future__ import annotations

import argparse
import json
import multiprocessing
import os
import sys
import time
from pathlib import Path

os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import numpy as np
from scipy import signal

import note_check

SR = 44100
SCALE = (0, 2, 3, 5, 7, 8, 10)
KINDS = list(note_check.INSTRUMENTS)
TRAIN, TEST = 90, 30


def _hz(p):
    return 440.0 * 2 ** ((p - 69) / 12)


def _fade(y, attack_s, release_s):
    a, r = max(2, int(attack_s * SR)), max(2, int(release_s * SR))
    y[:a] *= np.linspace(0, 1, a)[:len(y[:a])]
    y[-r:] *= np.linspace(1, 0, r)[-len(y[-r:]):]
    return y


def _struck(note, rng, tone, extra_s):
    """A plucked or hammered string: decaying partials, a comb from where it is hit, a noise attack."""
    f0 = _hz(note["pitch"]) * 2 ** (rng.normal(0, 4) / 1200)
    t = np.arange(int((max(note["dur"], 0.04) + extra_s) * SR)) / SR
    y = np.zeros(len(t))
    for h in range(1, 31):
        f = h * f0 * np.sqrt(1 + tone["inharm"] * h * h)
        if f > 9000:
            break
        a = abs(np.sin(np.pi * h * tone["beta"])) / h ** tone["bright"] + 0.02 / h
        y += a * np.sin(2 * np.pi * f * t + rng.uniform(0, 6.28)) * np.exp(-t * tone["decay"] * (1 + 0.35 * h))
    click = min(len(y), int(0.008 * SR))
    y[:click] += tone["click"] * rng.standard_normal(click) * np.linspace(1, 0, click) ** 2
    return _fade(y, 0.003, 0.05) * (note["vel"] / 127) ** 1.5


def _held(note, rng, tone):
    """A sustained voice: saw, square or near-sine with vibrato and an optional slide in."""
    t = np.arange(int((max(note["dur"], 0.05) + tone["release"]) * SR)) / SR
    y = np.zeros(len(t))
    for d in (-tone["detune"], tone["detune"]):
        f = _hz(note["pitch"]) * 2 ** (d / 1200) * np.ones(len(t))
        f *= 2 ** (tone["vibrato"] / 1200 * np.sin(2 * np.pi * 5.3 * t) * np.clip((t - 0.2) * 5, 0, 1))
        if tone["glide"] and rng.random() < 0.3:
            f *= 2 ** (rng.choice([-2, -1, 1, 2]) / 12 * np.clip(1 - t / 0.07, 0, 1))
        phase = (np.cumsum(f) / SR + rng.random()) % 1.0
        if tone["wave"] == "saw":
            y += 2 * phase - 1
        elif tone["wave"] == "square":
            y += np.sign(phase - 0.5) * 0.7
        else:
            y += np.sin(2 * np.pi * phase) + 0.25 * np.sin(4 * np.pi * phase) + 0.1 * np.sin(6 * np.pi * phase)
    y = signal.sosfilt(signal.butter(2, tone["cutoff"], "low", fs=SR, output="sos"), y)
    return 0.5 * _fade(y, tone["attack"], tone["release"]) * note["vel"] / 127


def _drum(kind, vel, rng):
    if kind == "kick":
        t = np.arange(int(0.25 * SR)) / SR
        y = np.sin(2 * np.pi * np.cumsum(45 + 90 * np.exp(-t * 35)) / SR) * np.exp(-t * 14)
    elif kind == "snare":
        t = np.arange(int(0.25 * SR)) / SR
        y = 0.7 * rng.standard_normal(len(t)) * np.exp(-t * 18) + 0.5 * np.sin(2 * np.pi * 190 * t) * np.exp(-t * 22)
        y = signal.sosfilt(signal.butter(2, [150, 8000], "band", fs=SR, output="sos"), y)
    else:
        t = np.arange(int(0.05 * SR)) / SR
        y = signal.sosfilt(signal.butter(2, 6500, "high", fs=SR, output="sos"), rng.standard_normal(len(t))) * np.exp(-t * 70)
    return y * vel / 127


def _part(kind, chords, deg, rng):
    """One instrument's notes as (bar, sixteenth, length, pitch)."""
    out = []
    style = None
    for bar, d in enumerate(chords):
        if bar % 4 == 0:
            style = rng.integers(4)
        if kind == "guitar":
            octave = int(bar // 4 % 2 and rng.random() < 0.4)
            if style == 0:
                seg = [d, d + 1, d + 2] if rng.random() < 0.4 else [d, d, d]
                both = rng.random() < 0.4
                for s in range(16):
                    q = deg(seg[min(s // 6, 2)], octave)
                    out.append((bar, s, 1, q))
                    if both:
                        out.append((bar, s, 1, q + 12))
            elif style == 1:
                low = deg(int(rng.integers(0, 7)), octave)
                out += [(bar, s, 2, deg(d + 4, octave) if i in (0, 3, 6) else low) for i, s in enumerate(range(0, 16, 2))]
            elif style == 2:
                for s in sorted(rng.choice(range(0, 16, 2), size=int(rng.integers(2, 6)), replace=False)):
                    shape = [deg(d), deg(d + 4)] if rng.random() < 0.4 else [deg(d), deg(d + 2), deg(d + 4)]
                    out += [(bar, int(s), 2, q + 12 * octave) for q in shape]
            else:
                s = 0
                while s < 16:
                    length = int(rng.choice([1, 2, 2, 3, 4, 8]))
                    if rng.random() < 0.85:
                        out.append((bar, s, length, deg(d + int(rng.integers(-2, 8)), octave)))
                    s += length
        elif kind == "bass":
            low = deg(d, -2) if deg(d, -2) >= 28 else deg(d, -1)
            steps = [range(0, 16, 2), range(0, 16, 4), (0, 3, 6, 10, 12), (0, 8)][style]
            for i, s in enumerate(steps):
                q = low
                if style == 2 or rng.random() < 0.2:
                    q = low + int(rng.choice([0, 0, 7, 12, 10]))
                end = list(steps)[i + 1] if i + 1 < len(steps) else 16
                out.append((bar, s, max(1, end - s - int(rng.random() < 0.3)), q))
        elif kind == "keys":
            shape = [deg(d), deg(d + 2), deg(d + 4)]
            if style in (0, 1):
                every = 16 if style == 0 else 4
                out += [(bar, s, every, q) for s in range(0, 16, every) for q in shape]
                out.append((bar, 0, 16, deg(d, -1)))
            elif style == 2:
                out += [(bar, s, 2, shape[i % 3] + 12 * ((i // 3) % 2)) for i, s in enumerate(range(0, 16, 2))]
            else:
                out += [(bar, 0, 8, q) for q in shape] + [(bar, 8, 8, q) for q in shape]
                s = 0
                while s < 16:
                    length = int(rng.choice([1, 2, 4]))
                    out.append((bar, s, length, deg(d + int(rng.integers(0, 8)), 1)))
                    s += length
        else:
            s = 0
            while s < 16:
                length = int(rng.choice([1, 2, 3, 4, 6, 8]))
                if rng.random() < 0.8:
                    out.append((bar, s, min(length, 16 - s), deg(d + int(rng.integers(-3, 9)), int(style == 3))))
                s += length
    return out


def song(kind, seed, bars=16):
    """A made-up song around one part: its notes, the other parts' notes, the mix and the part alone with spill."""
    rng = np.random.default_rng([KINDS.index(kind), seed])
    bpm = float(rng.uniform(78, 140))
    sixteenth = 15.0 / bpm
    root = int(rng.integers(48, 60))

    def deg(d, octave=0):
        return int(root + SCALE[d % 7] + 12 * (d // 7) + 12 * octave)

    chords = [int(c) for c in np.tile(rng.integers(0, 7, 4), bars)[:bars]]
    seconds = bars * 16 * sixteenth + 1.0
    frames = int(seconds * SR)

    def timed(rows):
        notes, seen = [], set()
        for bar, s, length, pitch in rows:
            if (bar, s, pitch) in seen:
                continue
            seen.add((bar, s, pitch))
            start = (bar * 16 + s) * sixteenth + 0.02 + rng.normal(0, 0.006)
            notes.append({"pitch": int(pitch), "start": max(0.0, start), "dur": length * sixteenth * rng.uniform(0.85, 1.0),
                          "vel": int(rng.integers(70, 120)), "beat": (bar * 16 + s) / 4, "len": length / 4})
        return notes

    def play(which, notes):
        bus = np.zeros(frames)
        if which == "guitar":
            tone = {"inharm": rng.uniform(1e-5, 3e-4), "beta": rng.uniform(0.08, 0.3), "bright": rng.uniform(0.7, 1.5), "decay": rng.uniform(0.5, 3.0), "click": 0.5}
            sounds = [_struck(n, rng, tone, rng.uniform(0.03, 0.3)) for n in notes]
        elif which == "bass" and rng.random() < 0.5:
            tone = {"inharm": rng.uniform(1e-5, 1e-4), "beta": rng.uniform(0.1, 0.35), "bright": rng.uniform(0.9, 1.8), "decay": rng.uniform(0.3, 1.5), "click": 0.2}
            sounds = [_struck(n, rng, tone, 0.04) for n in notes]
        elif which == "keys" and rng.random() < 0.7:
            tone = {"inharm": rng.uniform(5e-5, 6e-4), "beta": 0.125, "bright": rng.uniform(1.0, 2.0), "decay": rng.uniform(0.4, 1.6), "click": 0.15}
            sounds = [_struck(n, rng, tone, 0.12) for n in notes]
        else:
            tone = {"bass": {"wave": rng.choice(["saw", "square", "sine"]), "cutoff": rng.uniform(200, 1500), "vibrato": 0, "glide": False, "attack": 0.008, "release": 0.05, "detune": 2},
                    "keys": {"wave": "sine", "cutoff": rng.uniform(1500, 6000), "vibrato": rng.uniform(0, 8), "glide": False, "attack": 0.008, "release": 0.12, "detune": 3},
                    "melody": {"wave": rng.choice(["saw", "square", "sine"]), "cutoff": rng.uniform(1200, 7000), "vibrato": rng.uniform(0, 40), "glide": True, "attack": rng.uniform(0.005, 0.08), "release": 0.08, "detune": rng.uniform(0, 6)},
                    "pad": {"wave": "saw", "cutoff": rng.uniform(800, 4000), "vibrato": 0, "glide": False, "attack": rng.uniform(0.02, 0.5), "release": 0.15, "detune": rng.uniform(3, 12)}}[which]
            sounds = [_held(n, rng, tone) for n in notes]
        for n, y in zip(notes, sounds):
            i = int(n["start"] * SR)
            if i < frames:
                bus[i:i + len(y)] += y[:frames - i]
        level = np.abs(bus)
        if which == "guitar" and rng.random() < 0.7 and level.max() > 0:
            x = bus / np.percentile(level[level > 1e-4], 95)
            x = signal.sosfilt(signal.butter(1, rng.uniform(90, 300), "high", fs=SR, output="sos"), x)
            bias = rng.uniform(0, 0.15)
            x = np.tanh(10 ** (rng.uniform(6, 34) / 20) / 4 * x + bias) - np.tanh(bias)
            bus = signal.sosfilt(signal.butter(2, [80, rng.uniform(3500, 7000)], "band", fs=SR, output="sos"), x)
        if which in ("guitar", "melody", "keys") and rng.random() < 0.6:
            d = int([2 * sixteenth, 3 * sixteenth, sixteenth, 0.357, 0.254][rng.integers(5)] * SR)
            gain, wet = 10 ** (rng.uniform(-24, -9) / 20), bus.copy()
            for k in (1, 2, 3):
                wet[k * d:] += gain * bus[:frames - k * d]
                gain *= rng.uniform(0.1, 0.4)
            bus = wet
        active = bus[np.abs(bus) > 1e-4]
        return bus * (0.08 / (np.sqrt(np.mean(active ** 2)) + 1e-9)) if len(active) else bus

    notes = timed(_part(kind, chords, deg, rng))
    target = play(kind, notes) * 10 ** (rng.uniform(-4, 3) / 20)
    others, backing = [], np.zeros(frames)
    for other in ("guitar", "bass", "keys", "pad"):
        if other == kind or rng.random() > (0.75 if other == "bass" else 0.45):
            continue
        rows = _part("keys" if other == "pad" else other, chords, deg, rng)
        if other == "pad":
            rows = [(bar, 0, 16, q) for bar, d in enumerate(chords) for q in (deg(d), deg(d + 2), deg(d + 4))]
        part = timed(rows)
        others += part
        backing += play(other, part) * 10 ** (rng.uniform(-9, 0) / 20)
    if rng.random() < 0.75:
        drums = np.zeros(frames)
        for step in range(bars * 16):
            hits = (["hat"] if step % 2 == 0 else []) + (["kick"] if step % 16 in (0, 8) else []) + (["snare"] if step % 16 in (4, 12) else [])
            for hit in hits:
                y = _drum(hit, rng.integers(60, 110), rng)
                i = int((step * sixteenth + 0.02) * SR)
                drums[i:i + len(y)] += y[:frames - i]
        backing += drums * (0.07 / (np.sqrt(np.mean(drums[np.abs(drums) > 1e-4] ** 2)) + 1e-9)) * 10 ** (rng.uniform(-6, 2) / 20)

    def room(x, wet):
        t = np.arange(int(rng.uniform(0.4, 1.8) * SR)) / SR
        ir = rng.standard_normal(len(t)) * np.exp(-6.9 * t / t[-1])
        ir /= np.sqrt(np.sum(ir ** 2))
        return x + wet * signal.fftconvolve(x, ir)[:len(x)]

    alone = rng.random() < 0.5
    if alone:
        audio = room(target, rng.uniform(0.02, 0.2)) + 10 ** (rng.uniform(-30, -12) / 20) * backing
    else:
        audio = room(target + backing, rng.uniform(0.03, 0.22))
    audio = (0.8 * audio / (np.max(np.abs(audio)) + 1e-9)).astype(np.float32)
    return {"notes": notes, "others": others, "bpm": bpm, "alone": bool(alone), "audio": audio, "seconds": seconds}


def plant(notes, rng, wrong=0.12, removed=0.06):
    """A copy of the notes with mistakes in it, and which note is which."""
    taken = {(n["pitch"], n["beat"]) for n in notes}
    out, truth, gone = [], [], []
    for n in notes:
        roll = rng.random()
        if roll < removed:
            gone.append(n)
            continue
        kind = None
        if roll < removed + wrong:
            kind = ["octave", "semitone", "interval", "shift"][rng.choice(4, p=[0.3, 0.3, 0.2, 0.2])]
            pitch, beat = n["pitch"], n["beat"]
            if kind == "octave":
                pitch += int(rng.choice([-12, 12]))
            elif kind == "semitone":
                pitch += int(rng.choice([-1, 1]))
            elif kind == "interval":
                pitch += int(rng.choice([-7, -5, -4, -3, -2, 2, 3, 4, 5, 7]))
            else:
                beat += float(rng.choice([-0.25, 0.25]))
            if (pitch, beat) in taken or beat < 0:
                kind = None
            else:
                n = {**n, "pitch": pitch, "beat": beat, "was": (n["pitch"], n["beat"])}
        out.append(n)
        truth.append(kind)
    return out, truth, gone


def _rows(job):
    kind, seed, folder = job
    path = Path(folder) / f"{kind}-{seed}.npz"
    if path.is_file():
        return str(path)
    made = song(kind, seed)
    beat_s = 60.0 / made["bpm"]
    audio = note_check.mono(made["audio"], SR)
    audio = audio / np.abs(audio).max() * 0.8
    heard = note_check.Heard(audio, beat_s, note_check.basic_pitch)
    rng = np.random.default_rng([7, KINDS.index(kind), seed])
    every = made["notes"] + made["others"]

    def clash(p, t):
        return any(n["pitch"] == p and abs(n["start"] - t) < 0.07 for n in every)

    rows = [(n["pitch"], n["start"], n["dur"], 1) for n in made["notes"]]
    planted, what, _ = plant(made["notes"], rng, wrong=1.0, removed=0.0)
    for n, how in zip(planted, what):
        if how:
            t = n["start"] + (n["beat"] - n["was"][1]) * beat_s
            if not clash(n["pitch"], t) and t >= 0:
                rows.append((n["pitch"], t, n["dur"], 0))
    low, high = note_check.INSTRUMENTS[kind]
    loose = [(p, t) for p, t in note_check._peaks(heard.onset, low, high) if not clash(p, t)]
    for i in rng.permutation(len(loose))[:len(made["notes"]) // 2]:
        p, t = loose[i]
        rows.append((p, t, note_check._held(heard.frame, p, t), 0))
    x = np.stack([heard.features(p, t + float(rng.normal(0, 0.012)), d) for p, t, d, _ in rows])
    np.savez_compressed(path, x=x, y=np.array([r[3] for r in rows]), alone=made["alone"])
    return str(path)


def _trees(model):
    nodes, roots = [], []
    offset = 0
    for stage in model._predictors:
        part = stage[0].nodes
        roots.append(offset)
        nodes.append([(-1 if n["is_leaf"] else n["feature_idx"], n["num_threshold"], n["left"] + offset, n["right"] + offset, n["value"]) for n in part])
        offset += len(part)
    flat = [n for tree in nodes for n in tree]
    return {"feature": np.array([n[0] for n in flat], np.int16), "threshold": np.array([n[1] for n in flat], np.float32),
            "left": np.array([n[2] for n in flat], np.int32), "right": np.array([n[3] for n in flat], np.int32),
            "value": np.array([n[4] for n in flat], np.float32), "root": np.array(roots, np.int32)}


def _fit(kind, files):
    from sklearn.ensemble import HistGradientBoostingClassifier

    data = [np.load(f) for f in files]
    x = np.concatenate([d["x"] for d in data])
    y = np.concatenate([d["y"] for d in data])
    group = np.concatenate([np.full(len(d["y"]), i % 5) for i, d in enumerate(data)])

    def make():
        return HistGradientBoostingClassifier(max_iter=250, learning_rate=0.06, max_leaf_nodes=31, min_samples_leaf=40,
                                              l2_regularization=1.0, early_stopping=False, random_state=0)

    held = np.zeros(len(y))
    for fold in range(5):
        held[group == fold] = make().fit(x[group != fold], y[group != fold]).predict_proba(x[group == fold])[:, 1]
    # Between the two a note stays open. The band is never narrower than 0.2 to 0.8.
    low = min(float(np.quantile(held[y == 1], 0.02)), 0.2)
    high = max(float(np.quantile(held[y == 0], 0.97)), 0.8)
    order = np.argsort(-held)
    precision = np.cumsum(y[order]) / np.arange(1, len(y) + 1)
    good = np.flatnonzero(precision >= 0.9)
    add = max(high, float(held[order][good[-1]]) if len(good) else 0.99)
    model = make().fit(x, y)
    trees = _trees(model)
    return trees, float(model._baseline_prediction.ravel()[0]), (low, high, add), model, x


def measure(kind, seeds, forest):
    """The whole check on fresh songs with planted mistakes."""
    total, worst = {}, {"false_alarms": 0.0, "wrong_missed": 0.0}

    def count(key, n=1):
        total[key] = total.get(key, 0) + n

    for seed in seeds:
        made = song(kind, seed)
        rng = np.random.default_rng([11, KINDS.index(kind), seed])
        notes, truth, gone = plant(made["notes"], rng)
        given = [{"beat": n["beat"] + 0.02 * made["bpm"] / 60, "dur": n["len"], "pitch": n["pitch"]} for n in notes]
        others = [{"beat": n["beat"] + 0.02 * made["bpm"] / 60, "dur": n["len"], "pitch": n["pitch"]} for n in made["others"]]
        started = time.perf_counter()
        result = note_check.check(made["audio"], SR, given, made["bpm"], kind, others=others, offset_s=0.0, forest=forest)
        side = "alone" if made["alone"] else "mix"
        count("seconds_spent", time.perf_counter() - started)
        count("seconds_heard", made["seconds"])
        verdicts = {r["note"]: r["verdict"] for r in result["notes"]}
        for key, how_many, verdict in (("false_alarms", sum(not how for how in truth), "contradicted"), ("wrong_missed", sum(bool(how) for how in truth), "supported")):
            hit = sum(verdicts.get(i) == verdict and bool(how) == (key == "wrong_missed") for i, how in enumerate(truth))
            worst[key] = max(worst[key], hit / how_many if how_many else 0.0)
        for i, how in enumerate(truth):
            group = "wrong" if how else "right"
            count(f"{group}")
            count(f"{group}_{verdicts.get(i, 'open')}")
            count(f"{side}_{group}")
            count(f"{side}_{group}_{verdicts.get(i, 'open')}")
            if how:
                count(f"kind_{how}")
                count(f"kind_{how}_{verdicts.get(i, 'open')}")
        fixes = {p["note"]: p for p in result["proposals"] if p["kind"] in ("repitch", "move")}
        for i, p in fixes.items():
            count("fixes")
            if truth[i]:
                pitch, beat = notes[i]["was"]
                count("fixes_right", p["to_pitch"] == pitch and abs(p["to_beat"] - 0.02 * made["bpm"] / 60 - beat) < 0.13)
        adds = [p for p in result["proposals"] if p["kind"] == "add"]
        # A note is really missing if it was removed, or was there before it was planted wrong.
        missing = [(n["pitch"], n["beat"], True) for n in gone] + [(*n["was"], False) for n, how in zip(notes, truth) if how]
        found = set()
        for p in adds:
            count("adds")
            count(f"{side}_adds")
            for j, (pitch, beat, removed) in enumerate(missing):
                if j not in found and pitch == p["to_pitch"] and abs(beat + 0.02 * made["bpm"] / 60 - p["to_beat"]) < 0.13:
                    found.add(j)
                    count("adds_right")
                    count(f"{side}_adds_right")
                    if removed:
                        count("gone_found")
                    break
        count("gone", len(gone))
        count(f"{side}_gone", len(gone))
    total["worst"] = {key: round(value, 3) for key, value in worst.items()}
    return total


def rates(total):
    def share(a, b):
        return round(total.get(a, 0) / total[b], 3) if total.get(b) else None

    out = {"notes": total.get("right", 0) + total.get("wrong", 0),
           "wrong_missed": share("wrong_supported", "wrong"), "wrong_caught": share("wrong_contradicted", "wrong"), "wrong_open": share("wrong_open", "wrong"),
           "false_alarms": share("right_contradicted", "right"), "right_open": share("right_open", "right"),
           "missing_found": share("gone_found", "gone"), "missing_precision": share("adds_right", "adds"),
           "fix_correct": share("fixes_right", "fixes")}
    for side, name in (("alone", "part_alone"), ("mix", "full_mix")):
        out[name] = {"wrong_missed": share(f"{side}_wrong_supported", f"{side}_wrong"), "false_alarms": share(f"{side}_right_contradicted", f"{side}_right"),
                     "open": share(f"{side}_right_open", f"{side}_right"), "missing_precision": share(f"{side}_adds_right", f"{side}_adds")}
    out["by_mistake"] = {how: {"missed": share(f"kind_{how}_supported", f"kind_{how}"), "caught": share(f"kind_{how}_contradicted", f"kind_{how}")}
                         for how in ("octave", "semitone", "interval", "shift")}
    out["worst_song"] = total["worst"]
    out["minutes_per_4_minutes"] = round(total["seconds_spent"] / total["seconds_heard"] * 4, 2)
    return out


def save_forest(path, meta, arrays):
    """Keep timing in the training report only. Wall time is not a property of the trees."""
    measured = {name: {k: v for k, v in metrics.items() if k != "minutes_per_4_minutes"}
                for name, metrics in meta["measured"].items()}
    np.savez_compressed(path, meta=json.dumps(dict(meta, measured=measured)), **arrays)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("work", type=Path)
    parser.add_argument("--train", type=int, default=TRAIN)
    parser.add_argument("--test", type=int, default=TEST)
    parser.add_argument("--workers", type=int, default=max(1, (os.cpu_count() or 2) // 2))
    parser.add_argument("--out", type=Path, default=note_check.FOREST)
    args = parser.parse_args(argv)
    args.work.mkdir(parents=True, exist_ok=True)
    jobs = [(kind, seed, str(args.work)) for seed in range(args.train) for kind in KINDS]
    with multiprocessing.get_context("spawn").Pool(args.workers) as pool:
        for i, _ in enumerate(pool.imap_unordered(_rows, jobs)):
            if i % 20 == 19:
                print(f"{i + 1}/{len(jobs)} songs heard", flush=True)
    arrays, meta = {}, {"transcriber": "basic-pitch", "base": {}, "thresholds": {}, "measured": {}}
    for kind in KINDS:
        trees, base, thresholds, model, x = _fit(kind, [args.work / f"{kind}-{seed}.npz" for seed in range(args.train)])
        arrays.update({f"{kind}_{key}": value for key, value in trees.items()})
        meta["base"][kind], meta["thresholds"][kind] = base, thresholds
        save_forest(args.out, meta, arrays)
        forest = note_check.Forest(kind, args.out)
        if np.abs(forest.score(x[:500]) - model.predict_proba(x[:500])[:, 1]).max() > 1e-4:
            raise SystemExit("The exported trees do not answer like the trained ones.")
        print(kind, "trained; thresholds", [round(t, 3) for t in thresholds], flush=True)
    for kind in KINDS:
        meta["measured"][kind] = rates(measure(kind, range(30000, 30000 + args.test), note_check.Forest(kind, args.out)))
        print(kind, json.dumps(meta["measured"][kind]), flush=True)
    meta["measured_on"] = (f"{args.test} made-up songs per instrument that the trees never saw, half of them the part alone and half a full mix, "
                           "with 12% of the notes planted wrong and 6% removed. Synthesised sounds, not real recordings.")
    save_forest(args.out, meta, arrays)


if __name__ == "__main__":
    sys.exit(main())
