---
name: pawmusic-studio
description: Drive pawmusic Studio through its MCP tools. Use for every pawmusic song request, including project creation, audio recovery, bulk MIDI, instruments, effects, mixing, comparisons, renders and exports. In Codex, co-create live in the open Studio and keep every change visible in Follow.
---

# pawmusic Studio through MCP

## Live co-creation in Codex

This section is for the musician's songs when you run in Codex. Other hosts and the command line work headlessly as before. Engine and plug-in development and isolated test fixtures use the normal development tools.

Before the first audition or edit, look for `.agents/skills/pawmusic-workflow/SKILL.md` in the pawmusic checkout. If working outside that checkout, use the configured local engine root from `get.config` to locate the guide when available. Read the matching production skills there, including both guitar and mix checks for guitar tone comparisons. Keep using Studio MCP for every song operation. If the guide is absent, continue with this skill.

Keep the musician in the same Studio session throughout the work. Use Studio MCP for every song change and render, even for long jobs, new versions and many tracks. Never build a song offscreen and import it afterwards. Never bypass Studio with shell commands, Python, the DAW CLI, direct project or settings file edits, or a separate rendering script. Posting progress alone does not put edits into Follow. If Studio lacks a capability, explain the gap and propose adding it to Studio before proceeding with that step.

1. Reuse the open dashboard. Use `studio_action` with `get.songs`, `get.song` and `get.journal` if dedicated reads are unavailable. Check `get.context` for the intended `args.id`. If disconnected, use `studio_open` and open its returned dashboard. For a requested project switch use `transport` with `action: "select"` and the target id. Verify the open song again. Respect pending edits and the musician’s playback.
2. Create and recover projects through Studio. Once registered, bring the new song into view before arranging it. Keep changes in musical steps the person can follow. Use `studio_action` with a top-level `title` and optional `why` alongside `action` and `args`. For example, `{"action":"track.update","args":{"id":"demo","track":"bass","gain_db":-4},"title":"Making room for the kick"}`. Studio announces each change. Use `studio_say` for longer listening or planning steps. If a live check fails, restore the right dashboard and recheck before continuing.
3. Render through Studio, wait for the job and listen to the Studio result when auditioning. Verify `get.context` and `transport` with `action: "status"` for the song, render tag, listening mode and playback before saying what the musician hears. Check for comparison or Follow previews. A saved project or finished render alone proves neither loading nor playback.

Use `studio_open` when the user asks to launch pawmusic. It opens the desktop window or returns a loopback dashboard link, chosen by the saved `open` setting: `browser`, `auto` or `window`. Pass `view` to override the setting for this call, and `song` to open or select that song (the desktop window selects it; the browser link carries `?song=`). If the result says the desktop window opened (`opened: "window"`), tell the user and do not also open a link. Otherwise open the returned loopback URL in the available browser and give the user a clickable Studio link; after an `auto` fallback, say the returned `code` and `message`, except that `not_installed` or `not_windows` means just give the link without mentioning the window. Reuse an existing session. Keep the connection alive while the user edits. Only use `studio_close` on request after saving edits. It can stop only the dashboard owned by this connector.

Outside Codex, headless actions need no dashboard. If no engine is configured, open Settings and point it to the trusted pawmusic checkout containing Tools and the studio runtime. Preserve existing song and plug-in folders. In a live session prefer `studio_action` for edits so pending piano roll changes are saved first. Use the same actions in the MiniMax Code Mini App.

## Ground rules

- Start with `studio_status`. It lists the configured songs, their tracks, locks and Git state.
- Read `studio_journal` for the song before you change it, so you know what the user did since your last turn. It names what your next Undo would remove (`next_undo`), and `track` keeps only one channel, with why it was moved. `studio_undo` takes back only your own changes; to take back a chosen step, yours or anyone's, use `get.history` and `history.take-back`, and only when the musician asks or the step is yours.
- Bar numbers count from 1, as Studio shows them: `bars` is a number or `[first, last]` with the last bar included, and an automation point is `{bar, beat, value}`. The older `start_bar`, `end_bar` and `[position, value]` count from 0 and still work; the song file (`studio_song`) stores positions from 0.
- Long answers come short. `detail: true` gives the full one; `studio_jobs` takes `jobId` for one job.
- `studio_action` `get.audio` returns the sound file's path on this computer (`data: true` for base64 instead).
- Take song ids, track names and paths from `studio_status` or `studio_song`. Never invent one.
- A locked track refuses edits. Only change a lock when the user requests it. Use the shared `track.lock` action.
- `studio_render` starts a job and returns its id. Poll `studio_jobs` until it is done; the page picks the new render up by itself.
- Report what the tools returned. If a tool returns an error, say so and stop.
- Write Follow titles in everyday words. Use `studio_say` with `tracks`, `bars` and `why` before longer work or when the host does not announce edits automatically. Check that `shown` is true.
- When you ask the person something about the song, also post it with `studio_ask` (the question and two to four short choices), and call it again with `answered` when they reply. It only shows the question: still ask in chat and wait there.
- Use `studio_action` with `action: "list"` to see the same operations available in Studio and the session CLI. Pass the configured song ID as `args.id`. Use `get.commands` to discover the engine schemas and `command` with `args.operation` and `args.fields` for native commands. Check model and rights requirements before generation, setup, downloads or external processing.
- The loopback session keeps remote and cross-site callers out and separates you from the user, but every process running as the user's account is trusted, and native plug-in code and SFZ banks are not sandboxed. Treat a plug-in folder or a model command the user did not name as something to ask about.
- To edit what the musician selected in the open Studio, call `get.context` with `args.id` and pass its `live` unchanged as `args.live` of `midi` (or of `command`, only where `list` → `selection` allows). `list` → `selection` has the complete steps. If `live` is null, `liveUnavailable` says why: tell the musician and never edit unbound. `studio_write_midi` replaces a whole track, or only the bars it names, and is never bound to a selection.
- To change some notes of a track, call `get.midi` with `args.track` and `args.bars` (a bar number or `[first, last]`, from 1), change what comes back, and send it to `studio_write_midi` with the same `bars` and `base` set to the read's `file_sha`. Notes outside those bars stay as they are, so there is no need to read or resend the whole track.
- `studio_action` writes. It reaches every route the dashboard does, so change settings, plug-in folders or model setup only when the user asks. Commands that spend billed Colab compute (`remote.start`, `remote.generate`, `remote.midi-gen`, `remote.lego`, `remote.repaint`, `remote.transcribe`, `remote.load`) need `args.confirm` set to `START`. The model command route is not in the catalog: the user sets it in Studio.

## Compare and recover

- Use `snapshot` to preserve sources and a mix. List versions with `get.snapshots`. Use `compare` with `args.action` set to `pin`, `switch`, `play`, `pause` or `close`. For the active song use `ref: "current"`. Preserve the owner's alignment and loudness choices. Use `transport` for the main player, selection and playback position.
- `snapshot.restore` creates a new branch. Check the returned missing instruments. Offer the suggested replacement, a choice from `get.instruments` or `get.plugins`, or silence. Use `track.engine` on the new branch after the owner chooses. Leave MIDI intact. Never deliver a partial render.
- `export` accepts a render tag, `format` of `dawproject` or `mmp`, and an optional new output path.
- `studio_storage` shows what a song folder uses and what can shrink. Call `list`, tell the person what it holds and frees, and call `clean` with its id only after their yes. Never set `drop` or `limit_gb` unless they asked for it.
- `recover` takes absolute local source and destination paths plus grid BPM. It creates a new song and pins the original. It requires local Spleeter and five-stem weights. Never fetch model weights or upload music during recovery.

## Change how a track sounds

1. `studio_song` to read the track's `engine`, `fx` and `sends`.
2. **Start with Effect Machines (`get.shelf` / `shelf.add`) before hand-wiring long chains or asking for external plug-ins.** PawMusic ships 10 multi-stage Effect Machines with 112 starting points on the shelf (`drums`, `guitar`, `bass`, `keys`, `synth`, `vocal`, `vibrance`, `space`, `movement`, and master-only `master-machine`), each controlling ordinary `paw:*` tools underneath so you can refine individual stages later with `tools.edit`. Browse them with `studio_action` `get.shelf` (pass `q` such as `"drums"`, `"guitar"`, `"bass"`, `"keys"`, `"synth"`, `"vibrance"`, `"space"`, `"movement"`, or `"master"`) and add one with `shelf.add` (`entry` such as `"drums:clipped-and-dirty"`, `"guitar:lead-wide"`, `"bass:clanky-drive"`, `"keys:concert"`, `"vibrance:punch"`, `"master-machine:punch"`, plus `target` and optional `amount`/`character`), or via `tools.edit` `{"op":"machine", ...}`. Exhaust built-in Effect Machines, `paw:cabinet` + `paw:smooth`, and instrument layering (for example, pairing a punchy built-in `kit` with an installed acoustic SFZ percussion layer for heavy rock cymbals) before asking the musician to install external VST3s or new sample packs.
3. `studio_set_fx` replaces the whole effect chain; an empty list clears it. For new work use pawmusic's own tools, for example `[{"fx": "paw:reverb", "id": "reverb-1", "params": {}}]`. Stages such as `{"fx": "Reverb", "room_size": 0.4, "wet_level": 0.3}` are older built-in effects, kept so that songs using them keep their sound. Plug-in loaders are not accepted.
4. **Watch gain staging and render speed.** Built-in synths (`kit`, `sub_bass`) often play much hotter than sampled SFZ banks or amped `strings`; inspect per-track RMS after your first render (`studio_measure` or `get.tools.measure`). Track faders cap at `+12 dB`, so add extra makeup gain on a quiet SFZ lead inside `paw:comp` (`makeup_db`) or `paw:trim` instead of pushing past `+12 dB`. Cross-track side-chain keys (`duck`, `paw:room`, keyed `paw:comp`) linking tracks that carry tool latency (such as `paw:amp`) and active return `sends` force a single-pass whole-graph render instead of per-track caching: during rapid mix iterations, prefer EQ carving or gain automation on latency-bearing tracks with sends, and save cross-track keying for the final pass.
5. `studio_set_sends` takes an object of return bus name to level in decibels. `studio_set_returns` adds or changes buses; a bus that still has sends cannot be removed.
6. `studio_set_engine` changes the instrument of a MIDI track: a built-in synth, a pawmusic instrument, pawmusic's strings, or a VST3 or SFZ plug-in at an absolute path. For guitar and bass parts use the strings (`type: "strings"` with a `preset`): each string keeps ringing from one stroke to the next; `studio_instruments` says what each starting point, instrument and setting is good and not good for. `studio_instruments` also lists the engine's pawmusic instruments, which of them this rack can play, and the presets written for each; a preset only works on its own instrument. `studio_list_plugins` lists the plug-ins in the studio's folders. Sounds have named variants (`studio_instruments`, under `variants`, with a line on what each sounds like): `tone` for saw and square, `attack` for the pluck, `kit` for the drums, `echo` for Copper, `fade` for Maple, `high_notes` for recorded strings, and `version` (`earlier` or `current`) for every instrument with both. All of them are available in any song; name them to the person when they ask what there is. The default suits most parts. Pick another when asked, or when the part needs it: `full` for a buzzing lead or bass, `steady` for a machine-like repeated figure, `big` for a heavier beat, `earlier` to match an older song; the pluck's flat earlier tuning is `tuning: original`. A song made before the current sound keeps its earlier instruments until a track gets another instrument or variant, or the whole song is switched with the Mix edit `{op:'sound'}`.
7. `studio_render`, then `studio_jobs`.

## Sounds by name

Every variant has a plain name that Studio and the shelf use too. `get.shelf` with `q` finds it and `shelf.add` (`entry`, `target`) puts it on a channel; on a tool that is already there, set the same knobs with `tools.edit`. Use these names when you talk to the person, offer two or three that differ rather than choosing for them, and compare them with `tools.try`. No variant is better than its neighbour; each line says when to reach for it.

- **Compressor** (also each band of a multiband one): Clean when the set attack and release must be followed. Punch when hits should come through; "punch steady" when single spikes should move it less, "punch late grab" when the front of each hit should stand out. Warm to hold a voice close; "warm hold" when it should keep holding after long loud parts and let go fast after short hits; "warm glue" for the most stuck-together bus.
- **Saturation**: soft for even warmth, warm for thickness, crisp for edge, hard for aggression. Each has tunings: soft darker (less fizz) or fuller; warm lively or grainy; crisp biting or sparkle; hard edgy or thick.
- **Tape**: classic for the plainest, thick for warmer and softer on top, open for the clearest.
- **Reverb**: room, hall, plate, chamber set the space. Soft and Open are other echo patterns of the same space, for when the plain one does not sit well.
- **Limiter**: clean by default, punch when the drums lose their hit, dense when it should be louder. **Clipper**: the hard edge bites most; rounded and soft edge ease in.
- **Make room**: stronger when the lead still hides; voice range when the part should stay out of the voice's way the whole time it sings. **De-esser**: gentle for a few sharp S sounds, whole voice when turning down only the highs sounds lisped. **Smoother**: broad and quick for general harshness, narrow and slow for one ringing note.
- **Doubler** with two, four or loose voices; **Auto-pan**, triangle for a mechanical sweep; **Ring modulator, 220 Hz** for a metallic tone around A; **Playing filter** steep or dirty; **Cabinet** stack or chamber; **Formant voice**.

Choices that are a setting, not an entry to add:

- **Master limiter** (`studio_set_master` `limiter`): `true_peak` only turns peaks down; `maximizer` is louder and squeezes the loud parts; `fixed_gain` ("Turn the whole song down") touches no peak and lowers the whole export until it fits, for music that must keep its dynamics. Live plays it untouched.
- **Master suggestions** (`tools.suggest` `kind` `master`): `strength` `light` for finishing moves on a mix that is nearly there, `standard` by default, `strong` when tone and glue need more.
- **Pitch correction** (`clip.edit` `{"op":"tune","clip":"c1","start":"firm"}`): `hard` for the effect sound, `firm` for clean in-tune singing, `gentle` to keep the singer's own movement.
- **Drum-fill ending** (the take's recipe `ending`, or `ending` of `takes.propose`): `decay` lets the fill's ring die before the next section; `short_fade` keeps it ringing until the downbeat, for a crash or a big tom that should carry over.

## Mix with pawmusic's own tools

All of these are `studio_action` actions. They use the same names and values as Studio, save nothing until you ask for it, and every write is one Undo step. Pass the song as `args.id`.

- `get.tools`: every built tool in a line, the operations `tools.edit` takes, and each channel with its chain, lock and version (`base`). Before setting a tool's controls, call it with `kind` (such as `paw:eq`) for names, ranges, units, defaults and help; `target` gives one channel in full. A target is `track:<name>`, `return:<name>` or `master`. A tool listed under `not_built_yet` can't be used.
- `get.tools.measure`: numbers for a passage (`target`, `bars`). `target: "all"` gives every channel's loudness, peaks and width from one render, which is the place to start; one target gives its level, tone against the whole song, what each tool lowered, width, events by bar and beat, and the difference with the channel's tools bypassed.
- `tools.edit`: `ops` and `base`. Use the channel's `base`, or the song's when several channels change. If someone changed it since your read, the call is refused: read again, never guess.
- `tools.try`: up to three `proposals` of `ops`, rendered and level-matched against untouched, not saved. Each is also a render tag (`try-untouched`, `try-1` to `try-3`) that `get.audio` finds with `kind` and `name` both `master`; the next `tools.try` overwrites them.
- `tools.masters`: "give me three masters". One call makes three full-length files that stay (`names`, `target_lufs`, `strength`, `reference`, or your own `proposals`), returns each file's path and loudness, and leaves the song as it is; `tools.keep` with a master's `proposal` puts it on the song. Use this to hand over files; `studio_master_candidates` ranks variants of the master settings for Studio's own list.
- `tools.keep`: saves one `proposal`. `drop` (track names) leaves the fixes on those tracks out and keeps the rest, as one Undo step.
- Balancing or checking a mix starts from `tools.suggest` `check`, not from your own reading of the levels: it measures every track. It changes nothing: layers, doubles, solos and effects are often quiet or loud on purpose, most of all in a mix somebody has finished. Check each entry in `problems` with a measurement or a listen, then apply only what holds, with `tools.edit` (`suggested_db` on the fader or in that passage, or the entry's `fix` ops), and do not move levels in a finished mix without the musician's yes. Settle each entry in `questions` the same way, with the number that justifies it. Tell the musician what you changed and what you left. A request about levels alone is the same with `levels` and its `questions`.
- Level to a target: `tools.edit` with `{"op":"level","target":"track:Vocal","to":-18}` brings a track, or with `target` `master` the export, to -18 LUFS (`mode` `peak` takes dBTP). It moves the fader (or one clip's gain with `clip`) while the peaks stay under `ceiling_db`, else adds a limiter; no sound file is changed. The reply's `levels` say before, after and whether the target was reached: tell the user when `within` is false or `limited` is true.
- `tools.suggest`: start with `kind` `check` ("check this mix"): the worst problems with place, size and confidence, what it is unsure of as `questions`, the passages, the stereo lows, what each question measured and where its limit is (`checked`), and one line of facts per track (job, how sure, loudness against the lead, the usual range, which tracks hide it, each passage against the rest and against itself). Use those facts to reason. **By default `check` and `levels` only check the balance that is there, and change nothing.** A balance somebody made may be meant (quiet layers, loud solos). In a song of 13 tracks or more, a level fault that shows within it (a track far louder than any in the released mixes measured, a core part that is all but hidden, or a passage that jumps out or falls away) is named with its place and a suggested move; everything else comes back in `questions`: put them to the musician. In a song with fewer tracks every level is only a question, with no suggested move: do not work one out for the musician from the answer. Every answer says which job was done and why (`job`, `faders`). Pass `first: true` only when the musician asks for a first balance of a rough mix, never to tidy a mix they have balanced, and say that on real songs it brings a rough mix only a little nearer. With `first`, `levels` moves what is clearly outside what is usual for its job, and raises a lead voice that is buried in one passage in that passage only; a track inside its range stays; a move that stops at 6 dB states the whole gap, so ask before going further. `lead` and `roles` overrule the guess. No fader moves more than 6 dB, or `max_db`; a larger gap comes back as a move with a `question` and `beyond`, so ask the musician and name the track in `full` to go all the way. `trim_db` is a separate overall trim so the sum does not clip; the moves are without it. Then `rider` (`target`: volume by phrase, written as ordinary automation; it holds the level where the part is clear), `duck` (lowers one track only where another covers it, only in that range and only while it plays; or `from`, `targets`, `amount_db`), `tone` (resonances that stay while the notes move; mild ones are questions), `comp` (swings within a passage), `smooth`, `deess`, `transient`, `align` or `breath` (findings with their measured numbers; `deess` and `breath` look at vocal tracks unless `target` names one, and `align` takes `lead` as the track the others line up with), or `low` (`references`: sound files of the user's own; says where their low end sits and where this mix's does, and proposes nothing). These are fixed rules, except that pawmusic's own small model (shipped with the plugin, runs on the processor, the same answer every time) helps judge each track's job and whether a strong range is a fault or the sound itself. Measured on test songs, buried voices, sibilance and wide lows are found far more reliably than harshness, pumping or bass masking the kick, so listen yourself and do not take silence as proof. Keep a returned `proposal` with `tools.keep`.
- Saved settings (the musician's own sounds): `tools.settings` (GET, finds by `query`, `folder`, `tag`, `tool`, `role`, `target`; `setting` for one with its values), `tools.settings.save` (`target`, `name`; `tool` for one tool, `machine` for one machine, `instrument: true` for the strings a track plays, else the whole channel; `folder`, `notes`, `tags`, `scope` song or user, `role` to make it the default for that kind of track), `tools.settings.apply` (`setting`: id, name or `default`; `target`, `base`; one Undo step), `tools.settings.rename`, `tools.settings.delete` (the file is set aside). When a setting listens to a track this song does not have, apply names it: pass `keys` such as `{"Kick":"BD"}`, or `{"Kick":null}` to go without. `tools.state` (`target`, `tool`, `state` A to D, `base`) switches lettered states of a tool, or of the channel without `tool`. To compare a saved setting first, use the op `{"op":"use",...}` in `tools.try`.
- A new song, and a tool newly added to an older one, get `paw:limit` 4 and `paw:reverb` 2. They also get `paw:tape` 2 and `paw:filter` 2. Each of the four has a choice of sounds, and the person picks per song: offer them by name and never treat the default as the only one. The limiter's `low_end`: `kick_rounded` (default) keeps low notes round and rounds off the tip of the kick; `kick_whole` keeps the tip and everything dips with it; `bass_apart` limits the bass on its own, for a kick that should not duck hats and pads; `earlier` is a little louder but rough in the low notes when pushed. Except for `earlier` it adds more delay and stops getting louder sooner, so when a loud target is not reached, say so. The reverb's `tail`: `in_tune` (default) stays in tune; `drifting` drifts a little; `open_start` drifts with a more open first moment; `earlier` is slower to turn smooth and can fizz on high notes. The tape's `detail`: `clean` (default); `finest` when high bare notes matter and there is computing to spare; `earlier` when its ghost tones are wanted. The playing filter's `detail`: `smooth` (default); `earlier` for its grainy buzz under a hard Drive. `tools` gives one line per value. Setting one on a tool of an older song moves that tool alone to the current sound. The song's own true-peak ceiling takes the limiter's four as `{op:'channel', low_end}` on master; a new song plays `kick_rounded`, an older one its earlier limiter until it is moved or one is named.
- More `tools.suggest` kinds: `master` (three masters at one loudness, for `tools.try`; `target_lufs`, `strength`, `tools`, `reference`) or `match` (an EQ towards a `reference` file; `amount`, `smoothing`, `range_db`).
- Tools on returns and the master can listen to tracks (`key`) and be automated like a track's, as long as no plug-in shares their path (the master chain, or that return's chain).

Working loop: read, measure the passage and the whole song, say what is wrong in one sentence with a number, try two or three ideas that differ, keep one or none, explain in the call's `why`, then measure the whole mix again and undo if it got worse. A small direct request ("voice up 1 dB") is one `tools.edit`. Stop after two rounds without an audible gain. Never claim a sound quality you did not measure; otherwise say "by ear" and who listened.

A song made before a correction in the sound core (`sound` below `newest_sound`) keeps sounding as it did, and a tool you add to it works as tools do now. `{op:'sound'}` in `tools.edit` moves the whole song over: offer it when the person asks about a fault the older sound has, and say that it is heard as a change.

Complete example. The user says: "The voice gets lost when the guitars come in at bar 17."

1. `studio_action` `get.tools` `{"id":"song"}` → note the channel names, locks, faders (say Guitar is at -6 dB) and the song's `base`.
2. `studio_action` `get.tools.measure` `{"id":"song","target":"track:Vocal","bars":[17,24]}`, then the same for `track:Guitar` and `master`.
3. `studio_action` `tools.try` (`gain_db` is the new fader value, not a change):
```json
{"id":"song","bars":[17,24],"why":"The voice loses its words when the guitar enters.",
 "proposals":[
  {"name":"Guitar steps back while the voice sings","why":"Only the overlap changes.",
   "ops":[{"op":"duck","from":"Vocal","targets":["Guitar"],"amount_db":3}]},
  {"name":"Guitar fader 2 dB down","why":"One fader, the same all through.",
   "ops":[{"op":"channel","target":"track:Guitar","gain_db":-8}]}]}
```
4. Compare the returned numbers, let the user hear `try-untouched`, `try-1` and `try-2`, and ask which to keep.
5. `studio_action` `tools.keep` `{"id":"song","proposal":"<the chosen id>"}`. `undo` with `{"id":"song"}` takes it back.

## Put another recording on a track

A clip can play a recording of its own, so one audio track can hold several: a retake of a line, or a second chorus sung later. `get.clip` (`id`, `track`), then `clip.edit` with `add`:

```json
{"id":"song","track":"Vocal","base":"<base from get.clip>","why":"The second chorus take.",
 "ops":[{"op":"add","file":"<full path of the sound file>","start_bar":16}]}
```

- `file` is copied into the song as a recording; the file itself is only read. To use a recording the song already holds, give `source` (its path in the song folder, such as `takes/vox.wav`) or `from_track` (that track's recording) instead.
- `start_bar` counts from 0, so 16 is bar 17. `trim_start_s` and `trim_end_s` take only a part.
- On a beat-locked track, give `source_bpm` when the recording was made at another tempo than the song.
- Where it overlaps another clip, both play. Ask whether to trim, `remove` or `crossfade` the other one.
- Every other clip step works on it as on any clip, on its own recording. `remove` takes the clip off; the file stays in the song.

## Make a recording longer, shorter, higher or lower

`get.clip` (`id`, `track`), then `clip.edit` with `stretch` (`factor`, 0.5 to 2) or `tune` (`transpose`, semitones). Leave the method alone: it is picked from the recording, and `methods` in `get.clip` says which plays. Change it with the step `{"op":"method","clip":"c1","method":...}` only when the musician hears a fault, or the pick is wrong for the material:

| The musician hears or says | Method |
| --- | --- |
| chords, a whole mix, a guitar or piano part | `chords` (what `auto` takes) |
| a pad or held sound that still flutters | `smooth` |
| attacks must be exact on simple material, such as one plucked line | `waveform` |
| a drum loop or one-shot | `drums` |
| one sung line, or any correction, note change, formant or harmony | `voice` |

When a mix is transposed with `chords`, drum attacks keep their pitch, but a kick's or tom's ringing body moves with the chords: say so. If the musician wants the drums to move with the pitch too, use `smooth` or `waveform`. If they want the whole beat left alone, prefer transposing the other tracks than the drums when they are separate. A clip stretched or transposed before these methods existed keeps its sound (`kept` in `methods`); picking any method, or `auto`, moves it over, which is heard as a change, so ask first.

## Many files at once

`batch.run` does the same work on every sound file of a folder, without a song: repair steps, then a saved channel, then a level target. `list` explains its fields under `batch`. Check with `batch.plan` first. New files go to another folder; originals and existing files are never written over. Report the set as done only when the answer's `ok` is true, and name each file that failed with its reason.

## Write notes

- `studio_write_midi` replaces the notes of a MIDI track. Times are in beats; the notes are validated against the instrument. Existing controller and pitch-wheel events are kept unless you pass optional `cc` (e.g. CC64 sustain, CC11 expression, CC74 palm mute) or `wheel` (pitch bend, `-8192..8191`) on a whole-track write (omit `bars` when sending `cc` or `wheel`).
- `studio_abc_read` shows the notes as ABC; `studio_abc_write` replaces them with ABC. Notes that stay on the same beat and pitch keep their velocity; other notes get velocity 88.

## Describe a mix with numbers

`studio_analyze` measures a rendered file: length, peak, average level, frequency balance in eight bands, stereo width over time and the loudest section. It describes the sound; it does not rank the music.

## Models

`studio_models` lists the models the engine can run with their licences, video memory needs and whether this computer can run them. Use the shared model actions for authorized setup.
