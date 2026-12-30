---
name: pawmusic-studio
description: Set up, verify and operate a portable pawmusic Studio checkout on Windows x64.
version: 2.0.0
license: MIT
metadata:
  hermes:
    related_skills: [pawmusic-producer, pawmusic-guitar, pawmusic-mix-check]
---

# Run a portable Studio

For music sessions start the installed Studio connector, select the intended project and keep Follow visible. Use the connector’s supported operations for project edits, playback and rendering. Leave the user’s other checkouts, racks and session files alone. This guide also covers testing a standalone development checkout using synthetic material.

## Installation

1. Read [Studio setup](../../STUDIO.md) and [component credits](../../THIRD_PARTY.md). Use a new local folder and clear `PAWMUSIC_HOME` in the setup shell. Check Node with `.\setup.cmd --check-node`.
2. Run `python -B Tools/paw.py studio plan` to inspect the pins before installing. Provide an exact, complete cache for offline installation. Use `.\setup.cmd` for the first install or an update to a managed rack. On an unexpected lock, file, instrument ID or environment, stop and preserve both copies.
3. With `$p = ".\.venv\Scripts\python.exe"` run `& $p -B Tools/paw.py studio check`. The next check, `& $p -B Tools/paw.py studio prove`, actually prints audio and tests the mix path. Read the resulting receipt and reopen the saved test session. Record which plug-ins ran and which checks remain unavailable.
4. Use only a trusted local path for optional external plug-ins. Never fetch a missing proprietary plug-in or choose a replacement automatically. A file hash identifies the binary. Separate permission is needed to redistribute it.

## Session work

Recover a specific version before editing. Listen through the boundary of the affected section. Establish which track carries the foreground and which effects have their own returns. Print synchronized faders to a new version, compare at a fixed listening level and check both the end of the last note and the full tail. Reopen through Studio and confirm the same version and routing. A change to the rack deserves a separate test copy.

## Further instructions

- [Build and check a sample instrument](references/sample-instruments.md)
- [Verify a Studio handoff](references/studio-handoff.md)
- [Choose a built-in processor](../pawmusic-mix-check/references/built-in-tools.md)
