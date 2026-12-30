"""Songs built differently from the generator, scored the same way.

- agent-test: the song of the fresh-agent test, with the faults that were sealed for it.
- peaks: synthetic parts balanced by hand-written peak levels.
- takes: recordings only, balanced by hand-written average levels.

Each has a clean twin, to count moves where none are needed.
"""

from __future__ import annotations

import numpy as np
from scipy import signal

import generate as G
import sounds as S
from sounds import RATE

# The faults sealed before the fresh-agent test.
AGENT_PLAN = {
    "levels": [("Clap", -8.44), ("Pad", -7.48), ("Riser", 8.34), ("Snare", 6.64)],
    "mud": [("Pluck", 197.63, 11.92, 1.26), ("Strings", 311.39, 12.7, 1.28)],
    "harsh": ("Crash", 3888.59, 12.79, 1.51),
    "sibilance": (-8.62, 5762.14, 9214.99, [17.344, 17.812, 19.453, 19.688, 23.438, 24.844, 29.062, 32.344, 35.625, 37.5, 37.969, 40.312, 42.188, 42.656]),
    "bass_masks_kick": (56.28, 8.65, 1.13, 0.37),
    "lead_lost": ((16, 24), -10.2),
    "low_width": ("Bass", 160.5, 0.85),
}


def _song(name: str, bpm: float, sections: list, stems: dict, roles: dict, faulty: dict, faults: list, tol: dict, give: bool) -> G.Song:
    frames = len(next(iter(stems.values())))
    song = G.Song(name, "other", bpm, 4, sections, give, [], faults, frames)
    peak = max(float(np.max(np.abs(sum(faulty.values())))), 1e-9)
    g = min(1.0, 10 ** (-1.5 / 20) / peak)
    for key, clean in stems.items():
        active = []
        for i in range(len(sections)):
            a, b = song.span(i)
            active.append(bool(np.sqrt(np.mean(clean[a:b] ** 2)) > 1e-4))
        track = G.Track(key, roles[key], False, active)
        ref = (clean * g).astype(np.float32)
        track.audio = (faulty[key] * g).astype(np.float32)
        track.lufs = G.section_lufs(song, ref, track)
        track.tol = tol.get(key, G.LEVEL[roles[key]][1])
        track.ref_bands = G.thirds(ref)
        if track.lufs:
            song.tracks.append(track)
    return song


def agent_test(clean: bool) -> G.Song:
    bpm, bars = 128, 32
    beat = 60 / bpm
    bar_s = 4 * beat
    n_all = int((bars * bar_s + 1.0) * RATE)
    rng = np.random.default_rng(7)
    t = S.seconds

    def zeros():
        return np.zeros((n_all, 2))

    def add(buf, start, sig, pan=0.0):
        i = int(start * RATE)
        if i >= n_all:
            return
        sig = np.asarray(sig)
        if sig.ndim == 1:
            a = (pan + 1) * np.pi / 4
            sig = np.stack([sig * np.cos(a), sig * np.sin(a)], 1) * np.sqrt(2)
        k = min(len(sig), n_all - i)
        buf[i : i + k] += sig[:k]

    env, bp, lp, hp, saw, mtof = S.env, S.bp, S.lp, S.hp, S.saw, S.mtof
    prog = [(45, [57, 60, 64]), (41, [57, 60, 65]), (48, [55, 60, 64]), (43, [55, 59, 62])]
    chord = lambda bar: prog[(bar // 2) % 4]
    sec = lambda bar: ["intro", "verse", "chorus", "outro"][bar // 8]
    names = ["Kick", "Snare", "Clap", "Hats", "Shaker", "Conga", "Crash", "Bass", "Keys", "Pad", "Strings", "Pluck", "Lead Vox", "Backing Vox", "Riser", "Impact"]
    X = {k: zeros() for k in names}
    for bar in range(bars):
        s = sec(bar)
        b0 = bar * bar_s
        root, notes = chord(bar)
        if not (s == "intro" and bar < 4):
            for b in range(4):
                n = int(.32 * RATE)
                tt = t(n)
                k = np.sin(2 * np.pi * np.cumsum(52 + 110 * np.exp(-tt / .028)) / RATE) * np.exp(-tt / .13)
                k += hp(rng.standard_normal(n), 2000) * np.exp(-tt / .004) * .25
                add(X["Kick"], b0 + b * beat, k * env(n, .001, .02))
        if s in ("verse", "chorus", "outro") and not (s == "outro" and bar >= 30):
            for b in (1, 3):
                n = int(.25 * RATE)
                tt = t(n)
                add(X["Snare"], b0 + b * beat, (np.sin(2 * np.pi * 185 * tt) * np.exp(-tt / .05) * .6 + bp(rng.standard_normal(n), 900, 7000) * np.exp(-tt / .07) * .8) * env(n, .001, .02))
                if s == "chorus":
                    n = int(.3 * RATE)
                    tt = t(n)
                    c = np.zeros(n)
                    for off in (0, .011, .023):
                        j = int(off * RATE)
                        c[j:] += rng.standard_normal(n - j) * np.exp(-tt[: n - j] / (.012 if off < .02 else .09))
                    add(X["Clap"], b0 + b * beat, bp(c, 800, 5000) * env(n, .001, .02), .05)
        step = 8 if s != "chorus" else 16
        for i in range(step):
            n = int((.05 if i % 2 == 0 else .09) * RATE)
            tt = t(n)
            h = hp(rng.standard_normal(n), 7500, 4) * np.exp(-tt / (.018 if i % 2 == 0 else .035)) * (1.0 if i % 2 == 0 else .7)
            add(X["Hats"], b0 + i * bar_s / step, h * env(n, .001, .01), .25)
        if s in ("verse", "chorus"):
            for i in range(16):
                n = int(.07 * RATE)
                add(X["Shaker"], b0 + i * bar_s / 16, bp(rng.standard_normal(n), 4000, 9000) * env(n, .02, .04) * (1.0 if i % 4 == 2 else .55), -.4)
        if s in ("verse", "chorus", "outro"):
            for i, p in [(3, 62), (6, 57), (11, 62), (14, 57), (15, 64)]:
                n = int(.18 * RATE)
                tt = t(n)
                f = mtof(p) * (1 + .15 * np.exp(-tt / .02))
                c = np.sin(2 * np.pi * np.cumsum(f) / RATE) * np.exp(-tt / .06) + bp(rng.standard_normal(n), 700, 2500) * np.exp(-tt / .01) * .3
                add(X["Conga"], b0 + i * bar_s / 16, c * env(n, .002, .02), .45 if p != 57 else -.25)
        if bar in (8, 16, 20, 24):
            n = int(2.0 * RATE)
            tt = t(n)
            c = np.stack([hp(rng.standard_normal(n), 3500) * np.exp(-tt / .6) for _ in range(2)], 1)
            add(X["Crash"], b0, c * env(n, .002, .1)[:, None])
            n = int(1.2 * RATE)
            tt = t(n)
            im = np.sin(2 * np.pi * np.cumsum(40 + 80 * np.exp(-tt / .08)) / RATE) * np.exp(-tt / .35) + lp(rng.standard_normal(n), 900) * np.exp(-tt / .2) * .6
            add(X["Impact"], b0, im * env(n, .002, .1))
        if s != "intro":
            for i in [1, 3, 5, 6, 7] if s != "chorus" else [1, 2, 3, 5, 6, 7]:
                n = int(.2 * RATE)
                tt = t(n)
                f = mtof(root - 12 if root > 43 else root)
                add(X["Bass"], b0 + i * beat / 2, (lp(saw(f, n), 650) * .6 + np.sin(2 * np.pi * f * tt) * .8) * env(n, .008, .05))
        if s in ("verse", "chorus", "outro"):
            for i in (0, 3, 6, 10, 13):
                n = int(.28 * RATE)
                tt = t(n)
                x = np.zeros((n, 2))
                for k, m in enumerate(notes):
                    f = mtof(m)
                    v = np.sin(2 * np.pi * f * tt + 1.6 * np.exp(-tt / .1) * np.sin(2 * np.pi * f * tt))
                    a = ((k - 1) * .45 + 1) * np.pi / 4
                    x += np.stack([v * np.cos(a), v * np.sin(a)], 1)
                add(X["Keys"], b0 + i * bar_s / 16, x * (np.exp(-tt / .12) * env(n, .004, .05))[:, None])
        if bar % 2 == 0:
            n = int((2 * bar_s + .3) * RATE)
            x = np.zeros((n, 2))
            for m in notes:
                for ch, det in ((0, -.004), (1, .004)):
                    x[:, ch] += saw(mtof(m) * (1 + det), n, rng.random()) + saw(mtof(m) * (1 - det * 1.7), n, rng.random())
            add(X["Pad"], b0, lp(x, 1800) * env(n, .35, .35)[:, None])
            if s in ("chorus", "outro"):
                y = np.zeros((n, 2))
                for m in (notes[0] + 12, notes[2] + 12):
                    for ch, det in ((0, .006), (1, -.006)):
                        y[:, ch] += saw(mtof(m) * (1 + det), n, rng.random())
                add(X["Strings"], b0, bp(y, 300, 5500) * env(n, .5, .4)[:, None])
        if s in ("intro", "chorus", "outro"):
            for i in range(8):
                n = int(.22 * RATE)
                tt = t(n)
                x = lp(saw(mtof(notes[[0, 1, 2, 1][i % 4]] + 12), n), 3800) * np.exp(-tt / .07)
                add(X["Pluck"], b0 + i * beat / 2, x * env(n, .002, .02), -.5 if i % 2 == 0 else .5)

    def voice(m, dur, formants, vib=.008):
        n = int(dur * RATE)
        tt = t(n)
        src = saw(mtof(m) * (1 + vib * np.sin(2 * np.pi * 5.4 * tt) * np.clip((tt - .15) / .2, 0, 1)), n)
        y = np.zeros(n)
        for fc, bw, g in formants:
            b, a = signal.iirpeak(fc, fc / bw, fs=RATE)
            y += signal.lfilter(b, a, src) * g
        return (y + lp(src, 900) * .15) * env(n, .03, .08)

    A = [(730, 90, 1), (1090, 110, .6), (2440, 160, .25)]
    E = [(530, 80, 1), (1840, 130, .5), (2480, 160, .2)]
    O = [(570, 80, 1), (840, 90, .6), (2410, 160, .1)]
    mel = {0: [(0, 1.5, 69), (1.5, .5, 72), (2, 2, 76)], 1: [(0, 1, 74), (1, 1, 72), (2, 1.5, 69)], 2: [(0, 1.5, 69), (1.5, .5, 72), (2, 2, 77)],
           3: [(0, 1, 76), (1, 1, 74), (2, 2, 72)], 4: [(0, 1, 76), (1, 1, 79), (2, 2, 76)], 5: [(0, 1, 72), (1, .5, 74), (1.5, .5, 72), (2, 2, 67)],
           6: [(0, 1.5, 74), (1.5, .5, 71), (2, 1, 74), (3, 1, 76)], 7: [(0, 2, 79), (2, 1.5, 74)]}
    for bar in range(8, 24):
        for k, (b, dur, m) in enumerate(mel[bar % 8]):
            st = bar * bar_s + b * beat
            add(X["Lead Vox"], st, voice(m, dur * beat * .95, [A, E, A, O][(bar + k) % 4]))
            if k == 0:
                n = int(.07 * RATE)
                add(X["Lead Vox"], st - .05, bp(rng.standard_normal(n), 4500, 9000) * env(n, .015, .03) * .06)
        if bar >= 16 and bar % 2 == 0:
            _root, notes = chord(bar)
            for i, m in enumerate(notes):
                add(X["Backing Vox"], bar * bar_s, voice(m + 12, 2 * bar_s * .95, O, .006), (i - 1) * .7)
    for bar in (7, 15, 23):
        n = int(bar_s * RATE)
        tt = t(n)
        x, y = rng.standard_normal(n), np.zeros(n)
        for i in range(0, n, 2048):
            fr = i / n
            y[i : i + 2048] = bp(x[i : i + 2048], 400 + 5000 * fr, 900 + 9000 * fr)
        add(X["Riser"], bar * bar_s, y * (tt / tt[-1]) ** 2 * env(n, .01, .01))
    target = {"Kick": -7, "Snare": -11, "Clap": -15, "Hats": -19, "Shaker": -23, "Conga": -18, "Crash": -17, "Bass": -10, "Keys": -15, "Pad": -21,
              "Strings": -21, "Pluck": -18, "Lead Vox": -9, "Backing Vox": -19, "Riser": -18, "Impact": -12}
    for k in names:
        X[k] = X[k] * (10 ** (target[k] / 20) / np.max(np.abs(X[k])))
    P = AGENT_PLAN
    F = {k: v.copy() for k, v in X.items()}
    faults = []
    if not clean:
        hz, db, q, hold = P["bass_masks_kick"]
        bz = zeros()
        for bar in range(8, bars):
            root, _ = chord(bar)
            f = mtof(root - 12 if root > 43 else root)
            for i in [1, 3, 5, 6, 7] if sec(bar) != "chorus" else [1, 2, 3, 5, 6, 7]:
                n = int(hold * RATE)
                add(bz, bar * bar_s + i * beat / 2, (lp(saw(f, n), 650) * .6 + np.sin(2 * np.pi * f * t(n)) * .8) * env(n, .008, .05))
        bz *= 10 ** (target["Bass"] / 20) / np.max(np.abs(bz))
        F["Bass"] = G.peaking(bz, hz, db, q)
        faults.append({"type": "masking", "track": "Bass", "hz": hz, "db": db})
        for name, hz, db, q in P["mud"]:
            F[name] = G.peaking(F[name], hz, db, q)
            faults.append({"type": "resonance", "track": name, "hz": hz, "db": db})
        name, hz, db, q = P["harsh"]
        F[name] = G.peaking(F[name], hz, db, q)
        faults.append({"type": "harsh", "track": name, "hz": hz, "db": db})
        for name, db in P["levels"]:
            F[name] = F[name] * 10 ** (db / 20)
            faults.append({"type": "level", "track": name, "db": db})
        (a_bar, b_bar), db = P["lead_lost"]
        g = np.ones(n_all)
        g[int(a_bar * bar_s * RATE) - int(.06 * RATE) : int(b_bar * bar_s * RATE) - int(.06 * RATE)] = 10 ** (db / 20)
        g = signal.sosfiltfilt(signal.butter(1, 40, fs=RATE, output="sos"), g)
        F["Lead Vox"] = F["Lead Vox"] * g[:, None]
        faults.append({"type": "section", "track": "Lead Vox", "section": 2, "bars": [a_bar, b_bar], "db": db})
        peak, lo, hi, at = P["sibilance"]
        srng = np.random.default_rng(11)
        for st in at:
            n = int(.09 * RATE)
            x = bp(srng.standard_normal(n), lo, hi, 4) * env(n, .008, .02)
            add(F["Lead Vox"], st - .04, x * (10 ** (peak / 20) / np.max(np.abs(x))))
        faults.append({"type": "sibilance", "track": "Lead Vox", "hz": 7500.0})
        track, below, ratio = P["low_width"]
        mid = F[track].mean(1)
        low = lp(mid, below, 4)
        d = int(.009 * RATE)
        side = np.concatenate([np.zeros(d), low[:-d]]) - low * .3
        side *= ratio * np.sqrt(np.mean(low ** 2) / np.mean(side ** 2))
        F[track] = F[track] + np.stack([side, -side], 1)
        faults.append({"type": "wide_low", "track": track})
    roles = {"Kick": "kick", "Snare": "snare", "Clap": "clap", "Hats": "hats", "Shaker": "shaker", "Conga": "perc", "Crash": "crash", "Bass": "bass",
             "Keys": "keys", "Pad": "pad", "Strings": "strings", "Pluck": "pluck", "Lead Vox": "lead_vocal", "Backing Vox": "backing_vocal", "Riser": "riser", "Impact": "impact"}
    sections = [("intro", 0, 8), ("verse", 8, 16), ("chorus", 16, 24), ("outro", 24, 32)]
    return _song("agent-test-clean" if clean else "agent-test", bpm, sections, X, roles, F, faults, {}, False)


def _bars(sections: list, bar_s: float, which: tuple):
    for name, a, b in sections:
        if name in which:
            for bar in range(a, b):
                yield bar, bar * bar_s


def peaks(clean: bool) -> G.Song:
    """Additive, FM and filtered-noise parts; the balance is a list of peak levels."""
    bpm, rng = 92, np.random.default_rng(4242)
    beat = 60 / bpm
    bar_s = 4 * beat
    sections = [("verse", 0, 6), ("chorus", 6, 12), ("verse", 12, 14), ("chorus", 14, 18)]
    frames = int((18 * bar_s + 1) * RATE)
    every = ("verse", "chorus")
    X = {}

    def part(name, which, steps, make, pan=0.0):
        c = G.Canvas(frames)
        for bar, t0 in _bars(sections, bar_s, which):
            for step in steps:
                c.add(t0 + step * beat, make(bar, step), pan)
        X[name] = c.x

    def thud(bar, step):
        n = int(.3 * RATE)
        t = S.seconds(n)
        return np.tanh(2 * S.sine(48 + 70 * np.exp(-t / .02), n)) * np.exp(-t / .1) * S.env(n, .002, .02)

    def crack(bar, step):
        n = int(.22 * RATE)
        t = S.seconds(n)
        return (S.bp(rng.standard_normal(n), 1200, 6000) * np.exp(-t / .06) + S.sine(205, n) * np.exp(-t / .04)) * S.env(n, .001, .02)

    def tick(bar, step):
        n = int(.05 * RATE)
        return S.hp(rng.standard_normal(n), 8000, 4) * S.env(n, .001, .04)

    roots = [38, 45, 41, 43]

    def fm(note, seconds, index, decay):
        n = int(seconds * RATE)
        t = S.seconds(n)
        f = S.mtof(note)
        return np.sin(2 * np.pi * f * t + index * np.exp(-t / .3) * np.sin(2 * np.pi * 2 * f * t)) * np.exp(-t / decay) * S.env(n, .005, .06)

    part("Drums Low", every, [0, 1.75, 2.5], thud)
    part("Drums Mid", every, [1, 3], crack)
    part("Metal", every, [i / 2 for i in range(8)], tick, .3)
    part("Low Line", every, [0, 1.5, 2, 3.5], lambda bar, step: fm(roots[(bar // 2) % 4], .45, 1.2, .35))
    part("Bells", ("chorus",), [0, 1.5, 3], lambda bar, step: fm(roots[(bar // 2) % 4] + 31 + int(step), 1.0, 2.5, .5), -.4)
    part("Comp Chords", every, [.5, 2.5], lambda bar, step: sum(fm(roots[(bar // 2) % 4] + 12 + i, .9, .7, .8) for i in (0, 7, 15)), .35)
    part("Wash", every, [0], lambda bar, step: S.lp(sum(S.saw(S.mtof(roots[(bar // 2) % 4] + 24 + i) * (1 + .003 * i / 7), int(bar_s * RATE), i / 17) for i in (0, 3, 7, 10)), 2500) * S.env(int(bar_s * RATE), .4, .4))

    def melody(bar, step):
        note = 62 + [0, 3, 5, 7, 10, 12][int(rng.integers(6))]
        n = int(beat * .9 * RATE)
        t = S.seconds(n)
        f = S.mtof(note) * (1 + .007 * np.sin(2 * np.pi * 5.2 * t))
        x = sum(S.sine(f * h, n) * np.exp(-((f.mean() * h - 900) / 700) ** 2) + S.sine(f * h, n) * .5 * np.exp(-((f.mean() * h - 2600) / 500) ** 2) for h in range(1, 14))
        return x * S.env(n, .04, .08)

    part("Voice", every, [0, 1, 2, 3], melody)
    levels = {"Drums Low": -6, "Drums Mid": -10, "Metal": -22, "Low Line": -11, "Bells": -20, "Comp Chords": -16, "Wash": -23, "Voice": -9}
    roles = {"Drums Low": "kick", "Drums Mid": "snare", "Metal": "hats", "Low Line": "bass", "Bells": "pluck", "Comp Chords": "keys", "Wash": "pad", "Voice": "lead_vocal"}
    for k in X:
        X[k] *= 10 ** (levels[k] / 20) / np.max(np.abs(X[k]))
    F = {k: v.copy() for k, v in X.items()}
    faults = []
    if not clean:
        F["Comp Chords"] = F["Comp Chords"] * 10 ** (9.5 / 20)
        faults.append({"type": "level", "track": "Comp Chords", "db": 9.5})
        F["Drums Mid"] = F["Drums Mid"] * 10 ** (-10 / 20)
        faults.append({"type": "level", "track": "Drums Mid", "db": -10.0})
        F["Wash"] = G.peaking(F["Wash"], 420.0, 13.0, 3.0)
        faults.append({"type": "resonance", "track": "Wash", "hz": 420.0, "db": 13.0})
        song = G.Song(0, "", bpm, 4, sections, True, [], [], frames)
        F["Voice"] = F["Voice"] * G.section_curve(song, [0.0, -10.0, 0.0, 0.0])
        faults.append({"type": "section", "track": "Voice", "section": 1, "bars": [6, 12], "db": -10.0})
    return _song("peaks-clean" if clean else "peaks", bpm, sections, X, roles, F, faults, {}, True)


def takes(clean: bool) -> G.Song:
    """Recordings only; the balance is a list of average levels of the sounding part."""
    bpm, rng = 84, np.random.default_rng(31337)
    beat = 60 / bpm
    bar_s = 4 * beat
    sections = [("intro", 0, 2), ("verse", 2, 8), ("chorus", 8, 14), ("outro", 14, 16)]
    frames = int((16 * bar_s + 1) * RATE)
    X = {}

    def canvas():
        return G.Canvas(frames)

    c = canvas()
    pool = S.files("guitar")
    src = S.read(pool[17]).astype(np.float64)
    c.add(0, np.take(src, np.arange(0, frames - RATE), mode="wrap"), -.3)
    X["Nylon"] = c.x
    c = canvas()
    singer = [p for p in S.files("voice") if "/female3/" in p and "/excerpts/" in p]
    at = 2 * bar_s
    while at < 14 * bar_s - 2:
        take = S.read(singer[int(rng.integers(len(singer)))])
        start = int(np.argmax(np.abs(take) > .08))
        n = int(min(3.2, 14 * bar_s - at - .2) * RATE)
        c.add(at, np.take(take, np.arange(start, start + n), mode="wrap") * S.env(n, .03, .15), 0)
        at += n / RATE + .5
    X["Singer"] = c.x
    roots = [48, 53, 55, 50]
    for name, which, make, pan in (
        ("Upright", ("verse", "chorus", "outro"), lambda bar: sum(S.played("piano", roots[bar % 4] + i, bar_s * .9, rng) for i in (0, 4, 7)), .25),
        ("Sections Low", ("chorus",), lambda bar: S.played("cellos", roots[bar % 4] - 12, bar_s, rng), .4),
        ("Sections High", ("chorus",), lambda bar: S.played("violins", roots[bar % 4] + 19, bar_s, rng), -.45),
        ("Horns", ("chorus", "outro"), lambda bar: S.played("horn", roots[bar % 4] + 7, bar_s * .8, rng), .1),
    ):
        c = canvas()
        for bar, t0 in _bars(sections, bar_s, which):
            c.add(t0, make(bar), pan)
        X[name] = c.x
    for name, category, steps, pan in (("Big Drum", "kick", (0, 2), 0.0), ("Side Drum", "snare", (1, 3), .05), ("Shakes", "tambourine", (1, 1.5, 3, 3.5), -.5)):
        c = canvas()
        for _bar, t0 in _bars(sections, bar_s, ("verse", "chorus")):
            for step in steps:
                c.add(t0 + step * beat, S.hit(category, rng), pan)
        X[name] = c.x
    levels = {"Nylon": -25, "Singer": -18, "Upright": -24, "Sections Low": -27, "Sections High": -28, "Horns": -27, "Big Drum": -22, "Side Drum": -25, "Shakes": -33}
    roles = {"Nylon": "guitar", "Singer": "lead_vocal", "Upright": "piano", "Sections Low": "strings", "Sections High": "strings", "Horns": "brass", "Big Drum": "kick", "Side Drum": "snare", "Shakes": "tambourine"}
    for k, x in X.items():
        mono = x.mean(1)
        frame = mono[: len(mono) // 4800 * 4800].reshape(-1, 4800)
        rms = np.sqrt((frame ** 2).mean(1))
        X[k] = x * 10 ** (levels[k] / 20) / np.sqrt(np.mean(rms[rms > rms.max() * .03] ** 2))
    F = {k: v.copy() for k, v in X.items()}
    faults = []
    if not clean:
        F["Upright"] = F["Upright"] * 10 ** (9 / 20)
        faults.append({"type": "level", "track": "Upright", "db": 9.0})
        F["Shakes"] = F["Shakes"] * 10 ** (10 / 20)
        faults.append({"type": "level", "track": "Shakes", "db": 10.0})
        F["Nylon"] = G.peaking(F["Nylon"], 3400.0, 12.0, 1.4)
        faults.append({"type": "harsh", "track": "Nylon", "hz": 3400.0, "db": 12.0})
        song = G.Song(0, "", bpm, 4, sections, True, [], [], frames)
        F["Singer"] = F["Singer"] * G.section_curve(song, [0.0, 0.0, -10.0, 0.0])
        faults.append({"type": "section", "track": "Singer", "section": 2, "bars": [8, 14], "db": -10.0})
    return _song("takes-clean" if clean else "takes", bpm, sections, X, roles, F, faults, {}, False)


SONGS = {name: (lambda f=f, c=c: f(c)) for base, f in (("agent-test", agent_test), ("peaks", peaks), ("takes", takes))
         for name, c in ((base, False), (base + "-clean", True))}
