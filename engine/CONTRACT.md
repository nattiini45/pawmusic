# The sound core: tool contract

One Rust core in `engine/core/` builds to one WebAssembly file, `engine/paw-core.wasm`. The export runs it in Python (`Tools/core_host.py`), Live runs the same file in the browser. `engine/tools.json` is written by the build from the core and lists every tool and control.

```
python engine/build.py           build both files
python engine/build.py --check   fail unless both match the source byte for byte
cd engine/core && cargo test --release
```

Rust 1.99.0 with `wasm32-unknown-unknown` (`rust-toolchain.toml`). The only crate is `libm`, pinned.

## Adding a tool

Every planned tool has one reserved line in `tools/mod.rs` and one stub file. You edit only your tool's file (and new files beside it). Replace the stub, keep the name `DEFS`. A stub is refused in songs with "… is not built yet".

| Tool | File | Part |
| --- | --- | --- |
| `paw:trim` | `trim.rs` | the worked example, not listed in Studio or for agents |
| `paw:eq`, `paw:comp`, `paw:gate`, `paw:strip`, `paw:multiband` | own files | C |
| `paw:drive`, `paw:reverb`, `paw:delay` | own files | B |
| `paw:limit` | `limit.rs` | A |
| `paw:room` | `room.rs` | F |
| `paw:amp`, `paw:bassamp` | `amp.rs` (the circuit and voicings in `amp_dsp.rs`) | later |
| `paw:rider` | `rider.rs` | E |
| `paw:string_detail` | `string_detail.rs` | MIDI-guided pick contact, fret movement and short string reflections. Use `notes_from` to follow a MIDI part or leave it out to detect attacks from audio. |
| `paw:clip`, `paw:tape`, `paw:dither`, `paw:low`, `paw:width`, `paw:smooth`, `paw:deess`, `paw:transient`, `paw:align`, `paw:breath`, `paw:chorus`, `paw:ringmod`, `paw:chop`, `paw:filter`, `paw:cabinet`, `paw:media`, `paw:vocoder` | own files | later |

Built files are not committed by tool work; they are rebuilt when parts are merged.

### A definition (`tool.rs`)

`Def { kind, version, label, status, controls, groups, key, meters, auto, make }`

- **Controls:** `Control::linear`, `log`, `switch`, `choice`, each with name, label, unit, range, default, step and one sentence of help. `.fixed()` forbids automation. `.structural()` means a change builds a new instance (it may change the delay). A name is permanent: songs and automation use it.
- **Groups:** repeated controls such as bands. `keyed: true` gives every item its own key input.
- **Version:** raise it when the sound changes and keep the old entry in `DEFS`, so old songs keep their sound.
- **Status:** `Ready` is offered to people and agents, `Reference` runs but is not listed, `Stub` is refused.

The core already provides, for every tool: `bypass`, `mix`, `scope` (stereo, mid, side, left, right, and attack or sustain: only the start of each sound, or only the rest), and with `auto.level` also `auto_level` and `out_db`. It also does automation, 10 ms smoothing of knob moves, delay matching and the guard against bad numbers (the tool is bypassed, Live goes on, the export stops). A tool that needs Mid/Side per band does that itself.

### The processing trait

- `latency()`: fixed delay in samples. Only structural controls may change it.
- `reset()`: forget everything heard.
- `update(params)`: called when a value changed.
- `process(io)`: at most 16 samples (`CHUNK`), cut on a grid of the song position. A piece is also cut where a host block ends, so what a tool works out once for a piece it must work out on the grid (`io.frame` a multiple of 16) and keep, or host block sizes change the sound.
- `load(data)`: optional. The stage's recording (`data.sound`, stereo at 48 kHz) and notes (`data.notes`, in song samples), handed over once after `make` and again when the notes change. The only place besides `make` to allocate. See *Recordings and notes*.
- `measures_twice(params)`: optional. True when the tool only behaves as it will in playback once a whole pass is stored (it places something from the values, or follows the stored loudness). See *Automatic level*.
- `settled()`: optional. True when silent input can only give silent output from now on: nothing delayed or ringing is left and more silence changes nothing. The core then skips `process` while the input is silent and no key is connected, so set meters to their resting values before saying yes.

A tool whose `bypass` is fully on and not automated is not run at all: only its delay costs. It is reset, and when switched back on it is fed for twice its delay (a filter that long is full only then) before the bypass fades out. Keep an idle tool cheap: avoid copies of 100 bytes or more on the audio path (`memory.copy` is a call in some hosts) and do nothing per sample that has no effect.

In `Io`: `left`/`right` in place, `params.get/was/item` and `ramp(control, i)` for moving gains per sample, `key()` and `item_key(group, index)` (already delay-matched, `None` when unconnected), `meters` (one value per name in `Def::meters`), `frame` (song position), `quarter` (samples per quarter note at the song's tempo, for times in note values), `own_gain_db` (on a track's tools: that track's fader level at `frame`, automation included, -120 while muted or left out by a solo; 0 on returns and the master; a fader move does not measure automatic values of the track's own tools again), `auto`.

Rules inside `update` and `process`: no allocation, no locks. Use the functions in `math.rs` for `sin`, `exp`, `pow`, `log10` and the like, so every build gives the same bits. Filter in `f64`, flush tiny values (`math::flush`). The rate is 48 kHz.

### Automatic level

With `auto: Auto::LEVEL` the core measures loudness before and after the tool (BS.1770 weighting, 100 ms steps) and keeps them equal; you write nothing. For values per band set `Auto::lanes` and in `process` call `io.auto.record(lane, i, before, after)` and apply `io.auto.gain(lane, i, 0.0)` for lanes `1..=lanes`. `io.auto.input_lufs(0, i)` gives the loudness of the tool's input around this position, for thresholds that follow the input.

**The stored values know the whole song.** A new passage starts where the input level (3 dB or more), or the correction the tool needs (1.5 dB or more), is different for a bar and the change happens between two beats. A single hit or a swell starts none. Within a passage the correction moves at most 0.5 dB in a bar and the passage as a whole comes out as loud as it went in. At a change it takes 10 ms: before the first sound of a louder passage, after the last loud sound ahead of a quieter one. `input_lufs` follows the same passages. `paw_lanes` lists the change positions in samples (`jumps`). The running estimate, used only while measuring and right after a knob move, has no passages.

**From sound revision 3** (of the stage). The correction reaches ±60 dB, the most a compressor's Range takes away; before it stopped at ±24 dB and a tool that cut deeper came out quieter. A passage of the whole tool is matched in integrated loudness as a meter reads it (400 ms blocks, gated 10 LU under their mean); a band's lane keeps its energy, so the bands add up. A step that a change or a beat cuts goes to the side that holds most of its sound, and a new correction needs the two bars taken whole to differ as well as their beats. Where the need jumps by 8 dB or more, a cut step is measured only with a side that is clearly louder going in, and the jump is also looked for in the steps that lie wholly inside the beats: after the tool such a step can be all one side's sound. A step is silent when it is 50 dB under the loudness of what goes in, or under -100 LUFS (dither), not under a fixed -70 LUFS, so a quieter recording is followed the same, and `follow_input` follows down to -100 LUFS. `input_lufs` has passages of its own, split only where the level that goes in changes (`input_jumps` in `paw_lanes`): a following threshold then hears the same level in every pass and in playback, whatever the tool does to the sound. A tool that splits and also has `auto_level` on works out the whole tool's correction from the bands' final ones, with no further pass: step by step it records what it sent out, the bands added up without their corrections and what each correction turns (`AutoBus::record_split`), so scope, mix, solo and bypass count as they were at each moment.

**A second pass where one is not enough.** When a tool answers yes to `measures_twice`, `paw_solve` returns 1: the host plays the whole song through the same instance once more and calls `paw_solve` again. In that pass the stored values are replayed and every levelled tool records again (`io.auto.recording()` is true while `io.auto.replay` is too), so a following threshold and the levels measured after it are right from the first bar of a new passage. A tool that places something from stored values during that pass places it again once `recording()` is false. Songs without such a tool are heard once.

**Each tool behind the finished one before it (revision 2).** A tool's **rank** is the number of tools that apply measured values on the longest way to it, through chains, sends and keys (a bypassed or removed tool applies none, and a tool of revision 1 has rank 0). `paw_solve` stores the values of one rank at a time and returns 1 until the last is stored, so the host's `while paw_solve` loop plays the song once per rank and every tool is measured on the sound it will really get. A chain of two levelled compressors takes one extra pass. Revision 1 songs are heard as often as before.

**Measured once.** The values of a pass are kept beside the song (`.paw_cache/levels/`, `Tools/levels.py`), named after the engine, what the core reads of the song (`levels.READ`) and the stems heard, so a new title, section or loop setting does not measure again. Both hosts look there before measuring and keep what they measured: the export through `core_host.render(store=…)`, Live through `POST /api/levels`. An unchanged song is therefore not measured again when it is opened or exported, and Live hands kept values to the audio thread one tool at a time. Values that arrive while sound is playing are moved to over 1 s (`auto::TAKE_OVER`) instead of switched to; after a jump they are there at once, so the export is matched from the next jump or a second later (tails take their own time). Measuring rests while the sound thread is losing sound (`client/core-live.js`).

**The same values in Live and export, also after a jump.** Values depend only on the song position. While a song is being measured they are a running estimate built from earlier steps. The export then makes one pass over the whole song from its first sample, `paw_solve` computes the values, and the render replays them. Live runs the same pass in a worker (`client/core-measure.js`) over the same stems with the same file, and hands the values to the audio thread as numbers (`paw_lanes`, `paw_lane_load`): read as text there, one multiband tool of a four-minute song took up to 60 ms, many blocks' worth. A jump resets sound state (delay lines, envelopes) but not stored values. Proof: `integrations/minimax-code/tests/live.core.browser.mjs` records the core in Chrome during real playback and compares it with the export sample for sample, from bar 1 and after a jump, and shows that it differs without the stored values. A knob move switches the tool and everything it feeds back to the estimate until the pass has run again. A Play that starts while a long pass is still running (more than 3 s) uses the estimate until the values arrive.

Loudness for people and agents: `paw_lanes` holds the input loudness and the correction per step of every levelled tool (after = before + what the correction removes); `paw_analyze` and `paw_analysis` give the loudness per step of every output.

### Testing alone (`testkit.rs`, feature `testkit`)

`render(song, inputs, frames, options)` runs a song as the export does. `one_tool(kind, params, extra, keyed)` writes a small song. `sine`, `noise`, `stereo`, `max_difference`. The rules every tool keeps: `check_bypass`, `check_neutral`, `check_delay`, `check_start_position`, `check_bad_input`, `check_sweep`. Each returns an error text; show once with a planted fake that your check can fail.

## Sound revisions: old songs keep their sound

A correction that changes what an existing song exports reaches that song only when someone asks for it. There is one mark for this, the **sound revision**, a whole number in the field `sound`:

- **On the song.** `"sound": 2`. A song without it is revision 1. New songs get the newest (`project.SOUND_REVISION`, `tools::SOUND` in the core, `sound` in `tools.json`; a test keeps them equal).
- **On a stage.** Wins over the song's for that stage. Studio and the agent set it on a tool they put on an older song (added, ducking, or a saved setting), so that tool works as tools do now and the rest of the song keeps its sound.

A song whose built-in tools, or whose own ceiling in the core, play a revision after 1 is saved as song format 3 (`project._song_format`), so a copy of pawmusic that would play them the old way says so instead. So is a song with a master `limiter` of `fixed_gain`, or with a compressor movement added since (`punch_steady`, `punch_late`, `warm_hold`, `warm_glue`) on a compressor, a band or a kept state.

A stage without `v` takes the newest version of its tool that existed at its revision (`since` per version in `tools.json`, from `tools::SINCE`). So `{"fx": "paw:limit"}` in an old song stays the tool it was.

**Choices between sounds.** A choice control with `lines` (one per value, in `tools.json`) is a choice between sounds: Studio puts it on the face of the card with the line under it, and agents read the lines from the tool list. `names`, in the same order, is what each value is called where its own word says nothing (`tuning` `one` is "Plain"); songs keep the value, so a name can change without changing a song. With `follows` (another choice control) `names` and `lines` hold one row per value of that control: the saturation tunings are named per character. New values are only ever added at the end of `values`. The value `earlier` plays the version of the tool before this one, sample for sample and with that version's defaults (`earlier_defaults` where they differ); the core resolves it when it reads the stage. Switching between sounds while playing crosses over once the new one has built up: a reverb keeps the old tail for a quarter of its decay (at most 2 s) and the playing filter the old cutoff for a quarter of a second, so the change is heard that much later and nothing drops out.

**Which mark a correction follows:**

| The correction is in | It is gated by |
| --- | --- |
| a tool's own processing | a new version of the tool, listed in `tools::SINCE` |
| what the core or a host does around a stage (Mix and scope, its automatic level, how its switches move, the tempo a printed tool hears) | the stage's revision (`Stage::sound`, `project.sound_of(song, stage)`) |
| anything outside any stage, in the core or in a host (the mix itself, what an export does with the loop) | the song's revision (`song.sound`, 1 when absent, `project.sound_of(song)`) |

A change that cannot alter what an existing song exports (a gap during play, speed) needs no mark.

**Numbers.** A revision is closed once it is on main: the next change of sound takes the next number, raises `tools::SOUND` and `project.SOUND_REVISION`, and adds a line here.

| Revision | What changed |
| --- | --- |
| 1 | The sound before revisions. |
| 2 | Each pull request that adds to it lists it here. |
| 2 | `paw:limit` 3: no low-pass in front. Versions 1 and 2 cut at 0.45 of the sample rate, -10.9 dB at 22 kHz; version 3 passes every sample that needs no reduction. Its longer detector holds the ceiling against content up to 23.5 kHz and takes the low-pass's delay, so the latency is the same. The song's own master ceiling (`master.ceiling_db` with `limiter: true_peak`) plays the same way (song). |
| 2 | **Tools that split into bands** (`paw:multiband` and `paw:clip` with two or more bands, `paw:limit` with four, `paw:low`, `paw:width`, `paw:drive` with bands, mono below in `paw:strip`): Mix, the channel scopes and ranges blend with the sound turned the way the split turns it (stage). |
| 2 | `paw:low` 2, `paw:width` 2, `paw:drive` 2: the split runs from the start, so nothing drops out when a control first leaves rest. |
| 2 | **Automated switches, choices and Bypass** hold each value until the next point; Bypass then fades over 10 ms (stage). Before, they slid through everything between two points. |
| 2 | `paw:comp` 2, `paw:multiband` 2: the automatic attack and release and the following threshold are set on the song's 16-sample grid, so where the host's blocks fall changes nothing. |
| 2 | **Chains of levelled tools**: each is measured behind the final level of the tools before it (stage). See *Automatic level*. |
| 3 | The built-in synths, pluck and drum kit play in the core, recorded strings read cleanly above their pitch, Maple fades a taken voice, Maple and Walnut follow the sustain pedal and Copper's echo follows the tempo (*Built-in instruments*). |
| 3 | **pawmusic's plug-in instruments** play the build made with the current sample reader and sources; an older track keeps the first build (`studio.lock.json` under `rebuilt`). |
| 3 | Exports: built-in tools printed around older effects or plug-ins hear the song's tempo, metre and automation (before: returns and the master printed them in 4/4 bars of one second with no automation, tracks in 4/4). A loop export cuts recordings and held notes at the loop end when the loop says so (`loop.past_end`, below), and a loop tail longer than the loop keeps coming round. |
| 3 | `paw:tape` 2 and `paw:filter` 2: far fewer false tones. Version 2 of the tape has `detail`: `clean` (default), `finest` (eight times oversampled, about 1.5 times the computing) and `earlier`; the filter's has `smooth` (default) and `earlier`. |
| 3 | `paw:limit` 4: the gain holds through low notes and the kick's peak is rounded off (`low_end` `kick_rounded`), so it adds 1192 samples of delay where version 3 adds 119, and it stops getting louder a few LU sooner. `kick_whole` leaves it to the gain, `bass_apart` limits under 140 Hz on its own; both add 646 samples; `earlier` is version 3. The song's own master ceiling plays `kick_rounded` unless `master.low_end` names another (song). On a song below revision 3, choosing `earlier` for the ceiling removes `low_end`, so the song's own revision decides what plays. |
| 3 | `paw:reverb` 2: the tail spreads eight ways into still lines with a turning mixer (`tail` `in_tune`), so it is dense from the start and in tune; `drifting` and `open_start` move the lines as version 1 does, read without added noise; `earlier` is version 1. |
| 3 | Length and pitch of a clip are made by the method that suits its recording, not by the one-voice pass. |
| 3 | **Automatic level** is right however deep a tool cuts and however quiet the recording is (stage). See *Automatic level*. |

**The end of a looped export.** The loop has a stored choice, `loop.past_end`: `cut` ends recordings (with a 5 ms fade) and held notes where the loop ends, so only what the effects and instruments ring on wraps round to the start; `ring` lets them carry on into the loop tail and over the start. New songs are made with `cut`, and `{op:'sound'}` sets it on a loop without a choice; a loop saved without one rings, as before. Studio offers it beside the loop bars as "At the loop end". A recording or note that is cut, and anything still sounding where the tail ends (`tail_wrap_s`), is named in the render's warnings. From revision 3 a tail longer than the loop keeps coming round instead of being dropped after one length. The loop is played once: compressors and limiters start it cold, unlike Live.

**A clip carries its own mark.** `sound` on a clip says which revision its length and pitch are made by; without it the clip keeps the one-voice pass, whatever the song's revision. Clip editing puts the newest on a clip the first time its stretch, transpose, pitch line or note timing changes, and when a method is picked for it, so a clip that was already stretched or transposed keeps its sound and every other one gets the new methods. See *Clip length and pitch*.

**Switching an old song over** is `{op:'sound'}` in the mix edit (the agent, and Studio through the same edit). It sets the song's `sound` to the newest, drops `sound` from every stage, puts it on the clips that were stretched or transposed before, and moves a stage whose `v` is the version its old revision would have picked to the version the new one picks; a stage held on an older version stays. It is one Undo step, and it is refused while a channel with built-in tools is locked. While a built-in tool or the song's own ceiling plays an earlier sound, Studio says so in one line above the arrangement (`status.earlier_sound`); its button sends the same operation.

**Hosts that build a song of their own for the core** carry the revision along: `native_tools.marked(chain, song)` puts it on the stages of a chain that runs away from its song (printed stems, printed returns, the older master path), and `native_mix.py` copies `sound` with the tempo. A printed stem's cache key holds the marked chain, so switching prints it again.

An older copy of pawmusic does not know the field: it plays a marked song the old way and refuses a stage that carries `sound`. A core refuses a revision newer than its own.

## Clip length and pitch

From revision 3 a clip holds `method`: `auto` (or nothing), `chords`, `smooth`, `waveform`, `drums` or `voice`.

| Method | What it does | For |
| --- | --- | --- |
| `chords` | What rings goes through a phase-locked vocoder, what hits is moved by waveform match and keeps its pitch | chords, whole mixes, played lines |
| `smooth` | Everything through the phase-locked vocoder | pads and held sound where attacks matter little |
| `waveform` | Everything by waveform match, as beat lock does | exact attacks on simple material |
| `drums` | Hits are laid down as recorded on the new grid; a longer gap carries the ring on | drum loops and one-shots |
| `voice` | The one-voice pass: notes, correction, formants, harmonies | one sung line |

`auto` is `voice` where only that can do the edit (correction, note changes, formants, harmonies), else what the recording was heard as when the clip was first switched, kept in `heard` (`drums`, `voice` or `chords`) so a later trim or split does not change the method. A beat-locked clip on a method other than `voice` gets its tempo change and its stretch in one pass.

`paw_clip_voice_range` makes any stretch of the result on its own, bit for bit that stretch of the whole, so a host can print the part under the playhead first. `paw_clip_method` says which method a clip is made by.

## The song file

Built-in tools are stages in the existing `fx` list of a track, a return (`chain`) or the master.

```json
{ "fx": "paw:comp", "id": "comp-1", "v": 1, "bypass": false, "mix": 1.0, "scope": "stereo",
  "auto_level": true, "out_db": 0,
  "params": { "threshold_db": -18,
              "bands": [ { "id": "b1", "db": 3, "key": { "track": "Kick" } } ] },
  "key": { "from": [ { "track": "Kick", "tap": "post", "gain_db": 0 }, { "return": "Hall" } ],
           "combine": "max", "lo_hz": 40, "hi_hz": 120 },
  "link": "drums" }
```

- `fx` and `id` are required. `id` is unique in its chain. `v` defaults to the newest the stage's sound revision has (see *Sound revisions*).
- `params` holds the controls by name and each group as a list of items with their own `id` (no dots).
- An unknown field or control, or a value out of range, is refused with the valid names or the range.
- A key is one source (`{"track": …}` or `{"return": …}`) or `from` a list. `tap`: `pre` (before its tools), `post` (after its tools, default), `fader` (after fader, pan, mute and solo). `gain_db` weighs a source (-60 to 24). `combine`: `max` (loudest wins, default) or `sum`. `lo_hz`/`hi_hz` limit what the detector hears (10 to 22000).
- Stages with the same `link` name share one detector: the sum of each member's key, or its input if it has none.
- A stage with a key, a link or a keyed item starts with `auto_level` off unless the song sets it, so a duck is not levelled away.

Automation keeps the existing form and adds the tool's id, so a lane follows its tool: `{ "stage": 1, "tool": "comp-1", "param": "threshold_db", "points": [[8, -18], [12, -24]] }`. Always write both; `tool` wins. Items are addressed as `bands.b1.db`.

### Ranges of frequencies

Any tool can be kept to up to six ranges of frequencies:

```json
"ranges": [ { "id": "r1", "lo_hz": 200, "hi_hz": 2000, "wet": 1.0, "edge_oct": 0.33, "solo": false } ]
```

- Every field but `id` has the default shown, except that `lo_hz` and `hi_hz` default to 20 and 20000. A range from 20 reaches the bottom and one up to 20000 the top. `edge_oct` is the width of each edge in octaves, centred on its frequency, where the level is half.
- The core cuts the ranges out with one linear-phase filter and gives the tool only that part. The output is the whole sound plus what the tool changed, so a tool that changes nothing passes every sample, bit for bit in the `stereo`, `attack` and `sustain` scopes, and ranges that meet add up to all of it. What the tool adds outside the ranges (harmonics, a reverb's tail at its own frequencies) is heard.
- `wet` is how much of the tool's change a range gets. The tool hears every range whole, so what drives dynamics and saturation does not depend on it. What the tool adds outside the ranges is heard at the largest `wet`.
- `solo` on any range plays only the soloed ranges, processed.
- The automatic level is measured and matched on the part alone, so what lies outside keeps its level. Keys are delayed to stay in time with the part.
- One range adds 2047 samples of delay, two or more add 4094 (a second filter shares out the change), delay matched like any tool's. Going between none, one and several ranges restarts the tool; moving a range while playing fades to the new filter over about a third of a second. Ranges can't be automated.

Ranges work with every `scope`.

**Tools that split into bands** turn the phase of the sound they leave alone (their bands add back flat in level, not in time). From revision 2 whatever the core blends with such a tool's output is turned the same way first: the untouched sound of Mix, the side of a scope the tool is not given, the whole sound round its ranges. A tool that changes nothing then gives the same sound at every Mix, scope and range: its own, flat in level, and no longer sample for sample the input. Linear phase turns nothing. A tool gives the core this through `Tool::unchanged`. A split tool that filters the sound only once a control leaves rest would drop out while it fades over, so `paw:low`, `paw:width` and banded `paw:drive` split from the start in their version 2. Bypass still passes the input itself.

### Effects side by side

Stages one after another each hear what the one before made. A stage with `"beside": true` stands side by side with the stage before it instead: both hear the same sound, what each changes in it is added, and the next stage hears the result. Any number can stand side by side, each with its own ranges, mix, bypass and key. Their delays are matched to the sample. The first built-in stage of a chain, or the first after a plug-in, can't be `beside`.

### Recordings and notes

Two tools carry more than controls. The core takes both with the song and never reads a file.

- `"file": "rooms/hall.wav"` on `paw:cabinet`: an impulse response, a path inside the song folder, at most 10 s. It replaces the built-in cabinets and rooms. The host registers it with `paw_sound` before `paw_load`; a name that was not registered is refused. Registering the same samples under the same name again keeps the tool running; other samples rebuild it. Sounds no loaded stage names are forgotten at the next load.
- `"notes_from": "<track id>"` on `paw:vocoder`: the MIDI track whose notes it plays, clips included. The host reads them and hands the core `"notes": [[beat, beats, pitch, velocity], …]` (quarter notes from the song's start, MIDI pitch and velocity); a stage may also hold `notes` itself. The core turns beats into samples from the song tempo, so a jump and a straight run agree. Without notes the synth holds the `note` and `chord` controls.

In Python, load songs inside `native_tools.song_data(song_folder)` and both are filled in; `render_song` does. The file is converted to 48 kHz in one place (`native_tools.sound_file`, kept in `.paw_cache` as raw floats), and Live fetches the same bytes (`kind=sound`), so both hosts convolve the same samples. A changed file or note track makes a printed stem and an export stale.

### Which tools run live

A chain splits after its last stage that is not built in. Everything before is printed into the stem (built-in tools there run through the core offline, and can't use keys or links). The built-in tools after it run live, and the raw stem does not contain them.

## The whole mix

The core runs tracks, faders with their volume and pan automation, sends, returns, the older side-chain (`master.sidechain`), the master chain, the master fader and the true-peak limiter in both hosts when the master chain holds no plug-in and one of these is true:

- `master.mix` is `"core"`,
- the master chain or a return chain has a built-in tool,
- a built-in tool on a track has a key, a link or a keyed item.

`paw_layout` says so in `whole_mix`. Every other song's mix renders as before, up to its ceiling (below). In a whole mix the export's stems, returns and master are the core's outputs sample for sample, and Live plays the core's master.

- **A return with plug-in effects** can't run in the core. The core puts out what the tracks send it (`send`), the export prints the effects over that and feeds it back (input `return`). The render stores the printed sound in the cache (`raw_returns` in the receipt) and Live feeds the same. It holds what the render heard: a fader, send or mute change reaches it at the next render, and a solo that leaves a heard track out silences it in Live. A tool can't listen to such a return.
- **Export only:** the `maximizer` limiter, reference matching, loudness normalising and the loop's tail wrap run after the core's master. Live does not play them.

### The song's own ceiling outside the whole mix

A mix that runs outside the core ends in the core's limiter too when the song's ceiling is a true-peak one (`limiter: true_peak` with `ceiling_db`) and the song plays sound revision 3 or says what happens to low notes (`project.ceiling_in_core`). The export runs that limiter alone on the finished sum, after the master's older effects and fader. Live runs it at the end of its output stage's effects (`client/ceiling.js`), and the stage's own −1 dBTP limiter does not limit a second time behind a ceiling at or below −1 dB, here or in a whole mix. A song of an earlier sound keeps the older limiter, which Live does not play. `low_end: earlier` is exactly the older limiter in the export; Live plays the core's earlier limiter for it, which only comes near.

Studio's song answer says what a song's export ends in, as `status.export_ceiling`, from the function the export itself uses (`daw.ceiling_stage`): `{stage}` with `none`, `core_limiter` (and its `low_end`), `true_peak` (the older limiter), `maximizer`, or whichever other limiter the song names.

The limiter counts what lasts in milliseconds from where it starts. Live therefore delays the ceiling's input by under 128 samples and starts the core again on a millisecond of the song at each transport start, so both hosts give the same samples.

### Repeating an export

With caching on, `Tools/native_mix.py` groups tracks connected by keys or linked detectors. Independent groups run in parallel from the first frame. Each return still receives the sends in song order, on the original sample clock. The master receives the aligned stems and returns in the same order. A measuring pass can produce different samples from the replay; the cache keeps both when a downstream measurement needs them. The assembled level curves still go to `.paw_cache/levels` for Live.

Changing only a send redoes that return and the master, not the track. Changing a tool redoes its track group and the returns and master it feeds. The keys cover the actual input samples, ordered graph, song timing, engine code and core binary. A separate entry covers final peak protection for the same normalized input and limits. `use_cache=False` bypasses both. An older side-chain, a key crossing a return, a printed plug-in return, external tool data or different stored levels keeps the original whole graph in charge. So does a second measurement request in a song with tools of revision 1. In a song of revision 2 or later, each part is measured on the finished sound of the parts feeding it, in as many passes as it needs; a part with newer tools that is fed levelled sound inside a song that also has older ones keeps the whole graph.

`.paw_cache/processed` holds disposable checksummed float samples and their measurements. Missing or damaged entries are rebuilt. Renders trim the least recently used entries to 2 GiB per song folder; a large graph can run without this cache. Track and meter work uses at most half the logical CPUs, capped at eight workers (one on a single CPU). WAV and FLAC can be staged together, but neither is published before both succeed.

Studio's idle cleanup can share one allowance across the two private Follow copies. It skips a copy being prepared, keeps files still offered for streaming by a running Studio session, and checks duplicate source files against the song or a kept blob before removing them. The original song, history, blobs and finished comparison mixes are outside that cleanup.

## The string instruments

A MIDI track with `"engine": {"type": "strings", "name": "recorded" | "modelled", "preset", "bank", "path", "tuning", "settings"}` is played by the core (`core/src/strings/`), not by a plug-in. `Tools/string_parts.py` resolves the choice, reads the bank's SFZ and calls:

1. `paw_strings_open` with the whole part: notes and controls in samples, the settings, the tuning and, for `recorded`, the bank's regions. The plan (`plan.rs`) gives every note a string, a fret and pick, hammer or slide, and says which recordings it needs.
2. `paw_strings_sample` once per recording, at 48 kHz, mono or stereo.
3. `paw_strings_run` until the song's length is filled, then `paw_strings_close`.

A part with `"v": 2` (a current instrument) widens the recorded strings' sample reader when a note sounds above its recording, so nothing folds back. The `high_notes` setting picks its length: `clear` 24 zero crossings a side, `soft` 8, which rounds off the very top.

The part is planned from its start and rendered as one stem, so a note's string never depends on where playback begins. Chance comes from each stroke's time, pitch and string, so renders repeat exactly. `paw_strings_run` allocates nothing. The settings of each instrument are in `tools.json` under `strings`; a changed core marks the stems stale.

## Built-in instruments

The synth waves (`sine`, `triangle`, `square`, `saw`, `pad`, `sub_bass`), the pluck and the drum kit are one code (`core/src/synth/`) for the export and Studio's note preview, and are meant for playing from a keyboard later.

**Which version a track plays.** The mark is the sound revision, on the instrument (`engine.sound`) or else on the song (`project.sound_of(song, engine)`; current from `project.INSTRUMENT_SOUND`). A track of an older song is marked when it gets another instrument or is given a variant, so new choices play the current version and the rest keeps its sound. Older tracks, and a copy of the engine without the core, render in Python (`daw.render_builtin_synth`). `{op:'sound'}` moves every instrument with the song.

**Interface** (`synthabi.rs`; one instrument is open at a time):

| Function | Purpose |
| --- | --- |
| `paw_inst_open` | `(json_ptr, len) -> 0 or 1`: `{"name": "saw", "params": {…}}`; the reason is in `paw_inst_text` |
| `paw_inst_events`, `paw_inst_capacity` | Where the next block's events go, and how many fit |
| `paw_inst_run` | `(frames, count) -> 0 or 1`: the next `frames` (at most 4096) with the first `count` events |
| `paw_inst_buffer` | Interleaved stereo of that block, 48 kHz |
| `paw_inst_close` | Done |

An event is seven f64: `at` (samples into the block, in order), `kind` (0 note on, 1 note off, 2 pitch wheel, 3 controller), `channel`, `key` (pitch or controller number), `value` (velocity, wheel -1 to 1, controller 0 to 127), `id` (a note's off names its on), `variation`. Nothing has to be known ahead: an event may arrive in the block in which it happens.

- The wheel reaches two semitones; it, CC 7 and CC 11 move to a new value over 144 samples from the event. CC 64 holds released notes, CC 120 stops a channel's sound and CC 123 releases it.
- 128 notes sound at once. One more takes the quietest released voice, or the oldest, which fades over 4 ms.
- Channel 10 (number 9) plays the drum kit whatever the instrument; drum hits ignore note-off.
- `variation` sets one stroke apart from others of its pitch. Both hosts use the note's place in its source (`floor(start_beat * 960 + 0.5)`), so renders and previews draw the same. At one sample hosts order controls, then releases, then strokes.

**Variants** (`params`, the first is the default; `paw_describe` lists them under `instruments`):

| Setting | Values |
| --- | --- |
| `tone` (saw, square) | `warm`, `full`, `clean` |
| `attack` (pluck) | `touch`, `alive`, `steady` |
| `kit` | `touch`, `classic`, `big` |

Their names and one-line descriptions, with those of the plug-ins' and strings' settings, are in `miniapp/client/names.json`; Studio and `studio_instruments` list them from there. Every instrument with a current version also plays the earlier one in any song: its own `sound` set below `INSTRUMENT_SOUND`. Such a mark was chosen, so it does not make Studio offer to move the song, and `{op:'sound'}` keeps it on a song that already plays current instruments.

`seed`, `attack_s` and `release_s` work as before. The current pluck is always in tune: a pluck set to `tuning: original` keeps the earlier pluck, and choosing an `attack` puts it back in tune.

**Plug-in instruments.** `Maple`, `Walnut` and `Copper` take their current versions from rebuilt plug-ins. In theirs `Maple` and `Walnut` follow CC 64 as `Cedar` does; `Maple` also fades a voice taken for a new note. `Maple`'s `fade` knob lengthens that fade from 3 ms (0) to 20 ms (1). Copper's current version sets its `echo` knob to 1 (dotted eighth and eighth; 2 is quarter and dotted eighth, 0 the fixed times) and is then told the song's clock. With an older binary the knob is absent and nothing changes.

## The key graph

The core builds one graph of all tracks, returns and the master (`graph.rs`):

- One source to any number of tracks, any number of sources to one, per tool and per band.
- Chains: an already lowered track is the next source (tap `post`).
- The order is sorted from the connections, so the order in the song doesn't matter. A circle is refused: "A circle can't be played: Bass Compressor listens to Kick; … Remove one of these." A `pre` tap closes no circle.
- Every path is delayed to match the longest one that reaches the same node, to the sample. All stems come out aligned; hosts remove the total.
- No limit on tracks, targets, sources, group members or chain length.
- A muted or unsoloed track still keys before its fader; the render and Live keep its stem. A muted key of the older side-chain lowers nothing.
- A return that runs in the core can key any tool, as a track can; return and master tools can have keys and links.

## Hosts

The core is plain functions with no imports (`abi.rs`). Text goes in through `paw_alloc`, comes out through one buffer (`paw_text_len`). The core reads the song itself, so both hosts understand it the same way. Both hosts also refuse a core other than the one they were written with: `build.py` records a fingerprint of the core's function names and tool table in `interface.txt` and in the page's `core-version.js`. After merging two changes to the core, run `build.py` again.

| Function | Purpose |
| --- | --- |
| `paw_abi`, `paw_describe` | Version; the tool table |
| `paw_load`, `paw_layout`, `paw_unload` | Build the graph (running state carries over), list inputs, outputs, tools |
| `paw_rest` | Nothing is being played any more (the tails have run out), so the next load takes over at once. A host that renders offline calls it before every load |
| `paw_sound` | `(name_ptr, len, data_ptr, frames) -> 0 or 1`: register interleaved stereo at 48 kHz for a stage's `file`, before `paw_load`; `Core.sound` in Python, `core.sound` or `core.load(song, [[name, samples]])` in JavaScript |
| `paw_input`, `paw_output`, `paw_run` | 128-sample buffers, one block |
| `paw_hold`, `paw_tap`, `paw_tap_delay` | `paw_hold(input, on)` leaves a track's tools alone and takes its input as their finished sound; `paw_tap(input)` is that sound from a second instance, on the same frames, and `paw_tap_delay(input)` how many samples its tools lag it. A chain held and then run again starts clean |
| `paw_seek`, `paw_jump`, `paw_position` | Position with reset, position without reset (loop wrap) |
| `paw_loop` | The loop that is playing. The core wraps each part of the graph when the sound from before the wrap has come through its delays, also inside a block |
| `paw_set`, `paw_fader` | Knob move, fader move (`read`: 1 keeps the song's volume automation, 2 its pan automation) |
| `paw_meters`, `paw_errors`, `paw_error_count` | Meters, bypassed tools |
| `paw_measures_twice`, `paw_measure_again` | For a host that measures the parts of a song apart: whether any tool asks for a second pass, and hearing a part's next pass as one although its own tools do not ask. |
| `paw_needs_measuring`, `paw_solve`, `paw_lanes`, `paw_lanes_load` | Automatic values |
| `paw_numbers`, `paw_lane_load` | The same, one lane as numbers, for the audio thread |
| `paw_analyze`, `paw_analysis` | Loudness per step |
| `paw_eq_curve` | `(stage_ptr, len, freqs_ptr, count, out_ptr) -> 0 or 1`: the response of a `paw:eq` stage (its song JSON, optionally with `"moves"`, dB per band) as left, right, mid and side dB per frequency; `Core.eq_curve` in Python |
| `paw_picture` | `(stage_ptr, len, positions_ptr, count, out_ptr, room) -> numbers per position, or 0`: what a `paw:chorus` (positions in cycles of its movement) or `paw:chop` (step numbers) stage is doing, from the code that plays it (`tools/picture.rs`) |

Inputs are `track` (a raw stem) and `return` (printed plug-in effects). Outputs are `post` (a track after its tools), `track` (after its fader and the older side-chain), `return`, `send` (what a plug-in return is sent), `bus` (what enters the master chain) and `master`. Loading and playing allocate nothing after `paw_load` (tested for songs up to the reserved length: the song plus a minute, at least ten minutes).

**Render:** `core_host.render(song, inputs, start, frames)`. The receipt records the core's hash, delay and a hash per output; the hash joins the stem cache key when a tool is printed.

**Live:** `client/core-live.js` (`CoreMix`) and `client/core-worklet.js`. One node per loaded render, also for a song without tools, so adding the first one does not restart the transport: an input per track and per printed return, an output per track (`post`) and one for the master. Without a whole mix the page's faders sit behind the track outputs; with one the master output is heard and the track outputs only feed the meters. The context runs at 48 kHz. For interfaces and agents: `live.core.set(track, toolId, control, value)` is a knob move heard at once (save the song when the hand lets go; the next load keeps the running state), `live.core.listen(track, toolId, on)` previews only what that tool changes (output minus input, delay-matched, on the track output and the master, everything else silent), or with `toolId` null what the track's whole chain changes before the fader; it is never saved and ends at Stop or the next load (`paw_listen`, message `{type: 'listen', track, node, on}`). To hear one tool alone instead, set `bypass` on the strip's other tools and restore them after, `live.core.onMeters` receives the meter block with its layout after `{type: 'meters', on: true}` to the node, `live.core.measuring` resolves when the automatic values are in.

**Workers.** A song whose block costs more than half its time on this computer runs its tracks' built-in tools in Web Workers (`client/lanes/`, one per processor core up to six) with the same core file, one second ahead of the playhead, while the node holds those tracks (`paw_hold`). A lighter song stays on the audio thread as before, so nothing is added between a change and the ear. The cost is measured in a worker of its own when a song is loaded (`lanes/cost.js`); the workers are taken into use at once when it is above 0.5, also while the song plays, or when blocks are missed repeatedly, and left only below 0.38 while nothing plays. Faders, sends, returns, the side-chain and the master stay on the audio thread, so they act at once. Tracks joined by a key or a link run together. A track the returns or the master hear before its tools, one without a built-in tool, a chain with a delay or a reverb (a short run-up cannot rebuild their tails), one being listened to or note-previewed together with its group, and older effects stay on the audio thread. A track goes over to its worker in the first block for which that sound has arrived, and comes back only once it has a voice of its own again, so a start, a jump or an edit never leaves it silent. A group whose knob is turned is brought back to 0.1 s ahead for 20 s, so a turn is heard about that much later. No shared memory and no special server headers are needed. `window.pawLanes = false` before Studio loads turns the workers off, `true` uses them for every song. Bar 1 is sample for sample the export; after a jump each tool has first run for the time it needs (`PRE_ROLL` in `client/lanes/plan.js`).

**Loading while playing** (`paw_load` after `paw_run`, without a `paw_seek` or `paw_rest` since) neither gaps nor clicks:

- Delay buffers are handed over, not copied.
- A new or rebuilt tool runs beside what played there (the old instance, or the plain input for a tool just added) until it is full, twice its delay. Then the two cross over in 10 ms, and each delay behind the change moves as the change reaches it. So such an edit is heard that much later: about 0.4 s for a linear-phase EQ, 1.6 s for the largest.
- A tool taken out stays on bypass, and a tool rebuilt with less delay is padded to the old one, so nothing under the song has to jump back. `paw_layout` does not list what was taken out. Both are dropped by the first load after `paw_rest`.

The export loads once and has none of this.

**Long songs.** When a render's stems and printed returns would take more than 600 MB decoded, Live reads them from the cache in two-second pieces (`client/stream.js`), four seconds ahead of the clock, holding at most four pieces and the scheduled audio per stem. Each request names its file, so a new render never mixes into a running one. A jump is silent until its pieces have arrived; a piece that comes too late is skipped in step and reported.

## The journal and Undo

Studio's journal (`GET /api/journal`, `studio_journal`) has a row for every write. A write that leaves the song, its MIDI and the sound files kept for Undo as they were has no Undo step: its row carries `unchanged: true`, its text starts "Nothing changed: " and it has no `state`. The write itself answers like any other, with the current `revision`. `next_undo`, Undo and Redo never name such a row or an export. A reader that works out what Undo removes from the rows must skip both.

## Not yet there

- A master chain with a plug-in keeps the older path: built-in tools on the master and the returns are printed offline there, can't use keys or links, and don't run live.
- Automatic level on a printed stage or on a return or master chain is measured over the rendered range only, so a range preview can differ from the full export.
- Studio's automation editor and helper keep only `stage`, `param` and `points` when they save lanes, and the helper's effect action accepts no `paw:` stage yet.
