// The one place that starts, lists, replaces and cancels jobs. A job is a detached process and a record
// on disk; Studio, every connector and the command line work on the same records, so nothing about a
// job is held in one process only. How many renders work at once is the job processes' own business
// (job_slots.py), for the same reason.
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { HttpError, alive, author, interpreterFor } from './lib.mjs';

// A running job touches <id>.beat every two seconds. A process number alone is not the job: after a
// crash or a restart the system gives it to another program.
const BEAT_FRESH_MS = 30000;
const BEAT_STALE_MS = 60000;
// A PC that slept shows an old beat for a moment, so a stale one is looked at twice before it counts.
const BEAT_SECOND_LOOK_MS = 10000;
// Jobs that other code in this process started, whose end it is told of.
const children = new Map();

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

// Replaced in one step, so a reader never finds half a record and takes the job for gone. Windows can
// refuse the rename while another process has the file open, so it is tried again.
async function writeJob(path, job) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  await writeFile(tmp, JSON.stringify(job, null, 2) + '\n', 'utf8');
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(tmp, path);
      return;
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 5 * attempt));
    }
  }
}

const beatOf = async (dir, job) => (await stat(join(dir, job.id + '.beat')).catch(() => null))?.mtimeMs;
const beforeBoot = (job) => job.startedAt < Date.now() - uptime() * 1000 - 60000;

// Whether the job's process has ended, without having said how.
async function gone(dir, job) {
  if (beforeBoot(job) || !alive(job.pid)) return true;
  const beat = await beatOf(dir, job);
  if (beat === undefined || Date.now() - beat < BEAT_STALE_MS) return false;
  if (!job.staleSince || beat > job.staleSince) {
    await writeJob(join(dir, job.id + '.json'), { ...job, staleSince: Date.now() });
    return false;
  }
  return Date.now() - job.staleSince >= BEAT_SECOND_LOOK_MS;
}

async function settleJob(dir, job) {
  if (job.status !== 'running') return job;
  const resultPath = join(dir, job.id + '.result.json');
  // What the job wrote counts, whatever has its process number now.
  let result = await readJson(resultPath);
  if (!result) {
    if (!(await gone(dir, job))) return job;
    // It may have written and ended between the two reads.
    result = await readJson(resultPath);
  }
  const path = join(dir, job.id + '.json');
  const now = await readJson(path);
  if (now && now.status !== 'running') return now;
  const next = { ...job };
  delete next.staleSince;
  if (result && result.ok) {
    next.status = 'done';
    next.result = result.data;
  } else if (result) {
    next.status = 'failed';
    next.error = result.error ?? { code: 'job_failed', message: 'The job failed.' };
  } else {
    next.status = 'lost';
    next.error = { code: 'job_lost', message: 'The job process ended without a result.' };
  }
  next.finishedAt = Date.now();
  await writeJob(path, next);
  await rm(join(dir, job.id + '.beat'), { force: true }).catch(() => {});
  return next;
}

const run = (command, args) => new Promise((resolve) => execFile(command, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolve(error ? '' : stdout)));

// The job's process and everything it started, such as a plug-in host or an encoder.
async function killTree(pid) {
  if (process.platform === 'win32') {
    await run(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/F', '/T', '/PID', String(pid)]);
    return;
  }
  const signal = (target, name) => {
    try {
      process.kill(target, name);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  // Stopped first, so it starts nothing while its children are looked up. They are found by parent,
  // since some are given a process group of their own.
  signal(pid, 'SIGSTOP');
  const table = (await run('ps', ['-A', '-o', 'pid=,ppid='])).split('\n').map((line) => line.trim().split(/\s+/).map(Number));
  const found = [pid];
  for (let at = 0; at < found.length; at += 1) for (const [child, parent] of table) if (parent === found[at]) found.push(child);
  for (const target of found.reverse()) signal(target, 'SIGKILL');
}

async function cancel(dir, job, error) {
  const path = join(dir, job.id + '.json');
  const settled = await settleJob(dir, job);
  if (settled.status !== 'running') return settled;
  const next = { ...settled, status: 'cancelled', error, finishedAt: Date.now() };
  delete next.staleSince;
  await writeJob(path, next);
  // Only a process that is surely still this job is ended.
  const beat = await beatOf(dir, job);
  if (children.has(job.id) || Date.now() - (beat ?? job.startedAt) < BEAT_FRESH_MS) await killTree(job.pid);
  await rm(join(dir, job.id + '.beat'), { force: true }).catch(() => {});
  return next;
}

const jobIds = async (dir) => {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith('.json') && !name.endsWith('.request.json') && !name.endsWith('.result.json')).map((name) => name.slice(0, -5));
  } catch {
    return [];
  }
};

export async function cancelJob(dataDir, jobId) {
  const dir = join(dataDir, 'jobs');
  const job = /^[a-z0-9]+-[a-z0-9]+$/.test(jobId) ? await readJson(join(dir, jobId + '.json')) : null;
  if (!job) throw new HttpError(404, 'unknown_job', 'There is no job with that id.');
  // Ending this one could leave a billed GPU running.
  if (job.kind === 'colab_stop' && job.status === 'running') throw new HttpError(409, 'not_cancellable', 'Stopping the Colab GPU runs to its end.');
  const message = job.kind === 'colab_start' ? 'Cancelled. The Colab GPU may already be running: use Stop Colab.' : 'Cancelled';
  return cancel(dir, job, { code: 'job_cancelled', message });
}

// One render of a song and tag: they write the same folder, so the newer request replaces the older.
async function replaceOlder(dir, job) {
  const others = [];
  for (const id of await jobIds(dir)) {
    if (id === job.id) continue;
    const other = await readJson(join(dir, id + '.json'));
    if (other?.status === 'running' && other.kind === job.kind && other.songId === job.songId && other.tag === job.tag) others.push(other);
  }
  const replaced = { code: 'job_replaced', message: 'Replaced by a newer render' };
  // Two programs may ask at the same moment; the later id stays, whichever looks first.
  if (others.some((other) => other.id > job.id)) return cancel(dir, job, replaced);
  for (const other of others) await cancel(dir, other, replaced);
  return job;
}

export async function startJob({ dataDir, python, script, kind, songId, summary, args, logger, env: extraEnv, plugins = [] }) {
  const dir = join(dataDir, 'jobs');
  await mkdir(dir, { recursive: true });
  const id = Date.now().toString(36) + '-' + randomBytes(3).toString('hex');
  const requestPath = join(dir, id + '.request.json');
  const resultPath = join(dir, id + '.result.json');
  const jobPath = join(dir, id + '.json');
  const logPath = join(dir, id + '.log');
  const job = { id, kind, songId, summary, status: 'running', pid: 0, startedAt: Date.now(), finishedAt: null, error: null, result: null };
  if (kind === 'render_song') {
    job.tag = args.tag;
    job.range = args.bars != null || args.start_bar != null || args.end_bar != null || args.preroll_s > 0;
  }
  await writeFile(requestPath, JSON.stringify({ cmd: kind, args, result: resultPath }));
  const { command, env: venvEnv } = await interpreterFor(python);
  const fd = openSync(logPath, 'w');
  let child;
  try {
    child = spawn(command, ['-B', script, '--job', requestPath], {
      detached: true,
      stdio: ['ignore', 'ignore', fd],
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', ...venvEnv, ...(extraEnv || {}),
        ...(author.getStore() ? { PAWMUSIC_ACTOR: JSON.stringify(author.getStore()) } : {}),
        PAWMUSIC_TRUSTED_PLUGIN_DIRS: JSON.stringify(plugins) },
    });
  } finally {
    closeSync(fd);
  }
  job.pid = child.pid ?? 0;
  children.set(id, child);
  await writeJob(jobPath, job);
  child.on('exit', () => {
    children.delete(id);
    void settleJob(dir, job).catch(() => {});
  });
  child.unref();
  logger?.info('studio.job.started', { id, kind });
  return kind === 'render_song' ? replaceOlder(dir, job) : job;
}

/** The last progress line a running job wrote to its log, or an empty string. */
export async function jobProgress(dataDir, jobId) {
  let handle = null;
  try {
    handle = await open(join(dataDir, 'jobs', jobId + '.log'), 'r');
    const size = (await handle.stat()).size;
    const length = Math.min(size, 65536);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index].trim();
      if (!line.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed.progress === 'string' && parsed.progress) return parsed.progress.slice(0, 120);
      } catch {
        continue; // Logs can contain plain text between progress events.
      }
    }
  } catch {
    /* no log yet */
  } finally {
    await handle?.close().catch(() => {});
  }
  return '';
}

/** This song's recent full renders of the Studio mix, newest first: what an open Studio has to play. */
export async function studioRenders(dataDir, songId, limit = 40) {
  const dir = join(dataDir, 'jobs');
  // Job ids start with the start time, so the newest names are the newest jobs.
  const ids = (await jobIds(dir)).sort().reverse();
  const renders = [];
  for (const id of ids.slice(0, limit)) {
    const job = await readJson(join(dir, id + '.json'));
    if (job?.kind === 'render_song' && job.songId === songId && job.tag === 'studio' && !job.range) renders.push(await settleJob(dir, job));
  }
  return renders;
}

export async function listJobs(dataDir, limit = 40) {
  const dir = join(dataDir, 'jobs');
  const jobs = [];
  for (const id of await jobIds(dir)) {
    const job = await readJson(join(dir, id + '.json'));
    if (job && job.id) jobs.push(await settleJob(dir, job));
  }
  jobs.sort((a, b) => b.startedAt - a.startedAt);
  return jobs.slice(0, limit);
}
