# Build and check a sample instrument

Use `Tools/paw.py perform list` for the current inventory, [the package map](../../../PACKAGE.md) for the identifiers and `Tools/paw.py samples check acoustic-v1` for acoustic inputs. The pickup sources have separate locks. Run `Tools/paw.py sources check Breaker` and `Tools/paw.py sources check Axle` after portable setup.

In a clean developer checkout, use `Tools/instruments.py build NAME` with UCRT64 on PATH. The recipe creates a bank, then the native build and probe must both succeed. Test the installed build separately using `Tools/instruments.py test NAME`. Compare a short attack, held note, note-off, pitch movement and release. A new interpretation must use a distinct revision. Preserve old projects’ instrument IDs and revisions. Never copy a changed binary over a pinned one.
