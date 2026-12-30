"""Shared by the tests of paw:smooth, paw:deess, paw:transient, paw:align and
paw:breath: material made here, the rules every tool keeps and the load of one
instance. Nothing here is a test on its own."""
import ctypes
import time

import numpy as np

from core_comp import S, core_host, db, fails, lin, one, run, stereo, wasm  # noqa: F401


def stage(kind, ident="x", **fields):
    out = {"fx": kind, "id": ident}
    for name in ("auto_level", "out_db", "mix", "bypass", "scope", "key", "link", "v"):
        if name in fields:
            out[name] = fields.pop(name)
    out["params"] = fields
    return out


def apply(kind, audio, core=None, frames=None, start=0, **fields):
    """The output of one tool on track "T", as the export computes it."""
    return run(one(stage(kind, **fields)), {"T": audio}, frames=frames, start=start, core=core)["T"]


def rms_db(audio):
    return float(10 * np.log10(np.mean(np.asarray(audio, dtype=np.float64) ** 2) + 1e-30))


def tone(seconds, hz, level_db=-12.0):
    return lin(level_db) * np.sin(2 * np.pi * hz * np.arange(int(seconds * S)) / S)


def hits(count=8, every=0.5, hz=200.0, tau=0.08, level_db=-10.0, lead=0.1):
    """Sine bursts with a 1 ms onset and an exponential tail of known length."""
    n = int((lead + count * every) * S)
    out = np.zeros(n)
    onsets = []
    for k in range(count):
        at = int((lead + k * every) * S)
        onsets.append(at)
        t = np.arange(min(int(every * S), n - at)) / S
        env = np.minimum(t / 0.001, 1.0) * np.exp(-t / tau)
        out[at : at + len(t)] += lin(level_db) * env * np.sin(2 * np.pi * hz * t + 0.7)
    return stereo(out), onsets


def vowel(seconds, f0=130.0, level_db=-14.0, formants=((700, 90), (1220, 110), (2600, 160)), vibrato=0.004, folded=True):
    """A sung-vowel stand-in: a sawtooth through resonances. The plain sawtooth
    folds what lies above 24 kHz back down, which on high notes puts a much
    lower pattern under the note; `folded=False` sums its harmonics up to 20 kHz
    instead, as a voice has them."""
    from scipy.signal import lfilter

    n = int(seconds * S)
    phase = np.cumsum(f0 * (1 + vibrato * np.sin(2 * np.pi * 5.5 * np.arange(n) / S))) / S
    if folded:
        source = 2 * (phase % 1.0) - 1
    else:
        source = sum(-2 / np.pi / h * np.sin(2 * np.pi * h * phase) for h in range(1, int(20000 / (f0 * (1 + vibrato))) + 1))
    out = np.zeros(n)
    for hz, width in formants:
        r = np.exp(-np.pi * width / S)
        out += lfilter([1 - r], [1, -2 * r * np.cos(2 * np.pi * hz / S), r * r], source)
    return scaled(out * ramp(n, 0.02), level_db)


def sharp(seconds, lo=5200.0, hi=9500.0, level_db=-18.0, seed=7):
    """An "s" stand-in: band-limited noise."""
    from scipy.signal import butter, sosfilt

    n = int(seconds * S)
    noise = np.random.default_rng(seed).standard_normal(n)
    return scaled(sosfilt(butter(6, [lo, hi], "bandpass", fs=S, output="sos"), noise) * ramp(n, 0.008), level_db)


def ramp(n, seconds):
    k = min(int(seconds * S), n // 2)
    out = np.ones(n)
    out[:k] = np.sin(np.linspace(0, np.pi / 2, k)) ** 2
    out[n - k :] = out[:k][::-1]
    return out


def scaled(x, level_db):
    """`x` with that RMS level in dBFS."""
    return x * lin(level_db) / np.sqrt(np.mean(x**2) + 1e-30)


def window_gain(y, x, onsets, after, before):
    """Level change in dB over the windows `after..before` seconds behind each onset."""
    pick = np.concatenate([np.arange(o + int(after * S), o + int(before * S)) for o in onsets])
    pick = pick[pick < len(y)]
    return rms_db(y[pick]) - rms_db(x[pick])


def lanes_replay(song, inputs, frames, stored=True):
    """The export, and a second core that only gets the stored values, the way the
    Live page does. Returns both outputs. `stored=False` plants a Live page that
    never gets them."""
    first = core_host.Core(wasm())
    out = run(song, inputs, frames=frames, core=first)["T"]
    lanes = first.lanes()
    second = core_host.Core(wasm())
    second.load(song)
    if stored:
        second.load_lanes(lanes)
    post = next(i for i, o in enumerate(second.layout["outputs"]) if o["kind"] == "post" and o["name"] == "T")
    feed = [inputs.get(i["name"]) for i in second.layout["inputs"]]
    again = second.process(feed, 0, frames, outputs=[post])[0]
    return out, again


def live_is_export(song, audio, stored=True):
    out, again = lanes_replay(song, {"T": audio}, len(audio), stored)
    np.testing.assert_array_equal(out, again)
    assert float(np.abs(out - audio[: len(out)]).max()) > 0.001, "the tool did nothing"


def block_times(song, inputs, seconds):
    """Seconds spent in each 128-sample block of one playback."""
    core = core_host.Core(wasm())
    core.load(song)
    n = int(seconds * S) // 128
    views = [core._view(core.call("paw_input", k)) for k in range(len(core.layout["inputs"]))]
    feed = [inputs.get(i["name"]) for i in core.layout["inputs"]]
    if core.call("paw_needs_measuring"):
        core.process(feed, 0, n * 128)
        core.call("paw_solve")
    core.call("paw_seek", 0.0)
    run_block = core._f["paw_run"]
    store = core._store
    times = np.empty(n)
    for b in range(n):
        for view, audio in zip(views, feed):
            if audio is not None:
                view[0][:] = audio[b * 128 : b * 128 + 128, 0]
                view[1][:] = audio[b * 128 : b * 128 + 128, 1]
        t = time.perf_counter()
        run_block(store)
        times[b] = time.perf_counter() - t
    return times


def load(stages, audio, seconds=10.0, instances=8, keys=None):
    """Percent of one core per instance, over a track without the tool: average and
    the 99th percentile of blocks. Several instances make one stand out of the noise."""
    block = 128 / S
    keys = keys or {}
    def song(with_tool):
        tracks = {f"T{k}": ({"fx": [dict(s, id=f"x{k}") for s in stages]} if with_tool else {}) for k in range(instances)}
        tracks.update({name: {} for name in keys})
        return {"bpm": 120, "tracks": tracks}

    inputs = {f"T{k}": audio for k in range(instances)}
    inputs.update(keys)
    # Best of three, so another process on the machine counts less.
    def measure(with_tool):
        runs = [block_times(song(with_tool), inputs, seconds) for _ in range(3)]
        each = np.min(np.stack(runs), axis=0)
        return each.mean(), np.percentile(each, 99)

    with_mean, with_p99 = measure(True)
    bare_mean, bare_p99 = measure(False)
    return 100 * (with_mean - bare_mean) / block / instances, 100 * (with_p99 - bare_p99) / block / instances
