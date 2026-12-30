// A tidied song through Studio's own routes: the list changes nothing, the confirmed cleanup packs old renders,
// and listing, playback, Compare and export keep working.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';
import { Helper, HttpError } from '../miniapp/node/lib.mjs';

let studio;
let temp;
let songDir;

const sha = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');
const exists = (path) => stat(path).then(() => true, () => false);
const audio = async (query) => {
  const response = await studio.fetch(studio.base + '/api/audio?' + query);
  assert.equal(response.status, 200);
  return { type: response.headers.get('content-type'), sha: createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex') };
};

async function job(id) {
  for (let tries = 0; tries < 600; tries += 1) {
    const found = (await get(studio.base, '/api/jobs')).data.jobs.find((item) => item.id === id);
    if (found && found.status !== 'running') return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The job did not end.');
}

async function render(tag) {
  const started = await post(studio.base, '/api/render', { id: 'demo', tag, final: true, loudness: false });
  assert.equal(started.status, 200);
  assert.equal((await job(started.data.job.id)).status, 'done');
}

async function age(tag, order) {
  const then = new Date(Date.now() - 2 * 3600 * 1000 + order * 1000);
  await utimes(join(songDir, 'renders', tag, 'render_receipt.json'), then, then);
  await utimes(join(songDir, '.pawmusic', 'seen', tag), then, then).catch(() => {});
}

before(async () => {
  temp = await tempDir('pawmusic-storage-');
  songDir = join(temp, 'song');
  const python = findPython();
  await makeSong({ python, root: songDir, name: 'demo', bars: 2, tracks: [{ id: 'keys', notes: [{ beat: 0, dur: 1, pitch: 60, vel: 100, ch: 0, track: 0 }] }] });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: songDir }], python });
});

after(async () => {
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('a confirmed cleanup packs old renders and they still list, play and export', async () => {
  await render('earlier');
  await render('studio');
  const stem = join(songDir, 'renders', 'earlier', 'stems', 'keys.wav');
  const master = await sha(join(songDir, 'renders', 'earlier', 'master.wav'));
  const flac = await sha(join(songDir, 'renders', 'earlier', 'master.flac'));
  const original = await sha(stem);
  await age('earlier', 0);
  await age('studio', 1);

  const usage = await get(studio.base, '/api/storage?id=demo');
  assert.equal(usage.status, 200);
  assert.ok(usage.data.total > 0 && usage.data.parts.renders > 0);

  const listed = await post(studio.base, '/api/storage', { id: 'demo', action: 'list' });
  assert.equal(listed.status, 200);
  assert.ok(listed.data.frees > 0);
  assert.ok(await exists(stem), 'listing deletes nothing');

  const unconfirmed = await post(studio.base, '/api/storage', { id: 'demo', action: 'clean' });
  assert.equal((await job(unconfirmed.data.job.id)).status, 'failed');
  assert.ok(await exists(stem), 'a cleanup without the list id deletes nothing');

  const cleaned = await post(studio.base, '/api/storage', { id: 'demo', action: 'clean', plan: listed.data.id });
  const done = await job(cleaned.data.job.id);
  assert.equal(done.status, 'done', JSON.stringify(done.error));
  assert.equal(await exists(stem), false);
  assert.ok(await exists(join(songDir, 'renders', 'studio', 'stems', 'keys.wav')), 'the Studio mix stays complete');

  const shown = await get(studio.base, '/api/render?id=demo&tag=earlier&fresh=1');
  const keys = shown.data.files.find((file) => file.name === 'keys');
  assert.deepEqual([keys.exists, keys.packed], [true, true]);

  const played = await audio('id=demo&tag=earlier&kind=master&name=master');
  assert.deepEqual(played, { type: 'audio/flac', sha: flac }, 'the finished song plays without unpacking');
  assert.equal(await exists(stem), false);

  assert.equal((await audio('id=demo&tag=earlier&kind=stem&name=keys')).sha, original);
  assert.equal(await sha(join(songDir, 'renders', 'earlier', 'master.wav')), master, 'the whole render came back with the stem');

  const exported = await post(studio.base, '/api/export', { id: 'demo', tag: 'earlier', format: 'dawproject' });
  assert.equal(exported.status, 200);
  assert.ok((await readdir(join(songDir, 'renders', 'earlier'))).includes('song.dawproject'));
});

test('a cleanup the person starts waits while a song plays', async () => {
  await render('again');
  await age('again', -600);
  const stem = join(songDir, 'renders', 'again', 'stems', 'keys.wav');
  const listed = await post(studio.base, '/api/storage', { id: 'demo', action: 'list' });
  let playing = true;
  let listening = true;
  const send = (path, body) => studio.fetch(studio.base + path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((reply) => reply.json());
  const dashboard = (async () => {
    while (listening) {
      const request = await send('/api/session/next');
      if (request.id) await send('/api/session/reply', { id: request.id, result: { playing, comparing: false } });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  try {
    await send('/api/session/next');
    const cleaning = await post(studio.base, '/api/storage', { id: 'demo', action: 'clean', plan: listed.data.id });
    await new Promise((resolve) => setTimeout(resolve, 8000));
    assert.equal(await exists(stem), true, 'nothing is packed while the song plays');
    playing = false;
    assert.equal((await job(cleaning.data.job.id)).status, 'done');
    assert.equal(await exists(stem), false);
  } finally {
    listening = false;
    await dashboard;
  }
});

test('a render with only its mix left is rendered back when a track of it is asked for', async () => {
  await render('mixonly');
  const stem = join(songDir, 'renders', 'mixonly', 'stems', 'keys.wav');
  const original = await sha(stem);
  await age('mixonly', -1200);
  const listed = await post(studio.base, '/api/storage', { id: 'demo', action: 'list', drop: true });
  const cleaned = await post(studio.base, '/api/storage', { id: 'demo', action: 'clean', drop: true, plan: listed.data.id });
  assert.equal((await job(cleaned.data.job.id)).status, 'done');
  const shown = await get(studio.base, '/api/render?id=demo&tag=mixonly&fresh=1');
  assert.equal(shown.data.files.find((file) => file.name === 'keys').recipe, true);
  assert.equal((await audio('id=demo&tag=mixonly&kind=stem&name=keys')).sha, original);
});

test('bringing a render back gets a worker and a time budget of its own, once for all its files', async (t) => {
  const calls = [];
  let back = false;
  const helper = new Helper({ pluginRoot: repoRoot, config: () => ({}), logger: null });
  t.mock.method(Helper.prototype, 'requestDirect', async function request(cmd, args, timeoutMs) {
    calls.push({ cmd, timeoutMs, own: this !== helper });
    if (cmd === 'storage') {
      await new Promise((resolve) => setTimeout(resolve, 20));
      back = true;
      return {};
    }
    if (!back) throw new HttpError(500, 'restore_needed', 'Its track files are not on disk.', args.tag);
    return { path: args.name };
  });
  const answers = await Promise.all(['keys', 'bass'].map((name) => helper.request('resolve', { song: 'song', tag: 'old', name })));
  assert.deepEqual(answers, [{ path: 'keys' }, { path: 'bass' }]);
  const restores = calls.filter((call) => call.cmd === 'storage');
  assert.equal(restores.length, 1);
  assert.ok(restores[0].own && restores[0].timeoutMs >= 30 * 60 * 1000);
  assert.equal(helper.workers.size, 0);
});

test('Keep and the limit are set over the same route', async () => {
  const kept = await post(studio.base, '/api/storage', { id: 'demo', action: 'keep', tag: 'earlier' });
  assert.deepEqual(kept.data.keep, ['earlier']);
  const usage = await get(studio.base, '/api/storage?id=demo');
  assert.equal(usage.data.renders.find((row) => row.tag === 'earlier').why_complete, 'marked Keep');
  assert.deepEqual((await post(studio.base, '/api/storage', { id: 'demo', action: 'unkeep', tag: 'earlier' })).data.keep, []);
  const bad = await post(studio.base, '/api/storage', { id: 'demo', action: 'keep', tag: '../x' });
  assert.equal(bad.status >= 400, true);
});
