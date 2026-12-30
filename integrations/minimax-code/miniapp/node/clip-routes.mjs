// Clip editing: reading a recording's clips and notes, one write per call, and the
// audio Live lays its edited clips from.
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { HttpError, journalEdit, journalTicket } from './lib.mjs';

// The only files served from a song's clip cache.
const PART = /^(part|listen)_[0-9a-f]{24}\.wav$/;

// A sound file the page was given, dropped or picked, can be this large, and reading it in can take this long.
const MAX_SOUND = 1024 ** 3;
const SOUND_MS = 600000;

// The file's own name, safe as one file name anywhere; the recording is named after it.
function soundName(value) {
  const name = String(value ?? '').replace(/[^\p{L}\p{N} ._()-]+/gu, '_').replace(/^[.\s-]+/, '').slice(-80) || 'recording';
  return /^(con|prn|aux|nul|com\d|lpt\d)\s*(\.|$)/i.test(name) ? 'recording-' + name : name;
}

async function receive(request, path) {
  const file = await open(path, 'wx');
  let size = 0;
  try {
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_SOUND) throw new HttpError(413, 'too_large', 'That file is larger than 1 GB.');
      await file.writeFile(chunk);
    }
  } finally {
    await file.close();
  }
  if (!size) throw new HttpError(400, 'invalid_value', 'That file is empty.');
}

// Repairs and long stretches are printed in a helper of their own, so nothing else
// waits for them. One print of a kind per track runs at a time; whoever asks meanwhile
// gets the next one, which reads the clips as they are by then. Only Live waits for
// long stretches (`long`): nothing else needs them printed.
const prints = new Map();
// Excerpts that had to be printed first, by what was asked.
const excerpts = new Map();

function printRepairs(helper, args, long = false) {
  const ref = args.track + (long ? '+long' : '');
  const key = args.song + '|' + ref;
  const held = prints.get(key) ?? {};
  prints.set(key, held);
  const start = () => {
    held.running = (async () => {
      const { clips } = await helper.request('clip_unprinted', { ...args, long });
      if (clips.length) await helper.request('clip_print', { ...args, long, ref });
    })().finally(() => {
      held.running = null;
    });
    return held.running;
  };
  if (!held.running) return start();
  held.next ??= held.running.catch(() => {}).then(() => {
    held.next = null;
    return start();
  });
  return held.next;
}

async function listen(helper, args) {
  const quick = await helper.request('clip_listen', { ...args, later: true });
  if (!quick.pending) return quick;
  const key = JSON.stringify(args);
  if (!excerpts.has(key)) excerpts.set(key, helper.request('clip_listen_print', { ...args, ref: key }).finally(() => excerpts.delete(key)));
  return excerpts.get(key);
}

export async function clipRoutes({ method, path, url, request, response, helper, player, config, dataDir, songById, readJson, json, invalidate, journal, safeText }) {
  const call = (song, track) => ({ engine: config.engine, song: song.dir, track });
  if (method === 'GET' && path === '/api/clip') {
    const song = songById(url.searchParams.get('id') ?? '');
    const track = safeText(url.searchParams.get('track'), 'track name');
    const notes = url.searchParams.get('notes') ?? '';
    if (notes) await printRepairs(helper, call(song, track));
    // While the person looks, the player hears the long clips, so the first change to one is quick.
    player().request('clip_warm', call(song, track)).catch(() => {});
    json(response, await helper.request('clip_read', { ...call(song, track), notes }));
    return true;
  }
  if (method === 'GET' && path === '/api/clip/parts') {
    const song = songById(url.searchParams.get('id') ?? '');
    const track = safeText(url.searchParams.get('track'), 'track name');
    // A repair still to be printed is left out and named, unless the reader waits for it.
    const wait = Boolean(url.searchParams.get('wait'));
    if (wait) await printRepairs(helper, call(song, track), true);
    // What Live lays while it plays comes from a helper of its own, which nothing else holds up.
    const source = wait ? helper : player();
    json(response, await source.request('clip_parts', { ...call(song, track), later: !wait, at: url.searchParams.get('at') ?? '' }));
    return true;
  }
  if (method === 'GET' && path === '/api/clip/repairs') {
    json(response, await helper.request('clip_repairs', { engine: config.engine }));
    return true;
  }
  if (method === 'GET' && path === '/api/clip/problems') {
    const song = songById(url.searchParams.get('id') ?? '');
    const track = safeText(url.searchParams.get('track'), 'track name');
    const args = { ...call(song, track), clip: url.searchParams.get('clip') ?? '', tools: url.searchParams.get('tools') ?? '' };
    await printRepairs(helper, call(song, track));
    json(response, await helper.request('clip_problems', args));
    return true;
  }
  if (method === 'GET' && path === '/api/clip/listen') {
    const song = songById(url.searchParams.get('id') ?? '');
    const track = safeText(url.searchParams.get('track'), 'track name');
    const args = call(song, track);
    for (const key of ['clip', 'hear', 'step', 'add', 'from', 'to']) args[key] = url.searchParams.get(key) ?? '';
    if (args.add.length > 4000) throw new HttpError(400, 'invalid_value', 'add is one repair step.');
    json(response, await listen(helper, args));
    return true;
  }
  if ((method === 'GET' || method === 'HEAD') && path === '/api/clip/audio') {
    const song = songById(url.searchParams.get('id') ?? '');
    const file = url.searchParams.get('file') ?? '';
    if (!PART.test(file)) throw new HttpError(400, 'invalid_name', 'Invalid clip audio name.');
    const full = join(song.dir, '.paw_cache', 'clips', file);
    const info = await stat(full).catch(() => null);
    if (!info || !info.isFile()) throw new HttpError(404, 'not_found', 'That clip audio is gone; read the clips again.');
    response.writeHead(200, { 'content-type': 'audio/wav', 'content-length': info.size, 'cache-control': 'private, max-age=31536000, immutable' });
    if (method === 'HEAD') response.end();
    else createReadStream(full).pipe(response);
    return true;
  }
  // One write, one Undo step, whoever asks.
  const write = async (song, track, ops, base, why, ms) => {
    const ticket = journalTicket(dataDir, song.id);
    const { result, entry } = await journalEdit(ticket, async () => {
      const result = await helper.request('clip_edit', { ...call(song, track), ops, base, journal: ticket }, ms);
      invalidate();
      const steps = [...new Set(ops.map((op) => String(op && op.op)))];
      return { result, entry: await journal(song, 'clip_edit', track, result.before, { clips: result.clips, steps, ...(why ? { why } : {}) }, undefined, ticket) };
    });
    return { clips: result.clips, base: result.base, journal: entry };
  };
  const reason = (body) => (body.why === undefined || body.why === null ? undefined : String(body.why).slice(0, 300));
  if (method === 'POST' && path === '/api/clip/edit') {
    const body = await readJson(request);
    const song = songById(body.id);
    const track = safeText(body.track, 'track name');
    if (!Array.isArray(body.ops) || !body.ops.length || body.ops.length > 200) throw new HttpError(400, 'invalid_value', 'ops is a list of 1 to 200 steps.');
    json(response, await write(song, track, body.ops, body.base, reason(body)));
    return true;
  }
  // The page has a file's bytes and no path, so they are kept aside while the file is copied into the
  // song: as a new clip of `track` at `bar`, or without a track as a recording track of its own.
  if (method === 'POST' && path === '/api/clip/file') {
    const song = songById(url.searchParams.get('id') ?? '');
    const track = url.searchParams.get('track') ?? '';
    if (track) safeText(track, 'track name');
    const bar = Number(url.searchParams.get('bar') ?? 0);
    if (!Number.isFinite(bar) || bar < 0) throw new HttpError(400, 'invalid_value', 'bar counts bars from the start of the song.');
    const name = soundName(url.searchParams.get('name'));
    const dir = await mkdtemp(join(dataDir, 'incoming-'));
    try {
      const file = join(dir, name);
      await receive(request, file);
      if (track) {
        json(response, { track, ...await write(song, track, [{ op: 'add', file, start_bar: bar }], undefined, 'Added ' + name, SOUND_MS) });
        return true;
      }
      const ticket = journalTicket(dataDir, song.id);
      const { result, entry } = await journalEdit(ticket, async () => {
        const result = await helper.request('track_add', { engine: config.engine, song: song.dir, file, journal: ticket }, SOUND_MS);
        invalidate();
        return { result, entry: await journal(song, 'track_add', result.track.id, null, { recording: name }, undefined, ticket) };
      });
      json(response, { track: result.track.id, journal: entry });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    return true;
  }
  if (method === 'GET' && path === '/api/clip/words') {
    json(response, await helper.request('clip_words_status', { engine: config.engine }));
    return true;
  }
  if (method === 'POST' && path === '/api/clip/words/download') {
    const body = await readJson(request);
    json(response, await helper.request('clip_words_download', { engine: config.engine, model: String(body.model ?? ''), confirm_bytes: Number(body.confirm_bytes) }));
    return true;
  }
  if (method === 'POST' && path === '/api/clip/words') {
    const body = await readJson(request);
    const song = songById(body.id);
    const track = safeText(body.track, 'track name');
    const lyrics = String(body.lyrics ?? '').slice(0, 20000);
    const found = await helper.request('clip_words_find', { ...call(song, track), clip: String(body.clip ?? ''), language: String(body.language ?? ''), model: String(body.model ?? ''), lyrics });
    const saved = await write(song, track, [{ op: 'words', clip: found.clip, words: found.words }], undefined, reason(body));
    json(response, { ...saved, clip: found.clip, ...(found.by ? { by: found.by } : {}) });
    return true;
  }
  return false;
}
