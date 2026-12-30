"""The mixing judgement on small made-up songs: what is in range stays, what is far out
moves back, a voice buried in one passage is raised there only, a played note is never a
fault, and a real fault is found. The scores over whole songs are in mix_yardstick."""
import copy
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import unittest

import numpy as np
from scipy import signal

REPO = Path(__file__).resolve().parents[1]
NODE = REPO / "integrations" / "minimax-code" / "miniapp" / "node"
sys.path.insert(0, str(NODE))
sys.path.insert(1, str(REPO / "Tools"))
import mix_features as F  # noqa: E402
import mix_judge as J  # noqa: E402
import mix_model as N  # noqa: E402
import mix_suggest  # noqa: E402

RATE = F.RATE
SECONDS = 24.0
PASSAGES = [("verse", 0, 60), ("chorus", 60, 120), ("verse", 120, 180), ("chorus", 180, 240)]
BEAT = 0.5


def clock(seconds=SECONDS):
    return np.arange(int(seconds * RATE)) / RATE


def wide(x):
    return np.stack([x, x], axis=1).astype(np.float32)


def kick():
    t = clock()
    since = np.mod(t, BEAT)
    return wide(np.sin(2 * np.pi * 55 * since) * np.exp(-since / 0.07))


def notes(pitches, length, harmonics=8, vibrato=0.0, roll=1.0):
    t = clock()
    index = (t // length).astype(int) % len(pitches)
    hz = np.array(pitches, float)[index] * (1 + vibrato * np.sin(2 * np.pi * 5.5 * t))
    phase = 2 * np.pi * np.cumsum(hz) / RATE
    x = sum(np.sin(k * phase) / k ** roll for k in range(1, harmonics + 1))
    since = np.mod(t, length)
    return x * np.minimum(since / 0.02, 1) * np.minimum((length - since) / 0.03, 1)


def voice():
    x = notes([196, 220, 247, 262, 294, 262, 220], 0.75, harmonics=14, vibrato=0.006, roll=1.3)
    # A consonant on its own now and then, at about the strength usual singing has.
    hiss = signal.sosfilt(signal.butter(4, [5000, 9000], "bandpass", fs=RATE, output="sos"), np.random.default_rng(1).standard_normal(len(x)))
    consonant = np.mod(clock(), 1.5) < 0.09
    x = np.where(consonant, hiss / hiss.std() * np.sqrt(np.mean(x ** 2)) * 0.4, x)
    return wide(x)


def bass():
    return wide(notes([55, 65, 73, 49], 1.0, harmonics=4, roll=1.5))


def pad():
    return wide(notes([220, 330, 262, 392], 2.0, harmonics=6) + notes([277, 415, 330, 494], 2.0, harmonics=6))


SOUNDS = {"Lead Vox": voice, "Kick": kick, "Bass": bass, "Pad": pad}


def at(audio, lufs):
    now = J.gated(F.analyse(audio)["kp"])
    return (audio * 10 ** ((lufs - now) / 20)).astype(np.float32)


def usual(changes=None, sounds=None):
    """Every track in the middle of what is usual for its job."""
    out = {}
    for name, make in (sounds or SOUNDS).items():
        role = J.role_from_name(name)
        out[name] = at(make(), -18.0 + J.RANGES[role][0] + (changes or {}).get(name, 0.0))
    return out


def judged(tracks, passages=PASSAGES):
    mix = J.Mix({name: F.analyse(audio) for name, audio in tracks.items()}, passages)
    return mix, mix.judge(BEAT)


def found(result, kind, name=None):
    return [p for p in result["problems"] if p["kind"] == kind and (name is None or p["track"] == name)]


class Levels(unittest.TestCase):
    def test_what_is_in_range_stays_and_what_is_far_out_comes_back(self):
        # Off the middle, but inside what is usual: another engineer's balance, not a fault.
        _mix, clean = judged(usual({"Pad": 3.0, "Bass": -2.5, "Kick": 2.5}))
        self.assertEqual([p["track"] for p in found(clean, "level") + found(clean, "buried")], [])
        _mix, result = judged(usual({"Pad": 14.0}))
        moves = found(result, "level")
        self.assertEqual([(p["track"], p["direction"]) for p in moves], [("Pad", "loud")])
        self.assertTrue(-18.0 < moves[0]["move_db"] < -8.0, moves[0]["move_db"])

    def test_a_voice_buried_in_one_chorus_is_raised_there_only(self):
        tracks = usual()
        dip = np.ones(len(tracks["Lead Vox"]), np.float32)
        dip[6 * RATE : 12 * RATE] = 10 ** (-10 / 20)
        tracks["Lead Vox"] = tracks["Lead Vox"] * dip[:, None]
        _mix, result = judged(tracks)
        buried = found(result, "buried")
        self.assertEqual([(p["track"], p["sections"], p["direction"]) for p in buried], [("Lead Vox", [1], "quiet")])
        self.assertGreater(buried[0]["move_db"], 6.0)
        self.assertEqual(found(result, "level", "Lead Vox"), [], "the verse is not turned down")

    def test_both_halves_of_a_long_buried_chorus_are_raised(self):
        tracks = usual()
        dip = np.ones(len(tracks["Lead Vox"]), np.float32)
        dip[12 * RATE :] = 10 ** (-10 / 20)
        tracks["Lead Vox"] = tracks["Lead Vox"] * dip[:, None]
        halves = [("verse", 0, 60), ("verse", 60, 120), ("chorus", 120, 180), ("chorus", 180, 240)]
        _mix, result = judged(tracks, halves)
        self.assertEqual(sorted(p["sections"][0] for p in found(result, "buried", "Lead Vox")), [2, 3])
        self.assertEqual(found(result, "level", "Lead Vox"), [])


class Faults(unittest.TestCase):
    def test_a_played_note_is_not_a_fault_and_a_resonance_under_moving_notes_is(self):
        held = wide(notes([440], 2.0, harmonics=6, roll=2.0))
        _mix, result = judged({**usual(), "Organ": at(held, -28.0)})
        self.assertEqual([p for p in result["problems"] if p["track"] == "Organ" and p["kind"] in ("resonance", "harsh")], [])
        moving = notes([196, 220, 247, 262, 294, 330, 370, 392], 0.5, harmonics=16)
        b, a = signal.iirpeak(1500, 6, fs=RATE)
        rung = wide(moving + 30 * signal.lfilter(b, a, moving))
        _mix, result = judged({**usual(), "Organ": at(rung, -28.0)})
        tone = [p for p in result["problems"] + result["questions"] if p["track"] == "Organ" and p["kind"] in ("resonance", "harsh")]
        self.assertTrue(tone and abs(np.log2(tone[0]["hz"] / 1500)) <= 0.5, tone)

    def test_wide_lows_and_a_dip_on_every_beat_are_found_and_clean_tracks_are_not(self):
        _mix, clean = judged(usual())
        self.assertEqual([p["kind"] for p in clean["problems"] if p["kind"] in ("wide_low", "pumping", "sibilance")], [])
        tracks = usual()
        side = np.roll(tracks["Bass"][:, 0], RATE // 110)
        tracks["Bass"] = np.stack([tracks["Bass"][:, 0] + side, tracks["Bass"][:, 0] - side], axis=1)
        since = np.mod(clock(), BEAT)
        tracks["Pad"] = tracks["Pad"] * (1 - 0.85 * np.exp(-since / 0.16))[:, None].astype(np.float32)
        _mix, result = judged(tracks)
        self.assertEqual([p["track"] for p in found(result, "wide_low")], ["Bass"])
        self.assertEqual([p["track"] for p in found(result, "pumping")], ["Pad"])

    def test_a_dip_on_only_some_beats_is_playing_and_not_pumping(self):
        tracks = usual()
        t = clock()
        since = np.mod(t, BEAT)
        # Bowed or played on two beats of three.
        struck = (t // BEAT).astype(int) % 3 != 2
        tracks["Pad"] = tracks["Pad"] * np.where(struck, 1 - 0.85 * np.exp(-since / 0.16), 1.0)[:, None].astype(np.float32)
        _mix, result = judged(tracks)
        self.assertEqual([p["track"] for p in found(result, "pumping")], [])

    def test_wide_lows_on_a_pad_are_asked_about_not_claimed(self):
        tracks = usual({"Pad": 8.0})
        low = notes([110, 82, 98, 73], 2.0, harmonics=3, roll=1.5)
        side = np.roll(low, RATE // 110)
        body = pad()
        spread = np.stack([low + side, low - side], axis=1).astype(np.float32)[: len(body)]
        tracks["Pad"] = at(body + spread * float(np.sqrt(np.mean(body**2) / np.mean(spread**2))), -18.0)
        _mix, result = judged(tracks)
        self.assertEqual([p["track"] for p in found(result, "wide_low")], [])
        self.assertEqual([p["track"] for p in result["questions"] if p["kind"] == "wide_low"], ["Pad"])

    def test_loud_s_sounds_on_a_voice_are_found(self):
        tracks = usual()
        x = tracks["Lead Vox"][:, 0].astype(np.float64)
        tracks["Lead Vox"] = wide(np.where(np.mod(clock(), 1.5) < 0.09, x * 5, x))
        _mix, result = judged(tracks)
        self.assertEqual([p["track"] for p in found(result, "sibilance")], ["Lead Vox"])


class Model(unittest.TestCase):
    def test_the_weights_are_small_and_the_same_sound_gets_the_same_answer(self):
        self.assertTrue(N.available())
        self.assertLess(N.WEIGHTS.stat().st_size, 10_000_000)
        sound = kick()
        first, second = N.job_odds(N.describe(sound)), N.job_odds(N.describe(sound.copy()))
        np.testing.assert_array_equal(first, second)
        self.assertEqual(N.JOBS[int(np.argmax(first))], "kick")

    def test_a_nameless_track_gets_its_job_from_the_model_and_a_name_holds_against_a_faint_doubt(self):
        for make, job in ((kick, "kick"), (bass, "bass"), (pad, "pad")):
            sound = make()
            feat = F.analyse(sound) | {"description": N.describe(sound)}
            self.assertEqual(J.role_of("Track 7", feat)["role"], job)
            named = J.role_of(job.title(), feat)
            self.assertEqual((named["role"], named["from"]), (job, "sound and name"))


def session(tracks, passages=PASSAGES):
    """The mix actions over made-up stems, as the Studio runs them."""
    spec = importlib.util.spec_from_file_location("judgement_helper", NODE / "pawmusic_helper.py")
    helper = importlib.util.module_from_spec(spec)
    sys.modules["judgement_helper"] = helper
    spec.loader.exec_module(helper)
    mix = helper.mix_tools.Mix(vars(helper))
    # 120 beats a minute in four: a bar is two seconds, twenty steps of 100 ms.
    doc = {"bpm": 120, "bars": int(SECONDS / 2), "time_signature": [4, 4], "master": {},
           "tracks": {name: {"kind": "audio", "gain_db": 0.0, "fx": []} for name in tracks},
           "sections": [{"id": f"s{i}", "name": name, "start_bar": a / 20, "end_bar": b / 20} for i, (name, a, b) in enumerate(passages)]}
    box = {"stems": tracks, "returns": {}, "master": sum(tracks.values()), "receipt": {}}
    mix.open = lambda args: (None, REPO, copy.deepcopy(doc))
    mix.hear = lambda args, root, song, **kwargs: box
    mix.load_store = lambda args: {"sets": {}, "measurements": {}}
    mix.write_store = lambda args, store: None
    return helper, mix


class Check(unittest.TestCase):
    def test_two_buried_choruses_of_one_name_are_each_named_at_their_own_place(self):
        tracks = full_song()
        dip = np.ones(len(tracks["Lead Vox"]), np.float32)
        for start in (6, 18):
            dip[start * RATE : (start + 6) * RATE] = 10 ** (-10 / 20)
        tracks["Lead Vox"] = tracks["Lead Vox"] * dip[:, None]
        _helper, mix = session(tracks)
        said = mix.suggest({"kind": "check"})
        buried = [p for p in said["problems"] if p["kind"] == "buried"]
        self.assertEqual(sorted(p["bars"] for p in buried), [[4, 6], [10, 12]])
        # The level said is the passage's own, well under the whole track's.
        there = float(buried[0]["reason"].split("There it measures ")[1].split(" LUFS")[0])
        whole = J.gated(F.analyse(tracks["Lead Vox"])["kp"])
        self.assertLess(there, whole - 3)
        self.assertEqual(sorted(said["checked"]), ["buried", "level", "masking", "pumping", "resonance_and_harsh", "sibilance", "wide_low"])
        columns = said["tracks"]["columns"]
        voice_row = next(row for row in said["tracks"]["rows"] if row[0] == "Lead Vox")
        by_passage = voice_row[columns.index("by_passage")]
        self.assertEqual(len(by_passage), len(said["passages"]))
        self.assertLess(by_passage[1], by_passage[0] - 6)
        itself = voice_row[columns.index("own_by_passage")]
        self.assertLess(itself[1], itself[0] - 6)

    def test_a_track_others_hide_is_said_to_be_hidden_by_them(self):
        tracks = usual()
        tracks["Pad"] = tracks["Pad"] * 10 ** (-24 / 20)
        tracks["Organ"] = at(pad(), -12.0)
        _helper, mix = session(tracks)
        said = mix.suggest({"kind": "check"})
        columns = said["tracks"]["columns"]
        row = next(row for row in said["tracks"]["rows"] if row[0] == "Pad")
        self.assertEqual(row[columns.index("covered_by")][0], "Organ")
        move = next(p for p in said["problems"] + said["questions"] if p["track"] == "Pad" and p["kind"] == "level")
        self.assertEqual(move["plays_in_bars"], [[1, int(SECONDS / 2)]])

    def test_a_cut_the_model_is_not_sure_enough_of_is_named_and_not_proposed(self):
        helper, mix = session(usual())
        suggest = helper.mix_tools.mix_suggest
        heard = suggest.heard_mix(mix, {}, REPO, mix.open({})[2])
        item = {"kind": "resonance", "track": "Pad", "hz": 800.0, "size_db": 9.0, "around_db": 9.0, "usual_db": 8.0, "by": "model", "confidence": 0.85}
        entry, ops = suggest.fault_entry(heard, item, {"sets": {}, "measurements": {}})
        self.assertEqual(ops, [])
        self.assertIn("Not in the proposal", entry["reason"])
        entry, ops = suggest.fault_entry(heard, item | {"confidence": 0.99}, {"sets": {}, "measurements": {}})
        self.assertNotIn("Not in the proposal", entry["reason"])


class CheckChangesNothing(unittest.TestCase):
    def test_on_songs_with_faults_a_check_names_them_and_proposes_no_tool_and_no_fader(self):
        moving = notes([196, 220, 247, 262, 294, 330, 370, 392], 0.5, harmonics=16)
        b, a = signal.iirpeak(1500, 6, fs=RATE)
        ringing = {**usual(), "Organ": at(wide(moving + 30 * signal.lfilter(b, a, moving)), -28.0)}
        spread = usual()
        side = np.roll(spread["Bass"][:, 0], RATE // 110)
        spread["Bass"] = np.stack([spread["Bass"][:, 0] + side, spread["Bass"][:, 0] - side], axis=1)
        hissing = usual()
        x = hissing["Lead Vox"][:, 0].astype(np.float64)
        hissing["Lead Vox"] = wide(np.where(np.mod(clock(), 1.5) < 0.09, x * 5, x))
        loud = usual({"Pad": 20.0})
        offered = []
        for name, tracks in (("ringing", ringing), ("wide low", spread), ("sibilant", hissing), ("loud pad", loud), ("clean", usual())):
            with self.subTest(name):
                _helper, mix = session(tracks)
                first = mix.suggest({"kind": "check", "first": True})
                offered += [op["op"] for op in first.get("ops") or []]
                said = mix.suggest({"kind": "check"})
                self.assertEqual(said["job"], "check")
                self.assertEqual(said.get("ops") or [], [])
                self.assertNotIn("proposal", said)
        # The same songs do hold faults the tool can fix when a first balance is asked for.
        self.assertIn("add", offered)
        self.assertIn("channel", offered)


def full_song():
    """Fourteen tracks, as many as the songs the limits of a named fault were read from."""
    held = lambda hz: wide(notes([hz, hz * 9 / 8, hz * 5 / 4, hz * 3 / 2], 0.5, harmonics=6))
    more = {"Backing Vox": 330, "Backing Vox 2": 392, "Guitar": 165, "Guitar 2": 220, "Keys": 262, "Piano": 131, "Lead Synth": 523}
    sounds = {**SOUNDS, "Snare": kick, "Hats": voice, "Strings": pad, **{name: (lambda hz=hz: held(hz)) for name, hz in more.items()}}
    return usual(sounds=sounds)


def named(tracks):
    _helper, mix = session(tracks)
    said = mix.suggest({"kind": "check"})
    return {p["track"]: p["suggested_db"] for p in said["problems"] if p["kind"] == "level"}


def louder(tracks, name, db):
    return {**tracks, name: tracks[name] * 10 ** (db / 20)}


class NamedFaults(unittest.TestCase):
    def test_only_the_loud_track_is_named_and_not_the_parts_it_stands_over(self):
        song = full_song()
        self.assertEqual(named(song), {})
        for name in ("Keys", "Guitar", "Strings"):
            with self.subTest(name):
                _helper, mix = session(louder(song, name, 24))
                said = mix.suggest({"kind": "check"})
                [problem] = [p for p in said["problems"] if p["kind"] == "level"]
                self.assertEqual((problem["track"], problem["direction"]), (name, "loud"))
                self.assertLess(problem["suggested_db"], 0)
                self.assertTrue(problem["plays_in_bars"])
                asked = next(q for q in mix.suggest({"kind": "levels"})["questions"] if q["track"] == name)
                self.assertRegex(asked["question"], r"far too loud for this mix\. On purpose, or should it come down [0-9.]+ dB\?$")
        # Not yet loud enough to be named itself: its neighbours are not named for it either.
        self.assertEqual(named(louder(song, "Strings", 21)), {})

    def test_a_core_part_that_is_all_but_hidden_is_still_named(self):
        self.assertGreater(named(louder(full_song(), "Lead Vox", -20)).get("Lead Vox", 0), 0)

    def test_a_song_with_fewer_tracks_names_no_whole_track(self):
        song = full_song()
        for gone in ("Piano", "Lead Synth"):
            song.pop(gone)
        self.assertEqual(len(song), J.NAMED_FROM - 1)
        self.assertEqual(named(louder(song, "Keys", 24)), {})
        self.assertEqual(named(louder(song, "Lead Vox", -20)), {})

    def test_a_song_with_fewer_tracks_only_asks_about_a_passage_that_drops(self):
        tracks = usual()
        dip = np.ones(len(tracks["Lead Vox"]), np.float32)
        for start in (6, 18):
            dip[start * RATE : (start + 6) * RATE] = 10 ** (-10 / 20)
        tracks["Lead Vox"] = tracks["Lead Vox"] * dip[:, None]
        _helper, mix = session(tracks)
        for kind in ("check", "levels"):
            with self.subTest(kind):
                said = mix.suggest({"kind": kind})
                self.assertEqual([p for p in said.get("problems", []) if p["kind"] in ("level", "buried")], [])
                asked = sorted((q for q in said["questions"] if q.get("passage")), key=lambda q: q["bars"])
                self.assertEqual([(q["question"], q["bars"]) for q in asked],
                                 [("Lead Vox: drops under the rest in chorus. On purpose?", bars) for bars in ([4, 6], [10, 12])])
                for q in asked:
                    self.assertEqual({"suggested_db", "gain_db", "to_db", "fault"} & set(q), set())
                    self.assertNotIn("suggested", q["reason"])


class Fixes(unittest.TestCase):
    RING = {"kind": "resonance", "track": "Pad", "hz": 800.0, "size_db": 9.0, "around_db": 9.0, "usual_db": 8.0, "by": "model", "confidence": 0.99}

    def fixes(self, chain=(), item=None):
        helper, mix = session(usual())
        suggest = helper.mix_tools.mix_suggest
        song = mix.open({})[2]
        song["tracks"]["Pad"]["fx"] = list(chain)
        heard = suggest.heard_mix(mix, {}, REPO, song)
        return suggest.fault_entry(heard, item or self.RING, {"sets": {}, "measurements": {}})[1]

    def test_a_new_cut_is_not_turned_back_up_by_level_matching(self):
        self.assertIs(self.fixes()[0]["auto_level"], False)

    def test_a_second_cut_adds_to_the_first_and_a_cut_elsewhere_keeps_it(self):
        there = [{"fx": "paw:eq", "id": "eq-1", "params": {"bands": [{"id": "ring", "type": "bell", "hz": 800.0, "db": -4.0, "q": 2.0}]}}]
        again = self.fixes(there)[0]["params"]["bands"][0]
        self.assertEqual((again["id"], again["db"]), ("ring", -9.4))
        elsewhere = self.fixes(there, self.RING | {"hz": 3000.0})[0]["params"]["bands"][0]
        self.assertEqual((elsewhere["id"], elsewhere["db"]), ("ring2", -5.4))

    def test_a_rumble_suggested_again_keeps_the_high_pass_that_is_there(self):
        tracks = usual()
        tracks["Pad"] = tracks["Pad"] + at(wide(np.sin(2 * np.pi * 35 * clock())), -24.0)
        _helper, mix = session(tracks)
        first = mix.suggest({"kind": "tone", "target": "track:Pad"})["ops"][0]["params"]["bands"]
        high = next(band for band in first if band["type"] == "highpass")
        doc = mix.open({})[2]
        doc["tracks"]["Pad"]["fx"] = [{"fx": "paw:eq", "id": "eq-1", "params": {"bands": [high | {"id": "mine", "slope": "48"}]}}]
        mix.open = lambda args: (None, REPO, copy.deepcopy(doc))
        again = mix.suggest({"kind": "tone", "target": "track:Pad"})["ops"][0]["params"]["bands"]
        kept = next(band for band in again if band["type"] == "highpass")
        self.assertEqual((kept["id"], kept["hz"], kept["slope"]), ("mine", high["hz"], "48"))

    def test_a_loud_track_that_gets_a_cut_is_not_also_turned_down_for_it(self):
        helper, mix = session(usual())
        suggest = helper.mix_tools.mix_suggest
        heard = suggest.heard_mix(mix, {}, REPO, mix.open({})[2])
        band = {"id": "ring", "type": "bell", "hz": 330.0, "db": -12.0, "q": 0.7}
        entry = {"kind": "level", "track": "Pad", "move_db": -6.0, "plain": ""}
        ops = [{"op": "channel", "target": "track:Pad", "gain_db": -6.0},
               {"op": "add", "target": "track:Pad", "tool": "paw:eq", "params": {"bands": [band]}}]
        left = suggest.less_for_the_cut(heard, [entry], ops)
        self.assertGreater(entry["move_db"], -4.0)
        self.assertEqual([op["gain_db"] for op in left if op["op"] == "channel"], [entry["move_db"]] if entry["move_db"] <= -0.5 else [])


class LeftAlone(unittest.TestCase):
    def test_a_track_far_out_that_is_not_reported_is_still_said(self):
        helper, mix = session(usual())
        suggest = helper.mix_tools.mix_suggest
        heard = suggest.heard_mix(mix, {}, REPO, mix.open({})[2])
        heard.judged["rows"]["Pad"] |= {"beyond": 10.0, "off": -15.0}
        self.assertIn("Pad (10 LU below", suggest.left_alone(heard, set()))
        self.assertEqual(suggest.left_alone(heard, {"Pad"}), "")


class Duck(unittest.TestCase):
    def test_the_proposed_duck_is_one_the_engine_takes(self):
        helper, mix = session(usual())
        doc = mix.open({})[2]
        ops = mix.suggest({"kind": "duck"})["ops"]
        self.assertTrue(ops)
        after = mix.apply_ops(None, REPO, doc, ops, None)[0]
        self.assertTrue(any(s["fx"] == "paw:eq" for t in after["tracks"].values() for s in t.get("fx") or []))


class Render(unittest.TestCase):
    def test_tracks_alone_are_the_same_tracks_without_a_master(self):
        import soundfile as sf

        import daw
        import project

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "song"
            project.init_song(root, "s", bpm=120, bars=4)
            for name, sound in (("low", bass()), ("high", pad())):
                sf.write(root / "stems" / (name + ".wav"), sound[: 8 * RATE] * 0.5, RATE, subtype="FLOAT")
                project.add_track(root, name, "stem", f"stems/{name}.wav", gain_db=-3.0)
            full = daw.render_song(root, tag="full", encode_flac=False, measure_loudness=False)
            heard = daw.render_song(root, tag="heard", encode_flac=False, measure_loudness=False, tracks_only=True)
            self.assertFalse((root / "renders" / "heard" / "master.wav").exists())
            for name in ("low", "high"):
                stem, _rate = sf.read(root / "renders" / "full" / "stems" / (name + ".wav"), dtype="float32")
                np.testing.assert_allclose(heard["stems"][name], stem, atol=2e-7)
            self.assertEqual((full["partial"], heard["partial"]), (False, False))


class MoveLimit(unittest.TestCase):
    def plan(self, **args):
        """A first balance for a voice that one chorus buries by 12 dB."""
        actions = SimpleNamespace(number=lambda value, low, high, what: float(value), bad=ValueError, locked=lambda song, target: False,
                                  remember=lambda store, record: "m1", n={"_is_paw": lambda stage: True}, a=SimpleNamespace(HOP=4800))
        item = {"kind": "buried", "track": "Lead", "direction": "quiet", "move_db": 12.0, "sections": [0], "confidence": 0.9, "ask": False, "here_db": -12.0, "clear_db": 0.0}
        heard = SimpleNamespace(
            actions=actions, args={"first": True, **args}, box={"returns": {}}, lead="Lead", bar_s=2.0, beats=4,
            song={"tracks": {"Lead": {"gain_db": -6.0}}, "bars": 8, "master": {"mix": "core", "ceiling_db": -1.0}},
            tracks={"Lead": {"lufs": -20.0, "role": "lead_vocal", "role_from": "name", "stem": np.zeros((10, 2))}},
            judged={"problems": [item], "questions": [], "own": [[-32.0]]}, mix=SimpleNamespace(names=["Lead"], sections=[("chorus", 0, 40)]),
            span=lambda section: {"passage": "chorus", "from": "0:00", "to": "0:04"})
        plan = mix_suggest.level_plan(heard, {})
        points = next(op["points"] for op in plan["ops"] if op["op"] == "automate")
        return plan["moves"][0], max(value for _bar, value in points)

    def test_a_buried_passage_is_raised_no_further_than_the_limit_unless_told(self):
        move, loudest = self.plan()
        self.assertEqual((move["gain_db"], loudest), (6.0, 0.0))
        self.assertEqual(move["beyond"]["to_db"], 6.0)
        self.assertTrue(move["question"].endswith("On purpose?"), move["question"])
        move, loudest = self.plan(full=["Lead"])
        self.assertEqual((move["gain_db"], loudest), (12.0, 6.0))
        self.assertNotIn("question", move)


if __name__ == "__main__":
    unittest.main()
