import { AsyncLocalStorage } from 'node:async_hooks';
import { dashboard } from './control.mjs';
import { learnMode } from './learn.mjs';
import { followRecorder } from './follow.mjs';
import { followRenders } from './follow-render.mjs';
import { followRoutes } from './follow-routes.mjs';
import { versionRoutes } from './versions-routes.mjs';
import { clipRoutes } from './clip-routes.mjs';
import { noteCheckRoutes } from './note-check-routes.mjs';
import { alignedTime, matchGain } from '../client/version-time.js';
import { accentPreset } from '../client/accent-presets.js';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { createServer } from 'node:http';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { SAFE, NAME_RULE, NOTHING_TO_UNDO, isName, HttpError, Helper, cancelJob, interpreterFor, jobProgress, listJobs, loadConfig, normalizeConfig, pythonFor, journalEdit, journalStamp, journalTicket, historyStep, nextUndo, readJournal, recordJournal, appendJournal, startJob, studioRenders, stepText, writing, author, updates } from './lib.mjs';
import { idleRunner } from './idle.mjs';
import { claimStudio } from './studio-claim.mjs';
import { kitDir } from './plugin-kit.mjs';
import { BINDING_FIELDS, bindingStray, routeFields } from '../client/actions.mjs';
import { find, opsFor, search } from '../client/names.mjs';
import { ownSounds, readMachines, readNames, shelfEntries, trackNameFor } from './shelf.mjs';
import { OPEN_VIEWS } from './open-window.mjs';

const STATIC_TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};
const TTL = { doctor: 5000, songs: 2000, song: 2000, tags: 5000, render: 5000, raw: 2000, peaks: 60000, midi: 5000, resolve: 30000, worker: 2000, analyze: 30000, models: 10000, automation: 5000, measure: 5000, masterRef: 5000, masterCandidates: 5000, fxSchema: 60000, fxPresets: 10000 };
const MAX_BODY = 4 * 1024 * 1024;
const TIDY_SETTLE_MS = 30000;
const TIDY_AGAIN_MS = 30 * 60 * 1000;
// Listing a large song for the first time reads every old track file once.
const STORAGE_MS = 10 * 60 * 1000;
const lowPriority = (pid, logger) => {
  try {
    if (pid) setPriority(pid, constants.priority.PRIORITY_LOW);
  } catch (error) {
    logger?.warn('studio.storage.priority_unchanged', { code: error.code });
  }
};
// A long song's automatic levels are some megabytes per dozen tools.
const MAX_LEVELS_BODY = 128 * 1024 * 1024;
const unzip = promisify(gunzip);
const ROLES = ['generate', 'midi_generate', 'lego', 'repaint'];
const FREE_REMOTE = new Set(['remote.status', 'remote.models', 'remote.unload', 'remote.stop', 'remote.push-notebook']);
// Engine operations that only read, so an open page need not save before them.
const READ_OPERATIONS = new Set(['studio.plan', 'studio.check', 'project.status', 'project.branches', 'project.log', 'project.verify-locks',
  'midi.inspect', 'midi.validate', 'ingest.devices', 'remote.status', 'remote.models', 'samples.check', 'samples.list', 'sources.check', 'takes.list', 'perform.list', 'machines']);
const escapeRegExp = (value) => value.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');

// Replace the configured folders in a message, never ordinary words: a folder with a
// single path segment is skipped, and a match must start at a word boundary.
export function redactPaths(value, dirs) {
  let text = String(value ?? '');
  for (const dir of (dirs || []).filter(Boolean)) {
    // Engine errors spell paths with forward slashes, single backslashes or doubled backslashes (Python repr).
    const parts = String(dir).split(/[\\/]+/).filter(Boolean).map(escapeRegExp);
    if (parts.length < 2) continue;
    text = text.replace(new RegExp('(^|[^\\w])' + parts.join('[\\\\/]{1,2}'), 'gi'), '$1<path>');
  }
  return text;
}
const LICENCE_POLICIES = ['commercial', 'conditional', 'all'];
const DEFAULT_LICENCE = { policy: 'commercial', allow_conditional: false, allow_noncommercial: false };

export function isNetworkSharePath(value) {
  return /^[\\/]{2}/.test(String(value));
}

async function readWindowLevel(pluginRoot) {
  try {
    const raw = JSON.parse(await readFile(join(pluginRoot, 'miniapp', 'studio.json'), 'utf8'));
    return Number.isInteger(raw?.window) ? raw.window : undefined;
  } catch {
    return undefined;
  }
}

// The licence terms a model runs under are a saved setting, never a request field.
async function readLicence(dataDir) {
  try {
    const raw = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8'));
    const licence = raw && typeof raw.licence === 'object' && raw.licence ? raw.licence : {};
    return {
      policy: LICENCE_POLICIES.includes(licence.policy) ? licence.policy : DEFAULT_LICENCE.policy,
      allow_conditional: licence.allow_conditional === true,
      allow_noncommercial: licence.allow_noncommercial === true,
    };
  } catch {
    return { ...DEFAULT_LICENCE };
  }
}

function normaliseLicence(raw, current) {
  if (raw === undefined || raw === null) return current;
  if (typeof raw !== 'object') throw new HttpError(400, 'invalid_value', 'licence must be an object.');
  const policy = raw.policy === undefined ? current.policy : String(raw.policy);
  if (!LICENCE_POLICIES.includes(policy)) throw new HttpError(400, 'invalid_value', 'Unknown licence policy.');
  const flag = (value, fallback) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') throw new HttpError(400, 'invalid_value', 'Licence choices must be true or false.');
    return value;
  };
  return {
    policy,
    allow_conditional: flag(raw.allow_conditional, current.allow_conditional),
    allow_noncommercial: flag(raw.allow_noncommercial, current.allow_noncommercial),
  };
}

/** @param {import('./miniapp-api.js').MiniAppContext} context */
export async function start(context) {
  if (!['127.0.0.1', '::1', 'localhost'].includes(context.listen.host)) throw new Error('Studio requires a loopback listener.');
  const clientRoot = join(context.pluginRoot, 'miniapp/client');
  const script = join(context.pluginRoot, 'miniapp/node/pawmusic_helper.py');
  const windowLevel = await readWindowLevel(context.pluginRoot);
  const workerDir = join(context.dataDir, 'worker');
  const localStatePath = join(workerDir, 'local_state.json');
  const { config: initial, save } = await loadConfig({ dataDir: context.dataDir, pluginRoot: context.pluginRoot, logger: context.logger });
  let config = initial;

  // Configuration writes run one at a time and read the latest saved state when they apply, so a
  // read-modify-write cannot overwrite a change another client made in the meantime.
  let configQueue = Promise.resolve();
  const mutateConfig = (apply) => {
    const run = configQueue.then(async () => {
      const next = await apply(config);
      await save(next);
      config = next;
      return next;
    });
    configQueue = run.then(() => {}, () => {});
    return run;
  };

  const isLocalPath = (file) => typeof file === 'string' && isAbsolute(file) && !/^[\\/]{2}/.test(file);
  const folderKey = (dir) => (process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir));
  // Adds a song folder Studio just made to its list, once, and gives its id.
  const listSong = async (engine, dir) => {
    if (config.engine !== engine) throw new HttpError(409, 'config_changed', 'Song created. Reopen it in the original engine.');
    const listed = (songs) => songs.find((song) => folderKey(song.dir) === folderKey(dir));
    const next = await mutateConfig((current) => (listed(current.songs) ? current : normalizeConfig({ ...current, songs: [...current.songs, { dir }] })));
    invalidate();
    return listed(next.songs).id;
  };

  const cache = new Map();
  let cacheGeneration = 0;
  const invalidate = () => {
    cacheGeneration += 1;
    cache.clear();
  };
  // A connected agent server edits songs in its own process, past this cache. Its journal row is
  // what the page reloads on, so a read that starts after the row is readable must not get an
  // answer cached before it.
  const journalStamps = new Map();
  const followJournals = async (ids) => {
    for (const id of ids) {
      const stamp = await journalStamp(context.dataDir, id);
      if (journalStamps.get(id) === stamp) continue;
      journalStamps.set(id, stamp);
      invalidate();
    }
  };
  const streams = new Set();
  const assets = new Map();
  const seenJobs = new Map();
  const startedAt = Date.now();
  let localWorker = null;
  const enableTestEngine = process.env.PAWMUSIC_ENABLE_TEST_ENGINE === '1';
  const live = dashboard(context.dataDir, context.headless ? context.apiToken : undefined, context.logger);
  const clients = new AsyncLocalStorage();
  // The Studio tab behind a dashboard request, which load of the song its view shows, and the revision that load had.
  const writers = new AsyncLocalStorage();
  // Set while a request carries the key of the person's other window (see control.mjs).
  const outside = new AsyncLocalStorage();
  // Who sends the running request, for the helper's revision check: a write made from the sender's own
  // earlier read and write is not another writer's change.
  const sender = new AsyncLocalStorage();
  // Spread into every helper write. The Studio page and the person's other window may not replace a whole
  // list without naming the revision they read; the connector sends what its agent read, and other
  // callers of the connector's token keep working without one.
  const checked = (body) => ({ require_revision: clients.getStore() === 'user', writer: sender.getStore() || '', ...(body?.expect_revision === undefined ? {} : { read_revision: body.expect_revision }) });
  const via = () => (outside.getStore() ? { via: 'window' } : {});
  // An agent, or the person's other window, changes a song only after every other open page has saved.
  const savePages = async (request) => {
    if (clients.getStore() === 'agent' || outside.getStore()) await live.dispatch('transport', { action: 'flush' }, { except: String(request.headers['x-pawmusic-client'] || '') });
  };
  // Settings that run programs stay with the Studio page itself.
  const pageOnly = () => clients.getStore() !== 'user' || Boolean(outside.getStore());
  // Edits made from the open Studio do not reload its song, so its view keeps the revision it loaded.
  // Each such edit reports the revision it moved the song from and to; for the tab that sent it, the
  // server keeps where that tab's own edits have taken the song since its view loaded the song
  // (see shownRevision). A tab's view stays current through its own edits and no one else's, and a
  // reload starts it afresh from what was on disk.
  const ownChain = (h) => {
    const request = h.request.bind(h);
    h.request = async (cmd, args = {}, ...rest) => {
      const result = await request(cmd, args, ...rest);
      const writer = writers.getStore();
      if (clients.getStore() === 'user' && writer?.view && writer.load && result && /^[0-9a-f]{16}$/.test(String(result.revision_before))
        && /^[0-9a-f]{16}$/.test(String(result.revision)) && result.revision !== result.revision_before) {
        const song = config.songs.find((item) => item.dir === args.song);
        if (song) {
          const key = song.id + '|' + writer.tab;
          const seen = ownViews.get(key);
          const from = seen && seen.view === writer.view && seen.load === writer.load ? seen.current : writer.view;
          ownViews.set(key, { view: writer.view, load: writer.load, current: from === result.revision_before ? result.revision : null });
        }
      }
      return result;
    };
    return h;
  };
  const lifetime = new AbortController();
  const makeHelper = () => new Helper({
    pluginRoot: context.pluginRoot, config: () => config, logger: context.logger, lifetime: lifetime.signal,
  });
  let helper = ownChain(makeHelper());
  // Live's returns are measured and printed in a helper of their own, so stems never wait behind them.
  let returnsHelper = null;
  // Tracks are printed for Live in a helper of their own, so a print never queues behind or holds up a read.
  let printHelper = null;
  // The step history is read in a helper of its own too, so a journal read never waits behind a long write.
  let historyHelper = null;
  const historyReader = () => (historyHelper ||= makeHelper());
  // Edited clips are laid for Live by a helper of their own: it keeps what it heard in a long recording.
  let clipHelper = null;
  const player = () => (clipHelper ||= makeHelper());

  const cached = async (key, ttl, produce, fresh) => {
    const now = Date.now();
    const hit = cache.get(key);
    if (!fresh && hit && hit.expires > now) return hit.value;
    const generation = cacheGeneration;
    const value = await produce();
    if (generation === cacheGeneration) cache.set(key, { expires: Date.now() + ttl, value });
    return value;
  };
  // Rendered assets belong to a tag, and any process may finish a render
  // under that tag. Key those reads by the receipt and publish marker on
  // disk so cached paths, peaks and metadata follow the completed render.
  const renderStamps = new Map();
  const fileStamp = async (path) => {
    try {
      const info = await stat(path, { bigint: true });
      return info.ino + ':' + info.size + ':' + info.mtimeNs;
    } catch {
      return 'none';
    }
  };
  const renderedPrefix = async (song, tag) => {
    const scope = 'rendered|' + song.id + '|' + tag + '|';
    const folder = join(song.dir, 'renders', tag);
    const stamp = (await fileStamp(join(folder, 'render_receipt.json'))) + '|' + (await fileStamp(join(folder, '.publishing'))) + '|' + (await fileStamp(join(folder, 'packed.json')));
    if (renderStamps.get(scope) !== stamp) {
      for (const key of cache.keys()) if (key.startsWith(scope)) cache.delete(key);
      renderStamps.set(scope, stamp);
    }
    return scope + stamp + '|';
  };
  const songById = (id) => {
    const song = config.songs.find((item) => item.id === id);
    if (!song) throw new HttpError(404, 'unknown_song', 'That song is not configured.');
    return song;
  };
  const safeParam = (url, name) => {
    const value = url.searchParams.get(name) ?? '';
    if (!SAFE.test(value) || value.startsWith('.') || value.includes('..')) throw new HttpError(400, 'invalid_name', 'Invalid ' + name + '.');
    return value;
  };
  const safeText = (value, what) => {
    if (typeof value !== 'string' || !SAFE.test(value) || value.startsWith('.') || value.includes('..')) throw new HttpError(400, 'invalid_name', 'Invalid ' + what + '.');
    return value;
  };
  // A track (or return) name is the engine's own free text; only one that cannot be one file name is refused.
  const trackParam = (url) => {
    const value = url.searchParams.get('track') ?? '';
    if (!isName(value)) throw new HttpError(400, 'invalid_name', 'Invalid track. ' + NAME_RULE);
    return value;
  };
  const trackName = (value) => {
    if (!isName(value)) throw new HttpError(400, 'invalid_name', 'Invalid track name. ' + NAME_RULE + ' ' + NOTHING_TO_UNDO);
    return value;
  };
  const audioArgs = (url) => {
    const song = songById(url.searchParams.get('id') ?? '');
    const kind = url.searchParams.get('kind') ?? '';
    if (!['master', 'master_ai', 'stem', 'return', 'raw', 'raw_return', 'version', 'sound'].includes(kind)) throw new HttpError(400, 'invalid_kind', 'Invalid audio kind.');
    const named = url.searchParams.get('name') ?? '';
    const name = kind === 'version' ? safeParam(url, 'name') : named;
    if (kind !== 'version' && !isName(name)) throw new HttpError(400, 'invalid_name', 'Invalid name. ' + NAME_RULE);
    const args = { song: song.dir, kind, name };
    if (kind !== 'version' && kind !== 'sound') args.tag = kind.startsWith('raw') && !url.searchParams.has('tag') ? 'studio' : safeParam(url, 'tag');
    // Live reading in pieces stays with the file it started on; its cached name may hold a spaced track name.
    if (kind.startsWith('raw') && url.searchParams.has('file')) {
      const file = url.searchParams.get('file') ?? '';
      if (!isName(file, 120)) throw new HttpError(400, 'invalid_name', 'Invalid file. ' + NAME_RULE);
      args.file = file;
    }
    if (kind === 'sound' && url.searchParams.has('file')) args.file = safeParam(url, 'file');
    return args;
  };
  const redact = (value) => redactPaths(value, [config.engine, ...config.songs.map((song) => song.dir)]);
  const redactDeep = (value) => {
    if (typeof value === 'string') return redact(value);
    if (Array.isArray(value)) return value.map(redactDeep);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, item] of Object.entries(value)) out[key] = redactDeep(item);
      return out;
    }
    return value;
  };
  const sanitize = (detail) => redact(detail).slice(0, 300);
  // A headless runtime answers one command and ends, so only a Studio someone can open keeps the history.
  const recorder = context.headless ? null : followRecorder({ songs: () => config.songs, logger: context.logger });
  const learn = learnMode({ dataDir: context.dataDir, songs: () => config.songs, redact: redactDeep, logger: context.logger, recorder });
  // An edit of the musician's live selection names the tab, song, track, passage, notes and revision it
  // was read against. The open view is asked again here, just before the write; the helper then checks
  // the revision on disk inside its serialized write, so nothing changed underneath is overwritten.
  const sameNotes = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length
    && a.every((n, i) => ['beat', 'dur', 'pitch', 'vel', 'ch', 'track'].every((key) => n?.[key] === b[i]?.[key]));
  // Per Studio tab and song: the load its view shows and the revision it loaded, and where its own edits
  // have since taken the song (null once someone else's edit came in between, so the view is behind until
  // it reloads). A later load of the song in that tab never inherits the entry.
  const ownViews = new Map();
  const shownRevision = (songId, view) => {
    const raw = view?.song && /^[0-9a-f]{16}$/.test(String(view.song.revision)) ? view.song.revision : null;
    const seen = raw ? ownViews.get(songId + '|' + String(view.tab?.tab || '')) : null;
    return seen && seen.view === raw && seen.load === view.tab?.load && seen.current ? seen.current : raw;
  };
  // Saved notes as the dashboard reads them back: the tick Studio writes a note at (rounded half to even
  // as the engine's write_midi does) and the same rounded key the dashboard uses for its selection.
  const tickOf = (x) => { const f = Math.floor(x); const d = x - f; return d > 0.5 || (d === 0.5 && f % 2 !== 0) ? f + 1 : f; };
  const savedKey = (n) => [Math.round(n.beat * 1e4), Math.round(n.dur * 1e4), n.pitch, n.vel, n.ch ?? 0, n.track ?? 0].join('|');
  const diskKeys = (doc) => {
    const tpb = Number(doc?.ticks_per_beat) || 960;
    return (doc?.notes || []).map((n) => {
      const start = Math.max(0, tickOf(Number(n.start_beat) * tpb));
      const end = Math.max(start + 1, tickOf((Number(n.start_beat) + Number(n.dur_beat)) * tpb));
      return savedKey({ beat: start / tpb, dur: Math.max(1 / tpb, end / tpb - start / tpb), pitch: n.pitch, vel: n.velocity, ch: n.channel ?? 0, track: n.track ?? 0 });
    });
  };
  // Every note the binding names must be in the saved file; a draft note the file does not have is never
  // offered as ready.
  const notesOnDisk = (selected, doc) => {
    const left = diskKeys(doc);
    for (const note of selected) {
      const at = left.indexOf(savedKey(note));
      if (at < 0) return false;
      left.splice(at, 1);
    }
    return true;
  };
  // A passage is ready to bind only when what the dashboard shows is what the saved file has. A draft
  // note (an unsaved edit, a refused save or an open review's draft) is not; an unchanged note or a loop
  // whose bars hold the saved notes still is.
  const verifyPassage = async (song, view) => {
    const p = view?.passage;
    if (!song || !p || !p.track) return null;
    try {
      if (p.source === 'notes' && view.notes?.selected?.length) {
        const doc = (await helper.request('midi', { engine: config.engine, song: song.dir, track: p.track })).to_json;
        return notesOnDisk(view.notes.selected, doc) ? null : 'unsaved-notes';
      }
      if (p.source === 'loop' && Array.isArray(p.roll)) {
        const doc = (await helper.request('midi', { engine: config.engine, song: song.dir, track: p.track })).to_json;
        const tpb = Number(doc?.ticks_per_beat) || 960;
        const saved = (doc?.notes || []).map((n) => {
          const start = Math.max(0, tickOf(Number(n.start_beat) * tpb));
          const end = Math.max(start + 1, tickOf((Number(n.start_beat) + Number(n.dur_beat)) * tpb));
          return { beat: start / tpb, dur: Math.max(1 / tpb, end / tpb - start / tpb), pitch: n.pitch, vel: n.velocity, ch: n.channel ?? 0, track: n.track ?? 0 };
        }).filter((n) => n.beat >= p.startBeat && n.beat < p.endBeat).map(savedKey).sort();
        return JSON.stringify(saved) === JSON.stringify([...p.roll].sort()) ? null : 'unsaved-notes';
      }
    } catch {
      return 'unsaved-notes';
    }
    return null;
  };
  // A binding is the live object get.context returns, copied unchanged. Anything else is the caller's
  // mistake, reported as such (400), never as the musician having moved the selection (409).
  const checkBinding = (bound, song, track, { bars = false } = {}) => {
    const wrong = [];
    if (!bound || typeof bound !== 'object' || Array.isArray(bound)) wrong.push('live must be the object get.context returned');
    else {
      if (typeof bound.tab !== 'string' || !bound.tab) wrong.push('live.tab is missing');
      if (bound.songId !== song.id) wrong.push(typeof bound.songId === 'string' ? 'live.songId is ' + JSON.stringify(bound.songId.slice(0, 80)) + ', but this request is for ' + JSON.stringify(song.id) : 'live.songId is missing');
      if (typeof bound.track !== 'string' || !bound.track) wrong.push('live.track is missing');
      else if (track !== undefined && bound.track !== track) wrong.push('live.track is ' + JSON.stringify(bound.track.slice(0, 80)) + ', but this request is for track ' + JSON.stringify(track));
      if (!Number.isFinite(bound.startBeat) || !Number.isFinite(bound.endBeat) || !(bound.startBeat < bound.endBeat)) wrong.push('live.startBeat and live.endBeat must be the passage read');
      for (const key of ['startBar', 'endBar']) if ((bars || bound[key] !== undefined) && !Number.isFinite(bound[key])) wrong.push('live.' + key + ' must be the bar read');
      if (!Array.isArray(bound.notes) || !bound.notes.every((n) => n && typeof n === 'object' && !Array.isArray(n))) wrong.push('live.notes must be the list read ([] for a loop)');
      if (!/^[0-9a-f]{16}$/.test(String(bound.revision))) wrong.push('live.revision is missing');
    }
    if (wrong.length) throw new HttpError(400, 'live_binding_invalid', 'The live binding is malformed: ' + wrong.join('; ') + '. Copy live from get.context unchanged. Nothing was written.');
  };
  // Binding fields sent outside live would otherwise be ignored and the request would run unbound.
  const BINDING_KEYS = BINDING_FIELDS;
  const refuseMisplaced = (body) => {
    const stray = body.live === undefined ? BINDING_KEYS.filter((key) => Object.hasOwn(body, key)) : [];
    if (stray.length) throw new HttpError(400, 'live_binding_misplaced', 'This request carries ' + stray.join(', ') + ' outside live, so it would not be bound to the selection. Put get.context\'s live object unchanged in live, or leave those out for an explicit unbound edit. Nothing was written.');
  };
  const confirmLive = async (song, track, bound) => {
    checkBinding(bound, song, track);
    const ack = live.dispatch('context', { action: 'read', id: song.id });
    if (!ack) throw new HttpError(409, 'live_view_unavailable', 'Studio is not open, so the musician\'s selection cannot be checked. Nothing was written.');
    const view = await ack;
    const unverified = await verifyPassage(song, view);
    if (unverified) view.ambiguity = [...(Array.isArray(view.ambiguity) ? view.ambiguity : []), unverified];
    if (!view?.song || !view.passage || !Array.isArray(view.ambiguity) || view.ambiguity.length || view.notes?.truncated) {
      throw new HttpError(409, 'live_context_ambiguous', 'The musician\'s selection is ambiguous right now. Nothing was written.');
    }
    const same = bound.songId === song.id && view.song.id === song.id && bound.track === track && view.passage.track === track
      && view.tab?.tab === bound.tab && view.passage.startBeat === bound.startBeat && view.passage.endBeat === bound.endBeat
      && sameNotes(view.notes?.selected ?? [], bound.notes ?? []);
    const bars = bound.startBar === undefined && bound.endBar === undefined
      || (view.passage.startBar === bound.startBar && view.passage.endBar === bound.endBar);
    if (!same || !bars) throw new HttpError(409, 'live_selection_changed', 'The musician changed the selection after it was read. Nothing was written.');
    if (shownRevision(song.id, view) !== bound.revision) throw new HttpError(409, 'stale_context', 'Studio has reloaded the song since the selection was read. Nothing was written.');
  };
  // An engine command bound to the selection must name exactly the bound track and bars (zero-based,
  // unrounded), or a take that a bound command made for this same selection. Which take came from which
  // selection is recorded here from the engine's own answer, not taken from the caller.
  const takeBindings = new Map();
  const asBar = (value) => {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) ? n : NaN;
  };
  const confirmLiveCommand = async (song, fields, bound) => {
    checkBinding(bound, song, undefined, { bars: true });
    let kind;
    if (Object.hasOwn(fields, 'take')) {
      const made = takeBindings.get(song.id + '|' + String(fields.take));
      if (!made || !['tab', 'songId', 'track', 'startBar', 'endBar'].every((key) => made[key] === bound[key])) {
        throw new HttpError(409, 'live_take_unbound', 'That take was not made for this selection. Nothing was run.');
      }
      kind = 'take';
    } else if (['track', 'start-bar', 'end-bar'].every((key) => Object.hasOwn(fields, key))) {
      if (fields.track !== bound.track || asBar(fields['start-bar']) !== bound.startBar || asBar(fields['end-bar']) !== bound.endBar) {
        throw new HttpError(409, 'live_target_mismatch', 'The command\'s track or bars are not the musician\'s selection. Nothing was run.');
      }
      kind = 'range';
    } else {
      throw new HttpError(400, 'live_unsupported', 'Only a command on a track and bars, or on a take made from them, can be bound to the selection.');
    }
    await confirmLive(song, bound.track, bound);
    return kind;
  };
  const json = (response, data, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(JSON.stringify(data));
  };
  const readJson = async (request, limit = MAX_BODY) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > limit) throw new HttpError(413, 'too_large', 'The request body is too large.');
      chunks.push(chunk);
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    } catch {
      throw new HttpError(400, 'invalid_json', 'The request body is not a JSON object.');
    }
    // A selection constraint is checked or refused, never ignored: only midi and command read live.
    const route = new URL(request.url, 'http://studio').pathname;
    if (request.method === 'POST' && route !== '/api/midi' && route !== '/api/command') {
      const markers = bindingStray(body, routeFields(route));
      if (markers.length) throw new HttpError(400, 'live_unsupported', 'This Studio route cannot be bound to the musician\'s selection, so ' + markers.join(', ') + ' would be ignored and it would run unbound. Only midi and command take live. Nothing was written.');
    }
    return body;
  };
  const text = (value, max, what) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw new HttpError(400, 'invalid_value', what + ' is required (up to ' + max + ' characters).');
    return value.trim();
  };
  // The setting names one program and nothing else, and the operator's choice
  // of that program is the trust boundary: no request value ever reaches its
  // arguments or its environment, so which program it is cannot arm code.
  const checkModelProgram = async (value) => {
    if (/[\r\n\0]/.test(value)) return 'The program path must be a single line.';
    if (/[\\/]$/.test(value)) return 'The program path must not end with a separator.';
    if (/^[A-Za-z]:[\\/]/.test(value) ? /:.*:/.test(value) : value.includes(':')) return 'That path names a stream, not a file.';
    const rooted = process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(value) : isAbsolute(value) && !value.startsWith('//');
    if (!rooted || /^[\\/]{2}/.test(value)) return 'Set the full local path to the runtime executable, for example C:\\Program Files\\Vendor\\runtime.exe.';
    let info;
    try {
      info = await stat(value);
    } catch {
      return 'That program was not found. Set the full path to the runtime executable.';
    }
    if (!info.isFile()) return 'That path is not a file.';
    if (process.platform === 'win32') {
      const error = 'Choose a Windows executable (.exe or .com), not a script or batch file.';
      if (!['.exe', '.com'].includes(extname(value).toLowerCase())) return error;
      try {
        const file = await open(value, 'r');
        try {
          const header = Buffer.alloc(2);
          await file.read(header, 0, header.length, 0);
          if (header.toString('latin1') !== 'MZ') return error;
        } finally {
          await file.close();
        }
      } catch {
        return 'That executable could not be read.';
      }
    } else if (!(info.mode & 0o111)) return 'That file is not an executable.';
    return '';
  };
  const journal = (song, kind, target, before, after, actor = clients.getStore() || 'user', ticket = undefined) => recordJournal(context.dataDir, song.id, actor, kind, target, before, after, ticket, via());
  // The dashboard listens on a new loopback port each session, so the saved accent cannot be
  // read from browser storage before the first paint. Mark the document instead.
  const withAccent = (body, accent) => {
    const html = body.toString('utf8');
    const marked = html.replace('<html lang="en">', '<html lang="en" data-accent="' + accentPreset(accent) + '">');
    return marked === html ? body : Buffer.from(marked, 'utf8');
  };

  const serveClientAsset = async (requestPath, method, response) => {
    if (method !== 'GET' && method !== 'HEAD') return false;
    if (typeof requestPath !== 'string' || !requestPath.startsWith('/')) return false;
    const BACKSLASH = String.fromCharCode(92);
    const NUL = String.fromCharCode(0);
    if (requestPath.includes(BACKSLASH) || requestPath.includes(NUL)) return false;
    let decoded;
    try {
      decoded = decodeURIComponent(requestPath);
    } catch {
      return false;
    }
    if (!decoded.startsWith('/') || decoded.includes(BACKSLASH) || decoded.includes(NUL)) return false;
    const relative = decoded.slice(1);
    if (!relative) return false;
    const segments = relative.split('/');
    if (segments.some((part) => part === '' || part === '.' || part === '..' || part.includes(':'))) return false;
    const name = segments[segments.length - 1];
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return false;
    const ext = name.slice(dot).toLowerCase();
    const contentType = STATIC_TYPES[ext];
    if (!contentType) return false;
    const root = resolve(clientRoot);
    const candidate = resolve(root, ...segments);
    if (candidate !== root && !candidate.startsWith(root + sep)) return false;
    let realRoot;
    let realCandidate;
    try {
      realRoot = await realpath(root);
      realCandidate = await realpath(candidate);
      const info = await stat(realCandidate);
      if (!info.isFile()) return false;
    } catch {
      return false;
    }
    if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) return false;
    let body = assets.get(decoded);
    if (!body) {
      try {
        body = await readFile(realCandidate);
      } catch {
        return false;
      }
      assets.set(decoded, body);
    }
    if (decoded === '/index.html') body = withAccent(body, config.accent);
    response.writeHead(200, { 'content-type': contentType, 'content-length': String(body.length), 'cache-control': 'no-store' });
    if (method === 'HEAD') response.end();
    else response.end(body);
    return true;
  };

  // True when the command line would use this Studio's local worker: an address in the environment
  // overrides any state file.
  const namesLocalWorker = (fields) => typeof fields['state-file'] === 'string'
    && !(process.env.PAWMUSIC_REMOTE_URL?.trim() && process.env.PAWMUSIC_REMOTE_TOKEN?.trim())
    && resolve(config.engine, fields['state-file']) === localStatePath;

  async function shutdownWorker(url, token) {
    try {
      await fetch(url + '/shutdown', { method: 'POST', headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) });
    } catch (error) {
      context.logger.warn('studio.worker.shutdown_unreachable', { code: error.name });
    }
  }

  async function startLocalWorker() {
    if (localWorker) return localWorker;
    const python = pythonFor(config);
    let runtime = null;
    try {
      runtime = JSON.parse(await readFile(join(workerDir, 'runtime.json'), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new HttpError(500, 'worker_config', 'Cannot read local worker settings. Check the file before continuing.');
    }
    const base = runtime && runtime.enabled && typeof runtime.python === 'string' && runtime.python ? runtime.python : python;
    try {
      await stat(base);
    } catch {
      throw new HttpError(503, 'python_missing', 'The Python interpreter for the engine was not found.');
    }
    const { command, env: venvEnv } = await interpreterFor(base);
    await mkdir(workerDir, { recursive: true });
    try {
      const old = JSON.parse(await readFile(localStatePath, 'utf8'));
      if (old.status === 'running' && old.url && old.token) await shutdownWorker(old.url, old.token);
    } catch (error) {
      if (error.code !== 'ENOENT') throw new HttpError(500, 'worker_config', 'Cannot read local worker settings. Check the file before continuing.');
    }
    const child = spawn(
      command,
      [
        '-B',
        join(config.engine, 'colab', 'worker_server.py'),
        '--host', '127.0.0.1',
        '--port', '0',
        '--state-file', localStatePath,
        '--policy', (await readLicence(context.dataDir)).policy,
        ...(enableTestEngine ? ['--enable-test-engine'] : []),
        '--work-dir', join(workerDir, 'work'),
        '--nvme-dir', join(workerDir, 'cache'),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', ...venvEnv, ...(runtime && runtime.enabled && runtime.env && typeof runtime.env === 'object' ? runtime.env : {}) } },
    );
    const url = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new HttpError(504, 'worker_timeout', 'The local worker did not start in time.'));
      }, 30000);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', () => {});
      child.stdout.on('data', (chunk) => {
        out += chunk;
        const match = /listening on (\S+)/.exec(out);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.on('error', () => {
        clearTimeout(timer);
        reject(new HttpError(502, 'worker_spawn_failed', 'The local worker could not be started.'));
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new HttpError(502, 'worker_exited', 'The local worker stopped while starting (exit ' + code + ').'));
      });
    });
    let state = null;
    for (let attempt = 0; attempt < 20 && !state; attempt += 1) {
      try {
        state = JSON.parse(await readFile(localStatePath, 'utf8'));
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (!state || !state.token) {
      child.kill();
      throw new HttpError(502, 'worker_state', 'The local worker did not write its state file.');
    }
    localWorker = { child, url: state.url || url, token: state.token };
    child.on('exit', () => {
      if (localWorker && localWorker.child === child) localWorker = null;
    });
    context.logger.info('studio.worker.local.started');
    return localWorker;
  }

  async function stopLocalWorker() {
    if (!localWorker) return false;
    const worker = localWorker;
    localWorker = null;
    await shutdownWorker(worker.url, worker.token);
    setTimeout(() => {
      try {
        worker.child.kill();
      } catch (error) {
        if (error.code !== 'ESRCH') context.logger.warn('studio.worker.stop_failed', { code: error.code });
      }
    }, 800);
    context.logger.info('studio.worker.local.stopped');
    return true;
  }

  async function workerInfo() {
    if (!config.engine) return { local: { running: false, endpoint: '', policy: (await readLicence(context.dataDir)).policy, testEngine: false, models: [] }, colab: {} };
    const info = await cached('worker', TTL.worker, () => helper.request('worker_info', { engine: config.engine, local_state: localStatePath }), false);
    let models = [];
    if (localWorker) {
      try {
        const list = await helper.request('worker_models', { url: localWorker.url, token: localWorker.token });
        models = Array.isArray(list.models) ? list.models : [];
      } catch {
        models = [];
      }
    }
    let policy = (await readLicence(context.dataDir)).policy;
    if (localWorker) {
      try {
        const state = JSON.parse(await readFile(localStatePath, 'utf8'));
        if (LICENCE_POLICIES.includes(state.policy)) policy = state.policy;
      } catch {
        /* fall back to the saved policy */
      }
    }
    return {
      local: {
        running: Boolean(localWorker),
        endpoint: localWorker ? String(localWorker.url).replace(/^https?:\/\//, '') : '',
        policy,
        testEngine: Boolean(localWorker) && enableTestEngine,
        models,
      },
      colab: info.colab || {},
    };
  }

  async function jobs() {
    const list = await listJobs(context.dataDir);
    const changed = [];
    for (const job of list) {
      const before = seenJobs.get(job.id);
      const terminal = job.status !== 'running';
      // A job that finished while this service was up but was never seen running (the page was away, or its first poll failed) still counts as a change.
      const finishedUnseen = before === undefined && terminal && Number(job.finishedAt) > startedAt;
      if (before !== job.status) seenJobs.set(job.id, job.status);
      if ((before === 'running' || finishedUnseen) && job.status === 'done' && job.kind === 'generate' && job.songId) {
        changed.push(job.id);
        const result = job.result || {};
        await recordJournal(context.dataDir, job.songId, 'user', 'generate', job.summary, null, {
          engine: result.job ? result.job.engine : '',
          license: result.job ? result.job.license : '',
        }).catch(() => {});
      }
      if ((before === 'running' || finishedUnseen) && terminal) changed.push(job.id);
    }
    const jobsOut = await Promise.all(
      list.map(async (job) => ({
        ...job,
        progress: job.status === 'running' ? sanitize(await jobProgress(context.dataDir, job.id)) : '',
        result: job.result ? redactDeep(job.result) : null,
        error: job.error ? { code: job.error.code, message: sanitize(job.error.message), detail: sanitize(job.error.detail) } : null,
      })),
    );
    return { jobs: jobsOut, changed };
  }

  // pawmusic's mix actions. Renders run in a helper of their own, so a long measurement never
  // holds up Studio's reads; a song has one such render at a time.
  const measuring = new Set();
  const toolArgs = (song) => ({ engine: config.engine, song: song.dir, song_id: song.id, data_dir: context.dataDir, kit: kitDir(context.dataDir) });
  const listen = async (cmd, song, args) => {
    if (measuring.has(song.id)) throw new HttpError(409, 'song_busy', 'This song is already being measured. Try again when that has finished.');
    atRest('measuring');
    measuring.add(song.id);
    const worker = makeHelper();
    try {
      return await worker.request(cmd, { ...args, ...toolArgs(song) }, 1800000);
    } finally {
      worker.dispose();
      measuring.delete(song.id);
    }
  };
  // A client that plays, or does not answer, counts as playing.
  const playing = async () => {
    const ack = live.dispatch('transport', { action: 'status' }, { all: true });
    if (!ack) return false;
    const late = new Promise((resolve) => setTimeout(resolve, 2000).unref());
    const answers = await Promise.race([ack, late]).catch(() => null);
    if (!Array.isArray(answers)) return true;
    return answers.some((answer) => !answer.ok || Boolean(answer.result?.playing || answer.result?.comparing));
  };
  const busy = async () => (await playing())
    || (await listJobs(context.dataDir)).some((job) => job.status === 'running')
    || measuring.size > 0
    || helper.workers.size > 0;
  // Packs old renders while nothing renders or plays; stopping it at any point loses nothing.
  const tidier = idleRunner({
    stamp: async (song) => {
      const folder = join(song.dir, 'renders');
      const tags = await readdir(folder).catch(() => []);
      const receipts = await Promise.all(tags.sort().map((tag) => fileStamp(join(folder, tag, 'render_receipt.json'))));
      // A render stays complete for half an hour after its last use, so it is looked at again later.
      return receipts.join() + '|' + Math.floor(Date.now() / TIDY_AGAIN_MS);
    },
    busy,
    worker: () => makeHelper(),
    run: (worker, song) => worker.request('storage', { engine: config.engine, song: song.dir, action: 'tidy', songs: config.songs.map((item) => item.dir) }, 1800000),
    settleMs: TIDY_SETTLE_MS,
    logger: context.logger,
  });
  const atRest = (why) => {
    tidier.drop(why);
  };
  const renders = followRenders({
    worker: () => makeHelper(),
    args: (song) => ({ engine: config.engine, song: song.dir, kit: kitDir(context.dataDir), song_id: song.id }),
    logger: context.logger,
  });
  const followRoute = followRoutes({ recorder, renders, learn, songById, json, readJson, sendAudio, client: () => clients.getStore() });
  // A cleanup the person started waits while anything plays or renders: storage.py sits out a fresh hold file.
  const holdWhileBusy = async (song) => {
    const mark = join(song.dir, '.paw_cache', 'storage.hold');
    const rendering = async () => (await listJobs(context.dataDir)).some((job) => job.status === 'running' && job.kind === 'render_song');
    const set = async (held) => {
      if (!held) return rm(mark, { force: true });
      await mkdir(dirname(mark), { recursive: true });
      return writeFile(mark, '');
    };
    await set((await rendering()) || (await playing()));
    return (job) => {
      let checking = false;
      const timer = setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          const running = (await listJobs(context.dataDir)).some((item) => item.id === job.id && item.status === 'running');
          if (!running) clearInterval(timer);
          await set(running && ((await rendering()) || (await playing())));
        } catch (error) {
          context.logger?.warn('studio.storage.hold_failed', { code: error.code });
        } finally {
          checking = false;
        }
      }, 1000);
      timer.unref();
    };
  };
  // A headless runtime only lives as long as one call, so it has no quiet time to use.
  const opened = (song) => {
    if (context.headless || !config.engine) return;
    tidier.note(song);
  };
  // The reason an agent gave: in the body, or beside the call where the connector puts it.
  const reasonGiven = (request, body) => {
    if (typeof body.why === 'string' && body.why.trim()) return body.why;
    try {
      return decodeURIComponent(String(request.headers['x-pawmusic-intent'] || ''));
    } catch {
      return '';
    }
  };
  const writeTools = async (kind, cmd, song, args, why) => {
    const ticket = journalTicket(context.dataDir, song.id);
    return journalEdit(ticket, async () => {
      const result = await helper.request(cmd, { ...args, ...toolArgs(song), journal: ticket });
      invalidate();
      const reason = String(why || result.why || '').replace(/\s+/g, ' ').trim().slice(0, 280);
      const text = ((reason ? reason.replace(/\.?$/, '.') + ' ' : '') + result.summary.join('; ')).slice(0, 400);
      const { before, after, ...answer } = result;
      const reasons = result.track_reasons && Object.keys(result.track_reasons).length ? result.track_reasons : undefined;
      const journalEntry = await appendJournal(context.dataDir, song.id, { actor: clients.getStore() || 'user', ...via(), kind, target: result.targets.join(', '), before, after: { ...after, why: reason || undefined }, text, ...(reasons ? { reasons } : {}) }, ticket);
      return { ...answer, journal: journalEntry };
    });
  };
  const given = (body, keys) => Object.fromEntries(keys.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));

  const shelf = async (fresh) => {
    const here = config.engine
      ? await cached('shelf', 30000, () => helper.request('shelf', { engine: config.engine }, 120000), fresh)
      : null;
    return shelfEntries(await readNames(), here, await readMachines(), context.dataDir ? await ownSounds(context.dataDir) : []);
  };
  const setTrackEngine = async (song, track, fields, body) => {
    const ticket = journalTicket(context.dataDir, song.id);
    const { result, entry } = await journalEdit(ticket, async () => {
      const result = await helper.request('track_engine', { engine: config.engine, song: song.dir, track, ...fields, ...checked(body), journal: ticket });
      invalidate();
      const spec = result.track.engine || {};
      return { result, entry: await journal(song, 'track_engine', track, result.before, { type: spec.type, name: result.label }, undefined, ticket) };
    });
    return { track: result.track, label: result.label, journal: entry, revision: result.revision_now };
  };
  const addTrack = async (song, track, fields, body) => {
    const result = await helper.request('track_add', { engine: config.engine, song: song.dir, track, ...fields, ...checked(body) });
    invalidate();
    const entry = await journal(song, 'track_add', track, null, { synth: result.label });
    return { track: result.track, journal: entry, revision: result.revision_now };
  };
  // Puts one entry of the table on the song by its name: a machine or an effect on a channel, an
  // instrument on a MIDI track or on a new one. Studio's shelf and the agent both add through here.
  const addFromShelf = async (song, body, why) => {
    const entries = await shelf(false);
    const entry = find(entries, String(body.entry ?? ''));
    if (!entry) {
      const near = search(entries, body.entry, 5).map((item) => item.name);
      throw new HttpError(400, 'unknown_entry', 'Nothing on the shelf is called that.' + (near.length ? ' Closest: ' + near.join(', ') + '.' : ''));
    }
    if (entry.kind === 'action') throw new HttpError(400, 'not_addable', entry.name + ' is not something to add. It is at ' + entry.where + '.' + (entry.agent ? ' Use ' + entry.agent + '.' : ''));
    if (entry.face) throw new HttpError(400, 'not_addable', entry.how);
    const given_target = String(body.target ?? '');
    if (entry.kind === 'instrument') {
      if (!entry.installed) throw new HttpError(409, 'not_installed', entry.name + ' is not installed. ' + entry.how);
      const { type, name, bank, path, preset, params } = entry.engine;
      // His own strings setup states every field, so nothing of what the track played before stays.
      const spec = type === 'strings' ? { ...(entry.own ? { preset: '', bank: '', path: '', tuning: '', settings: {} } : {}), ...entry.engine }
        : { type, ...(name ? { name } : {}), ...(bank ? { bank, name: entry.name } : {}), ...(path ? { path } : {}), ...(preset ? { preset } : {}), ...(params ? { params } : {}) };
      if (given_target) {
        const track = trackName(given_target.replace(/^track:/, ''));
        return { added: entry.name, target: 'track:' + track, ...await setTrackEngine(song, track, spec, body) };
      }
      const described = await helper.request('tools_describe', toolArgs(song));
      const taken = Object.keys(described.channels || {}).map((target) => target.slice(target.indexOf(':') + 1));
      const track = body.track ? trackName(body.track) : trackNameFor(entry.name, taken);
      return { added: entry.name, target: 'track:' + track, ...await addTrack(song, track, { instrument: spec }, body) };
    }
    if (!given_target) throw new HttpError(400, 'invalid_value', 'Name where ' + entry.name + ' goes: track:<name>, return:<name> or master.');
    const target = /^(master$|track:|return:)/.test(given_target) ? given_target : 'track:' + given_target;
    if (entry.only === 'master' && target !== 'master') throw new HttpError(400, 'invalid_value', entry.name + ' works on the master only.');
    const described = await helper.request('tools_describe', { target, ...toolArgs(song) });
    const midi = described.channels[target].kind === 'midi' ? target.slice(target.indexOf(':') + 1) : '';
    const ops = opsFor(entry, target, midi).map((op) => (op.op === 'machine' ? { ...op, ...given(body, ['amount', 'character']) } : op));
    const result = await writeTools('tools_edit', 'tools_edit', song, { target, ops, base: described.channels[target].base }, why);
    return { added: entry.name, ...result };
  };

  async function toolRoute({ method, path, url, request, response }) {
    const id = url.searchParams.get('id') ?? '';
    const asked = (keys) => Object.fromEntries(keys.filter((key) => url.searchParams.has(key)).map((key) => [key, url.searchParams.get(key)]));
    if (method === 'GET' && path === '/api/tools') {
      const song = id ? songById(id) : null;
      json(response, await helper.request('tools_describe', { ...asked(['kind', 'target']), ...(song ? toolArgs(song) : { engine: config.engine }) }));
      return true;
    }
    if (method === 'GET' && path === '/api/tools/measure') {
      json(response, await listen('tools_measure', songById(id), asked(['target', 'bars', 'start_bar', 'end_bar', 'compare'])));
      return true;
    }
    if (method === 'POST' && path === '/api/tools/edit') {
      const body = await readJson(request);
      json(response, await writeTools('tools_edit', 'tools_edit', songById(body.id), given(body, ['target', 'ops', 'base', 'browse']), reasonGiven(request, body)));
      return true;
    }
    if (method === 'POST' && path === '/api/tools/keep') {
      const body = await readJson(request);
      const song = songById(body.id);
      const proposal = String(body.proposal ?? '');
      if (proposal.endsWith('-untouched')) json(response, await helper.request('tools_keep', { proposal, ...toolArgs(song) }));
      else json(response, await writeTools('tools_keep', 'tools_keep', song, { proposal, ...(body.drop ? { drop: body.drop } : {}) }, reasonGiven(request, body)));
      return true;
    }
    if (method === 'POST' && path === '/api/tools/try') {
      const body = await readJson(request);
      const result = await listen('tools_try', songById(body.id), given(body, ['target', 'proposals', 'bars', 'start_bar', 'end_bar', 'why']));
      invalidate();
      json(response, result);
      return true;
    }
    if (method === 'GET' && path === '/api/tools/settings') {
      json(response, await helper.request('tools_settings', { ...asked(['setting', 'query', 'folder', 'tag', 'tool', 'role', 'target', 'scope', 'machine']), ...toolArgs(songById(id)) }));
      return true;
    }
    if (method === 'POST' && path === '/api/tools/settings/save') {
      const body = await readJson(request);
      json(response, await helper.request('tools_settings_save', { ...given(body, ['target', 'tool', 'machine', 'instrument', 'name', 'folder', 'notes', 'tags', 'scope', 'role', 'replace']), ...toolArgs(songById(body.id)) }));
      return true;
    }
    if (method === 'POST' && path === '/api/tools/settings/rename') {
      const body = await readJson(request);
      json(response, await helper.request('tools_settings_change', { ...given(body, ['setting', 'name', 'folder', 'notes', 'tags', 'role', 'machine', 'start']), ...toolArgs(songById(body.id)) }));
      return true;
    }
    if (method === 'POST' && path === '/api/tools/settings/delete') {
      const body = await readJson(request);
      json(response, await helper.request('tools_settings_delete', { ...given(body, ['setting']), ...toolArgs(songById(body.id)) }));
      return true;
    }
    if (method === 'POST' && path === '/api/tools/settings/apply') {
      const body = await readJson(request);
      const op = { op: 'use', ...given(body, ['target', 'setting', 'tool', 'keys', 'role', 'kind']) };
      json(response, await writeTools('tools_edit', 'tools_edit', songById(body.id), { ops: [op], base: body.base }, reasonGiven(request, body)));
      return true;
    }
    if (method === 'POST' && path === '/api/tools/state') {
      const body = await readJson(request);
      const op = { op: 'state', ...given(body, ['target', 'tool', 'state']) };
      json(response, await writeTools('tools_edit', 'tools_edit', songById(body.id), { ops: [op], base: body.base }, reasonGiven(request, body)));
      return true;
    }
    if (method === 'POST' && path === '/api/tools/masters') {
      const body = await readJson(request);
      const result = await listen('tools_masters', songById(body.id), given(body, ['proposals', 'names', 'target_lufs', 'strength', 'reference', 'tools', 'bars', 'start_bar', 'end_bar']));
      invalidate();
      json(response, result);
      return true;
    }
    if (method === 'POST' && path === '/api/tools/suggest') {
      const body = await readJson(request);
      json(response, await listen('tools_suggest', songById(body.id), given(body, ['kind', 'target', 'lead', 'roles', 'from', 'targets', 'amount_db', 'target_db', 'range_db', 'max_db', 'first', 'full', 'references', 'reference', 'amount', 'smoothing', 'phase', 'target_lufs', 'strength', 'tools', 'prepare', 'bars', 'start_bar', 'end_bar'])));
      return true;
    }
    return false;
  }

  // The same work on many files. A run has a helper of its own, so Studio's reads never wait for it, and a folder has one run at a time.
  const batching = new Set();
  async function batchRoute({ method, path, url, request, response }) {
    const where = (id) => ({ engine: config.engine, data_dir: context.dataDir, ...(id ? { song: songById(id).dir } : {}) });
    const fields = ['folder', 'files', 'out', 'repairs', 'stages', 'setting', 'target', 'together', 'name', 'format', 'bits', 'bpm', 'tail_s', 'without_keys', 'limit'];
    if (method === 'GET' && path === '/api/batch/settings') {
      json(response, await helper.request('batch_settings', where(url.searchParams.get('id'))));
      return true;
    }
    if (method === 'GET' && path === '/api/batch/report') {
      json(response, await helper.request('batch_report', { ...where(), out: url.searchParams.get('out') ?? '' }));
      return true;
    }
    if (method === 'POST' && path === '/api/batch/plan') {
      const body = await readJson(request);
      json(response, await helper.request('batch_plan', { ...where(body.id), job: given(body, fields) }));
      return true;
    }
    if (method === 'POST' && path === '/api/batch/run') {
      const body = await readJson(request);
      const key = String(body.out || body.folder || '');
      if (batching.has(key)) throw new HttpError(409, 'batch_busy', 'These files are already being processed. Try again when that has finished.');
      batching.add(key);
      const worker = makeHelper();
      try {
        json(response, await worker.request('batch_run', { ...where(body.id), job: given(body, fields) }, 1800000));
      } finally {
        worker.dispose();
        batching.delete(key);
      }
      return true;
    }
    return false;
  }

  // One audio file, whole or the range the player asked for.
  async function sendAudio(request, response, method, path, type) {
    const total = (await stat(path)).size;
    let start = 0;
    let end = total - 1;
    let status = 200;
    const range = request.headers.range;
    if (typeof range === 'string' && range.startsWith('bytes=')) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (match && match[1] === '' && match[2] === '') {
        response.writeHead(416, { 'content-range': 'bytes */' + total });
        response.end();
        return;
      }
      if (match) {
        if (match[1] === '') {
          start = Math.max(0, total - Number(match[2]));
          end = total - 1;
        } else {
          start = Number(match[1]);
          if (match[2] !== '') end = Math.min(Number(match[2]), total - 1);
        }
        if (start > end || start >= total) {
          response.writeHead(416, { 'content-range': 'bytes */' + total });
          response.end();
          return;
        }
        status = 206;
      }
    }
    const headers = {
      'content-type': type,
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      'content-length': String(end - start + 1),
    };
    if (status === 206) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + total;
    response.writeHead(status, headers);
    if (method === 'HEAD') {
      response.end();
      return;
    }
    const stream = createReadStream(path, { start, end });
    streams.add(stream);
    stream.on('close', () => streams.delete(stream));
    stream.on('error', () => response.destroy());
    request.on('close', () => stream.destroy());
    stream.pipe(response);
  }

  async function handle(request, response) {
    const url = new URL(request.url ?? '/', 'http://miniapp.local');
    const method = request.method ?? 'GET';
    const path = url.pathname;
    live.authorize(request, response, path, context.headless);
    const fresh = url.searchParams.get('fresh') === '1';
    if (method === 'GET') {
      const id = url.searchParams.get('id');
      await followJournals(path === '/api/songs' ? config.songs.map((song) => song.id) : config.songs.some((song) => song.id === id) ? [id] : []);
    }

    if (method === 'POST') {
      const type = String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      // One route takes a sound file's bytes. Like JSON, that type cannot be sent from another site unasked.
      const wanted = path === '/api/clip/file' ? 'application/octet-stream' : 'application/json';
      if (type !== wanted) throw new HttpError(415, 'unsupported_media_type', 'POST requests must send ' + wanted + '.');
    }
    if ((path === '/api/follow' || path.startsWith('/api/follow/')) && await followRoute({ method, path, url, request, response })) return;
    if (path.startsWith('/api/learn/') && await learn.route({ method, path, url, request, response, json, readJson, actor: outside.getStore() ? 'window' : clients.getStore() })) return;

    if (method === 'GET' && path === '/api/session') {
      json(response, { session: live.session, ...(windowLevel === undefined ? {} : { window: windowLevel }) });
      return;
    }
    if (method === 'GET' && path === '/api/session/next') {
      const answer = live.next({
        client: url.searchParams.get('client'),
        kind: url.searchParams.get('kind'),
        idle: url.searchParams.get('idle'),
        keepalive: url.searchParams.get('keepalive') === '1',
        visible: url.searchParams.get('visible'),
        song: url.searchParams.get('song'),
      });
      // The open connection also says where the open song's journal stands, so that the page reads a change made
      // by the agent or another window at once, not at its next check.
      const open = url.searchParams.get('kind') === 'page' && !url.searchParams.has('keepalive') ? config.songs.find((song) => song.id === url.searchParams.get('song')) : null;
      const mark = open ? await journalStamp(context.dataDir, open.id) : '';
      json(response, { ...answer, ...(mark ? { journal: mark } : {}), ...(updates.at ? { updated: updates.at } : {}) });
      return;
    }
    if (method === 'POST' && path === '/api/session/reply') {
      json(response, { accepted: live.reply(await readJson(request)) });
      return;
    }
    // The musician's OK, from the page or their other window. It changes no song, so no page saves first.
    if (method === 'POST' && path === '/api/session/notice-ok') {
      if (clients.getStore() === 'agent') throw new HttpError(403, 'dashboard_required', 'Only the musician closes a notice.');
      const body = await readJson(request);
      const song = songById(body.id);
      const result = await helper.request('notice_ok', { engine: config.engine, song: song.dir, ids: body.ids });
      invalidate();
      json(response, result);
      return;
    }
    if (method === 'POST' && path === '/api/session/bye') {
      const body = await readJson(request);
      json(response, { accepted: live.bye(body?.client, String(request.headers['x-pawmusic-client'] || ''), live.actor(request) === 'window') });
      return;
    }
    if (method === 'GET' && path === '/api/context') {
      const id = url.searchParams.get('id') || '';
      if (id) songById(id);
      const ack = live.dispatch('context', { action: 'read', id });
      if (!ack) {
        json(response, { connected: false, detail: 'Open the Studio dashboard so the agent can read what you have open.', live: null, liveUnavailable: ['studio-not-open'] });
        return;
      }
      const view = await ack;
      const open = view && view.song ? config.songs.find((item) => item.id === view.song.id) : null;
      const disk = open ? { revision: (await helper.request('song_revision', { engine: config.engine, song: open.dir })).revision } : null;
      // The view carries the revision the dashboard loaded; the newer one on disk is never pinned to an older view.
      const loaded = view?.song ? shownRevision(view.song.id, view) : null;
      if (disk && loaded !== disk.revision) view.ambiguity = [...(Array.isArray(view.ambiguity) ? view.ambiguity : []), 'view-behind-disk'];
      if (view?.passage) view.passage.revision = loaded;
      // The binding an agent copies unchanged into live, or why there is none right now.
      const why = [...(Array.isArray(view?.ambiguity) ? view.ambiguity : [])];
      if (!view?.song) why.push('no-song-open');
      else if (!view.passage) why.push('nothing-selected');
      else if (!view.passage.track) why.push('track-not-chosen');
      if (view?.notes?.truncated) why.push('too-many-notes-selected');
      const p = view?.passage;
      if (!why.length && open && p) {
        const unverified = await verifyPassage(open, view);
        if (unverified) {
          why.push(unverified);
          view.ambiguity = [...(Array.isArray(view.ambiguity) ? view.ambiguity : []), unverified];
        }
      }
      if (p && 'roll' in p) delete p.roll;
      const binding = why.length || !p ? null : { tab: view.tab?.tab, songId: p.songId, track: p.track, source: p.source, startBeat: p.startBeat, endBeat: p.endBeat,
        startBar: p.startBar, endBar: p.endBar, notes: p.source === 'notes' ? view.notes?.selected ?? [] : [], revision: loaded };
      json(response, { connected: true, ...view, disk, live: binding, liveUnavailable: binding ? [] : [...new Set(why)] });
      return;
    }
    if (method === 'POST' && path === '/api/levels') {
      const body = await readJson(request, MAX_LEVELS_BODY);
      const song = songById(body.id);
      const answer = await helper.request('levels', { engine: config.engine, song: song.dir, data: body.data, stems: body.stems, lanes: body.lanes });
      json(response, answer.file ? { lanes: JSON.parse((await unzip(await readFile(answer.file))).toString('utf8')) } : answer);
      return;
    }
    if (method === 'POST' && path === '/api/transport') {
      const body = await readJson(request);
      const ack = live.dispatch('transport', body);
      if (!ack && body.action !== 'status') throw new HttpError(409, 'no_dashboard', 'Open the dashboard to control the transport.');
      json(response, ack ? await ack : { playing: false, connected: false });
      return;
    }
    if (method === 'GET' && path === '/api/compare') {
      const song = songById(url.searchParams.get('id'));
      json(response, await helper.request('comparison', { engine: config.engine, song: song.dir }));
      return;
    }
    if (method === 'POST' && path === '/api/compare') {
      const body = await readJson(request);
      const song = songById(body.id);
      if (!body.local) {
        const ack = live.dispatch('compare', body);
        if (ack) {
          json(response, await ack);
          return;
        }
        if (body.action === 'play') throw new HttpError(409, 'no_dashboard', 'Open Studio for audible playback. Use version.prepare and get.audio to read the mix headlessly.');
      }
      const args = { engine: config.engine, song: song.dir };
      const prepare = (ref) => helper.request('version_prepare', { ...args, ref });
      let selected;
      if (!body.local && body.action === 'switch') {
        const old = await helper.request('comparison', args);
        selected = await prepare(safeText(body.ref, 'snapshot reference'));
        const previous = old.ref === body.ref ? selected : await prepare(old.ref);
        body.seconds = Math.min(selected.seconds, alignedTime(old.seconds, previous, selected, body.mode || old.mode));
      }
      const settings = await helper.request('comparison', { ...args, change: body });
      if (selected) {
        const group = [selected];
        for (const ref of ['current', ...settings.pins]) {
          if (settings.matched && ref !== settings.ref) group.push(await prepare(ref));
        }
        settings.audio = selected.audio;
        settings.gain = settings.matched ? matchGain(selected, group) : 1;
        settings.partial = selected.partial;
        settings.failed = selected.failed;
      }
      json(response, settings);
      return;
    }
    if (method === 'GET' && path === '/api/commands') {
      json(response, await cached('commands', 60000, () => helper.request('commands', { engine: config.engine }), fresh));
      return;
    }
    if (method === 'POST' && path === '/api/command') {
      const body = await readJson(request);
      const operation = safeText(body.operation, 'engine operation');
      const fields = body.fields || {};
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new HttpError(400, 'invalid_value', 'Expected named arguments.');
      // A state file says where a worker is and how to reach it, so only the two Studio writes are read.
      if (operation.startsWith('remote.') && fields['state-file'] !== undefined) {
        const given = typeof fields['state-file'] === 'string' ? resolve(config.engine, fields['state-file']) : '';
        if (given !== resolve(config.engine, 'work', 'worker_state.json') && given !== localStatePath) {
          throw new HttpError(400, 'invalid_value', 'Studio reads only its own worker state files. Leave state-file out for the Colab worker.');
        }
      }
      // remote.start allocates a billed Colab VM and the other commands not listed as free make its
      // worker do paid work, so they need the same typed confirmation as the dedicated routes.
      if (operation.startsWith('remote.') && !FREE_REMOTE.has(operation)) {
        if (operation !== 'remote.start' && namesLocalWorker(fields)) fields['state-file'] = localStatePath;
        else if (body.confirm !== 'START') throw new HttpError(400, 'confirm_required', 'Type START to confirm a billed Colab GPU.');
      }
      refuseMisplaced(body);
      const song = body.id ? songById(body.id) : null;
      const bound = body.live;
      if (bound !== undefined && !song) throw new HttpError(400, 'invalid_value', 'A live command names its song.');
      const kind = bound === undefined ? null : await confirmLiveCommand(song, fields, bound);
      if (song) fields.song_dir = song.dir;
      const engine = config.engine;
      if (song && !READ_OPERATIONS.has(operation)) await savePages(request);
      const run = () => helper.request('command', { engine, operation, fields, song: song?.dir, expect_revision: bound?.revision ?? body.expect_revision });
      // An Undo or Redo run as an operation is journalled as one, so later history names the right change.
      const history = song ? { 'project.undo': 'undo', 'project.redo': 'redo' }[operation] : undefined;
      let result;
      let stepped;
      if (history) stepped = await historyStep(context.dataDir, song.id, song.dir, history, async () => { result = await run(); return { state: result.result }; });
      else result = await run();
      invalidate();
      const made = result?.result;
      if (kind === 'range' && made && typeof made === 'object' && typeof made.id === 'string' && 'start_bar' in made) {
        if (made.track !== bound.track || made.start_bar !== bound.startBar || made.end_bar !== bound.endBar) {
          throw new HttpError(409, 'live_result_mismatch', 'The engine made a take for other bars than the selection. It is not bound and was not accepted.');
        }
        takeBindings.set(song.id + '|' + made.id, { tab: bound.tab, songId: bound.songId, track: bound.track, startBar: bound.startBar, endBar: bound.endBar });
      }
      let entry;
      if (stepped) entry = await journal(song, history, '', null, { ...stepped.moved, ...stepped.said });
      else if (song) entry = await journal(song, 'command', operation, null, {});
      // A new project joins the song list as a recovered one does, under the same path checks.
      if (operation === 'project.init' && !song && isLocalPath(fields.song_dir)) result = { ...result, id: await listSong(engine, fields.song_dir) };
      json(response, entry ? { ...result, journal: entry } : result);
      return;
    }
    if (method === 'GET' && path === '/api/storage') {
      const song = songById(url.searchParams.get('id') ?? '');
      json(response, await helper.request('storage', { engine: config.engine, song: song.dir, action: 'usage' }, STORAGE_MS));
      return;
    }
    if (method === 'POST' && path === '/api/storage') {
      const body = await readJson(request);
      const song = songById(body.id);
      const args = { engine: config.engine, song: song.dir, action: body.action, drop: body.drop === true, limit_gb: body.limit_gb, plan: body.plan, tag: body.tag };
      if (body.action !== 'clean' && body.action !== 'restore') {
        json(response, await helper.request('storage', args, STORAGE_MS));
        return;
      }
      atRest('cleanup');
      const watch = body.action === 'clean' ? await holdWhileBusy(song) : null;
      const job = await startJob({
        plugins: config.plugins,
        dataDir: context.dataDir,
        python: pythonFor(config),
        script,
        kind: 'storage',
        songId: song.id,
        summary: body.action === 'clean' ? 'Tidy the song folder' : 'Bring back the track files of ' + body.tag,
        args,
        logger: context.logger,
      });
      lowPriority(job.pid, context.logger);
      watch?.(job);
      json(response, { job });
      return;
    }
    if (method === 'POST' && path === '/api/export') {
      const body = await readJson(request);
      const song = songById(body.id);
      const tag = safeText(body.tag || 'studio', 'render tag');
      const result = await helper.request('export', { engine: config.engine, song: song.dir, tag, format: body.format, output: body.output });
      await journal(song, 'export', tag, null, { format: body.format });
      json(response, result);
      return;
    }
    if (method === 'POST') await savePages(request);
    // The session cookie is issued only on a navigation to /dashboard, so the app
    // must not be served at /index.html: send the browser there before any
    // application code runs, and no request is ever answered with 401.
    if (path === '/index.html' && (method === 'GET' || method === 'HEAD')) {
      response.writeHead(302, { location: '/dashboard', 'cache-control': 'no-store' });
      response.end();
      return;
    }
    // Live runs the engine folder's own core, the same file the export runs: a static file, not an action.
    if ((path === '/engine/paw-core.wasm' || path === '/engine/classic-fx.wasm') && method === 'GET') {
      let body;
      try {
        body = await readFile(join(config.engine || '', 'engine', path.slice('/engine/'.length)));
      } catch {
        throw new HttpError(404, 'core_missing', path.slice(1) + ' is missing from the engine folder. Update pawmusic.');
      }
      response.writeHead(200, { 'content-type': 'application/wasm', 'content-length': String(body.length), 'cache-control': 'no-store' });
      response.end(body);
      return;
    }
    if (await serveClientAsset(path === '/dashboard' ? '/index.html' : path, method, response)) return;

    if (method === 'GET' && path === '/api/config') {
      json(response, {
        engine: config.engine, python: pythonFor(config), songs: config.songs, plugins: config.plugins || [],
        accent: config.accent, ...(config.open ? { open: config.open } : {}), licence: await readLicence(context.dataDir),
      });
      return;
    }

    if (method === 'POST' && path === '/api/config') {
      const body = await readJson(request);
      // A wrongly typed field must be refused, never silently read as an empty list or a reset.
      for (const [field, kind] of [['engine', 'string'], ['songs', 'list'], ['plugins', 'list'], ['accent', 'string'], ['open', 'string'], ['licence', 'object']]) {
        const value = body[field];
        if (value === undefined) continue;
        const wellTyped = kind === 'list'
          ? Array.isArray(value) && value.every((item) => typeof item === 'string')
          : kind === 'object'
            ? value !== null && typeof value === 'object' && !Array.isArray(value)
            : typeof value === kind;
        if (!wellTyped) throw new HttpError(400, 'invalid_value', field + ' must be ' + (kind === 'list' ? 'a list of strings' : kind === 'object' ? 'an object' : 'a string') + '.');
      }
      if (body.open !== undefined && body.open.trim() !== '' && !OPEN_VIEWS.includes(body.open.trim())) {
        throw new HttpError(400, 'invalid_value', 'open must be browser, auto, window or empty to clear it.');
      }
      // Only the fields present in the body change, so a colour pick cannot overwrite an engine or
      // song change that another client saved in the meantime.
      const engineGiven = body.engine !== undefined;
      const songsGiven = body.songs !== undefined;
      const pluginsGiven = body.plugins !== undefined;
      const accentGiven = body.accent !== undefined;
      const openGiven = body.open !== undefined;
      const licenceGiven = body.licence !== undefined;
      // The engine, song and plug-in folders decide which paths the studio operates on, and the
      // licence choice governs what models may run. Cosmetic accent saves do not cross that boundary.
      if (pageOnly() && (engineGiven || songsGiven || pluginsGiven || licenceGiven)) {
        throw new HttpError(403, 'dashboard_required', 'Change the engine, song and plug-in folders and the licence choice from the Studio Settings dialog.');
      }
      const engine = engineGiven ? body.engine.trim() : '';
      if (engineGiven && !engine) throw new HttpError(400, 'engine_required', 'An engine folder is required.');
      if (engineGiven) {
        try {
          await stat(join(engine, 'Tools', 'paw.py'));
        } catch {
          throw new HttpError(400, 'engine_missing', 'That folder has no Tools/paw.py.');
        }
      }
      const dirs = !songsGiven ? null : body.songs.map((item) => item.trim()).filter(Boolean);
      if (dirs) {
        for (const dir of dirs) {
          try {
            await stat(join(dir, 'song.json'));
          } catch {
            throw new HttpError(400, 'song_missing', 'One of the song folders has no song.json.');
          }
        }
      }
      const pluginDirs = !pluginsGiven ? null : body.plugins.map((item) => item.trim()).filter(Boolean);
      if (pluginDirs) {
        for (const [index, dir] of pluginDirs.entries()) {
          try {
            if (!isAbsolute(dir) || isNetworkSharePath(dir) || !(await stat(dir)).isDirectory()) throw new Error('Invalid plug-in directory.');
            const canonical = await realpath(dir);
            if (resolve(canonical, '..') === canonical || isNetworkSharePath(canonical)) throw new Error('Choose a local subdirectory.');
            // Only the folder itself may not be a link: a redirected parent or a
            // short name still names the folder the user chose.
            if ((await lstat(dir)).isSymbolicLink()) throw new HttpError(400, 'plugin_dir_link', 'Choose the real folder instead of a link: ' + canonical);
            pluginDirs[index] = canonical;
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(400, 'plugin_dir_missing', 'Choose existing trusted local plug-in folders below the drive root.');
          }
        }
      }
      let before = config;
      let beforeLicence = null;
      const normalized = await mutateConfig(async (current) => {
        before = current;
        beforeLicence = await readLicence(context.dataDir);
        const nextLicence = normaliseLicence(body.licence, beforeLicence);
        const nextEngine = engineGiven ? engine : current.engine;
        if (!nextEngine) throw new HttpError(400, 'engine_required', 'An engine folder is required.');
        const songs = dirs === null ? current.songs : dirs.map((dir) => {
          const existing = current.songs.find((item) => item.dir.toLowerCase() === dir.toLowerCase());
          return { id: existing ? existing.id : '', dir };
        });
        const next = normalizeConfig({
          engine: nextEngine,
          python: nextEngine !== current.engine ? '' : current.python,
          songs,
          plugins: pluginDirs === null ? current.plugins : pluginDirs,
          accent: accentGiven ? accentPreset(body.accent) : current.accent,
          open: openGiven ? body.open : current.open,
          licence: nextLicence,
        });
        // Adding a root hands the studio a folder of native code to load, so it
        // takes the user's own dashboard session and an explicit confirmation.
        const added = next.plugins.filter((dir) => !(current.plugins || []).some((known) => known.toLowerCase() === dir.toLowerCase()));
        if (added.length) {
          if (pageOnly()) throw new HttpError(403, 'dashboard_required', 'Add a plug-in folder from the Studio Settings dialog.');
          if (body.confirm !== 'TRUST') throw new HttpError(400, 'confirm_required', 'Type TRUST to confirm a new plug-in folder.');
        }
        return next;
      });
      const engineChanged = normalized.engine !== before.engine;
      const trustChanged = JSON.stringify(before.plugins || []) !== JSON.stringify(normalized.plugins);
      const licenceChanged = JSON.stringify(beforeLicence) !== JSON.stringify(normalized.licence);
      invalidate();
      if (engineChanged || trustChanged || licenceChanged) {
        await stopLocalWorker();
        helper.dispose();
        helper = ownChain(makeHelper());
        returnsHelper?.dispose();
        returnsHelper = null;
        printHelper?.dispose();
        printHelper = null;
        historyHelper?.dispose();
        historyHelper = null;
        clipHelper?.dispose();
        clipHelper = null;
      }
      context.logger.info('studio.config.saved', { songs: normalized.songs.length });
      json(response, {
        engine: normalized.engine, python: pythonFor(normalized), songs: normalized.songs, plugins: normalized.plugins,
        accent: normalized.accent, ...(normalized.open ? { open: normalized.open } : {}), licence: normalized.licence,
      });
      return;
    }

    if (method === 'GET' && path === '/api/doctor') {
      if (!config.engine) {
        json(response, { configured: false, python: null, engine: null, ffmpeg: null, colab: {} });
        return;
      }
      json(response, await cached('doctor', TTL.doctor, () => helper.request('doctor', { engine: config.engine }), fresh));
      return;
    }
    if (method === 'GET' && path === '/api/songs') {
      if (!config.engine) {
        json(response, { songs: [] });
        return;
      }
      json(response, await cached('songs', TTL.songs, () => helper.request('songs', { engine: config.engine, songs: config.songs }), fresh));
      return;
    }
    if (method === 'GET' && path === '/api/song') {
      const song = songById(url.searchParams.get('id') ?? '');
      // The renders already finished are read before the song: the page follows every later one.
      const renders = (await studioRenders(context.dataDir, song.id)).filter((job) => job.status !== 'running').map((job) => job.id);
      json(response, { ...await cached('song|' + song.id, TTL.song, () => helper.request('song', { engine: config.engine, song: song.dir }), fresh), renders });
      return;
    }
    if (method === 'GET' && path === '/api/tags') {
      const song = songById(url.searchParams.get('id') ?? '');
      json(response, await cached('tags|' + song.id, TTL.tags, () => helper.request('tags', { engine: config.engine, song: song.dir }), fresh));
      return;
    }
    if (method === 'GET' && path === '/api/raw') {
      const song = songById(url.searchParams.get('id') ?? '');
      const tag = url.searchParams.has('tag') ? safeParam(url, 'tag') : 'studio';
      const prefix = await renderedPrefix(song, tag);
      json(response, await cached(prefix + 'raw|' + song.id + '|' + tag, TTL.raw, () => helper.request('raw', { engine: config.engine, song: song.dir, tag }), fresh));
      return;
    }
    if (method === 'GET' && path === '/api/live/returns') {
      const song = songById(url.searchParams.get('id') ?? '');
      const tag = url.searchParams.has('tag') ? safeParam(url, 'tag') : 'studio';
      returnsHelper ||= makeHelper();
      json(response, redactDeep(await returnsHelper.request('live_returns', { engine: config.engine, song: song.dir, tag, kit: kitDir(context.dataDir), song_id: song.id }, 1800000)));
      return;
    }
    if (method === 'GET' && path === '/api/live/same') {
      const song = songById(url.searchParams.get('id') ?? '');
      const tag = url.searchParams.has('tag') ? safeParam(url, 'tag') : 'studio';
      json(response, await helper.request('live_same', { engine: config.engine, song: song.dir, tag }));
      return;
    }
    if (method === 'GET' && path === '/api/live/print') {
      const song = songById(url.searchParams.get('id') ?? '');
      const stop = url.searchParams.has('stop') ? Math.max(0, Math.trunc(Number(url.searchParams.get('stop')) || 0)) : null;
      printHelper ||= makeHelper();
      json(response, redactDeep(await printHelper.request('live_print', { engine: config.engine, song: song.dir, kit: kitDir(context.dataDir), song_id: song.id, track: trackParam(url), stop }, 1800000)));
      return;
    }
    if (method === 'GET' && path === '/api/render') {
      const song = songById(url.searchParams.get('id') ?? '');
      const tag = safeParam(url, 'tag');
      const prefix = await renderedPrefix(song, tag);
      const data = await cached(prefix + 'render|' + song.id + '|' + tag, TTL.render, () => helper.request('render', { engine: config.engine, song: song.dir, tag }), fresh);
      const receipt = data.receipt ? { ...data.receipt, master_wav: data.receipt.master_wav ? redact(data.receipt.master_wav) : data.receipt.master_wav, master_flac: data.receipt.master_flac ? redact(data.receipt.master_flac) : data.receipt.master_flac } : data.receipt;
      json(response, { ...data, receipt });
      return;
    }
    if (method === 'GET' && path === '/api/peaks') {
      const args = audioArgs(url);
      const buckets = Math.max(64, Math.min(4000, Number(url.searchParams.get('buckets')) || 1200));
      const prefix = args.tag === undefined ? '' : await renderedPrefix(songById(url.searchParams.get('id') ?? ''), args.tag);
      const key = prefix + ['peaks', args.song, args.tag ?? '', args.kind, args.name, buckets].join('|');
      json(response, await cached(key, TTL.peaks, () => helper.request('peaks', { engine: config.engine, ...args, buckets }), fresh));
      return;
    }
    if (method === 'GET' && path === '/api/midi/all') {
      const song = songById(url.searchParams.get('id') ?? '');
      json(response, await cached('midiall|' + song.id, TTL.midi, () => helper.request('midi_all', { engine: config.engine, song: song.dir }), fresh));
      return;
    }
    if (method === 'GET' && path === '/api/midi') {
      const song = songById(url.searchParams.get('id') ?? '');
      const track = trackParam(url);
      const bars = url.searchParams.get('bars') ?? undefined;
      json(response, await cached('midi|' + song.id + '|' + track + '|' + (bars ?? ''), TTL.midi, () => helper.request('midi', { engine: config.engine, song: song.dir, track, bars }), fresh));
      return;
    }
    if (method === 'GET' && path === '/api/journal') {
      const song = songById(url.searchParams.get('id') ?? '');
      const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
      const renders = (await studioRenders(context.dataDir, song.id)).map((job) => job.id);
      // An agent is also told what its next Undo would remove.
      const next = clients.getStore() === 'agent' ? { next_undo: await nextUndo(context.dataDir, song.id, historyReader(), { engine: config.engine, song: song.dir }) } : {};
      const read = await readNoticeIds(song.dir);
      json(response, { entries: await readJournal(context.dataDir, song.id, since), renders, ...next, ...(read.length ? { read_notices: read } : {}) });
      return;
    }
    if (method === 'GET' && path === '/api/jobs') {
      json(response, await jobs());
      return;
    }
    if (method === 'GET' && path === '/api/worker') {
      json(response, await workerInfo());
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && path === '/api/audio') {
      const args = audioArgs(url);
      const id = url.searchParams.get('id') ?? '';
      const prefix = args.tag === undefined ? '' : await renderedPrefix(songById(id), args.tag);
      const key = prefix + ['resolve', id, args.tag ?? '', args.kind, args.name, args.file ?? ''].join('|');
      const checkLayer = args.kind === 'master_ai' || (args.kind === 'master' && args.tag.endsWith('.ai'));
      const resolved = await cached(key, TTL.resolve, () => helper.request('resolve', { engine: config.engine, ...args }), fresh || checkLayer);
      await sendAudio(request, response, method, resolved.path, resolved.content_type);
      return;
    }

    if (method === 'GET' && path === '/api/take') {
      const song = songById(url.searchParams.get('id') ?? '');
      const track = trackParam(url);
      json(response, await helper.request('take_recipe', { engine: config.engine, song: song.dir, track }));
      return;
    }
    if (method === 'GET' && path === '/api/analyze') {
      const args = audioArgs(url);
      const prefix = args.tag === undefined ? '' : await renderedPrefix(songById(url.searchParams.get('id') ?? ''), args.tag);
      const key = prefix + ['analyze', args.song, args.tag ?? '', args.kind, args.name].join('|');
      json(response, await cached(key, TTL.analyze, () => helper.request('analyze', { engine: config.engine, ...args }), fresh));
      return;
    }
    if (method === 'GET' && path === '/api/abc') {
      const song = songById(url.searchParams.get('id') ?? '');
      const track = trackParam(url);
      json(response, await helper.request('abc_read', { engine: config.engine, song: song.dir, track }));
      return;
    }
    if (method === 'POST' && path === '/api/abc') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      const result = await helper.request('abc_write', { engine: config.engine, song: song.dir, track, abc: body.abc, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'abc_edit', track, null, { notes: result.inspect.note_count });
      json(response, { track: result.track, source: result.source, inspect: result.inspect, validate: result.validate, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'GET' && path === '/api/models') {
      if (!config.engine) {
        json(response, { gpu: { name: 'cpu', total_gb: 0, free_gb: 0 }, models: [], chosen: '', steps: [], runtime: { installed: false, enabled: false } });
        return;
      }
      const role = url.searchParams.get('role') ?? '';
      const key = ['models', role].join('|');
      json(response, await cached(key, TTL.models, () => helper.request('models', { engine: config.engine, data_dir: context.dataDir, role }, 60000), fresh));
      return;
    }
    if (method === 'POST' && path === '/api/models/install') {
      const body = await readJson(request);
      if (body.confirm !== true) throw new HttpError(400, 'confirm_required', 'Confirm the model setup before it starts.');
      const model = safeText(body.model, 'model name');
      const plan = await helper.request('models', { engine: config.engine, data_dir: context.dataDir }, 60000);
      const entry = (plan.models || []).find((item) => item.name === model);
      if (!entry || entry.setup !== 'automatic' || !entry.allowed || !entry.fits || !entry.engine_ready) throw new HttpError(400, 'invalid_value', 'That model cannot be set up automatically on this computer.');
      if (plan.free_gb < entry.need_gb) throw new HttpError(400, 'invalid_value', 'Not enough free disk space: about ' + entry.need_gb + ' GB are needed, ' + plan.free_gb + ' GB are free.');
      if (localWorker) await stopLocalWorker();
      const job = await startJob({
        plugins: config.plugins,
        dataDir: context.dataDir,
        python: pythonFor(config),
        script,
        kind: 'model_install',
        songId: '',
        summary: 'Set up ' + model,
        args: { engine: config.engine, data_dir: context.dataDir, model },
        logger: context.logger,
      });
      json(response, { job });
      return;
    }
    if (method === 'POST' && path === '/api/models/runtime') {
      const body = await readJson(request);
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'invalid_value', 'enabled must be true or false.');
      const file = join(workerDir, 'runtime.json');
      let data = null;
      try {
        data = JSON.parse(await readFile(file, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw new HttpError(500, 'worker_config', 'Cannot read local worker settings. Check the file before continuing.');
      }
      const installed = Boolean(data) && (Boolean(data.python) || Object.keys(data.env || {}).length > 0 || (data.models || []).length > 0);
      if (!installed) throw new HttpError(404, 'runtime_missing', 'No model runtime is installed.');
      data.enabled = body.enabled;
      await writeFile(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
      if (localWorker) await stopLocalWorker();
      json(response, { runtime: { installed: true, python: data.python || '', env: data.env || {}, models: data.models || [], enabled: data.enabled } });
      return;
    }
    if (method === 'POST' && path === '/api/models/command') {
      const body = await readJson(request);
      if (pageOnly()) throw new HttpError(403, 'dashboard_required', 'Set a model runtime from the Studio Local models panel.');
      if (body.confirm !== 'COMMAND') throw new HttpError(400, 'confirm_required', 'Type COMMAND to confirm the program the local worker will run.');
      const model = safeText(body.model, 'model name');
      const command = typeof body.command === 'string' ? body.command.trim() : '';
      if (command.length > 2000) throw new HttpError(400, 'invalid_value', 'The program path must be at most 2000 characters.');
      const problem = command ? await checkModelProgram(command) : '';
      if (problem) throw new HttpError(400, 'invalid_value', problem);
      let catalogue = {};
      try {
        catalogue = JSON.parse(await readFile(join(context.pluginRoot, 'miniapp/node/models.json'), 'utf8'));
      } catch (error) {
        throw new HttpError(500, 'model_catalogue', 'The model catalogue could not be loaded.');
      }
      const entry = (Array.isArray(catalogue.models) ? catalogue.models : []).find((item) => item && item.name === model);
      const name = entry && entry.manual && typeof entry.manual.env === 'string' ? entry.manual.env : '';
      if (!/^[A-Z][A-Z0-9_]{1,60}$/.test(name)) throw new HttpError(400, 'invalid_value', 'That model has no command to configure.');
      const file = join(workerDir, 'runtime.json');
      let data = {};
      try {
        data = JSON.parse(await readFile(file, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw new HttpError(500, 'worker_config', 'Cannot read local worker settings. Check the file before continuing.');
      }
      const env = data.env && typeof data.env === 'object' ? { ...data.env } : {};
      if (command) env[name] = command;
      else delete env[name];
      const next = { python: typeof data.python === 'string' ? data.python : '', env, models: Array.isArray(data.models) ? data.models : [], enabled: Boolean(data.enabled) };
      await mkdir(workerDir, { recursive: true });
      await writeFile(file, JSON.stringify(next, null, 2) + '\n', 'utf8');
      if (localWorker) await stopLocalWorker();
      json(response, { runtime: next });
      return;
    }
    if (method === 'GET' && path === '/api/plugins') {
      if (url.searchParams.has('only')) {
        const only = url.searchParams.get('only');
        const found = await helper.request('plugins_list', { engine: config.engine, dirs: config.plugins || [] });
        if (!found.plugins.some((plugin) => plugin.path === only)) throw new HttpError(400, 'invalid_value', 'Choose a plug-in from the configured folders.');
        json(response, await helper.request('plugins_list', { engine: config.engine, only }));
        return;
      }
      if (!config.engine) {
        json(response, { plugins: [], inspected: false });
        return;
      }
      json(response, await cached('plugins', 30000, () => helper.request('plugins_list', { engine: config.engine, dirs: config.plugins || [] }, 120000), fresh));
      return;
    }
    if (method === 'GET' && path === '/api/instruments') {
      if (!config.engine) {
        json(response, { instruments: [] });
        return;
      }
      json(response, await cached('instruments', 30000, () => helper.request('instruments', { engine: config.engine }, 60000), fresh));
      return;
    }
    if (method === 'POST' && path === '/api/track/engine') {
      const body = await readJson(request);
      const song = songById(body.id);
      json(response, await setTrackEngine(song, trackName(body.track), pick(body, ['type', 'name', 'preset', 'path', 'params', 'bank', 'tuning', 'settings', 'branch', 'browse']), body));
      return;
    }
    if (method === 'GET' && path === '/api/shelf') {
      const entries = await shelf(fresh);
      const query = url.searchParams.get('q');
      // Listed: the main entries. `sounds` are what stands under one of them (`of`), and a search looks in both.
      // An instrument has no card to list its sounds on before it is on a track, so every instrument is listed.
      const under = (entry) => entry.of && entry.kind !== 'instrument';
      json(response, query === null ? { entries: entries.filter((entry) => !under(entry)), sounds: entries.filter(under) } : { entries: search(entries, query, 40) });
      return;
    }
    if (method === 'POST' && path === '/api/shelf/add') {
      const body = await readJson(request);
      json(response, await addFromShelf(songById(body.id), body, reasonGiven(request, body)));
      return;
    }
    if (path === '/api/tools' || path.startsWith('/api/tools/')) {
      if (await toolRoute({ method, path, url, request, response })) return;
    }
    if (path.startsWith('/api/batch/') && await batchRoute({ method, path, url, request, response })) return;
    if (method === 'POST' && path === '/api/track/fx') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      const result = await helper.request('track_fx', { engine: config.engine, song: song.dir, track, fx: body.fx, stageOrder: body.stageOrder, kit: kitDir(context.dataDir), song_id: song.id, ...checked(body) });
      invalidate();
      const stages = (result.track.fx || []).map((stage) => stage.fx);
      const entry = await journal(song, 'track_fx', track, result.before, { stages, cleared: stages.length === 0 });
      json(response, { track: result.track, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/track/sends') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      const result = await helper.request('track_sends', { engine: config.engine, song: song.dir, track, sends: body.sends, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'track_sends', track, result.before, { buses: Object.keys(result.track.sends || {}) });
      json(response, { track: result.track, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/song/returns') {
      const body = await readJson(request);
      const song = songById(body.id);
      const result = await helper.request('song_returns', { engine: config.engine, song: song.dir, returns: body.returns, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'song_returns', '', result.before, { buses: Object.keys(result.after.returns) });
      json(response, { ...result, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/track/update') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      const ticket = journalTicket(context.dataDir, song.id);
      const { result, entry } = await journalEdit(ticket, async () => {
        const result = await helper.request('track_update', { engine: config.engine, song: song.dir, track, ...pick(body, ['gain_db', 'pan', 'mute', 'solo', 'track_engine', 'plugin_print']), ...checked(body), journal: ticket });
        invalidate();
        return { result, entry: await journal(song, 'track_update', track, result.before, pick(result.track, Object.keys(result.before)), undefined, ticket) };
      });
      json(response, { track: result.track, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/track/add') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      json(response, await addTrack(song, track, { synth: body.synth, gain_db: body.gain_db, pan: body.pan }, body));
      return;
    }
    if (method === 'POST' && path === '/api/track/remove') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      const result = await helper.request('track_remove', { engine: config.engine, song: song.dir, track, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'track_remove', track, { kind: result.removed.kind }, null);
      json(response, { removed: result.removed, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/track/lock') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      if (typeof body.locked !== 'boolean') throw new HttpError(400, 'invalid_value', 'locked must be true or false.');
      const result = await helper.request('track_lock', { engine: config.engine, song: song.dir, track, locked: body.locked, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'track_lock', track, null, { locked: result.locked });
      json(response, { ...result, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/midi') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      refuseMisplaced(body);
      if (body.live !== undefined) await confirmLive(song, track, body.live);
      const ticket = journalTicket(context.dataDir, song.id);
      const { result, entry } = await journalEdit(ticket, async () => {
        const result = await helper.request('midi_write', {
          expect_revision: body.live === undefined ? undefined : body.live.revision,
          bound_beats: body.live === undefined ? undefined : [body.live.startBeat, body.live.endBeat],
          bound_notes: body.live === undefined || !body.live.notes?.length ? undefined : body.live.notes,
          engine: config.engine,
          song: song.dir,
          track,
          notes: body.notes,
          cc: body.cc,
          wheel: body.wheel,
          bars: body.bars,
          ticks_per_beat: body.ticks_per_beat,
          base: body.base,
          expect_file_sha: body.expect_file_sha,
          choice: body.choice,
          // The controllers and wheel stay as the file has them.
          keep_controls: body.keep_controls === true || undefined,
          ...checked(body),
          journal: ticket,
        });
        invalidate();
        if (!result.written) throw Object.assign(new Error('unwritten'), { result });
        return { result, entry: await journal(song, 'midi_edit', track, { notes: result.before_notes }, { notes: result.inspect.note_count, source: result.source, ...(result.merged ? { combined: true } : {}) }, undefined, ticket) };
      }).catch((error) => {
        if (error.result) return { result: error.result, entry: null };
        throw error;
      });
      json(response, { ...pick(result, ['bars', 'beats', 'notes_in_bars', 'notes_total', 'changed']), track: result.track, source: result.source, inspect: result.inspect, validate: result.validate, journal: entry, file_sha: result.file_sha, draft_sha: result.draft_sha, merged: result.merged, written: result.written, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/midi/review') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      json(response, await helper.request('midi_review', { engine: config.engine, song: song.dir, track, notes: body.notes, base: body.base ?? null }));
      return;
    }
    if (method === 'POST' && path === '/api/song/set') {
      const body = await readJson(request);
      const song = songById(body.id);
      const result = await helper.request('song_set', { engine: config.engine, song: song.dir, ...pick(body, ['bpm', 'bars', 'key', 'loop', 'master']), ...checked(body) });
      invalidate();
      const entry = await journal(song, 'song_set', '', result.before, result.after);
      json(response, { ...result, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/recover') {
      const body = await readJson(request);
      const source = text(body.source, 1024, 'A local recording');
      const destination = text(body.destination, 1024, 'A new song folder');
      if (![source, destination].every(isLocalPath)) {
        throw new HttpError(400, 'invalid_value', 'Use absolute local paths for the recording and new folder.');
      }
      if (!Number.isFinite(body.bpm) || body.bpm < 1 || body.bpm > 400) {
        throw new HttpError(400, 'invalid_value', 'Choose a tempo between 1 and 400 BPM.');
      }
      const engine = config.engine;
      const result = await helper.request('recover', { engine, source, destination, bpm: body.bpm });
      json(response, { ...result, id: await listSong(engine, destination) });
      return;
    }
    if (method === 'POST' && path === '/api/version/prepare') {
      const body = await readJson(request);
      const song = songById(body.id);
      const ref = safeText(body.ref, 'snapshot reference');
      json(response, await helper.request('version_prepare', { engine: config.engine, song: song.dir, ref }));
      return;
    }
    if (method === 'POST' && path === '/api/snapshot') {
      const body = await readJson(request);
      const song = songById(body.id);
      const message = text(body.message, 200, 'A snapshot message');
      const result = await helper.request('snapshot', { engine: config.engine, song: song.dir, message });
      invalidate();
      const entry = await journal(song, 'snapshot', '', null, { message, commit: result.commit });
      json(response, { ...result, journal: entry });
      return;
    }
    if (method === 'POST' && path === '/api/render') {
      const body = await readJson(request);
      const song = songById(body.id);
      const range = body.bars != null || body.start_bar != null || body.end_bar != null || body.preroll_s > 0;
      const tag = body.tag === undefined ? (range ? 'audition' : 'studio') : safeText(body.tag, 'render tag');
      const final = body.final === true;
      if (body.loudness !== undefined && typeof body.loudness !== 'boolean') throw new HttpError(400, 'invalid_value', 'loudness must be true or false.');
      const args = { engine: config.engine, song: song.dir, tag, flac: final, loudness: body.loudness === undefined ? true : body.loudness, kit: kitDir(context.dataDir), song_id: song.id };
      for (const key of ['start_bar', 'end_bar', 'preroll_s']) {
        if (body[key] === undefined || body[key] === null) continue;
        if (typeof body[key] !== 'number' || !Number.isFinite(body[key])) throw new HttpError(400, 'invalid_value', key + ' must be a number.');
        args[key] = body[key];
      }
      if (body.bars != null) args.bars = body.bars;
      atRest('render');
      const job = await startJob({
        plugins: config.plugins,
        dataDir: context.dataDir,
        python: pythonFor(config),
        script,
        kind: 'render_song',
        songId: song.id,
        summary: 'Render ' + tag + (final ? ' (final)' : ''),
        args,
        logger: context.logger,
      });
      json(response, { job });
      return;
    }
    if (method === 'POST' && path === '/api/jobs/cancel') {
      const body = await readJson(request);
      json(response, { job: await cancelJob(context.dataDir, safeText(body.jobId, 'job id')) });
      return;
    }
    if (method === 'POST' && path === '/api/generate') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      const role = text(body.role, 40, 'A generation role');
      if (!ROLES.includes(role)) throw new HttpError(400, 'invalid_value', 'Unknown generation role.');
      const engineName = text(body.engine, 80, 'An engine name');
      const prompt = text(body.prompt, 2000, 'A prompt');
      const where = body.where === 'colab' ? 'colab' : 'local';
      const args = { engine: config.engine, data_dir: context.dataDir, song: song.dir, track, role, model: engineName, prompt, seed: body.seed, steps: body.steps, synth: body.synth, instrument: body.instrument, duration: body.duration, start_s: body.start_s, end_s: body.end_s };
      if (where === 'local') {
        if (!localWorker) throw new HttpError(409, 'worker_stopped', 'Start the local worker first.');
        args.url = localWorker.url;
      } else {
        if (body.confirm !== 'START') throw new HttpError(400, 'confirm_required', 'Type START to confirm billed Colab compute.');
        args.state_file = join(config.engine, 'work', 'worker_state.json');
      }
      const job = await startJob({
        plugins: config.plugins,
        dataDir: context.dataDir,
        python: pythonFor(config),
        script,
        kind: 'generate',
        songId: song.id,
        summary: track,
        args,
        logger: context.logger,
        env: where === 'local' ? { PAWMUSIC_WORKER_TOKEN: localWorker.token } : undefined,
      });
      json(response, { job });
      return;
    }
    if (method === 'POST' && path === '/api/worker/local/start') {
      await startLocalWorker();
      json(response, await workerInfo());
      return;
    }
    if (method === 'POST' && path === '/api/worker/local/stop') {
      await stopLocalWorker();
      json(response, await workerInfo());
      return;
    }
    if (method === 'POST' && path === '/api/worker/colab/start') {
      const body = await readJson(request);
      if (body.confirm !== 'START') throw new HttpError(400, 'confirm_required', 'Type START to confirm a billed Colab GPU.');
      const job = await startJob({
        plugins: config.plugins,
        dataDir: context.dataDir,
        python: pythonFor(config),
        script,
        kind: 'colab_start',
        songId: '',
        summary: 'Start Colab GPU',
        args: { engine: config.engine, data_dir: context.dataDir, session: body.session, gpu: body.gpu },
        logger: context.logger,
      });
      json(response, { job });
      return;
    }
    if (method === 'POST' && path === '/api/worker/colab/stop') {
      const job = await startJob({
        plugins: config.plugins,
        dataDir: context.dataDir,
        python: pythonFor(config),
        script,
        kind: 'colab_stop',
        songId: '',
        summary: 'Stop Colab GPU',
        args: { engine: config.engine },
        logger: context.logger,
      });
      json(response, { job });
      return;
    }

    if (method === 'GET' && path === '/api/track/print') {
      const song = songById(url.searchParams.get('id') ?? '');
      json(response, await helper.request('track_print', { engine: config.engine, song: song.dir, track: trackParam(url), kit: kitDir(context.dataDir), song_id: song.id }));
      return;
    }
    if (method === 'GET' && path === '/api/track/automation') {
      const song = songById(url.searchParams.get('id') ?? '');
      const track = trackParam(url);
      json(response, await cached('automation|' + song.id + '|' + track, TTL.automation, () => helper.request('track_automation', { engine: config.engine, song: song.dir, track }), fresh));
      return;
    }
    if (method === 'POST' && path === '/api/track/automation') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      if (body.automation === undefined) throw new HttpError(400, 'invalid_value', 'automation is required.');
      const result = await helper.request('track_automation', { engine: config.engine, song: song.dir, track, automation: body.automation, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'track_automation', track, result.before, pick(result.track, ['automation']));
      json(response, { track: result.track, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'GET' && path === '/api/song/sections') {
      const song = songById(url.searchParams.get('id') ?? '');
      json(response, await cached('sections|' + song.id, TTL.song, () => helper.request('sections', { engine: config.engine, song: song.dir }), fresh));
      return;
    }
    if (method === 'POST' && path === '/api/song/sections') {
      const body = await readJson(request);
      const song = songById(body.id);
      if (body.sections === undefined) throw new HttpError(400, 'invalid_value', 'sections is required.');
      const result = await helper.request('sections', { engine: config.engine, song: song.dir, sections: body.sections, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'song_sections', '', result.before, { sections: result.sections });
      json(response, { sections: result.sections, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/song/master') {
      const body = await readJson(request);
      const song = songById(body.id);
      if (body.master === undefined) throw new HttpError(400, 'invalid_value', 'master is required.');
      const result = await helper.request('song_master', { engine: config.engine, song: song.dir, master: body.master, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'song_master', '', result.before, { master: result.master });
      json(response, { master: result.master, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/song/loop') {
      const body = await readJson(request);
      const song = songById(body.id);
      if (body.loop === undefined) throw new HttpError(400, 'invalid_value', 'loop is required.');
      const result = await helper.request('song_loop', { engine: config.engine, song: song.dir, loop: body.loop, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'song_loop', '', result.before, { loop: result.loop });
      json(response, { loop: result.loop, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'GET' && path === '/api/master/reference') {
      const song = songById(url.searchParams.get('id') ?? '');
      json(response, await cached('reference|' + song.id, TTL.masterRef, () => helper.request('master_reference', { engine: config.engine, song: song.dir }), fresh));
      return;
    }
    if (method === 'POST' && path === '/api/master/reference') {
      const body = await readJson(request);
      const song = songById(body.id);
      if (!Object.prototype.hasOwnProperty.call(body, 'path')) throw new HttpError(400, 'invalid_value', 'A reference path is required.');
      const args = { engine: config.engine, song: song.dir, path: body.path };
      if (body.match !== undefined) args.match = body.match;
      if (body.amount !== undefined) args.amount = body.amount;
      const result = await helper.request('master_reference', { ...args, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'master_reference', '', result.before, { reference: result.reference });
      json(response, { reference: result.reference, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'GET' && path === '/api/master/candidates') {
      const song = songById(url.searchParams.get('id') ?? '');
      const tag = url.searchParams.has('tag') ? safeParam(url, 'tag') : 'studio';
      const prefix = await renderedPrefix(song, tag);
      json(response, await cached(prefix + 'masterCandidates|' + song.id + '|' + tag, TTL.masterCandidates, () => helper.request('master_candidates', { engine: config.engine, song: song.dir, tag, read: true }), fresh));
      return;
    }
    if (method === 'POST' && path === '/api/master/candidates') {
      const body = await readJson(request);
      const song = songById(body.id);
      const tag = body.tag === undefined ? 'studio' : safeText(body.tag, 'render tag');
      if (body.strategies !== undefined && !Array.isArray(body.strategies)) throw new HttpError(400, 'invalid_value', 'strategies must be a list of candidate strategies.');
      const args = { engine: config.engine, song: song.dir, tag };
      if (body.strategies !== undefined) args.strategies = body.strategies;
      const result = await helper.request('master_candidates', args);
      invalidate();
      json(response, result);
      return;
    }
    if (method === 'GET' && path === '/api/master/ai') {
      const song = songById(url.searchParams.get('id') ?? '');
      const tag = url.searchParams.has('tag') ? safeParam(url, 'tag') : 'studio';
      json(response, await helper.request('master_ai', { engine: config.engine, song: song.dir, tag, read: true }));
      return;
    }
    if (method === 'POST' && path === '/api/master/ai') {
      const body = await readJson(request);
      if (pageOnly()) throw new HttpError(403, 'dashboard_required', 'Run the AI remaster from the Studio Master pane.');
      if (body.confirm !== 'AI') throw new HttpError(400, 'confirm_required', 'Type AI to confirm the program the studio will run.');
      const song = songById(body.id);
      const tag = body.tag === undefined ? 'studio' : safeText(body.tag, 'render tag');
      if (body.prompt !== undefined && typeof body.prompt !== 'string') throw new HttpError(400, 'invalid_value', 'prompt must be text.');
      const prompt = body.prompt === undefined ? '' : body.prompt;
      if (prompt.length > 2000) throw new HttpError(400, 'invalid_value', 'The prompt must be at most 2000 characters.');
      let result;
      try {
        result = await helper.request('master_ai', { engine: config.engine, song: song.dir, tag, prompt });
      } catch (error) {
        if (error && error.code === 'ai_unconfigured') throw new HttpError(503, 'ai_unconfigured', error.message, error.detail);
        if (error && error.code === 'ai_failed') throw new HttpError(502, 'ai_failed', error.message, error.detail);
        throw error;
      }
      invalidate();
      json(response, result);
      return;
    }
    if (method === 'GET' && path === '/api/measure') {
      const song = songById(url.searchParams.get('id') ?? '');
      const tag = safeParam(url, 'tag');
      const prefix = await renderedPrefix(song, tag);
      json(response, await cached(prefix + 'measure|' + song.id + '|' + tag, TTL.measure, () => helper.request('measure', { engine: config.engine, song: song.dir, tag }), fresh));
      return;
    }
    if (method === 'GET' && path === '/api/fx/schema') {
      if (!config.engine) {
        json(response, []);
        return;
      }
      const data = await cached('fx_schema', TTL.fxSchema, () => helper.request('fx_schema', { engine: config.engine }), fresh);
      json(response, data.schema || []);
      return;
    }
    if (method === 'GET' && path === '/api/fx/presets') {
      if (!config.engine) {
        json(response, []);
        return;
      }
      const data = await cached('fx_presets', TTL.fxPresets, () => helper.request('fx_presets', { engine: config.engine }), fresh);
      json(response, data.presets || []);
      return;
    }
    if (method === 'POST' && path === '/api/midi/ops') {
      const body = await readJson(request);
      const song = songById(body.id);
      const track = trackName(body.track);
      const op = typeof body.op === 'string' ? body.op.trim() : '';
      if (!['quantize', 'humanize', 'transpose', 'split', 'merge'].includes(op)) throw new HttpError(400, 'invalid_value', 'Unknown MIDI operation.');
      if (body.args !== undefined && (!body.args || typeof body.args !== 'object' || Array.isArray(body.args))) throw new HttpError(400, 'invalid_value', 'MIDI op arguments must be an object.');
      const result = await helper.request('midi_ops', { engine: config.engine, song: song.dir, track, op, args: body.args ?? {}, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'midi_ops', track, null, { op, notes: result.notes.length, created: result.created || [] });
      json(response, { notes: result.notes, ...pick(result, ['changed']), track: result.track, created: result.created || [], journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/undo') {
      const body = await readJson(request);
      const song = songById(body.id);
      const { result, moved, said } = await historyStep(context.dataDir, song.id, song.dir, 'undo', () => helper.request('undo', { engine: config.engine, song: song.dir, ...checked(body) }));
      invalidate();
      const entry = await journal(song, 'undo', '', null, { ...moved, ...said });
      json(response, { state: result.state, ...said, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'POST' && path === '/api/redo') {
      const body = await readJson(request);
      const song = songById(body.id);
      const { result, moved, said } = await historyStep(context.dataDir, song.id, song.dir, 'redo', () => helper.request('redo', { engine: config.engine, song: song.dir, ...checked(body) }));
      invalidate();
      const entry = await journal(song, 'redo', '', null, { ...moved, ...said });
      json(response, { state: result.state, ...said, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'GET' && path === '/api/history') {
      const song = songById(url.searchParams.get('id') ?? '');
      json(response, await historyReader().request('history', { engine: config.engine, song: song.dir, limit: Number(url.searchParams.get('limit')) || undefined }));
      return;
    }
    if (method === 'POST' && path === '/api/history/take-back') {
      const body = await readJson(request);
      const song = songById(body.id);
      const names = new Map((await readJournal(context.dataDir, song.id, 0, Infinity)).flatMap((row) => (row.steps || []).map((n) => [n, row])));
      const result = await helper.request('take_back', { engine: config.engine, song: song.dir, steps: body.steps, since: body.since, writer_name: body.agent, ...checked(body) });
      invalidate();
      const took = result.state.took_back.map((n) => stepText([...names.values()], { n }) ?? result.state.label);
      const entry = await journal(song, 'take_back', '', null, { took });
      json(response, { state: result.state, took, journal: entry, revision: result.revision_now });
      return;
    }
    if (method === 'GET' && path === '/api/snapshots') {
      const song = songById(url.searchParams.get('id') ?? '');
      json(response, await cached('snapshots|' + song.id, TTL.song, () => helper.request('snapshots', { engine: config.engine, song: song.dir }), fresh));
      return;
    }
    if (method === 'POST' && path === '/api/snapshot/restore') {
      const body = await readJson(request);
      const song = songById(body.id);
      const ref = safeText(body.ref, 'snapshot reference');
      const result = await helper.request('restore_snapshot', { engine: config.engine, song: song.dir, ref, ...checked(body) });
      invalidate();
      const entry = await journal(song, 'snapshot_restore', ref, null, { commit: result.commit });
      json(response, { ...result, journal: entry, revision: result.revision_now });
      return;
    }
    if ((path === '/api/clip' || path.startsWith('/api/clip/')) && await clipRoutes({ method, path, url, request, response, helper, player, config, dataDir: context.dataDir, songById, readJson, json, invalidate, journal, safeText })) return;
    if ((path === '/api/midi/check' || path.startsWith('/api/midi/check/')) && await noteCheckRoutes({ method, path, url, request, response, helper, config, dataDir: context.dataDir, songById, readJson, json, invalidate, journal, safeText })) return;
    if (path.startsWith('/api/versions/') && await versionRoutes({ method, path, url, request, response, helper, config, songById, readJson, json, invalidate, journal, safeText, live, checked })) return;

    throw new HttpError(404, 'not_found', 'Unknown route.');
  }

  function pick(source, keys) {
    const out = {};
    for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
    return out;
  }

  // The connector says which program it is working for; history and Undo tell agents apart by it.
  function agentName(request) {
    try {
      return decodeURIComponent(String(request.headers['x-pawmusic-agent'] || '')).slice(0, 80);
    } catch {
      return '';
    }
  }

  // The notices the musician has pressed OK on, so another open window drops them too.
  async function readNoticeIds(dir) {
    try {
      const ids = JSON.parse(await readFile(join(dir, '.paw_cache', 'undo', 'notices-read.json'), 'utf8'));
      return Array.isArray(ids) ? ids : [];
    } catch {
      return [];
    }
  }

  const server = createServer((request, response) => {
    // The person's other window is the person: everything records its changes as theirs.
    const credential = live.actor(request);
    const actor = credential === 'window' ? 'user' : credential;
    const header = (name) => String(request.headers[name] || '').slice(0, 64);
    const writer = credential === 'user' ? { tab: header('x-pawmusic-tab'), load: header('x-pawmusic-load'), view: /^[0-9a-f]{16}$/.test(header('x-pawmusic-view')) ? header('x-pawmusic-view') : '' } : null;
    const from = credential === 'window' ? 'window' : credential === 'agent' ? header('x-pawmusic-writer') : header('x-pawmusic-tab') && 'tab:' + header('x-pawmusic-tab');
    const serve = () => author.run(actor === 'agent' ? { kind: 'agent', name: agentName(request) } : { kind: 'person' },
      () => learn.observe(request, response, actor, () => handle(request, response)));
    outside.run(credential === 'window', () => sender.run(from, () => clients.run(actor, () => writers.run(writer, () => writing.run({}, serve))))).catch((error) => {
      const known = error instanceof HttpError;
      const status = known ? error.status : 500;
      const code = known ? error.code : 'internal';
      const message = known ? sanitize(error.message) : 'The studio hit an unexpected error.';
      const detail = known ? sanitize(error.detail) : '';
      if (status >= 500) context.logger.error('studio.request.failed', { code, message: String(error && error.message) });
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ error: { code, message, detail } }));
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(context.listen.port, context.listen.host, () => {
      server.off('error', onError);
      resolve();
    });
  });
  const port = server.address().port;
  context.logger.info('studio.runtime.listening', { port });

  // Held by every Studio that agents can find; a connector that claimed it already passes it in.
  let claim = context.claim;
  let disposal;
  const dispose = () => {
    if (disposal) return disposal;
    lifetime.abort();
    context.signal.removeEventListener('abort', onAbort);
    for (const stream of streams) stream.destroy();
    streams.clear();
    tidier.dispose();
    renders.dispose();
    helper.dispose();
    returnsHelper?.dispose();
    printHelper?.dispose();
    historyHelper?.dispose();
    clipHelper?.dispose();
    if (localWorker) {
      const worker = localWorker;
      localWorker = null;
      void shutdownWorker(worker.url, worker.token);
      setTimeout(() => {
        try {
          worker.child.kill();
        } catch (error) {
          if (error.code !== 'ESRCH') context.logger.warn('studio.worker.stop_failed', { code: error.code });
        }
      }, 800).unref();
    }
    disposal = Promise.all([learn.close(), live.close()]).then(() => new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    })).finally(() => claim?.());
    return disposal;
  };
  const onAbort = () => {
    void dispose().catch(() => undefined);
  };
  context.signal.addEventListener('abort', onAbort, { once: true });
  // A listener that cannot publish its credential must not stay open.
  if (!context.headless) {
    try {
      claim ??= await claimStudio(context.dataDir);
      await live.publish(port, context.headless);
    } catch (error) {
      await dispose();
      throw error;
    }
  }
  if (context.signal.aborted) await dispose();
  else if (recorder) void learn.startRecording().catch((error) => context.logger.warn('studio.follow.start_failed', { code: error.code }));

  return { dispose, port };
}
