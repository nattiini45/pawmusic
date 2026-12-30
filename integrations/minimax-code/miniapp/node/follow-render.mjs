// Renders kept states for the follow view's before and after, one at a time, in a process of its own at low
// priority, so no call an agent makes waits for it.
import { lstat, open, readFile, readdir, rm, stat, utimes } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { realpathSync, unlinkSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { followDir } from './follow.mjs';
import { HttpError } from './lib.mjs';
import { wavLayout } from '../client/stream.js';

const KEEP_FILES = 6;
const LIMIT_MS = 30 * 60 * 1000;
export const followAudio = (song, state) => join(followDir(song), 'audio', state + '.wav');
const unpack = promisify(gunzip);

async function layout(song, file) {
  const path = join(followDir(song), 'live', 'song', '.paw_cache', file);
  if (file !== basename(file) || !(await lstat(path)).isFile()) throw new HttpError(404, 'audio_missing', 'Track not found.');
  const handle = await open(path);
  try {
    const header = new Uint8Array(4096);
    const { bytesRead } = await handle.read(header);
    const result = wavLayout(header.buffer.slice(0, bytesRead));
    if (result.rate !== 48000) throw new HttpError(400, 'invalid_format', 'A track has another sample rate.');
    return [file, result];
  } finally {
    await handle.close();
  }
}

async function lowerPriority(helper, logger) {
  await helper.ensure();
  try {
    setPriority(helper.child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
  } catch (error) {
    logger?.warn('studio.follow.priority_unchanged', { code: error.code });
  }
}

function livePrints(worker, args, logger) {
  const allowed = new Map();
  const session = `playing-${process.pid}-${randomUUID()}.json`;
  const songs = new Set();
  let queue = Promise.resolve();
  let running;
  let helper;
  let config;
  let idle;
  let closed = false;

  function release() {
    clearTimeout(idle);
    helper?.dispose();
    helper = null;
  }

  async function prepare(job) {
    if (closed || job.response?.destroyed) return;
    clearTimeout(idle);
    const { song, before, after } = job;
    const input = args(song);
    const next = JSON.stringify([input.engine, helper?.config().plugins]);
    if (helper && config !== next) release();
    helper ??= worker();
    config = JSON.stringify([input.engine, helper.config().plugins]);
    running = job;
    try {
      await lowerPriority(helper, logger);
      if (!helper) return;
      if (!job.response) return await helper.request('follow_ready', input);
      const prefix = song.dir + '\n';
      const pinned = [...allowed.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
      songs.add(song.dir);
      const result = await helper.request('follow_live', { ...input, before, after, seconds: job.seconds, session, pinned }, LIMIT_MS);
      const tracks = new Set([...Object.values(result.before.tracks), ...Object.values(result.after.tracks)]);
      result.layouts = Object.fromEntries(await Promise.all([...tracks].map((file) => layout(song, file))));
      for (const side of [result.before, result.after]) {
        const files = [...Object.values(side.tracks), ...Object.values(side.sounds)];
        for (const file of files) {
          const key = song.dir + '\n' + file;
          allowed.delete(key);
          allowed.set(key, true);
        }
        if (side.levels && /^[a-f0-9]{32}$/.test(side.levels)) {
          const path = join(song.dir, '.paw_cache', 'levels', side.levels + '.json.gz');
          side.levels = await readFile(path).then(unpack).then((bytes) => JSON.parse(bytes.toString())).catch(() => null);
        }
      }
      while (allowed.size > 2048) allowed.delete(allowed.keys().next().value);
      return result;
    } finally {
      running = null;
      if (helper) idle = setTimeout(release, 120000).unref();
    }
  }

  return {
    async warm() {
      const settings = worker().config();
      for (const song of settings.songs || []) {
        if (closed || helper) return;
        if (await stat(join(followDir(song), 'history.jsonl')).catch(() => null)) {
          queue = queue.then(() => prepare({ song })).catch(() => {});
          return;
        }
      }
    },
    active(song) {
      if (closed || running) return;
      if (helper) idle?.refresh();
      else queue = queue.then(() => prepare({ song })).catch(() => {});
    },
    pair(song, before, after, seconds, response) {
      const job = { song, before, after, seconds, response };
      let abort;
      const stop = () => { abort = setTimeout(() => { if (running === job) release(); }, 750).unref(); };
      response.once('close', stop);
      const result = queue.then(() => prepare(job)).finally(() => {
        clearTimeout(abort);
        response.off('close', stop);
      });
      queue = result.catch(() => {});
      return result;
    },
    async stem(song, file) {
      if (file && file === basename(file) && allowed.has(song.dir + '\n' + file)) {
        const path = join(followDir(song), 'live', 'song', '.paw_cache', file);
        if ((await lstat(path).catch(() => null))?.isFile()) return path;
      }
      throw new HttpError(404, 'audio_missing', 'That comparison is no longer kept.');
    },
    dispose() {
      closed = true;
      release();
      for (const dir of songs) {
        try {
          const folder = join(realpathSync(dir), '.pawmusic', 'follow', 'live');
          if (realpathSync(folder) === folder) unlinkSync(join(folder, session));
        } catch (error) {
          if (error.code !== 'ENOENT') logger?.warn('studio.follow.release_failed', { code: error.code });
        }
      }
      songs.clear();
    },
  };
}

export function followRenders({ worker, args, logger = null }) {
  const live = livePrints(worker, args, logger);
  const jobs = new Map();
  let queue = Promise.resolve();
  let current = null;
  let closed = false;

  async function prune(song, keep) {
    const folder = join(followDir(song), 'audio');
    const files = [];
    for (const name of await readdir(folder).catch(() => [])) {
      const info = await stat(join(folder, name)).catch(() => null);
      if (info) files.push({ name, at: info.mtimeMs });
    }
    files.sort((a, b) => b.at - a.at);
    for (const file of files.slice(KEEP_FILES)) if (file.name !== keep + '.wav') await rm(join(folder, file.name), { force: true });
  }

  async function render(key, song, state) {
    if (closed) return;
    current = worker();
    try {
      await lowerPriority(current, logger);
      await current.request('follow_render', { ...args(song), state }, LIMIT_MS);
      jobs.delete(key);
      await prune(song, state);
    } catch (error) {
      logger?.warn('studio.follow.render_failed', { code: error.code });
      jobs.set(key, { status: 'failed', message: String(error.message || 'The render failed.').slice(0, 300) });
    } finally {
      current.dispose();
      current = null;
    }
  }

  return {
    live,
    // Answers at once: ready, preparing (and starts it), or why it could not be made. A failure is told
    // once; asking again tries again.
    async status(song, state) {
      const key = song.id + ':' + state;
      const job = jobs.get(key);
      if (job?.status === 'preparing') return job;
      if (job) {
        jobs.delete(key);
        return job;
      }
      const file = followAudio(song, state);
      if (await stat(file).catch(() => null)) {
        const now = new Date();
        await utimes(file, now, now).catch(() => {});
        return { status: 'ready' };
      }
      if (jobs.get(key)) return jobs.get(key);
      const made = { status: 'preparing' };
      jobs.set(key, made);
      queue = queue.then(() => render(key, song, state)).catch(() => {});
      return made;
    },
    dispose() {
      closed = true;
      live.dispose();
      current?.dispose();
    },
  };
}
