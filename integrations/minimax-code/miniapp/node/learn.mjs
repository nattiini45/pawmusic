// Learn Mode records what the agent does to a session so Studio can show and explain each step.
// Recording is off until the person turns it on, lives in memory only, and keeps no request payloads.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { actions } from '../client/actions.mjs';
import { cleanIntent, toolInfo } from '../client/learn-steps.mjs';
import { diffNotes, diffSong, readMidiNotes } from './learn-diff.mjs';
import { HttpError, journalStamp, listJobs, readJournal } from './lib.mjs';

const MAX_EVENTS = 800;
const MAX_CAPTURE = 2 * 1024 * 1024;
const MAX_LIST = 48;
const BACKFILL = 12;
const WITHHELD = /^(prompt|abc|confirm|token|password|secret|api_?key|authorization|cookie|path|paths|output|source|destination|dir|file|command|program|url|text|message|reference)$/i;
const NOTE_ACTIONS = new Set(['midi', 'midi.ops', 'abc']);
const WIDE_ACTIONS = new Set(['undo', 'redo', 'history.take-back', 'snapshot.restore', 'versions.restore', 'command', 'track.remove', 'track.add']);
const QUIET = ['/api/session', '/api/learn/', '/api/follow'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WINDOW_MS = 60000;
const LOST_CALL_MS = 30 * 60 * 1000;
const JOURNAL_NOTE_KINDS = new Set(['midi_edit', 'abc_edit', 'midi_ops']);

export function cleanText(value, max = 280) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function decodeHeader(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

const looksLikePath = (value) => /[\\/]|^[A-Za-z]:|^~/.test(value);

export function summarizeArgs(input, redact = (value) => value) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  for (const [key, value] of Object.entries(input).slice(0, 40)) {
    if (!/^[A-Za-z_][\w.-]{0,40}$/.test(key)) continue;
    if (WITHHELD.test(key)) {
      out[key] = { withheld: true };
      continue;
    }
    out[key] = summarizeValue(key, value, redact, 0);
  }
  return out;
}

function summarizeValue(key, value, redact, depth) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    if (looksLikePath(value)) return { withheld: 'path' };
    return cleanText(redact(value), 60);
  }
  if (Array.isArray(value)) return { items: value.length };
  if (typeof value === 'object') {
    if (depth >= 1) return { fields: Object.keys(value).length };
    const out = {};
    for (const [inner, item] of Object.entries(value).slice(0, 24)) {
      if (!/^[A-Za-z_][\w.-]{0,40}$/.test(inner)) continue;
      out[inner] = WITHHELD.test(inner) ? { withheld: true } : summarizeValue(inner, item, redact, depth + 1);
    }
    return out;
  }
  return null;
}

function trimNoteDiff(diff) {
  const out = { ...diff };
  for (const key of ['added', 'removed', 'moved', 'transposed', 'velocity', 'resized']) {
    out[key + 'Count'] = diff[key].length;
    out[key] = diff[key].slice(0, MAX_LIST);
  }
  return out;
}

function pickResult(body) {
  if (!body || typeof body !== 'object') return {};
  const out = {};
  if (body.journal && Number.isInteger(body.journal.seq)) out.journalSeq = body.journal.seq;
  if (body.job && typeof body.job.id === 'string') out.job = { id: body.job.id, kind: cleanText(body.job.kind, 40), status: cleanText(body.job.status, 20) };
  if (body.state && typeof body.state === 'object') {
    for (const key of ['action', 'restored', 'index', 'total', 'can_undo', 'can_redo']) if (body.state[key] !== undefined && typeof body.state[key] !== 'object') out[key] = body.state[key];
  }
  for (const key of ['playing', 'seconds', 'view', 'pane', 'track', 'tag', 'mode', 'loop', 'comparing', 'partial', 'commit', 'ref', 'listen']) {
    const value = body[key];
    if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string' && !looksLikePath(value)) out[key] = cleanText(value, 60);
  }
  if (Array.isArray(body.created)) out.created = body.created.filter((item) => typeof item === 'string').slice(0, 12).map((item) => cleanText(item, 60));
  if (Array.isArray(body.failed)) out.failedParts = body.failed.length;
  if (Array.isArray(body.explain)) out.explain = body.explain.slice(0, 6).map((item) => ({ tool: cleanText(item?.tool, 40), control: cleanText(item?.control, 40), help: cleanText(item?.help, 160) }));
  if (Array.isArray(body.reasons)) out.reasons = body.reasons.slice(0, 4).map((item) => cleanText(item, 240));
  return out;
}

// The follow view's recorder shares this capture. It records whenever Studio runs, whether Learn is on or
// not; Learn's own list still starts only when Learn is turned on.
export function learnMode({ dataDir, songs, redact = (value) => value, logger = null, pollMs = 1000, recorder = null }) {
  const session = randomUUID();
  const events = [];
  let seq = 0;
  let dropped = 0;
  let enabled = false;
  let timer = null;
  let polling = null;
  let starting = null;
  let closed = false;
  const stamps = new Map();
  const flag = dataDir ? join(dataDir, 'learn', 'on') : '';
  const recordFlag = dataDir ? join(dataDir, 'follow', 'on') : '';
  // Learn always starts off. A flag left behind by a Studio that ended without turning it off would
  // otherwise make connectors report to a Studio that records nothing.
  const ready = flag ? rm(flag, { force: true }).catch(() => {}) : Promise.resolve();
  const recording = () => Boolean(recorder);
  const jobTxn = new Map();
  const begun = new Map();
  const traces = new Map();
  const windows = [];
  const lastSong = new Map();
  const lastNotes = new Map();
  const lastState = new Map();
  const journalSeen = new Map();
  const tappedJournal = new Set();
  const jobSeen = new Map();
  const busy = new Map();
  const quiet = (path) => QUIET.some((prefix) => path === prefix || path.startsWith(prefix + '/') || (prefix.endsWith('/') && path.startsWith(prefix)));
  const songOf = (id) => (typeof id === 'string' ? songs().find((song) => song.id === id) : undefined);

  function push(event) {
    // Learn's catch-up rows are old journal entries; the follow history already has what it saw of them.
    if (!event.backfill) recorder?.event(event);
    if (!enabled) return seq;
    seq += 1;
    events.push({ seq, at: new Date().toISOString(), ...event });
    while (events.length > MAX_EVENTS) {
      events.shift();
      dropped += 1;
    }
    return seq;
  }

  async function readSong(song) {
    try {
      return JSON.parse(await readFile(join(song.dir, 'song.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  async function readNotes(song, json, trackId, held = null) {
    const track = json?.tracks?.[trackId];
    if (!track || track.kind !== 'midi' || typeof track.source !== 'string') return null;
    const base = resolve(song.dir);
    const file = resolve(base, track.source);
    if (!file.startsWith(base + sep)) return null;
    try {
      const bytes = held?.get(track.source) ?? await readFile(file);
      return bytes.length > 8 * 1024 * 1024 ? null : readMidiNotes(bytes);
    } catch {
      return null;
    }
  }

  // `from` is a state already kept. One that cannot be read gives nothing: the song may have changed since.
  async function capture(song, trackIds, from = null) {
    const kept = !recorder ? null : from ? await recorder.adopt(song, from) : await recorder.state(song);
    if (from && !kept) return null;
    const json = kept ? kept.json : await readSong(song);
    const notes = new Map();
    for (const id of trackIds(json)) notes.set(id, await readNotes(song, json, id, kept?.midi));
    return { json, notes, state: kept?.id ?? null };
  }

  // A write that left the song as it was has a journal row but changed nothing: it is not a change to tell.
  // Rows carry the song's revision after the write; an Undo or Redo row says which one it went to.
  const stateAfter = (row) => row?.state ?? row?.after?.to ?? null;
  const changedNothing = (rows, entry) => {
    if (entry.unchanged) return true;
    const earlier = rows.findLast((row) => row.seq < entry.seq && !row.unchanged);
    return Boolean(entry.state) && stateAfter(earlier) === entry.state;
  };

  const midiTracks = (json) => Object.keys(json?.tracks || {}).filter((id) => json.tracks[id]?.kind === 'midi').slice(0, 64);

  function compare(before, after, extraTracks = []) {
    const changes = diffSong(before.json, after.json);
    const notes = {};
    for (const id of new Set([...before.notes.keys(), ...after.notes.keys(), ...extraTracks])) {
      const a = before.notes.get(id);
      const b = after.notes.get(id);
      if (!a && !b) continue;
      const diff = diffNotes(a || [], b || []);
      if (diff.span) notes[id] = trimNoteDiff(diff);
    }
    return { changes, notes };
  }

  // Takes a hold on a song for an agent call. The answer says, once it ends, whether another change was
  // under way at any time during it.
  function hold(song) {
    const open = busy.get(song.id) || 0;
    const mine = (begun.get(song.id) || 0) + 1;
    begun.set(song.id, mine);
    busy.set(song.id, open + 1);
    return () => open > 0 || begun.get(song.id) !== mine;
  }

  // With two changes under way at once, each one's before and after also hold the other's. A call that
  // names its track keeps only what happened there.
  const own = (changes, track, shared) => (shared && typeof track === 'string' ? changes.filter((change) => change.path?.[0] !== 'tracks' || change.path[1] === track) : changes);

  const states = (before, after) => (before?.state && after?.state && before.state !== after.state ? { before: before.state, after: after.state } : {});

  async function remember(song, snapshot) {
    lastSong.set(song.id, snapshot.json);
    if (snapshot.state) lastState.set(song.id, snapshot.state);
    const notes = lastNotes.get(song.id) || new Map();
    for (const [id, value] of snapshot.notes) notes.set(id, value);
    lastNotes.set(song.id, notes);
  }

  async function refresh(song) {
    const snapshot = await capture(song, midiTracks);
    await remember(song, snapshot);
    return snapshot;
  }

  async function bodyOf(request, onRead = null) {
    const length = Number(request.headers['content-length'] || 0);
    if (request.method !== 'POST' || length > MAX_CAPTURE) return null;
    // Learn reads at most MAX_CAPTURE; Studio's handler still gets the whole body, the rest straight
    // from the stream, so a body Learn does not record works exactly as with Learn off.
    const source = request[Symbol.asyncIterator]();
    const chunks = [];
    let size = 0;
    let done = false;
    while (size <= MAX_CAPTURE) {
      const next = await source.next();
      if (next.done) {
        done = true;
        break;
      }
      size += next.value.length;
      chunks.push(next.value);
    }
    const buffer = Buffer.concat(chunks);
    request[Symbol.asyncIterator] = async function* replay() {
      if (onRead) await onRead().catch(() => {});
      yield buffer;
      while (!done) {
        const next = await source.next();
        if (next.done) return;
        yield next.value;
      }
    };
    if (size > MAX_CAPTURE) return null;
    try {
      const parsed = JSON.parse(buffer.toString('utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  // The finished event is recorded before the response is released, so a caller that has its answer can
  // already find its step. Reads are not held back.
  function tapResponse(response, settle) {
    const seen = { status: 200, body: null };
    const writeHead = response.writeHead.bind(response);
    const end = response.end.bind(response);
    response.writeHead = (status, ...rest) => {
      seen.status = status;
      const headers = rest.find((item) => item && typeof item === 'object') || {};
      seen.json = String(headers['content-type'] || '').startsWith('application/json');
      return writeHead(status, ...rest);
    };
    response.end = (chunk, ...rest) => {
      if (seen.json && chunk && chunk.length <= MAX_CAPTURE) {
        try {
          seen.body = JSON.parse(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
        } catch {
          seen.body = null;
        }
      }
      if (!settle) return end(chunk, ...rest);
      settle(null).finally(() => end(chunk, ...rest));
      return response;
    };
    return seen;
  }

  async function observe(request, response, actor, next) {
    const url = new URL(request.url ?? '/', 'http://learn.local');
    const path = url.pathname;
    if ((!enabled && !recording()) || !path.startsWith('/api/') || quiet(path)) return next();
    // A direct tool's change is already watched from the connector's own report, which carries it.
    if (request.headers['x-pawmusic-traced']) return next();
    const method = request.method ?? 'GET';
    if (actor !== 'agent') {
      if (method !== 'POST') return next();
      const body = await bodyOf(request);
      const song = songOf(body?.id);
      if (song) busy.set(song.id, (busy.get(song.id) || 0) + 1);
      try {
        return await next();
      } finally {
        if (song) {
          busy.set(song.id, busy.get(song.id) - 1);
          await refresh(song).catch(() => {});
        }
      }
    }
    const entry = actions.find((item) => item.path === path && item.method === method);
    const action = entry ? entry.name : 'unknown';
    let before = null;
    let snapshot = async () => {};
    const body = method === 'POST' ? await bodyOf(request, () => snapshot()) : null;
    const query = Object.fromEntries([...url.searchParams].filter(([key]) => key !== 'fresh'));
    const input = body || query;
    const readOnly = method === 'GET' || method === 'HEAD' || path === '/api/midi/review' || path === '/api/tools/try' || path === '/api/tools/suggest' || ((path === '/api/transport' || path === '/api/compare') && input.action === 'status');
    const song = songOf(input.id);
    const given = String(request.headers['x-pawmusic-trace'] || '');
    const txn = UUID.test(given) ? given : randomUUID();
    const intent = cleanIntent(decodeHeader(request.headers['x-pawmusic-intent']) || (path.startsWith('/api/tools/') && typeof body?.why === 'string' ? body.why : ''));
    const surface = ['mcp', 'cli'].includes(request.headers['x-pawmusic-surface']) ? request.headers['x-pawmusic-surface'] : 'connector';
    const title = cleanIntent(decodeHeader(request.headers['x-pawmusic-title']), 80);
    const base = { kind: 'action', txn, source: 'studio', surface, action, route: entry ? undefined : cleanText(method + ' ' + path, 80), method, readOnly, songId: song ? song.id : null, args: summarizeArgs(input, redact), intent: intent || null, ...(title ? { title } : {}) };
    const started = Date.now();
    const shared = song ? hold(song) : () => false;
    const trackIds = (json) => (NOTE_ACTIONS.has(action) && typeof input.track === 'string' ? [input.track] : WIDE_ACTIONS.has(action) ? midiTracks(json) : []);
    if (song && !readOnly) {
      snapshot = async () => {
        snapshot = async () => {};
        before = await capture(song, trackIds).catch(() => null);
      };
    }
    if (!readOnly) push({ ...base, phase: 'started' });
    else recorder?.looking({ ...base, phase: 'started' });
    let settled = null;
    const settle = (failure) => {
      settled ??= (async () => {
        try {
          const status = failure ? (failure instanceof HttpError ? failure.status : 500) : seen.status;
          const ok = !failure && status < 400;
          const errorBody = failure ? { code: failure instanceof HttpError ? failure.code : 'internal', message: failure instanceof HttpError ? failure.message : 'The studio hit an unexpected error.' } : seen.body?.error;
          const event = { ...base, phase: 'finished', status, ok, durationMs: Date.now() - started, concurrent: shared() };
          if (!ok && errorBody) event.error = { code: cleanText(String(errorBody.code || ''), 40), message: cleanText(redact(String(errorBody.message || '')), 200) };
          if (ok) event.result = pickResult(seen.body);
          if (song && before) {
            const after = await capture(song, (json) => [...new Set([...trackIds(json), ...before.notes.keys()])]).catch(() => null);
            if (after) {
              Object.assign(event, compare(before, after));
              event.changes = own(event.changes, input.track, shared());
              Object.assign(event, states(before, after));
              await remember(song, after);
            }
          }
          if (song && event.result?.journalSeq) tappedJournal.add(song.id + ':' + event.result.journalSeq);
          if (event.result?.job) jobTxn.set(event.result.job.id, txn);
          if (!ok && !event.error) event.error = { code: 'failed', message: '' };
          push(event);
        } catch (error) {
          logger?.warn('studio.learn.observe_failed', { code: error?.code || error?.name });
        } finally {
          if (song) busy.set(song.id, busy.get(song.id) - 1);
        }
      })();
      return settled;
    };
    const seen = tapResponse(response, readOnly ? null : settle);
    try {
      const result = await next();
      await settle(null);
      return result;
    } catch (error) {
      await settle(error);
      throw error;
    }
  }

  async function pollJournal(song) {
    const since = journalSeen.get(song.id) ?? 0;
    // The row before the first new one is read too, to tell whether that one changed anything.
    const rows = await readJournal(dataDir, song.id, Math.max(0, since - 1), 401);
    const entries = rows.filter((row) => row.seq > since);
    for (const entry of entries) {
      if ((busy.get(song.id) || 0) > 0) return;
      journalSeen.set(song.id, entry.seq);
      recorder?.seen(song, entry.seq);
      if (tappedJournal.delete(song.id + ':' + entry.seq)) continue;
      const at = Date.parse(entry.at);
      if (entry.actor === 'agent' && windows.some((item) => item.songId === song.id && at >= item.from && at <= (item.to ?? Infinity))) {
        await refresh(song);
        continue;
      }
      if (entry.actor !== 'agent') {
        await refresh(song);
        continue;
      }
      const beforeJson = lastSong.get(song.id) ?? null;
      const beforeState = lastState.get(song.id) ?? null;
      const beforeNotes = lastNotes.get(song.id) || new Map();
      const now = await refresh(song);
      if (changedNothing(rows, entry)) continue;
      const target = typeof entry.target === 'string' ? entry.target : '';
      const event = {
        kind: 'journal', source: 'journal', txn: 'journal:' + song.id + ':' + entry.seq, songId: song.id, journalSeq: entry.seq,
        journalKind: cleanText(entry.kind, 40), target: cleanText(target, 60), text: cleanText(redact(String(entry.text || '')), 200),
        entryAt: typeof entry.at === 'string' ? entry.at : null, ok: true, phase: 'finished',
      };
      if (beforeJson) {
        const touched = JOURNAL_NOTE_KINDS.has(entry.kind) && target ? [target] : [];
        Object.assign(event, compare({ json: beforeJson, notes: new Map(touched.map((id) => [id, beforeNotes.get(id) ?? null])) }, { json: now.json, notes: new Map(touched.map((id) => [id, now.notes.get(id) ?? null])) }));
      }
      Object.assign(event, states({ state: beforeState }, now));
      push(event);
    }
  }

  async function pollJobs() {
    let list;
    try {
      list = await listJobs(dataDir, 60);
    } catch {
      return;
    }
    for (const job of list) {
      if (!job.songId || !songOf(job.songId)) continue;
      const previous = jobSeen.get(job.id);
      if (previous === job.status) continue;
      jobSeen.set(job.id, job.status);
      const event = { kind: 'job', source: 'job', txn: jobTxn.get(job.id) || 'job:' + job.id, jobId: job.id, jobKind: cleanText(job.kind, 40), songId: job.songId, summary: cleanText(redact(String(job.summary || '')), 80), jobStatus: cleanText(job.status, 20), phase: job.status === 'running' ? 'started' : 'finished', ok: job.status === 'done' };
      if (job.error) event.error = { code: cleanText(String(job.error.code || ''), 40), message: cleanText(redact(String(job.error.message || '')), 200) };
      if (job.result && typeof job.result === 'object') event.result = { partial: Boolean(job.result.partial), tag: typeof job.result.tag === 'string' ? cleanText(job.result.tag, 60) : undefined };
      push(event);
    }
  }

  async function trace(body) {
    const txn = typeof body.txn === 'string' && UUID.test(body.txn) ? body.txn : null;
    const info = typeof body.tool === 'string' ? toolInfo(body.tool) : null;
    if (!txn || !info) throw new HttpError(400, 'invalid_value', 'Unknown trace.');
    const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {};
    const song = songOf(args.songId ?? (args.args && typeof args.args === 'object' ? args.args.id : undefined));
    const readOnly = info.readOnly(args);
    const base = { kind: 'action', txn, source: 'mcp', surface: 'mcp', tool: body.tool, action: info.action, readOnly, songId: song ? song.id : null, args: summarizeArgs(args, redact), intent: cleanIntent(body.intent) || null, nested: Boolean(info.nested) };
    const title = cleanIntent(body.title, 80);
    if (title) base.title = title;
    if (body.phase === 'started') {
      if (traces.has(txn)) return;
      // A connector that did not wait says when its call started.
      const at = Number.isFinite(body.at) ? Math.min(body.at, Date.now()) : Date.now();
      const entry = { song, started: at, before: null, base };
      traces.set(txn, entry);
      if (song && !readOnly && !info.nested) {
        entry.shared = hold(song);
        entry.track = args.track;
        entry.window = { songId: song.id, from: at - 50, to: null };
        windows.push(entry.window);
        entry.tracks = typeof args.track === 'string' && info.notes ? () => [args.track] : info.wide ? midiTracks : () => [];
        entry.before = await capture(song, entry.tracks, typeof body.before === 'string' ? body.before : null).catch(() => null);
      }
      if (!readOnly && !info.nested) push({ ...base, phase: 'started' });
      else if (readOnly && !info.nested) recorder?.looking({ ...base, phase: 'started' });
      return;
    }
    const entry = traces.get(txn);
    if (!entry) return;
    traces.delete(txn);
    const ok = body.ok === true;
    const event = { ...entry.base, phase: 'finished', ok, durationMs: Date.now() - entry.started };
    if (!ok) event.error = { code: cleanText(String(body.error?.code || ''), 40), message: cleanText(redact(String(body.error?.message || '')), 200) };
    if (typeof body.jobId === 'string' && /^[\w-]{1,64}$/.test(body.jobId)) {
      event.result = { job: { id: body.jobId } };
      jobTxn.set(body.jobId, txn);
    }
    if (entry.window) {
      entry.window.to = Date.now() + 50;
      busy.set(entry.song.id, busy.get(entry.song.id) - 1);
      if (entry.before) {
        const after = await capture(entry.song, (json) => [...new Set([...entry.tracks(json), ...entry.before.notes.keys()])]).catch(() => null);
        if (after) {
          Object.assign(event, compare(entry.before, after));
          event.changes = own(event.changes, entry.track, entry.shared());
          Object.assign(event, states(entry.before, after));
          await remember(entry.song, after);
        }
      }
    }
    while (windows.length && windows[0].to !== null && windows[0].to < Date.now() - WINDOW_MS) windows.shift();
    push(event);
  }

  // A connector that ended mid-call never reports the finish. Its hold on the song is let go after a while,
  // so the journal is read again.
  function release() {
    for (const [txn, entry] of traces) {
      if (Date.now() - entry.started < LOST_CALL_MS) continue;
      traces.delete(txn);
      if (!entry.window) continue;
      entry.window.to = Date.now();
      busy.set(entry.song.id, busy.get(entry.song.id) - 1);
    }
  }

  async function poll() {
    if (polling || (!enabled && !recording())) return;
    release();
    polling = (async () => {
      for (const song of songs()) {
        if (recording() && !lastSong.has(song.id)) await refresh(song).catch(() => {});
        // A journal that has not changed holds nothing new, so it is not read.
        const stamp = await journalStamp(dataDir, song.id);
        if (stamps.get(song.id) === stamp) continue;
        await pollJournal(song).catch(() => {});
        if (!(busy.get(song.id) > 0)) stamps.set(song.id, stamp);
      }
      await pollJobs();
    })();
    try {
      await polling;
    } finally {
      polling = null;
    }
  }

  async function setEnabled(on) {
    await ready;
    if (on === enabled) return;
    if (!on) {
      enabled = false;
      events.length = 0;
      dropped = 0;
      if (flag) await rm(flag, { force: true }).catch(() => {});
      if (recording()) return;
      clearInterval(timer);
      timer = null;
      lastSong.clear();
      lastNotes.clear();
      tappedJournal.clear();
      // An agent edit still running holds its song's journal back; it no longer will, so release it.
      for (const entry of traces.values()) if (entry.window) busy.set(entry.song.id, busy.get(entry.song.id) - 1);
      traces.clear();
      jobTxn.clear();
      windows.length = 0;
      return;
    }
    enabled = true;
    for (const song of songs()) {
      if (!recording()) await refresh(song).catch(() => {});
      const history = await readJournal(dataDir, song.id, 0, 400);
      if (!recording()) journalSeen.set(song.id, history.length ? history[history.length - 1].seq : 0);
      for (const entry of history.filter((row) => row.actor === 'agent').slice(-BACKFILL)) {
        push({ kind: 'journal', source: 'journal', backfill: true, phase: 'finished', ok: true, txn: 'journal:' + song.id + ':' + entry.seq, songId: song.id, journalSeq: entry.seq, journalKind: cleanText(entry.kind, 40), target: cleanText(String(entry.target || ''), 60), text: cleanText(redact(String(entry.text || '')), 200), entryAt: typeof entry.at === 'string' ? entry.at : null });
      }
    }
    if (!recording()) {
      try {
        for (const job of await listJobs(dataDir, 60)) jobSeen.set(job.id, job.status);
      } catch { /* no jobs yet */ }
    }
    if (flag) {
      await mkdir(join(dataDir, 'learn'), { recursive: true });
      await writeFile(flag, JSON.stringify({ session }), { mode: 0o600 });
    }
    if (timer) return;
    timer = setInterval(() => void poll(), pollMs);
    timer.unref?.();
  }

  // Starts recording for the follow view: from here on every agent change is captured with its values.
  // Changes made while Studio was closed come back from the journal, after what was last recorded.
  function startRecording() {
    starting ??= baseline();
    return starting;
  }

  async function baseline() {
    if (!recorder) return;
    await ready;
    for (const song of songs()) {
      if (closed) return;
      try {
        const known = await recorder.load(song);
        if (known.state) lastState.set(song.id, known.state);
        const history = await readJournal(dataDir, song.id, 0, 400);
        const last = history.length ? history[history.length - 1].seq : 0;
        const missed = history.filter((row) => row.actor === 'agent' && known.journalSeq !== null && row.seq > known.journalSeq && !changedNothing(history, row)).slice(-BACKFILL);
        journalSeen.set(song.id, last);
        const now = await refresh(song);
        const before = { json: known.json, notes: new Map(midiTracks(known.json).map((id) => [id, readMidiNotes(known.midi.get(known.json.tracks[id].source) ?? [])])) };
        for (const [index, entry] of missed.entries()) {
          const event = { kind: 'journal', source: 'journal', backfill: true, phase: 'finished', ok: true, txn: 'journal:' + song.id + ':' + entry.seq, songId: song.id, journalSeq: entry.seq, journalKind: cleanText(entry.kind, 40), target: cleanText(String(entry.target || ''), 60), text: cleanText(redact(String(entry.text || '')), 200), entryAt: typeof entry.at === 'string' ? entry.at : null };
          // What changed while Studio was closed is known only as a whole, so the last line carries it.
          if (index === missed.length - 1 && known.json) Object.assign(event, compare(before, now), states(known, now));
          recorder.event(event);
        }
        recorder.seen(song, last);
      } catch (error) {
        logger?.warn('studio.follow.start_failed', { code: error?.code || error?.name });
      }
    }
    try {
      for (const job of await listJobs(dataDir, 60)) jobSeen.set(job.id, job.status);
    } catch { /* no jobs yet */ }
    await recorder.ready?.();
    if (closed) return;
    if (recordFlag) {
      await mkdir(join(dataDir, 'follow'), { recursive: true });
      await writeFile(recordFlag, JSON.stringify({ session }), { mode: 0o600 });
    }
    if (!timer) {
      timer = setInterval(() => void poll(), pollMs);
      timer.unref?.();
    }
  }

  async function route({ method, path, url, request, response, json, readJson, actor }) {
    if (method === 'POST' && path === '/api/learn/trace') {
      if (actor !== 'agent') throw new HttpError(403, 'learn_agent_only', 'Only the connector reports traces.');
      const body = await readJson(request);
      if (enabled || recording()) await trace(body);
      json(response, { enabled });
      return true;
    }
    if (actor !== 'user') throw new HttpError(403, 'learn_user_only', 'Learn Mode is controlled from Studio.');
    if (method === 'GET' && path === '/api/learn/state') {
      json(response, { enabled, session, seq, dropped });
      return true;
    }
    if (method === 'POST' && path === '/api/learn/enable') {
      const body = await readJson(request);
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'invalid_value', 'enabled must be true or false.');
      await setEnabled(body.enabled);
      json(response, { enabled, session, seq, dropped });
      return true;
    }
    if (method === 'GET' && path === '/api/learn/events') {
      if (enabled) await poll();
      const since = Number(url.searchParams.get('since') || 0);
      const songId = url.searchParams.get('song');
      const matching = events.filter((event) => event.seq > since && (!songId || !event.songId || event.songId === songId));
      const list = matching.slice(0, 300);
      // A full page answers with the last delivered seq, so the next request continues after it.
      json(response, { enabled, session, seq: matching.length > list.length ? list[list.length - 1].seq : seq, more: matching.length > list.length, dropped, events: list });
      return true;
    }
    return false;
  }

  async function close() {
    closed = true;
    await starting?.catch(() => {});
    clearInterval(timer);
    timer = null;
    if (enabled && flag) await rm(flag, { force: true }).catch(() => {});
    enabled = false;
    // Another Studio on this data folder may have written the flag since. Removing it would stop its recording.
    if (recordFlag && recorder) {
      const flagged = await readFile(recordFlag, 'utf8').then(JSON.parse).catch(() => null);
      if (flagged?.session === session) await rm(recordFlag, { force: true }).catch(() => {});
    }
    await recorder?.close();
  }

  return { session, ready, observe, route, close, setEnabled, poll, startRecording, get enabled() { return enabled; } };
}
