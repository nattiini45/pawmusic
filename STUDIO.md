# pawmusic Studio • Windows x64

The checkout holds source, recipes and hashes. The Studio installer checks each archive’s size and SHA-256, then verifies each extracted file. It accepts a complete local cache or assets from the exact published release. No GitHub login is needed.

## First run

Install [Node.js 22 or newer](https://nodejs.org/) on PATH for Studio, the CLI session commands and the connector. In an existing checkout, `.\setup.cmd --check-node` checks this prerequisite without installing the rack.

Set $source to the URL of the trusted pawmusic repository you are installing. Use a trusted checkout on a local disk with a short writable path and at least 12 GB free. Setup runs native programs from the verified packages. Install [Git](https://git-scm.com/download/win), [uv](https://docs.astral.sh/uv/getting-started/installation/) and [7-Zip](https://www.7-zip.org/). In PowerShell, set `$source` to the HTTPS clone URL copied from the verified public repository. Skip the first two commands if already in a fresh checkout.

```powershell
git clone --branch main $source studio
cd studio
.\setup.cmd
```

`main` contains the source. [studio.lock.json](studio.lock.json) pins the asset tag `studio-win64-1`, filenames, byte counts and hashes. Before publication only a previously verified local cache can satisfy these pins. Online setup checks the public repository, tag, asset digest and exact download URL anonymously and stops on a redirect to another repository, an unpublished release or a mismatch.

Start with `PAWMUSIC_HOME` unset. Setup manages only its own `.venv` and `.runtime`. Use a separate checkout for existing projects or a manually provisioned environment. To preview the downloads from Python 3.12 run `python -B Tools/paw.py studio plan`.

## Updating

Close Studio, update the checkout (`git pull`) and run `.\setup.cmd` again. It compares the installed files with [studio.lock.json](studio.lock.json) and fetches only the archives that hold a changed file. It builds the new set beside `.runtime`, checks every pinned file, swaps the two folders by rename and keeps the old set in `.runtime.previous`. Unchanged files are shared between the two, so the kept set costs only the space of what changed. A repeat with nothing to update rechecks the rack and prints a fresh test.

If setup is stopped at any point, one of the two sets is complete: run `.\setup.cmd` again and it finishes. If Windows says a file is in use, close Studio and anything else reading `.runtime`; nothing has changed yet.

Some instruments are rebuilt after their first release. The rebuilt file is installed beside the first one, in `.runtime/NAME/sound-N`, and a track plays it from [sound revision](engine/CONTRACT.md) N. A track of an older song keeps the first build and sounds as it did; new songs, new tracks and a song switched to the newer sound play the rebuilt one.

To go back, run `& $p -B Tools/paw.py studio back`, then check out the code you were on before and keep using it. Running `setup.cmd` from the newer code would update the rack again.

Songs on sound revisions 1 and 2 use the first instrument builds. Sound revision 3 uses the rebuilds. The installation proof plays all nine instruments from both sets. If a managed rack lacks an original, an older song stops with a setup instruction. If a rebuild is absent, a matching local build of the current sources can stand in for that revision. Studio names it when this happens. For an exact recall, restore the pinned files before rendering.

### A rack put together by hand

A manually assembled rack may have used only a developer build for older songs. A warning identifies that build if the released original is missing. Compare against the original project and rack before rendering. Keep any project that uses an unavailable instrument with its original installation. Choose a different sound only on a separate copy.

A rack without a `.studio-distribution` mark stays untouched by default. In a separate copy, `.\setup.cmd --add-only` explicitly requests missing released sound revisions and their notices. Setup checks the new files, leaves existing folders intact and reports any conflict. Keep the original instrument and project together if an older sound is unavailable. No substitute is selected.

The rest of that rack stays yours: setup does not check or update it, and `studio back` has no earlier rack to return to.

### Recovering an interrupted render

Render the same tag again. The OS releases a stopped publisher's lock, and the next complete render replaces the interrupted output. Exports and AI mastering remain blocked until that succeeds. A live writer keeps exclusive access. Leave the permanent `.publish.guard` file in place.

An older empty `.publishing` directory has no verifiable owner. Use a new tag, or close all renderers and workers, back up the tag folder and move only the empty marker directory aside before re-rendering. Never move a marker while a writer could still be active. Keep unknown files and old staging folders for inspection.

### Verifying a release

1. Record the exact source commit, lock, expected notices and checksum list. In a fresh checkout install on a clean Windows x64 machine without GitHub credentials.
2. Verify each file with `studio check`. Run `studio prove`, `tests/accept.py` and the full [test round](AGENTS.md). Reload the test session and compare a second offline install with the first.
3. Require a reviewed new tag for changed archives and a separate source commit for any pin change. Keep earlier sound revisions available.

`PASS: studio signal path` means each of nine VST3s produced non-silent stereo audio and five banks played through sfizz. The test drives Amber and Speaker, renders both Dragonfly returns, writes six equal-length faders to `studio.mmp`, renders in LMMS and compares **all** samples and tail padding to the stem sum (tolerance `5e-5`). Omitting the Amber fader must fail that comparison. It peak-scales and limits the bounce, writes 24-bit FLAC and decodes it back. See `work/studio-proof-*/proof.json`, `master.flac`, `bounce.wav` and `stems/`. These are generated test notes, not a listening verdict, loudness target or song. LMMS edits printed tracks, not live VST3 instances. Keep the directory together; moving it breaks absolute paths in the MMP.

## First prints

In PowerShell, from that checkout:

```powershell
$p = '.\.venv\Scripts\python.exe'
& $p -B Tools/paw.py studio check
& $p -B Tools/paw.py perform list
$demo = (Get-ChildItem work -Directory -Filter 'studio-proof-*' | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
& $p -B Tools/studio.py open "$demo\studio.mmp"
```

Or print a single pickup through a serial amp and a separate wet room. Use new output names; leave silence in the MIDI for tails. Replace the diagnostic score with your own when ready.

```powershell
& $p -B Tools/paw.py perform play Breaker "$demo\Spanish.mid" "$demo\DI.wav" --preset BreakerDI
& $p -B Tools/paw.py machines Amber "$demo\DI.wav" "$demo\Amp.wav"
& $p -B Tools/paw.py perform chain Hearth "$demo\Amp.wav" "$demo\Room.wav"
```

Use **Amp and Room**, not DI as a second dry player. For bass try Axle → Speaker, or Walnut. Copper has its own amp. Pick a voice by articulation, not by whether it is newest. See the [Producer upgrade](workflows/producer-upgrade/README.md) for controlled comparisons and `verify_rack.py --cedar --ixox` for broader checks.

## What comes from where

| Source | Installed or linked |
| --- | --- |
| [LMMS 1.2.2](https://github.com/LMMS/lmms/releases/tag/v1.2.2) | Official win64 installer extracted with 7-Zip, **never executed**. Only the 904 pinned runtime files are extracted. Factory samples, presets, projects and installer helpers are excluded. |
| [sfizz 1.2.3](https://github.com/sfztools/sfizz/releases/tag/1.2.3) and [Dragonfly 3.2.10](https://github.com/michaelwillis/dragonfly-reverb/releases/tag/3.2.10) | Publisher ZIPs. Native SFZ playback and Room/Hall VST3; Hearth and Longhall are wet-only chains. |
| [DPF source](https://github.com/DISTRHO/DPF/tree/4238e1c7f0351bbe488d79f0899c540543ac7583) | Locked headers, sources, utilities and notices from the exact commit; restored to the original Windows line endings. |
| `banks` | FreePats upright, Spanish and direct electric guitar and selected VSCO 2 CE material. |
| `acoustic` | Meta nylon guitar, FreePats Yamaha bass, VSCO flute and VCSL recorder inputs. |
| `sources` | Shinyguitar, Swagbass and Ixox Flute for rebuilding the sample instruments. |
| `instruments` | Nine initial VST3s, Copper build inputs and notices. |
| `sound-3` | Nine separately installed sound revisions. All five pawmusic archives include [credits](licences/studio/NOTICE.md) and relevant licence texts. |

See the [licences and credits](THIRD_PARTY.md), [vendor and bank sources](sources.json), [archive and plugin pins](studio.lock.json), [base file hashes](runtime.lock.json), [acoustic hashes](locks/acoustic-v1.lock.json) and the [selection logic](Tools/studio_dist.py). The installer does not trust a filename or a release tag by itself.

## FFmpeg

pawmusic does not ship or install [FFmpeg](https://ffmpeg.org/download.html). It runs the `ffmpeg` on PATH as a separate program to import and record audio, to write FLAC renders, and for two effects that older songs name:

| Effect | FFmpeg needs | Check |
| --- | --- | --- |
| `MP3Compressor` | the `libmp3lame` encoder | `ffmpeg -encoders` lists `libmp3lame` |
| `PitchShift` | the `rubberband` filter | `ffmpeg -filters` lists `rubberband` |

A full build has both, for example `winget install "FFmpeg (Essentials Build)"` on Windows or the `ffmpeg` package of Ubuntu. Builds that leave out GPL parts have no `rubberband`. When a song uses one of these effects and the part is missing, the render stops before writing anything and names the effect and the part. The effect is never skipped or replaced, and earlier renders stay as they are. A different FFmpeg version renders the affected tracks again.

## Optional components

- **Note check** (which of a track's notes a recording supports) downloads ONNX Runtime and Spotify's Basic Pitch model from the Studio once you confirm the size: about 17 MB on Windows, 28 MB on Linux. It needs 64-bit Python 3.12 and runs on this computer. See the [note check skill](skills/pawmusic-note-check/SKILL.md) for what it gets wrong.
- Existing sessions can refer to an independently installed local plug-in. `PAWMUSIC_SUPERMASSIVE` selects the absolute path of a user-installed external effect subject to the same plug-in trust checks. Setup never downloads it.
- **[SFX Kit](https://github.com/wyzowl/sfx-kit/tree/92780e7ab0cdfb557497a988089c47f46e8c7412)** is separate optional Foley; see [SFX workflow](skills/sfx-kit/SKILL.md). [Model weights](workflows/open-weight-models/README.md), remote workers and music projects are not studio dependencies.

## Offline, troubleshooting and recovery

- Run `python -B Tools/paw.py studio plan` to inspect the five Studio filenames and the four upstream sources. Use the exact filenames in `studio.lock.json`, including `DPF.zip`. Install with `.\setup.cmd --cache "D:\PawCache" --offline`. This option covers Studio archives. Provision Python and wheels first, or also set `UV_OFFLINE=1` with a populated uv cache.
- For a separately managed environment, provision 64-bit Python 3.12.13 and the packages pinned in `requirements.txt` without modifying another environment. Run that interpreter with `-B Tools/paw.py studio install` instead of `setup.cmd`. `studio check` verifies installed files; `studio prove` rechecks and produces another test. No network is needed for either. `studio install` also accepts `--cache` and `--offline`.
- A mismatched cache file must be set aside and independently checked. If an upstream archive changes, verify the release, commit, member list and every extracted byte before updating the lock. A 404 can mean an asset has yet to be published. Windows DLL errors may require the [Microsoft x64 runtime](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist).
- Only complete, verified files are promoted. After an interruption check the rack and rerun `studio prove`. Roll back to a separate earlier checkout with its original rack if needed.

## Checking a clean checkout

The [portable workflow](.github/workflows/portable.yml) lists the exact suites and commands for a clean environment with Git, Python 3.12, the pinned Python dependencies, Node 22.x and FFmpeg. It uses temporary songs, inert plug-in fixtures and a loopback worker. No rack, model downloads, GPU, cloud credentials or previous Studio settings are required. Set `PAWMUSIC_TEST_PYTHON` to the Python executable when running outside the checkout's virtual environment.

Run `node integrations/minimax-code/tests/versions.browser.mjs` separately with Chrome or Edge to exercise playback and the shared dashboard, `node integrations/minimax-code/tests/timeline-scroll.browser.mjs` to check that a tap on a track's M or S keeps the page in place on a phone and a desktop viewport, and `node integrations/minimax-code/tests/track-save-failure.browser.mjs` to check that a rejected mute or solo shows beside the track name and clears once it saves. `node integrations/minimax-code/tests/follow.browser.mjs` drives the follow view with an agent working and checks that following writes nothing. Use Windows for the console visibility, drive and junction checks. The Windows rack checks are a separate manual release step on a provisioned workstation. Run `python -B Tools/paw.py studio prove`, `python -B tests/instruments.py` and `python -B tests/fx_host.py` with the verified rack. A skipped native effect check provides no evidence about installed effects.

The [binary inventory](assets.json) identifies the files shipped in source control. The five Studio archives have a separate [checksum list](SHA256SUMS). A valid file digest confirms integrity. The [credits and licences](THIRD_PARTY.md) explain the terms for each component.

## Maintaining the distribution

Build each voice with `Tools/instruments.py build NAME` in a clean build tree. `perform` prefers installed versions over fresh builds; the build probe opens the new file directly. With approved inputs staged and `PAWMUSIC_HOME` unset, `Tools/package_studio.py NEW_DIRECTORY` reads the probed `.latest` pointers and the file allowlists. It writes the four ZIPs and candidate lock **outside Git**, never uploads. Review rights, notices, file set and digests before cutting a new version. Update the version constants and asset names together, commit the reviewed lock, use a new immutable tag and test a fresh clone from the actual release. Keep existing release assets immutable.

To ship changed instruments without touching the first builds, build them with `instruments.py build NAME`, then run `python -B Tools/package_studio.py NEW_DIRECTORY --sound N --release studio-win64-M` (add instrument names to pack only those). It writes `studio-sound-N.zip` and a candidate lock that records which sources each file was built from; `tests/distribution.py` fails while an instrument's sources differ from that record. N is the sound revision that is still open (engine/CONTRACT.md). Upload the ZIP to the new release **before** the lock reaches `main`, or setup finds nothing to fetch.

Rebuild the wheel lock with `uv pip compile --no-header --generate-hashes --only-binary :all: --python-version 3.12.13 --python-platform x86_64-pc-windows-msvc requirements.txt` when pins change.
