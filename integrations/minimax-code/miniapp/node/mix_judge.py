"""One judgement of a whole mix from what each track measured once (mix_features).

Fixed rules, and where mix_model has weights a small model of our own for two
questions: what job a track does, and whether a strong range is a fault or how
the sound is. Levels, passages and the other faults are rules. The order of the questions is the order of the
evidence: a track inside its plausible range is left alone; a claim carries a size
and a confidence; what is uncertain is asked, not done. Every number here was set
on the tuning and development parts of tests/mix_yardstick.

Times are in 100 ms steps of the song; the caller turns them into bars.
"""

from __future__ import annotations

import math
import re
import unicodedata

import numpy as np

from mix_features import BANDS, FINE, GRID, HOP, RATE
import mix_model

# Off: rules alone, as the yardstick measures them.
USE_MODEL = True
# The model has to be this sure of another family of sound to overrule a track's name.
OVERRULE = 0.9
# A name the model gives less than this disputes the track's job, and no level is judged on it.
DISPUTE = 0.02
# Above this share of a song's named tracks, disputes say more about the reading than about the names.
MOST_DISPUTED = 0.35
# Below this, a reading of another family does not even lower the trust in the name.
DOUBT = 0.8
# Below this the model's answer for a track with a name that says nothing is "don't know",
# and the most a job known from the sound alone is trusted. A lead known only from
# its sound may as well be accompaniment.
KNOWN, SOUND_SURE = 0.4, 0.9
# A strong range is asked about from the first of these probabilities and claimed from the second.
MODEL_ASK, MODEL_CLAIM, MODEL_CLAIM_HITS = 0.5, 0.8, 0.92
# A single low or middle range is often just the instrument, so calling it ringing takes far more.
MODEL_CLAIM_RING = 0.97
# "Check this mix" puts a cut in its proposal only from here: a fault it merely names costs a
# look, a cut into a healthy track costs its sound.
MODEL_FIX = 0.95
_JOB_ROLE = {"vocal": "lead_vocal", "lead": "lead", "kick": "kick", "snare": "snare", "hats": "hats", "percussion": "percussion", "drums": "drums",
             "bass": "bass", "guitar": "guitar", "keys": "keys", "pad": "pad", "strings": "strings", "brass": "brass", "fx": "fx"}
_ROLE_JOB = {role: job for job, role in _JOB_ROLE.items()} | {"backing_vocal": "vocal"}

# Loudness against the lead voice in LU: the usual middle, and how far below and above it is still usual.
RANGES = {
    "lead_vocal": (0.0, 4.0, 4.0), "lead": (-1.5, 4.5, 4.5), "kick": (-4.5, 5.0, 6.5), "snare": (-8.0, 5.0, 7.0), "bass": (-4.0, 4.5, 5.0),
    "drums": (-5.0, 5.5, 6.0), "backing_vocal": (-10.5, 4.5, 4.5), "guitar": (-8.0, 5.0, 5.0), "brass": (-8.5, 5.5, 5.5), "keys": (-9.5, 5.5, 5.5),
    "strings": (-10.5, 5.5, 5.5), "pad": (-12.0, 4.5, 5.0), "percussion": (-14.5, 6.0, 7.0), "hats": (-15.5, 6.0, 7.0), "fx": (-13.0, 7.0, 7.0),
    "other": (-10.0, 8.0, 8.0),
}
ROLES = tuple(RANGES)
_PITCHED = {"lead_vocal", "lead", "backing_vocal", "guitar", "brass", "keys", "strings", "pad", "other", "bass"}
_PERCUSSIVE = {"kick", "snare", "drums", "percussion", "hats", "fx"}

_WORDS = {
    "backing_vocal": "backing backup bgv bv bvox harmony harmonies choir double adlib chor zweitstimme choeur choeurs coro coros cori",
    "lead_vocal": "vocal vocals vox voice singer gesang stimme hauptstimme voix chant voz voce canto lead_vox leadvocal",
    "kick": "kick kik kck bd bassdrum fusstrommel grossecaisse bombo bumbo cassa",
    "snare": "snare snr clap claps rim klatschen caisseclaire caisse palmas rullante caja caixa trommel",
    "hats": "hat hats hihat hh charley charles charleston ride crash cymbal cymbals becken cymbale platillo piatti",
    "percussion": "perc percs percus percussion percusion conga bongo cowbell shaker maracas rassel tambourine tambourin tamb pandereta schellenkranz schellen triangle clave schlagwerk",
    "drums": "drum drums beat kit tom toms schlagzeug batterie bateria batteria",
    "bass": "bass sub bassline 808 basse bajo basso baixo kontrabass",
    "pad": "pad pads atmos atmosphere drone ambient texture flaeche nappe colchon tappeto",
    "strings": "strings string violin violins viola cello orchestra streicher geige geigen cordes cuerdas archi cordas",
    "brass": "brass horn horns trumpet trombone sax blaeser cuivres metales ottoni metais trompete posaune flute floete flauta flauto woodwind woodwinds clarinet oboe",
    "fx": "fx sfx riser impact sweep noise boom anstieg einschlag montee subida golpe",
    "lead": "lead solo melody hook melodie melodia",
    "guitar": "guitar guitars gtr git gitarre klampfe guitare guitarra chitarra violao acoustic",
    "keys": "keys piano rhodes organ wurli clav chords ep grand klavier fluegel tasten claviers teclados tastiere pluck arp zupfsynth arpege punteo",
}
_NAMES = {word: role for role, words in _WORDS.items() for word in words.split()}
_PLAIN = str.maketrans({"ä": "ae", "ö": "oe", "ü": "ue", "ß": "ss"})


def role_from_name(name: str) -> str | None:
    text = unicodedata.normalize("NFKD", name.lower().translate(_PLAIN)).encode("ascii", "ignore").decode()
    words = [w for w in re.split(r"[^a-z0-9]+|(?<=[a-z])(?=[0-9])", text) if w and not w.isdigit()]
    joined = "".join(words)
    for pair, role in (("bassdrum", "kick"), ("grossecaisse", "kick"), ("caisseclaire", "snare"), ("leadvocal", "lead_vocal"), ("leadvox", "lead_vocal"), ("synthlead", "lead")):
        if pair in joined or pair == "bassdrum" and {"bass", "drum"} <= set(words):
            return role
    found = [_NAMES[w] for w in words if w in _NAMES]
    if not found:
        return None
    for role in ("backing_vocal", "lead_vocal", "kick", "snare", "hats", "percussion", "drums", "bass"):
        if role in found:
            if role == "lead_vocal" and "backing_vocal" in found:
                return "backing_vocal"
            return role
    return found[0]


def _db(x):
    return 10.0 * np.log10(np.maximum(x, 1e-20))


def momentary(kp: np.ndarray) -> np.ndarray:
    padded = np.pad(kp.astype(np.float64), (1, 2))
    return -0.691 + _db(np.convolve(padded, np.ones(4) / 4.0, mode="valid")[: len(kp)])


def gated(kp: np.ndarray) -> float | None:
    if not len(kp):
        return None
    kp = kp.astype(np.float64)
    if len(kp) < 4:
        kp = np.pad(kp, (0, 4 - len(kp)))
    blocks = np.convolve(kp, np.ones(4) / 4.0, mode="valid")
    loud = -0.691 + _db(blocks)
    keep = blocks[loud > -70.0]
    if not len(keep):
        return None
    relative = -0.691 + 10.0 * math.log10(float(keep.mean())) - 10.0
    keep = blocks[(loud > -70.0) & (loud > relative)]
    return -0.691 + 10.0 * math.log10(float(keep.mean()))


def heard(feat: dict) -> np.ndarray:
    level = momentary(feat["kp"])
    if not (level > -70).any():
        return np.zeros(len(level), bool)
    top = float(np.percentile(level[level > -70], 95))
    return level > max(-70.0, top - 30.0)


def shape(feat: dict) -> dict:
    """Plain descriptions of a sound, for naming its job."""
    on = heard(feat)
    energy = feat["bands"][on].mean(axis=0) if on.any() else np.zeros(len(BANDS))
    total = float(energy.sum()) or 1e-20
    env = feat["env"].astype(np.float64)
    loud = env > max(env.max(initial=0.0) * 0.03, 1e-5)
    level = 20 * np.log10(env + 1e-9)
    starts, decays = [], []
    i = 3
    while i < len(level):
        if loud[i] and level[i] - level[i - 3 : i].min() > 9:
            peak = i + int(np.argmax(level[i : i + 4]))
            tail = level[peak : peak + 150]
            below = np.nonzero(tail < level[peak] - 12)[0]
            decays.append((below[0] if len(below) else len(tail)) * FINE / RATE)
            starts.append(i)
            i = peak + 5
        else:
            i += 1
    seconds = max(float(loud.sum()) * FINE / RATE, 0.1)
    air, body = feat["air"], feat["body"]
    hissing = loud & (air > body * 0.7) & (air > 0)
    return {
        "low": float(energy[BANDS < 150].sum() / total),
        "very_low": float(energy[BANDS < 90].sum() / total),
        "centroid": float(np.exp(np.sum(energy * np.log(BANDS)) / total)),
        "onsets": len(starts) / seconds,
        "decay": float(np.median(decays)) if decays else 2.0,
        "duty": float(loud.mean()),
        "hiss": float(hissing.sum() / max(1, loud.sum())),
        "flatness": float(feat["flatness"]),
        "moving": float(feat["moving"]),
        "f0": float(feat["f0"]),
        "harmonic": float(feat["harmonic"]),
    }


def role_from_sound(s: dict) -> tuple[str, float]:
    """A job read from the sound alone, and how sure that is. ('other', 0) is "don't know"."""
    percussive = s["decay"] < 0.32 and s["onsets"] > 0.3
    kicked = percussive and s["duty"] < 0.6 and s["f0"] < 80
    if s["low"] > 0.75 or s["centroid"] < 110:
        if kicked:
            return "kick", 0.8
        # A single low boom is no bass line.
        return ("bass", 0.75) if s["duty"] > 0.2 else ("fx", 0.4)
    if s["low"] > 0.4 and s["f0"] < 200:
        return ("kick", 0.55) if kicked else ("bass", 0.65)
    if s["centroid"] > 4500 and s["low"] < 0.05:
        return "hats", 0.75 if percussive else 0.55
    if percussive and s["duty"] < 0.35 and s["flatness"] > 0.03 and 500 < s["centroid"] < 5000:
        return "snare", 0.45
    if s["decay"] < 0.14 and s["duty"] < 0.5 and s["centroid"] < 1500:
        return "percussion", 0.45
    # Sung sound: consonant bursts over a harmonic tone that moves through several notes.
    if s["moving"] >= 5 and 0.008 < s["hiss"] < 0.2 and 0.003 < s["flatness"] < 0.12 and s["harmonic"] > 0.9 and s["decay"] > 0.2 and 300 < s["centroid"] < 1500:
        return "lead_vocal", 0.7 if s["moving"] >= 8 else 0.6
    if s["decay"] > 0.8 and s["onsets"] < 1.2:
        return "pad", 0.35
    return "other", 0.0


_FAMILY = {"kick": "kick", "bass": "bass", "snare": "hit", "drums": "hit", "percussion": "hit", "hats": "top", "fx": "any"}


def _agree(named: str, sounded: str, sure: float) -> bool:
    a, b = _FAMILY.get(named, "pitched"), _FAMILY.get(sounded, "pitched")
    if a == b or "any" in (a, b):
        return True
    if {a, b} == {"hit", "pitched"}:
        return sure <= 0.45
    return {a, b} in ({"hit", "top"}, {"hit", "kick"}) and sure < 0.65


def _heard_by_model(name: str, odds: np.ndarray, named: str | None) -> dict:
    """The model's reading of the sound, weighed with what the name says."""
    best = int(np.argmax(odds))
    heard_as, sure = mix_model.JOBS[best], float(odds[best])
    if named not in _ROLE_JOB:
        if sure < KNOWN:
            return {"role": "other", "confidence": 0.2, "from": "don't know"}
        return {"role": _JOB_ROLE[heard_as], "confidence": min(sure, SOUND_SURE), "from": "sound"}
    job = _ROLE_JOB[named]
    if job == heard_as:
        return {"role": named, "confidence": 0.95, "from": "sound and name"}
    a, b = _FAMILY.get(named, "pitched"), _FAMILY.get(_JOB_ROLE[heard_as], "pitched")
    # An effect can sound like anything, so no sound speaks against that name.
    if sure >= OVERRULE and a != b and "any" not in (a, b):
        return {"role": _JOB_ROLE[heard_as], "confidence": 0.6, "from": f"sound (the name says {named})"}
    # A half-hearted reading of another family is no reason to doubt the name.
    return {"role": named, "confidence": 0.8 if a == b or "any" in (a, b) or sure < DOUBT else 0.6, "from": "name, the sound allows it"}


def role_of(name: str, feat: dict, given: str | None = None) -> dict:
    """What a track does: from its sound first and its name second, with a confidence."""
    described = shape(feat)
    named = role_from_name(name)
    odds = mix_model.job_odds(feat["description"]) if USE_MODEL and "description" in feat else None
    if odds is not None:
        read = {"role": given, "confidence": 1.0, "from": "given"} if given else _heard_by_model(name, odds, named)
        if not given and named in _ROLE_JOB:
            best = mix_model.JOBS[int(np.argmax(odds))]
            if float(odds[mix_model.JOBS.index(_ROLE_JOB[named])]) < DISPUTE:
                read |= {"disputed": f"the name says {named.replace('_', ' ')}, it sounds like {_JOB_ROLE[best].replace('_', ' ')}",
                         "other": _JOB_ROLE[best] if read["role"] == named else named}
        return read | {"shape": described, "odds": odds}
    sounded, sure = role_from_sound(described)
    if given:
        return {"role": given, "confidence": 1.0, "from": "given", "shape": described}
    if named:
        # Named as something that holds its notes, but it only hits: whoever hears it should say which.
        if named in ("guitar", "strings", "pad", "brass") and described["decay"] < 0.14 and described["onsets"] > 2:
            return {"role": named, "confidence": 0.45, "from": "name, but it sounds like hits", "conflict": True, "shape": described}
        if named == "percussion" and sounded == "hats":
            return {"role": named, "confidence": 0.8, "from": "name, the sound allows it", "shape": described}
        if sounded == named:
            return {"role": named, "confidence": 0.95, "from": "sound and name", "shape": described}
        if sure == 0 or _agree(named, sounded, sure) or (named == "bass" and sounded == "pad" and described["f0"] < 220):
            # A sound that points another way, however faintly, leaves less to go on.
            doubt = sure > 0 and _FAMILY.get(named, "pitched") != _FAMILY.get(sounded, "pitched")
            return {"role": named, "confidence": 0.6 if doubt else 0.8, "from": "name, the sound allows it", "shape": described}
        return {"role": sounded, "confidence": 0.45, "from": f"sound (the name says {named})", "shape": described}
    if sure > 0:
        return {"role": sounded, "confidence": sure, "from": "sound", "shape": described}
    return {"role": "other", "confidence": 0.2, "from": "don't know", "shape": described}


# ---- the mix -------------------------------------------------------------


LAYER_DB = 5.0
# How much a disputed job counts when the mix is placed against the usual ranges.
DISPUTED_WEIGHT = 0.25
# How far beyond the usual range a track must be before a move is proposed, and
# before it is worth a question.
CLAIM_DB, ASK_DB = 1.0, 0.0
# A role less certain than this only makes a question, unless the track is far out.
SURE = 0.55
# Where inside the range a moved track lands, as a share of the half-width from the middle.
INSIDE = 0.15
MOST_DB = 30.0
# What released mixes show, for judging a balance somebody made: the loudest single track
# of a job against its whole mix in LU, and the quietest the three core jobs get together.
# From nine songs of one album (AlbumDB, CC BY 4.0), jobs with eight or more tracks.
REAL_TOP = {"backing_vocal": -6.7, "bass": -4.9, "drums": -4.9, "guitar": -3.0, "keys": -7.2, "kick": -5.9, "lead_vocal": -3.2, "snare": -9.7}
REAL_TOP_ANY = -3.0
REAL_FLOOR = {"lead_vocal": -5.7, "bass": -8.9, "kick": -13.4}
# A track is far outside them this far above the loudest seen, or, in a sparse song, this far
# above an equal share of the mix. It comes down to BACK_DB below what it went over.
OVER_DB, SHARE_DB, BACK_DB = 2.0, 6.0, 3.0
# A core job is inaudible this far under its floor with this much of it hidden.
UNDER_DB, HIDDEN = 3.0, 0.6
# A passage this far above the same track elsewhere is a jump; releases reach 12.
JUMP_DB = 15.0
# The limits above on a whole track were read from songs with 13 to 32 tracks. In a sparser song
# one track is a large part of the mix and they say nothing, so there a check names no level fault.
NAMED_FROM = 13


def confidence(beyond: float, sure: float) -> float:
    return float(np.clip(0.5 + 0.13 * (beyond - CLAIM_DB), 0.05, 0.97) * (0.6 + 0.4 * sure))
BURIED_DB, FELL_DB = 6.0, 5.0
# Consonant bursts against the sung level: usual singing sits near -7 dB.
S_USUAL_DB, S_ASK_DB, S_CLAIM_DB = -7.0, -2.0, 1.0
# Side against mid below 160 Hz.
WIDE_ASK_DB, WIDE_CLAIM_DB = -8.0, -4.0
PUMP_ASK_DB, PUMP_CLAIM_DB = 6.0, 7.5
# The share of beats that must dip this far, and how much the dips may differ (deviation over median).
PUMP_DIP_DB, PUMP_SHARE, PUMP_SPREAD = 4.0, 0.85, 0.5
# A bass against the kick below 112 Hz while the kick plays.
MASK_ASK_DB, MASK_CLAIM_DB = 3.0, 5.0
# From one track alone a strong range is mostly the sound itself, so only an extreme one is claimed.
TONE_ASK_DB, TONE_CLAIM_DB = 12.0, 18.0


class Mix:
    """Every heard track after its fader, and the passages of the song."""

    def __init__(self, tracks: dict, sections: list | None, given: dict | None = None):
        self.names = list(tracks)
        self.feat = tracks
        self.steps = max(len(f["kp"]) for f in tracks.values())
        self.kp = np.zeros((len(self.names), self.steps))
        self.bands = np.zeros((len(self.names), self.steps, len(BANDS)), np.float32)
        self.on = np.zeros((len(self.names), self.steps), bool)
        for k, name in enumerate(self.names):
            f = tracks[name]
            n = len(f["kp"])
            self.kp[k, :n] = f["kp"]
            self.bands[k, :n] = f["bands"]
            self.on[k, :n] = heard(f)
        self.role = {n: role_of(n, tracks[n], (given or {}).get(n)) for n in self.names}
        # One voice leads. Voices known only by their sound are backing voices when another one is
        # named as the lead, and otherwise all but the one that sings the most.
        voices = [n for n in self.names if self.role[n]["role"] == "lead_vocal"]
        unnamed = [n for n in voices if self.role[n]["from"] == "sound"]
        if len(voices) > 1 and unnamed:
            keep = None if len(unnamed) < len(voices) else max(unnamed, key=lambda n: (self.on[self.names.index(n)].sum(), self.kp[self.names.index(n)].sum()))
            for n in unnamed:
                if n != keep:
                    self.role[n] = self.role[n] | {"role": "backing_vocal"}
        self._doubt()
        self.sections = sections or self.find_sections()
        # What each question measured, also where it found nothing: kind -> track -> values.
        self.seen: dict = {}

    def _doubt(self) -> None:
        """What the song as a whole says about each track's job."""
        # Misleading names are rare. Where the sound contradicts many of a song's names,
        # it is the reading of these sounds that is off, so the names stand.
        named = [n for n in self.names if role_from_name(n) and self.role[n]["from"] != "given"]
        disputed = [n for n in named if "disputed" in self.role[n]]
        if len(disputed) > max(2, MOST_DISPUTED * len(named)):
            for n in disputed:
                read = self.role[n]
                self.role[n] = {k: v for k, v in read.items() if k not in ("disputed", "other")} | (
                    {"role": role_from_name(n), "confidence": 0.8, "from": "name, the sound allows it"})
        roles = {r["role"] for r in self.role.values()}
        for name, read in self.role.items():
            # A whole kit beside its own kick and snare is as likely hand percussion.
            if read["from"] == "sound" and read["role"] == "drums" and {"kick", "snare"} <= roles:
                self.role[name] = read | {"disputed": "it sounds like drums, but the song has its own kick and snare, so it may be percussion",
                                          "other": "percussion"}

    def disputed(self, name: str) -> str | None:
        return self.role[name].get("disputed")

    def find_sections(self) -> list:
        """Passages by which tracks play: a change of several of them starts a new one."""
        window = 20
        kernel = np.ones(window) / window
        on = self.on.astype(float)
        before = np.stack([np.convolve(np.pad(r, (window, 0))[: self.steps + window], kernel)[window - 1 : window - 1 + self.steps] for r in on])
        after = np.stack([np.convolve(np.pad(r, (0, window)), kernel)[window - 1 : window - 1 + self.steps] for r in on])
        total = self.kp.sum(axis=0)
        level = momentary(total)
        jump = np.abs(after - before).sum(axis=0)
        loud_before = np.convolve(np.pad(level, (window, 0), mode="edge"), kernel)[window - 1 : window - 1 + self.steps]
        loud_after = np.convolve(np.pad(level, (0, window), mode="edge"), kernel)[window - 1 : window - 1 + self.steps]
        jump = jump + np.abs(loud_after - loud_before) / 2
        need = max(1.2, 0.12 * len(self.names))
        cuts = [0]
        order = np.argsort(jump)[::-1]
        chosen: list[int] = []
        for i in order:
            if jump[i] < need:
                break
            if 30 <= i <= self.steps - 30 and all(abs(i - j) >= 40 for j in chosen):
                chosen.append(int(i))
        cuts += sorted(chosen) + [self.steps]
        return [(f"part {n + 1}", a, b) for n, (a, b) in enumerate(zip(cuts, cuts[1:])) if b - a >= 10]

    def levels(self) -> tuple[list, list]:
        """Per track and passage: its loudness and that of everything else while it plays."""
        total = self.kp.sum(axis=0)
        own, rest = [], []
        for k in range(len(self.names)):
            a_row, b_row = {}, {}
            for s, (_label, a, b) in enumerate(self.sections):
                on = self.on[k, a:b]
                if on.sum() < max(3, 0.06 * (b - a)):
                    continue
                value = gated(self.kp[k, a:b][on])
                if value is None:
                    continue
                a_row[s] = value
                others = gated(np.maximum(total[a:b][on] - self.kp[k, a:b][on], 0))
                b_row[s] = others if others is not None else -70.0
            own.append(a_row)
            rest.append(b_row)
        return own, rest

    @staticmethod
    def hidden(own: np.ndarray, others: np.ndarray) -> float:
        """The share of one sound's loudness that another hides (approximate)."""
        mask = others * 0.16
        mask[:, 1:] += others[:, :-1] * 0.025
        mask[:, 2:] += others[:, :-2] * 0.004
        mask[:, :-1] += others[:, 1:] * 0.006
        seen = np.clip((_db(own) - _db(mask) + 12) / 24, 0, 1)
        weight = own ** 0.3
        weight[own < 1e-10] = 0
        return 1 - float((weight * seen).sum() / max(weight.sum(), 1e-12))

    def covered(self) -> np.ndarray:
        """The share of each track that all the others together hide."""
        total = self.bands.sum(axis=0, dtype=np.float64)
        out = np.zeros(len(self.names))
        for k in range(len(self.names)):
            on = self.on[k]
            if on.any():
                own = self.bands[k, on].astype(np.float64)
                out[k] = self.hidden(own, np.maximum(total[on] - own, 0))
        return out

    def covering(self, name: str, most: int = 2, least: float = 0.15) -> list:
        """The tracks that hide most of this one, each counted on its own."""
        k = self.names.index(name)
        on = self.on[k]
        if not on.any():
            return []
        own = self.bands[k, on].astype(np.float64)
        shares = [(self.hidden(own, self.bands[j, on].astype(np.float64)), other) for j, other in enumerate(self.names) if j != k]
        return [other for share, other in sorted(shares, reverse=True)[:most] if share >= least]

    # ---- levels ----------------------------------------------------------

    def place(self, own: list, rest: list) -> dict:
        """Where every track stands against what is usual for its job, after finding
        the one gain that puts the most of them inside."""
        counts: dict = {}
        for name in self.names:
            counts[self.role[name]["role"]] = counts.get(self.role[name]["role"], 0) + 1
        rows = {}
        for k, name in enumerate(self.names):
            if not own[k]:
                continue
            role = self.role[name]
            mid, below, above = RANGES[role["role"]]
            mid -= LAYER_DB * math.log10(counts[role["role"]])
            if role["confidence"] < 0.7:
                below += (0.7 - role["confidence"]) * 8
                above += (0.7 - role["confidence"]) * 8
            # The passage a track is typically at; a passage far below the others does not drag it down.
            values = sorted(own[k].values())
            typical = float(np.median(values[len(values) // 2 :]))
            weight = role["confidence"] * (2.0 if role["role"] == "lead_vocal" else 1.0)
            if "disputed" in role:
                weight *= DISPUTED_WEIGHT
            rows[name] = {"level": typical, "mid": mid, "below": below, "above": above, "weight": weight}
        if not rows:
            return rows
        level = np.array([r["level"] - r["mid"] for r in rows.values()])
        half = np.array([(r["below"] + r["above"]) / 2 for r in rows.values()])
        weight = np.array([r["weight"] for r in rows.values()])
        grid = np.arange(level.min() - 1, level.max() + 1.01, 0.25)
        cost = (np.minimum(np.abs(level[None, :] - grid[:, None]) / half[None, :], 2.0) ** 1.5 * weight[None, :]).sum(axis=1)
        anchor = float(grid[int(np.argmin(cost))])
        for r in rows.values():
            r["anchor"] = anchor
            r["off"] = r["level"] - anchor - r["mid"]
            r["beyond"] = r["off"] - r["above"] if r["off"] > 0 else -r["off"] - r["below"]
        return rows


    def out_either_way(self, name: str, row: dict) -> bool:
        mid, below, above = RANGES[self.role[name]["other"]]
        other = row["level"] - row["anchor"] - mid
        return row["off"] > row["above"] and other > above or row["off"] < -row["below"] and other < -below

    def level_findings(self, rows: dict, covered: np.ndarray) -> list:
        out = []
        for k, name in enumerate(self.names):
            r = rows.get(name)
            if r is None:
                continue
            # A disputed job is judged only when the track is out of range under both readings.
            if self.disputed(name) and not self.out_either_way(name, r):
                continue
            sign = 1 if r["off"] > 0 else -1
            beyond = r["beyond"]
            # A quiet track the others hide, or a loud one that nothing hides, is more surely wrong.
            if sign < 0 and self.role[name]["role"] in ("lead_vocal", "lead"):
                # A voice is meant to be on top: hearing it is not the same as hearing it enough.
                pass
            elif sign < 0:
                beyond += float(np.clip((covered[k] - 0.75) / 0.15, -1.5, 1.2))
            else:
                beyond += float(np.clip((0.45 - covered[k]) / 0.2, -1.5, 0.7))
            sure = self.role[name]["confidence"]
            if sure < 0.7:
                beyond -= 1.5
            # What plays in short hits, or comes and goes, varies more with taste.
            if self.role[name]["role"] in ("percussion", "hats", "fx"):
                beyond -= 1.0
            if beyond <= ASK_DB:
                continue
            half = r["above"] if sign > 0 else r["below"]
            move = -sign * float(np.clip(abs(r["off"]) - INSIDE * half, 0.0, MOST_DB))
            out.append({"kind": "level", "track": name, "direction": "loud" if sign > 0 else "quiet", "size_db": abs(float(r["off"])),
                        "move_db": move, "beyond_db": float(beyond), "confidence": confidence(beyond, sure),
                        # The less sure the job, the further out the track must be before it is moved.
                        "ask": beyond <= CLAIM_DB + 4.0 * max(0.0, 0.95 - sure) or (sure < SURE and beyond <= CLAIM_DB + 4) or self.role[name].get("conflict", False),
                        "sections": None})
        return out

    def buried(self, own: list, rest: list) -> list:
        """A voice or lead that drops under the rest in one passage and not in its others."""
        out = []
        for k, name in enumerate(self.names):
            role = self.role[name]["role"]
            # A passage of a few seconds is too short to say anything about.
            whole = [s for s in own[k] if self.sections[s][2] - self.sections[s][1] >= 36]
            if role not in ("lead_vocal", "lead") or len(whole) < 2 or self.disputed(name):
                continue
            against = {s: own[k][s] - rest[k][s] for s in whole}
            for s in whole:
                others = [t for t in whole if t != s]
                # The clearer half of the other passages: several of them may be buried together.
                clear = sorted(against[t] for t in others)[len(others) // 2 :]
                held = sorted(own[k][t] for t in others)[len(others) // 2 :]
                drop = float(np.median(clear)) - against[s]
                fell = float(np.median(held)) - own[k][s]
                # More than the clearer passages vary anyway, and while it plays about as much as elsewhere:
                # a few notes in a passage are an arrangement, not a buried part.
                spread = float(np.std(held))
                playing = lambda t: float(self.on[k, self.sections[t][1] : self.sections[t][2]].mean())
                if drop - spread < BURIED_DB or fell < FELL_DB or playing(s) < 0.6 * float(np.median([playing(t) for t in others])):
                    continue
                move = float(np.clip((drop + fell) / 2.0, 4.0, 12.0))
                # A song's opening and ending are often meant to sound different, so there it is a question.
                edge = len(self.sections) >= 4 and (s == 0 or str(self.sections[s][0]).lower() in ("intro", "outro", "ending", "coda"))
                out.append({"kind": "buried", "track": name, "direction": "quiet", "size_db": drop, "move_db": move, "sections": [s],
                            "confidence": confidence(min(drop - BURIED_DB, fell - FELL_DB) + CLAIM_DB + 1.5, self.role[name]["confidence"]), "ask": edge,
                            "clear_db": float(np.median(clear)), "here_db": against[s]})
        return out



    # ---- what is wrong within this song ----------------------------------

    def within(self, own: list, rest: list, covered: np.ndarray, buried: list, rows: dict) -> list:
        """Level faults that show without knowing the intended balance."""
        total = gated(self.kp.sum(axis=0))
        by: dict = {}
        level = {}
        for k, name in enumerate(self.names):
            value = gated(self.kp[k])
            if value is None or total is None or value - total < -60:
                continue
            level[k] = value - total
            by.setdefault(self.role[name]["role"], []).append(k)
        out = list(buried)
        done = {x["track"] for x in buried}
        finding = lambda k, move, over, why: {"kind": "level", "track": self.names[k], "direction": "loud" if move < 0 else "quiet",
                                              "size_db": abs(float(move)), "move_db": float(move), "why": why, "ask": False, "sections": None,
                                              "confidence": confidence(over + CLAIM_DB + 1.0, self.role[self.names[k]]["confidence"])}
        if len(self.names) < NAMED_FROM:
            level, by = {}, {}
        # A core part is called hidden only if it stays so with what is louder than usual taken out of the mix,
        # so that one loud track does not make the parts it stands over look quiet.
        over = {k for k in level if self.names[k] in rows and rows[self.names[k]]["off"] > rows[self.names[k]]["above"]}
        share = -10 * math.log10(max(len(by), 1))
        for k, value in level.items():
            if self.names[k] in done:
                continue
            seen = REAL_TOP.get(self.role[self.names[k]]["role"], REAL_TOP_ANY)
            top = max(seen + OVER_DB, share + SHARE_DB)
            row = rows.get(self.names[k])
            # A kick as loud as the voice is unlike those releases and still usual, so both must say so.
            if value > top and row is not None and row["off"] > row["above"]:
                done.add(self.names[k])
                out.append(finding(k, -(value - max(seen, share) + BACK_DB), value - top,
                                   "It is far louder against the whole mix than any such track in the released mixes measured."))
        for role, floor in REAL_FLOOR.items():
            members = by.get(role) or []
            if not members or any(self.names[k] in done for k in members):
                continue
            beside = [k for k in level if k in members or k not in over]
            together = gated(self.kp[members].sum(axis=0)) - gated(self.kp[beside].sum(axis=0))
            loud = max(members, key=lambda k: level[k])
            if together < floor - UNDER_DB and covered[loud] >= HIDDEN and self.role[self.names[loud]]["confidence"] >= 0.6:
                done.add(self.names[loud])
                out.append(finding(loud, min(12.0, floor - together), floor - UNDER_DB - together,
                                   f"The others hide {covered[loud] * 100:.0f}% of it, and it is quieter against the whole mix than in any released mix measured."))
        for k, name in enumerate(self.names):
            whole = [s for s in own[k] if self.sections[s][2] - self.sections[s][1] >= 36]
            if name in done or len(whole) < 2:
                continue
            playing = lambda t: float(self.on[k, self.sections[t][1] : self.sections[t][2]].mean())
            for s in whole:
                others = [t for t in whole if t != s]
                rise = own[k][s] - rest[k][s] - float(np.median([own[k][t] - rest[k][t] for t in others]))
                rose = own[k][s] - float(np.median([own[k][t] for t in others]))
                if min(rise, rose) <= JUMP_DB or playing(s) < 0.6 * float(np.median([playing(t) for t in others])):
                    continue
                move = -min(12.0, (rise + rose) / 2.0 - 6.0)
                out.append({"kind": "buried", "track": name, "direction": "loud", "size_db": float(rise), "move_db": float(move), "sections": [s],
                            "confidence": confidence(min(rise, rose) - JUMP_DB + CLAIM_DB + 1.0, self.role[name]["confidence"]), "ask": False,
                            "clear_db": float(np.median([own[k][t] - rest[k][t] for t in others])), "here_db": own[k][s] - rest[k][s]})
        return out

    # ---- faults in one track's sound -------------------------------------

    def sibilance(self) -> list:
        out = []
        for name in self.names:
            if self.role[name]["role"] not in ("lead_vocal", "backing_vocal"):
                continue
            f = self.feat[name]
            env, air, body = f["env"], f["air"], f["body"]
            on = env > max(float(env.max()) * 0.03, 1e-5)
            hiss, sung = on & (air > body * 0.7), on & (air < body * 0.25)
            if hiss.sum() < 3 or sung.sum() < 10:
                continue
            over = 20 * math.log10(float(np.percentile(air[hiss], 90)) + 1e-12) - 10 * math.log10(float(np.mean(body[sung] ** 2)) + 1e-20)
            self.seen.setdefault("sibilance", {})[name] = over
            if over <= S_ASK_DB:
                continue
            out.append({"kind": "sibilance", "track": name, "hz": 7500.0, "size_db": over - S_USUAL_DB, "ask": over <= S_CLAIM_DB,
                        "confidence": float(np.clip(0.6 + 0.08 * (over - S_CLAIM_DB), 0.3, 0.95)) * (0.7 + 0.3 * self.role[name]["confidence"]),
                        "over_db": over, "sections": None})
        return out

    def wide_low(self) -> list:
        everything = sum(float(f["mid_low"].sum() + f["side_low"].sum()) for f in self.feat.values()) or 1e-20
        out = []
        for name in self.names:
            f = self.feat[name]
            mid, side = float(f["mid_low"].sum()), float(f["side_low"].sum())
            share = (mid + side) / everything
            width = 10 * math.log10((side + 1e-15) / (mid + 1e-15))
            if share >= 0.15:
                self.seen.setdefault("wide_low", {})[name] = width
            if share < 0.15 or width <= WIDE_ASK_DB:
                continue
            # Wide lows are how a pad may sound; in the bass and the kick they thin out in mono.
            out.append({"kind": "wide_low", "track": name, "hz": 150.0, "size_db": width - WIDE_ASK_DB,
                        "ask": width <= WIDE_CLAIM_DB or self.role[name]["role"] not in ("bass", "kick", "other"),
                        "confidence": float(np.clip(0.6 + 0.06 * (width - WIDE_CLAIM_DB), 0.3, 0.97)), "width_db": width, "share": share, "sections": None})
        return out

    def pumping(self, beat_s: float) -> list:
        """Dips on every beat that recover before the next, on sounds that should hold."""
        bins, out = 16, []
        for name in self.names:
            if self.role[name]["role"] in ("kick", "snare", "hats", "percussion", "drums", "fx"):
                continue
            env = self.feat[name]["env"].astype(np.float64)
            t = (np.arange(len(env)) + 0.5) * FINE / RATE
            phase = np.minimum((np.mod(t, beat_s) / beat_s * bins).astype(int), bins - 1)
            beat = (t // beat_s).astype(int)
            on = env > max(float(env.max()) * 0.02, 1e-5)
            count = np.bincount(beat)
            full = np.bincount(beat, weights=on)
            # Only beats the sound holds through say anything about a dip.
            keep = on & (full[beat] > 0.6 * count[beat])
            if keep.sum() < bins * 6:
                continue
            db = 20 * np.log10(env + 1e-9)
            rows = [db[keep & (phase == i)] for i in range(bins)]
            if any(not len(r) for r in rows):
                continue
            profile = np.array([float(np.median(r)) for r in rows])
            depth = float(profile.max() - profile.min())
            rising = float(np.corrcoef(np.argsort(np.argsort(profile)), np.arange(bins))[0, 1])
            # A compressor keyed to the beat dips nearly every beat, and by much the
            # same amount. Bowing and playing on the beat do not.
            dips = []
            for b in np.unique(beat[keep]):
                start, later = db[keep & (beat == b) & (phase < 3)], db[keep & (beat == b) & (phase >= 8)]
                if len(start) and len(later):
                    dips.append(float(later.max() - start.min()))
            share = float(np.mean(np.array(dips) > PUMP_DIP_DB)) if dips else 0.0
            spread = float(np.std(dips) / max(np.median(dips), 1.0)) if dips else 9.0
            self.seen.setdefault("pumping", {})[name] = (depth, share)
            if depth <= PUMP_ASK_DB or rising < 0.45 or int(profile.argmin()) > 2 or int(profile.argmax()) < 8:
                continue
            if share < PUMP_SHARE or spread > PUMP_SPREAD:
                continue
            out.append({"kind": "pumping", "track": name, "size_db": depth, "ask": depth <= PUMP_CLAIM_DB, "beats_share": share,
                        "confidence": float(np.clip(0.45 + 0.08 * (depth - PUMP_CLAIM_DB) + 0.3 * (rising - 0.6), 0.3, 0.95)), "sections": None})
        return out

    def masking(self) -> list:
        """A bass that covers the kick at the bottom."""
        lows = (BANDS >= 30) & (BANDS <= 112)
        kicks = [k for k, n in enumerate(self.names) if self.role[n]["role"] == "kick"]
        out = []
        if not kicks:
            return out
        kick = self.bands[kicks][:, :, lows].sum(axis=(0, 2), dtype=np.float64)
        for k, name in enumerate(self.names):
            if self.role[name]["role"] != "bass":
                continue
            low = self.bands[k][:, lows].sum(axis=1, dtype=np.float64)
            both = (kick > kick.max() * 0.05) & self.on[k]
            if both.sum() < 5 or low[both].mean() <= 0:
                continue
            over = 10 * math.log10(float(low[both].mean()) / float(kick[both].mean()))
            self.seen.setdefault("masking", {})[name] = over
            if over <= MASK_ASK_DB:
                continue
            out.append({"kind": "masking", "track": name, "hz": 70.0, "against": self.names[kicks[0]], "size_db": over, "ask": over <= MASK_CLAIM_DB,
                        "confidence": float(np.clip(0.55 + 0.07 * (over - MASK_CLAIM_DB), 0.3, 0.9)), "sections": None})
        return out

    def tone(self) -> list:
        """Strong ranges that are faults. With the model: it judges each range that
        stands out. Without: a range far above both sides an octave away that stays
        while the notes move and is not the note being played, which catches only
        strong cases, so milder ones are questions."""
        out = []
        for k, name in enumerate(self.names):
            f = self.feat[name]
            on = self.on[k][: len(f["bands"])]
            if not on.any():
                continue
            if "odds" in self.role[name]:
                ranges = mix_model.fault_odds(f, self.role[name]["odds"])[:2]
                if ranges:
                    p, hz, _excess, against = ranges[0]
                    self.seen.setdefault("tone", {})[name] = (p, hz, against)
                for p, hz, excess, against in ranges:
                    if p >= MODEL_ASK:
                        # A drum's own tone is part of it, so a hit has to be surer.
                        claim = MODEL_CLAIM_HITS if self.role[name]["role"] in ("kick", "snare", "hats", "percussion", "drums") else MODEL_CLAIM
                        claim = claim if hz >= 2500 else max(claim, MODEL_CLAIM_RING)
                        out.append({"kind": "harsh" if hz >= 2500 else "resonance", "track": name, "hz": hz, "size_db": max(excess, against),
                                    "around_db": excess, "usual_db": against, "ask": p < claim, "confidence": p, "by": "model",
                                    "sections": None})
                continue
            level = _db(f["bands"][on].mean(axis=0).astype(np.float64))
            f0, moving = float(f["f0"]), float(f["moving"])
            best = None
            for b, hz in enumerate(BANDS):
                if not 150 <= hz <= 6500 or level[b] < level.max() - 30:
                    continue
                if f0 > 0 and abs(math.log2(hz / f0)) < 0.35:
                    continue
                excess = float(level[b] - max(level[b - 3], level[b + 3]))
                near = np.abs(np.log2(GRID / hz)) <= 0.17
                if excess > TONE_ASK_DB and float(f["steady"][near].max(initial=0)) > 0.6 and moving >= 4 and (best is None or excess > best[0]):
                    best = (excess, float(hz))
            if best:
                excess, hz = best
                out.append({"kind": "harsh" if hz >= 2500 else "resonance", "track": name, "hz": hz, "size_db": excess,
                            # A voice has strong ranges of its own that stay while the notes move.
                            "ask": excess <= TONE_CLAIM_DB + (6 if self.role[name]["role"] in ("lead_vocal", "backing_vocal") else 0),
                            "confidence": float(np.clip(0.45 + 0.07 * (excess - TONE_CLAIM_DB), 0.2, 0.85)), "sections": None})
        return out

    # ---- the whole judgement ---------------------------------------------

    def badness(self, rows: dict) -> float:
        return float(sum(max(0.0, r["beyond"]) for r in rows.values()))

    def moved(self, gains: dict) -> "Mix":
        """The same mix after fader moves: (track, passage or None) -> dB. Nothing is rendered."""
        other = object.__new__(Mix)
        other.__dict__.update(self.__dict__)
        other.kp, other.bands = self.kp.copy(), self.bands.copy()
        for (name, s), db in gains.items():
            k = self.names.index(name)
            a, b = (0, self.steps) if s is None else self.sections[s][1:]
            other.kp[k, a:b] *= 10 ** (db / 10)
            other.bands[k, a:b] *= 10 ** (db / 10)
        return other

    def voice_against_mix(self) -> float | None:
        voices = [k for k, n in enumerate(self.names) if self.role[n]["role"] == "lead_vocal"]
        if not voices:
            return None
        k = max(voices, key=lambda i: int(self.on[i].sum()))
        on = self.on[k]
        total = self.kp.sum(axis=0)
        own, rest = gated(self.kp[k][on]), gated(np.maximum(total[on] - self.kp[k][on], 0))
        return None if own is None or rest is None else own - rest

    def verified(self, level: list) -> tuple[list, list]:
        """Each level move is tried on the whole mix and kept only if, measured
        again, the mix is better for it."""
        kept, dropped, gains = [], [], {}
        for item in sorted(level, key=lambda x: -x["confidence"]):
            if item["ask"]:
                kept.append(item)
                continue
            trial = dict(gains)
            for s in item["sections"] or [None]:
                trial[(item["track"], s)] = item["move_db"]
            now, then = self.moved(gains), self.moved(trial)
            own_now, rest_now = now.levels()
            own_then, rest_then = then.levels()
            worse = False
            if item["kind"] == "level":
                before = now.badness(now.place(own_now, rest_now))
                after = then.badness(then.place(own_then, rest_then))
                worse = after > before - 0.5
            voice_before, voice_after = now.voice_against_mix(), then.voice_against_mix()
            loses_voice = voice_before is not None and voice_after is not None and voice_after < voice_before - 3 and self.role[item["track"]]["role"] != "lead_vocal"
            if worse or loses_voice:
                dropped.append(item | {"why_not": "measured again, the mix is no better for it" if worse else "it would bury the voice"})
                continue
            if voice_before is not None and voice_after is not None:
                item = item | {"voice_change_db": voice_after - voice_before}
            gains = trial
            kept.append(item)
        return kept, dropped

    def judge(self, beat_s: float) -> dict:
        own, rest = self.levels()
        rows = self.place(own, rest)
        covered = self.covered()
        buried = self.buried(own, rest)
        level = self.level_findings(rows, covered)
        held = {b["track"] for b in buried}
        level, dropped = self.verified(buried + [x for x in level if x["track"] not in held])
        sharp = self.sibilance()
        # Harshness up where a voice's s sounds are is the same thing said twice.
        hissing = {x["track"] for x in sharp}
        tone = [x for x in self.tone() if not (x["track"] in hissing and x["hz"] >= 4500)]
        found = level + sharp + self.wide_low() + self.pumping(beat_s) + self.masking() + tone
        found.sort(key=lambda x: -(x["confidence"] * min(x["size_db"], 15.0)))
        return {"problems": [x for x in found if not x["ask"]], "questions": [x for x in found if x["ask"]], "dropped": dropped,
                "within": self.within(own, rest, covered, [x for x in level if x["kind"] == "buried"], rows),
                "rows": rows, "own": own, "rest": rest, "covered": covered}
