// Cancelling, replacing and queueing jobs, and not counting one that is gone.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { listJobs, readJournal, startJob } from '../miniapp/node/lib.mjs';
import { cleanup, findPython, get, makeSong, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
const posix = process.platform !== 'win32';
process.env.PAWMUSIC_RENDER_SLOTS = '1';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(what, check, seconds = 120) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const found = await check();
    if (found) return found;
    await wait(100);
  }
  throw new Error('Never happened: ' + what);
}

let temp;
let studio;
after(async () => {
  await studio?.close();
  if (temp) await cleanup(temp);
});

async function ready() {
  if (studio) return studio;
  temp = await tempDir('paw-job-control-');
  const notes = Array.from({ length: 64 }, (_, i) => ({ start_beat: i, dur_beat: 0.5, pitch: 48 + (i % 24), velocity: 90 }));
  const root = await makeSong({ python, root: join(temp, 'song'), bars: 16, tracks: [{ id: 'keys', notes }] });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
  return studio;
}

const jobsById = async () => Object.fromEntries((await get(studio.base, '/api/jobs')).data.jobs.map((job) => [job.id, job]));
const render = async (tag) => {
  const reply = await post(studio.base, '/api/render', { id: 'demo', tag });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  return reply.data.job;
};
const ended = (id) => until('job ' + id + ' ending', async () => {
  const job = (await jobsById())[id];
  return job.status !== 'running' && job;
});

test('a newer render of a song and tag replaces the older one', async () => {
  await ready();
  const first = await render('studio');
  const second = await render('studio');
  const [one, two] = [await ended(first.id), await ended(second.id)];
  assert.deepEqual([one.status, one.error.code, two.status], ['cancelled', 'job_replaced', 'done']);
  assert.equal(running(first.pid), false, 'the replaced render still runs');
});

test('a render that has to wait says so, and runs when its turn comes', async () => {
  await ready();
  const first = await render('one');
  const second = await render('two');
  // Either of the two may get the one slot first.
  await until('one of the two renders waiting', async () => {
    const jobs = await jobsById();
    return [first, second].some(({ id }) => jobs[id].status === 'running' && /^Waiting for another render/.test(jobs[id].progress));
  });
  assert.deepEqual([(await ended(first.id)).status, (await ended(second.id)).status], ['done', 'done']);
});

test('cancel ends a render and reaches agents through studio_action', async () => {
  await ready();
  const job = await render('unwanted');
  const mcp = startMcp({ mcpData: studio.dataDir });
  try {
    const call = async (args) => (await mcp.request('tools/call', { name: 'studio_action', arguments: { action: 'jobs.cancel', args } })).result;
    const reply = await call({ jobId: job.id });
    assert.equal(reply.isError, false, reply.content[0].text);
    assert.equal(JSON.parse(reply.content[0].text).job.status, 'cancelled');
    assert.equal(running(job.pid), false, 'the cancelled render still runs');
    assert.equal((await jobsById())[job.id].status, 'cancelled');
    const unknown = await call({ jobId: 'abc-000000' });
    assert.equal(unknown.isError, true);
  } finally {
    await mcp.close();
  }
});

// A job that starts a program of its own in its own process group, as a plug-in host is.
const FAMILY = `import json, pathlib, subprocess, sys, time
request = pathlib.Path(sys.argv[sys.argv.index("--job") + 1])
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"], start_new_session=True)
request.with_name("child.pid").write_text(str(child.pid))
beat = request.with_name(request.name.removesuffix(".request.json") + ".beat")
while True:
    beat.touch()
    time.sleep(0.2)
`;

test('cancelling ends the programs a job started as well', { skip: !posix }, async () => {
  await ready();
  const script = join(temp, 'family.py');
  const dataDir = join(temp, 'family');
  await writeFile(script, FAMILY);
  const job = await startJob({ dataDir, python, script, kind: 'generate', songId: 'demo', summary: 'family', args: {} });
  const child = Number(await until('the program starting', async () => existsSync(join(dataDir, 'jobs', 'child.pid')) && readFile(join(dataDir, 'jobs', 'child.pid'), 'utf8')));
  assert.equal(running(child), true);
  const { cancelJob } = await import('../miniapp/node/jobs.mjs');
  assert.equal((await cancelJob(dataDir, job.id)).status, 'cancelled');
  await until('both processes ending', () => !running(job.pid) && !running(child), 10);
  assert.equal((await listJobs(dataDir))[0].status, 'cancelled');
});

test('a job whose process is gone does not count as running', async () => {
  await ready();
  const dataDir = join(temp, 'stale');
  const dir = join(dataDir, 'jobs');
  await mkdir(dir, { recursive: true });
  // Another program that now has the number the job's process had.
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  try {
    const record = (id, more) => writeFile(join(dir, id + '.json'), JSON.stringify({ id, kind: 'render_song', songId: 'demo', tag: 'studio', status: 'running', pid: other.pid, startedAt: Date.now(), ...more }));
    // Started before the system did.
    await record('aaa-000001', { startedAt: Date.now() - uptime() * 1000 - 3_600_000 });
    await record('aaa-000002', { startedAt: Date.now() - uptime() * 1000 - 3_600_000 });
    await writeFile(join(dir, 'aaa-000002.result.json'), JSON.stringify({ ok: true, data: { tag: 'studio' } }));
    // Its beat stopped, and was already seen stopped a while ago.
    await record('aaa-000003', { staleSince: Date.now() - 30_000 });
    await writeFile(join(dir, 'aaa-000003.beat'), '');
    await utimes(join(dir, 'aaa-000003.beat'), new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
    // Alive: its beat is fresh.
    await record('aaa-000004', {});
    await writeFile(join(dir, 'aaa-000004.beat'), '');
    const status = Object.fromEntries((await listJobs(dataDir)).map((job) => [job.id, job.status]));
    assert.deepEqual(status, { 'aaa-000001': 'lost', 'aaa-000002': 'done', 'aaa-000003': 'lost', 'aaa-000004': 'running' });
    assert.equal(other.exitCode, null);
  } finally {
    other.kill();
  }
});

test('a finished result counts although the process number is in use', async () => {
  await ready();
  const dataDir = join(temp, 'finished');
  const dir = join(dataDir, 'jobs');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'aaa-000001.json'), JSON.stringify({ id: 'aaa-000001', kind: 'generate', songId: 'demo', status: 'running', pid: process.pid, startedAt: Date.now() }));
  await writeFile(join(dir, 'aaa-000001.result.json'), JSON.stringify({ ok: true, data: {} }));
  assert.equal((await listJobs(dataDir))[0].status, 'done');
});

test('an unfinished history entry from before a restart does not hide later ones', async () => {
  await ready();
  const dataDir = join(temp, 'history');
  await mkdir(join(dataDir, 'journal'), { recursive: true });
  const file = join(dataDir, 'journal', 'demo.jsonl');
  // The process number is in use, but the ticket is older than any write can be.
  await writeFile(file, '\n' + JSON.stringify({ ticket: '00000000000000aa', pid: process.pid, at: Date.now() - 2 * 3_600_000 }) + '\n');
  await appendFile(file, '\n' + JSON.stringify({ id: 'b', text: 'later edit' }) + '\n');
  assert.deepEqual((await readJournal(dataDir, 'demo')).map((row) => row.text), ['later edit']);
});
