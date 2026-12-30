"""A song's export reuses the parts of its mix it already has, and what it puts
together from them is what the core gives when it renders the song in one piece."""
import errno
import gzip
import json
import mmap
import os
import shutil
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
import project

S = daw.S
BARS = 4
FRAMES = BARS * 2 * S


def noise(seed, level=0.2, frames=FRAMES):
    on = ((np.arange(frames) // 9000) % 3 != 2).astype(np.float32)[:, None]
    return np.random.default_rng(seed).uniform(-level, level, (frames, 2)).astype(np.float32) * on


class ReuseTests(unittest.TestCase):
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

    def song(self, follow=False):
        """Four tracks that send to the two returns a new song has, one return of built-in tools,
        and a muted track that alone sends to a third printed return."""
        d = self.root / "Song"
        project.init_song(d, name="Reuse", bpm=120.0, bars=BARS)
        names = ("lead", "bass", "pad", "quiet")
        for seed, name in enumerate(names):
            sf.write(str(d / f"stems/{name}.wav"), noise(seed), S, subtype="FLOAT")
            project.add_track(d, name, "stem", f"stems/{name}.wav")
        song = project.load_song(d)
        tracks = song["tracks"]
        tracks["lead"].update(fx=[{"id": "c1", "fx": "paw:comp", "params": {"follow_input": follow}}],
                              sends={"room": -8.0, "tape": -10.0},
                              automation={"sends": {"hall": [[0, -20], [3, -4]]}})
        tracks["bass"].update(fx=[{"id": "e1", "fx": "paw:eq", "params": {}}], sends={"hall": -12.0}, gain_db=-3.0)
        tracks["pad"].update(fx=[{"id": "t1", "fx": "paw:trim", "params": {"gain_db": -4.0}}], pan=0.4)
        tracks["quiet"].update(mute=True, sends={"plate": -6.0})
        self.assertEqual(set(song["returns"]), {"room", "hall"})
        song["returns"]["plate"] = {"chain": "builtin:plate", "gain_db": -2.0}
        song["returns"]["tape"] = {"chain": [{"id": "d1", "fx": "paw:delay", "params": {}}], "gain_db": -3.0}
        song["master"].update(mix="core", fx=[{"id": "m1", "fx": "paw:comp", "params": {}}])
        project.save_song(d, song)
        return d

    def render(self, d, tag="t", **options):
        """(receipt, the passes the core ran over a part, over the whole song, the returns printed)."""
        parts, whole, printed = [], [], []
        blocks, process, bus = core_host.Core.blocks, core_host.Core.process, daw._apply_bus_fx

        def part(node, sources, start, frames, kind):
            parts.append((kind, len(sources)))
            return blocks(node, sources, start, frames, kind)

        def one_piece(node, *args, **kwargs):
            whole.append(args)
            return process(node, *args, **kwargs)

        def print_bus(audio, chain, *args, **kwargs):
            printed.append(chain)
            return bus(audio, chain, *args, **kwargs)

        with patch.object(core_host.Core, "blocks", part), patch.object(core_host.Core, "process", one_piece), \
                patch.object(daw, "_apply_bus_fx", print_bus):
            receipt = daw.render_song(d, tag=tag, encode_flac=False, measure_loudness=False, **options)
        return receipt, parts, whole, printed

    def files(self, d, tag):
        folder = d / "renders" / tag
        return {str(p.relative_to(folder)): p.read_bytes() for p in folder.rglob("*.wav")}

    def levels(self, d):
        """The automatic values the last render kept, taken away so that the next one measures its own."""
        found = {}
        for path in (d / ".paw_cache" / "levels").glob("*.json.gz"):
            found[path.name] = gzip.decompress(path.read_bytes())
            path.unlink()
        return found

    def assert_as_in_one_piece(self, d, receipt):
        mine_levels = self.levels(d)
        truth, _, whole, _ = self.render(d, "truth", use_cache=False)
        self.assertTrue(whole)
        theirs_levels = self.levels(d)
        # The unsplit render also keeps the values it measured before the printed returns were there.
        for name, values in mine_levels.items():
            self.assertEqual(values, theirs_levels.get(name), "the parts measured other automatic values")
        self.assertEqual(receipt["native"], truth["native"])
        self.assertEqual(receipt.get("raw_returns"), truth.get("raw_returns"))
        mine, theirs = self.files(d, "t"), self.files(d, "truth")
        self.assertEqual(sorted(mine), sorted(theirs))
        for name in mine:
            self.assertEqual(mine[name], theirs[name], name)

    def check(self, follow):
        d = self.song(follow)
        first, parts, whole, printed = self.render(d)
        self.assertEqual(first["native"]["levels"], "measured")
        self.assertEqual(whole, [], "the printed returns cost a render of the whole song")
        self.assertTrue(parts)
        self.assertEqual(sorted(printed), ["builtin:hall", "builtin:room"])  # the muted track's plate stays silent
        self.assert_as_in_one_piece(d, first)

        again, parts, whole, printed = self.render(d)
        self.assertEqual((parts, whole, printed), ([], [], []), "an unchanged export worked something out again")
        self.assertEqual(again["native"]["outputs"], first["native"]["outputs"])

        self.levels(d)
        sf.write(str(d / "stems/bass.wav"), noise(11), S, subtype="FLOAT")
        changed, parts, whole, printed = self.render(d)
        self.assertEqual(whole, [])
        # The bass, the hall it sends to and the mix: not the lead, the pad, the room or the tape.
        self.assertEqual({kind for kind, _ in parts}, {"track", "send", "master"})
        self.assertEqual(printed, ["builtin:hall"])
        self.assertLessEqual(len([1 for kind, _ in parts if kind == "track"]), 3 if follow else 2)
        self.assertNotEqual(changed["native"]["outputs"], first["native"]["outputs"])
        self.assert_as_in_one_piece(d, changed)

    def test_printed_returns_do_not_switch_off_reuse(self):
        self.check(follow=False)

    def test_a_tool_that_measures_twice_does_not_switch_off_reuse(self):
        self.check(follow=True)

    def test_switching_a_sound_choice_never_reuses_the_old_sound(self):
        d = self.song()
        song = project.load_song(d)
        song["tracks"]["bass"]["fx"] = [{"id": "f1", "fx": "paw:filter", "params": {"character": "dirty"}}]
        song["tracks"]["pad"]["fx"] = [{"id": "r1", "fx": "paw:tape", "params": {}}]
        song["master"].update(ceiling_db=-9.0, limiter="true_peak")
        project.save_song(d, song)
        previous = self.render(d)[0]["native"]["outputs"]
        switches = (
            ("comp character", lambda s: s["tracks"]["lead"]["fx"][0]["params"].update(character="warm_glue")),
            ("tape detail", lambda s: s["tracks"]["pad"]["fx"][0]["params"].update(detail="earlier")),
            ("filter detail", lambda s: s["tracks"]["bass"]["fx"][0]["params"].update(detail="earlier")),
            ("limiter low end", lambda s: s["master"].update(low_end="bass_apart")),
            ("turn the whole song down", lambda s: (s["master"].pop("low_end"), s["master"].update(limiter="fixed_gain"))),
        )
        for name, switch in switches:
            with self.subTest(name):
                song = project.load_song(d)
                switch(song)
                project.save_song(d, song)
                self.levels(d)
                receipt = self.render(d)[0]
                self.assertNotEqual(receipt["native"]["outputs"], previous, "the choice made no difference")
                self.assert_as_in_one_piece(d, receipt)
                previous = receipt["native"]["outputs"]

    def test_a_disk_without_room_for_the_parts_still_gives_the_same_export(self):
        import processed

        d = self.song(follow=True)
        first, parts, *_ = self.render(d)
        outputs = first["native"]["outputs"]
        self.assertEqual(first["warnings"], [])
        shutil.rmtree(d / ".paw_cache" / "processed")
        self.levels(d)
        usage = shutil.disk_usage(d)._replace(free=0)
        # One worker stops at the first part. With more, the parts already running finish first.
        for workers in (1, 4):
            with self.subTest(workers=workers):
                with patch.object(processed.shutil, "disk_usage", return_value=usage), \
                        patch.object(daw, "_render_workers", return_value=workers):
                    second, parts, whole, _ = self.render(d, use_cache=True)
                self.assertTrue(whole)
                if workers == 1:
                    self.assertEqual(parts, [("track", 1)] * 3, "parts went on being worked out with nowhere to keep them")  # its three passes
                self.assertEqual(second["native"]["outputs"], outputs)
                self.assertEqual(len(second["warnings"]), 1)
                self.assertIn("too little room", second["warnings"][0])
                self.assertEqual(list((d / ".paw_cache" / "processed").glob("*")), [])
                self.levels(d)

    def test_parts_written_before_the_disk_filled_give_their_room_back(self):
        import processed

        d = self.song()
        room, saves = processed._room, []

        def three(*args):
            saves.append(args)
            return len(saves) <= 3 and room(*args)

        with patch.object(processed, "_room", three):
            receipt, _, whole, _ = self.render(d)
        self.assertTrue(whole)
        self.assertIn("too little room", receipt["warnings"][0])
        kept = list((d / ".paw_cache" / "processed").glob("*"))
        self.assertEqual(len(kept), 0, "parts that no export will use were left on the full disk")

    def test_a_full_disk_gives_the_room_back_where_a_mapped_file_cannot_be_deleted(self):
        """Windows' rule. It holds there by itself; on Linux it is played from the list of mapped files."""
        import processed

        unlink, room, maps = os.unlink, processed._room, Path("/proc/self/maps")

        def as_windows(path, *, dir_fd=None):
            if dir_fd is None and maps.is_file():
                real = " " + os.path.realpath(path)
                if any(line.endswith(real) for line in maps.read_text(encoding="utf-8").splitlines()):
                    raise PermissionError(errno.EACCES, "the file is mapped", str(path))
            unlink(path, dir_fd=dir_fd)

        for workers in (1, 4):
            with self.subTest(workers=workers):
                d = self.song()
                saves = []

                def three(*args):
                    saves.append(args)
                    return len(saves) <= 3 and room(*args)

                with patch.object(os, "unlink", as_windows), patch.object(processed, "_room", three), \
                        patch.object(daw, "_render_workers", return_value=workers):
                    receipt, _, whole, _ = self.render(d)
                self.assertTrue(whole)
                self.assertIn("too little room", receipt["warnings"][0])
                self.assertEqual(list((d / ".paw_cache" / "processed").glob("*")), [])
                shutil.rmtree(d)

    def test_working_files_a_failed_export_still_holds_go_at_the_next_one(self):
        """Windows' rule again: the files stay as long as the failed export's arrays are over them."""
        import scratch

        unlink, maps = os.unlink, Path("/proc/self/maps")

        def as_windows(path, *, dir_fd=None):
            full = os.path.join(os.readlink(f"/proc/self/fd/{dir_fd}"), path) if dir_fd is not None else str(path)
            if maps.is_file():
                real = " " + os.path.realpath(full)
                if any(line.endswith(real) for line in maps.read_text(encoding="utf-8").splitlines()):
                    raise PermissionError(errno.EACCES, "the file is mapped", full)
            unlink(path, dir_fd=dir_fd)

        parent, held = self.root / "scratch", []
        with patch.object(os, "unlink", as_windows):
            with self.assertRaises(RuntimeError):
                with scratch.owned(parent, "run-") as folder:
                    with (folder / "part.map").open("w+b") as handle:
                        handle.truncate(1 << 20)
                        held.append(mmap.mmap(handle.fileno(), 0))
                    raise RuntimeError("the export fails")
            held.pop().close()
            with scratch.owned(parent, "run-") as next_one:
                self.assertEqual(list(parent.iterdir()), [next_one])

    def test_parts_in_files_give_the_same_samples(self):
        import scratch

        d = self.song(follow=True)
        with patch.object(scratch, "FLOOR", 0):
            first, *_ = self.render(d)
            self.assert_as_in_one_piece(d, first)
        self.assertEqual(list((d / ".paw_cache" / "scratch").glob("*")), [])


if __name__ == "__main__":
    unittest.main()
