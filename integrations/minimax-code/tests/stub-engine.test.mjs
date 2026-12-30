import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, get, makeStubEngine, makeStubSong, post, startStudio, tempDir } from './_harness.mjs';

let studio;
let temp;

before(async () => {
  temp = await tempDir('pawmusic-stub-');
  const engineDir = await makeStubEngine(join(temp, 'engine'));
  const songDir = await makeStubSong(join(temp, 'song'));
  studio = await startStudio({
    dataDir: join(temp, 'data'),
    engine: engineDir,
    songs: [{ id: 'stub', dir: songDir }],
    python: findPython(),
  });
});

after(async () => {
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('GET and POST /api/song/sections read and write sections', async () => {
  const initial = await get(studio.base, '/api/song/sections?id=stub');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data.sections, []);

  const saved = await post(studio.base, '/api/song/sections', {
    id: 'stub',
    sections: [
      { id: 'chorus', name: 'Chorus', start_bar: 8, end_bar: 16, color: '#ff8844' },
      { id: 'intro', name: 'Intro', start_bar: 0, end_bar: 8, color: '#6b8cff' },
    ],
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.sections.map((section) => section.id), ['intro', 'chorus']);
  assert.equal(saved.data.sections[0].start_bar, 0);
  assert.equal(saved.data.sections[1].end_bar, 16);

  const loaded = await get(studio.base, '/api/song/sections?id=stub');
  assert.deepEqual(loaded.data.sections, saved.data.sections);

  const bad = await post(studio.base, '/api/song/sections', { id: 'stub', sections: 'not-a-list' });
  assert.equal(bad.status, 400);
});

test('POST /api/undo and /api/redo return the engine state', async () => {
  const undone = await post(studio.base, '/api/undo', { id: 'stub' });
  assert.equal(undone.status, 200);
  assert.equal(undone.data.state.action, 'undo');
  const redone = await post(studio.base, '/api/redo', { id: 'stub' });
  assert.equal(redone.status, 200);
  assert.equal(redone.data.state.action, 'redo');
});

test('GET /api/snapshots lists the song git log with the current branch', async () => {
  const response = await get(studio.base, '/api/snapshots?id=stub');
  assert.equal(response.status, 200);
  assert.equal(response.data.branch, 'main');
  assert.deepEqual(response.data.snapshots, [
    { commit: 'stub-main', ref: 'stub-main', subject: 'Stub snapshot' },
  ]);
});

test('POST /api/snapshot/restore returns the restored commit', async () => {
  const restored = await post(studio.base, '/api/snapshot/restore', { id: 'stub', ref: 'main' });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.commit, 'stub-main');
});

async function waitForJob(id) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const response = await get(studio.base, '/api/jobs');
    const job = (response.data.jobs || []).find((item) => item.id === id);
    if (job && job.status !== 'running') return job;
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
  }
  throw new Error('render job did not finish in time');
}

test('POST /api/render passes range arguments and defaults loudness to true', async () => {
  const started = await post(studio.base, '/api/render', { id: 'stub', tag: 'ranged', start_bar: 1, end_bar: 3, preroll_s: 0.5 });
  assert.equal(started.status, 200);
  assert.ok(started.data.job && started.data.job.id);
  const request = JSON.parse(await readFile(join(studio.dataDir, 'jobs', started.data.job.id + '.request.json'), 'utf8'));
  assert.equal(request.args.tag, 'ranged');
  assert.equal(request.args.start_bar, 1);
  assert.equal(request.args.end_bar, 3);
  assert.equal(request.args.preroll_s, 0.5);
  assert.equal(request.args.loudness, true);
  const job = await waitForJob(started.data.job.id);
  assert.equal(job.status, 'done');
  assert.equal(job.result.receipt.start_bar, 1);
  assert.equal(job.result.receipt.end_bar, 3);
  assert.equal(job.result.receipt.preroll_s, 0.5);
  assert.equal(job.result.receipt.measure_loudness, true);
  assert.equal(job.result.receipt.encode_flac, false);
});

test('POST /api/render can still turn loudness off', async () => {
  const started = await post(studio.base, '/api/render', { id: 'stub', tag: 'quiet', loudness: false });
  assert.equal(started.status, 200);
  const request = JSON.parse(await readFile(join(studio.dataDir, 'jobs', started.data.job.id + '.request.json'), 'utf8'));
  assert.equal(request.args.loudness, false);
  assert.equal(request.args.start_bar, undefined);
  const job = await waitForJob(started.data.job.id);
  assert.equal(job.status, 'done');
  assert.equal(job.result.receipt.measure_loudness, false);
});
