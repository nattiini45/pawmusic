"""One test per field of the render cache key: edit it, export again, the sound must change.

The cache key is the payload built in Tools/daw.py `_track_cache_key`. A field that is left out
means a second export reuses the earlier stem and plays the old sound. Each test here edits one
input the key covers (or simulates the code/dependency change the key hashes), exports again
with the cache still on, and checks that a new render happened and the sound moved. Code and
library version fields cannot move the sound without changing the code, so those tests check
that the cached stem is not reused (the key changed).

Fields covered, in payload order:
source_sha256, kind, engine, clips, fx, bpm, render_frames, engine_epoch, engine_source,
core_sha256, stage_data, libraries, repair_sources, classic_fx, ffmpeg, plugin_host,
dependencies, timebase, source_bpm, warp_mode, bar_s, loop_end, synth_version, pluck_loop,
start_frame, timeline_frames, fx_automation, vst_host.
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
sys.path.insert(0, str(ROOT / "Tools"))
import clip_edit
import daw
import midi_ops
import project
import repair_material as m

S = 48000


class SongCase(unittest.TestCase):
    """A throwaway song outside every repository, with git receipts stubbed."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "stems").mkdir()
        (self.root / "midi").mkdir()
        policy = patch.dict(os.environ, {"PAWMUSIC_TRUSTED_PLUGIN_DIRS": json.dumps([tmp.name])})
        policy.start()
        self.addCleanup(policy.stop)
        for name in ("current_branch", "current_commit"):
            mock = patch.object(project, name, return_value="test")
            mock.start()
            self.addCleanup(mock.stop)

    def stem(self, name="take.wav", seconds=4.0, seed=1, shape="noise"):
        rng = np.random.default_rng(seed)
        n = int(seconds * S)
        if shape == "impulses":
            x = np.zeros(n, np.float32)
            for at in (0, 24000, 48000, 72000, 96000):
                if at < n:
                    x[at:] += (0.8 * 0.4 ** (np.arange(n - at) / 6000) * np.sin(np.arange(n - at) * 0.3)).astype("f4")
            data = np.stack([x, x * 0.6], axis=1)
        else:
            data = rng.uniform(-0.3, 0.3, (n, 2)).astype("f4")
        sf.write(self.root / "stems" / name, data, S, subtype="FLOAT")
        return f"stems/{name}"

    def midi(self, name="tune.mid", pitches=(60, 64, 67, 72)):
        notes = [midi_ops.Note(i * 2, 1, pitch, 100) for i, pitch in enumerate(pitches)]
        midi_ops.write_midi(midi_ops.MidiDocument(960, 120, (4, 4), notes, []), self.root / "midi" / name)
        return f"midi/{name}"

    def write_song(self, tracks, bpm=120.0, bars=2, master_fx=None, loop=None):
        song = project.default_song("cache", bars=bars)
        song["bpm"] = bpm
        song["master"].update(ceiling_db=None, tail_pad_s=0)
        if master_fx is not None:
            song["master"]["fx"] = master_fx
        if loop is not None:
            song["loop"] = loop
        song["tracks"] = tracks
        project.save_song(self.root, song)
        return song

    def edit(self, change):
        song = project.load_song(self.root)
        change(song)
        project.save_song(self.root, song)

    def render(self, tag="p", **kw):
        args = dict(encode_flac=False, measure_loudness=False, **kw)
        receipt = daw.render_song(self.root, tag=tag, **args)
        audio = sf.read(self.root / f"renders/{tag}/master.wav", always_2d=True)[0]
        return receipt, audio

    def key(self, track, bpm=120.0, render_frames=None, start_frame=0, timeline_frames=None,
            vst_host_mode=None, bar_s=None, loop_end=None, dependencies=None):
        if render_frames is None:
            render_frames = int(4 * S)
        return daw._track_cache_key(
            self.root, track, bpm, render_frames, start_frame, timeline_frames,
            vst_host_mode=vst_host_mode, bar_s=bar_s, loop_end=loop_end, dependencies=dependencies,
        )

    def moved(self, name, before, after, least=1e-4):
        if len(before) != len(after):
            return float("inf")
        diff = float(np.abs(before - after).max())
        self.assertGreaterEqual(diff, least, f"{name}: the second export changed by only {diff:.6f}; a stale stem was reused")
        return diff

    # ---- fields that are part of the song or its files: the second export must sound different ----

    def test_source_sha256_follows_the_recording(self):
        source = self.stem("take.wav", seed=1)
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source}})
        first_receipt, before = self.render()
        self.assertEqual(first_receipt["rendered_tracks"], ["t"])
        second_receipt, cached = self.render()
        self.assertEqual(second_receipt["cached_tracks"], ["t"])
        self.assertEqual(float(np.abs(before - cached).max()), 0.0)
        self.stem("take.wav", seed=2)
        receipt, after = self.render()
        self.assertEqual(receipt["rendered_tracks"], ["t"])
        self.moved("source_sha256", before, after)

    def test_kind_is_in_the_key(self):
        source = self.midi("tune.mid")
        stem = self.stem("take.wav")
        as_midi = self.key({"id": "t", "kind": "midi", "source": source, "engine": {"type": "synth", "name": "saw"}})
        as_stem = self.key({"id": "t", "kind": "stem", "source": stem})
        self.assertNotEqual(as_midi, as_stem)

    def test_engine_follows_its_settings(self):
        source = self.midi("tune.mid")
        self.write_song({"t": {"id": "t", "kind": "midi", "source": source,
                               "engine": {"type": "synth", "name": "pad", "params": {"release_s": 0.2}}}})
        _, before = self.render()
        self.edit(lambda s: s["tracks"]["t"]["engine"]["params"].update(release_s=0.9))
        receipt, after = self.render()
        self.assertEqual(receipt["rendered_tracks"], ["t"])
        self.moved("engine", before, after)

    def test_clips_follow_the_clip_list(self):
        source = self.stem("take.wav", seed=3)
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source,
                               "clips": [{"start_bar": 0.0, "trim_end_s": 3.0}]}})
        _, before = self.render()
        self.edit(lambda s: s["tracks"]["t"]["clips"][0].update(trim_end_s=1.2))
        receipt, after = self.render()
        self.assertEqual(receipt["rendered_tracks"], ["t"])
        self.moved("clips", before, after)

    def test_fx_follows_its_settings(self):
        source = self.stem("take.wav", seed=4)
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source,
                               "fx": [{"fx": "Gain", "gain_db": 0.0}]}})
        _, before = self.render()
        self.edit(lambda s: s["tracks"]["t"]["fx"][0].update(gain_db=-6.0))
        receipt, after = self.render()
        self.assertEqual(receipt["rendered_tracks"], ["t"])
        self.moved("fx", before, after)

    def test_bpm_follows_the_tempo(self):
        source = self.midi("tune.mid")
        self.write_song({"t": {"id": "t", "kind": "midi", "source": source,
                               "engine": {"type": "synth", "name": "saw"}}}, bpm=120.0)
        _, before = self.render()
        self.edit(lambda s: s.update(bpm=150.0))
        receipt, after = self.render()
        self.assertEqual(receipt["rendered_tracks"], ["t"])
        self.moved("bpm", before, after)

    def test_range_fields_render_their_own_sound(self):
        source = self.stem("take.wav", seed=5)
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source}})
        _, full = self.render(tag="full")
        receipt, ranged = self.render(tag="range", start_bar=1, end_bar=2)
        self.assertEqual(receipt["rendered_tracks"], ["t"])
        _, fresh = self.render(tag="fresh", start_bar=1, end_bar=2, use_cache=False)
        np.testing.assert_allclose(ranged, fresh, atol=1e-6)
        self.assertNotEqual(len(ranged), len(full))
        track = {"id": "t", "kind": "stem", "source": source}
        self.assertNotEqual(self.key(track, render_frames=int(4 * S)), self.key(track, render_frames=int(2 * S)))
        self.assertNotEqual(self.key(track, start_frame=0), self.key(track, start_frame=S))
        self.assertNotEqual(self.key(track, timeline_frames=int(4 * S)), self.key(track, timeline_frames=int(8 * S)))

    def test_engine_epoch_invalidates_cached_stems(self):
        source = self.stem("take.wav", seed=6)
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source}})
        self.assertEqual(self.render()[0]["rendered_tracks"], ["t"])
        with patch.object(daw, "ENGINE_CACHE_EPOCH", daw.ENGINE_CACHE_EPOCH - 1):
            self.assertEqual(self.render()[0]["rendered_tracks"], ["t"])

    def test_engine_source_invalidates_cached_stems(self):
        source = self.stem("take.wav", seed=7)
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source}})
        self.assertEqual(self.render()[0]["rendered_tracks"], ["t"])
        with patch.object(daw, "_engine_source_hash", lambda: "another engine source"):
            self.assertEqual(self.render()[0]["rendered_tracks"], ["t"])

    def test_core_sha256_is_in_the_key(self):
        source = self.stem("take.wav", seed=8)
        track = {"id": "t", "kind": "stem", "source": source,
                 "fx": [{"fx": "paw:trim", "id": "x", "params": {}}]}
        self.write_song({"t": track})
        before = self.key(track)
        with patch.object(daw, "_core_host", lambda: SimpleNamespace(core_sha256=lambda: "another core")):
            self.assertNotEqual(before, self.key(track))

    def test_stage_data_follows_the_impulse_file(self):
        source = self.stem("take.wav", seed=9)
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source,
                               "fx": [{"fx": "paw:cabinet", "id": "c", "file": "ir.wav"}]}})
        ir = lambda k: sf.write(self.root / "ir.wav", (np.random.default_rng(k).normal(size=(4800, 1)) * np.exp(-np.arange(4800) / 600)[:, None] * 0.2).astype("f4"), S, subtype="FLOAT")
        ir(1)
        _, before = self.render()
        track = {"id": "t", "kind": "stem", "source": source, "fx": [{"fx": "paw:cabinet", "id": "c", "file": "ir.wav"}]}
        first_key = self.key(track)
        ir(2)
        receipt, after = self.render()
        self.moved("stage_data", before, after)
        self.assertNotEqual(first_key, self.key(track))

    def test_libraries_are_in_the_key(self):
        source = self.stem("take.wav", seed=10)
        track = {"id": "t", "kind": "stem", "source": source}
        before = self.key(track)
        for library in (daw.np, daw.scipy):
            with self.subTest(library=library.__name__), patch.object(library, "__version__", "999.0.0"):
                self.assertNotEqual(before, self.key(track))

    def test_repair_sources_follow_the_other_recording(self):
        take = m.stereo(m.voice(3))
        drums_a = m.stereo(m.drums(3))
        drums_b = m.stereo(m.drums(3, seed=9))
        sf.write(self.root / "stems" / "take.wav", take, S, subtype="FLOAT")
        sf.write(self.root / "stems" / "drums.wav", drums_a, S, subtype="FLOAT")
        self.write_song({
            "Vocal": {"id": "Vocal", "kind": "stem", "source": "stems/take.wav"},
            "Drums": {"id": "Drums", "kind": "stem", "source": "stems/drums.wav"},
        })
        clip_edit.edit(self.root, "Vocal", [{"op": "repair", "clip": "c1", "add": {"tool": "bleed", "from": "Drums"}}])
        _, before = self.render()
        sf.write(self.root / "stems" / "drums.wav", drums_b, S, subtype="FLOAT")
        receipt, after = self.render()
        self.assertIn("Vocal", receipt["rendered_tracks"])
        self.moved("repair_sources", before, after)

    def test_classic_fx_is_in_the_key(self):
        source = self.stem("take.wav", seed=11)
        track = {"id": "t", "kind": "stem", "source": source, "fx": [{"fx": "Gain", "gain_db": 1.0}]}
        before = self.key(track)
        self.write_song({"t": track})
        self.assertEqual(self.render()[0]["rendered_tracks"], ["t"])
        self.assertEqual(self.render()[0]["cached_tracks"], ["t"])
        with patch.object(daw.classic_fx, "source_hash", lambda: "another classic build"):
            self.assertNotEqual(before, self.key(track))
            self.assertEqual(self.render()[0]["rendered_tracks"], ["t"])

    def test_ffmpeg_is_in_the_key_when_an_ffmpeg_effect_is_used(self):
        source = self.stem("take.wav", seed=12)
        track = {"id": "t", "kind": "stem", "source": source, "fx": [{"fx": "MP3Compressor"}]}
        before = self.key(track)
        with patch.object(daw.classic_fx, "ffmpeg_version", lambda: "another ffmpeg build"):
            self.assertNotEqual(before, self.key(track))
        plain = {"id": "t", "kind": "stem", "source": source, "fx": [{"fx": "Gain", "gain_db": 0.0}]}
        with patch.object(daw.classic_fx, "ffmpeg_version", lambda: "another ffmpeg build"):
            self.assertEqual(self.key(plain), self.key(plain))

    def test_plugin_host_is_in_the_key(self):
        source = self.midi("tune.mid")
        fake = self.root / "fake.vst3"
        fake.write_bytes(b"fixture")
        track = {"id": "v", "kind": "midi", "source": source, "engine": {"type": "vst3", "path": str(fake)}}
        before = self.key(track)
        with patch.object(daw.plugin_host, "source_hash", lambda: "another host"):
            self.assertNotEqual(before, self.key(track))

    def test_dependencies_are_in_the_key(self):
        source = self.midi("tune.mid")
        track = {"id": "v", "kind": "midi", "source": source, "engine": {"type": "synth", "name": "saw"}}
        before = self.key(track, dependencies={"some.vst3": "hash-a"})
        self.assertNotEqual(before, self.key(track, dependencies={"some.vst3": "hash-b"}))
        self.assertNotEqual(before, self.key(track))

    def test_timebase_follows_the_track_setting(self):
        source = self.stem("take.wav", seed=13, shape="impulses")
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source, "timebase": "beats",
                               "source_bpm": 100.0, "clips": [{"start_bar": 0.0, "trim_end_s": 3.0}]}})
        _, before = self.render()
        self.edit(lambda s: s["tracks"]["t"].update(timebase="seconds"))
        receipt, after = self.render()
        self.assertEqual(receipt["rendered_tracks"], ["t"])
        self.moved("timebase", before, after)
        track = {"id": "t", "kind": "stem", "source": source}
        self.assertNotEqual(self.key(dict(track, timebase="beats")), self.key(dict(track, timebase="seconds")))

    def test_source_bpm_follows_the_recorded_tempo(self):
        source = self.stem("take.wav", seed=14, shape="impulses")
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source, "timebase": "beats",
                               "source_bpm": 100.0, "clips": [{"start_bar": 0.0, "trim_end_s": 3.0}]}})
        _, before = self.render()
        self.edit(lambda s: s["tracks"]["t"].update(source_bpm=80.0))
        receipt, after = self.render()
        self.assertEqual(receipt["rendered_tracks"], ["t"])
        self.moved("source_bpm", before, after)
        track = {"id": "t", "kind": "stem", "source": source}
        self.assertNotEqual(self.key(dict(track, source_bpm=100.0)), self.key(dict(track, source_bpm=80.0)))

    def test_warp_mode_follows_the_track_setting(self):
        source = self.stem("take.wav", seed=15, shape="impulses")
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source, "timebase": "beats",
                               "source_bpm": 100.0, "warp_mode": "stretch",
                               "clips": [{"start_bar": 0.0, "trim_end_s": 3.5}]}})
        _, before = self.render()
        self.edit(lambda s: s["tracks"]["t"].update(warp_mode="slices"))
        receipt, after = self.render()
        self.assertEqual(receipt["rendered_tracks"], ["t"])
        self.moved("warp_mode", before, after)
        track = {"id": "t", "kind": "stem", "source": source}
        self.assertNotEqual(self.key(dict(track, warp_mode="stretch")), self.key(dict(track, warp_mode="slices")))

    def test_bar_s_is_in_the_key_when_clips_or_fx_automation_use_bars(self):
        source = self.stem("take.wav", seed=16, shape="impulses")
        clips = {"id": "t", "kind": "stem", "source": source, "clips": [{"start_bar": 0.0, "trim_end_s": 3.0}]}
        self.assertNotEqual(self.key(clips, bar_s=2.0), self.key(clips, bar_s=1.5))
        auto = {"id": "t", "kind": "stem", "source": source,
                "automation": {"fx": [{"stage": 0, "param": "gain_db", "points": [[0, 0.0], [2, -12.0]]}]}}
        self.assertNotEqual(self.key(auto, bar_s=2.0), self.key(auto, bar_s=1.5))
        plain = {"id": "t", "kind": "stem", "source": source}
        self.assertEqual(self.key(plain, bar_s=2.0), self.key(plain, bar_s=1.5))

    def test_loop_end_follows_the_loop_bars(self):
        source = self.stem("take.wav", seed=17)
        loop = {"enabled": True, "start_bar": 0, "end_bar": 1, "tail_wrap_s": 1.0}
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source}}, bars=3, loop=loop)
        _, before = self.render()
        self.edit(lambda s: s["loop"].update(end_bar=2))
        receipt, after = self.render()
        self.assertEqual(receipt["rendered_tracks"], ["t"])
        self.moved("loop_end", before, after)

    def test_synth_version_and_pluck_loop_are_in_the_key(self):
        source = self.midi("tune.mid")
        pluck = {"id": "t", "kind": "midi", "source": source, "engine": {"type": "synth", "name": "pluck"}}
        before = self.key(pluck)
        with patch.object(project, "is_tuned_pluck", lambda track: True):
            self.assertNotEqual(before, self.key(pluck))
        # synth_version is a constant marker in the payload; without it an old stem from
        # before version 2 would be reused. The key of a synth track changes when its
        # engine changes, and the marker is written for every synth track.
        other = dict(pluck, engine={"type": "synth", "name": "pad"})
        self.assertNotEqual(before, self.key(other))

    def test_fx_automation_follows_its_points(self):
        source = self.stem("take.wav", seed=18)
        fx = [{"fx": "Gain", "gain_db": 0.0}]
        points = lambda end: {"fx": [{"stage": 0, "param": "gain_db", "points": [[0, 0.0], [2, end]]}]}
        self.write_song({"t": {"id": "t", "kind": "stem", "source": source, "fx": fx, "automation": points(-3.0)}})
        _, before = self.render()
        self.edit(lambda s: s["tracks"]["t"].update(automation=points(-24.0)))
        receipt, after = self.render()
        self.assertEqual(receipt["rendered_tracks"], ["t"])
        self.moved("fx_automation", before, after)

    def test_vst_host_mode_is_in_the_key(self):
        source = self.midi("tune.mid")
        fake = self.root / "fake.vst3"
        fake.write_bytes(b"fixture")
        track = {"id": "v", "kind": "midi", "source": source, "engine": {"type": "vst3", "path": str(fake)}}
        before = self.key(track)
        self.assertNotEqual(before, self.key(track, vst_host_mode="process"))
        self.assertNotEqual(self.key(track, vst_host_mode="process"), self.key(track, vst_host_mode="in_process"))


if __name__ == "__main__":
    unittest.main()
