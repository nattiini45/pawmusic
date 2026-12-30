"""Exercise the actual CLI and local installer boundaries. No registry, model or network needed."""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import layout
import studio_dist as dist
import studio_release as release
from sources import checked_path


def run_paw(*args):
    return subprocess.run([sys.executable, "-B", ROOT / "Tools/paw.py", *args], cwd=ROOT, timeout=90,
                          capture_output=True, text=True, encoding="utf-8")


class PublicRelease(unittest.TestCase):
    def setUp(self):
        self.spec = dict(file=f"pawmusic-banks-{release.TAG}.zip", bytes=31,
                         sha256=hashlib.sha256(b"example").hexdigest(), tag=release.TAG)
        self.repo = dict(private=False, visibility="public", full_name=release.REPO)
        self.url = f"https://github.com/{release.REPO}/releases/download/{release.TAG}/{self.spec['file']}"
        self.asset = dict(name=self.spec["file"], size=31, digest="sha256:" + self.spec["sha256"],
                          state="uploaded", browser_download_url=self.url)
        self.meta = dict(tag_name=release.TAG, draft=False, prerelease=False, published_at="2026-01-01T00:00:00Z",
                         assets=[self.asset])

    def resolve(self, *, repo=None, meta=None, spec=None):
        data = {"": self.repo if repo is None else repo,
                "/releases/tags/" + release.TAG: self.meta if meta is None else meta}
        with mock.patch.object(release, "_metadata", side_effect=data.__getitem__):
            return release.published_urls({"banks": self.spec if spec is None else spec})

    def test_exact_published_asset(self):
        self.assertEqual(self.resolve(), {"banks": self.url})
        with mock.patch.object(release, "_metadata") as metadata:
            self.assertEqual(release.published_urls({}), {})
            metadata.assert_not_called()

    def test_reject_unavailable_or_ambiguous_releases(self):
        for fields in ({"private": True}, {"full_name": "example/fork"}, {"visibility": "internal"}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                self.resolve(repo=self.repo | fields)
        for fields in ({"draft": True}, {"prerelease": True}, {"published_at": None}, {"tag_name": "other"},
                       {"assets": []}, {"assets": [self.asset, self.asset]}, {"assets": {}}):
            with self.subTest(field=next(iter(fields))), self.assertRaises(ValueError):
                self.resolve(meta=self.meta | fields)
        for fields in ({"name": "other"}, {"size": 1}, {"digest": None}, {"state": "new"},
                       {"digest": "sha256:" + "1" * 64}, {"browser_download_url": self.url + "?other"},
                       {"browser_download_url": "https://example.invalid/other.zip"}):
            with self.subTest(field=next(iter(fields))), self.assertRaises(ValueError):
                self.resolve(meta=self.meta | {"assets": [self.asset | fields]})

    def test_untrusted_pin_does_not_trigger_a_request(self):
        with mock.patch.object(release, "_metadata") as metadata:
            for fields in ({"bytes": True}, {"tag": "../tag"}, {"file": "../escape.zip"},
                           {"sha256": "abc"}, {"url": "https://example.invalid/not-accepted.zip"}):
                with self.subTest(field=next(iter(fields))), self.assertRaises(ValueError):
                    release.published_urls({"banks": self.spec | fields})
            metadata.assert_not_called()
        with self.assertRaises(ValueError):
            release._NoRedirect().redirect_request(None, None, 301, "", None, "https://example.invalid")

    def test_no_login_and_bounded_metadata(self):
        with mock.patch.object(release.urllib.request, "build_opener") as build:
            op = build.return_value.open
            op.return_value = io.BytesIO(b"{}")
            self.assertEqual(release._metadata(""), {})
            request = op.call_args[0][0]
            self.assertEqual(request.full_url, release.API)
            self.assertFalse(any(k.lower() in {"cookie", "authorization"} for k, _ in request.header_items()))
            op.return_value = io.BytesIO(b"x" * (release.METADATA_LIMIT + 1))
            with self.assertRaisesRegex(ValueError, "too large"):
                release._metadata("")

    def test_portable_only_inventory_and_real_entry_point(self):
        archives, groups = dist.plan()
        self.assertEqual({key for key in groups if dist.own(key)}, {*dist.PACKS, "sound-3"})
        for key, files in groups.items():
            if dist.own(key):
                self.assertEqual({name: sha for name, sha in files.items() if name.startswith("Notices/")},
                                 release.notice_pins(key))
                self.assertIn(f"Notices/{key}/NOTICE.md", files)
                self.assertNotIn("url", archives[key])
            for member in files:
                self.assertFalse({"flint", ".git", "emilyguitar"} & {part.casefold() for part in member.split("/")})
        self.assertIn("Notices/sources/CC-BY-4.0.txt", groups["sources"])
        self.assertEqual((ROOT / "SHA256SUMS").read_bytes(), release.release_checksums(archives))
        self.assertEqual(set(ash.split("  ")[1] for ash in release.release_checksums(archives).decode().splitlines()),
                         {spec["file"] for key, spec in archives.items() if dist.own(key)})
        self.assertEqual(set(json.loads(dist.lock.read_text(encoding="utf-8"))), {"files"})
        result = run_paw("studio", "plan")
        self.assertEqual(result.returncode, 0, result.stderr)
        for pin in archives.values():
            self.assertIn(pin["sha256"], result.stdout)
        self.assertNotIn("/releases/download/" + release.TAG, result.stdout)

    def test_only_the_lmms_runtime_is_selected(self):
        _, groups = dist.plan()
        self.assertIn("LMMS/lmms.exe", groups["LMMS"])
        self.assertEqual(len(groups["LMMS"]), 904)
        base = dist.load(dist.lock)
        read = dist.load
        for category in ("Samples", "presets", "projects", "demos"):
            rel = f"LMMS/data/{category}/extra.ogg"
            changed = {"files": {**base["files"], rel: "1" * 64}}
            with mock.patch.object(dist, "load", side_effect=lambda path: changed if path == dist.lock else read(path)), \
                    self.assertRaisesRegex(ValueError, "LMMS factory content"):
                dist.plan()

    def test_unpublished_asset_and_corrupt_cache_change_nothing(self):
        with tempfile.TemporaryDirectory() as name:
            home = Path(name).resolve()
            cache = home / "cache"
            groups = {"banks": {"Piano/a.wav": "1" * 64}}
            with mock.patch.object(dist, "plan", return_value=({"banks": self.spec}, groups)), \
                    mock.patch.object(dist, "published_urls", side_effect=ValueError("not published")) as urls, \
                    mock.patch.object(dist, "run_child") as curl:
                with self.assertRaisesRegex(ValueError, "not published"):
                    dist.fetch(home / "incoming", cache, False, groups)
                urls.assert_called_once()
                urls.reset_mock()
                with self.assertRaises(FileNotFoundError):
                    dist.fetch(home / "incoming", cache, True, groups)
                bad = cache / self.spec["file"]
                bad.write_bytes(b"z" * self.spec["bytes"])
                with self.assertRaisesRegex(ValueError, "Invalid cache"):
                    dist.fetch(home / "incoming", cache, False, groups)
                self.assertFalse((home / "incoming").exists())
                self.assertEqual(bad.read_bytes(), b"z" * self.spec["bytes"])
                urls.assert_not_called()
                curl.assert_not_called()

    def test_fetch_anonymous_and_validate_before_cache_commit(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / self.spec["file"]

            def download(cmd, **kwargs):
                self.assertEqual(cmd[:2], ["curl.exe", "-q"])
                self.assertEqual(cmd[-2:], ["--", self.url])
                self.assertNotIn("--netrc", cmd)
                self.assertNotIn("-H", cmd)
                Path(cmd[cmd.index("--output") + 1]).write_bytes(b"0" * self.spec["bytes"])

            with mock.patch.object(dist, "run_child", side_effect=download):
                with self.assertRaisesRegex(ValueError, "Invalid cache"):
                    dist.obtain(target, dict(self.spec, url=self.url), offline=False)
            self.assertFalse(target.exists())

    def test_reject_nonportable_names_and_links(self):
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder).resolve()
            for item in ("../escape", "/abs", "C:/windows", "con.txt", "a\\b", "a/./b", "a//b", "file:stream",
                         "file.", "a /b", "a/aux.txt", "a/\x00", "a/*.wav", "a/../b"):
                with self.subTest(name=item), self.assertRaises(ValueError):
                    checked_path(home, item)
            archive = home / "fixture.zip"
            info = zipfile.ZipInfo("link")
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            with zipfile.ZipFile(archive, "x") as z:
                z.writestr(info, "target")
            with self.assertRaises(ValueError):
                dist.unpack(archive, home, {"link": "1" * 64})
            self.assertFalse((home / "link").exists())


class UpstreamSelection(unittest.TestCase):
    def test_only_exact_selected_names_go_to_seven_zip(self):
        blob = b"synthetic component"
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work).resolve()
            rack = folder / "rack"
            rack.mkdir()
            credit = "LMMS/Docs/notice with spaces.txt"
            paths = [credit, "LMMS/plugins/foo.dll"]
            files = {path: hashlib.sha256(blob).hexdigest() for path in paths}

            def execute(cmd, **kwargs):
                self.assertEqual(cmd[0:4], ["seven", "x", "-spd", "-scsUTF-8"])
                listing = Path(cmd[4].removeprefix("-i@"))
                target = Path(cmd[5].removeprefix("-o"))
                self.assertEqual(cmd[-1], folder / "upstream.exe")
                selected = listing.read_text(encoding="utf-8").splitlines()
                self.assertEqual(selected, sorted(str(Path(path[5:])) for path in paths))
                for member in selected:
                    dest = target / member
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(blob)

            with mock.patch.object(dist, "seven_zip", return_value="seven"), \
                    mock.patch.object(dist, "run_child", side_effect=execute) as called:
                for bad in ({}, {"Other/a.txt": "0" * 64}, {"LMMS/../bad": "0" * 64},
                            {"LMMS/data/samples/demo.wav": "0" * 64}, {"LMMS/Data/Presets/demo.xpf": "0" * 64},
                            {"LMMS/docs/*.txt": "0" * 64}, {"LMMS/a\nb.txt": "0" * 64}):
                    with self.assertRaises(ValueError):
                        dist.extract_lmms(folder / "upstream.exe", rack, bad)
                called.assert_not_called()
                dist.extract_lmms(folder / "upstream.exe", rack, files)
                called.assert_called_once()
            self.assertEqual((rack / credit).read_bytes(), blob)


class Identity(unittest.TestCase):
    def test_sounds_one_and_two_use_first_and_three_uses_rebuilt(self):
        import perform
        import vst_host
        lock = json.loads(layout.LOCK.read_bytes())
        _, groups = dist.plan()
        self.assertEqual(set(lock["rebuilt"]), {"3"})
        self.assertEqual(set(lock["voices"]), set(lock["rebuilt"]["3"]))
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            (folder / layout.MARK).write_text(lock["tag"])
            with mock.patch.object(layout, "D", folder), mock.patch.object(perform, "D", folder), \
                    mock.patch.object(perform, "_last_build") as fallback:
                for name, first_sha in lock["voices"].items():
                    first = dist.voice_path(name)
                    current = layout.rebuilt_path(name, 3)
                    self.assertEqual(groups["instruments"][first], first_sha)
                    self.assertEqual(groups["sound-3"][current], lock["rebuilt"]["3"][name])
                    self.assertNotEqual(first_sha, groups["sound-3"][current])
                    (folder / current).parent.mkdir(parents=True)
                    (folder / current).touch()
                    for rev in (1, 2):
                        with self.assertRaisesRegex(layout.SetupNeeded, "first"):
                            perform.where(name, rev)
                    (folder / first).parent.mkdir(parents=True)
                    (folder / first).touch()
                    for rev in (1, 2):
                        self.assertEqual(perform.where(name, rev), folder / first)
                    for rev in (3, None):
                        self.assertEqual(perform.where(name, rev), folder / current)
                fallback.assert_not_called()
            # Preserve the old local-only route for hand-built racks, with an explicit warning.
            built = folder / "build/Lark/Lark.vst3"
            built.parent.mkdir(parents=True)
            built.touch()
            with mock.patch.object(perform, "ROOT", folder), mock.patch.object(perform, "D", folder / "manual"), \
                    mock.patch.object(layout, "D", folder / "manual"), \
                    mock.patch.object(perform, "_last_build", return_value=(built, None)), \
                    mock.patch.object(vst_host, "warn") as warn:
                self.assertEqual(perform.where("Lark", 1), built)
                self.assertIn("uses your local build", warn.call_args.args[0])


    def test_unavailable_id_is_never_silently_substituted(self):
        import daw
        import perform
        import plugin_paths

        with mock.patch.object(perform, "load_plugin") as load:
            for name in ("Flint", "fLinT", "paw-flint", "urn:pawmusic:flint", "Flt2"):
                track = {"engine": {"type": "paw", "name": name}}
                before = json.dumps(track)
                for action in (lambda: layout.plugin(name), lambda: plugin_paths.rack_file(name),
                               lambda: perform.instrument(name, binary="external.vst3"),
                               lambda: daw._raw_dependencies(track)):
                    with self.subTest(name=name), self.assertRaisesRegex(ValueError, "No replacement"):
                        action()
                self.assertEqual(json.dumps(track), before)
            load.assert_not_called()

    def test_cli_refuses_old_routes_without_touching_projects(self):
        with tempfile.TemporaryDirectory() as folder:
            old = Path(folder) / "old.zip"
            old.write_bytes(b"untouched")
            for args in (("samples", "restore", "acoustic-v1", old), ("samples", "pack", "acoustic-v1", old),
                         ("instruments", "build", "Flint")):
                with self.subTest(group=args[0], action=args[1]):
                    result = run_paw(*args)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("No replacement" if args[0] == "instruments" else "samples list", result.stderr)
                    self.assertEqual(old.read_bytes(), b"untouched")
                    self.assertEqual(list(old.parent.iterdir()), [old])

    def test_guitar_jobs_require_a_new_explicit_pickup(self):
        import daw
        import guitar
        import perform

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "outputs"
            for fields in ({}, {"pickup": "Flint"}, {"pickup": "Breaker", "effect": "Halo"},
                           {"effect": "Orbit"}):
                with self.subTest(fields=fields), self.assertRaisesRegex(ValueError, "No substitute"):
                    guitar.print_lead([], path, **fields)
                self.assertFalse(path.exists())
            self.assertTrue(daw._raw_dependencies({"engine": {"type": "guitar"}})["external_stack"])
            notes = [[0.2, 72, 0.72, 103, 48, 0]]
            with mock.patch.object(perform, "where", side_effect=layout.SetupNeeded("absent")) as find:
                with self.assertRaises(layout.SetupNeeded):
                    guitar.print_lead(notes, path, pickup="Breaker")
                find.assert_called_once_with("Breaker", sound=3)
            self.assertFalse(path.exists())

    def test_explicit_stack_uses_pinned_breaker_and_records_each_layer(self):
        import guitar
        import numpy as np
        import perform
        import soundfile as sf

        # Substitute only the Windows hosts. Exercise the real MIDI layers, amps, room and files.
        played = []

        def play(name, messages, length, *, binary):
            self.assertEqual((name, binary), ("Breaker", selected))
            self.assertTrue(any(message.type == "note_on" for message in messages))
            played.append(name)
            times = np.arange(guitar.n(length)) / guitar.S
            sound = 0.1 * np.sin(2 * np.pi * 370 * times) * np.exp(-6 * times)
            return np.column_stack((sound, sound))

        def space(preset, stereo):
            self.assertEqual(preset, perform.preset("chains", "Hearth"))
            self.assertEqual(stereo.shape[1], 2)
            return stereo.copy()

        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "print"
            selected = Path(folder) / "sound-3" / "Breaker.vst3"
            with mock.patch.object(perform, "where", return_value=selected) as where, \
                    mock.patch.object(perform, "play", side_effect=play), \
                    mock.patch.object(perform, "chain", side_effect=space):
                parts = guitar.print_lead([[0.2, 72, 0.72, 103, 48, 0]], output, pickup="Breaker")
            where.assert_called_once_with("Breaker", sound=3)
            receipt = json.loads((output / "performance.json").read_text(encoding="utf-8"))
            self.assertEqual((receipt["pickup"], receipt["sound"], receipt["stack"], receipt["effect"]),
                             ("Breaker", 3, "Furnace", "Hearth"))
            self.assertEqual(len(played), len(receipt["voices"]))
            self.assertGreater(len(played), 1)
            self.assertEqual(set(parts), {"Stack", "Room", "Return"})
            for name, audio in parts.items():
                samples, rate = sf.read(output / (name + ".wav"))
                self.assertEqual(rate, guitar.S)
                self.assertEqual(samples.shape, audio.shape)
                self.assertEqual(samples.shape[1], 2)
                self.assertTrue(np.isfinite(samples).all())
                self.assertGreater(np.max(np.abs(samples)), 1e-6)

    def test_external_effect_must_be_trusted(self):
        import perform
        with mock.patch.object(perform, "fx", Path("relative.vst3")), mock.patch.object(perform, "load_plugin") as load:
            with self.assertRaisesRegex(FileNotFoundError, "absolute"):
                perform._vst({"vst": "ValhallaSupermassive"})
            load.assert_not_called()


if __name__ == "__main__":
    unittest.main()
