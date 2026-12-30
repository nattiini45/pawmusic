"""Python refuses a sound core from another version, and agrees with the Studio page about which is current."""

import re
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "Tools"))
import core_host  # ty: ignore[unresolved-import]  # Tools on sys.path


class CoreVersion(unittest.TestCase):
    def test_the_committed_core_is_the_one_recorded(self):
        core = core_host.Core()
        recorded = (ROOT / "engine/interface.txt").read_text(encoding="ascii").strip()
        self.assertEqual(core.interface(), recorded)
        page = (ROOT / "integrations/minimax-code/miniapp/client/core-version.js").read_text(encoding="utf-8")
        self.assertEqual(re.search(r"CORE_INTERFACE = '(\w+)'", page).group(1), recorded)

    def test_another_version_is_refused(self):
        data = core_host.WASM.read_bytes()
        with tempfile.TemporaryDirectory() as tmp:
            for i, (old, new) in enumerate([(b"paw_errors", b"paw_errorz"), (b"paw:tape", b"paw:tapf")]):
                self.assertIn(old, data)
                other = Path(tmp) / f"{i}.wasm"
                other.write_bytes(data.replace(old, new))
                with self.assertRaisesRegex(core_host.CoreUnavailable, "different versions"):
                    core_host.Core(other)


if __name__ == "__main__":
    unittest.main()
