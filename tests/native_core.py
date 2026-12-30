"""The sound core inside the render: native tools on tracks, keys between
tracks, automatic values, range renders, and old songs left alone."""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import core_host
import daw
import levels
import native_tools
import project

S = daw.S


def trim(**params):
    stage = {"fx": "paw:trim", "id": "t1", "params": params}
    return stage


def bursts(n, level=0.6):
    on = ((np.arange(n) // 6000) % 2 == 1).astype(np.float32)
    tone = np.sin(2 * np.pi * 90 * np.arange(n) / S).astype(np.float32) * level * on
    return np.stack([tone, tone], axis=1)


def tone(n, hz, level=0.2):
    v = (np.sin(2 * np.pi * hz * np.arange(n) / S) * level).astype(np.float32)
    return np.stack([v, v], axis=1)


class NativeRenderTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        policy = patch.dict(os.environ, {"PAWMUSIC_TRUSTED_PLUGIN_DIRS": json.dumps([tmp.name])})
        policy.start()
        self.addCleanup(policy.stop)
        for name in ("current_branch", "current_commit"):
            mock = patch.object(project, name, return_value="test")
            mock.start()
            self.addCleanup(mock.stop)

    def song(self, name="Song", pad_fx=None, automation=None, pad_mute=False, kick_mute=False):
        d = self.root / name
        project.init_song(d, name="Native", bpm=120.0, bars=4)
        for stem, audio in (("pad", tone(8 * S, 220)), ("kick", bursts(8 * S))):
            sf.write(str(d / f"stems/{stem}.wav"), audio, S, subtype="FLOAT")
            project.add_track(d, stem, "stem", f"stems/{stem}.wav")
        song = project.load_song(d)
        song["master"]["ceiling_db"] = None
        if pad_fx is not None:
            song["tracks"]["pad"]["fx"] = pad_fx
        if automation:
            song["tracks"]["pad"]["automation"] = automation
        song["tracks"]["pad"]["mute"] = pad_mute
        song["tracks"]["kick"]["mute"] = kick_mute
        project.save_song(d, song)
        return d

    def render(self, d, tag="t", **window):
        receipt = daw.render_song(d, tag=tag, encode_flac=False, measure_loudness=False, **window)
        stems = {}
        for name in ("pad", "kick"):
            path = d / "renders" / tag / "stems" / f"{name}.wav"
            if path.is_file():
                stems[name] = sf.read(path, dtype="float32", always_2d=True)[0]
        return receipt, stems

    def test_one_track_print_uses_the_export_split_and_the_supplied_muted_snapshot(self):
        d = self.song(pad_fx=[{"fx": "Gain", "gain_db": -6}, trim(gain_db=2)])
        song = project.load_song(d)
        song["loop"] = dict(enabled=True, start_bar=1, end_bar=3, tail_wrap_s=0.125)
        project.save_song(d, song)
        saved, _ = self.render(d)
        song["tracks"]["pad"]["mute"] = True
        song["tracks"]["kick"]["solo"] = True
        with patch.object(project, "load_song", side_effect=AssertionError("reread a newer snapshot")):
            printed = daw.render_track(d, "pad", song=song)
            dry = daw.render_track(d, "pad", song=song, stop=0)
        self.assertEqual(printed, {"cached": True, "file": saved["raw_files"]["pad"], "printed": 1, "warnings": []})
        self.assertEqual(dry["printed"], 0)
        self.assertFalse(dry["cached"])
        def raw(result):
            return sf.read(d / ".paw_cache" / result["file"], dtype="float32")[0]
        self.assertEqual(len(raw(dry)), round(6.125 * S))
        np.testing.assert_allclose(raw(printed), raw(dry) * 10 ** (-6 / 20), atol=1e-7)
        with self.assertRaises(ValueError):
            daw.render_track(d, "pad", song=song, stop=-1)
        self.assertTrue(daw.render_track(d, "pad", song=song, stop=0)["cached"])

    def test_first_bars_only_on_a_miss_and_never_in_place_of_the_export_print(self):
        d = self.song()
        prefix = daw.render_track(d, "pad", through=2 * S)
        self.assertFalse(prefix["cached"])
        self.assertEqual(prefix["through"], 2 * S)
        short = d / ".paw_cache" / prefix["file"]
        self.assertEqual(sf.info(short).frames, 2 * S)
        full = daw.render_track(d, "pad")
        self.assertNotEqual(prefix["file"], full["file"])
        long = d / ".paw_cache" / full["file"]
        self.assertGreater(sf.info(long).frames, 2 * S)
        np.testing.assert_array_equal(sf.read(short)[0][:S], sf.read(long, frames=S)[0])
        self.assertEqual(daw.render_track(d, "pad", through=S)["file"], full["file"])

    def test_making_after_does_not_evict_an_old_link_to_the_before_print(self):
        d = self.song()
        cache = d / ".paw_cache"
        before = cache / daw.render_track(d, "pad")["file"]
        os.utime(before, (1, 1))
        original = self.root / "original.wav"
        os.link(before, original)
        different = project.load_song(d)
        for n in range(5):
            different["tracks"]["pad"]["fx"] = [{"fx": "Gain", "gain_db": n + 1}]
            daw.render_track(d, "pad", song=different, through=S)
        self.assertTrue(before.samefile(original))
        self.assertEqual(original.stat().st_mtime, 1)

    def test_a_native_tool_changes_the_stem_and_the_cache_keeps_the_dry_sound(self):
        plain = self.render(self.song("plain"))[1]
        d = self.song("trimmed", pad_fx=[trim(gain_db=-6.0)])
        receipt, stems = self.render(d)
        gain = 10 ** (-6 / 20)
        self.assertLess(np.max(np.abs(stems["pad"] - plain["pad"] * gain)), 1e-6)
        self.assertTrue(np.array_equal(stems["kick"], plain["kick"]))
        # Live plays the raw stem through the core, so the raw stem must not hold the trim.
        raw = sf.read(d / ".paw_cache" / receipt["raw_files"]["pad"], dtype="float32")[0]
        self.assertLess(np.max(np.abs(raw - plain["pad"])), 1e-6)
        self.assertEqual(receipt["native"]["sha256"], core_host.core_sha256())
        # Changing the live tool renders no track again.
        song = project.load_song(d)
        song["tracks"]["pad"]["fx"] = [trim(gain_db=-9.0)]
        project.save_song(d, song)
        again = self.render(d)[0]
        self.assertEqual(sorted(again["cached_tracks"]), ["kick", "pad"])

    def test_the_render_equals_the_core_run_from_the_raw_stems(self):
        fx = [trim(duck_db=18.0, threshold_db=-24.0)]
        fx[0]["key"] = {"track": "kick"}
        d = self.song(pad_fx=fx)
        receipt, stems = self.render(d)
        song = project.load_song(d)
        inputs = {("track", t): sf.read(d / ".paw_cache" / receipt["raw_files"][t], dtype="float32", always_2d=True)[0] for t in ("pad", "kick")}
        outputs, live = core_host.render(song, inputs, 0, len(stems["pad"]), kinds=("master", "track"))
        self.assertTrue(np.array_equal(outputs[("track", "pad")], stems["pad"]))
        self.assertTrue(np.array_equal(outputs[("master", "Master")], self.master(d)))
        self.assertEqual(live["outputs"]["track:pad"], receipt["native"]["outputs"]["track:pad"])
        # The kick lowers the pad.
        on = np.abs(stems["pad"][7000:11000]).max()
        off = np.abs(stems["pad"][1000:5000]).max()
        self.assertLess(on, off * 0.3)

    def test_a_muted_key_track_still_keys(self):
        fx = [trim(duck_db=18.0, threshold_db=-24.0)]
        fx[0]["key"] = {"track": "kick", "tap": "pre"}
        muted = self.render(self.song("muted", pad_fx=fx, kick_mute=True))[1]
        receipt, heard = self.render(self.song("heard", pad_fx=fx))
        self.assertTrue(np.array_equal(muted["pad"], heard["pad"]))
        # Live needs the muted key's stem too.
        self.assertIn("kick", self.render(self.root / "muted", "again")[0]["raw_files"])

    def test_a_return_can_key_a_tool_unless_plug_ins_make_its_sound(self):
        fx = [dict(trim(duck_db=18.0, threshold_db=-30.0), key={"return": "Hall"})]
        d = self.song(pad_fx=fx)
        song = project.load_song(d)
        song["returns"] = {"Hall": {"chain": [], "gain_db": 0.0}}
        song["tracks"]["kick"]["sends"] = {"Hall": 0.0}
        project.save_song(d, song)
        stem = self.render(d)[1]["pad"]
        self.assertLess(np.abs(stem[7000:11000]).max(), np.abs(stem[1000:5000]).max() * 0.3)
        song["returns"]["Hall"]["chain"] = [{"fx": "Gain", "gain_db": 0.0}]
        project.save_song(d, song)
        with self.assertRaisesRegex(ValueError, "a return with plug-in effects"):
            self.render(d, "refused")

    def master(self, d, tag="t"):
        return sf.read(d / "renders" / tag / "master.wav", dtype="float32", always_2d=True)[0]

    def mix_song(self, chain):
        """Volume and pan automation, a send, a return, the older side-chain, a
        master tool and the true-peak limiter, hot enough to make it work."""
        d = self.song("mix", pad_fx=[trim(gain_db=-3.0)], automation={
            "gain_db": [[0, -6], [2, 0], [4, -9]], "pan": [[0, -0.8], [4, 0.8]],
        })
        song = project.load_song(d)
        song["returns"] = {"Room": {"chain": chain, "gain_db": -4.0}}
        song["tracks"]["kick"]["sends"] = {"Room": -6.0}
        song["master"].update(
            mix="core", gain_db=-1.0, ceiling_db=-3.0, limiter="true_peak",
            fx=[{"fx": "paw:trim", "id": "m1", "params": {"gain_db": 9.0}}],
            sidechain={"key_track": "kick", "targets": {"pad": 0.7}},
        )
        project.save_song(d, song)
        return d

    def core_run(self, d, receipt, returns=None):
        inputs = {("track", t): sf.read(d / ".paw_cache" / name, dtype="float32", always_2d=True)[0] for t, name in receipt["raw_files"].items()}
        inputs.update(returns or {})
        return core_host.render(project.load_song(d), inputs, 0, receipt["frames"], kinds=("master", "track", "return", "send"))[0]

    def written(self, d, receipt, outputs):
        for kind, name, folder in (("track", "pad", "stems"), ("track", "kick", "stems"), ("return", "Room", "returns")):
            audio = sf.read(d / "renders" / "t" / folder / f"{name}.wav", dtype="float32", always_2d=True)[0]
            self.assertTrue(np.array_equal(audio, outputs[(kind, name)]), name)
        self.assertTrue(np.array_equal(self.master(d), outputs[("master", "Master")]))
        self.assertTrue(receipt["native"]["whole_mix"])
        self.assertEqual(receipt["master"]["limiter"]["in"], "core")
        self.assertEqual(receipt["master"]["true_peak_check"]["reduced_frames"], 0)
        self.assertEqual(receipt["master"]["peak_gain_db"], 0.0)

    def test_the_whole_mix_render_is_the_core_from_the_raw_stems(self):
        d = self.mix_song([trim(gain_db=2.0)])
        receipt = self.render(d)[0]
        outputs = self.core_run(d, receipt)
        self.written(d, receipt, outputs)
        master = outputs[("master", "Master")]
        # The limiter was working, and leaving out the automation would be heard.
        self.assertGreater(np.abs(master).max(), 10 ** (-4.5 / 20))
        self.assertLess(np.abs(master).max(), 10 ** (-3 / 20))
        song = project.load_song(d)
        song["tracks"]["pad"]["automation"] = {}
        inputs = {("track", t): sf.read(d / ".paw_cache" / name, dtype="float32", always_2d=True)[0] for t, name in receipt["raw_files"].items()}
        other = core_host.render(song, inputs, 0, receipt["frames"], kinds=("master",))[0]
        self.assertFalse(np.array_equal(other[("master", "Master")], master))

    def test_one_return_edit_keeps_the_tracks_other_return_and_their_levels(self):
        eq = {"fx": "paw:eq", "id": "tone", "params": {"bands": [{"id": "air", "hz": 4000, "db": 3, "q": 1}]}}
        d = self.song(pad_fx=[{"fx": "paw:drive", "id": "drive", "auto_level": False}, eq])
        song = project.load_song(d)
        song["master"].update(mix="core", gain_db=-9.0, tail_pad_s=0.001)
        song["tracks"]["pad"]["sends"] = {"Room": -4}
        song["tracks"]["kick"].update(fx=[eq], automation={"sends": {"Hall": [[0, -14], [2, -8]]}})
        song["returns"] = {"Room": {"chain": [trim(gain_db=-3.0)]}, "Hall": {"chain": [eq]}}
        project.save_song(d, song)
        first = self.render(d)[0]
        cache = d / ".paw_cache" / "processed"
        saved = set(cache.glob("*.pcm"))
        self.assertGreaterEqual(len(saved), 5)
        self.assertGreater(first["native"]["stem_latency"], 0)
        self.assertEqual(first["native"]["levels"], "measured")
        with patch.object(core_host.Core, "process", side_effect=AssertionError("replayed the whole mix")):
            warm = self.render(d)[0]
            self.assertEqual(warm["native"]["outputs"], first["native"]["outputs"])
            self.assertEqual(warm["native"]["levels"], "kept")
            self.assertEqual(set(cache.glob("*.pcm")), saved)
            song["returns"]["Room"]["chain"][0]["params"]["gain_db"] = -3.009
            project.save_song(d, song)
            edited = self.render(d)[0]
        self.assertEqual(len(set(cache.glob("*.pcm")) - saved), 2)
        self.assertEqual(edited["native"]["levels"], "measured")
        for name, data in self.core_run(d, edited).items():
            key = ":".join(name)
            self.assertEqual(edited["native"]["outputs"][key], hashlib.sha256(data).hexdigest())
            self.assertEqual(edited["native"]["outputs"][key] == first["native"]["outputs"][key],
                             name not in (("master", "Master"), ("return", "Room")))
        stored = levels.load(*daw._level_store(d, song, {"track": edited["raw_files"]}))
        self.assertTrue(stored["lanes"])
        for lane in stored["lanes"]:
            lane["corr"] = [v - 6 for v in lane["corr"]]
        levels.save(*daw._level_store(d, song, {"track": edited["raw_files"]}), stored)
        self.assertNotEqual(self.render(d)[0]["native"]["outputs"], edited["native"]["outputs"])

    def test_direct_mix_reuses_only_unchanged_dependencies_and_keeps_all_level_cells(self):
        import native_mix

        n = 49157
        key = {"from": [{"track": "pulse", "tap": "pre"}]}
        band = {"id": "dip", "hz": 220, "q": 1, "moves": True, "range_db": -6, "threshold_db": -40, "key": key}
        comp = {"id": "duck", "fx": "paw:comp", "link": "pair", "params": {"threshold_db": -20}}
        eq = {"id": "tone", "fx": "paw:eq", "params": {"bands": [band]}}
        seed = {"id": "wear", "fx": "paw:media", "params": {"wear_pct": 80, "seed": 3}}
        tracks = {"pulse": {"mute": True}, "pad": {"fx": [eq, comp]}, "other": {"fx": [comp]},
                  "tape": {"fx": [seed], "sends": {"room": -4}}}
        song = {"tracks": tracks, "bpm": 120, "bars": 1, "returns": {"room": {"chain": [trim(gain_db=-3)]}},
                "master": {"mix": "core", "gain_db": -8}}
        inputs = {("track", name): tone(n, 110 * (i + 1)) for i, name in enumerate(tracks)}
        inputs["track", "pulse"] = bursts(n)
        calls = []
        run = core_host.Core.blocks

        def counted(core, sources, offset, frames, kind):
            calls.append((kind, len(sources)))
            return run(core, sources, offset, frames, kind)

        def check(expected, version="v1"):
            calls.clear()
            core = core_host.Core()
            core.load(song)
            store = self.root, "split"
            levels.path_for(*store).unlink(missing_ok=True)
            with patch.object(core_host.Core, "blocks", counted):
                out, receipt = native_mix.render(core, song, inputs, n, store, version, 2)
            other = self.root, "original"
            levels.path_for(*other).unlink(missing_ok=True)
            truth, baseline = core_host.render(song, inputs, 0, n, kinds=("master", "track", "return"), store=other)
            self.assertEqual(receipt, baseline)
            self.assertEqual(levels.load(*store), levels.load(*other))
            for name in truth:
                self.assertTrue(out[name].tobytes() == truth[name].tobytes(), name)
            self.assertEqual(set(calls), expected)

        mix, room, tape, group = ("master", 5), ("return", 1), ("track", 1), ("track", 3)
        check({mix, room, tape, group})
        check(set())
        inputs["track", "pulse"][6000:7000] *= 0.03
        check({mix, group})
        tracks["pad"]["automation"] = {"gain_db": [[0, -3], [1, 1]]}
        check({mix, group})
        seed["params"]["seed"] = 7
        check({mix, room, tape})
        tracks["tape"]["sends"]["room"] = -5
        check({mix, room})
        song["master"]["gain_db"] = -6
        check({mix})
        tracks["pulse"] = tracks.pop("pulse")
        check({mix, group})
        song["bpm"] = 115
        check({mix, room, tape, group})
        check({mix, room, tape, group}, "v2")

    def test_split_mix_measures_every_tool_behind_the_final_level_of_the_parts_feeding_it(self):
        import native_mix

        n = 196001
        comp = lambda name: {"id": name, "fx": "paw:comp", "params": {"threshold_db": -30, "ratio": 8}}
        inputs = {("track", "a"): bursts(n), ("track", "b"): tone(n, 330)}
        # One levelled tool in each part, then two in one of them.
        for sound, more in ((project.SOUND_REVISION, []), (project.SOUND_REVISION, [comp("c")]), (1, [])):
            song = {"tracks": {"a": {"fx": [comp("a")], "sends": {"room": -6}}, "b": {"fx": [comp("b"), *more]}},
                    "bpm": 120, "bars": 2, "sound": sound, "returns": {"room": {"chain": [comp("r")]}},
                    "master": {"mix": "core", "fx": [comp("m")]}}
            core = core_host.Core()
            core.load(song)
            split, whole = (self.root, f"split{sound}{len(more)}"), (self.root, f"whole{sound}{len(more)}")
            done = native_mix.render(core, song, inputs, n, split, "v", 2)
            self.assertIsNotNone(done, f"revision {sound}: the song was not split")
            out, receipt = done
            truth, baseline = core_host.render(song, inputs, 0, n, kinds=("master", "track", "return"), store=whole)
            self.assertEqual(receipt, baseline)
            for name in truth:
                gap = np.abs(out[name].astype(np.float64) - truth[name])
                at, side = np.unravel_index(gap.argmax(), gap.shape)
                self.assertTrue(out[name].tobytes() == truth[name].tobytes(),
                                f"revision {sound}: {name} is off by {gap[at, side]:.6f} at sample {at}, channel {side}, bar {1 + at / 96000:.3f}")
            self.assertEqual(levels.load(*split), levels.load(*whole))

    def test_static_processors_keep_their_measurements_without_an_identical_replay(self):
        import native_mix

        n = 28831
        stages = [{"id": str(i), "fx": "paw:" + name, "auto_level": False}
                  for i, name in enumerate(("eq", "drive", "chorus", "delay", "reverb", "width", "trim"))]
        song = {"tracks": {"tone": {"fx": stages}}, "master": {"mix": "core"}}
        inputs = {("track", "tone"): tone(n, 500)}
        core = core_host.Core()
        core.load(song)
        calls = []
        run = core_host.Core.blocks
        def counted(node, sources, offset, frames, kind):
            calls.append(kind)
            return run(node, sources, offset, frames, kind)
        with patch.object(core_host.Core, "blocks", counted):
            _, got = native_mix.render(core, song, inputs, n, (self.root, "cached"), "v", 2)
        _, expected = core_host.render(song, inputs, 0, n, kinds=("master", "track"), store=(self.root, "truth"))
        self.assertEqual(got, expected)
        self.assertEqual(levels.load(self.root, "cached"), levels.load(self.root, "truth"))
        self.assertEqual(calls, ["track", "master"])

    def test_processed_cache_is_optional_and_refuses_damaged_audio(self):
        d = self.song(pad_fx=[trim(gain_db=-6)])
        song = project.load_song(d)
        song["master"]["mix"] = "core"
        project.save_song(d, song)
        cold = self.render(d)[0]
        cache = d / ".paw_cache" / "processed"
        files = list(cache.glob("*.pcm"))
        self.assertGreaterEqual(len(files), 3)
        for path in files:
            with path.open("r+b") as f:
                f.seek(-60, 2)
                byte = f.read(1)[0]
                f.seek(-1, 1)
                f.write(bytes([byte ^ 1]))
        self.assertEqual(self.render(d)[0]["native"]["outputs"], cold["native"]["outputs"])
        import processed

        other = cache / ("a" * 64 + ".pcm")
        other.write_bytes(b"not a cache file")
        linked = cache / ("b" * 64 + ".pcm")
        os.link(files[0], linked)
        saved = sum(f.stat().st_size for f in files[1:])
        self.assertEqual(processed.prune(d, 0), saved)
        self.assertTrue(other.is_file() and linked.is_file() and files[0].is_file())
        self.assertEqual(self.render(d, use_cache=False)[0]["native"]["outputs"], cold["native"]["outputs"])
        self.assertEqual(set(cache.glob("*.pcm")), {other, linked, files[0]})

    def test_tidy_skips_a_busy_follow_copy_and_survives_a_killed_printer(self):
        import processed

        song = self.song()
        follow = song / ".pawmusic" / "follow"
        live, render = (follow / kind / "song" for kind in ("live", "render"))
        files = []
        for root in live, render:
            path = root / ".paw_cache" / "t_0000000000001234.wav"
            daw._write_wav_atomic(path, bursts(S), cache=True)
            files.append(path)
        original = song / ".paw_cache" / files[0].name
        os.link(files[0], original)
        foreign = files[1].with_name("other_0123456789abcdef.wav")
        sf.write(str(foreign), tone(S, 120), S, subtype="FLOAT")
        kept = follow / "audio" / files[0].name
        daw._write_wav_atomic(kept, bursts(S), cache=True)
        script = ("import project, sys; from pathlib import Path; "
                  "lock = project.song_edit(Path(sys.argv[1])); lock.__enter__(); print('ready', flush=True); input()")
        with subprocess.Popen([sys.executable, "-B", "-c", script, str(render.parent)], cwd=ROOT / "Tools",
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as printer:
            try:
                self.assertEqual(printer.stdout.readline().strip(), b"ready")
                self.assertEqual(processed.prune_follow(song, 0), 0)
                self.assertFalse(files[0].exists())
                self.assertTrue(original.is_file() and files[1].is_file())
            finally:
                printer.kill()
        size = files[1].stat().st_size
        self.assertEqual(processed.prune_follow(song, size), 0)
        self.assertEqual(processed.prune_follow(song, 0), size)
        self.assertFalse(files[1].exists())
        self.assertTrue(foreign.is_file() and kept.is_file() and original.is_file())
        self.assertEqual(processed.prune_follow(song, 0), 0)

    def test_follow_tidy_cannot_escape_a_redirected_copy(self):
        import processed

        song = self.song()
        live = song / ".pawmusic" / "follow" / "live"
        live.mkdir(parents=True)
        try:
            (live / "song").symlink_to(song, target_is_directory=True)
        except OSError:
            self.skipTest("cannot make directory links")
        original = song / ".paw_cache" / "t_0000000000001234.wav"
        daw._write_wav_atomic(original, bursts(S), cache=True)
        self.assertEqual(processed.prune_follow(song, 0), 0)
        self.assertTrue(original.is_file())

    def test_tidy_shares_one_limit_and_only_removes_rebuildable_copies(self):
        import processed

        song = self.song()
        follow = song / ".pawmusic" / "follow"
        live, render = (follow / kind / "song" for kind in ("live", "render"))
        for root in live, render:
            (root / ".paw_cache").mkdir(parents=True)
            (root / "stems").mkdir()
        saved = live / "stems" / "pad.wav"
        saved.write_bytes((song / "stems" / saved.name).read_bytes())
        old = render / "stems" / "other.wav"
        sf.write(str(old), tone(S, 123), S, subtype="FLOAT")
        blob = follow / "blobs" / project.file_sha256(old)
        blob.parent.mkdir()
        blob.write_bytes(old.read_bytes())
        os.utime(saved, (1, 1))
        foreign = live / "stems" / "kick.wav"
        sf.write(str(foreign), tone(S, 135), S, subtype="FLOAT")
        self.assertEqual(processed.prune_follow(song, old.stat().st_size), (song / "stems" / "pad.wav").stat().st_size)
        self.assertFalse(saved.exists())
        self.assertTrue(old.is_file())
        self.assertEqual(processed.prune_follow(song, 0), blob.stat().st_size)
        self.assertTrue(foreign.is_file() and blob.is_file())
        self.assertFalse(old.exists())

    def test_only_abandoned_processed_writes_are_collected(self):
        import processed

        processed.save(self.root, "f" * 64, {}, [bursts(S)])
        cache = self.root / ".paw_cache" / "processed"
        file = next(cache.glob("*.pcm"))
        live = file.with_suffix(".abc.part")
        stale = file.with_suffix(".123.part")
        live.write_bytes(file.read_bytes()[:100])
        stale.write_bytes(file.read_bytes()[:100])
        os.utime(stale, (1, 1))
        self.assertEqual(processed.prune(self.root), 100)
        self.assertTrue(file.is_file() and live.is_file())
        self.assertFalse(stale.exists())

    def test_cache_io_errors_are_diagnosable_without_song_paths(self):
        import processed

        with patch.object(processed.os, "replace", side_effect=PermissionError(str(self.root))), \
             self.assertLogs("processed", level="DEBUG") as log:
            processed.save(self.root, "f" * 64, {}, [bursts(S)])
        self.assertNotIn(str(self.root), str(log.output))
        self.assertIn("PermissionError", str(log.output))
        self.assertEqual(list((self.root / ".paw_cache" / "processed").iterdir()), [])

    def test_a_return_with_plug_ins_is_printed_and_mixed_by_the_core(self):
        chain = [{"fx": "Gain", "gain_db": -2.0}]
        d = self.mix_song(chain)
        receipt = self.render(d)[0]
        inputs = {("track", t): sf.read(d / ".paw_cache" / name, dtype="float32", always_2d=True)[0] for t, name in receipt["raw_files"].items()}
        sent = core_host.render(project.load_song(d), inputs, 0, receipt["frames"], kinds=("send",))[0][("send", "Room")]
        wet = daw._apply_fx(sent, chain) * daw.db_to_lin(-4.0)
        outputs = self.core_run(d, receipt, {("return", "Room"): np.ascontiguousarray(wet, dtype=np.float32)})
        self.written(d, receipt, outputs)
        self.assertGreater(np.abs(outputs[("return", "Room")]).max(), 0.05)

    def test_a_range_of_the_whole_mix_equals_the_same_bars(self):
        d = self.mix_song([trim(gain_db=2.0)])
        self.render(d, "full")
        self.render(d, "part", start_bar=2, end_bar=3)
        self.assertTrue(np.array_equal(self.master(d, "part"), self.master(d, "full")[4 * S : 6 * S]))

    def test_a_range_equals_the_same_bars_of_the_full_song(self):
        fx = [trim(duck_db=18.0, threshold_db=-24.0, release_ms=900.0)]
        fx[0]["key"] = {"track": "kick"}
        d = self.song(pad_fx=fx, automation={"fx": [{"tool": "t1", "param": "gain_db", "points": [[0, 0], [4, -12]]}]})
        full = self.render(d, "full")[1]["pad"]
        part = self.render(d, "part", start_bar=2, end_bar=3)[1]["pad"]
        self.assertTrue(np.array_equal(part, full[4 * S : 6 * S]))

    def test_automation_of_a_native_tool_follows_the_bars(self):
        d = self.song(pad_fx=[trim()], automation={"fx": [{"stage": 0, "param": "gain_db", "points": [[1, 0], [2, -20]]}]})
        stem = self.render(d)[1]["pad"]
        plain = self.render(self.song("plain"))[1]["pad"]
        ratio = lambda at: np.abs(stem[at - 240 : at + 240]).max() / np.abs(plain[at - 240 : at + 240]).max()
        self.assertAlmostEqual(ratio(S), 1.0, places=3)
        self.assertAlmostEqual(ratio(3 * S), 10 ** (-10 / 20), places=2)
        self.assertAlmostEqual(ratio(5 * S), 0.1, places=4)

    def test_a_native_tool_before_a_printed_one_is_printed(self):
        fx = [trim(gain_db=-6.0), {"fx": "Gain", "gain_db": 0.0}]
        d = self.song(pad_fx=fx)
        receipt, stems = self.render(d)
        plain = self.render(self.song("plain"))[1]["pad"]
        self.assertLess(np.max(np.abs(stems["pad"] - plain * 10 ** (-6 / 20))), 1e-6)
        self.assertNotIn("native", receipt)

    def test_refusals_name_the_reason(self):
        stub = [trim(), {"fx": "paw:rider", "id": "c"}]
        with self.assertRaisesRegex(ValueError, "not built yet"):
            native_tools.check({"tracks": {"a": {"fx": stub}}})
        song = {"tracks": {n: {"fx": [dict(trim(), key={"track": other})]} for n, other in (("a", "b"), ("b", "a"))}}
        with self.assertRaisesRegex(ValueError, "A circle can't be played"):
            native_tools.check(song)
        with self.assertRaisesRegex(ValueError, "unknown control 'gain'; valid: "):
            native_tools.check({"tracks": {"a": {"fx": [trim(gain=1)]}}})
        with self.assertRaisesRegex(ValueError, "newer than this engine"):
            native_tools.check({"tracks": {"a": {"fx": [dict(trim(), v=9)]}}})

    def test_a_missing_core_stops_the_render_with_the_reason(self):
        d = self.song(pad_fx=[trim()])
        with patch.object(core_host, "WASM", self.root / "gone.wasm"), \
                patch.object(core_host.Core.__init__, "__defaults__", (self.root / "gone.wasm",)), \
                patch.object(core_host.core_sha256, "__defaults__", (self.root / "gone.wasm",)):
            with self.assertRaisesRegex(core_host.CoreUnavailable, "paw-core.wasm is missing"):
                self.render(d)

    def test_a_core_built_from_other_source_is_reported(self):
        if not shutil.which("cargo"):
            self.skipTest("cargo is not installed; cannot rebuild the sound core")
        probe = subprocess.run(["rustup", "target", "list", "--installed"], capture_output=True, text=True, check=False)
        if probe.returncode == 0 and "wasm32-unknown-unknown" not in probe.stdout.split():
            self.skipTest("Rust target wasm32-unknown-unknown is not installed")
        check = subprocess.run([sys.executable, "-B", str(ROOT / "engine/build.py"), "--check"], capture_output=True, text=True, check=False)
        self.assertEqual(check.returncode, 0, check.stdout + check.stderr)


class SecondPassTests(unittest.TestCase):
    """Tools that place or follow something from the whole song are measured
    twice, so they are right at once after a big change of level."""

    def jump(self):
        noise = np.random.default_rng(3).standard_normal(16 * S).astype(np.float32)
        level = np.where(np.arange(16 * S) < 8 * S, 0.03, 0.12).astype(np.float32)
        return np.stack([noise * level, noise * level], axis=1)

    def song(self, *stages):
        return {"bpm": 120, "tracks": {"A": {"fx": list(stages)}}}

    def stored(self, song, x, passes=None):
        """The export, and the same song played by a second core from the stored
        values alone, as Live does."""
        measured = core_host.Core()
        layout = measured.load(song)
        sources = [x for _ in layout["inputs"]]
        done = 0
        while True:
            measured.process(sources, 0, len(x), [])
            done += 1
            if not measured.call("paw_solve") or done == passes:
                break
        lanes = measured.lanes()
        live = core_host.Core()
        live.load(song)
        live.load_lanes(lanes)
        post = next(i for i, o in enumerate(layout["outputs"]) if o["kind"] == "post")
        return live.process(sources, 0, len(x), [post])[0], done

    def change_db(self, y, x, start, end):
        window = slice(int(start * S), int(end * S))
        return 10 * np.log10(np.mean(y[window] ** 2) / np.mean(x[window] ** 2))

    def test_a_following_threshold_is_right_at_once_after_a_jump(self):
        comp = {"fx": "paw:comp", "id": "c", "auto_level": True,
                "params": {"threshold_db": -24.0, "ratio": 4.0, "follow_input": True}}
        song, x = self.song(comp), self.jump()
        export = core_host.render(song, {("track", "A"): x}, 0, len(x), kinds=("post",))[0][("post", "A")]
        played, passes = self.stored(song, x)
        self.assertEqual(passes, 2)
        self.assertTrue(np.array_equal(played, export))
        self.assertLess(abs(self.change_db(export, x, 8.1, 10.0)), 0.3)
        # The check can fail: after one pass the loud part is still off.
        once = self.stored(song, x, passes=1)[0]
        self.assertGreater(abs(self.change_db(once, x, 8.1, 10.0)), 0.5)

    def test_automatic_splits_play_as_they_export(self):
        # Low and high material take turns, so the splits depend on how loud each comes through.
        t = np.arange(24 * S) / S
        rng = np.random.default_rng(3)
        quiet = sum(np.sin(2 * np.pi * f * t) for f in (90, 110, 1500)) * 0.02 + rng.standard_normal(len(t)) * 0.002
        loud = sum(np.sin(2 * np.pi * f * t) for f in (420, 500, 6500)) * 0.3 + rng.standard_normal(len(t)) * 0.02
        x = np.where((t // 6) % 2 < 1, quiet, loud).astype(np.float32)
        x = np.stack([x, x], axis=1)
        follows = {"fx": "paw:comp", "id": "c", "params": {"threshold_db": -40.0, "ratio": 20.0, "follow_input": True}}
        multi = {"fx": "paw:multiband", "id": "m", "params": {
            "auto_split": True,
            "bands": [{"id": f"b{i}", "threshold_db": -30.0, "ratio": 3.0} for i in range(3)]}}
        song = self.song(follows, multi)
        export = core_host.render(song, {("track", "A"): x}, 0, len(x), kinds=("post",))[0][("post", "A")]
        played, passes = self.stored(song, x)
        self.assertEqual(passes, 2)
        self.assertTrue(np.array_equal(played, export))

    def test_other_songs_are_heard_once(self):
        comp = {"fx": "paw:comp", "id": "c", "params": {"threshold_db": -24.0}}
        self.assertEqual(self.stored(self.song(comp), self.jump())[1], 1)


if __name__ == "__main__":
    unittest.main()
