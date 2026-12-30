# pawmusic package map

What pawmusic ships, sorted by **role** (what a component does in a song) and kept apart from its **format** (how it is built and loaded). Every pawmusic plug-in built here is a VST3 *instrument*. There is no pawmusic VST3 effect and no MIDI-effect plug-in. The effects are engine processors and preset chains, listed in their own sections below.

Folders stay where they are because their paths are contracts. See [why nothing moved](#why-the-folders-stay). [tests/package_layout.py](tests/package_layout.py) checks this map against the tree, the plug-in headers, the presets and the release lock.

## Instruments: VST3

Source in `plugins/NAME/`, one folder per instrument. `Tools/instruments.py`, `Tools/perform.py` and Studio discover any folder holding `NAME.cpp` and treat it as an instrument. Every header declares a synth with MIDI input, no audio input and a stereo output. The VST3 class identity comes from the brand `Pwmc` and the unique ID below, so these IDs must never change: hosts and saved sessions recall the plug-in by them.

<!-- instruments:start -->
| Instrument | Plays | Shared core | Presets | Release | URI · unique ID |
| --- | --- | --- | --- | --- | --- |
| **Axle** | Electric bass, neck pickup, sampled | `pickup.hpp` | AxleDI | studio-win64-1 | `urn:pawmusic:axle` · `Axl1` |
| **Breaker** | Electric archtop guitar, magnetic pickup, sampled | `pickup.hpp` | BreakerDI | studio-win64-1 | `urn:pawmusic:breaker` · `Brk1` |
| **Cedar** | Nylon-string guitar, every string and fret | `paw.hpp` | Afterglow, CedarStudy1A, CedarStudy1B, CedarStudy2A, CedarStudy2B, Fireside | studio-win64-1 | `urn:pawmusic:cedar` · `Cdr1` |
| **Copper** | Guitar with its own drive, cabinet, wah and echoes | own | none | studio-win64-1 | `urn:pawmusic:copper` · `Cpr1` |
| **Lark** | Two sampled winds: transverse flute and tenor recorder | `paw.hpp` | Linnet, Skylark, Wren | studio-win64-1 | `urn:pawmusic:lark` · `Lrk1` |
| **Maple** | Bowed string sections | `paw.hpp` | none | studio-win64-1 | `urn:pawmusic:maple` · `Mpl1` |
| **Pipit** | Generated whistle voice, not sampled | `paw.hpp` | Finch, SplitCane | studio-win64-1 | `urn:pawmusic:pipit` · `Ppt1` |
| **Walnut** | Finger bass | `paw.hpp` | Ground | studio-win64-1 | `urn:pawmusic:walnut` · `Wln1` |
| **Willow** | Flute with one breath: concert flute, tenor recorder, hollow wooden flute | `paw.hpp` | Breath | studio-win64-1 | `urn:pawmusic:willow` · `Wlw1` |
<!-- instruments:end -->

Each instrument folder holds the plug-in (`NAME.cpp`, `DistrhoPluginInfo.h`) and its build tooling: `bank.py` builds the sample or wave bank, and `probe.py` must pass before a build counts. Axle and Breaker also lock their recordings in `samples.json`. Optional `README.md` files describe how to play the instrument.

### Shared instrument code: `plugins/common/`

<!-- common:start -->
| File | Kind | Used by |
| --- | --- | --- |
| `paw.hpp` | C++ DSP: bank reader, zones and voices | Cedar, Lark, Maple, Pipit, Walnut, Willow, and `pickup.hpp` |
| `pickup.hpp` | C++ DSP: single-take monophonic pickup voice | Axle, Breaker |
| `bankkit.py` | Bank build tooling: trim, tune, level, loop, write | Cedar, Lark, Maple, Walnut, Willow, and `pickup_bank.py` |
| `pickup_bank.py` | Bank build tooling for the pickup instruments | Axle, Breaker |
| `pickup_probe.py` | Probe tooling for the pickup instruments | Axle, Breaker |
<!-- common:end -->

## Audio effects

None of these is a pawmusic plug-in. They process audio inside the engine.

- **Effect chains, preset content.** `presets/chains/`: Hearth (small wooden room) and Longhall (long hall), both all wet for returns. `builtin:room`, `builtin:hall` and `builtin:plate` live in `BUILTIN_CHAINS` in `Tools/daw.py`. A chain's stages are pawmusic's built-in effects (`fx`), a named third-party VST3 (`vst`) or a trusted VST3 file (`vst_path`).
- **Engine processors, Python.** `Tools/machines.py` provides the Amber, Heat and Speaker pickup paths and the Splice contact return. `Tools/palette.py` handles tape, bloom and dynamics. `Tools/guitar.py` prints Iron and Furnace stacks from an explicit Breaker pickup, with Hearth or Longhall as the separate return. `Tools/ai_master.py` provides optional mastering.
- **External VST3 effects.** Studio installs the locked Dragonfly package directly from its publisher. Other trusted plug-ins can be supplied by the user. No proprietary effects ship here.

## MIDI effects

There is no MIDI-effect plug-in. Offline MIDI edits (transpose, slice, rearrange, split, merge, quantize, humanize, ABC import) are `Tools/midi_ops.py`.

## Formats, wrappers and hosts

- **Format.** VST3 only, Windows x64, wrapped with DPF. DPF is pinned in `runtime.lock.json` and installed into the runtime at `Copper/vendor/DPF`. There are no CLAP, AU or LV2 builds.
- **Build.** `Tools/instruments.py build | test | install NAME` compiles with g++ and objcopy, probes the result, and installs only a probed build.
- **Hosts.** `Tools/plugin_host.py` is pawmusic's own VST3 host for instruments and effects, one `pawhost` process per loaded plug-in; it is built from `Tools/pawhost/` on first use with the pinned `ziglang` compiler into `.runtime/pawhost/`. `Tools/perform.py` plays the built-in instruments through it. The built-in effects (`fx` stages) are pawmusic's own: `Tools/classic_fx.py` and `Tools/classic/classic_fx.cpp`, built on first use with the same compiler into `.runtime/classic_fx/`. Two of them, `MP3Compressor` and `PitchShift`, are made by the [installed FFmpeg](STUDIO.md#ffmpeg). `Tools/daw.py` renders songs. Its track engines are `synth`, `paw` (a built-in instrument by name), `sfz`, `vst3`, `guitar` and `stem`. `Tools/vst_host.py` hosts external VST3 instruments and `Tools/fx_host.py` runs a chain in its own process. `Tools/plugin_paths.py` admits external VST3 and SFZ files only from operator-trusted folders. Built-ins are admitted only by registered name.

## Distribution and installed layout

- Release `studio-win64-1` carries the nine instruments marked above. `VOICES` in `Tools/studio_dist.py` lists them, and `studio.lock.json` pins each binary's SHA-256 and every archive.
- An installed instrument lives at `<runtime>/NAME/NAME.vst3/Contents/x86_64-win/NAME.vst3` (`plugin()` in `Tools/layout.py`), with `<runtime>` being `PAWMUSIC_HOME` or `.runtime`.
- The lock lists separate instrument builds by sound revision. Setup keeps those versions side by side and checks the notices in each pack.

## Content and locks

`presets/instruments/` holds one JSON file per instrument preset, named for the preset, with an `instrument` field naming its target. Studio and `perform.py --preset` read them there. `presets/chains/` holds the effect chains above. `locks/`, `sources.json`, `runtime.lock.json` and `studio.lock.json` pin the recordings, upstream inputs and downloads.

## Agent plug-in: not an audio plug-in

`integrations/minimax-code/` is the **pawmusic Studio** plug-in for Codex and MiniMax Code: the dashboard, Node server, MCP server, Python bridge and skill. `.agents/plugins/marketplace.json` installs it from that path. It drives the engine and contains no instrument or effect.

## Operator material

`skills/`, `workflows/` and `colab/` contain guides, exercises and an optional remote GPU worker.

## Why the folders stay

- The connector, Python commands and native builds share one source tree. Check relative paths and update tests together when moving files.
- Installed paths, release members and their hashes are pinned in `studio.lock.json` and the published release.
- `plugins/NAME/NAME.cpp` is the discovery rule for the instruments CLI, `perform.py`, `rack_file` and Studio. `presets/instruments` and `presets/chains` are read by path, and the marketplace entry points at `integrations/minimax-code`.

## Adding a component

- **An instrument** gets its own `plugins/NAME/` with `NAME.cpp`, `DistrhoPluginInfo.h` (synth, MIDI in, no audio in), `bank.py` and `probe.py`, plus a row in the table above with new, unique IDs.
- **An effect** must not go in `plugins/`: discovery there would route it as an instrument. A chain goes in `presets/chains/`. A processor goes in the engine. A future effect plug-in needs its own discovery path first.
- Keep the package map, its regression tests, licence notices and release pins current.
