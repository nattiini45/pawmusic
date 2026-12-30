"""PACKAGE.md matches the tree: roles, IDs, shared code, presets and release. No runtime, network or built plug-in required."""

import json
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import perform  # ty: ignore[unresolved-import]  # Tools on sys.path
import studio_dist  # ty: ignore[unresolved-import]  # Tools on sys.path

PLUGINS = ROOT / "plugins"
COMMON = PLUGINS / "common"
MAP = (ROOT / "PACKAGE.md").read_text(encoding="utf-8")
RELEASE = "studio-win64-1"


def defines(path):
    found = re.findall(r"^#define\s+(DISTRHO_PLUGIN_\w+)\s+(.+?)\s*$", path.read_text(encoding="utf-8"), re.M)
    return {key: value.strip('"') for key, value in found}


def role(info):
    synth = info.get("DISTRHO_PLUGIN_IS_SYNTH") == "1"
    inputs = int(info.get("DISTRHO_PLUGIN_NUM_INPUTS", "0"))
    if synth and inputs == 0 and info.get("DISTRHO_PLUGIN_WANT_MIDI_INPUT") == "1":
        return "instrument"
    if inputs > 0:
        return "audio effect"
    if info.get("DISTRHO_PLUGIN_WANT_MIDI_OUTPUT") == "1":
        return "MIDI effect"
    return "unknown"


def instrument_problems(name, info):
    """Everything perform.names() finds is played as an instrument, so anything else here is misrouted."""
    problems = []
    if role(info) != "instrument":
        problems.append(f"plugins/{name} is not an instrument ({role(info)}), but discovery would play it as one")
    if info.get("DISTRHO_PLUGIN_NAME") != name:
        problems.append(f"plugins/{name} declares the name {info.get('DISTRHO_PLUGIN_NAME')!r}")
    if info.get("DISTRHO_PLUGIN_NUM_OUTPUTS") != "2":
        problems.append(f"plugins/{name} is not a stereo instrument")
    if info.get("DISTRHO_PLUGIN_BRAND_ID") != "Pwmc":
        problems.append(f"plugins/{name} left the pawmusic brand ID")
    return problems


def preset_problems(stem, data, instruments):
    problems = []
    if data.get("name") != stem:
        problems.append(f"preset {stem} is named {data.get('name')!r}")
    if data.get("instrument") not in instruments:
        problems.append(f"preset {stem} targets {data.get('instrument')!r}, which is not an instrument")
    if not isinstance(data.get("params"), dict):
        problems.append(f"preset {stem} has no params")
    return problems


def chain_problems(stem, data):
    problems = []
    if data.get("name") != stem:
        problems.append(f"chain {stem} is named {data.get('name')!r}")
    if "instrument" in data:
        problems.append(f"chain {stem} names an instrument; instrument settings belong in presets/instruments")
    stages = data.get("stages")
    if not isinstance(stages, list) or not stages:
        problems.append(f"chain {stem} has no stages")
    for stage in stages or []:
        if len({"fx", "vst", "vst_path"} & set(stage)) != 1:
            problems.append(f"chain {stem} has a stage that is not exactly one effect: {sorted(stage)}")
    return problems


def table(section):
    block = MAP.split(f"<!-- {section}:start -->", 1)[1].split(f"<!-- {section}:end -->", 1)[0]
    rows = [line.strip().strip("|").split("|") for line in block.strip().splitlines()[2:]]
    return {re.sub(r"[*`]", "", cells[0]).strip(): [re.sub(r"[*`]", "", c).strip() for c in cells[1:]] for cells in rows}


def names_in(cell):
    return set() if cell in ("none", "own") else {part.strip() for part in re.split(r",|\band\b", cell) if part.strip()}


def direct_users(file):
    """Instruments whose plug-in includes a shared header, or whose bank or probe imports a shared module."""
    users = set()
    for name in perform.names():
        folder = PLUGINS / name
        if file.endswith(".hpp"):
            texts = [(folder / (name + ".cpp")).read_text(encoding="utf-8")]
            pattern = r'^#include "' + re.escape(file) + '"'
        else:
            texts = [p.read_text(encoding="utf-8") for p in (folder / "bank.py", folder / "probe.py") if p.is_file()]
            pattern = r"^(?:import|from)\s+" + re.escape(file.removesuffix(".py")) + r"\b"
        if any(re.search(pattern, text, re.M) for text in texts):
            users.add(name)
    return users


class PackageMap(unittest.TestCase):
    def setUp(self):
        self.names = perform.names()
        self.instruments = table("instruments")

    def test_role_rules_catch_misrouted_plugins(self):
        effect = {"DISTRHO_PLUGIN_NAME": "Probe", "DISTRHO_PLUGIN_IS_SYNTH": "0", "DISTRHO_PLUGIN_NUM_INPUTS": "2",
                  "DISTRHO_PLUGIN_NUM_OUTPUTS": "2", "DISTRHO_PLUGIN_BRAND_ID": "Pwmc"}
        midi = dict(effect, DISTRHO_PLUGIN_NUM_INPUTS="0", DISTRHO_PLUGIN_WANT_MIDI_INPUT="1", DISTRHO_PLUGIN_WANT_MIDI_OUTPUT="1")
        self.assertEqual(role(effect), "audio effect")
        self.assertEqual(role(midi), "MIDI effect")
        self.assertTrue(instrument_problems("Probe", effect))
        self.assertTrue(instrument_problems("Probe", midi))
        self.assertTrue(preset_problems("Probe", {"name": "Probe", "instrument": "Hearth", "params": {}}, self.names))
        self.assertTrue(chain_problems("Probe", {"name": "Probe", "instrument": "Cedar", "stages": [{"fx": "Gain"}]}))

    def test_discovery_finds_only_instruments(self):
        self.assertTrue(self.names)
        for name in self.names:
            with self.subTest(name=name):
                self.assertEqual(instrument_problems(name, defines(PLUGINS / name / "DistrhoPluginInfo.h")), [])

    def test_no_folder_escapes_discovery(self):
        folders = {p.name for p in PLUGINS.iterdir() if p.is_dir()}
        self.assertEqual(folders - set(self.names), {"common"}, "every plugins/ folder is an instrument or the shared code")
        self.assertEqual([p.name for p in PLUGINS.iterdir() if p.is_file()], [])

    def test_map_lists_every_instrument_with_its_ids(self):
        self.assertEqual(sorted(self.instruments), self.names)
        seen = set()
        for name, (_, _, _, _, ids) in self.instruments.items():
            info = defines(PLUGINS / name / "DistrhoPluginInfo.h")
            with self.subTest(name=name):
                self.assertEqual(ids, f"{info['DISTRHO_PLUGIN_URI']} · {info['DISTRHO_PLUGIN_UNIQUE_ID']}")
                self.assertNotIn(info["DISTRHO_PLUGIN_URI"], seen)
                self.assertNotIn(info["DISTRHO_PLUGIN_UNIQUE_ID"], seen)
                seen |= {info["DISTRHO_PLUGIN_URI"], info["DISTRHO_PLUGIN_UNIQUE_ID"]}

    def test_shared_code_is_mapped(self):
        for name, (_, core, _, _, _) in self.instruments.items():
            with self.subTest(name=name):
                self.assertEqual(names_in(core), {f for f in ("paw.hpp", "pickup.hpp") if name in direct_users(f)})
        common = table("common")
        self.assertEqual(sorted(common), sorted(p.name for p in COMMON.iterdir()))
        for file, (_, used) in common.items():
            with self.subTest(file=file):
                self.assertEqual(names_in(used) & set(self.names), direct_users(file))

    def test_presets_route_to_instruments(self):
        grouped = {name: set() for name in self.names}
        for file in sorted((ROOT / "presets/instruments").glob("*.json")):
            data = json.loads(file.read_text(encoding="utf-8"))
            with self.subTest(preset=file.stem):
                self.assertEqual(preset_problems(file.stem, data, self.names), [])
                grouped[data["instrument"]].add(file.stem)
        for name, (_, _, presets, _, _) in self.instruments.items():
            self.assertEqual(names_in(presets), grouped[name], name)
        for file in sorted((ROOT / "presets/chains").glob("*.json")):
            with self.subTest(chain=file.stem):
                self.assertEqual(chain_problems(file.stem, json.loads(file.read_text(encoding="utf-8"))), [])
                self.assertIn(file.stem, MAP)

    def test_documented_tool_files_exist(self):
        for guide in ("README.md", "STUDIO.md", "PACKAGE.md", "ASSETS.md"):
            raw = (ROOT / guide).read_text(encoding="utf-8")
            names = re.findall(r"`(Tools/[a-zA-Z0-9._/-]+\.py)(?=`| )", raw)
            self.assertTrue(names, guide)
            for name in names:
                with self.subTest(guide=guide, name=name):
                    self.assertTrue((ROOT / name).is_file())

    def test_release_matches_the_lock(self):
        lock = json.loads((ROOT / "studio.lock.json").read_text(encoding="utf-8"))
        self.assertEqual(lock["tag"], RELEASE)
        self.assertEqual(sorted(lock["voices"]), sorted(studio_dist.VOICES))
        for name, (_, _, _, release, _) in self.instruments.items():
            self.assertIn(name, studio_dist.VOICES)
            self.assertEqual(release, RELEASE, name)

    def test_every_plugin_file_is_accounted_for(self):
        import layout

        owned = {path for voice in studio_dist.VOICES for path in layout.source_files(voice)}
        owned.update(PLUGINS / voice / "probe.py" for voice in studio_dist.VOICES)
        owned.update(PLUGINS.glob("*/README.md"))
        owned.update(PLUGINS.glob("README.md"))
        owned.add(COMMON / "pickup_probe.py")
        files = {path for path in PLUGINS.rglob("*") if path.is_file() and "__pycache__" not in path.parts}
        self.assertEqual(files, owned)
        self.assertEqual(set(self.instruments), set(studio_dist.VOICES))


if __name__ == "__main__":
    unittest.main()
