// What the follow view shows: the agent's changes kept beside each song with the state before and after,
// what the agent is doing now, and the question it has open. Everything stays in the song's .pawmusic
// folder on this computer. A failed write is dropped in silence and never holds up the call it records.
// Nothing here is removed again: the song's storage cleanup does that, after he has confirmed it.
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { appendFile, chmod, copyFile, mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { cleanIntent } from '../client/learn-steps.mjs';
import { readMidiNotes } from './learn-diff.mjs';

export const KEEP_EVENTS = 600;
// Only this much of the newest history is read when a song is opened; the file keeps all of it.
const LOAD_BYTES = 6 * 1024 * 1024;
const MAX_LINE = 96 * 1024;
const STALE_MS = 10 * 60 * 1000;
const SAY_MS = 3 * 60 * 1000;
const STATE_ID = /^[0-9a-f]{32}$/;
const STATE_BLOB = /^[0-9a-f]{64}$/;
const sha = (data) => createHash('sha256').update(data).digest('hex');

export const followDir = (song) => join(song.dir, '.pawmusic', 'follow');

async function writeOnce(path, data) {
  try {
    await writeFile(path, data, { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // Dated again, so a cleanup sees that a new state is about to name it.
    await touch(path);
  }
}

async function replace(path, data) {
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, data);
  await rename(temp, path);
}

function inside(root, relative) {
  const base = resolve(root);
  const file = resolve(base, relative);
  return file.startsWith(base + sep) ? file : null;
}

// Keeps one audio file the song reads. It is copied, never linked: another program may write into the original.
// `last` is what the file was when it was last kept, so an unchanged one is not read again.
async function keepAudio(blobs, file, last) {
  const info = await stat(file, { bigint: true });
  const mark = [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
  const now = new Date();
  // Dating a kept copy also shows that it is still there, and keeps a cleanup off it until a state names it.
  if (last?.mark === mark && STATE_BLOB.test(last.hash) && await utimes(join(blobs, last.hash), now, now).then(() => true, () => false)) return last;
  const temp = join(blobs, randomUUID() + '.tmp');
  try {
    await copyFile(file, temp, constants.COPYFILE_FICLONE);
    await chmod(temp, 0o600);
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(temp)) digest.update(chunk);
    const hash = digest.digest('hex');
    const blob = join(blobs, hash);
    // A copy already there may be open in a render, which some systems do not let a rename replace.
    await rename(temp, blob).catch((error) => stat(blob).catch(() => { throw error; }));
    await utimes(blob, now, now);
    return { mark, hash };
  } finally {
    await rm(temp, { force: true });
  }
}

// Keeps the song file, the note files and the audio it reads as they are now, each once under its own hash.
// Returns the id of the list that names them, with what was read, so the caller does not read it a second time.
export async function keepState(song) {
  const bytes = await readFile(join(song.dir, 'song.json'));
  const json = JSON.parse(bytes.toString('utf8'));
  const dir = followDir(song);
  await mkdir(join(dir, 'blobs'), { recursive: true });
  await mkdir(join(dir, 'states'), { recursive: true });
  const songSha = sha(bytes);
  // Read and written together: an agent's call waits for this before its change.
  const sources = Object.keys(json.tracks || {}).sort().map((id) => json.tracks[id]).filter((track) => track?.kind === 'midi' && typeof track.source === 'string').map((track) => track.source);
  const files = await Promise.all(sources.map((source) => (inside(song.dir, source) ? readFile(inside(song.dir, source)).catch(() => null) : null)));
  const midi = {};
  const held = new Map();
  for (const [index, data] of files.entries()) {
    if (!data || data.length > 8 * 1024 * 1024) continue;
    midi[sources[index]] = sha(data);
    held.set(sources[index], data);
  }
  await Promise.all([writeOnce(join(dir, 'blobs', songSha), bytes), ...[...held].map(([source, data]) => writeOnce(join(dir, 'blobs', midi[source]), data))]);
  const read = Object.values(json.tracks || {}).filter((track) => track?.kind !== 'midi').flatMap((track) => [track?.source, ...(track?.clips || []).map((clip) => clip?.source)]).filter((path) => typeof path === 'string' && !isAbsolute(path));
  // The reference may be named in full; one outside the song folder is not part of the song's history.
  const reference = json.master?.reference?.path;
  const sounds = [...new Set([...read, ...(typeof reference === 'string' && reference ? [reference] : [])])].sort();
  // Kept beside the song, so a connector that answers one command and ends does not read them all again.
  const index = join(dir, 'audio.json');
  const last = sounds.length ? await readFile(index, 'utf8').then(JSON.parse).catch(() => ({})) : {};
  const next = {};
  const audio = {};
  for (const source of sounds) {
    const file = inside(song.dir, source);
    const kept = file ? await keepAudio(join(dir, 'blobs'), file, last?.[source]).catch(() => null) : null;
    if (!kept) continue;
    next[source] = kept;
    audio[source] = kept.hash;
  }
  if (sounds.length && JSON.stringify(next) !== JSON.stringify(last)) await replace(index, JSON.stringify(next)).catch(() => {});
  const manifest = JSON.stringify({ song: songSha, midi, ...(Object.keys(audio).length ? { audio } : {}) });
  const id = sha(manifest).slice(0, 32);
  await writeOnce(join(dir, 'states', id + '.json'), manifest);
  return { id, json, midi: held };
}

export async function readState(song, id) {
  if (!STATE_ID.test(String(id))) return null;
  try {
    const dir = followDir(song);
    const manifest = JSON.parse(await readFile(join(dir, 'states', id + '.json'), 'utf8'));
    return { ...manifest, json: JSON.parse(await readFile(join(dir, 'blobs', manifest.song), 'utf8')) };
  } catch {
    return null;
  }
}

// A kept state with its note files, as keepState returns it.
async function heldState(song, id) {
  const kept = await readState(song, id);
  if (!kept) return null;
  const midi = new Map();
  for (const [source, hash] of Object.entries(kept.midi || {})) {
    const data = await readFile(join(followDir(song), 'blobs', hash)).catch(() => null);
    if (data) midi.set(source, data);
  }
  return { id, json: kept.json, midi };
}

// A gain lane's points as [bar, dB], whichever way the song file wrote them.
function lanePoints(lane) {
  const points = Array.isArray(lane) ? lane : lane?.points;
  if (!Array.isArray(points)) return null;
  const out = points.slice(0, 512).map((point) => (Array.isArray(point) ? [Number(point[0]), Number(point[1])] : [Number(point?.bar), Number(point?.value)])).filter((point) => point.every(Number.isFinite));
  return out.length ? out : null;
}

// A kept state as the view draws it: each track's level, and the notes of the MIDI tracks.
export async function statePicture(song, id) {
  const state = await readState(song, id);
  if (!state) return null;
  const tracks = {};
  for (const [name, track] of Object.entries(state.json.tracks || {})) {
    const hash = track?.kind === 'midi' ? state.midi?.[track.source] : null;
    const data = hash ? await readFile(join(followDir(song), 'blobs', hash)).catch(() => null) : null;
    const notes = data ? readMidiNotes(data) : null;
    tracks[name] = { kind: track?.kind || null, gain_db: Number(track?.gain_db) || 0, pan: Number(track?.pan) || 0, mute: Boolean(track?.mute), lane: lanePoints(track?.automation?.gain_db), fx: (Array.isArray(track?.fx) ? track.fx : []).filter((stage) => String(stage?.fx).startsWith('paw:')).slice(0, 16), notes: notes ? notes.slice(0, 6000).map((note) => [note.beat, note.dur, note.pitch]) : null };
  }
  return { id, tracks };
}

export function followRecorder({ songs, logger = null, now = () => Date.now() }) {
  const session = randomUUID();
  const books = new Map();
  const running = new Map();
  // States being written right now, so that closing can wait for them.
  const keeping = new Set();
  let closed = false;
  const songOf = (id) => songs().find((song) => song.id === id);

  function book(song) {
    let item = books.get(song.id);
    if (item && item.dir === followDir(song)) return item;
    item = { song, dir: followDir(song), events: [], seq: 0, journalSeq: null, state: null, question: null, say: null, queue: Promise.resolve(), loaded: null };
    books.set(song.id, item);
    item.loaded = read(item);
    item.queue = item.loaded;
    return item;
  }

  async function read(item) {
    try {
      const meta = JSON.parse(await readFile(join(item.dir, 'meta.json'), 'utf8'));
      if (Number.isInteger(meta.journalSeq)) item.journalSeq = Math.max(item.journalSeq ?? 0, meta.journalSeq);
      if (STATE_ID.test(String(meta.state)) && !item.state) item.state = meta.state;
    } catch { /* nothing recorded yet */ }
    let text = '';
    try {
      const path = join(item.dir, 'history.jsonl');
      const chunks = [];
      for await (const chunk of createReadStream(path, { start: Math.max(0, (await stat(path)).size - LOAD_BYTES) })) chunks.push(chunk);
      text = Buffer.concat(chunks).toString('utf8');
    } catch { /* nothing recorded yet */ }
    const kept = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        if (Number.isInteger(event.seq)) kept.push(event);
      } catch { /* a line cut off by a crash */ }
    }
    // Events recorded while the file was being read come after the ones on disk.
    const fresh = item.events;
    item.events = kept.slice(-KEEP_EVENTS);
    item.seq = item.events.at(-1)?.seq ?? 0;
    for (const event of fresh) item.events.push({ ...event, seq: (item.seq += 1) });
    const asked = [...item.events].reverse().find((event) => event.kind === 'ask' || event.kind === 'answer' || changesSong(event));
    item.question ??= asked?.kind === 'ask' ? asked.question : null;
    if (text && !text.endsWith('\n')) await appendFile(join(item.dir, 'history.jsonl'), '\n').catch(() => {});
  }

  function later(item, task) {
    if (closed) return item.queue;
    item.queue = item.queue.then(task).catch((error) => logger?.warn('studio.follow.write_failed', { code: error?.code || error?.name }));
    return item.queue;
  }

  const saveMeta = (item) => later(item, async () => {
    await mkdir(item.dir, { recursive: true });
    await replace(join(item.dir, 'meta.json'), JSON.stringify({ journalSeq: item.journalSeq, state: item.state }));
  });

  function add(item, event) {
    const stored = { ...event, seq: (item.seq += 1) };
    delete stored.route;
    item.events.push(stored);
    if (item.events.length > KEEP_EVENTS) item.events.splice(0, item.events.length - KEEP_EVENTS);
    let line = JSON.stringify(stored);
    if (line.length > MAX_LINE) line = JSON.stringify({ ...stored, notes: {}, changes: [], truncated: true });
    later(item, async () => {
      await mkdir(item.dir, { recursive: true });
      await appendFile(join(item.dir, 'history.jsonl'), line + '\n');
    });
    return stored;
  }

  const changesSong = (event) => event.kind !== 'say' && event.kind !== 'ask' && event.kind !== 'answer' && event.phase === 'finished' && !event.readOnly
    && Boolean(event.kind === 'journal' || event.changes?.length || Object.keys(event.notes || {}).length);

  function prune() {
    for (const [txn, event] of running) if (now() - Date.parse(event.at) > STALE_MS) running.delete(txn);
  }

  return {
    session,
    async load(song) {
      const item = book(song);
      await item.loaded;
      const known = item.state ? await heldState(song, item.state) : null;
      return { state: known ? item.state : null, journalSeq: item.journalSeq, json: known?.json ?? null, midi: known?.midi ?? new Map() };
    },
    // The state a connector kept before its change.
    async adopt(song, id) {
      if (closed) return null;
      await book(song).loaded;
      return heldState(song, id);
    },
    async ready() {
      await Promise.all(keeping);
      await Promise.all([...books.values()].map((item) => item.queue));
    },
    // Nothing is written into a song's folder once Studio has closed: it may then be moved or removed.
    async close() {
      closed = true;
      await this.ready();
    },
    async state(song) {
      if (closed) return null;
      const writing = keepState(song);
      const settled = writing.then(() => {}, () => {});
      keeping.add(settled);
      void settled.then(() => keeping.delete(settled));
      try {
        const kept = await writing;
        const item = book(song);
        await item.loaded;
        item.state = kept.id;
        saveMeta(item);
        return kept;
      } catch (error) {
        logger?.warn('studio.follow.state_failed', { code: error?.code || error?.name });
        return null;
      }
    },
    seen(song, journalSeq) {
      const item = book(song);
      if (item.journalSeq !== null && journalSeq <= item.journalSeq) return;
      item.journalSeq = journalSeq;
      saveMeta(item);
    },
    // Reading and measuring change nothing, so they show only while they run.
    looking(event) {
      if (event.txn && event.songId) running.set(event.txn, { ...event, at: event.at || new Date(now()).toISOString() });
    },
    event(event) {
      const song = songOf(event.songId);
      if (event.txn && event.phase !== 'started' && event.kind === 'action') running.delete(event.txn);
      if (!song) return;
      const at = event.at || new Date(now()).toISOString();
      if (event.kind === 'action' && event.phase === 'started') {
        if (event.txn) running.set(event.txn, { ...event, at });
        return;
      }
      if (event.readOnly) return;
      const item = book(song);
      const stored = add(item, { ...event, at });
      if (changesSong(stored)) item.question = null;
    },
    say(song, { doing, why, tracks, bars }) {
      const item = book(song);
      const at = new Date(now()).toISOString();
      item.say = { doing, why: why || null, tracks: tracks || [], bars: bars || null, at };
      add(item, { kind: 'say', songId: song.id, txn: 'say:' + randomUUID(), at, phase: 'finished', ...item.say });
      return item.say;
    },
    ask(song, { question, choices }) {
      const item = book(song);
      const at = new Date(now()).toISOString();
      item.question = { id: randomUUID(), text: question, choices, at };
      add(item, { kind: 'ask', songId: song.id, txn: 'ask:' + item.question.id, at, phase: 'finished', question: item.question });
      return item.question;
    },
    answer(song, answered) {
      const item = book(song);
      if (!item.question) return false;
      add(item, { kind: 'answer', songId: song.id, txn: 'ask:' + item.question.id, at: new Date(now()).toISOString(), phase: 'finished', question: item.question, answered });
      item.question = null;
      return true;
    },
    async page(song, since = 0, limit = 200) {
      const item = book(song);
      await item.loaded;
      prune();
      const later = item.events.filter((event) => event.seq > since);
      const events = since ? later.slice(0, limit) : later.slice(-limit);
      const doing = [...running.values()].filter((event) => event.songId === song.id);
      const recent = item.say && (now() - Date.parse(item.say.at) < SAY_MS || doing.length) ? item.say : null;
      return { session, seq: events.length ? events.at(-1).seq : item.seq, more: since ? later.length > events.length : false, events, doing, say: recent, question: item.question, state: item.state };
    },
  };
}

// The two calls an agent makes to tell the person something, checked and cleaned before they are kept.
export function followInput(path, body) {
  const bad = (message) => Object.assign(new Error(message), { code: 'invalid_value', status: 400 });
  const words = (value, max, what) => {
    const out = cleanIntent(typeof value === 'string' ? value : '', max);
    if (!out) throw bad(what + ' is required (up to ' + max + ' characters).');
    return out;
  };
  const tracks = (value) => (Array.isArray(value) ? value.slice(0, 16).map((item) => cleanIntent(String(item), 60)).filter(Boolean) : []);
  const bars = (value) => {
    const range = Array.isArray(value) ? value : value === undefined || value === null ? null : [value, value];
    if (!range) return null;
    if (range.length !== 2 || !range.every((bar) => Number.isInteger(bar) && bar >= 1 && bar <= 100000) || range[1] < range[0]) throw bad('bars is a bar number or [first, last], counted from 1.');
    return range;
  };
  if (path === '/api/follow/say') return { doing: words(body.doing, 200, 'doing'), why: cleanIntent(body.why || '', 280), tracks: tracks(body.tracks), bars: bars(body.bars) };
  if (body.answered !== undefined) return { answered: words(body.answered, 120, 'answered') };
  const choices = Array.isArray(body.choices) ? body.choices : [];
  if (choices.length < 2 || choices.length > 4) throw bad('choices is a list of two to four answers.');
  return { question: words(body.question, 200, 'question'), choices: choices.map((item) => words(item, 60, 'Each choice')) };
}

export async function touch(path) {
  const time = new Date();
  await utimes(path, time, time).catch(() => {});
}
