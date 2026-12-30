"""The tools under test, each run through pawmusic's own suggest and apply code.

Only the engine render is replaced: the tool hears the song's tracks from memory,
as the export would hand them over.
"""

from __future__ import annotations

import copy
import importlib.util
from pathlib import Path
import sys

import numpy as np

import generate as G

REPO = Path(__file__).resolve().parents[2]
NODE = "integrations/minimax-code/miniapp/node"


def _helper(node: Path, name: str):
    sys.path.insert(0, str(REPO / "Tools"))
    spec = importlib.util.spec_from_file_location(name, node / "pawmusic_helper.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class Session:
    """One song in front of one version of the mix actions."""

    def __init__(self, helper, song: G.Song):
        self.song = song
        self.mix = helper.mix_tools.Mix(vars(helper))
        self.doc = {"bpm": song.bpm, "bars": song.bars, "time_signature": [song.beats, 4], "master": {},
                    "tracks": {t.name: {"kind": "audio", "gain_db": 0.0, "fx": []} for t in song.tracks}}
        if song.give_sections:
            self.doc["sections"] = [{"id": f"s{i}", "name": n, "start_bar": float(a), "end_bar": float(b)} for i, (n, a, b) in enumerate(song.sections)]
        stems = {t.name: t.audio for t in song.tracks}
        master = np.zeros((song.frames, 2), np.float32)
        for audio in stems.values():
            master += audio
        box = {"stems": stems, "returns": {}, "master": master, "receipt": {}}
        self.mix.open = lambda args: (None, REPO, copy.deepcopy(self.doc))
        self.mix.hear = lambda args, root, doc, **kwargs: box
        self.mix.load_store = lambda args: {"sets": {}, "measurements": {}}
        self.mix.write_store = lambda args, store: None

    def suggest(self, kind: str, **args) -> dict:
        return self.mix.suggest({"kind": kind, **args})

    def applied(self, *op_lists) -> tuple:
        """(gains, lanes, stages) after the operations, applied as tools.keep would."""
        doc = copy.deepcopy(self.doc)
        for ops in op_lists:
            ops = [op for op in ops or [] if op.get("target") != "master"]
            if ops:
                doc = self.mix.apply_ops(None, REPO, doc, ops, None)[0]
        gains, lanes, stages = {}, {}, {}
        for name, track in doc["tracks"].items():
            if track.get("gain_db"):
                gains[name] = float(track["gain_db"])
            lane = (track.get("automation") or {}).get("gain_db")
            if lane:
                lanes[name] = lane
            if track.get("fx"):
                stages[name] = track["fx"]
        return gains, lanes, stages


def _bar(place: dict, beats: int) -> float:
    return place["bar"] - 1 + (place.get("beat", 1) - 1) / beats


def claims_of_check(song: G.Song, problems: list) -> list:
    claims = []
    for p in problems:
        claim = {"kind": p["kind"], "track": p.get("track"), "hz": p.get("hz"), "direction": p.get("direction"), "sections": None}
        if p["kind"] == "buried":
            claim["direction"] = "quiet"
        if p.get("from") and p.get("to"):
            a, b = _bar(p["from"], song.beats), _bar(p["to"], song.beats)
            claim["sections"] = [i for i, (_n, x, y) in enumerate(song.sections) if min(b, y) - max(a, x) >= .5 * (y - x)] or None
        claims.append(claim)
    return claims


def present(song: G.Song, helper) -> dict:
    s = Session(helper, song)
    levels, tone, deess = s.suggest("levels"), s.suggest("tone"), s.suggest("deess")
    change = {t.name: 0.0 for t in song.tracks}
    for move in levels["moves"]:
        change[move["track"]] = move["to_db"] - move["from_db"]
    middle = float(np.median(list(change.values())))
    claims = [{"kind": "level", "track": n, "direction": "quiet" if v > middle else "loud", "sections": None} for n, v in change.items() if abs(v - middle) >= 2]
    for f in tone["findings"]:
        kind = {"boxiness": "resonance", "ringing": "resonance", "harshness": "harsh"}.get(f["problem"], "other")
        claims.append({"kind": kind, "track": f["track"], "hz": f["hz"]})
    claims += [{"kind": "sibilance", "track": f["track"]} for f in deess.get("findings", [])]
    level_ops = s.applied(levels.get("ops"))
    return {"claims": claims, "questions": sum("question" in m for m in levels["moves"]), "level_ops": level_ops,
            "all_ops": s.applied(levels.get("ops"), tone.get("ops"), deess.get("ops"))}


def rules(song: G.Song, helper) -> dict:
    """The current tree with the model switched off."""
    helper.mix_tools.mix_suggest.mix_judge.USE_MODEL = False
    try:
        return new(song, helper)
    finally:
        helper.mix_tools.mix_suggest.mix_judge.USE_MODEL = True


def new(song: G.Song, helper) -> dict:
    s = Session(helper, song)
    # The balance here is a table, so the tool is asked for a first balance (job B). Job A, the check of
    # a balance somebody made, is judged on the real songs in real.py.
    check, levels = s.suggest("check", first=True), s.suggest("levels", first=True)
    return {"claims": claims_of_check(song, check["problems"]), "questions": len(check.get("questions", [])),
            "level_ops": s.applied(levels.get("ops")), "all_ops": s.applied(check.get("ops"))}


def fixed(song: G.Song, helper) -> dict:
    ops = ({t.name: -3.0 for t in song.tracks}, {}, {})
    return {"claims": [], "level_ops": ops, "all_ops": ops}


def equal(song: G.Song, helper) -> dict:
    """Every track at the same loudness: the naive automatic mix."""
    levels = {t.name: G.lufs(t.audio) for t in song.tracks}
    middle = float(np.median([v for v in levels.values() if v is not None]))
    gains = {n: max(-24.0, min(12.0, middle - v)) for n, v in levels.items() if v is not None}
    claims = [{"kind": "level", "track": n, "direction": "quiet" if v > 0 else "loud", "sections": None} for n, v in gains.items() if abs(v) >= 2]
    ops = (gains, {}, {})
    return {"claims": claims, "level_ops": ops, "all_ops": ops}


def allfine(song: G.Song, helper) -> dict:
    return {"claims": [], "level_ops": ({}, {}, {}), "all_ops": ({}, {}, {})}


TOOLS = {"present": present, "new": new, "rules": rules, "fixed": fixed, "equal": equal, "allfine": allfine}


def load(tool: str, baseline: Path | None = None):
    if tool == "present":
        if baseline is None:
            raise ValueError("Supply a trusted local reference tree with --baseline-repo")
        node = baseline.resolve(strict=True) / NODE
        if not (node / "pawmusic_helper.py").is_file():
            raise ValueError("Reference tree has no mix helper")
        return _helper(node, "yardstick_present")
    if tool in ("new", "rules"):
        return _helper(REPO / NODE, "yardstick_new")
    return None
