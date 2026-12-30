# Working on pawmusic

## pawmusic song work

When a musician asks to create, recover, arrange, mix, audition, render or export a song, use the pawmusic Studio plugin and its `pawmusic-studio` skill. Keep the intended song open in the musician's existing Studio. Check `get.context`, make changes through Studio MCP with plain-language Follow titles, and verify the loaded song and playback through Studio before reporting the result.

This includes bulk edits, new versions and long jobs. Never substitute scripts, direct song or MIDI file writes, external renders, or an offline build imported at the end. A `studio_say` message alone cannot show an edit. If Studio lacks a needed action, explain the gap and propose adding it to Studio.

These rules apply to work on the musician's projects. Engine and plugin development and isolated test fixtures can use the normal development tools.

### Load the relevant production skills

Before the first audition or edit, read [.agents/skills/pawmusic-workflow/SKILL.md](.agents/skills/pawmusic-workflow/SKILL.md) and open the matching guides under `skills/`. Do this even if the installed plugin lists only `pawmusic-studio`. For example, guitar sound matching needs both `pawmusic-guitar` and `pawmusic-mix-check`. Use the guides for musical judgment. The Studio MCP and Follow rules above govern all song work, including examples in older guides.

## Tests: one command

Run from the repo root with `.venv/bin/python` (`.venv\Scripts\python.exe` on Windows):

| When | Command |
| --- | --- |
| Before every push | `python -B Tools/test_round.py --short` |
| Before a merge or release | `python -B Tools/test_round.py` |
| A slice | `--only py:daw,py:core_eq`, `--skip`, `--list` |

It finds every suite: Rust (`cargo test --release`, `engine/build.py --check`), runnable `tests/*.py`, extras under `skills/`, `workflows/`, `integrations/`, Node (`*.test.mjs`, `tests/edit_client.mjs`), browser (`*.browser.mjs`) and the sound check (`tests/sound_prints.py`). Rust runs first alone; Python and Node run in parallel (`--jobs`, default: machine cores, max 4); browser suites take turns (`browser:tool-controls` in four shards); time-measuring or audio-playing suites run one at a time.
- **Full round** runs everything found.
- **Short round** (`--short`) runs the sound check, the Rust tests and the suites of the changed area, compared with `origin/main` (`--base` or `--files`). A changed path with no rule runs the full round.

Each round writes a receipt in `.paw_cache/test-round/<mode>-<UTC>/` (`receipt.json`/`.md`, `summary.json`/`.md`): exact commit, dirty tree, cores, pass/fail/timeout/skip counts, every suite with time and log, and skips with reasons. Exit is non-zero on failure or timeout. Name commit and receipt in a PR; commit and rerun if dirty. A suite that cannot run here (no Rust, `wasm32-unknown-unknown`, Chrome or sample rack) is listed under "skipped" with its reason, as are tests skipped inside it. Do not delete or silence a failing suite; new suites are found automatically.

## The sound check

`tests/sound_prints.py` compares every tool version in `engine/tools.json` (defaults and ten seeded settings, bit-exact) and exports of small made-up songs through `Tools/daw.py` `render_song` (built-in synths, kit, older pan code, sends/returns, automation, side-chain, loop, wrapped loop tail from an audio stem, two track latencies in one return, song end and FLAC, `Tools/classic_fx.py`, modelled strings, edited clip; 10 ms blocks per channel). Prints are in `tests/sound_prints.json`.

- **An existing print must not move or vanish.** Old songs keep their sound; a real sound change needs a new tool version or synth name, not an edited print.
- **A new print needs a written reason:** `python -B tests/sound_prints.py --write --reason "why"`; `--write` refuses without a reason and refuses to overwrite a moved print. The reason is stored with the prints.
- A core refusal is recorded; if it starts working, they are new and need a reason.
- `python -B tests/sound_prints.py --list` shows coverage and what is not covered here: recorded strings and SFZ (sample rack), built sample instruments, VST3 (`tests/vst_host.py` / `tests/plugin_host.py`) and Live playback (browser `live` suites).

Core prints are bit-exact; export prints compare 10 ms blocks within 2e-5.

## The sound core matches its source

`engine/paw-core.wasm` and `engine/tools.json` are built from `engine/core`: edit the Rust source, run `python engine/build.py`, commit both outputs; do not hand-edit them. Both rounds run `engine/build.py --check` (needs Rust and `rustup target add wasm32-unknown-unknown`) and `tests/native_core.py` runs it too; a missing toolchain is skipped with its reason in the receipt.

## The render cache key

`Tools/daw.py` `_track_cache_key` decides when a cached stem is stale. Every payload field has a test in `tests/cache_key_fields.py`: edit the input, export again, the sound must change. Add a test when you add or change one. `tests/engine_cache_key.py` holds related key and source-fingerprint tests.

## Trees and fixtures

Tests write under per-suite temp folders in the system temp folder, with made-up songs and recordings. No personal paths, real song names or device names in the repository. Uploaded songs are private; never tune code or tests to one.
