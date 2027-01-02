import { execute, openStudio, openStudioView, releaseRuntime, serve } from './session.mjs';
import { randomBytes } from 'node:crypto';
import { KIT_INSTRUCTIONS, KIT_RESOURCES, KIT_TOOLS, callKit, kitDir, readKitResource } from './plugin-kit.mjs';
import { BINDING_FIELDS, actions, controls, listPart, refuseUnknown } from '../client/actions.mjs';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliMeta, reportsSent, traceTool, withIntent } from './learn-mcp.mjs';
import { AUDIO_KINDS, Helper, HttpError, NAME_RULE, SAFE, author, isName, listJobs, loadConfig, nextUndo, pythonFor, readJournal, recordJournal, startJob, writing } from './lib.mjs';
import { actionName, shorten, wantsDetail } from './answers.mjs';
import { FOLLOW_TOOLS, followCall, post as postFollow } from './follow-mcp.mjs';
import { createQuestions } from './snapshot-question.mjs';
import { agentReads, readPart } from './seen.mjs';
import { CO_CREATE } from './cocreation.mjs';

const pluginRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const fromCodex = process.argv[2] === '--codex';
// Every harness shares ~/.pawmusic/studio. A host's own folder is used only while it alone has a song list.
function findDataDir() {
  if (process.env.PAWMUSIC_STUDIO_DATA) return process.env.PAWMUSIC_STUDIO_DATA;
  const given = (!fromCodex && (process.env.MINIMAX_PLUGIN_DATA || process.env.PLUGIN_DATA)) || '';
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) return given;
  const root = join(home, '.minimax', 'v2', 'plugin-data');
  const standalone = join(home, '.pawmusic', 'studio');
  if (existsSync(join(standalone, 'config.json'))) return standalone;
  if (given) return existsSync(join(given, 'config.json')) ? given : standalone;
  let names = [];
  try {
    names = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return standalone;
  }
  names.sort((a, b) => (a === 'liveboards' ? -1 : b === 'liveboards' ? 1 : 0));
  for (const name of names) {
    for (const sub of [join(root, name, 'pawmusic'), join(root, name, 'plugins', 'pawmusic')]) {
      try {
        statSync(join(sub, 'config.json'));
        return sub;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
    }
  }
  return standalone;
}

const dataDir = findDataDir();
const logger = {
  error: (message, fields) => process.stderr.write('[pawmusic] ' + message + ' ' + JSON.stringify(fields) + '\n'),
  info: (message, fields) => process.stderr.write('[pawmusic] ' + message + (fields ? ' ' + JSON.stringify(fields) : '') + '\n'),
  warn: (message, fields) => process.stderr.write('[pawmusic] ' + message + (fields ? ' ' + JSON.stringify(fields) : '') + '\n'),
};

const SELECTION_KEYS = BINDING_FIELDS;
const SELECTION_INSTRUCTIONS = 'To edit what the musician has selected in the open Studio, call studio_action get.context with args.id. If its live is an object, pass it unchanged as args.live of studio_action midi (or of command, only for operations studio_action list → selection allows); list → selection gives the complete steps and what each refusal means. If live is null, liveUnavailable says why: tell the musician, and never edit unbound or retry without live instead. studio_write_midi replaces a whole track and is never bound to a selection.';
const SYNTHS = ['pluck', 'pad', 'sub_bass', 'kit', 'saw', 'triangle', 'square', 'sine'];
const TOOLS = [
  {
    name: 'studio_open',
    description: 'Launch or reuse the full interactive local pawmusic Studio: the desktop window when the view setting chooses it, otherwise a local dashboard link. view overrides the setting: browser, auto or window. song selects a song in the desktop window, or adds ?song= to a browser link. If the answer says the desktop window opened (opened: "window"), tell the user and do not also open a link. Otherwise open the returned loopback URL in the browser or give the user a clickable link; after an auto fallback, tell the user the code and message, except that not_installed or not_windows means just give the link without mentioning the window. Keep this connection open while editing.',
    inputSchema: {
      type: 'object',
      properties: {
        view: { type: 'string', description: 'browser, auto or window. Overrides PAWMUSIC_OPEN and the saved open setting.' },
        song: { type: 'string', description: 'Song id to open or select in the desktop window.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'studio_close',
    description: 'Stop the dashboard started by this connector after edits are saved. Other Studio sessions are left running.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'studio_action',
    description: 'Studio API exposed to the connector, reads and writes. Call list for arguments and get.commands for typed native CLI operations. To edit what the musician selected in the open Studio, call get.context: its live is a ready binding to pass unchanged as args.live of midi or command (list → selection has the steps); when live is null, liveUnavailable says why, so ask the musician instead of editing unbound. Use command with operation and fields to run one; command remote.start, remote.generate, remote.midi-gen, remote.lego, remote.repaint, remote.transcribe and remote.load spend billed Colab compute and need confirm set to START (none is needed when fields.state-file names the Studio\'s local worker, except for remote.start). midi.check says which of a track\'s notes the recording supports and changes nothing (list → noteCheck); use it before refining a performance built from a transcription. Dashboard-only settings, licence, plug-in trust and AI-mastering actions are refused. Compare actions include ' + controls.compare.join(', ') + '. Transport actions include ' + controls.transport.join(', ') + '.',
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['list', ...actions.map((entry) => entry.name)] },
      args: { type: 'object', description: 'Studio arguments, with id for a configured song and ref for a snapshot. Long answers come short; detail true gives the full one.' },
    }, required: ['action'], additionalProperties: false },
  },
  ...FOLLOW_TOOLS,
  {
    name: 'studio_status',
    description: 'List the configured pawmusic songs with their tracks, locks and Git state, plus the engine status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'studio_song',
    description: 'Read one song: its canonical song.json and status summary.',
    inputSchema: { type: 'object', properties: { songId: { type: 'string' } }, required: ['songId'], additionalProperties: false },
  },
  {
    name: 'studio_journal',
    description: 'Read what the user changed in the studio since a sequence number, so you can learn from their edits before changing a song. Each entry says what was done, why, and for a level or tone move why that channel; next_undo names what the next Undo would remove. The newest entries come short: track keeps one channel, detail true gives everything with the values before and after.',
    inputSchema: { type: 'object', properties: { songId: { type: 'string' }, since: { type: 'number' }, track: { type: 'string' }, detail: { type: 'boolean' } }, required: ['songId'], additionalProperties: false },
  },
  {
    name: 'studio_write_midi',
    description: 'Replace the notes of a MIDI track. Times are in beats; the track is re-validated against its instrument. Existing controller and pitch-wheel events are kept unless you pass cc or wheel, which replace that controller list for the whole track (omit bars when passing cc or wheel). Pass base, the file_sha a MIDI read returned (studio_action get.midi), to keep what changed since that read: edits to other notes are combined with yours as separate Undo steps, and edits that touch the same notes are refused with midi_conflict and nothing is written. Without base the notes replace the whole part as given. Without bars this replaces the whole track. To change a few notes, give bars: only the notes that start in those bars are replaced and everything else stays, so read just those bars with studio_action get.midi (args bars) and send them back changed. It is never bound to the musician\'s selection; for a selection edit use studio_action get.context, then midi with args.live.',
    inputSchema: {
      type: 'object',
      properties: {
        songId: { type: 'string' },
        track: { type: 'string' },
        notes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              beat: { type: 'number' },
              dur: { type: 'number' },
              pitch: { type: 'integer' },
              vel: { type: 'integer' },
              ch: { type: 'integer' },
              track: { type: 'integer', description: 'The part inside the file, as a read returns it.' },
            },
            required: ['beat', 'dur', 'pitch', 'vel'],
            additionalProperties: false,
          },
        },
        cc: {
          type: 'array',
          description: 'Optional whole-track MIDI CC events (e.g. CC64 sustain, CC11 expression, CC74 palm mute). Omit to keep existing CCs; cannot be combined with bars.',
          items: {
            type: 'object',
            properties: {
              beat: { type: 'number' },
              control: { type: 'integer' },
              value: { type: 'integer' },
              ch: { type: 'integer' },
              track: { type: 'integer' },
            },
            required: ['beat', 'control', 'value'],
            additionalProperties: false,
          },
        },
        wheel: {
          type: 'array',
          description: 'Optional whole-track MIDI pitch-bend events (-8192 to 8191). Omit to keep existing bends; cannot be combined with bars.',
          items: {
            type: 'object',
            properties: {
              beat: { type: 'number' },
              pitch: { type: 'integer' },
              ch: { type: 'integer' },
              track: { type: 'integer' },
            },
            required: ['beat', 'pitch'],
            additionalProperties: false,
          },
        },
        base: { type: 'string', description: 'The file_sha of the notes you edited, from a MIDI read.' },
        bars: { type: ['integer', 'array'], items: { type: 'integer' }, description: 'A bar number or [first, last], counting from 1, last included. Replace only the notes that start there; every note sent must start there.' },
      },
      required: ['songId', 'track', 'notes'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_add_track',
    description: 'Add an empty MIDI track that plays through a built-in synth.',
    inputSchema: {
      type: 'object',
      properties: { songId: { type: 'string' }, track: { type: 'string' }, synth: { type: 'string', enum: SYNTHS } },
      required: ['songId', 'track'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_render',
    description: 'Start a render of a song and return the job id. Use studio_jobs to see when it finishes. A newer render of the same song and tag replaces the older, which ends as cancelled. An optional bar range renders only that slice; loudness is measured unless turned off.',
    inputSchema: {
      type: 'object',
      properties: {
        songId: { type: 'string' },
        tag: { type: 'string' },
        final: { type: 'boolean' },
        bars: { type: ['integer', 'array'], items: { type: 'integer' }, description: 'A bar number or [first, last] to render only those bars, counting from 1 as Studio shows them, last included.' },
        start_bar: { type: 'number' },
        end_bar: { type: 'number' },
        preroll_s: { type: 'number' },
        loudness: { type: 'boolean' },
      },
      required: ['songId'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_storage',
    description: 'See and reduce what a song folder uses on disk. usage shows the total, the parts and every render with its state (complete, packed or recipe) and why it stays complete. list shows what a cleanup would do and free and changes nothing; it returns an id. clean carries out exactly that list and needs plan with the id from list, so tell the person what the list holds and get their yes first. Packing is lossless: track files come back byte for byte. drop: true also removes track files a rebuild has just matched byte for byte, keeping the finished song and the recipe; after a pawmusic update such tracks may come back slightly different. limit_gb keeps the song under that many GB from then on by doing this to the oldest renders; a list with limit_gb names those it would take now in limit_drops. limit_off stops that. keep and unkeep mark a render that must stay complete. A list may also name history: what Follow kept to play changes older than its newest 800, which nothing can make again; say so before cleaning. restore brings track files back. clean and restore return a job: poll studio_jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        songId: { type: 'string' },
        action: { type: 'string', enum: ['usage', 'list', 'clean', 'keep', 'unkeep', 'restore', 'limit_off'] },
        plan: { type: 'string' },
        drop: { type: 'boolean' },
        limit_gb: { type: 'number' },
        tag: { type: 'string' },
      },
      required: ['songId', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_jobs',
    description: 'List studio jobs (renders and generation) with their status, all of them or those of one song. A running job may be waiting for its turn (its progress says so), and studio_action jobs.cancel ends one. Find the job id studio_render returned and poll until it is no longer running. A finished render carries verdict {ok, partial, silent, track_errors}: only status done with verdict.ok true is a working render. Report a failed job, partial, silent or track_errors to the user as it is; never undo on your own. The newest jobs come short; jobId gives one with its full receipt.',
    inputSchema: { type: 'object', properties: { songId: { type: 'string' }, jobId: { type: 'string' }, detail: { type: 'boolean' } }, additionalProperties: false },
  },
  {
    name: 'studio_snapshot',
    description: 'Commit the song state to the song folder\'s own Git repository. The result may include checkpoint_question, '
      + 'at most one optional question about a musical edit that was kept. If it holds ask_the_person, ask it once with your own '
      + 'question tool or in chat, and not when nobody is present. If it holds outcome, the host already asked: do not ask again.',
    inputSchema: {
      type: 'object',
      properties: { songId: { type: 'string' }, message: { type: 'string' }, detail: { type: 'boolean' } },
      required: ['songId', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_list_plugins',
    description: 'List the VST3 plug-ins found in the studio\'s plug-in folders. Pass only to load one plug-in and read its name, kind and parameter names.',
    inputSchema: { type: 'object', properties: { only: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'studio_instruments',
    description: 'List the pawmusic instruments the engine knows, which of them this rack can play, and the presets written for each. Under strings it lists the guitar and bass instruments whose strings keep ringing: what each is good and not good for, their starting points, banks, tunings and settings. Read-only in this tool: studio_action can write the same settings.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'studio_set_engine',
    description: 'Set the instrument of a MIDI track: a built-in synth, a pawmusic instrument, pawmusic\'s strings for guitar and bass (type "strings" with a preset, or name recorded or modelled; read studio_instruments first; naming only the instrument or starting point the track already has keeps everything, a field you send replaces that one and "" or {} clears it, and another instrument or starting point starts fresh), or a VST3 or SFZ plug-in at an absolute path. It does not render: call studio_render after a switch or an undo. An open Studio page plays the new mix once it is rendered. A new pluck track is in tune and stores params.tuning "tuned"; a pluck track without it keeps its earlier sound. Switch one only when asked, with type "synth", name "pluck" and params { "tuning": "tuned" } or { "tuning": "original" }. Instruments have named variants: studio_instruments lists them under variants, each with the instrument it belongs to (of), what one hears (line) and the engine to pass (type, name and params: tone, attack, kit, echo for Copper, fade for Maple, high_notes for the recorded strings of any starting point, or version "earlier" or "current"). It keeps the track\'s other settings; a variant moves the track to the current sound, and version "earlier" plays it as older songs do, in any song.',
    inputSchema: {
      type: 'object',
      properties: {
        songId: { type: 'string' },
        track: { type: 'string' },
        type: { type: 'string', enum: ['synth', 'paw', 'strings', 'vst3', 'sfz'] },
        name: { type: 'string', description: 'For strings: recorded or modelled.' },
        preset: { type: 'string', description: 'For strings: a starting point from studio_instruments.' },
        path: { type: 'string' },
        params: { type: 'object', additionalProperties: { type: ['number', 'boolean', 'string'] } },
        bank: { type: 'string', description: 'For recorded strings: an installed bank from studio_instruments. An SFZ of the person\'s own goes in path.' },
        tuning: { description: 'For strings: a tuning name from studio_instruments, or the open strings as MIDI notes, lowest first.' },
        settings: { type: 'object', description: 'For strings: single controls by name, over the preset\'s.', additionalProperties: { type: ['number', 'boolean', 'string'] } },
      },
      required: ['songId', 'track', 'type'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_set_fx',
    description: 'Replace the whole effect chain of a track. Prefer starting with pawmusic\'s built-in Effect Machines via studio_action get.shelf and shelf.add (vibrance, drums, guitar, bass, keys, synth, vocal, space, movement, master-machine) or editing single tools, levels, sends and side-chains with studio_action tools.edit before hand-wiring a full chain here. When replacing the whole chain, use pawmusic\'s own tools, for example { "fx": "paw:comp", "id": "comp-1", "params": {...} }. Stages like { "fx": "Reverb", "room_size": 0.4, "wet_level": 0.3 } are older effects, kept so songs that use them still sound the same. An empty list clears the effects.',
    inputSchema: {
      type: 'object',
      properties: {
        songId: { type: 'string' },
        track: { type: 'string' },
        stageOrder: { type: 'array', items: { type: 'integer' } },
        fx: { type: 'array', items: { type: 'object', properties: { fx: { type: 'string' } }, required: ['fx'], additionalProperties: true } },
      },
      required: ['songId', 'track', 'fx'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_set_sends',
    description: 'Replace the sends of a track, as an object of return bus name to level in decibels.',
    inputSchema: {
      type: 'object',
      properties: { songId: { type: 'string' }, track: { type: 'string' }, sends: { type: 'object', additionalProperties: { type: 'number' } } },
      required: ['songId', 'track', 'sends'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_set_returns',
    description: 'Add, change or remove return buses. Each bus has a chain (builtin:room, builtin:hall, builtin:plate, a preset name, or a list of effect stages) and a gain_db; null removes a bus.',
    inputSchema: {
      type: 'object',
      properties: { songId: { type: 'string' }, returns: { type: 'object', additionalProperties: true } },
      required: ['songId', 'returns'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_analyze',
    description: 'Measure a rendered file of a song: level, frequency balance, stereo width over time and the loudest section. Use it to describe a mix with numbers.',
    inputSchema: {
      type: 'object',
      properties: { songId: { type: 'string' }, tag: { type: 'string' }, kind: { type: 'string', enum: ['master', 'stem', 'return', 'raw'] }, name: { type: 'string' } },
      required: ['songId'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_abc_read',
    description: 'Read the notes of a MIDI track as ABC notation.',
    inputSchema: { type: 'object', properties: { songId: { type: 'string' }, track: { type: 'string' } }, required: ['songId', 'track'], additionalProperties: false },
  },
  {
    name: 'studio_abc_write',
    description: 'Replace the notes of a MIDI track with ABC notation. Controllers are kept; notes that stay on the same beat and pitch keep their velocity.',
    inputSchema: { type: 'object', properties: { songId: { type: 'string' }, track: { type: 'string' }, abc: { type: 'string' } }, required: ['songId', 'track', 'abc'], additionalProperties: false },
  },
  {
    name: 'studio_models',
    description: 'List the models the engine can run, with their licences, video memory needs and what this computer can run. Read-only in this tool: studio_action reaches the setup routes, and the user sets models up in the studio.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'studio_get_automation',
    description: 'Read the breakpoint automation of a track: gain_db, pan, sends and effect parameters, each as {bar, beat, value} points with bar and beat counting from 1.',
    inputSchema: {
      type: 'object',
      properties: { songId: { type: 'string' }, track: { type: 'string' } },
      required: ['songId', 'track'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_set_automation',
    description: 'Replace the breakpoint automation of a track. Curves are lists of {bar, beat?, value} points, bar and beat counting from 1 (the older [position from 0, value] pairs still work): gain_db (dB), pan (-1..1), sends (bus name to dB points), and fx lanes with stage, param and points; a pawmusic tool lane also carries the tool id as tool, and follows it when the chain changes.',
    inputSchema: {
      type: 'object',
      properties: { songId: { type: 'string' }, track: { type: 'string' }, automation: { type: 'object', additionalProperties: true } },
      required: ['songId', 'track', 'automation'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_set_master',
    description: 'Update the master section of a song: gain_db, ceiling_db, limiter, tail_pad_s, fx stages, loudness_target_lufs, true_peak_ceiling_dbtp, normalize, reference, mix and low_end. low_end (with limiter "true_peak") is what the ceiling does with low notes and the kick: "kick_rounded" (new songs) keeps low notes round and rounds off the tip of the kick; "kick_whole" keeps the tip and everything dips with it; "bass_apart" limits the bass on its own, so a kick ducks hats and pads less; "earlier" is the earlier limiter, a little louder but rough in the low notes when pushed; null goes by the song\'s sound. limiter is "true_peak" ("True peak (no boost)", new songs: no gain below ceiling_db, which is then a true-peak ceiling in dBTP), "maximizer" ("Maximizer": louder, squeezes the loud parts, the older sound; adds gain, ceiling_db is a sample-peak ceiling) or "fixed_gain" ("Turn the whole song down": no peak is touched; the export is lowered by the one amount that puts its highest true peak under ceiling_db, and Live plays it untouched); songs saved without it use the maximizer. Only the keys passed are changed.',
    inputSchema: {
      type: 'object',
      properties: { songId: { type: 'string' }, master: { type: 'object', additionalProperties: true } },
      required: ['songId', 'master'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_sections',
    description: 'Read a song\'s named sections, or replace them by passing sections. Each section has id, name, bars [first, last] counting from 1, and color (start_bar and end_bar, positions from 0, are still accepted).',
    inputSchema: {
      type: 'object',
      properties: { songId: { type: 'string' }, sections: { type: 'array', items: { type: 'object', additionalProperties: true } } },
      required: ['songId'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_measure',
    description: 'Read the loudness, per-track peak and RMS, and master level from an existing render receipt without rendering again.',
    inputSchema: {
      type: 'object',
      properties: { songId: { type: 'string' }, tag: { type: 'string' } },
      required: ['songId'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_fx_schema',
    description: 'List the older built-in effects that songs may already use, and each parameter\'s name, type, range, default and step. For new work use the paw: tools. Read-only in this tool: studio_action can write the same settings.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'studio_midi_ops',
    description: 'Apply a MIDI operation to a track: quantize, humanize, transpose, split (by pitch, channel or voice) or merge (other tracks into this one). Returns the resulting notes.',
    inputSchema: {
      type: 'object',
      properties: {
        songId: { type: 'string' },
        track: { type: 'string' },
        op: { type: 'string', enum: ['quantize', 'humanize', 'transpose', 'split', 'merge'] },
        args: { type: 'object', additionalProperties: true },
      },
      required: ['songId', 'track', 'op'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_undo',
    description: 'Take back your own last change to a song; changes by the musician or another agent stay. The answer names what was undone (undid) and what your next Undo would remove (next_undo). Refused, with who changed what, when someone has since changed the same thing. To take back one chosen step or everything an agent did since a time, use studio_action get.history and history.take-back.',
    inputSchema: { type: 'object', properties: { songId: { type: 'string' }, detail: { type: 'boolean' } }, required: ['songId'], additionalProperties: false },
  },
  {
    name: 'studio_redo',
    description: 'Redo the last change you undid. Refused when someone has since changed the same thing.',
    inputSchema: { type: 'object', properties: { songId: { type: 'string' }, detail: { type: 'boolean' } }, required: ['songId'], additionalProperties: false },
  },
  {
    name: 'studio_restore_snapshot',
    description: 'Start a new branch at a saved snapshot, preserving the original branch.',
    inputSchema: {
      type: 'object',
      properties: { songId: { type: 'string' }, ref: { type: 'string' } },
      required: ['songId', 'ref'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_master_reference',
    description: 'Read the master reference match of a song, or set it by passing path and optional match and amount. Pass a null path to clear it.',
    inputSchema: {
      type: 'object',
      properties: {
        songId: { type: 'string' },
        path: { type: ['string', 'null'] },
        match: { type: 'array', items: { type: 'string', enum: ['rms', 'spectrum', 'width', 'peak'] } },
        amount: { type: 'number' },
      },
      required: ['songId'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_master_candidates',
    description: 'Render and rank several master variants of a song so the user can compare and choose. Each candidate carries the exact master settings, integrated LUFS, loudness range, true peak, peak, RMS, stereo correlation, spectral distance to the master reference when set, and a documented score. The baseline (current master) is always index 0. Pass read: true to read the last ranked set for the tag without rendering.',
    inputSchema: {
      type: 'object',
      properties: {
        songId: { type: 'string' },
        tag: { type: 'string' },
        strategies: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, label: { type: 'string' }, master: { type: 'object', additionalProperties: true } },
            additionalProperties: false,
          },
        },
        read: { type: 'boolean' },
      },
      required: ['songId'],
      additionalProperties: false,
    },
  },
  {
    name: 'studio_master_ai',
    description: 'Read the optional SonicMaster AI remaster state for a rendered tag. The remaster itself runs only from the Studio Master pane after the user types AI there. It regenerates audio with a generative model rather than applying a measured chain; it does not score or rank anything and no claim is made that it is better. It reads renders/<tag>/master.wav and writes renders/<tag>/master.ai.wav, never replacing or changing the deterministic master. Pass read: true to read the last AI remaster without running anything.',
    inputSchema: {
      type: 'object',
      properties: {
        songId: { type: 'string' },
        tag: { type: 'string' },
        read: { type: 'boolean' },
      },
      required: ['songId'],
      additionalProperties: false,
    },
  },
];

TOOLS.push(...KIT_TOOLS);
const session = 'mcp-' + randomBytes(6).toString('hex');
// The program this connector works for, as it names itself. History and Undo tell agents apart by it.
let client = '';
const reads = agentReads();

let { config } = await loadConfig({ dataDir: dataDir || null, pluginRoot, logger });
let helper = new Helper({ pluginRoot, config: () => config, logger });
const script = join(pluginRoot, 'miniapp/node/pawmusic_helper.py');

function songById(id) {
  const song = config.songs.find((item) => item.id === id);
  if (!song) throw new HttpError(404, 'unknown_song', 'That song is not configured. Known songs: ' + config.songs.map((item) => item.id).join(', '));
  return song;
}

// A finished render can still be partial (a track failed) or silent. Say so next to "done".
function verdict(job) {
  const receipt = job && job.status === 'done' && job.result && job.result.receipt;
  if (!receipt || typeof receipt !== 'object') return job;
  const errors = receipt.track_errors && typeof receipt.track_errors === 'object' ? receipt.track_errors : {};
  const partial = receipt.partial === true || Object.keys(errors).length > 0;
  const silent = typeof receipt.master_peak_dbfs === 'number' && receipt.master_peak_dbfs <= -150;
  return { ...job, verdict: { ok: !partial && !silent, partial, silent, track_errors: errors } };
}

function needString(args, key) {
  const value = args && args[key];
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'invalid_value', key + ' is required.');
  return value.trim();
}

let opening;
async function closeStudio() {
  const current = await opening;
  if (!current?.dispose) return { closed: false };
  await current.dispose();
  opening = undefined;
  return { closed: true };
}

async function openBrowserShared() {
  opening ??= openStudio({ dataDir, pluginRoot, logger });
  try {
    const opened = await opening;
    if (!opened.dispose) opening = undefined;
    return opened;
  } catch (error) {
    opening = undefined;
    throw error;
  }
}

// get.audio hands over the file itself: this server runs beside the song folder, so a path says more
// than 64 KB of base64. data or offset still read the bytes.
async function audioFile(args) {
  const { config: current } = await loadConfig({ dataDir, pluginRoot, logger });
  const song = current.songs.find((item) => item.id === args.id);
  if (!song) throw new HttpError(404, 'unknown_song', 'That song is not configured. Known songs: ' + current.songs.map((item) => item.id).join(', '));
  const kind = String(args.kind ?? '');
  if (!AUDIO_KINDS.includes(kind)) throw new HttpError(400, 'invalid_kind', 'Invalid audio kind.');
  const safe = (key, value) => {
    if (!SAFE.test(String(value ?? '')) || String(value).startsWith('.') || String(value).includes('..')) throw new HttpError(400, 'invalid_name', 'Invalid ' + key + '.');
    return String(value);
  };
  // A stem, return or master name is the engine's own free text; a saved version keeps its strict file name.
  const named = String(args.name ?? '');
  if (kind !== 'version' && !isName(named)) throw new HttpError(400, 'invalid_name', 'Invalid name. ' + NAME_RULE);
  const request = { engine: current.engine, song: song.dir, kind, name: kind === 'version' ? safe('name', args.name) : named };
  if (args.file !== undefined && (kind === 'sound' || kind.startsWith('raw'))) {
    if (!isName(String(args.file), 120)) throw new HttpError(400, 'invalid_name', 'Invalid file. ' + NAME_RULE);
    request.file = String(args.file);
  }
  if (kind !== 'version') request.tag = safe('tag', args.tag ?? (kind.startsWith('raw') ? 'studio' : undefined));
  const reader = new Helper({ pluginRoot, config: () => current, logger });
  try {
    const found = await reader.request('resolve', request);
    return { ...found, more: 'This is the file on this computer. args.data true returns it as base64 instead, 64 KB at a time from args.offset.' };
  } finally {
    reader.dispose();
  }
}

// The note check's clips go the same way: the agent gets the file, not its bytes.
async function checkClip(args) {
  const { config: current } = await loadConfig({ dataDir, pluginRoot, logger });
  const song = current.songs.find((item) => item.id === args.id);
  if (!song) throw new HttpError(404, 'unknown_song', 'That song is not configured. Known songs: ' + current.songs.map((item) => item.id).join(', '));
  if (!isName(String(args.track ?? ''))) throw new HttpError(400, 'invalid_name', 'Invalid track name. ' + NAME_RULE);
  const reader = new Helper({ pluginRoot, config: () => current, logger });
  try {
    return await reader.request('note_check_audio', { engine: current.engine, song: song.dir, track: String(args.track), file: String(args.file ?? '') });
  } finally {
    reader.dispose();
  }
}

// A studio_action call: detail is this server's own argument, and the answer is shortened on the way out.
async function act(action, args, meta) {
  // These two answer here, so they are checked here; every other action is checked as it is sent.
  if (action === 'get.audio' || action === 'get.midi.check.audio') refuseUnknown(action, args);
  if (action === 'get.audio' && !wantsDetail(args) && args.data !== true && args.data !== 'true' && args.offset === undefined) return audioFile(args);
  if (action === 'get.midi.check.audio') return checkClip(args);
  const rest = { ...args };
  delete rest.detail;
  // Only get.audio's data is this server's: other routes have their own, which must arrive.
  if (action === 'get.audio') delete rest.data;
  const part = listPart(action, rest);
  if (part && rest.expect_revision === undefined) rest.expect_revision = reads.revision(rest.id, part);
  // Taken before the read: a save that lands during it makes the next replacement read again.
  const shown = readPart(action, rest);
  const before = shown && shown !== '*' ? await revisionOf(rest.id) : undefined;
  const result = await execute({ dataDir, pluginRoot, logger, keep: process.argv[2] !== '--action' }, action, rest, { ...meta, writer: session, agent: client });
  if (shown) reads.read(rest.id, shown, shown === '*' ? result?.revision : before);
  else if (action === 'undo' || action === 'redo') reads.rewound(rest.id);
  else if (rest.expect_revision !== undefined) reads.read(rest.id, part, result?.revision);
  return result;
}

async function revisionOf(songId) {
  try {
    const current = (await loadConfig({ dataDir: dataDir || null, pluginRoot, logger })).config;
    const song = current.songs.find((item) => item.id === songId);
    if (!song) return undefined;
    config = current;
    return (await helper.request('song_revision', { engine: current.engine, song: song.dir })).revision;
  } catch {
    return undefined;
  }
}

// A direct tool changes the song through the same Studio route as studio_action, so every open page saves
// its pending edits first, one set of checks applies and the history row is written in one place.
async function studio(action, args, meta, part) {
  const read = part ? reads.revision(args.id, part) : undefined;
  const result = await execute({ dataDir, pluginRoot, logger, keep: process.argv[2] !== '--action' }, action,
    read ? { ...args, expect_revision: read } : args, { ...meta, writer: session, agent: client, traced: true });
  // Only a list the agent has read is followed through its own writes: writing is not reading.
  if (read) reads.read(args.id, part, result.revision);
  const { revision, ...answer } = result;
  return answer;
}

// For a write that has no Studio route: the open pages save their pending edits first all the same.
async function savePages(meta) {
  try {
    await execute({ dataDir, pluginRoot, logger, keep: process.argv[2] !== '--action' }, 'transport', { action: 'flush' }, { ...meta, writer: session, traced: true });
  } catch (error) {
    if (error.code !== 'no_dashboard') throw error;
  }
}

// The names a tool's own schema does not list, at any depth it closes, with the ones it does list there.
function strayArguments(schema, value, at = '') {
  if (Array.isArray(value)) return schema?.items ? value.flatMap((item) => strayArguments(schema.items, item, at)) : [];
  if (!schema || !value || typeof value !== 'object') return [];
  const known = schema.properties || {};
  return Object.entries(value).flatMap(([key, item]) => {
    if (Object.hasOwn(known, key)) return strayArguments(known[key], item, at + key + '.');
    if (schema.additionalProperties === false) return [{ name: at + key, taken: Object.keys(known) }];
    return strayArguments(typeof schema.additionalProperties === 'object' ? schema.additionalProperties : undefined, item, at + key + '.');
  });
}

// Refused before anything is read, reported or written: a tool that dropped a name would look as if it
// had used it. why and title say what a call is for on any tool; detail only where an answer comes short.
function checkArguments(name, args) {
  const tool = TOOLS.find((item) => item.name === name);
  // studio_action and studio_open check their own, and name what a binding sent to the wrong place means.
  if (!tool || name === 'studio_action' || name === 'studio_open' || !args || typeof args !== 'object') return;
  const known = tool.inputSchema.properties || {};
  const extra = ['why', 'title', ...(actionName(name, args) ? ['detail'] : []), ...(name === 'studio_write_midi' ? ['live', ...SELECTION_KEYS] : [])];
  // The plug-in kit checks what is inside its spec and params itself, with its own codes.
  const listed = KIT_TOOLS.includes(tool) ? Object.fromEntries(Object.keys(known).map((key) => [key, {}])) : known;
  const schema = { ...tool.inputSchema, properties: { ...Object.fromEntries(extra.map((key) => [key, {}])), ...listed } };
  const stray = strayArguments(schema, args);
  if (!stray.length) return;
  const taken = [...new Set(stray[0].taken.filter((key) => !extra.includes(key) || Object.hasOwn(known, key)))];
  throw new HttpError(400, 'unknown_argument', name + ' takes ' + (taken.join(', ') || 'no arguments') + (stray[0].name.includes('.') ? ' inside ' + stray[0].name.split('.').slice(0, -1).join('.') : '')
    + '. Unknown: ' + stray.map((item) => item.name).join(', ') + '. Nothing was run.');
}

async function call(name, args, meta) {
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'studio_open') {
    const stray = Object.keys(a).filter((key) => key !== 'view' && key !== 'song');
    if (stray.length) throw new HttpError(400, 'invalid_value', 'studio_open takes view and song; ' + stray.join(', ') + ' would be ignored. Nothing was opened.');
    const opened = await openStudioView({ dataDir, pluginRoot, logger }, { view: a.view, song: a.song, openBrowser: openBrowserShared });
    const { dispose, ...result } = opened;
    if (result.opened === 'window') return result;
    return { ...result, owned: Boolean(dispose) };
  }
  if (name === 'studio_close') {
    await reportsSent();
    return closeStudio();
  }
  if (name === 'studio_action') {
    const stray = Object.keys(a).filter((key) => key !== 'action' && key !== 'args' && key !== 'why' && key !== 'title');
    if (stray.length) {
      throw new HttpError(400, stray.includes('live') ? 'live_binding_misplaced' : 'invalid_value',
        'studio_action takes action, args and why; ' + stray.join(', ') + ' would be ignored' + (stray.includes('live') ? ', so the edit would not be bound to the selection. Put live inside args' : '') + '. Nothing was run.');
    }
    return act(needString(a, 'action'), a.args || {}, meta);
  }
  if (dataDir) {
    const next = await loadConfig({ dataDir, pluginRoot, logger });
    if (config.engine !== next.config.engine || config.python !== next.config.python ||
        JSON.stringify(config.plugins) !== JSON.stringify(next.config.plugins)) {
      helper.dispose();
      helper = new Helper({ pluginRoot, config: () => config, logger });
    }
    config = next.config;
  }
  if (!config.engine && name !== 'studio_journal' && name !== 'studio_jobs' && name !== 'plugin_kit_contract') {
      throw new HttpError(503, 'not_configured', 'Use studio_open and set the pawmusic engine and song folders in Settings.');
  }
  if (name === 'plugin_route' || name === 'plugin_rollback') await savePages(meta);
  if (name.startsWith('plugin_')) return callKit(name, a, { helper, config, dataDir, session, songById, needString, recordJournal });
  switch (name) {
    case 'studio_status': {
      const [songs, doctor] = await Promise.all([
        helper.request('songs', { engine: config.engine, songs: config.songs }),
        helper.request('doctor', { engine: config.engine }),
      ]);
      return { songs: songs.songs, doctor };
    }
    case 'studio_song': {
      const song = songById(needString(a, 'songId'));
      const result = await helper.request('song', { engine: config.engine, song: song.dir });
      reads.read(song.id, '*', result.revision);
      return result;
    }
    case 'studio_journal': {
      const song = songById(needString(a, 'songId'));
      if (!dataDir) throw new HttpError(503, 'no_data_dir', 'The studio data folder is unknown, so the journal cannot be read.');
      const since = typeof a.since === 'number' ? a.since : 0;
      return { entries: await readJournal(dataDir, song.id, since), next_undo: await nextUndo(dataDir, song.id, helper, { engine: config.engine, song: song.dir }) };
    }
    case 'studio_write_midi': {
      const binding = Object.keys(a).filter((key) => key === 'live' || SELECTION_KEYS.includes(key));
      if (binding.length) {
        throw new HttpError(400, 'live_unsupported', 'studio_write_midi is never bound to the selection, so ' + binding.join(', ') + ' cannot be used here. For a selection edit use studio_action midi with args.live from get.context. Nothing was written.');
      }
      if ((a.cc !== undefined || a.wheel !== undefined) && a.bars != null) {
        throw new HttpError(400, 'invalid_value', 'cc and wheel replace the whole track\'s controllers and cannot be combined with bars. Leave bars out.');
      }
      const song = songById(needString(a, 'songId'));
      const track = needString(a, 'track');
      const payload = { id: song.id, track, notes: a.notes, bars: a.bars, base: a.base, keep_controls: true };
      if (a.cc !== undefined) payload.cc = a.cc;
      if (a.wheel !== undefined) payload.wheel = a.wheel;
      return studio('midi', payload, meta, 'notes:' + track);
    }
    case 'studio_add_track': {
      const song = songById(needString(a, 'songId'));
      const { journal, ...added } = await studio('track.add', { id: song.id, track: needString(a, 'track'), synth: a.synth }, meta);
      return added;
    }
    case 'studio_render': {
      const song = songById(needString(a, 'songId'));
      if (!dataDir) throw new HttpError(503, 'no_data_dir', 'The studio data folder is unknown, so jobs cannot be tracked.');
      const range = a.bars != null || a.start_bar != null || a.end_bar != null || a.preroll_s > 0;
      const tag = typeof a.tag === 'string' && a.tag.trim() ? a.tag.trim() : range ? 'audition' : 'studio';
      if (a.loudness !== undefined && typeof a.loudness !== 'boolean') throw new HttpError(400, 'invalid_value', 'loudness must be true or false.');
      const args = { engine: config.engine, song: song.dir, tag, flac: a.final === true, loudness: a.loudness === undefined ? true : a.loudness, kit: kitDir(dataDir), song_id: song.id };
      for (const key of ['start_bar', 'end_bar', 'preroll_s']) {
        if (a[key] === undefined || a[key] === null) continue;
        if (typeof a[key] !== 'number' || !Number.isFinite(a[key])) throw new HttpError(400, 'invalid_value', key + ' must be a number.');
        args[key] = a[key];
      }
      if (a.bars != null) args.bars = a.bars;
      return startJob({
        plugins: config.plugins,
        dataDir,
        python: pythonFor(config),
        script,
        kind: 'render_song',
        songId: song.id,
        summary: 'Render ' + tag,
        args,
        logger,
      });
    }
    case 'studio_jobs': {
      if (!dataDir) return { jobs: [] };
      const jobs = (await listJobs(dataDir)).map(verdict);
      return { jobs: typeof a.songId === 'string' ? jobs.filter((job) => job.songId === a.songId) : jobs };
    }
    case 'studio_storage': {
      const song = songById(needString(a, 'songId'));
      const action = needString(a, 'action');
      const args = { engine: config.engine, song: song.dir, action, plan: a.plan, drop: a.drop === true, limit_gb: a.limit_gb, tag: a.tag };
      if (action !== 'clean' && action !== 'restore') return helper.request('storage', args, 10 * 60 * 1000);
      if (action === 'clean') needString(a, 'plan');
      if (!dataDir) throw new HttpError(503, 'no_data_dir', 'The studio data folder is unknown, so jobs cannot be tracked.');
      return startJob({
        plugins: config.plugins,
        dataDir,
        python: pythonFor(config),
        script,
        kind: 'storage',
        songId: song.id,
        summary: action === 'clean' ? 'Tidy the song folder' : 'Bring back the track files of ' + a.tag,
        args,
        logger,
      });
    }
    case 'studio_snapshot': {
      const song = songById(needString(a, 'songId'));
      const message = needString(a, 'message');
      const { journal, ...result } = await studio('snapshot', { id: song.id, message }, meta);
      const question = await questions.afterSave({ config, song, commit: result.commit, args: a });
      return question ? { ...result, checkpoint_question: question } : result;
    }
    case 'studio_list_plugins':
      return helper.request('plugins_list', { engine: config.engine, dirs: config.plugins || [], only: typeof a.only === 'string' ? a.only : undefined });
    case 'studio_instruments':
      return helper.request('instruments', { engine: config.engine });
    case 'studio_set_engine': {
      const song = songById(needString(a, 'songId'));
      const { track, label } = await studio('track.engine', { id: song.id, track: needString(a, 'track'), type: a.type, name: a.name, preset: a.preset, path: a.path, params: a.params, bank: a.bank, tuning: a.tuning, settings: a.settings }, meta);
      return { track, label };
    }
    case 'studio_set_fx': {
      const song = songById(needString(a, 'songId'));
      const track = needString(a, 'track');
      const result = await studio('track.fx', { id: song.id, track, fx: a.fx, stageOrder: a.stageOrder }, meta, 'fx:' + track);
      return { track: result.track };
    }
    case 'studio_set_sends': {
      const song = songById(needString(a, 'songId'));
      const track = needString(a, 'track');
      const result = await studio('track.sends', { id: song.id, track, sends: a.sends }, meta, 'sends:' + track);
      return { track: result.track };
    }
    case 'studio_set_returns': {
      const song = songById(needString(a, 'songId'));
      const { journal, ...result } = await studio('song.returns', { id: song.id, returns: a.returns }, meta, 'returns');
      return result;
    }
    case 'studio_analyze': {
      const song = songById(needString(a, 'songId'));
      const kind = typeof a.kind === 'string' && a.kind ? a.kind : 'master';
      const args = { engine: config.engine, song: song.dir, kind, name: typeof a.name === 'string' && a.name ? a.name : 'master' };
      if (kind !== 'raw') args.tag = typeof a.tag === 'string' && a.tag ? a.tag : 'studio';
      return helper.request('analyze', args);
    }
    case 'studio_abc_read': {
      const song = songById(needString(a, 'songId'));
      const track = needString(a, 'track');
      reads.read(song.id, 'notes:' + track, await revisionOf(song.id));
      return helper.request('abc_read', { engine: config.engine, song: song.dir, track });
    }
    case 'studio_abc_write': {
      const song = songById(needString(a, 'songId'));
      const track = needString(a, 'track');
      const result = await studio('abc', { id: song.id, track, abc: a.abc }, meta, 'notes:' + track);
      return { track: result.track, source: result.source, inspect: result.inspect, validate: result.validate, journal: result.journal };
    }
    case 'studio_models': {
      if (!dataDir) throw new HttpError(503, 'no_data_dir', 'The studio data folder is unknown.');
      return helper.request('models', { engine: config.engine, data_dir: dataDir, policy: 'commercial' }, 60000);
    }
    case 'studio_get_automation': {
      const song = songById(needString(a, 'songId'));
      const track = needString(a, 'track');
      reads.read(song.id, 'automation:' + track, await revisionOf(song.id));
      return helper.request('track_automation', { engine: config.engine, song: song.dir, track });
    }
    case 'studio_set_automation': {
      const song = songById(needString(a, 'songId'));
      const track = needString(a, 'track');
      const result = await studio('track.automation', { id: song.id, track, automation: a.automation }, meta, 'automation:' + track);
      return { track: result.track };
    }
    case 'studio_set_master': {
      const song = songById(needString(a, 'songId'));
      const result = await studio('song.master', { id: song.id, master: a.master }, meta, listPart('song.master', { master: a.master }));
      return { master: result.master };
    }
    case 'studio_sections': {
      const song = songById(needString(a, 'songId'));
      if (a.sections === undefined) {
        reads.read(song.id, 'sections', await revisionOf(song.id));
        return helper.request('sections', { engine: config.engine, song: song.dir });
      }
      const result = await studio('song.sections', { id: song.id, sections: a.sections }, meta, 'sections');
      return { sections: result.sections };
    }
    case 'studio_measure': {
      const song = songById(needString(a, 'songId'));
      const tag = typeof a.tag === 'string' && a.tag.trim() ? a.tag.trim() : 'studio';
      return helper.request('measure', { engine: config.engine, song: song.dir, tag });
    }
    case 'studio_fx_schema': {
      const data = await helper.request('fx_schema', { engine: config.engine });
      return data.schema;
    }
    case 'studio_midi_ops': {
      const song = songById(needString(a, 'songId'));
      const track = needString(a, 'track');
      const op = needString(a, 'op');
      if (a.args !== undefined && (!a.args || typeof a.args !== 'object' || Array.isArray(a.args))) throw new HttpError(400, 'invalid_value', 'MIDI op arguments must be an object.');
      const result = await studio('midi.ops', { id: song.id, track, op, args: a.args ?? {} }, meta, 'notes:' + track);
      return { notes: result.notes, track: result.track, created: result.created };
    }
    case 'studio_undo':
    case 'studio_redo': {
      const song = songById(needString(a, 'songId'));
      const { journal, ...result } = await studio(name === 'studio_undo' ? 'undo' : 'redo', { id: song.id }, meta);
      reads.rewound(song.id);
      return result;
    }
    case 'studio_restore_snapshot': {
      const song = songById(needString(a, 'songId'));
      const { journal, ...result } = await studio('snapshot.restore', { id: song.id, ref: needString(a, 'ref') }, meta);
      return result;
    }
    case 'studio_master_reference': {
      const song = songById(needString(a, 'songId'));
      if (!Object.prototype.hasOwnProperty.call(a, 'path')) return helper.request('master_reference', { engine: config.engine, song: song.dir });
      const result = await studio('master.reference', { id: song.id, path: a.path ?? null, match: a.match, amount: a.amount }, meta);
      return { reference: result.reference };
    }
    case 'studio_master_candidates': {
      const song = songById(needString(a, 'songId'));
      const tag = typeof a.tag === 'string' && a.tag.trim() ? a.tag.trim() : 'studio';
      if (a.strategies !== undefined && !Array.isArray(a.strategies)) throw new HttpError(400, 'invalid_value', 'strategies must be a list of candidate strategies.');
      const args = { engine: config.engine, song: song.dir, tag, read: a.read === true };
      if (a.strategies !== undefined) args.strategies = a.strategies;
      return helper.request('master_candidates', args);
    }
    case 'studio_master_ai': {
      const song = songById(needString(a, 'songId'));
      const tag = typeof a.tag === 'string' && a.tag.trim() ? a.tag.trim() : 'studio';
      if (a.read !== true) throw new HttpError(403, 'dashboard_required', 'Run the AI remaster from the Studio Master pane.');
      try {
        return await helper.request('master_ai', { engine: config.engine, song: song.dir, tag, read: true });
      } catch (error) {
        if (error && error.code === 'ai_unconfigured') throw new HttpError(503, 'ai_unconfigured', error.message, error.detail);
        if (error && error.code === 'ai_failed') throw new HttpError(502, 'ai_failed', error.message, error.detail);
        throw error;
      }
    }
    default:
      throw new HttpError(404, 'unknown_tool', 'Unknown tool.');
  }
}

function send(message) {
  if (questions.withhold(message)) return;
  process.stdout.write(JSON.stringify(message) + '\n');
}
const questions = createQuestions({ send, report: (path, body) => postFollow(dataDir, path, body) });

function openCliArgs(argv) {
  const given = {};
  let index = 0;
  if (argv[0] && argv[0].trim().startsWith('{')) {
    const parsed = JSON.parse(argv[0]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('session open takes a JSON object or --view and --song.');
    Object.assign(given, parsed);
    index = 1;
  }
  for (; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--view' || arg === '--song') {
      if (index + 1 >= argv.length) throw new Error(arg + ' needs a value.');
      given[arg.slice(2)] = argv[++index];
    } else if (arg.startsWith('--view=') || arg.startsWith('--song=')) {
      const split = arg.indexOf('=');
      given[arg.slice(2, split)] = arg.slice(split + 1);
    } else {
      throw new Error('Unknown option ' + arg + ' for session open. Use --view and --song.');
    }
  }
  for (const key of Object.keys(given)) {
    if (key !== 'view' && key !== 'song') throw new Error('Unknown option ' + key + ' for session open. Use --view and --song.');
  }
  return given;
}

if (process.argv[2] === '--action') {
  try {
    const action = process.argv[3] || 'list';
    if (action === 'serve') await serve({ dataDir, pluginRoot, logger });
    else if (action === 'open') {
      const given = openCliArgs(process.argv.slice(4));
      const opened = await openStudioView({ dataDir, pluginRoot, logger }, { view: given.view, song: given.song });
      const { dispose, ...result } = opened;
      if (typeof dispose === 'function') {
        const stop = () => { Promise.resolve(dispose()).catch(() => {}).finally(() => process.exit(0)); };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      }
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
      const given = JSON.parse(process.argv[4] || '{}');
      const data = shorten(action, given, await writing.run({}, () => act(action, given, cliMeta(process.argv.slice(5)))));
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    }
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  } finally { helper.dispose(); }
} else {
const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const text = line.trim();
  if (!text) return;
  let request;
  try {
    request = JSON.parse(text);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (Array.isArray(request)) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: batches are not supported.' } });
    return;
  }
  if (questions.receive(request)) return;
  const id = request.id;
  if (id === undefined || id === null) return;
  try {
    if (request.method === 'initialize') {
      questions.negotiate(request.params);
      client = String(request.params?.clientInfo?.title || request.params?.clientInfo?.name || '').slice(0, 80);
      const wanted = request.params && request.params.protocolVersion;
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(wanted) ? wanted : '2025-11-25',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'pawmusic', version: '0.6.1' },
          instructions: [fromCodex && CO_CREATE, SELECTION_INSTRUCTIONS, KIT_INSTRUCTIONS].filter(Boolean).join(' '),
        },
      });
      return;
    }
    if (request.method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (request.method === 'resources/list' || request.method === 'resources/templates/list') {
      send({ jsonrpc: '2.0', id, result: request.method === 'resources/list' ? { resources: KIT_RESOURCES } : { resourceTemplates: [] } });
      return;
    }
    if (request.method === 'resources/read') {
      try {
        send({ jsonrpc: '2.0', id, result: await readKitResource(request.params && request.params.uri, { helper, config }) });
      } catch (error) {
        send({ jsonrpc: '2.0', id, error: { code: -32002, message: String(error && error.message), data: { code: error && error.code } } });
      }
      return;
    }
    if (request.method === 'tools/list') {
      const tools = withIntent(TOOLS);
      if (fromCodex) {
        const action = tools.find((tool) => tool.name === 'studio_action');
        action.description = 'Make each change in the visible Studio song with a top-level title for Follow. Never bypass this tool with shell or direct file edits. ' + action.description;
      }
      send({ jsonrpc: '2.0', id, result: { tools } });
      return;
    }
    if (request.method === 'tools/call') {
      const params = request.params || {};
      try {
        checkArguments(params.name, params.arguments);
        const full = params.name === 'studio_say' || params.name === 'studio_ask'
          ? await followCall(dataDir, params.name, params.arguments)
          : await author.run({ kind: 'agent', name: client }, () => writing.run({}, () => traceTool({ dataDir, name: params.name, args: params.arguments, tools: TOOLS, coCreate: fromCodex }, (args, meta) => call(params.name, args, meta))));
        const given = params.name === 'studio_action' ? params.arguments?.args : params.arguments;
        const { followWarning, ...answer } = full?.followWarning ? full : {};
        const short = shorten(actionName(params.name, params.arguments), given || {}, followWarning ? answer : full);
        const data = followWarning ? { ...short, followWarning } : short;
        const structured = data && typeof data === 'object' && !Array.isArray(data) ? { structuredContent: data } : {};
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], ...structured, isError: false } });
      } catch (error) {
        const message = error instanceof HttpError ? error.message : String(error && error.message);
        const code = error && typeof error.code === 'string' ? error.code : 'failed';
        const kit = typeof params.name === 'string' && params.name.startsWith('plugin_');
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: kit ? code + ': ' + message : message }], structuredContent: { error: { code, message } }, isError: true } });
      }
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  } catch (error) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(error && error.message) } });
  }
});
rl.on('close', async () => {
  helper.dispose();
  await reportsSent();
  await releaseRuntime();
  await closeStudio();
  process.exit(0);
});
}
