"""What Live needs to play a song's returns as the export makes them.

A return chain that answers like a filter (equalisers, reverbs, delays) is
measured once through the export's own effect code: its response to an impulse
on each side. Live runs what the tracks send through that response, so faders
and sends are heard at once. Any other chain (compression, drive, moving
effects) has no such response; Live then plays the return as the export prints
it for the song as saved.
"""

import dataclasses
import hashlib
import json
from pathlib import Path

import numpy as np

import daw
import plugin_print
import project
import vst_host

S = daw.S
LEAD = S // 2
FIRST_S = 4
MAX_S = 16
# The impulse is this large, so that a chain's own rounding noise lies far below its response.
IMPULSE = 16.0
BLOCK = S // 100
# A response has ended where it stays this far below its peak, or at the noise a chain never leaves.
QUIET = 10 ** (-100 / 20)
# A chain that has not fallen this far by MAX_S has no response to measure.
DECAYED = 10 ** (-80 / 20)
# The response must predict the chain's answer to a test signal this closely, relative to its peak.
LINEAR = 10 ** (-60 / 20)


def _isolated() -> bool:
    return vst_host.resolve_mode(None)[0] == "process"


def _run(chain, x: np.ndarray, song_time=None, clock=None) -> np.ndarray:
    told = {} if clock is None else {"clock": clock, "clock_start": 0}
    return np.asarray(daw._apply_fx(x, chain, None, daw._UNTOLD_BAR_S, 0, isolated=_isolated(), song_time=song_time, **told),
                      dtype=np.float64)


def _told(chain) -> bool:
    """Whether any stage of the chain is told the song's time."""
    return daw._has_native(chain) and any(stage.get("sound", 1) >= project.EXPORT_SOUND for stage in chain
                                          if daw._has_native([stage]))


def _moves(chain, song_time) -> bool:
    """Whether automation moves a stage's controls, so no one response can stand for the chain."""
    if song_time is None or not song_time.lanes or not _told(chain):
        return False
    lanes = daw._native_tools().segments(chain, song_time.lanes)
    return any(native and moved for native, _stages, moved in lanes)


def _test_signal(frames: int) -> np.ndarray:
    """Noise at four levels, different on each side, then silence."""
    x = np.zeros((frames, 2), np.float32)
    rng = np.random.default_rng(7)
    piece = S // 4
    for i, level in enumerate((1.0, 0.25, 0.03, 0.003)):
        x[LEAD + i * piece : LEAD + (i + 1) * piece] = rng.uniform(-level, level, (piece, 2))
    return x


def _convolve(x: np.ndarray, h: np.ndarray) -> np.ndarray:
    size = 1 << (len(x) + len(h) - 1).bit_length()
    X = np.fft.rfft(x, size, axis=0)
    H = np.fft.rfft(h, size, axis=0)
    # h holds left to left, left to right, right to left, right to right.
    out = np.stack([X[:, 0] * H[:, 0] + X[:, 1] * H[:, 2], X[:, 0] * H[:, 1] + X[:, 1] * H[:, 3]], axis=1)
    return np.fft.irfft(out, size, axis=0)[: len(x)]


def _length(h: np.ndarray) -> int | None:
    """Frames of a response worth keeping, or None while it still rings at its end."""
    blocks = len(h) // BLOCK
    peaks = np.max(np.abs(h[: blocks * BLOCK].reshape(blocks, BLOCK, -1)), axis=(1, 2))
    peak = float(peaks.max())
    floor = float(peaks[-50:].max())
    if floor > peak * DECAYED:
        return None
    above = np.nonzero(peaks > max(2.0 * floor, peak * QUIET))[0]
    return (int(above[-1]) + 1) * BLOCK


def response(chain, song_time=None, clock=None) -> np.ndarray | None:
    """The chain's response as (frames, 4), or None when a response can't stand for it."""
    if _moves(chain, song_time):
        return None
    seconds = FIRST_S
    while True:
        frames = LEAD + seconds * S
        sides = []
        for side in (0, 1):
            x = np.zeros((frames, 2), np.float32)
            x[LEAD, side] = IMPULSE
            sides.append(_run(chain, x, song_time, clock) / IMPULSE)
        whole = np.concatenate(sides, axis=1)
        if not np.isfinite(whole).all() or not np.any(whole):
            return None
        h = whole[LEAD:]
        end = _length(h)
        if end is not None:
            break
        if seconds >= MAX_S:
            return None
        seconds *= 2
    if float(np.max(np.abs(whole[:LEAD]))) > float(np.max(np.abs(h))) * DECAYED:
        return None  # sound before the impulse: a response can't be played early
    h = h[:end]
    probe = _test_signal(LEAD + S + len(h))
    heard = _run(chain, probe, song_time, clock)
    peak = float(np.max(np.abs(heard)))
    off = float(np.max(np.abs(heard - _convolve(probe.astype(np.float64), h))))
    if off > max(peak, 1e-6) * LINEAR:
        return None
    return h.astype(np.float32)


def _name(chain, song_time=None, clock=None) -> str:
    """What the chain's response depends on."""
    spec = [chain, daw._raw_dependencies({"fx": chain}), daw._engine_source_hash(), _isolated()]
    if song_time is not None and _told(chain):
        spec.append([song_time.bpm, song_time.time_signature, song_time.lanes])
    if clock is not None:
        spec.append(dataclasses.asdict(clock))
    return hashlib.sha256(json.dumps(spec, sort_keys=True, default=str).encode()).hexdigest()[:16]


def _measured(cache: Path, bus: str, chain, song_time=None, clock=None) -> dict | None:
    """The kept answer for this chain, measured the first time."""
    note = cache / "returns" / (_name(chain, song_time, clock) + ".json")
    file = f"{bus}_return_{note.stem}.wav"
    if note.is_file():
        kept = json.loads(note.read_text(encoding="utf-8"))
        if not kept["linear"]:
            return None
        if (cache / file).is_file():
            return {"file": file, "mono": kept["mono"]}
    h = response(chain, song_time, clock)
    mono = False
    if h is not None:
        # Both sides alike means the chain hears their sum: two convolutions instead of four.
        mono = bool(np.max(np.abs(h[:, :2] - h[:, 2:])) <= np.max(np.abs(h)) * 1e-6)
        # One input for both sides is the average of the two, so its response is both of theirs together.
        daw._write_wav_atomic(cache / file, (h[:, :2] + h[:, 2:]) if mono else h, cache=True)
    note.parent.mkdir(parents=True, exist_ok=True)
    note.write_text(json.dumps({"linear": h is not None, "mono": mono}), encoding="utf-8")
    return None if h is None else {"file": file, "mono": mono}


def mix_of(song: dict) -> dict:
    """What a printed return depends on among the things a musician changes while it plays."""
    tracks = {}
    for tid, track in (song.get("tracks") or {}).items():
        auto = track.get("automation") or {}
        tracks[tid] = [
            float(track.get("gain_db", 0.0)), float(track.get("pan", 0.0)), bool(track.get("mute")), bool(track.get("solo")),
            track.get("sends") or {}, {k: auto[k] for k in ("gain_db", "pan", "sends") if auto.get(k)},
        ]
    returns = {bus: [spec.get("chain"), float(spec.get("gain_db", 0.0))] for bus, spec in (song.get("returns") or {}).items()}
    return {"tracks": tracks, "returns": returns}


def _printed(root: Path, cache: Path, song: dict, buses: list[str], tag: str) -> dict:
    """The export's own returns over the timeline Live plays."""
    wet = daw.render_song(root, tag=tag, tracks_only=True, encode_flac=False, measure_loudness=False)["returns"]
    loop = song.get("loop") or {}
    start = 0
    if loop.get("enabled"):
        ts = tuple(song.get("time_signature", [4, 4]))
        bar_s = daw.midi_ops.beats_per_bar((int(ts[0]), int(ts[1]))) * 60.0 / float(song["bpm"])
        start = int(round(float(loop.get("start_bar", 0)) * bar_s * S))
    out = {}
    for bus in buses:
        if bus not in wet:
            continue
        audio = np.zeros((start + len(wet[bus]), 2), np.float32)
        audio[start:] = wet[bus]
        file = f"{bus}_return_{hashlib.sha256(audio.tobytes()).hexdigest()[:16]}.wav"
        if not (cache / file).is_file():
            daw._write_wav_atomic(cache / file, audio, cache=True)
        out[bus] = {"file": file, "gain_db": float(song["returns"][bus].get("gain_db", 0.0))}
    return out


def describe(root: Path, tag: str) -> dict:
    """For each return of the song: its measured response, or else its printed sound."""
    root = Path(root)
    song = project.load_song(root)
    cache = root / ".paw_cache"
    project.verify_locks(root)
    buses, unmeasured, errors = {}, [], {}
    if daw._whole_mix(song):
        return {"buses": buses, "mix": mix_of(song), "errors": errors}  # the core runs these returns
    for bus, spec in (song.get("returns") or {}).items():
        daw._render_name(bus)
        try:
            chain = daw._marked(spec["chain"], song)
            measured = _measured(cache, bus, chain, daw.SongTime.of(song, spec, 0) if daw._has_native(chain) else None,
                                 plugin_print.clock(song, spec))
        except (RuntimeError, ValueError, OSError, KeyError, FloatingPointError) as exc:
            errors[bus] = f"{type(exc).__name__}: {exc}"
            continue
        if measured:
            buses[bus] = measured
        else:
            unmeasured.append(bus)
    printed = _printed(root, cache, song, unmeasured, tag) if unmeasured else {}
    for bus in unmeasured:
        buses[bus] = {"printed": printed.get(bus)}
    return {"buses": buses, "mix": mix_of(song), "errors": errors}
