"""Undo knows who: it takes back the writer's own step and nobody else's, or says why it does not.

Everything runs on real song folders through the helper, as Studio and agents do. The random test judges
each Undo from the files alone: what the step changed goes back, everything else stays, or nothing moves.
"""
import copy
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(os.environ.get("PAWMUSIC_REPO") or Path(__file__).resolve().parents[1])
sys.path[:0] = [str(ROOT / "Tools"), str(ROOT / "integrations/minimax-code/miniapp/node")]
import history  # noqa: E402
import midi_ops  # noqa: E402
import pawmusic_helper as helper  # noqa: E402
import project  # noqa: E402

PERSON = {"kind": "person"}
CODEX = {"kind": "agent", "name": "Codex", "id": "mcp-1"}
CLAUDE = {"kind": "agent", "name": "Claude", "id": "mcp-2"}
TRACKS = ("bass", "keys", "lead")
GONE = "-"


def run(root: Path, by: dict | None, cmd: str, **args):
    if by is not None:
        args["actor"] = by
    return helper.run(cmd, dict(args, engine=str(ROOT), song=str(root)))


def rows(notes: list[tuple]) -> list[dict]:
    return [{"beat": beat, "dur": dur, "pitch": pitch, "vel": vel} for pitch, beat, dur, vel in notes]


def notes_of(root: Path, track: str) -> list[tuple]:
    song = project.load_song(root)
    doc = midi_ops.to_json_dict(root / song["tracks"][track]["source"])
    return [(n["pitch"], n["start_beat"], n["dur_beat"], n["velocity"]) for n in doc["notes"]]


def new_song(root: Path) -> Path:
    project.init_song(root, name="Test Harbor", bars=8)
    for i, tid in enumerate(TRACKS):
        notes = [midi_ops.Note(float(beat), 0.5, 48 + 12 * i, 90) for beat in range(4)]
        midi_ops.write_midi(midi_ops.MidiDocument(960, 120, (4, 4), notes, []), root / f"midi/{tid}.mid")
        project.add_track(root, tid, "midi", f"midi/{tid}.mid", gain_db=-6)
    project.update_track(root, "bass", fx=[{"fx": "Reverb", "room_size": 0.4, "wet_level": 0.2},
                                           {"fx": "Gain", "gain_db": 0.0}], sends={"room": -12.0})
    return root


def files(root: Path) -> dict[str, bytes]:
    return {p.relative_to(root).as_posix(): p.read_bytes()
            for p in [root / "song.json", *sorted((root / "midi").rglob("*.mid"))] if p.is_file()}


def level(root: Path, track: str) -> float:
    return project.load_song(root)["tracks"][track]["gain_db"]


class Folder(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.tmp = Path(temp.name).resolve()
        self.song = new_song(self.tmp / "song")

    def refused(self, by, cmd="undo", **args) -> str:
        before = files(self.song)
        with self.assertRaises(helper.BridgeError) as caught:
            run(self.song, by, cmd, **args)
        self.assertEqual(files(self.song), before, "a refused Undo changed the song")
        return caught.exception.message


class OnlyYourOwn(Folder):
    def test_the_musicians_undo_leaves_the_agents_work(self):
        run(self.song, PERSON, "track_update", track="bass", gain_db=-3)
        run(self.song, CODEX, "midi_ops", track="lead", op="transpose", args={"semitones": 7})
        run(self.song, PERSON, "undo")
        self.assertEqual(level(self.song, "bass"), -6)
        self.assertEqual({n[0] for n in notes_of(self.song, "lead")}, {79})

    def test_an_agents_undo_takes_back_the_agents_step_not_the_musicians(self):
        run(self.song, CODEX, "track_update", track="keys", gain_db=-1)
        run(self.song, PERSON, "midi_write", track="bass", notes=rows(notes_of(self.song, "bass") + [(50, 5.0, 1.0, 80)]))
        run(self.song, CODEX, "undo")
        self.assertEqual(level(self.song, "keys"), -6)
        self.assertEqual(len(notes_of(self.song, "bass")), 5)

    def test_two_agents_are_two_writers(self):
        run(self.song, CODEX, "track_update", track="keys", gain_db=-1)
        run(self.song, CLAUDE, "track_update", track="lead", gain_db=-2)
        run(self.song, {**CODEX, "id": "mcp-9"}, "undo")  # the same agent in a new session
        self.assertEqual((level(self.song, "keys"), level(self.song, "lead")), (-6, -2))

    def test_with_nothing_of_your_own_nothing_moves(self):
        run(self.song, CODEX, "track_update", track="keys", gain_db=-1)
        self.assertIn("Codex", self.refused(PERSON))

    def test_redo_brings_back_your_own_step_after_another_writers(self):
        run(self.song, PERSON, "track_update", track="bass", gain_db=-3)
        run(self.song, PERSON, "undo")
        run(self.song, CODEX, "track_update", track="keys", gain_db=-1)
        run(self.song, PERSON, "redo")
        self.assertEqual((level(self.song, "bass"), level(self.song, "keys")), (-3, -1))
        run(self.song, PERSON, "undo")
        self.assertEqual((level(self.song, "bass"), level(self.song, "keys")), (-6, -1))


class Refusals(Folder):
    def test_the_same_thing_changed_since_refuses_and_says_who(self):
        run(self.song, PERSON, "track_update", track="bass", gain_db=-3)
        run(self.song, CODEX, "track_update", track="bass", gain_db=-9)
        message = self.refused(PERSON)
        self.assertIn("Codex changed the level of bass", message)
        self.assertIn("set the level yourself", message)
        self.assertEqual(level(self.song, "bass"), -9)

    def test_only_your_change_is_taken_out_of_a_shared_part(self):
        chain = project.load_song(self.song)["tracks"]["bass"]["fx"]
        mine = [dict(chain[0], room_size=0.9), chain[1]]
        run(self.song, PERSON, "track_fx", track="bass", fx=mine)
        run(self.song, CODEX, "track_fx", track="bass", fx=[mine[0], dict(mine[1], gain_db=-4)])
        run(self.song, PERSON, "undo")
        now = project.load_song(self.song)["tracks"]["bass"]["fx"]
        self.assertEqual((now[0]["room_size"], now[1]["gain_db"]), (0.4, -4))

    def test_other_notes_of_the_same_track_stay(self):
        before = notes_of(self.song, "bass")
        run(self.song, PERSON, "midi_write", track="bass", notes=rows(before + [(50, 5.0, 1.0, 80)]))
        run(self.song, CODEX, "midi_write", track="bass", notes=rows(notes_of(self.song, "bass") + [(52, 7.0, 1.0, 70)]))
        run(self.song, PERSON, "undo")
        self.assertEqual(sorted(notes_of(self.song, "bass")), sorted(before + [(52, 7.0, 1.0, 70)]))

    def test_the_same_note_changed_since_refuses(self):
        before = notes_of(self.song, "bass")
        run(self.song, PERSON, "midi_write", track="bass", notes=rows(before + [(50, 5.0, 1.0, 80)]))
        run(self.song, CODEX, "midi_write", track="bass", notes=rows(before + [(50, 5.0, 2.0, 80)]))
        self.assertIn("the notes of bass", self.refused(PERSON))

    def test_a_track_someone_else_worked_on_is_not_removed_by_undoing_its_adding(self):
        run(self.song, CODEX, "track_add", track="pad")
        run(self.song, PERSON, "midi_write", track="pad", notes=rows([(60, 0.0, 1.0, 90)]))
        self.refused(CODEX)
        self.assertIn("pad", project.load_song(self.song)["tracks"])

    def test_a_file_another_track_now_plays_is_not_removed_by_undoing_its_adding(self):
        run(self.song, CODEX, "track_add", track="pad")
        with history.acting(PERSON):
            project.add_track(self.song, "double", "midi", "midi/pad.mid")
        self.refused(CODEX)
        self.assertTrue((self.song / "midi/pad.mid").is_file())

    def test_a_locked_track_is_not_changed_by_an_undo(self):
        run(self.song, PERSON, "track_update", track="bass", gain_db=-3)
        run(self.song, CODEX, "track_lock", track="bass", locked=True)
        self.assertIn("locked", self.refused(PERSON))

    def test_a_send_to_a_removed_return_refuses(self):
        run(self.song, CODEX, "track_sends", track="bass", sends={"room": -12.0, "hall": -6.0})
        run(self.song, CODEX, "track_sends", track="bass", sends={"room": -12.0})
        room = project.load_song(self.song)["returns"]
        run(self.song, PERSON, "song_returns", returns={"hall": None})
        self.assertIn("hall", room)
        self.refused(CODEX)

    def test_an_effect_whose_neighbour_is_gone_is_not_guessed_back(self):
        chain = project.load_song(self.song)["tracks"]["bass"]["fx"]
        delay = {"fx": "Delay", "delay_seconds": 0.25}
        run(self.song, PERSON, "track_fx", track="bass", fx=[chain[0], chain[1], delay])
        run(self.song, PERSON, "track_fx", track="bass", fx=[chain[0], chain[1]])
        run(self.song, CODEX, "track_fx", track="bass", fx=[chain[0]])
        self.refused(PERSON)


class AnyStep(Folder):
    def steps(self):
        return run(self.song, PERSON, "history")["steps"]

    def test_one_step_is_taken_back_and_ctrl_z_returns_it(self):
        made = run(self.song, CODEX, "track_update", track="keys", gain_db=-1)["steps"]
        run(self.song, PERSON, "track_update", track="bass", gain_db=-3)
        run(self.song, PERSON, "take_back", steps=made)
        self.assertEqual((level(self.song, "keys"), level(self.song, "bass")), (-6, -3))
        self.assertFalse(next(s for s in self.steps() if s["n"] == made[0])["stands"])
        run(self.song, PERSON, "undo")
        self.assertEqual((level(self.song, "keys"), level(self.song, "bass")), (-1, -3))
        self.assertTrue(next(s for s in self.steps() if s["n"] == made[0])["stands"])

    def test_everything_an_agent_did_since_a_time_goes_together(self):
        run(self.song, CODEX, "track_update", track="keys", gain_db=-1)
        since = self.steps()[-1]["at"]
        import time

        time.sleep(0.01)
        run(self.song, CODEX, "track_update", track="keys", gain_db=-2)
        run(self.song, PERSON, "track_update", track="bass", gain_db=-3)
        run(self.song, CODEX, "midi_ops", track="lead", op="transpose", args={"semitones": 7})
        later = self.steps()
        cut = next(s["at"] for s in later if s["by"].get("name") == "Codex" and s["at"] > since)
        run(self.song, PERSON, "take_back", since=cut, writer_name="Codex")
        self.assertEqual((level(self.song, "keys"), level(self.song, "bass")), (-1, -3))
        self.assertEqual({n[0] for n in notes_of(self.song, "lead")}, {72})

    def test_all_or_nothing(self):
        first = run(self.song, CODEX, "track_update", track="keys", gain_db=-1)["steps"]
        second = run(self.song, CODEX, "track_update", track="lead", gain_db=-2)["steps"]
        run(self.song, PERSON, "track_update", track="keys", gain_db=-9)
        self.assertIn("keys", self.refused(PERSON, "take_back", steps=first + second))
        self.assertEqual(level(self.song, "lead"), -2)


class Versions(Folder):
    def test_undo_survives_a_restore_and_takes_it_back(self):
        import soundfile as sf

        stem = self.song / "stems/take.wav"
        stem.parent.mkdir(exist_ok=True)
        sf.write(stem, [0.1] * 4800, 48000, subtype="FLOAT")
        project.add_track(self.song, "voice", "stem", "stems/take.wav")
        first = project.snapshot(self.song, "first")
        old_take = stem.read_bytes()
        run(self.song, PERSON, "track_update", track="bass", gain_db=-3)
        sf.write(stem, [0.5] * 4800, 48000, subtype="FLOAT")
        project.snapshot(self.song, "second")
        new_take, second = stem.read_bytes(), files(self.song)
        run(self.song, PERSON, "restore_snapshot", ref=first)
        self.assertEqual((stem.read_bytes(), level(self.song, "bass")), (old_take, -6))
        run(self.song, PERSON, "undo")
        self.assertEqual((stem.read_bytes(), files(self.song)), (new_take, second))
        run(self.song, PERSON, "undo")  # what was done before the restore is still there to undo
        self.assertEqual(level(self.song, "bass"), -6)

    def two_takes(self):
        import soundfile as sf

        stem = self.song / "stems/take.wav"
        stem.parent.mkdir(exist_ok=True)
        sf.write(stem, [0.1] * 4800, 48000, subtype="FLOAT")
        project.add_track(self.song, "voice", "stem", "stems/take.wav")
        first = project.snapshot(self.song, "first")
        old_take = stem.read_bytes()
        sf.write(stem, [0.5] * 4800, 48000, subtype="FLOAT")
        project.snapshot(self.song, "second")
        return stem, first, old_take, stem.read_bytes()

    def test_redo_after_undoing_a_restore_brings_the_old_recording_again(self):
        stem, first, old_take, new_take = self.two_takes()
        run(self.song, PERSON, "restore_snapshot", ref=first)
        for _ in range(2):
            run(self.song, PERSON, "undo")
            self.assertEqual(stem.read_bytes(), new_take)
            run(self.song, PERSON, "redo")
            self.assertEqual(stem.read_bytes(), old_take)

    def test_a_locked_recording_is_not_replaced_by_an_undo(self):
        stem, first, old_take, _new = self.two_takes()
        run(self.song, PERSON, "restore_snapshot", ref=first)
        run(self.song, CODEX, "track_lock", track="voice", locked=True)
        self.assertIn("locked", self.refused(PERSON))
        self.assertEqual(stem.read_bytes(), old_take)
        self.assertTrue(project.verify_locks(self.song))


def as_before_names(root: Path) -> None:
    """Leave the history as pawmusic kept it before steps had names."""
    shutil.rmtree(root / ".pawmusic/history")
    path = root / ".paw_cache/undo/journal.json"
    journal = json.loads(path.read_text(encoding="utf-8"))
    states = [{k: v for k, v in state.items() if k != "step"} for state in journal["states"]]
    path.write_text(json.dumps({"version": 1, "index": journal["index"], "states": states}, indent=2) + "\n",
                    encoding="utf-8")


class Machines(Folder):
    """A machine is several tools and one record beside the chain."""

    def edit(self, by, *ops, target="track:lead"):
        base = run(self.song, None, "tools_describe", target=target)["channels"][target]["base"]
        run(self.song, by, "tools_edit", target=target, ops=list(ops), base=base)
        return project.step_list(self.song)["last"]

    def lead(self) -> tuple[list[str], int]:
        track = project.load_song(self.song)["tracks"]["lead"]
        return [stage["fx"] for stage in track.get("fx") or []], len(track.get("machines") or [])

    def test_the_agents_machine_goes_with_its_tools_and_a_later_eq_stays(self):
        added = self.edit(CODEX, {"op": "machine", "machine": "vibrance"})
        four, _ = self.lead()
        self.assertEqual(len(four), 4)
        self.edit(PERSON, {"op": "add", "tool": "paw:comp"})
        run(self.song, PERSON, "take_back", steps=[added])
        self.assertEqual(self.lead(), (["paw:comp"], 0))
        run(self.song, PERSON, "undo")
        self.assertEqual((sorted(self.lead()[0]), self.lead()[1]), (sorted([*four, "paw:comp"]), 1))

    def test_an_eq_put_on_first_stays_when_the_later_machine_is_taken_back(self):
        self.edit(PERSON, {"op": "add", "tool": "paw:comp"})
        self.edit(CODEX, {"op": "machine", "machine": "vibrance"})
        run(self.song, CODEX, "undo")
        self.assertEqual(self.lead(), (["paw:comp"], 0))
        run(self.song, CODEX, "redo")
        self.assertEqual((len(self.lead()[0]), self.lead()[1]), (5, 1))
        run(self.song, PERSON, "undo")
        self.assertEqual((len(self.lead()[0]), self.lead()[1]), (4, 1))
        self.assertNotIn("paw:comp", self.lead()[0])

    def test_the_first_of_two_machines_is_taken_back_and_the_second_stays(self):
        first = self.edit(CODEX, {"op": "machine", "machine": "vibrance"})
        self.edit(PERSON, {"op": "machine", "machine": "vibrance", "id": "mine"})
        run(self.song, CODEX, "take_back", steps=[first])
        self.assertEqual((len(self.lead()[0]), self.lead()[1]), (4, 1))


class CurrentSound(Folder):
    """A song made before the current sound moves to it in one step."""

    def setUp(self):
        super().setUp()
        data = project.load_song(self.song)
        data["sound"] = 1
        project.save_song(self.song, data)
        self.edit(PERSON, {"op": "add", "tool": "paw:eq"})

    def edit(self, by, *ops, target="track:lead"):
        args = {"ops": list(ops)}
        if target:
            read = run(self.song, None, "tools_describe", target=target)["channels"][target]
            args.update(target=target, base=read["base"])
        else:
            args.update(base=run(self.song, None, "tools_describe")["base"])
        run(self.song, by, "tools_edit", **args)
        return project.step_list(self.song)["last"]

    def sounds(self) -> dict:
        song = project.load_song(self.song)
        return {(tid, stage["fx"]): project.sound_of(song, stage) for tid, track in song["tracks"].items()
                for stage in track.get("fx") or [] if stage["fx"].startswith("paw:")}

    def test_the_move_is_taken_back_and_what_was_done_since_still_sounds_the_same(self):
        newest = project.SOUND_REVISION
        moved = self.edit(CODEX, {"op": "sound"}, target=None)
        run(self.song, PERSON, "track_update", track="bass", gain_db=-3.0)
        self.edit(PERSON, {"op": "add", "tool": "paw:width"}, target="track:keys")
        eq = project.load_song(self.song)["tracks"]["lead"]["fx"][0]["id"]
        run(self.song, PERSON, "take_back", steps=[moved])
        self.assertEqual(project.load_song(self.song).get("sound", 1), 1)
        self.assertEqual(level(self.song, "bass"), -3.0)
        self.assertEqual(self.sounds(), {("lead", "paw:eq"): newest, ("keys", "paw:width"): newest})
        self.assertEqual(project.load_song(self.song)["tracks"]["lead"]["fx"][0]["id"], eq)
        run(self.song, PERSON, "undo")
        self.assertEqual(project.load_song(self.song)["sound"], newest)
        self.assertEqual(set(self.sounds().values()), {newest})

    def test_an_instrument_chosen_since_keeps_its_sound_when_the_move_is_taken_back(self):
        moved = self.edit(CODEX, {"op": "sound"}, target=None)
        run(self.song, PERSON, "track_engine", track="keys", type="synth", name="saw")
        run(self.song, PERSON, "track_add", track="solo", synth="square")
        run(self.song, PERSON, "track_engine", track="lead", type="synth", name="pad")
        run(self.song, PERSON, "undo")
        run(self.song, PERSON, "take_back", steps=[moved])
        song = project.load_song(self.song)
        current = {name: project.current_instrument(song, track["engine"]) for name, track in song["tracks"].items()}
        self.assertEqual(current, {"bass": False, "keys": True, "lead": False, "solo": True})

    def test_a_ceiling_set_since_refuses_and_says_why(self):
        moved = self.edit(CODEX, {"op": "sound"}, target=None)
        song = project.load_song(self.song)
        song["master"].update(mix="core", limiter="true_peak", ceiling_db=-2.5)
        with history.acting(PERSON):
            project.save_song(self.song, song)
        message = self.refused(PERSON, "take_back", steps=[moved])
        self.assertIn("ceiling", message)


class OlderHistory(Folder):
    def test_an_older_history_still_undoes_and_redoes_byte_for_byte(self):
        was = [files(self.song)]
        for gain in (-1, -2, -3):
            run(self.song, PERSON, "track_update", track="bass", gain_db=gain)
            was.append(files(self.song))
        as_before_names(self.song)
        for expected in was[-2::-1]:
            run(self.song, PERSON, "undo")
            self.assertEqual(files(self.song), expected)
        for expected in was[1:]:
            run(self.song, PERSON, "redo")
            self.assertEqual(files(self.song), expected)

    def test_an_older_history_with_an_undo_pending_keeps_its_redo(self):
        run(self.song, PERSON, "track_update", track="bass", gain_db=-1)
        now = files(self.song)
        path = self.song / ".paw_cache/undo/journal.json"
        run(self.song, PERSON, "track_update", track="bass", gain_db=-2)
        later = files(self.song)
        journal = json.loads(path.read_text(encoding="utf-8"))
        as_before_names(self.song)
        older = json.loads(path.read_text(encoding="utf-8"))
        older["index"] = journal["index"] - 1
        path.write_text(json.dumps(older, indent=2) + "\n", encoding="utf-8")
        (self.song / "song.json").write_bytes(now["song.json"])
        run(self.song, PERSON, "redo")
        self.assertEqual(files(self.song), later)

    def test_a_change_from_outside_is_its_own_step_that_undo_leaves_alone(self):
        run(self.song, PERSON, "track_update", track="bass", gain_db=-3)
        found = lambda: [s for s in run(self.song, PERSON, "history")["steps"] if s["by"]["kind"] == "outside"]
        known = len(found())  # the setup wrote note files itself
        song = json.loads((self.song / "song.json").read_text(encoding="utf-8"))
        song["tracks"]["keys"]["gain_db"] = -20.0
        (self.song / "song.json").write_text(json.dumps(song, indent=2) + "\n", encoding="utf-8")
        run(self.song, PERSON, "undo")
        self.assertEqual((level(self.song, "bass"), level(self.song, "keys")), (-6, -20))
        outside = found()
        self.assertEqual(len(outside), known + 1)
        run(self.song, PERSON, "take_back", steps=[outside[-1]["n"]])
        self.assertEqual(level(self.song, "keys"), -6)

    def test_a_cut_off_line_costs_only_itself(self):
        run(self.song, PERSON, "track_update", track="bass", gain_db=-3)
        log = self.song / ".pawmusic/history/steps.jsonl"
        with log.open("ab") as file:
            file.write(b'{"n": 99, "kind": "ed')
        run(self.song, PERSON, "track_update", track="keys", gain_db=-1)
        run(self.song, PERSON, "undo")
        run(self.song, PERSON, "undo")
        self.assertEqual((level(self.song, "bass"), level(self.song, "keys")), (-6, -6))


class Disk(Folder):
    def test_the_log_is_small_and_old_whole_songs_do_not_pile_up(self):
        blobs = self.song / ".paw_cache/undo/blobs"
        log = self.song / ".pawmusic/history/steps.jsonl"
        start = log.stat().st_size
        for i in range(130):
            project.update_track(self.song, "bass", gain_db=-20 + i / 100)
        self.assertLess((log.stat().st_size - start) / 130, 700)
        self.assertLess(len(list(blobs.iterdir())), 130)
        for _ in range(125):  # further back than the undo index of whole songs reaches
            run(self.song, None, "undo")
        self.assertAlmostEqual(level(self.song, "bass"), -20 + 4 / 100)


# ---- two writers at random --------------------------------------------------


def cells(root: Path) -> dict[tuple, str]:
    """Everything a listener or a screen gets, one value per thing that can be changed."""
    song = json.loads((root / "song.json").read_text(encoding="utf-8"))
    out: dict[tuple, object] = {}
    for key, value in song.items():
        if key not in ("tracks", "returns", "master", "schema_version"):
            out[("song", key)] = value
    for bus, value in (song.get("returns") or {}).items():
        out[("return", bus)] = value
    for key, value in (song.get("master") or {}).items():
        out[("master", key)] = value
    for tid, track in song["tracks"].items():
        out[("track", tid)] = True
        for key, value in track.items():
            if key == "fx":
                out[("track", tid, "order")] = [stage["fx"] for stage in value]
                for stage in value:
                    for name, setting in stage.items():
                        out[("track", tid, "fx", stage["fx"], name)] = setting
            elif key == "sends":
                for bus, send in value.items():
                    out[("track", tid, "send", bus)] = send
            else:
                out[("track", tid, key)] = value
        doc = midi_ops.to_json_dict(root / track["source"])
        for note in doc["notes"]:
            out[("track", tid, "note", note["pitch"], note["start_beat"])] = (note["dur_beat"], note["velocity"])
    return {key: json.dumps(value, sort_keys=True) for key, value in out.items()}


def change(root: Path, by: dict, rng: random.Random, v: int):
    song = project.load_song(root)
    tracks = list(song["tracks"])
    tid = "bass" if "bass" in tracks and rng.random() < 0.5 else rng.choice(tracks)  # both on one track often
    track = song["tracks"][tid]
    kind = rng.choice(["gain", "gain", "pan", "mute", "send", "fx_set", "fx_set", "fx_add", "fx_del",
                       "note", "note", "note_del", "bpm", "master", "add", "remove"])
    chain = track.get("fx") or []
    if kind == "gain":
        run(root, by, "track_update", track=tid, gain_db=round(-30 + v / 10, 2))
    elif kind == "pan":
        run(root, by, "track_update", track=tid, pan=round(v / 1000, 3))
    elif kind == "mute":
        run(root, by, "track_update", track=tid, mute=not track["mute"])
    elif kind == "send":
        sends = dict(track.get("sends") or {})
        bus = rng.choice(["room", "hall"])
        if bus in sends and rng.random() < 0.4:
            del sends[bus]
        else:
            sends[bus] = round(-40 + v / 10, 2)
        run(root, by, "track_sends", track=tid, sends=sends)
    elif kind == "fx_set" and chain:
        new = copy.deepcopy(chain)
        stage = rng.choice(new)
        name = "gain_db" if stage["fx"] == "Gain" else "feedback" if stage["fx"] == "Delay" else rng.choice(["room_size", "wet_level"])
        stage[name] = round(v / 1000, 3)
        run(root, by, "track_fx", track=tid, fx=new)
    elif kind == "fx_add":
        missing = [name for name in ("Reverb", "Gain", "Delay") if name not in [s["fx"] for s in chain]]
        if not missing:
            return False
        run(root, by, "track_fx", track=tid, fx=[*chain, {"fx": rng.choice(missing)}])
    elif kind == "fx_del" and chain:
        gone = rng.randrange(len(chain))
        run(root, by, "track_fx", track=tid, fx=[s for i, s in enumerate(chain) if i != gone])
    elif kind == "note":
        notes = notes_of(root, tid)
        beat = float(rng.randrange(6))
        same = [n for n in notes if n[1] == beat]
        pitch = same[0][0] if same else rng.choice([60, 62, 64])
        notes = [n for n in notes if (n[0], n[1]) != (pitch, beat)] + [(pitch, beat, 0.5, 1 + v % 120)]
        run(root, by, "midi_write", track=tid, notes=rows(notes))
    elif kind == "note_del":
        notes = notes_of(root, tid)
        if len(notes) < 2:
            return False
        notes.pop(rng.randrange(len(notes)))
        run(root, by, "midi_write", track=tid, notes=rows(notes))
    elif kind == "bpm":
        run(root, by, "song_set", bpm=60 + v % 100 + rng.randrange(3) / 4)
    elif kind == "master":
        run(root, by, "song_master", master={"gain_db": round(-10 + v / 100, 2)})
    elif kind == "add":
        run(root, by, "track_add", track=f"x{v}")
    elif kind == "remove" and len(tracks) > 2 and rng.random() < 0.5:
        run(root, by, "track_remove", track=tid)
    else:
        return False
    return True


def judge(step: tuple, now: dict, got: dict) -> str | None:
    """The one result a take-back of this step may have, or why there must be none."""
    before, after = step
    expected = dict(now)
    for key in {*before, *after}:
        was, became = before.get(key, GONE), after.get(key, GONE)
        if was == became:
            continue
        here = now.get(key, GONE)
        if here == became:
            expected.pop(key, None) if was == GONE else expected.__setitem__(key, was)
        elif here != was and key[-1:] != ("order",) and key[:1] != ("track",):
            return f"{key} was changed since"
        elif here != was and key[-1:] != ("order",):
            return f"{key} was changed since"
    # The order of a chain may hold others' effects too; it is judged by which effects are there.
    for key in [k for k in expected if k[-1:] == ("order",)]:
        expected.pop(key)
    got = {k: v for k, v in got.items() if k[-1:] != ("order",)}
    if got != expected:
        wrong = sorted({k for k in {*got, *expected} if got.get(k) != expected.get(k)}, key=str)
        return f"differs in {wrong[:4]}"
    return None


def owner_of(key: tuple) -> tuple:
    return key[:2] if key[0] == "track" else key


def two_writers(root: Path, seed: int, length: int, stats: dict) -> None:
    rng = random.Random(seed)
    undo: dict[str, list] = {"person": [], "agent": []}
    redo: dict[str, list] = {"person": [], "agent": []}
    for v in range(1, length + 1):
        by = rng.choice([PERSON, CODEX])
        name = by["kind"]
        roll = rng.random()
        now, raw = cells(root), files(root)
        if roll < 0.3 and undo[name] or roll < 0.38 and redo[name]:
            back = not (roll >= 0.3 or not undo[name])
            stack, other = (undo, redo) if back else (redo, undo)
            step = stack[name][-1]
            try:
                run(root, by, "undo" if back else "redo")
            except helper.BridgeError as refused:
                stats["refused"] += 1
                assert files(root) == raw, (seed, v, "a refused take-back changed the song")
                before, after = step
                touched = {owner_of(k) for k in {*before, *after} if before.get(k) != after.get(k)}
                if not any(now.get(k) != after.get(k) for k in {*now, *after} if owner_of(k) in touched):
                    stats["needless"].append((seed, v, refused.code, refused.message))
                continue
            stats["done"] += 1
            stack[name].pop()
            got = cells(root)
            problem = judge(step, now, got)
            if problem:
                stats["wrong"].append((seed, v, "undo" if back else "redo", problem))
                return
            other[name].append((now, got))
            continue
        try:
            if not change(root, by, rng, v):
                continue
        except helper.BridgeError:
            continue
        after = cells(root)
        if after != now:
            undo[name].append((now, after))
            redo[name].clear()


class RandomTwoWriters(unittest.TestCase):
    SEEDS = int(os.environ.get("PAWMUSIC_HISTORY_SEEDS", "40"))

    def play(self) -> dict:
        stats = {"done": 0, "refused": 0, "wrong": [], "needless": []}
        with tempfile.TemporaryDirectory() as tmp:
            start = new_song(Path(tmp) / "start")
            for seed in range(self.SEEDS):
                root = Path(tmp) / f"s{seed}"
                shutil.copytree(start, root)
                two_writers(root, seed, 30, stats)
                shutil.rmtree(root)
        return stats

    def test_every_undo_is_exactly_the_writers_step_or_nothing(self):
        stats = self.play()
        print(f"\n{stats['done']} take-backs done, {stats['refused']} refused", file=sys.stderr)
        self.assertEqual(stats["wrong"][:3], [])
        self.assertEqual(stats["needless"][:3], [])
        self.assertGreater(stats["done"], self.SEEDS * 3)

    def test_the_random_test_sees_a_planted_fault(self):
        history = helper._engine(str(ROOT))[0].history
        real, real_fx = history._merge, history._merge_fx

        def blind(merge):
            def merged(key, after, before, now):
                try:
                    return merge(key, after, before, now)
                except history.Conflict:
                    return copy.deepcopy(before)  # the fault: overwrite what somebody else did

            return merged

        with patch.object(history, "_merge", blind(real)), patch.object(history, "_merge_fx", blind(real_fx)):
            stats = self.play()
        self.assertTrue(stats["wrong"], "the fault went unnoticed")


# ---- killed in the middle ----------------------------------------------------


def shared_song(root: Path) -> None:
    """Two writers have worked, so the musician's Undo has to merge."""
    new_song(root)
    run(root, PERSON, "midi_write", track="bass", notes=rows(notes_of(root, "bass") + [(50, 5.0, 1.0, 80)]))
    run(root, PERSON, "track_update", track="bass", gain_db=-3)
    run(root, CODEX, "midi_write", track="bass", notes=rows(notes_of(root, "bass") + [(52, 7.0, 1.0, 70)]))
    run(root, CODEX, "track_update", track="keys", gain_db=-1)


KILLED = {
    "edit": lambda root: run(root, PERSON, "midi_write", track="lead", notes=rows([(70, 0.0, 1.0, 90)])),
    "fader": lambda root: run(root, PERSON, "track_update", track="lead", gain_db=-12),
    "undo": lambda root: run(root, PERSON, "undo"),
    "merged undo": lambda root: run(root, PERSON, "take_back", steps=[
        s["n"] for s in run(root, PERSON, "history")["steps"] if s["by"]["kind"] == "person"][-2:]),
}


def stop_at(root: Path, name: str, step: int) -> None:
    """Run one change and end the process at its step-th write inside the song."""
    real_replace, real_fsync = os.replace, os.fsync
    seen = [0]

    def due():
        seen[0] += 1
        if seen[0] == step:
            os._exit(9)

    def replace(source, target, *args, **kwargs):
        if Path(os.path.abspath(target)).is_relative_to(root):
            due()
        return real_replace(source, target, *args, **kwargs)

    def fsync(fd):
        due()
        return real_fsync(fd)

    with patch.object(os, "replace", replace), patch.object(os, "fsync", fsync):
        KILLED[name](root)


class Killed(unittest.TestCase):
    """After a kill at any write, the song is old or new, and the history agrees with it."""

    def test_at_every_write_of_an_edit_and_of_an_undo(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp).resolve()
            shared_song(tmp / "ready")
            for name in KILLED:
                done = tmp / f"done-{name}"
                shutil.copytree(tmp / "ready", done)
                KILLED[name](done)
                old, new = cells(tmp / "ready"), cells(done)
                self.assertNotEqual(old, new, name)
                for step in range(1, 80):
                    root = tmp / f"{name}-{step}"
                    shutil.copytree(tmp / "ready", root)
                    code = subprocess.run([sys.executable, "-B", __file__, "--stop", str(root), name, str(step)],
                                          capture_output=True, text=True, timeout=120,
                                          env=dict(os.environ, PAWMUSIC_REPO=str(ROOT))).returncode
                    project.load_song(root)  # the next open
                    now = cells(root)
                    with self.subTest(change=name, step=step):
                        self.assertIn(now, (old, new), "a mix of the old and the new song")
                        self.follows_up(root, name, now == new, old, new)
                    shutil.rmtree(root)
                    if code == 0:
                        break
                else:
                    self.fail(f"{name} never completed")

    def follows_up(self, root: Path, name: str, happened: bool, old: dict, new: dict) -> None:
        """The musician's next Undo takes back their own newest change and leaves the agent's."""
        was_agents = [("track", "keys", "gain_db")]
        run(root, PERSON, "undo") if name != "undo" or not happened else run(root, PERSON, "redo")
        now = cells(root)
        for key in was_agents:
            self.assertEqual(now[key], old[key], (name, happened, "the agent's change went"))
        self.assertIn(("track", "bass", "note", 52, 7.0), now, (name, happened, "the agent's note went"))
        if name in ("edit", "fader"):
            if happened:
                self.assertEqual(now, old, (name, "Undo did not take back the edit that was saved"))
            else:
                self.assertEqual(now[("track", "bass", "gain_db")], "-6.0")


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--stop":
        stop_at(Path(sys.argv[2]), sys.argv[3], int(sys.argv[4]))
    else:
        unittest.main()
