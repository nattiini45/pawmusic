"""A saved edit is never lost, half applied or wrongly undone, and no command destroys songs.

Each class covers one way songs could be lost. The interruption tests run a change in its own process and
end it, or refuse its writes, at every step that changes a file, then open the song as the next person would.
"""
import errno
import hashlib
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(os.environ.get("PAWMUSIC_REPO") or Path(__file__).resolve().parents[1])
sys.path[:0] = [str(ROOT / "Tools"), str(ROOT / "integrations/minimax-code/miniapp/node")]
import midi_ops  # noqa: E402
import pawmusic_helper as helper  # noqa: E402
import project  # noqa: E402
import versions  # noqa: E402

TRACKS = ("t0", "t1", "t2")


def write_notes(path: Path, pitch: int) -> None:
    notes = [midi_ops.Note(beat, 0.5, pitch, 90) for beat in range(4)]
    midi_ops.write_midi(midi_ops.MidiDocument(960, 120, (4, 4), notes, []), path)


def new_song(root: Path, pitch: int = 60) -> Path:
    project.init_song(root, name="Test Harbor", bars=2)
    for tid in TRACKS:
        write_notes(root / f"midi/{tid}.mid", pitch)
        project.add_track(root, tid, "midi", f"midi/{tid}.mid", gain_db=-6)
    return root


def heard(root: Path) -> dict[str, bytes]:
    """What a listener would get: song.json and every MIDI file."""
    files = [root / "song.json", *sorted((root / "midi").rglob("*.mid")),
             *sorted((root / "takes").rglob("*.mid")), *sorted((root / "takes").rglob("*.wav"))]
    return {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()[:10]
            for p in files if p.is_file()}


def pitch(path: Path) -> int:
    return midi_ops.to_json_dict(path)["notes"][0]["pitch"]


def told(root: Path) -> list[str]:
    return [row["kind"] for row in project.status_summary(root).get("notices", [])]


class Folder(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.tmp = Path(temp.name).resolve()


# ---- the changes that touch several files ---------------------------------


def edit_all(root: Path) -> None:
    with project.edit_transaction(root, "change three parts"):
        for tid in TRACKS:
            write_notes(root / f"midi/{tid}.mid", 72)
        project.update_track(root, "t0", gain_db=-3)


def prepare_edit(root: Path) -> None:
    new_song(root)


def prepare_undo(root: Path) -> None:
    new_song(root)
    edit_all(root)


def prepare_redo(root: Path) -> None:
    prepare_undo(root)
    project.undo(root)


def prepare_versions(root: Path) -> None:
    new_song(root)
    first = project.snapshot(root, "first")
    edit_all(root)
    project.snapshot(root, "second")
    (root / ".paw_cache/first-version").write_text(first, encoding="utf-8")


def prepare_branches(root: Path) -> None:
    new_song(root)
    (root / ".paw_cache/first-version").write_text(project.snapshot(root, "first"), encoding="utf-8")
    project.branch(root, "old", checkout_new=False)
    edit_all(root)
    project.snapshot(root, "second")


def prepare_removal(root: Path) -> None:
    """Two tracks with files outside midi/ were removed; the files are still there."""
    new_song(root)
    write_notes(root / "takes/hum.mid", 48)
    project.add_track(root, "hum", "midi", "takes/hum.mid")
    (root / "takes/voice.wav").write_bytes(b"first take")
    project.add_track(root, "voice", "stem", "takes/voice.wav")
    with project.edit_transaction(root, "new voice", audio=["takes/voice.wav"]):
        (root / "takes/voice.wav").write_bytes(b"second take")
        project.update_track(root, "voice", gain_db=-3)
    with project.edit_transaction(root, "remove two parts"):
        project.remove_track(root, "hum")
        project.remove_track(root, "voice")


def first_version(root: Path) -> str:
    return (root / ".paw_cache/first-version").read_text(encoding="utf-8")


CHANGES = {
    "edit": (prepare_edit, edit_all),
    "undo": (prepare_undo, project.undo),
    "redo": (prepare_redo, project.redo),
    "undo a removal": (prepare_removal, project.undo),
    "restore tracks": (prepare_versions, lambda root: versions.restore_scope(root, first_version(root), list(TRACKS))),
    "restore version": (prepare_versions, lambda root: project.restore_snapshot(root, first_version(root))),
    "switch version": (prepare_branches, lambda root: project.checkout(root, "old")),
}


class Stop(Exception):
    pass


def interrupt(root: Path, name: str, step: int, how: str) -> None:
    """Run one change and stop it at its step-th file change.

    how: "kill" ends the process, "refused" fails that one replace as Windows does for a file another
    program holds, "gone" refuses that and every later change as a drive that dropped out does, and
    "full" fails the write of that and every later file while renames still work, as on a full disk.
    """
    real_replace, real_unlink, real_git, real_fsync = os.replace, Path.unlink, project._git, os.fsync
    seen = [0]

    def due() -> bool:
        seen[0] += 1
        return seen[0] >= step if how in ("full", "gone") else seen[0] == step

    def fail():
        if how == "kill":
            os._exit(9)
        if how in ("full", "gone"):
            raise OSError(errno.ENOSPC, "No space left on device")
        raise PermissionError(errno.EACCES, "The file is being used by another process")

    def inside(path) -> bool:
        parts = Path(os.path.abspath(path)).parts
        return Path(os.path.abspath(path)).is_relative_to(root) and ".git" not in parts

    def fsync(fd):
        if how == "full" and stat.S_ISREG(os.fstat(fd).st_mode) and due():
            fail()
        return real_fsync(fd)

    def replace(source, target, *args, **kwargs):
        if how != "full" and inside(target) and due():
            fail()
        return real_replace(source, target, *args, **kwargs)

    def unlink(path, *args, **kwargs):
        if how != "full" and path.suffix == ".mid" and inside(path) and path.exists() and due():
            fail()
        return real_unlink(path, *args, **kwargs)

    def git(song, *args, **kwargs):
        if how != "full" and args[0] == "checkout" and due():
            if how == "kill":  # Git stopped with one file of the other version in place
                (root / "midi/t0.mid").write_bytes(
                    subprocess.run(["git", "-C", str(root), "show", f"{first_version(root)}:midi/t0.mid"],
                                   capture_output=True, check=True).stdout)
                (root / ".git/index.lock").touch()
            fail()
        return real_git(song, *args, **kwargs)

    with patch.object(os, "replace", replace), patch.object(Path, "unlink", unlink), \
            patch.object(os, "fsync", fsync), patch.object(project, "_git", git):
        (CHANGES[name][1] if name in CHANGES else project.load_song)(root)


def clear_read_only(remove, path, _error) -> None:
    """Git marks its objects read-only, which Windows will not delete."""
    os.chmod(path, stat.S_IWRITE)
    remove(path)


class Interrupted(Folder):
    """A change of several files is complete, or is taken back at the next open and said so."""

    def check(self, name: str, how: str):
        folder = self.tmp / name.replace(" ", "-")
        ready = folder / "ready"
        CHANGES[name][0](ready)
        done = folder / "done"
        shutil.copytree(ready, done)
        CHANGES[name][1](done)
        old, new = heard(ready), heard(done)
        self.assertNotEqual(old, new)
        for step in range(1, 200):
            root = folder / f"step-{step}"
            shutil.copytree(ready, root)
            code = self.start(root, name, step, how)
            left = heard(root)
            project.load_song(root)  # the next open
            now = heard(root)
            with self.subTest(change=name, how=how, step=step):
                if how in ("full", "refused"):  # the process lives on, so it takes the change back itself
                    self.assertIn(left, (old, new), "a mix was left for the next open")
                self.assertIn(now, (old, new), "a mix of the old and the new song")
                if left not in (old, new) and now == old:
                    self.assertTrue({"change_taken_back", "change_unfinished"} & set(told(root)), "nobody was told")
            if code == 0 and now == new:
                return step
            shutil.rmtree(root, onexc=clear_read_only)
        self.fail("the change never completed")

    def start(self, root: Path, name: str, step: int, how: str) -> int:
        return subprocess.run([sys.executable, "-B", __file__, "--interrupt", str(root), name, str(step), how],
                              capture_output=True, text=True, timeout=120,
                              env=dict(os.environ, PAWMUSIC_REPO=str(ROOT))).returncode

    def test_a_take_back_that_is_itself_killed_is_done_at_the_open_after(self):
        for name, at in (("edit", 4), ("undo", 3), ("switch version", 2)):
            ready = self.tmp / name / "ready"
            CHANGES[name][0](ready)
            old = heard(ready)
            self.start(ready, name, at, "kill")
            self.assertNotEqual(heard(ready), old, "the interruption left nothing to take back")
            for step in range(1, 60):
                root = self.tmp / name / f"step-{step}"
                shutil.copytree(ready, root)
                code = self.start(root, "open", step, "kill")
                project.load_song(root)
                with self.subTest(change=name, step=step):
                    self.assertEqual(heard(root), old)
                if code == 0:
                    break
            else:
                self.fail("the take-back never completed")

    def test_killed_at_every_step(self):
        for name in CHANGES:
            self.check(name, "kill")

    def test_disk_full_at_every_step(self):
        for name in CHANGES:
            self.check(name, "full")

    def test_drive_gone_at_every_step(self):
        for name in CHANGES:
            self.check(name, "gone")

    def test_replace_refused_at_every_step(self):
        for name in CHANGES:
            self.check(name, "refused")


class OnTheDrive(Folder):
    """"Saved" means the file and its folder were flushed before the answer."""

    def test_every_song_file_is_flushed_before_and_after_its_rename(self):
        root = new_song(self.tmp / "song")
        flushed, unflushed, folders = set(), [], []
        real_fsync, real_replace = os.fsync, os.replace

        def fsync(fd):
            flushed.add(os.fstat(fd).st_ino)
            folders.append(os.fstat(fd).st_ino)
            return real_fsync(fd)

        renamed = []

        def replace(source, target, *args, **kwargs):
            if Path(os.path.abspath(target)).is_relative_to(root):
                if os.stat(source).st_ino not in flushed:
                    unflushed.append(Path(target).relative_to(root).as_posix())
                renamed.append((Path(target), len(folders)))
            return real_replace(source, target, *args, **kwargs)

        with patch.object(os, "fsync", fsync), patch.object(os, "replace", replace):
            project.update_track(root, "t0", gain_db=-10)
            helper.cmd_midi_ops(dict(engine=str(ROOT), song=str(root), track="t1", op="transpose",
                                     args={"semitones": 2}))
            project.undo(root)
            project.append_memory(root, "keep the low end")
        self.assertEqual(unflushed, [])
        self.assertTrue({"song.json", "journal.json", "memory.md", "t1.mid"} <= {path.name for path, _ in renamed})
        if os.name != "nt":  # Windows offers no folder flush
            missed = [path.name for path, mark in renamed
                      if path.parent.exists() and path.parent.stat().st_ino not in folders[mark:]]
            self.assertEqual(missed, [])


class NotesElsewhere(Folder):
    """History and revision follow the files the song names, not the folder midi/."""

    def test_undo_takes_back_the_note_edit_on_a_track_outside_midi(self):
        root = new_song(self.tmp / "song")
        write_notes(root / "takes/hum.mid", 60)
        project.add_track(root, "hum", "midi", "takes/hum.mid")
        project.update_track(root, "t0", gain_db=-12)
        args = dict(engine=str(ROOT), song=str(root))
        before = helper.run("song", dict(args))["revision"]
        helper.run("midi_ops", dict(args, track="hum", op="transpose", args={"semitones": 5}))
        self.assertNotEqual(helper.run("song", dict(args))["revision"], before)
        helper.run("undo", dict(args))
        self.assertEqual(pitch(root / "takes/hum.mid"), 60)
        self.assertEqual(project.load_song(root)["tracks"]["t0"]["gain_db"], -12)


class Snapshots(Folder):
    """A version holds a song that existed, and the lock is free while its mix renders."""

    def test_a_snapshot_waits_for_the_edit_in_progress(self):
        root = new_song(self.tmp / "song")
        saved = []
        with project.edit_transaction(root, "change two parts"):
            write_notes(root / "midi/t0.mid", 72)
            other = threading.Thread(target=lambda: saved.append(project.snapshot(root, "during")))
            other.start()
            other.join(timeout=2)
            write_notes(root / "midi/t1.mid", 72)
        other.join(timeout=30)
        shown = {tid: subprocess.run(["git", "-C", str(root), "show", f"{saved[0]}:midi/{tid}.mid"],
                                     capture_output=True, check=True).stdout for tid in ("t0", "t1")}
        kept = {tid: (root / f"midi/{tid}.mid").read_bytes() for tid in ("t0", "t1")}
        self.assertEqual(shown, kept, "the version mixes the song before and after one edit")

    def test_the_lock_is_free_while_the_mix_renders(self):
        root = new_song(self.tmp / "song")
        free = []

        def render(song, ref):
            def edit():
                with project.song_edit(song, wait=False):
                    free.append(True)

            worker = threading.Thread(target=edit)
            worker.start()
            worker.join()
            return {}

        with patch.object(versions, "prepare", render), patch.object(versions, "comparison_state", lambda *a: {}):
            versions.save(root, "with a mix")
        self.assertEqual(free, [True])


class DamagedHistory(Folder):
    """A damaged undo file is kept aside, reported and never trusted."""

    def test_a_cut_index_is_kept_and_reported(self):
        root = new_song(self.tmp / "song")
        index = root / ".paw_cache/undo/journal.json"
        cut = index.read_bytes()[:-40]
        index.write_bytes(cut)
        project.update_track(root, "t0", gain_db=-9)
        kept = [p.read_bytes() for p in (root / ".paw_cache/undo").rglob("*journal*") if p != index]
        self.assertIn(cut, kept)
        self.assertIn("history_damaged", told(root))

    def test_an_index_that_cannot_be_read_now_does_not_start_a_new_history(self):
        root = new_song(self.tmp / "song")
        index = root / ".paw_cache/undo/journal.json"
        before = index.read_bytes()
        real = Path.read_bytes, Path.read_text

        def held(which):
            def read(path, *args, **kwargs):
                if path == index:
                    raise PermissionError(errno.EACCES, "The file is being used by another process")
                return real[which](path, *args, **kwargs)
            return read

        with patch.object(Path, "read_bytes", held(0)), patch.object(Path, "read_text", held(1)):
            try:
                project.update_track(root, "t0", gain_db=-9)
            except PermissionError:
                pass
        self.assertEqual(index.read_bytes(), before)

    def test_an_empty_undo_file_is_written_again(self):
        root = new_song(self.tmp / "song")
        kept = (root / "song.json").read_bytes()
        project.update_track(root, "t0", gain_db=-9)
        blob = root / ".paw_cache/undo/blobs" / project.file_sha256(root / "song.json")
        blob.write_bytes(b"")
        project.update_track(root, "t0", gain_db=-8)
        project.update_track(root, "t0", gain_db=-9)  # the same bytes again
        project.update_track(root, "t0", gain_db=-7)
        project.undo(root)
        project.undo(root)
        project.undo(root)
        project.undo(root)
        self.assertEqual((root / "song.json").read_bytes(), kept)


class SavedIsSaved(Folder):
    def test_a_failed_undo_entry_does_not_report_a_saved_edit_as_failed(self):
        root = new_song(self.tmp / "song")
        real = os.replace

        def replace(source, target, *args, **kwargs):
            if Path(target).name == "journal.json":
                raise OSError(errno.ENOSPC, "No space left on device")
            return real(source, target, *args, **kwargs)

        with patch.object(os, "replace", replace):
            project.update_track(root, "t0", gain_db=-1)
        self.assertEqual(project.load_song(root)["tracks"]["t0"]["gain_db"], -1)
        self.assertIn("history_missing", told(root))

    def test_two_writers_both_keep_their_note(self):
        root = new_song(self.tmp / "song")
        second_done = threading.Event()
        real = project._write_text_lf

        def write(path, text):
            if threading.current_thread().name == "first":
                second_done.wait(timeout=1)  # gives the other writer every chance to get in between
            real(path, text)

        def second():
            project.append_memory(root, "note from the second")
            second_done.set()

        with patch.object(project, "_write_text_lf", write):
            one = threading.Thread(target=project.append_memory, args=(root, "note from the first"), name="first")
            one.start()
            threading.Event().wait(0.2)
            two = threading.Thread(target=second)
            two.start()
            one.join()
            two.join()
        notes = (root / "memory.md").read_text(encoding="utf-8")
        self.assertIn("from the first", notes)
        self.assertIn("from the second", notes)


class UnknownContent(Folder):
    def test_a_song_with_content_this_version_does_not_know_says_so(self):
        root = new_song(self.tmp / "song")
        self.assertNotIn("unknown_content", told(root))
        song = project.load_song(root)
        song["tempo_map"] = [{"bar": 1, "bpm": 90}]
        song["tracks"]["t0"]["groove"] = "swing"
        project.save_song(root, song)
        rows = [r for r in project.status_summary(root).get("notices", []) if r["kind"] == "unknown_content"]
        self.assertEqual(len(rows), 1)
        self.assertIn("tempo_map", rows[0]["text"])
        self.assertIn("track t0: groove", rows[0]["text"])


class LeftOverGitLock(Folder):
    def stopped(self, command: str):
        """Git that is stopped at the time limit during command, leaving its index lock behind."""
        real = project.run_child

        def run(args, **kwargs):
            if command in args and "GIT_INDEX_FILE" not in kwargs["env"]:
                lock = Path(args[2]) / ".git/index.lock"
                if not lock.exists():
                    lock.write_bytes(b"")
                raise subprocess.TimeoutExpired(args, kwargs["timeout"])
            return real(args, **kwargs)

        return patch.object(project, "run_child", run)

    def test_the_lock_of_a_stopped_git_does_not_stop_the_next_snapshot(self):
        root = new_song(self.tmp / "s")
        first = project.current_commit(root)
        write_notes(root / "midi/t0.mid", 67)
        with self.stopped("add"), self.assertRaisesRegex(RuntimeError, "timed out"):
            project.snapshot(root, "one")
        self.assertFalse((root / ".git/index.lock").exists())
        self.assertNotEqual(project.snapshot(root, "two"), first)

    def test_a_lock_that_may_be_somebody_elses_stays(self):
        root = new_song(self.tmp / "s")
        lock = root / ".git/index.lock"
        with self.stopped("status"), self.assertRaisesRegex(RuntimeError, "timed out"):
            project._git(root, "status")  # without the song's lock
        self.assertTrue(lock.exists())
        lock.write_bytes(b"there before")
        write_notes(root / "midi/t0.mid", 67)
        with self.stopped("add"), self.assertRaises(RuntimeError):
            project.snapshot(root, "one")
        self.assertEqual(lock.read_bytes(), b"there before")


class ClipSources(Folder):
    def test_a_clip_is_given_only_a_recording_that_is_in_the_song(self):
        root = new_song(self.tmp / "s")
        for name in ("a", "b"):
            (root / f"takes/{name}.wav").write_bytes(name.encode())
        (self.tmp / "outside.wav").write_bytes(b"o")
        project.add_track(root, "v", "stem", "takes/a.wav", clips=[{"id": "c1", "start_bar": 0}])
        before = (root / "song.json").read_bytes()
        for source in ("takes/none.wav", "../outside.wav"):
            with self.subTest(source), self.assertRaises((ValueError, FileNotFoundError)):
                project.update_track(root, "v", clips=[{"id": "c1", "start_bar": 0, "source": source}])
        self.assertEqual((root / "song.json").read_bytes(), before)
        track = project.update_track(root, "v", clips=[{"id": "c1", "start_bar": 0}, {"start_bar": 1, "source": "takes/b.wav"}])
        self.assertEqual(track["clips"][1]["source"], "takes/b.wav")

    def test_a_song_that_already_holds_a_clip_source_still_opens_and_edits(self):
        root = new_song(self.tmp / "s")
        (root / "takes/a.wav").write_bytes(b"a")
        project.add_track(root, "v", "stem", "takes/a.wav", clips=[{"id": "c1", "start_bar": 0, "source": "takes/a.wav"}])
        self.assertIn("v", project.load_song(root)["tracks"])
        track = project.update_track(root, "v", clips=[{"id": "c1", "start_bar": 1, "source": "takes/a.wav"}])
        self.assertEqual(track["clips"][0]["start_bar"], 1)


class Outputs(Folder):
    """A command writes only where its kind of file belongs: never song.json or a recording."""

    def setUp(self):
        super().setUp()
        self.root = new_song(self.tmp / "song")
        import numpy as np
        import soundfile as sf

        sf.write(self.root / "takes/Vocal.wav", np.zeros((4800, 2), dtype="float32"), 48000, subtype="FLOAT")
        project.add_track(self.root, "vocal", "stem", "takes/Vocal.wav")

    def command(self, operation: str, **fields):
        return helper.run("command", dict(engine=str(ROOT), song=str(self.root), operation=operation, fields=fields))

    def refused(self, output: str, protected: Path):
        before = protected.read_bytes()
        with self.assertRaises(helper.BridgeError) as caught:
            self.command("midi.merge", output=output, inputs=[str(self.root / "midi/t0.mid")])
        self.assertEqual(caught.exception.code, "invalid_value", caught.exception.message)
        self.assertEqual(protected.read_bytes(), before)

    def test_recordings_and_the_song_file_are_never_written(self):
        take, song = self.root / "takes/Vocal.wav", self.root / "song.json"
        self.refused(str(take), take)
        self.refused(str(song), song)
        self.refused(str(self.root / "midi/../takes/Vocal.wav"), take)
        self.refused(str(self.root / "midi/../song.json"), song)
        upper = self.root / "takes/VOCAL.WAV"
        self.refused(str(upper), take)

    def test_links_that_reach_a_protected_file_are_refused(self):
        take = self.root / "takes/Vocal.wav"
        link = self.root / "midi/soft.mid"
        try:
            link.symlink_to(take)
        except OSError:
            self.skipTest("this account cannot create symbolic links")
        self.refused(str(link), take)
        link.unlink()
        os.link(take, self.root / "midi/hard.mid")
        self.refused(str(self.root / "midi/hard.mid"), take)

    def test_outside_a_song_only_a_new_file_is_written(self):
        other = self.tmp / "mine.mid"
        other.write_bytes(b"keep")
        self.refused(str(other), other)
        self.command("midi.merge", output=str(self.tmp / "new.mid"), inputs=[str(self.root / "midi/t0.mid")])
        self.assertTrue((self.tmp / "new.mid").is_file())

    def test_no_command_replaces_another_file_outside_a_song(self):
        settings = self.tmp / "settings.json"
        settings.write_text('{"theme": "dark"}', encoding="utf-8")
        export = self.tmp / "mine.mmp"
        export.write_bytes(b"keep")
        for output in (settings, export):
            before = output.read_bytes()
            with self.assertRaises(helper.BridgeError) as caught:
                self.command("daw.export-mmp", song_dir=str(self.root), output=str(output))
            self.assertEqual(caught.exception.code, "invalid_value", caught.exception.message)
            self.assertEqual(output.read_bytes(), before)
        import outputs

        with self.assertRaises(ValueError):
            outputs.check("remote.start", settings)
        state = self.tmp / "worker.json"
        state.write_text('{"url": "http://127.0.0.1:1", "session": "s"}', encoding="utf-8")
        outputs.check("remote.start", state)
        outputs.check("remote.start", self.tmp / "new.json")

    def test_a_replaced_midi_file_can_be_brought_back(self):
        target = self.root / "midi/t0.mid"
        before = target.read_bytes()
        write_notes(self.tmp / "higher.mid", 72)
        self.command("midi.merge", output=str(target), inputs=[str(self.tmp / "higher.mid")])
        self.assertNotEqual(target.read_bytes(), before)
        project.undo(self.root)
        self.assertEqual(target.read_bytes(), before)
        self.assertEqual(len(project.load_song(self.root)["tracks"]), len(TRACKS) + 1)

    def test_every_command_with_an_output_has_a_rule(self):
        import commands
        import outputs

        names = {"output", "output_mid", "out", "out_dir", "archive", "directory", "destination", "cache",
                 "folder", "state-file"}
        # push-notebook's folder is a name in Google Drive; the others are only read.
        reads_only = {("remote.push-notebook", "folder"), ("desk.brief", "directory"), ("sources.check", "directory"),
                      ("studio.check", "cache"), ("studio.plan", "cache"), ("studio.back", "cache")}
        for operation, fields in commands.discover().items():
            for field in fields:
                if field["key"] not in names or (operation, field["key"]) in reads_only:
                    continue
                if field["key"] == "state-file" and operation not in ("remote.start", "remote.stop"):
                    continue
                with self.subTest(operation=operation, field=field["key"]):
                    self.assertEqual(outputs.OUTPUTS.get(operation, ("",))[0], field["key"])


if __name__ == "__main__":
    if sys.argv[1:2] == ["--interrupt"]:
        interrupt(Path(sys.argv[2]).resolve(), sys.argv[3], int(sys.argv[4]), sys.argv[5])
    else:
        unittest.main()
