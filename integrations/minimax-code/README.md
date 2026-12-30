# pawmusic Studio for Codex and MiniMax Code

The local plugin packages the Studio dashboard, a stdio MCP server and a skill. Both hosts use the same engine, song folders and action names.

## Install in Codex

Install the [Windows rack](../../STUDIO.md) in a trusted, permanent checkout. Use a current Codex CLI with `codex plugin` support and Node.js 22 or newer on PATH. From the repository root in PowerShell, run

```powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add pawmusic@pawmusic-local
codex plugin list --marketplace pawmusic-local
```

In a new Codex chat, ask **Open pawmusic Studio**. The `studio_open` tool starts a loopback dashboard or returns the running session's URL by default. Pass `view` (`browser`, `auto` or `window`) to override the saved `open` setting, and `song` to select a song in the desktop window or add `?song=` to a browser link. If the result says the desktop window opened (`opened: "window"`), do not also open a link; otherwise open the returned link. When `auto` falls back, the result carries the code and one sentence why; `not_installed` or `not_windows` just means give the link without mentioning the window. If Settings is empty, choose the checkout containing `Tools` and `.venv` as the engine, then add your song folders. You can also use **Actions → project init** to create a song in an empty folder outside the checkout.

The connector keeps a dashboard it starts alive for the life of its MCP connection. Save edits before closing the session. `studio_close` leaves externally started dashboards running. For a dashboard that outlives a chat, start `.\.venv\Scripts\python.exe Tools\paw.py session serve` in a separate terminal.

Codex can read the song list before opening Studio. To edit or render a song, keep that song visible in Studio. The connector checks the dashboard and waits for Studio to accept a Follow announcement before each change. Use `studio_action` with a short `title` alongside `action` and `args` to explain the step. The musician can switch between Edit and Follow. Creation and recovery need a connected dashboard, then select the new song for edits. An unavailable dashboard stops the change. The standalone CLI and MiniMax connector retain their existing workflows.

Every host and the CLI share one Studio data folder, `~/.pawmusic/studio`, so they see the same songs. `PAWMUSIC_STUDIO_DATA` overrides it. Until the shared folder has settings, an existing MiniMax song list stays in use. Keep that directory private. The plugin does not install a second engine or include user songs or model weights. Only configure trusted engines, plug-ins and model commands. Review any action that starts a cloud worker or installs a model.

After updating the checkout, run `codex plugin add pawmusic@pawmusic-local` again to refresh the installed copy. To uninstall, run `codex plugin remove pawmusic@pawmusic-local` and then `codex plugin marketplace remove pawmusic-local`. Your songs and engine stay in place.

## Install in MiniMax Code

1. Prepare the [Windows rack](../../STUDIO.md) and Node.js 22 or newer. Exit MiniMax Code. Keep user projects and settings outside the plugin directory.
2. Following the [MiniMax local installation guide](https://github.com/MiniMax-AI/MiniMax-Code-MiniApps), copy this entire `integrations/minimax-code` directory to `<dataDir>/plugins/pawmusic`. Use the configured data directory, normally `~/.minimax`. Include hidden files and keep `miniapp/studio.json` beside `miniapp/node` and `miniapp/client`; the server reads it for the window level. Check that the manifest is directly at `plugins/pawmusic/.minimax-plugin/plugin.json`. For an upgrade, back up the previous plugin outside the plugins folder before replacing it.
3. Restart MiniMax Code, confirm pawmusic is enabled in Plugins and ask to open pawmusic Studio. In Settings, select the engine checkout, song folders and trusted plug-in folders.

## Shared session

Use the [session examples](VERSIONS.md#same-actions-from-studio-cli-and-mcp) to run `session list`, `session get.songs`, `session serve` and `session open`. `serve` prints the running dashboard link or starts a listener; `open [--view browser|auto|window] [--song ID]` uses the same opener as `studio_open` and prints its JSON result. The opener checks the call's `view`, then `PAWMUSIC_OPEN`, then `open` in `config.json`, then `browser`. Use one private data directory per Studio session. If automatic discovery picks a different installation, point `PAWMUSIC_STUDIO_DATA` at the directory containing the intended Studio `config.json` before starting the CLI and connector. Keep the listener open for transport and playback. Stop a CLI-owned session with Ctrl+C after saving.

## What the session protects

The loopback session authenticates the browser against remote and cross-site callers, and it separates the agent (bearer token) from the user (browser cookie) in the journal and in the settings that need confirmation. It is not a boundary against other processes on the machine: anything running as your account can read this data folder and can mint the browser cookie from `GET /dashboard`. Native plug-in code (`.vst3`) and SFZ banks are loaded into the bridge process and are not sandboxed, so only add plug-in folders you trust. Keep the Studio data folder private.

Model and SonicMaster commands run in a new process group on POSIX. Studio stops remaining members after the program exits or times out. Programs that move to another group or session escape this cleanup. On Windows, Studio uses a job object when available. Programs started through Task Scheduler run outside that job.

The dashboard asks you to type `TRUST` for new plug-in folders, `COMMAND` to change a model program, `AI` to run SonicMaster and `START` for billed Colab startup, generation or re-rendering.

A model runtime is set in Local models as one full path to an executable the operator chooses, and that choice is the trust boundary. The optional SonicMaster AI remaster command is set differently: it is an environment variable holding a whole command line whose options the operator writes, and the studio still passes only paths — the prompt reaches it as a file the studio writes. For both, the studio passes only its own fixed options and the paths of files it writes itself: the prompt and the tempo are written to files and only those paths reach the program, and nothing from a request is placed in its environment. A runtime that expects its own arguments — including ACE Music, whose `run` subcommand the studio no longer sends — needs an executable wrapper that reads the file the studio passes. Windows requires a .exe or .com file with an MZ header and refuses batch files and scripts. POSIX accepts executable files, including executable scripts.

## Layout

| Path | What it is | Portable? |
| --- | --- | --- |
| `miniapp/node/pawmusic_helper.py` | The bridge. One JSON request in, one JSON answer out. Every command goes through the engine's own `Tools/` modules, so track locks, file layout and Git history stay under the engine's control. | Yes. This is the contract to reuse. |
| `miniapp/node/server.mjs`, `lib.mjs` | A small HTTP API over the bridge, with caching, render and generation jobs, and the journal. | Yes. `server.mjs` is the seam for another harness. |
| `miniapp/client/` | The page: mixer, piano roll, Inspector, ABC score, sound report, model manager. Plain JavaScript, no build step. | Yes. |
| `miniapp/node/pawmusic-mcp.mjs` | The same commands as MCP tools. | Yes. Both hosts launch this entry point. |
| `plugin.json`, `mcp.json` | Portable plugin manifest and stdio transport used by Codex. | The repository marketplace points to this directory. |
| `miniapp/node/models.json` | The catalogue of models the engine can run, with licences and hardware needs. | Yes. |
| `miniapp/studio.json` | Studio's window level, read by the server and the window's check. | Yes. |
| `.minimax-plugin/plugin.json`, `package.json`, `miniapp/miniapp.json`, `pawmusic.mcp.json` | Plugin, Mini App and MCP manifests. | No. Replace these with the host's own wiring. |
| `skills/pawmusic-studio/SKILL.md` | How an agent should use the tools. | Rewrite for the new tool names. |

## Using the studio

See [Versions, recovery, exports and shared actions](VERSIONS.md) for the listening workflow, offline separation setup, CLI examples and the MCP contract.

### Follow view

The `Edit / Follow` switch at the top turns the dashboard into a read-only view of what the agent is doing: the whole song on the left, and on the right a running account with what changes, why, the values before and after, and a way to hear both. Following changes nothing in the song. Playback, the place in the song and the zoom stay as they were, the listening volume affects only what you hear, and the browser remembers the choice.

`Hear before` and `Hear after` switch between the two saved mixes at the same place in the song. Both use the same fixed gain and Live monitor limiter, without export normalization or the export limiter. If a track needs printing, Follow starts with the audio through the changed bars. Both mixes keep their automatic level estimates until the next Play, seek or loop after measurement finishes. `Back to now` returns to the original playback mode at the current position.

Choose `Hear the finished export` to hear the selected side with its final loudness. This can take as long as a render. Some effects on the full mix or a send can only play this way.

The account includes work done before you switched to it and while Studio was closed. It is kept inside the song folder under `.pawmusic/follow/`, with a copy of the audio files the song read at each step, so a before can still be heard after a file is replaced or removed. Those copies take disk space while the account names them. Snapshots and the master cache leave the folder out. Agents fill in the plain-language part with `studio_say` (what is coming, where and why) and `studio_ask` (shows a question; the answer is still given in the chat).

Changes to faders, sends, returns, the master, level automation, sections, built-in effects and added tracks apply while the song keeps playing. A printed plug-in effect, a removed track or a change of length still restarts the audio. When the live mix cannot play the master chain, Studio says to re-render to hear a master change.

## How it reaches the engine

The bridge imports the engine's `Tools/` modules from the engine folder named in the plugin's
configuration, and runs with that checkout's Python. Recovery, export and native actions accept
local paths. Settings keeps the engine, song folders and plug-in folders in the plugin's
data folder. A song is a folder the engine owns, so a lock or a Git snapshot means the same thing
whether the change came from the page, the agent or the engine's own command line.

## Requirements

- A pawmusic checkout with the portable Windows rack installed (see `STUDIO.md` at the repository
  root). Without the rack, pawmusic instruments and plug-ins cannot render.
- Node.js 22 or newer for Studio and its MCP server, plus the engine's Python 3.12 environment for the bridge.

## Adapting it

Start from `COMMANDS` at the bottom of `pawmusic_helper.py`: it is the whole surface, and
`server.mjs` and `pawmusic-mcp.mjs` are thin wrappers over it. A different harness can call the
bridge directly over stdio (one JSON line per request) and keep the page, or replace the page and
keep the bridge.
