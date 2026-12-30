"""Built-in pluck tuning: untagged tracks keep their sound, new pluck tracks are in tune."""
import json
import math
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "Tools"), str(ROOT / "integrations/minimax-code/miniapp/node")]
import daw
import midi_ops
import pawmusic_helper as helper
import project
import remote
import versions

RATES = (44100, 48000, 88200, 96000, 176400, 192000)
PLUCK = {"type": "synth", "name": "pluck", "preset": None, "params": {}}


def untuned_reference(freq, n_samples, vel_norm, rng, rate):
    """The loop every existing song was made with. Frozen on purpose."""
    period = max(2, int(round(rate / max(20.0, freq))))
    buf = rng.uniform(-1.0, 1.0, period).astype(np.float32)
    buf -= float(np.mean(buf))
    out = np.zeros(n_samples, dtype=np.float32)
    damp = 0.9965 - 0.0025 * min(1.0, freq / 900.0)
    idx = 0
    prev = 0.0
    for i in range(n_samples):
        cur = float(buf[idx])
        out[i] = cur
        nxt = damp * 0.5 * (cur + prev)
        prev = cur
        buf[idx] = nxt
        idx = (idx + 1) % period
    right = np.roll(out, min(24, max(2, period // 8)))
    right[: min(24, max(2, period // 8))] = 0.0
    return np.stack([out, right], axis=1) * (0.45 * vel_norm)


def pluck(pitch, rate, params, beats=2.0):
    doc = midi_ops.MidiDocument(480, 120, (4, 4), [midi_ops.Note(0.0, beats, pitch, 96)], [])
    with patch.object(daw, "S", rate):
        return daw.render_builtin_synth(doc, 120, int((beats * 0.5 + 0.14) * rate), synth_name="pluck", params=params)


def frequency(x, rate, start, end, near):
    seg = np.asarray(x[int(start * rate):int(end * rate)], dtype=np.float64)
    seg = seg * np.hanning(len(seg))
    nfft = 1 << math.ceil(math.log2(len(seg) * 4))
    spec = np.abs(np.fft.rfft(seg, nfft))
    step = rate / nfft
    low, high = near * 2 ** (-100 / 1200), near * 2 ** (100 / 1200)
    first, last = max(1, int(low / step)), min(len(spec) - 1, math.ceil(high / step))
    peak = first + int(np.argmax(spec[first:last + 1]))
    low, high = max(low, (peak - 2) * step), min(high, (peak + 2) * step)
    phase = -2j * np.pi * np.arange(len(seg)) / rate
    ratio = (math.sqrt(5) - 1) / 2
    for _ in range(40):
        a, b = high - ratio * (high - low), low + ratio * (high - low)
        if abs(np.dot(seg, np.exp(phase * a))) > abs(np.dot(seg, np.exp(phase * b))):
            high = b
        else:
            low = a
    return (low + high) / 2


class Loop(unittest.TestCase):
    def test_untagged_and_original_are_bit_identical_to_the_old_loop(self):
        for rate in (44100, 48000, 96000):
            for pitch in (24, 48, 60, 76, 96, 120):
                vel = (96 / 127) ** 1.35
                old = untuned_reference(daw._midi_hz(pitch), int(1.14 * rate), vel,
                                        np.random.default_rng(1337), rate)
                for params in ({}, None, {"tuning": "original"}):
                    with patch.object(daw, "S", rate):
                        new = daw._karplus_strong(daw._midi_hz(pitch), len(old), vel, np.random.default_rng(1337))
                    np.testing.assert_array_equal(new, old)
                    out = pluck(pitch, rate, params)
                    envelope = out[:, 0][int(0.01 * rate):int(0.9 * rate)]
                    np.testing.assert_array_equal(envelope, old[:, 0][int(0.01 * rate):int(0.9 * rate)].astype(np.float32))

    def test_tuned_notes_are_within_one_cent(self):
        worst = {}
        for rate in (44100, 48000, 96000):
            for pitch in range(36, 97):
                want = daw._midi_hz(pitch)
                left = pluck(pitch, rate, {"tuning": "tuned"})[:, 0]
                for start, end in ((0.005, 0.205), (0.5, 0.9)):
                    cents = abs(1200 * math.log2(frequency(left, rate, start, end, want) / want))
                    if cents > worst.get(rate, (0, 0))[0]:
                        worst[rate] = (cents, pitch)
        self.assertTrue(all(cents < 1.0 for cents, _ in worst.values()), worst)

    def test_every_tuned_note_is_finite_and_decays(self):
        bad = []
        for rate in RATES:
            for pitch in range(128):
                out = pluck(pitch, rate, {"tuning": "tuned"}, beats=1.0)[:, 0]
                early = np.sqrt(np.mean(out[int(0.05 * rate):int(0.15 * rate)].astype(np.float64) ** 2))
                late = np.sqrt(np.mean(out[int(0.35 * rate):int(0.45 * rate)].astype(np.float64) ** 2))
                if not (np.isfinite(out).all() and np.abs(out).max() < 1.0 and late < early):
                    bad.append((rate, pitch, float(early), float(late)))
        self.assertEqual(bad, [])


class Worker:
    def upload_file(self, path):
        return {"upload_id": "stub"}

    def run_job(self, **kw):
        return {"artifacts": [{"artifact_id": "test"}], "engine": "stub", "license": "stub",
                "commercial_ok": True, "job_id": "test"}

    def download_artifact(self, key, path):
        midi_ops.write_midi(midi_ops.MidiDocument(480, 120, (4, 4), [midi_ops.Note(0, 1, 64, 90)], []), path)
        return {"sha256": project.file_sha256(path)}


class Song(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "song"
        project.init_song(self.root, bars=1)
        song = project.load_song(self.root)
        song["master"].update(ceiling_db=None, tail_pad_s=0)
        project.save_song(self.root, song)
        self.args = dict(engine=str(ROOT), song=str(self.root))

    def midi(self, name, pitch=76):
        midi_ops.write_midi(midi_ops.MidiDocument(480, 120, (4, 4), [
            midi_ops.Note(0, 1, pitch, 96), midi_ops.Note(2, 1, 43, 96)], []), self.root / f"midi/{name}.mid")
        return f"midi/{name}.mid"

    def old_track(self, name="keys", engine=PLUCK):
        """A track as an existing song holds it: written without going through the tuning rule."""
        rel = self.midi(name)
        project.add_track(self.root, name, "midi", rel, engine={"type": "synth", "name": "sine", "preset": None, "params": {}})
        song = project.load_song(self.root)
        if engine is None:
            del song["tracks"][name]["engine"]
        else:
            song["tracks"][name]["engine"] = json.loads(json.dumps(engine))
        project.save_song(self.root, song)
        return name

    def engine(self, name):
        return project.load_song(self.root)["tracks"][name].get("engine")

    def tuning(self, name):
        return ((self.engine(name) or {}).get("params") or {}).get("tuning")


class NewTracks(Song):
    def test_project_api(self):
        project.add_track(self.root, "default", "midi", self.midi("default"))
        project.add_track(self.root, "explicit", "midi", self.midi("explicit"), engine=PLUCK)
        project.add_track(self.root, "bare", "midi", self.midi("bare"), engine={"type": "synth"})
        project.add_track(self.root, "kept", "midi", self.midi("kept"),
                          engine={**PLUCK, "params": {"tuning": "original", "seed": 5}})
        project.add_track(self.root, "pad", "midi", self.midi("pad"), engine={**PLUCK, "name": "pad"})
        self.assertEqual([self.tuning(t) for t in ("default", "explicit", "bare", "kept", "pad")],
                         ["tuned", "tuned", "tuned", "original", None])
        self.assertEqual(self.engine("kept")["params"]["seed"], 5)
        with self.assertRaises(ValueError):
            project.add_track(self.root, "bad", "midi", self.midi("bad"), engine={**PLUCK, "params": {"tuning": "x"}})

    def test_command_line(self):
        cli = lambda *words: project.main([words[0], str(self.root), *words[1:]])
        with redirect_stdout(StringIO()):
            cli("add-track", "--id", "a", "--kind", "midi", "--source", self.midi("a"))
            cli("add-track", "--id", "b", "--kind", "midi", "--source", self.midi("b"),
                "--engine-json", json.dumps(PLUCK))
            cli("add-track", "--id", "c", "--kind", "midi", "--source", self.midi("c"), "--synth", "sine")
            cli("update-track", "--id", "c", "--engine-json", json.dumps(PLUCK))
        self.assertEqual([self.tuning(t) for t in "abc"], ["tuned"] * 3)

    def test_studio_and_agent_commands(self):
        helper.cmd_track_add(dict(self.args, track="default"))
        helper.cmd_track_add(dict(self.args, track="named", synth="pluck"))
        for name in ("engine", "update"):
            helper.cmd_track_add(dict(self.args, track=name, synth="kit"))
            self.assertIsNone(self.tuning(name))
        helper.cmd_track_engine(dict(self.args, track="engine", type="synth", name="pluck"))
        helper.cmd_track_update(dict(self.args, track="update", track_engine={"type": "synth", "name": "pluck"}))
        self.assertEqual([self.tuning(t) for t in ("default", "named", "engine", "update")], ["tuned"] * 4)

    def test_worker_midi(self):
        remote.remote_midi_gen(Worker(), self.root, "made", "a line")
        audio = self.root / "takes/hum.wav"
        sf.write(audio, np.zeros(480), 48000)
        remote.remote_transcribe(Worker(), self.root, audio, "heard")
        self.old_track("keys")
        remote.remote_midi_gen(Worker(), self.root, "keys", "a new take")
        self.assertEqual([self.tuning("made"), self.tuning("heard"), self.tuning("keys")], ["tuned", "tuned", None])


class ExistingTracks(Song):
    def test_editing_saving_and_rendering_never_add_the_value(self):
        self.old_track("keys")
        self.old_track("noparams", {"type": "synth", "name": "pluck"})
        self.old_track("noengine", None)
        before = {t: self.engine(t) for t in ("keys", "noparams", "noengine")}
        for name in before:
            project.update_track(self.root, name, gain_db=-3.0)
            helper.cmd_midi_ops(dict(self.args, track=name, op="transpose", args={"semitones": 1}))
        helper.cmd_track_engine(dict(self.args, track="keys", type="synth", name="pluck"))
        helper.cmd_track_update(dict(self.args, track="keys", track_engine={"type": "synth", "name": "pluck"}))
        project.update_track(self.root, "noparams", engine=PLUCK)
        daw.render_song(self.root, tag="old", encode_flac=False)
        project.add_track(self.root, "added", "midi", self.midi("added"))
        self.assertEqual({t: self.tuning(t) for t in before}, dict.fromkeys(before))
        self.assertEqual(self.engine("keys"), before["keys"])
        self.assertIsNone(self.engine("noengine"))
        self.assertEqual(self.tuning("added"), "tuned")

    def test_split_copies_the_source(self):
        for name, engine in (("old", PLUCK), ("bare", None), ("new", {**PLUCK, "params": {"tuning": "tuned"}})):
            self.old_track(name, engine)
            created = helper.cmd_midi_ops(dict(self.args, track=name, op="split"))["created"]
            self.assertTrue(created)
            self.assertEqual([self.tuning(t) for t in created], [self.tuning(name)] * len(created))
        self.assertEqual(self.tuning("new"), "tuned")

    def test_switch_is_explicit_per_track_and_undoable(self):
        self.old_track("keys", {**PLUCK, "params": {"seed": 9}})
        self.old_track("other")
        before = self.engine("keys")
        switch = dict(self.args, track="keys", type="synth", name="pluck")
        result = helper.cmd_track_engine(dict(switch, params={"tuning": "tuned"}))
        self.assertEqual(result["before"], {"engine": before})
        self.assertEqual(self.engine("keys")["params"], {"seed": 9, "tuning": "tuned"})
        self.assertIsNone(self.tuning("other"))
        shown = helper.cmd_song(self.args)["status"]["tracks"]
        self.assertEqual(shown["keys"]["engine"]["params"]["tuning"], "tuned")
        self.assertNotIn("tuning", shown["other"]["engine"]["params"])
        project.undo(self.root)
        self.assertEqual(self.engine("keys"), before)
        project.redo(self.root)
        self.assertEqual(self.tuning("keys"), "tuned")
        helper.cmd_track_engine(dict(switch, params={"tuning": "original"}))
        self.assertEqual(self.tuning("keys"), "original")

    def test_switch_refuses_locks_other_instruments_and_unknown_values(self):
        self.old_track("keys")
        switch = dict(self.args, track="keys", type="synth", name="pluck", params={"tuning": "tuned"})
        for wrong in (dict(switch, params={"tuning": "sharp"}), dict(switch, name="sine")):
            with self.assertRaises(helper.BridgeError):
                helper.cmd_track_engine(wrong)
        project.lock_track(self.root, "keys")
        with self.assertRaises(PermissionError):
            helper.cmd_track_engine(switch)
        self.assertIsNone(self.tuning("keys"))
        project.verify_locks(self.root)

    def test_restored_snapshot_keeps_its_tuning(self):
        self.old_track("keys")
        old = versions.save_tracks(self.root, ["keys"], "old sound")
        helper.cmd_track_engine(dict(self.args, track="keys", type="synth", name="pluck", params={"tuning": "tuned"}))
        new = versions.save_tracks(self.root, ["keys"], "in tune")
        versions.restore_scope(self.root, old["commit"], ["keys"])
        self.assertIsNone(self.tuning("keys"))
        project.remove_track(self.root, "keys")
        versions.restore_scope(self.root, new["commit"], ["keys"])
        self.assertEqual(self.tuning("keys"), "tuned")


class SavedAudio(Song):
    """An engine process that started before the update renders a tuned song with the old
    loop while the source files on disk, and so their fingerprint, are already the new ones.
    The song is one from before the current pluck, which plays in the sound core instead."""

    def setUp(self):
        super().setUp()
        self.old_track(engine={**PLUCK, "params": {"tuning": "tuned"}})
        song = project.load_song(self.root)
        del song["sound"]
        project.save_song(self.root, song)

    def old_engine(self):
        return patch.object(project, "pluck_is_tuned", lambda params: False)

    def stem(self):
        receipt = daw.render_song(self.root, tag="check", encode_flac=False)
        return sf.read(Path(receipt["master_wav"]).parent / "stems/keys.wav", dtype="float32")[0]

    def audio(self, entry):
        return sf.read(versions.audio_path(self.root, entry["audio"]), dtype="float32")[0]

    def test_stem_cache(self):
        with self.old_engine():
            stale = self.stem()
        fresh = self.stem()
        self.assertGreater(np.abs(fresh - stale).max(), 0.01)

    def test_saved_version_and_compare(self):
        commit = project.snapshot(self.root, "tuned")
        with self.old_engine():
            stale = [versions.prepare(self.root, commit), versions.prepare_pane(self.root, "current"),
                     versions.prepare_pane(self.root, commit, ["keys"])]
        fresh = [versions.prepare(self.root, commit), versions.prepare_pane(self.root, "current"),
                 versions.prepare_pane(self.root, commit, ["keys"])]
        for old, new in zip(stale, fresh):
            self.assertNotEqual(old["audio"], new["audio"])
        self.assertEqual(versions.prepare(self.root, commit)["audio"], fresh[0]["audio"])

    def test_compare_gives_each_side_its_own_tuning(self):
        project.update_track(self.root, "keys", engine={**PLUCK, "params": {"tuning": "original"}})
        before = project.snapshot(self.root, "original")
        project.update_track(self.root, "keys", engine={**PLUCK, "params": {"tuning": "tuned"}})
        old = self.audio(versions.prepare_pane(self.root, before))
        new = self.audio(versions.prepare_pane(self.root, "current"))
        self.assertGreater(np.abs(old - new).max(), 0.01)
        np.testing.assert_array_equal(old, self.audio(versions.prepare_pane(self.root, before, fresh=True)))
        np.testing.assert_array_equal(new, self.audio(versions.prepare_pane(self.root, "current", fresh=True)))


if __name__ == "__main__":
    unittest.main()
