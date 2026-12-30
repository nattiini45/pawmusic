# pawmusic

[Install the pawmusic Studio plugin for Codex](integrations/minimax-code/README.md#install-in-codex) to co-create in the open Studio and watch changes in Follow. [Versions, recovery and shared actions](integrations/minimax-code/VERSIONS.md) covers comparing saved mixes, branching, stem recovery and using the same commands from Studio, the CLI and MCP.

The [package map](PACKAGE.md) covers the nine VST3 instruments, their IDs and presets, shared code, effects, hosts and the agent plug-in.

Write in a separate project, print instruments and effects to synchronized stereo tracks and balance the audio in LMMS on Windows x64. Keep each project’s notes, performances, plug-in settings and printed returns together. The saved LMMS session contains audio faders.

## First run on Windows x64

Follow [Studio setup](STUDIO.md#first-run) in a fresh checkout. Install [Node.js 22 or newer](https://nodejs.org/), [uv](https://docs.astral.sh/uv/getting-started/installation/) and [7-Zip](https://www.7-zip.org/). From PowerShell run

```powershell
.\setup.cmd
$P = ".\.venv\Scripts\python.exe"
& $P -B Tools/paw.py studio check
```

Setup verifies the [locked downloads](studio.lock.json) and runs a signal test. Publisher downloads come from LMMS, sfizz, Dragonfly and DPF. Five pawmusic ZIPs contain banks, build inputs, instruments, sound revisions and notices. Setup requires a matching public release or a complete verified cache. View the plan offline with `python -B Tools/paw.py studio plan`.

## Print, mix and reopen

In PowerShell prefix the commands below with `& $P -B`. Use absolute paths outside this checkout for projects and a new destination for each render. See [first prints](STUDIO.md#first-prints) for Breaker through Amber with a separate Hearth or Longhall return.

| Command after `"$P" -B` | Input and output |
| --- | --- |
| `Tools/studio.py play OUTPUT.wav BANK.sfz INPUT.mid` | sfizz plays note events into 48 kHz float stereo. Ensure the MIDI timeline extends past the last note to capture release. |
| `Tools/guitar.py INPUT.json NEW_FOLDER` | Print a new layered performance with the specified pickup and room. |
| `Tools/studio.py project SESSION.mmp TRACKS --bpm BPM` | Create an editable LMMS project from equal-length stereo WAVs at 48 kHz. Absolute references must be regenerated after moving the prints. |
| `Tools/studio.py open SESSION.mmp` | Open the session in the local LMMS editor. Save revisions separately. |
| `Tools/studio.py bounce SESSION.mmp NEW.wav` | Render offline. Check the first intended frames against the printed sum. LMMS may append bar padding. |

### Guitar stacks

Each row in `notes` gives start time in seconds, target MIDI pitch, duration in seconds, velocity, chord root and bend in semitones. Start at 0.05 seconds or later. Leave at least 0.025 seconds between notes. Every generated part, including octave doubles, must stay inside the pickup’s range. For example

```json
{"pickup":"Breaker","stack":"Iron","effect":"Hearth","bpm":95,"seed":97,"notes":[[0.2,72,0.72,103,48,0]]}
```

Iron and Furnace print individual performances and three mix faders (`Stack.wav`, `Room.wav` and `Return.wav`). The separate return uses the clean lead. Choose Hearth or Longhall. Jobs without an explicit supported pickup stop before printing. Keep the original setup with older projects.

### Sample instruments and chains

These four acoustic VST3 instruments are built here from recorded notes and play any MIDI through [perform.py](Tools/perform.py): `Tools/perform.py list` prints them with their parameters and the presets, `play NAME INPUT.mid OUTPUT.wav --preset P` prints one, `chain NAME INPUT.wav OUTPUT.wav` runs a print through an effect chain from `presets/chains`.

| Instrument | What it is | How it is played |
| --- | --- | --- |
| **Cedar** | Nylon-string guitar, every string and fret, three recordings of each | MIDI channel 1 chooses the string by itself; channels 2-7 name the string (low E to high E), and a string stops its own previous note. Channel 10 is the hand landing on the body, velocity is how hard. Controller 74 sets the nail for the strokes that follow (64 as set, 0 flesh only, 127 twice). `thumb` rounds the wound strings, `pluck` moves the stroke towards the fretboard, `nail` adds the brush of the nail, `knock` lets every stroke land on the body, `damp` shortens the ring. `ring` is what the instrument keeps of a stroke once the string has died away (the octave of a wound string, the fundamental of a plain one) and `linger` how slowly that falls; it stays until the note-off, also under later notes on the same string, so a note-off is the left hand letting go. `width` spreads the strings, and the nail's hiss with them, between the two sides. |
| **Willow** | One flute, one breath: concert flute (body 0), tenor recorder (1), a hollow wooden flute voiced note by note (2) | Overlapping notes slur, separate notes are tongued. Controller 11 is the breath (level and colour), the wheel bends two semitones, controller 1 adds vibrato. `air` is the breath noise, `glide` the share of a slurred interval that is travelled audibly. |
| **Walnut** | Finger bass, held for as long as the key | Controller 11 shapes the note, the wheel tunes it. `tone` rolls the treble off, `soft` slows the attack, `mono` keeps one note at a time. |
| **Maple** | Bowed string sections: channels 2-5 are basses, celli, violas, violins | Held notes with section vibrato; a first voicing, not yet used in a production. |

Presets: `presets/instruments/Fireside.json` and `Afterglow.json` (Cedar, the second with the ring of the instrument), `Breath.json` (Willow), `Ground.json` (Walnut); chains `Hearth` (a small wooden room, 0.6 s) and `Longhall` (a long hall, 2.7 s), both all wet for use as returns. Notes land on their sample; the wheel and the controllers reach an instrument once per block of 64 frames (1.3 ms).

For each instrument, `plugins/NAME/bank.py` builds the bank and `plugins/NAME/probe.py` tests it. Portable setup includes the locked build recordings. Check them with `Tools/paw.py studio check`. [Instrument tests](tests/instruments.py) exercise each instrument and [chain tests](tests/chains.py) measure the returns.

[compare.py](Tools/compare.py) measures a print against a reference file over the same stretch: loudness, third-octave spectrum, stereo (whole and in six bands), pitch against time, attacks, level contour and what each file holds that the other lets go (a ringing string, a pad, a tail: every stretch of a second or more where one keeps a pitch 6 dB above the other). Its attack correlation falls to 0.69 when a recording is compared with itself moved by 5 ms: it answers timing to a few milliseconds, not likeness. A long-term spectrum can agree to a decibel while a held tone is missing by fifteen; read the held list before trusting the spectrum.

### Backing and effects

[The palette test](tests/colours.py) shows the API in [palette.py](Tools/palette.py). Pass seconds, BPM and event lists: chugs `(time, key, duration, ring, strength)`, hits `(time, kind, gain, pan)`, bass `(time, root, duration, soft)`, pulses and pads `(time, key, pan)`. Pan runs from −1 to 1. Leave space on both ends for independent pick timing and decays. `tape` slices and reverses the input, `bloom` prints hall reverb, and `dynamics` uses the kick to duck selected parts before bus compression. Balance the prints before mastering.

## Rebuild or diagnose

In an isolated build checkout with UCRT64 `g++` and `objcopy` on PATH, run `Tools/instruments.py build Breaker` or `Tools/instruments.py build Copper`. Each command probes its new output. Use `test NAME` to probe the installed build. Inspect both the signal checks and exit status. Windows signal tests cover the sampler, plug-ins, return isolation and LMMS bounce.

## Headless Producer DAW & Remote Colab Worker

Run the local DAW with `.venv/Scripts/python.exe -B Tools/paw.py`. The optional Colab worker consumes compute units while its VM is running. `remote stop` exits nonzero if the stop fails. Check `colab sessions` before assuming billing has ended.

| Tool | Purpose |
| --- | --- |
| [Tools/paw.py](Tools/paw.py) | Unified producer CLI (`project`, `midi`, `daw`, `ingest`, `remote`, `compare`, `perform`). |
| [Tools/project.py](Tools/project.py) | External Git-versioned song bundle (`song.json`, `memory.md`), branch/snapshot history, and SHA-256 track locks. |
| [Tools/midi_ops.py](Tools/midi_ops.py) | Surgical MIDI & ABC tools (`inspect`, `from-json`/`to-json`, `transpose`, `slice`, `rearrange`, `split`, `merge`, `quantize`, `humanize`, `validate`, `abc-to-midi`). |
| [Tools/daw.py](Tools/daw.py) | Headless 48 kHz stereo DAW engine (`synth`, `paw`, `sfz`, `vst3`, `guitar`, `stem`), parallel return buses, automation, sidechain, gapless loop seams, content-addressed cache, 24-bit FLAC + `render_receipt.json`, optional `.dawproject` / `.mmp` export. |
| [Tools/ingest.py](Tools/ingest.py) | Audio take import, Windows DirectShow mic recording, and offline YIN hum-to-MIDI transcription. |
| [Tools/remote.py](Tools/remote.py) | Auto-discovering client & `google-colab-cli` lifecycle (`start`, `status`, `lego`, `repaint`, `generate`, `transcribe`, `midi-gen`, `stop`, `push-notebook`). |
| [colab/bootstrap_remote.py](colab/bootstrap_remote.py) | 100% headless Colab GPU worker bootstrap executed via `paw remote start --gpu auto\|L4\|A100\|T4` (no browser tab needed). |
| [colab/pawmusic_worker.ipynb](colab/pawmusic_worker.ipynb) | Optional notebook launcher with Drive-cached weights, Background Execution, `cloudflared` tunnel, commercial license gate, and `unassign()` on `paw remote stop`. |

## Open-weight model workflow

[Local model exercises](workflows/open-weight-models/README.md) include an original instrumental ABC/MIDI fixture, validation evidence and optional adapters for operator-provided models. No weights or third-party performances ship with the exercise.

## Producer upgrade

Start with the [session card](skills/producer-desk/references/Session-Card.md) and [field guide](skills/producer-desk/references/Producer-Field-Guide.md). The [operator walkthrough](workflows/producer-upgrade/README.md) connects listening decisions to the pawmusic CLI: four new instruments, approved local source staging, serial amp and contact machines, feedback history and session verification. Nothing here auto-installs plug-ins or changes a song.

## Operator skills

**Where to start:** [identify the exact recording](skills/audio-lifecycle/references/generated-recording-provenance.md) → [rebuild the notes and players](skills/producer-desk/references/rebuild.md) → [trace a phrase across instruments](skills/producer-desk/references/melody-handoffs.md) → [check the printed mix](skills/pawmusic-mix-check/SKILL.md) → [verify a comparison reel](skills/pawmusic-mix-check/references/ordered-reels.md). Each step separates a technical check from a musical decision. For an existing session, start at the first disputed step.

- [Production judgment and signal-path diagnosis](skills/producer-desk/SKILL.md)
- [Private take and feedback history](skills/audio-lifecycle/SKILL.md)
- [Instrumental reconstruction and bounce checks](skills/instrumental-cue/SKILL.md)
- [Blind audition](skills/blind-audition/SKILL.md)
- [Timing and placing optional sound effects](skills/sfx-kit/SKILL.md)
- [Set up and check the rack](skills/pawmusic-studio/SKILL.md)
- [Headless producer DAW and Colab GPU workflow](skills/pawmusic-producer/SKILL.md)
- [Guitar performances and parallel space](skills/pawmusic-guitar/SKILL.md)
- [Transitions and lossless mix checks](skills/pawmusic-mix-check/SKILL.md)
- [Checking transcribed notes against the recording](skills/pawmusic-note-check/SKILL.md)

For a new Hermes installation, review and copy each skill directory into the intended profile’s `skills/media` directory. Do not overwrite distinct local changes. Keep songs, sessions, music-specific scripts, recordings and sample data out of Git.

## Verifying the distribution

[Asset provenance and checks](ASSETS.md) covers the eight tracked binary files, synthetic fixtures, model inputs and reproducible builds. The [release checksums](SHA256SUMS) cover the five Studio ZIP files. Keep each pack's credits with its contents.

## Licence

[MIT](LICENSE) covers the original software and documentation. See [third-party material](THIRD_PARTY.md) and [bank and plug-in credits](licences/studio/NOTICE.md) for individual terms, attributions and external installation boundaries.
