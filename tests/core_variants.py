"""Every named variant in the table of names, heard against its neighbours: the
ones listed under the same entry, and that entry's own setting. Loudness is
matched first, so a variant that is only louder or quieter does not count.
Material is generated here."""
import json
import unittest
from itertools import combinations

import numpy as np

from core_mastering import ROOT, S, core_host, integrated, lin, music, play, song, stage, wasm
from core_room import guitar, hats, stereo, voice
from core_sound_choices import edited_while_playing

# What the loudness-matched difference of two neighbours must at least reach,
# relative to the signal, on one of the materials.
APART_DB = -40.0

# Settings shared by every neighbour, so that the tool is at work at all.
WORKING = {
    "paw:comp": {"threshold_db": -30.0, "ratio": 4.0},
    "paw:limit": {"gain_db": 9.0},
    "paw:clip": {"threshold_db": -14.0},
    "paw:drive": {"drive_db": 15.0},
    "paw:tape": {"drive_db": 9.0},
    "paw:deess": {},
    "paw:smooth": {},
}


# The choices on a card that were compared: kind, control, settings under which the tool is at work.
ON_THE_CARD = (("paw:comp", "character", WORKING["paw:comp"]), ("paw:drive", "tuning", {"drive_db": 15.0}), ("paw:tape", "tuning", {"drive_db": 9.0}),
               ("paw:reverb", "tuning", {"space": "hall"}), ("paw:limit", "character", {"gain_db": 9.0}))


def variants():
    entries = json.loads((ROOT / "integrations/minimax-code/miniapp/client/names.json").read_text(encoding="utf-8"))["entries"]
    groups = {}
    for entry in entries:
        if entry.get("of") and entry["kind"] == "effect":
            groups.setdefault(entry["of"], []).append(entry)
    for main in entries:
        if main["id"] in groups:
            groups[main["id"]].insert(0, main)
    return groups


def material():
    length = 6 * S
    lead = stereo(voice()[:length])
    lead = lead / np.abs(lead).max() * 0.6
    chords = stereo(guitar()[:length] + hats()[:length])
    chords = chords / np.abs(chords).max() * 0.6
    mix = music(6)
    return {"voice": lead.astype(np.float32), "chords": chords.astype(np.float32), "mix": (mix / np.abs(mix).max() * 0.7).astype(np.float32)}


def heard(entry, core, sounds):
    """What each material sounds like through the entry's setting."""
    tool = entry["add"]["tool"]
    params = {**WORKING.get(tool, {}), **entry["add"].get("params", {})}
    if tool == "paw:room":
        return {name: listened(params, core, sounds, name) for name in ("chords", "mix")}
    return {name: play(stage(tool, **params), audio, core=core) for name, audio in sounds.items()}


def listened(params, core, sounds, name):
    """Make room on one material, with the voice as the lead it makes room for."""
    made = {"bpm": 120, "tracks": {"Lead": {}, "T": {"fx": [{"fx": "paw:room", "id": "r", "params": params, "key": {"from": [{"track": "Lead", "tap": "fader"}]}}]}}}
    inputs = {("track", "Lead"): sounds["voice"], ("track", "T"): sounds[name]}
    out, _ = core_host.render(made, inputs, 0, len(sounds[name]), kinds=("post",), core=core)
    return out[("post", "T")]


def apart(a, b):
    """The difference of two renders in dB relative to the first, at equal loudness."""
    a, b = a.astype(np.float64), b.astype(np.float64)
    b = b * lin(integrated(a.astype(np.float32)) - integrated(b.astype(np.float32)))
    return 10 * np.log10(np.mean((a - b) ** 2) / np.mean(a**2) + 1e-20)


def distances():
    """(group, first, second, dB) for every pair of neighbours, on the material that tells them apart best."""
    core, sounds, out = core_host.Core(wasm()), material(), []
    for group, entries in variants().items():
        renders = {entry["id"]: heard(entry, core, sounds) for entry in entries}
        for first, second in combinations(renders, 2):
            out.append((group, first, second, max(apart(renders[first][name], renders[second][name]) for name in renders[first])))
    return out


class Variants(unittest.TestCase):
    def test_every_variant_is_heard_differently_from_its_neighbours(self):
        same = [f"{first} and {second}: {level:.1f} dB" for _, first, second, level in distances() if level < APART_DB]
        self.assertEqual(same, [])

    def test_switching_a_choice_on_a_card_while_playing_never_drops_the_sound_out(self):
        x = stereo((0.25 * np.sin(2 * np.pi * 220 * np.arange(4 * S) / S)).astype(np.float32))
        table = {t["kind"]: t for t in core_host.Core(wasm()).describe()["tools"]}
        for kind, name, params in ON_THE_CARD:
            values = next(c for c in table[kind]["controls"] if c["name"] == name)["values"]
            for first, second in zip(values, values[1:] + values[:1]):
                stages = [{"bpm": 120, "sound": 3, "tracks": {"T": {"fx": [stage(kind, **params, **{name: value})]}}} for value in (first, second)]
                y = edited_while_playing(*stages, x, 2 * S)[:, 0]
                steady = min(np.abs(y[S : 2 * S]).max(), np.abs(y[-S // 2 :]).max())
                cycle = S // 220 + 2
                quietest = min(np.abs(y[i : i + cycle]).max() for i in range(2 * S - S // 10, 3 * S, cycle))
                self.assertGreater(20 * np.log10(quietest / steady), -6.0, f"{kind}: {first} to {second}")

    def test_the_check_refuses_the_same_setting_twice(self):
        sounds = material()
        core = core_host.Core(wasm())
        once = play(stage("paw:comp", **WORKING["paw:comp"]), sounds["mix"], core=core)
        again = play(stage("paw:comp", **WORKING["paw:comp"]), sounds["mix"], core=core)
        self.assertLess(apart(once, again), APART_DB)


if __name__ == "__main__":
    unittest.main()
