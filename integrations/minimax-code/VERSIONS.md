# Working with versions

## Model setup and licence changes

Automatic ACE-Step setup requires Git and uv on PATH. Studio checks out the catalogue revision and runs `uv sync --locked`. It adds exact audio wheels without resolving dependencies and checks the resulting environment. Missing pins, a missing or stale lock, or incompatible dependencies stop setup.

Studio checks the connected worker’s licence policy before each generation. Saving a new policy stops the local worker. For an existing Colab session, stop and restart the worker to apply the new policy. Studio blocks generation until the worker confirms the saved choice.

## Listen and branch

1. Open a song in Studio. Choose **Snapshot** and name the mix. Edit the working song.
2. Open **Compare versions**. Columns **A**, **B** and **C** each hold one version: the current song, a song snapshot or a track snapshot. Every column shows the same bars at the same scale, and one transport plays them all. Only the column marked **Audible** is heard. Click a column letter, the A/B/C switch or press **1**, **2** or **3** while playing to switch at the same musical position. The current song includes your saved piano roll edits even before a new Git snapshot. On narrow screens the audible column fills the width and the other two show as small mix waveforms.
3. **Bar and beat** follows the song grid, including a loop's start bar. Choose **Seconds** for matching elapsed time. Each version plays at its own tempo. Switch off **Match loudness** for original levels. Matching turns louder versions down to the quietest measured mix. Silent mixes and excerpts shorter than 400 ms are left alone.

**Together** plays all three columns at once on one clock: **A** in your left ear, **B** in both ears and **C** in your right ear. Each version is folded to mono (left plus right) for its place, so very wide or out-of-phase stereo parts sound quieter than in **One at a time**, which stays the default and keeps each version's own stereo. **B** sits 3 dB lower in each ear because it is in both. All three share a fixed trim of about −4.6 dB so two identical versions in one ear never clip. Press **1**, **2** or **3**, or a column's letter, to mute or unmute that column; muting **B** leaves **A** alone on the left and **C** alone on the right. The clock follows the column that was selected when you chose **Together**. In **Bar and beat**, a column at another tempo plays a copy stretched to the clock's tempo with its pitch kept, every beat placed on the grid, and the column says so. In **Seconds**, every column plays its original at the same elapsed second, so bars drift where tempi differ. The stretched copy is cached under `.pawmusic/` like the other mixes.

**Replay** plays one passage in **A**, then **B**, then **C**, one version at a time in its own stereo at its **One at a time** level, over and over until you pause. Drag the two handles to choose the bars, in beats. The passage is marked on every column, and the column being heard is lit. In **Bar and beat**, each version plays those bars at its own tempo. In **Seconds**, each version plays the same seconds, which are the seconds the bars take in the first filled column. Each pass fades in and out over 3 ms and starts as the previous one ends, without overlap. An empty column is skipped. While **Replay** is on, one line beside the play position names the bars, the columns it plays in order, and whether each keeps its own tempo or the same seconds, for example `Replay 4.1–5.2 · A → B → C · own tempo`. The longer spoken explanation and the key hints are kept for screen readers only. Where a version has no audio for part of the passage, that part is a rest, so every pass keeps its length. Press **1**, **2** or **3** to jump to a version at the same musical position. The cycle then continues from there. **Full mix** and **Solo** set what every filled column plays. **Solo** prepares each column with the chosen track alone, and **Full mix** prepares each one's full mix again. Neither changes the song. **Replay** is off until you turn it on and is not available in **Together**: choosing **Together** turns it off and keeps the passage.

Listening never changes the song. Comparing does not touch the branch, Git index, working files, unsaved edits or undo history. It only stores the chosen columns and cached mixes under `.pawmusic/`.

### Track snapshots

Choose **Snapshot tracks…** in the compare window, tick one or more tracks and describe the change. Each snapshot is a new revision (r1, r2, …) of a line named after the tracks. It records only those tracks, their MIDI or audio and their instrument settings. Saving one does not change the song, its branch or its history.

A track snapshot plays in one of two ways:

- **In current mix** puts the snapshot's tracks into the current song in place of the same tracks. Everything else comes from the current song, including unsaved edits. Lanes from the snapshot carry a **SNAP** tag. A track renamed since the snapshot is matched by where it came from and its source. A track the current song lacks is marked **ADDED**.
- **Solo** plays only the snapshot's tracks.

Warnings appear in the column when the result can't be a faithful comparison. Examples: a shared return or sidechain key the snapshot's tracks depend on, an instrument or effect that changed since the snapshot, or a track that didn't render.

**Restore bass…** (named after the snapshot's tracks) brings only those tracks back into the working song, after you confirm. It is one step on the undo history, labelled like *Restore bass from bass r1*, so after you close Compare, **Undo** or Ctrl+Z takes it back. Other tracks, unsaved edits elsewhere, branches and snapshots stay as they are. A track snapshot can't start a branch; use a song snapshot for that.
4. Close to edit. To keep working from an older mix, save any current changes, then use **Branch** beside that snapshot. The new branch starts at the selected revision. If an instrument is unavailable, choose the suggested synth, another instrument, or **Leave silent**. Locked tracks keep their locks. Use **Actions** and search for **project checkout** to return to the original branch.

A missing track is marked in a partial preview. Fix it and render again before delivering. Studio runs instruments in separate processes by default. The ordinary DAW command keeps its in-process default. Set `PAWMUSIC_VST_HOST=process` to request isolation there. Use only plug-ins you trust.

**Engine → Project for another DAW → Export DAW project** writes DAWproject or LMMS. A DAWproject file embeds the rendered audio. Keep an LMMS project with the referenced render files. The engine rejects incomplete or outdated renders. Use a fresh output filename for each export.

Each song has its own Git repository for editable sources. Identical WAV mixes share a SHA-256 object in `.pawmusic/objects/`. Mix records and comparison settings are local. Back up or copy the entire song folder, including hidden files. Git alone does not carry new recordings, cached mixes, installed instruments, external reference files or plug-in binaries. Working previews consume disk space too. The decoded comparison set has a 600 MB memory budget.

## Undo and the history of changes

Every change to a song is kept as a step with the name of who made it, in `.pawmusic/history/` inside the song folder.

- **Undo takes back your own last change.** Ctrl+Z takes back the musician's; `studio_undo` takes back that agent's. Agents are told apart by the name their program gives. Redo follows the same rule.
- Changes by others stay. When someone has since changed the same thing, Undo refuses, says who changed what and changes nothing. Changes to other knobs of the same tool, or to other notes, are kept.
- **Any step can be taken back by itself**, under the same rule, with **Take back** beside it in the Journal. On an agent's step, **Take back all since** takes back everything that agent did from then on. An agent does the same with `studio_action` `get.history` and `history.take-back` (`steps`, or `since` and `agent`).
- Restoring a snapshot or parts of one, and switching branches, are steps too, so Undo survives them. Undo brings the files back; it does not switch the branch.
- An edit by another program is found at the next change and listed as that program's. Ctrl+Z does not take it back; a command line `undo` does.
- A copy of pawmusic from before this keeps its own list. Back in this one, what it changed shows as one step by another program.

## Recordings

Audio that pawmusic adds to a song (an import, a microphone take, recovered or generated parts, a repaint or an accepted take) is a file in `recordings/`, named after what is in it, such as `voice-7c1f09ab.wav`. It is never written over: work that changes the sound makes a new file and points the track at it. Nothing there is deleted automatically.

- These files are not put into Git. Each snapshot lists the ones it needs, by hash, in `recordings.json`. Recordings that Git already holds stay in Git.
- **Copy the song folder, not a `git clone`.** A clone has no recordings. Opening one says which are missing.
- A missing recording, or one another program changed, is named in the song's notices. The versions that need it say so instead of playing something else.
- An older copy of pawmusic plays such a song but can't save a snapshot of it: Git answers that the path is ignored. Nothing is lost.
- **Clean up** puts none of them into Git. Track files it gave up are made again from the files in `recordings/`. If one was removed or changed by hand, it says which and changes nothing.

## Recover a recording

Use **Recover stems** with an absolute recording path, an unused folder outside the engine checkout and the intended tempo. Tempo sets the grid without stretching the recording. The new song keeps the original as a pinned version, with five editable 48 kHz stereo tracks in the working version. The source recording is untouched. Separated parts are estimates and can contain bleed or artifacts.

Set these environment variables before starting Studio or the connector. They point to an existing, separate [Spleeter 2.4.2 environment](https://github.com/deezer/spleeter/blob/master/pyproject.toml) with Python 3.8–3.11 and the official local 5stems model directory containing its checkpoint, index and data files. The example uses PowerShell.

```powershell
$env:PAWMUSIC_SPLEETER_PYTHON = 'D:\AudioTools\spleeter\Scripts\python.exe'
$env:PAWMUSIC_SPLEETER_MODEL = 'D:\AudioModels\5stems'
.\.venv\Scripts\python.exe Tools\paw.py recover 'D:\Music\demo.flac' 'D:\Music\demo-recovered' --bpm 112
```

The worker uses [Spleeter’s five-part 16 kHz configuration](https://github.com/deezer/spleeter/wiki/2.-Getting-started) with a local-only model provider. No weights or recordings are distributed. The authors identify the code and pretrained models as MIT-licensed in [their paper, page 3](https://joss.theoj.org/papers/10.21105/joss.02154.pdf). Keep [Deezer’s license notice](https://github.com/deezer/spleeter/blob/master/LICENSE) with copies. Use recordings you have rights to process.

## Same actions from Studio, CLI and MCP

**External instruments and effects** require explicit trusted folders. In Studio Settings add only directories whose contents you control. The same list applies to live and headless Studio, native commands through Studio, MCP, previews and background renders. A song cannot grant trust. A saved song with unavailable instruments stays editable. Its original tracks cannot be rendered until authorized or replaced.

For direct engine commands outside Studio, set `PAWMUSIC_TRUSTED_PLUGIN_DIRS` to a JSON array of absolute local directories in that shell, for example `$env:PAWMUSIC_TRUSTED_PLUGIN_DIRS = '["D:/Audio/VST3","D:/Audio/Banks"]'`. Without a list, external files are disabled. Trust the whole plug-in or SFZ bank and its dependencies. Native code and bank includes are not sandboxed. The named pawmusic rack resolves its own installed instruments independently.

**Actions** lists native engine commands with typed fields and Studio actions with named JSON arguments. Native field names match the CLI flags without the leading dashes. Use **project status** to check the selected folder. **project init** needs a new, empty song directory. Register it in Settings.

Use the same Studio data directory for the Mini App, CLI and connector. In [Codex](README.md#install-in-codex), ask to open pawmusic Studio or call `studio_open`. The CLI and connector look for existing MiniMax settings before using `~/.pawmusic/studio`. For an explicit directory, set `PAWMUSIC_STUDIO_DATA` and run the first command below. Open the printed dashboard URL and configure the engine and songs in Settings. Leave this process open for a persistent local worker. An existing Mini App can serve the session instead.

The opener chooses the desktop window or the browser: the call's `view`, then `PAWMUSIC_OPEN`, then `open` in `config.json`, then `browser` (the default). Values are `browser`, `auto` and `window`. `auto` uses the window when installed and its check passes, otherwise returns the link with a code and one sentence why; on anything but Windows it returns the link with `not_windows`, and a missing install record gives `not_installed`. For those two codes the agent gives the link without mentioning the window. `window` never falls back. When the window opens, `studio_open` returns `opened: "window"` and the agent does not also open a link; `paw.py session open` uses the same opener. A browser link with `?song=<id>` selects that song in the page; an unknown id opens the page as usual and says so. Studio publishes its window level as `{"window": 4}` in `miniapp/studio.json` and `"window": 4` in `GET /api/session`; level 2 adds the page and window polling clients. Level 3 adds the shelf, which the desktop window reads: `GET /api/shelf` (`q` returns up to 40 entries, the closest first), `POST /api/shelf/add` and `GET /machines.json`. Level 4 adds the history: Undo and Redo take back only the caller's own change, `GET /api/history` lists the steps, `POST /api/history/take-back` takes chosen ones back, and `POST /api/session/notice-ok` puts a notice away for every window. Entry ids, actions included, stay the same from one version to the next, and existing fields in `/machines.json` keep their meaning; a change that breaks either raises the level. A value inside a machine is `low + (high - low) × amount/100 × part/100`, rounded to three decimals, and a tool is bypassed while the amount or its part is 0. That describes an entry without `knobs`. An entry with `knobs` has named knobs and parts that are on or off: its record holds `knobs`, `on` and `tools`, a part that was never on has no tool, and a knob's list of values is spread evenly along its travel. A shelf entry with `face` has no tools of its own, and `POST /api/shelf/add` refuses it with how its job is done. Knob machines, `face` entries and `jobs` in `GET /api/song` came after level 3 and raised no level of their own; `vibrance` and its record are unchanged.

```powershell
$env:PAWMUSIC_STUDIO_DATA = 'D:\pawmusic\StudioData'
.\.venv\Scripts\python.exe Tools\paw.py session serve
.\.venv\Scripts\python.exe Tools\paw.py session open --view window --song demo
```

In a second terminal with the same environment, these examples use a configured song ID of `demo`. Obtain actual IDs from `get.songs`.

```powershell
$python = '.\.venv\Scripts\python.exe'
& $python Tools\paw.py session list
& $python Tools\paw.py session get.songs
& $python Tools\paw.py session snapshot '{"id":"demo","message":"Before the bridge"}'
& $python Tools\paw.py session get.snapshots '{"id":"demo"}'
& $python Tools\paw.py session compare '{"id":"demo","action":"switch","ref":"current","mode":"beats","matched":true}'
& $python Tools\paw.py session compare '{"id":"demo","action":"settings","listen":"together","muted":["C"]}'
& $python Tools\paw.py session compare '{"id":"demo","action":"settings","listen":"switch","replay":true,"passage":[4,5]}'
& $python Tools\paw.py session transport '{"id":"demo","action":"select","track":"keys"}'
& $python Tools\paw.py session export '{"id":"demo","format":"dawproject","tag":"studio"}'
& $python Tools\paw.py session get.commands
& $python Tools\paw.py session command '{"id":"demo","operation":"project.status","fields":{"json":true}}'
```

For MCP call `studio_action` with the same action and an args object. Use `list` to discover the studio actions and `get.commands` to get all native schemas. For example, `{"action":"compare","args":{"id":"demo","action":"pin","ref":"3aef628"}}` pins a snapshot. Replace the sample commit with a value from the song’s history. `{"action":"compare","args":{"id":"demo","action":"assign","slot":"B","ref":"<track snapshot commit>","context":"mix"}}` puts a track snapshot into column B. `passage` is `[first bar, end bar]` counted from bar 1 as on the ruler, with beats as fractions, so `[4,5]` is bar 4 beat 1 up to the bar 5 downbeat. For a solo replay, assign each column with `"tracks":["bass"],"context":"solo"`. `versions/list` lists song and track snapshots, `versions/snapshot` saves a track snapshot without changing the song, and `versions/prepare` renders a column's mix without changing the song. `versions/restore` changes the working song: it restores the named tracks as one undoable step.

Use an open dashboard for audible playback and visible selection. With Studio closed, the CLI and connector start a short-lived loopback runtime for song edits, pinning, aligned switching, mix preparation, recovery and exports. Read the resulting audio through `get.audio` with kind `version`, the mix digest as name and an optional byte offset. The connector returns base64 chunks of up to 64 KiB with a content range. Keep the data folder private. Only run actions and local commands you trust.

## Repeat verification

The local worker starts with real adapters only. For isolated development tests opt into the synthetic adapter with `PAWMUSIC_ENABLE_TEST_ENGINE=1`. Remove it and restart Studio before production work. The Colab worker generates its credential internally, records it in private worker state and drops it on orderly shutdown. Never publish or log worker state. For local automation requiring a preset credential, the worker accepts a single line with `--token-stdin`.

For `paw remote` and Studio actions use `--state-file` or `PAWMUSIC_WORKER_STATE`. Direct clients can supply `PAWMUSIC_REMOTE_URL` and `PAWMUSIC_REMOTE_TOKEN` together through their private environment. These replace the old `--url` and `--token` arguments so the credential stays out of process listings.

Studio binds only to loopback. Open the dashboard URL directly in a modern browser to establish its HttpOnly, same-site media session. Use the exact host and port printed by Studio. The CLI and MCP discover the session through the private data directory. Keep that folder accessible only to your account, especially on Windows where access follows the parent folder ACL. Never copy `session.json` into a project, log, issue or chat. Restart older clients and servers together after upgrading. The local browser bootstrap assumes trusted processes on this account. It does not isolate a malicious process already running as you.

```powershell
node --test "integrations/minimax-code/tests/*.test.mjs"
node integrations/minimax-code/tests/versions.browser.mjs
.\.venv\Scripts\python.exe tests\commands.py
.\.venv\Scripts\python.exe tests\versions.py
.\.venv\Scripts\python.exe tests\recovery.py
```

The browser test uses an isolated headless Chrome or Edge profile. Set `CHROME_PATH` if the browser is installed elsewhere. A fixture supplies synthetic separation predictions in the recovery test.
