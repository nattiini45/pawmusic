"""Clean material made by script, damage made on purpose, and how close a repair
comes to the truth. All numbers here are made by this file.
"""
import numpy as np
from scipy.signal import butter, lfilter, sosfilt

S = 48000


def stereo(x, y=None):
    return np.stack([x, x if y is None else y], axis=1).astype(np.float32)


def rng(seed):
    return np.random.default_rng(seed)


def pluck(hz, seconds, seed=1, decay=0.996):
    """A Karplus-Strong string (K. Karplus and A. Strong, 1983)."""
    n = int(seconds * S)
    period = int(round(S / hz))
    line = rng(seed).uniform(-1, 1, period)
    line = lfilter([0.5, 0.5], [1], line)
    out = np.empty(n)
    for i in range(n):
        k = i % period
        out[i] = line[k]
        line[k] = decay * 0.5 * (line[k] + line[(k + 1) % period])
    return out


def drums(seconds, bpm=120, seed=3):
    """Kick, snare and hat hits on a grid: the hardest thing for a click finder."""
    g = rng(seed)
    n = int(seconds * S)
    out = np.zeros(n)
    beat = 60 / bpm
    hats = butter(2, 7000, "high", fs=S, output="sos")
    for step in range(int(seconds / beat * 2)):
        at = int(step * beat / 2 * S)
        t = np.arange(min(n - at, int(0.3 * S))) / S
        hit = 0.12 * sosfilt(hats, g.standard_normal(len(t))) * np.exp(-t / 0.02)
        if step % 4 == 0:
            hit += 0.6 * np.sin(2 * np.pi * (50 * t + 90 * 0.03 * (1 - np.exp(-t / 0.03)))) * np.exp(-t / 0.09)
        if step % 4 == 2:
            hit += (0.3 * g.standard_normal(len(t)) + 0.3 * np.sin(2 * np.pi * 190 * t)) * np.exp(-t / 0.05)
        out[at:at + len(t)] += hit
    return out


def voice(seconds, seed=5, f0=120.0):
    """A sung line: glottal pulses with vibrato through three formants, in phrases."""
    g = rng(seed)
    n = int(seconds * S)
    t = np.arange(n) / S
    notes = f0 * 2 ** (np.repeat([0, 4, 7, 5, 2, 0, 3, 7], n // 8 + 1)[:n] / 12)
    f = notes * (1 + 0.012 * np.sin(2 * np.pi * 5.5 * t))
    phase = np.cumsum(f / S)
    pulses = np.diff(np.floor(phase), prepend=0.0)
    source = lfilter([1], [1, -0.96], pulses) - 0.0
    source = np.diff(source, prepend=0.0) + 0.002 * g.standard_normal(n)
    out = np.zeros(n)
    for centre, width, gain in ((650, 90, 1.0), (1100, 110, 0.6), (2600, 170, 0.3)):
        r = np.exp(-np.pi * width / S)
        out += gain * lfilter([1 - r], [1, -2 * r * np.cos(2 * np.pi * centre / S), r * r], source)
    phrase = np.clip(np.sin(2 * np.pi * t / 2.2) * 4 + 1.5, 0, 1)
    out *= phrase
    return 0.5 * out / np.max(np.abs(out))


def chords(seconds, seed=7):
    """A soft pad and a bass line with slow attacks."""
    g = rng(seed)
    n = int(seconds * S)
    t = np.arange(n) / S
    out = np.zeros(n)
    roots = [110.0, 87.31, 130.81, 98.0]
    for k, root in enumerate(roots):
        a, b = int(k * n / len(roots)), int((k + 1) * n / len(roots))
        tt = t[a:b] - t[a]
        env = np.minimum(1, tt / 0.08) * np.minimum(1, (tt[-1] - tt) / 0.08)
        for ratio, amp in ((0.5, 0.25), (1, 0.12), (1.26, 0.09), (1.5, 0.09), (2, 0.06), (3, 0.03)):
            out[a:b] += amp * env * np.sin(2 * np.pi * root * ratio * tt + g.uniform(0, 6.28))
    return out


def string(hz, seconds, seed=1):
    """A plucked string whose brightness dies away quickly, like a guitar's."""
    n = int(seconds * S)
    period = int(round(S / hz))
    line = rng(seed).uniform(-1, 1, period)
    for _ in range(6):
        line = 0.5 * (line + np.roll(line, 1))
    out = np.empty(n)
    for i in range(n):
        k = i % period
        out[i] = line[k]
        line[k] = 0.996 * (0.6 * line[k] + 0.4 * line[(k + 1) % period])
    return out / np.max(np.abs(out))


def guitar(seed=1, notes=(110, 147, 196, 165, 131, 220, 247, 196)):
    """One note a second."""
    x = np.zeros(S * len(notes))
    for i, hz in enumerate(notes):
        at = int((i + 0.05) * S)
        note = 0.35 * string(hz, 1.0, seed * 10 + i)
        note[-2400:] *= np.linspace(1, 0, 2400)
        x[at:at + len(note)] += note[: len(x) - at]
    return x


def add_squeaks(x, seed=3):
    """Finger slides just before each note; returns the damaged copy and where they are."""
    g = rng(seed)
    out = x.copy()
    where = []
    band_pass = butter(2, [2000, 7000], "band", fs=S, output="sos")
    for i in range(1, len(x) // S):
        n = int(g.uniform(0.08, 0.14) * S)
        at = int((i - 0.19) * S)
        f = np.linspace(g.uniform(2200, 3000), g.uniform(3500, 5000), n)
        turns = np.cumsum(f) / S
        tone = np.sin(2 * np.pi * turns) + 0.5 * np.sin(4 * np.pi * turns)
        burst = (tone + 1.5 * sosfilt(band_pass, g.standard_normal(n))) * np.hanning(n)
        out[at:at + n] += 0.08 * burst / np.max(np.abs(burst))
        where.append((at, at + n))
    return out, where


def room_path(seed, delay_ms, level_db, tail_s=0.02):
    """How one instrument arrives at another's microphone."""
    g = rng(seed)
    h = np.zeros(int(0.06 * S))
    d = int(delay_ms * S / 1000)
    h[d] = 1.0
    t = np.arange(len(h) - d - 40) / S
    h[d + 40 :] += g.standard_normal(len(t)) * np.exp(-t / (tail_s / 3)) * 0.04
    return sosfilt(butter(1, 6000, "low", fs=S, output="sos"), h) * 10 ** (level_db / 20)


def heard_at(x, path):
    return np.convolve(x, path)[: len(x)]


def band(seconds=8.0):
    """Drums, plucks, voice and pad together, peak about -3 dBFS."""
    parts = drums(seconds) * 0.6 + voice(seconds) * 0.5 + chords(seconds) * 0.6
    for k, hz in enumerate((196, 246.9, 293.7, 329.6, 392, 293.7, 246.9, 220)):
        at = int(k * seconds / 8 * S)
        note = 0.18 * pluck(hz, min(1.0, seconds / 8), seed=20 + k)
        parts[at:at + len(note)] += note[: len(parts) - at]
    return 0.7 * parts / np.max(np.abs(parts))


def sdr(truth, x):
    """Signal to distortion in dB against the clean original."""
    error = np.sum((np.asarray(x, np.float64) - truth) ** 2)
    return 10 * np.log10(np.sum(np.asarray(truth, np.float64) ** 2) / max(error, 1e-20))


def changed_db(a, b):
    """How loud the change is, in dB against the input."""
    return 10 * np.log10(max(np.sum((np.asarray(a, np.float64) - b) ** 2), 1e-20) / max(np.sum(np.asarray(a, np.float64) ** 2), 1e-20))


def add_clicks(x, count, seed=11, length=(1, 40), level=(0.15, 0.6)):
    """Short faults at random places; returns the damaged copy and where they are."""
    g = rng(seed)
    out = x.copy()
    places = np.sort(g.choice(np.arange(2000, len(x) - 2000, 400), count, replace=False))
    marks = []
    for at in places:
        at = int(at + g.integers(0, 200))
        size = int(g.integers(*length))
        burst = g.standard_normal(size)
        burst /= np.max(np.abs(burst)) + 1e-9
        out[at:at + size] += g.uniform(*level) * burst * g.choice([-1, 1])
        marks.append((at, at + size))
    return out, marks


def found_share(report, marks, slack=64):
    hits = [(int(m["at"] * S), int(m["end"] * S)) for m in report["marks"]]
    found = sum(any(a < end + slack and b > start - slack for a, b in hits) for start, end in marks)
    false = sum(not any(a < end + slack and b > start - slack for start, end in marks) for a, b in hits)
    return found / len(marks), false
