"""Reference matching and master proposals (Tools/mastering.py). Every check
also runs against a planted fake that must fail it."""
import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf
from scipy.signal import butter, iirpeak, lfilter, sosfilt

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "Tools"))
from core_mastering import ROOT, Case, S, integrated, lin, music, pink, true_peak  # noqa: E402
import core_host
import daw
import finishing
import mastering
import project
import publication  # noqa: F401  (the engine's, before pytest puts tests/publication.py in its way)
import versions


def todays_match(x, reference):
    """The renderer's own reference match. Loaded by path: tests/ holds a
    daw.py of its own."""
    spec = importlib.util.spec_from_file_location("studio_daw", ROOT / "Tools" / "daw.py")
    daw = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(daw)
    return daw.apply_reference_match(x, reference, ["spectrum"], 1.0)


def bell(x, hz, db, q):
    """A plain analog-style peak made here, apart from the product."""
    b, a = iirpeak(hz, q, fs=S)
    return (x + (lin(db) - 1) * lfilter(b, a, x, axis=0)).astype(np.float32)


def narrow(y, hz):
    """Level at `hz` against the sound a little below and above it, in dB."""
    power = (np.abs(np.fft.rfft(y[: len(y) // S * S, 0].reshape(-1, S) * np.hanning(S))) ** 2).mean(axis=0)
    band = lambda lo, hi: 10 * np.log10(power[int(lo) : int(hi)].mean())
    return band(hz * 0.985, hz * 1.015) - (band(hz * 0.6, hz * 0.75) + band(hz * 1.35, hz * 1.65)) / 2


def apply(audio, found):
    chain = [{"fx": o["tool"], "id": o["id"], "params": o["params"]} for o in found["ops"]]
    return finishing.through(chain, audio) if chain else audio


class ReferenceMatch(Case):
    def test_a_narrow_planted_peak_is_found_and_matched(self):
        current = pink(12 * S, -20)
        reference = bell(pink(12 * S, -20, 9), 3000, 9.0, 12.0)
        wanted = narrow(reference, 3000)

        def check(process):
            got = narrow(process(current), 3000)
            assert abs(got - wanted) <= 2.0, f"the peak reads {got:.1f} dB, the reference {wanted:.1f} dB"
            return got

        check(lambda x: apply(x, mastering.match(x, reference, amount=1.0, smoothing=1 / 24, range_db=12.0)))
        # Today's match works on thirds of an octave.
        self.fails(check, lambda x: todays_match(x, reference))

    def test_the_bands_follow_the_curve_and_move_the_sound(self):
        current = pink(12 * S, -20)
        dull = sosfilt(butter(1, 3000, fs=S, output="sos"), pink(12 * S, -20, 7), axis=0)
        reference = bell(dull.astype(np.float32), 90, 5.0, 0.9)
        found = mastering.match(current, reference, amount=1.0, range_db=12.0)
        self.assertLess(found["worst_miss_db"], 1.0, found["ops"])

        def distance(y):
            a, b = mastering.spectrum(y), mastering.spectrum(reference)
            d = (a - b)[24:-12]
            return float(np.sqrt(np.mean((d - d.mean()) ** 2)))

        before, after = distance(current), distance(apply(current, found))
        print(f"\n  tone distance to the reference {before:.2f} dB, matched {after:.2f} dB", end="")
        self.assertLess(after, 0.25 * before)

    def test_amount_range_and_regions_hold(self):
        current = pink(8 * S, -20)
        reference = bell(bell(pink(8 * S, -20, 3), 80, 12.0, 1.0), 6000, 12.0, 1.0)
        self.assertEqual(mastering.match(current, reference, amount=0.0)["ops"], [])
        self.assertEqual(mastering.match(current, current, amount=1.0)["ops"], [])
        half = np.array(mastering.match(current, reference, amount=0.5, range_db=18.0)["curve"]["wanted_db"])
        full = np.array(mastering.match(current, reference, amount=1.0, range_db=18.0)["curve"]["wanted_db"])
        np.testing.assert_allclose(half, full / 2, atol=0.02)
        limited = mastering.match(current, reference, amount=1.0, range_db=3.0)
        self.assertLessEqual(max(map(abs, limited["curve"]["wanted_db"])), 3.0)
        self.assertLessEqual(max(abs(b["db"]) for b in limited["ops"][0]["params"]["bands"]), 3.0)
        low_off = mastering.match(current, reference, amount=1.0, regions={"low": 0.0})
        hz = np.array(low_off["curve"]["hz"])
        self.assertEqual(np.abs(np.array(low_off["curve"]["wanted_db"])[hz < 120]).max(), 0.0)
        self.assertGreater(np.abs(np.array(low_off["curve"]["wanted_db"])[hz > 5000]).max(), 2.0)
        for bad in (dict(amount=2.0), dict(range_db=40.0), dict(regions={"bass": 0.0}), dict(phase="zero"), dict(smoothing=0.0)):
            with self.assertRaises(ValueError):
                mastering.match(current, reference, **bad)


def dull_and_bright():
    song = music(16)
    dull = sosfilt(butter(1, 1500, fs=S, output="sos"), song, axis=0).astype(np.float32)
    bright = (song + 2.5 * sosfilt(butter(2, 4000, "high", fs=S, output="sos"), song, axis=0)).astype(np.float32)
    return dull, bright


def sections(seconds=48):
    """A song with loud and quiet stretches, longer than the stand-in."""
    shape = np.repeat([0.25, 0.6, 1.0, 0.4, 0.9, 0.3], seconds * S // 6)[:, None]
    return (music(seconds)[: len(shape)] * shape).astype(np.float32)


class Preview(Case):
    def test_a_preview_sounds_like_the_whole_master_and_the_master_lands(self):
        x = sections()
        found = mastering.propose(x, preview=True)

        def check(proposal):
            chain = [{"fx": o["tool"], "id": o["id"], "params": o["params"], **({"auto_level": o["auto_level"]} if "auto_level" in o else {})} for o in proposal["ops"]]
            whole = finishing.through(chain, x)
            at = int(round(proposal["at_s"]["loudest"] * S))
            a = proposal["audio"]["loudest"][S // 2 : -S // 10].astype(float)
            b = whole[at + S // 2 : at + len(proposal["audio"]["loudest"]) - S // 10].astype(float)
            apart = 10 * np.log10(np.mean(a**2) / np.mean(b**2))
            assert abs(apart) <= 0.6, f"the preview's loud passage is {apart:+.2f} dB from the master's"
            assert abs(integrated(whole) + 14.0) <= 0.2, f"the master lands on {integrated(whole):.2f} LUFS"
            return apart

        apart = [check(p) for p in found]
        print(f"\n  preview against whole master, loud passage: {[round(float(v), 2) for v in apart]} dB", end="")
        # A stand-in driven without regard to how it differs from the song.
        kept = mastering._offset
        mastering._offset = lambda *_: 4.0
        try:
            wrong = mastering.propose(x, preview=True)[0]
        finally:
            mastering._offset = kept
        self.fails(check, wrong)

    def test_the_loudness_it_reports_is_what_the_export_makes(self):
        x = sections(6)

        def check(found):
            for proposal in found:
                chain = [{"fx": o["tool"], "id": o["id"], "params": o["params"], **({"auto_level": o["auto_level"]} if "auto_level" in o else {})} for o in proposal["ops"]]
                real = integrated(finishing.through(chain, x))
                assert abs(proposal["result"]["lufs"] - real) <= 0.2, f"{proposal['name']}: said {proposal['result']['lufs']}, the export makes {real:.2f} LUFS"

        check(mastering.propose(x, preview=True))

        def one_pass(chain, audio, core=None):
            core = core_host.Core()
            layout = core.load({"bpm": 120, "tracks": {"T": {"fx": chain}}})
            sources = [audio if (e["kind"], e["name"]) == ("track", "T") else None for e in layout["inputs"]]
            post = next(i for i, o in enumerate(layout["outputs"]) if o["kind"] == "post")
            core.process(sources, 0, len(audio), [], 0)
            core.call("paw_solve")
            return core.process(sources, 0, len(audio), [post], 0)[0]

        with patch.object(finishing, "once", one_pass):
            self.fails(check, mastering.propose(x, preview=True))


class ShortSong(Case):
    def test_a_song_shorter_than_the_stand_in_is_proposed_too(self):
        with tempfile.TemporaryDirectory() as folder:
            temp = Path(folder)
            root = temp / "song"
            project.init_song(root, name="Short", bpm=120.0, bars=3)
            hot = sections(6)
            sf.write(str(root / "stems/mix.wav"), hot / np.abs(hot).max(), S, subtype="FLOAT")
            project.add_track(root, "mix", "stem", "stems/mix.wav")
            found = studio(temp, root, "tools_suggest", kind="master", target_lufs=-16)
            levels = [p["result"]["lufs"] for p in found["proposals"]]
            self.assertTrue(all(abs(value + 16) < 0.3 for value in levels), levels)


class MasterFader(Case):
    def test_a_kept_master_lands_on_the_target_with_the_fader_after_it(self):
        with tempfile.TemporaryDirectory() as folder:
            temp = Path(folder)
            root = temp / "song"
            project.init_song(root, name="Fader", bpm=120.0, bars=3)
            sf.write(str(root / "stems/mix.wav"), sections(6) * 0.5, S, subtype="FLOAT")
            project.add_track(root, "mix", "stem", "stems/mix.wav")
            studio(temp, root, "tools_suggest", kind="master", target_lufs=-16)
            song = project.load_song(root)
            song["master"]["gain_db"] = -2.0
            project.save_song(root, song)
            found = studio(temp, root, "tools_suggest", kind="master", target_lufs=-16)
            self.assertNotIn("cached", found)
            said = found["proposals"][0]["result"]["lufs"]
            studio(temp, root, "tools_keep", proposal=found["proposals"][0]["proposal"])
            made = daw.render_song(root, tag="heard", encode_flac=False, measure_loudness=True)["loudness"]["lufs"]
            self.assertLess(abs(made + 16), 0.3, made)
            self.assertLess(abs(said - made), 0.3, (said, made))


class PreviewLevel(Case):
    def test_neither_passage_lets_one_master_sound_louder(self):
        spec = importlib.util.spec_from_file_location("mix_master", ROOT / "integrations/minimax-code/miniapp/node/mix_master.py")
        mix_master = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mix_master)
        rng = np.random.default_rng(4)
        loud, quiet = (rng.standard_normal((4 * S, 2)) * level for level in (0.2, 0.02))
        gap = np.zeros((S // 2, 2))
        join = lambda a, b: np.concatenate([a, gap, b]).astype(np.float32)
        # A master 6 dB stronger whose quiet passage the preview reads 1.4 dB high.
        made = {"try-untouched": join(loud, quiet), "try-1": join(loud * 2, quiet * 2 * 10 ** (1.4 / 20))}
        quiet_at = 4 * S + S // 2

        def check(level):
            previews = {tag: x.copy() for tag, x in made.items()}
            gains = level(previews, quiet_at)
            for part in (slice(None, quiet_at), slice(quiet_at, None)):
                heard = [integrated(previews[tag][part] * 10 ** (gains[tag] / 20)) for tag in made]
                assert max(heard) - min(heard) <= 0.05, heard

        check(mix_master._level)
        # One gain for the whole preview, matched on everything it plays.
        self.fails(check, lambda previews, _: {tag: integrated(previews["try-untouched"]) - integrated(x) for tag, x in previews.items()})


def studio(temp: Path, root: Path, command: str, **args):
    """One command of the Studio's helper, in its own process as the Studio runs it."""
    request = temp / "request.json"
    args = {"engine": str(ROOT), "song": str(root), "data_dir": str(temp / "data"), "song_id": "preview", **args}
    request.write_text(json.dumps({"cmd": command, "args": args, "result": str(temp / "reply.json")}), encoding="utf-8")
    helper = ROOT / "integrations/minimax-code/miniapp/node/pawmusic_helper.py"
    subprocess.run([sys.executable, "-B", str(helper), "--job", str(request)], check=True, capture_output=True, timeout=600)
    reply = json.loads((temp / "reply.json").read_text(encoding="utf-8"))
    if not reply.get("ok", True):
        raise AssertionError(reply)
    return reply["data"]


class KeptAutomation(Case):
    """The render a suggestion measures still moves what it leaves in the master."""

    def test_lanes_of_tools_that_stay_reach_the_measuring_render(self):
        node = ROOT / "integrations/minimax-code/miniapp/node"
        with patch.object(sys, "path", [str(node), *sys.path]):
            import mix_master
            import mix_tools
        mix = mix_tools.Mix({"BridgeError": ValueError, "_is_paw": lambda stage: str(stage.get("fx", "")).startswith("paw:")})
        mix.hear = lambda args, root, song: song
        lane = lambda tool: {"tool": tool, "param": "gain_db", "points": [[0.0, 0.0], [1.0, 6.0]]}
        song = {"master": {"fx": [{"fx": "paw:eq", "id": "tone"}, {"fx": "paw:trim", "id": "push"}],
                           "automation": {"fx": [lane("tone"), lane("push")]}}}

        def check(master):
            # The core reads master.automation.fx and nothing else.
            automation = master.get("automation")
            read = automation.get("fx") if isinstance(automation, dict) else None
            assert read == [lane("push")], automation

        check(mix_master._premaster(mix, song, ("paw:eq",))[0]["master"])
        check(mix.before_master({}, None, song, ("paw:eq",))[0]["master"])
        self.fails(check, {"automation": [lane("push")]})


class SaveUndoCompare(Case):
    """A kept master saved as a version, undone, redone, compared and restored,
    sample for sample."""

    def test_every_way_back_gives_the_same_master(self):
        with tempfile.TemporaryDirectory() as folder:
            temp = Path(folder)
            root = temp / "song"
            project.init_song(root, name="Kept", bpm=120.0, bars=8)
            sf.write(str(root / "stems/mix.wav"), sections(16) * 0.5, S, subtype="FLOAT")
            project.add_track(root, "mix", "stem", "stems/mix.wav")

            def keep(n):
                found = studio(temp, root, "tools_suggest", kind="master")
                studio(temp, root, "tools_keep", proposal=found["proposals"][n]["proposal"])

            def master():
                receipt = daw.render_song(root, tag="heard", encode_flac=False, measure_loudness=False)
                return sf.read(receipt["master_wav"], dtype="float32")[0]

            def version(ref):
                entry = studio(temp, root, "version_prepare", ref=ref)
                return sf.read(str(versions.audio_path(root, entry["audio"])), dtype="float32")[0]

            keep(0)
            clean_file, clean = (root / "song.json").read_bytes(), master()
            self.assertTrue(np.array_equal(master(), clean), "the same song renders the same")
            saved = studio(temp, root, "snapshot", message="clean master")["commit"]
            keep(2)
            punchy_file, punchy = (root / "song.json").read_bytes(), master()
            self.assertGreater(np.abs(punchy - clean).max(), 0.01)

            studio(temp, root, "undo")
            self.assertEqual((root / "song.json").read_bytes(), clean_file)
            self.assertTrue(np.array_equal(master(), clean), "Undo")
            studio(temp, root, "redo")
            self.assertEqual((root / "song.json").read_bytes(), punchy_file)
            self.assertTrue(np.array_equal(master(), punchy), "Redo")

            self.assertTrue(np.array_equal(version(saved), clean), "Compare plays the saved version")
            self.assertTrue(np.array_equal(version("current"), punchy), "against the song as it is")

            project.snapshot(root, "punchy master")
            studio(temp, root, "restore_snapshot", ref=saved)
            self.assertTrue(np.array_equal(master(), clean), "Restore")

    def test_a_saved_version_is_printed_again_when_the_sound_core_changes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "song"
            project.init_song(root, name="Core", bpm=120.0, bars=2)
            sf.write(str(root / "stems/mix.wav"), sections(4) * 0.5, S, subtype="FLOAT")
            project.add_track(root, "mix", "stem", "stems/mix.wav")
            song = project.load_song(root)
            song["master"]["fx"] = [{"fx": "paw:limit", "id": "last", "params": {}}]
            project.save_song(root, song)
            ref = project.snapshot(root, "limited")
            records = lambda: set((root / ".pawmusic/versions").glob("*.json"))
            versions.prepare(root, ref)
            first = records()
            versions.prepare(root, ref)
            self.assertEqual(records(), first)
            with patch.object(core_host, "core_sha256", lambda *_: "f" * 64):
                versions.prepare(root, ref)
            self.assertEqual(len(records() - first), 1, "an older core's print is not reused")


class StudioSuggestion(Case):
    """The "master" suggestion as the Studio's helper runs it."""

    def test_it_publishes_previews_and_answers_from_store_until_the_song_changes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "song"
            project.init_song(root, name="Preview", bpm=120.0, bars=16)
            sf.write(str(root / "stems/mix.wav"), sections(32) * 0.5, S, subtype="FLOAT")
            project.add_track(root, "mix", "stem", "stems/mix.wav")

            def ask(**more):
                return studio(Path(temp), root, "tools_suggest", kind="master", **more)

            before = (root / "song.json").read_bytes()
            first = ask()
            self.assertEqual((root / "song.json").read_bytes(), before, "a suggestion saves nothing")
            tags = [first["preview"]["untouched"]] + [p["preview"]["tag"] for p in first["proposals"]]
            heard = {tag: sf.read(str(root / f"renders/{tag}/master.wav"), dtype="float32")[0] for tag in tags}
            levels = [integrated(audio) for audio in heard.values()]
            self.assertLess(max(levels) - min(levels), 0.15, levels)
            self.assertIn("approximate", first["preview"]["note"].lower())
            for part in first["preview"]["parts"]:
                start = int(round(part["at_s"] * S))
                levels = [integrated(audio[start : start + int(round(part["seconds"] * S))]) for audio in heard.values()]
                self.assertLess(max(levels) - min(levels), 0.15, (part["part"], levels))
            self.assertNotIn("cached", first)

            shutil.rmtree(root / "renders")
            again = ask()
            self.assertTrue(again.get("cached"))
            for tag, audio in heard.items():
                self.assertTrue(np.array_equal(sf.read(str(root / f"renders/{tag}/master.wav"), dtype="float32")[0], audio), tag)

            data = project.load_song(root)
            data["tracks"]["mix"]["gain_db"] = -6.0
            project.save_song(root, data)
            self.assertNotIn("cached", ask(), "a moved fader makes it listen again")
            self.assertNotIn("cached", ask(target_lufs=-10.0))


class Proposals(Case):
    @classmethod
    def setUpClass(cls):
        cls.dull, cls.bright = dull_and_bright()
        cls.of_dull = mastering.propose(cls.dull)
        cls.of_bright = mastering.propose(cls.bright)

    def test_three_different_masters_at_the_same_loudness(self):
        for found, audio in ((self.of_dull, self.dull), (self.of_bright, self.bright)):
            self.assertEqual(len(found), 3)
            self.assertEqual(len({str(p["ops"]) for p in found}), 3)
            levels = [p["result"]["lufs"] for p in found]
            print(f"\n  three masters at {levels} LUFS", end="")
            self.assertLess(max(levels) - min(levels), 0.2)
            for p in found:
                self.assertAlmostEqual(p["result"]["lufs"], -14.0, delta=0.2)
                self.assertLessEqual(p["result"]["true_peak_dbtp"], -0.99)
                self.assertEqual(p["by"], "rules")
                for move in p["moves"]:
                    self.assertTrue(move["reason"] and move["measured"], move)
                chain = [{"fx": o["tool"], "id": o["id"], "params": o["params"], **({"auto_level": o["auto_level"]} if "auto_level" in o else {})} for o in p["ops"]]
                heard = finishing.through(chain, audio)
                self.assertAlmostEqual(integrated(heard), p["result"]["lufs"], delta=0.15)
                self.assertLessEqual(true_peak(heard), -0.99)

    def test_a_dull_and_a_bright_song_get_different_settings(self):
        def check(a, b):
            tilt = lambda p: sum(band["db"] for o in p["ops"] if o["tool"] == "paw:eq" for band in o["params"]["bands"] if band["type"] == "high_shelf")
            assert [o["params"] for o in a["ops"]] != [o["params"] for o in b["ops"]], "the same settings for both"
            assert tilt(a) > tilt(b) + 1.0, f"top of the dull song {tilt(a):+.1f} dB, of the bright one {tilt(b):+.1f} dB"

        for dull, bright in zip(self.of_dull, self.of_bright):
            check(dull, bright)
        # A fixed chain.
        fixed = {"ops": [{"tool": "paw:eq", "params": {"bands": [{"type": "high_shelf", "db": 1.0}]}}]}
        self.fails(check, fixed, fixed)

    def test_tools_strength_passage_and_reference_are_used(self):
        only = mastering.propose(self.dull, tools=["paw:eq"], target_lufs=-18.0)
        self.assertTrue(all({o["tool"] for o in p["ops"]} <= {"paw:eq", "paw:limit"} for p in only))
        self.assertAlmostEqual(only[0]["result"]["lufs"], -18.0, delta=0.2)
        gentle = mastering.propose(self.dull, strength=0.0)
        self.assertEqual([o["tool"] for o in gentle[0]["ops"]], ["paw:limit"])
        part = mastering.propose(self.dull, passage=(0.0, 4.0))
        self.assertNotEqual(part[0]["measured"]["lufs"], self.of_dull[0]["measured"]["lufs"])
        towards = mastering.propose(self.dull, reference=self.bright)
        self.assertNotEqual(towards[0]["ops"][0], self.of_dull[0]["ops"][0])
        for bad in (dict(tools=["paw:reverb"]), dict(strength=3.0), dict(target_lufs=0.0)):
            with self.assertRaises(ValueError):
                mastering.propose(self.dull, **bad)
        with self.assertRaises(ValueError):
            mastering.propose(np.zeros((2 * S, 2), np.float32))

    def test_the_low_end_guide_holds_the_references(self):
        guide = mastering.low_guide([self.dull, self.bright])
        level = [mastering.analyze(x)["balance_db"]["low"] for x in (self.dull, self.bright)]
        self.assertEqual(guide["low_level_db"], sorted(level))
        self.assertEqual(guide["references"], 2)


if __name__ == "__main__":
    unittest.main()
