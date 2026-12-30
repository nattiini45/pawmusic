import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Helper } from '../miniapp/node/lib.mjs';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

let temp;
let songDir;
let secondDir;
let studio;
const calls = {};
const originalRequest = Helper.prototype.request;
Helper.prototype.request = function request(cmd, ...rest) {
  calls[cmd] = (calls[cmd] || 0) + 1;
  return originalRequest.call(this, cmd, ...rest);
};

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function diskReceipt(song, tag) {
  return JSON.parse(await readFile(join(song, 'renders', tag, 'render_receipt.json'), 'utf8'));
}

async function audio(base, id, query) {
  const response = await studio.fetch(base + '/api/audio?id=' + id + query);
  const bytes = Buffer.from(await response.arrayBuffer());
  let data = null;
  if (!response.ok) {
    try { data = JSON.parse(bytes.toString('utf8')); } catch { data = null; }
  }
  return { status: response.status, sha: sha(bytes), bytes: bytes.length, data };
}

async function rawAudio(id, tag, fresh = false) {
  return audio(base(), id, '&tag=' + tag + '&kind=raw&name=keys' + (fresh ? '&fresh=1' : ''));
}

async function masterAudio(id, tag, fresh = false) {
  return audio(base(), id, '&tag=' + tag + '&kind=master&name=master' + (fresh ? '&fresh=1' : ''));
}

async function stemAudio(id, tag, fresh = false) {
  return audio(base(), id, '&tag=' + tag + '&kind=stem&name=keys' + (fresh ? '&fresh=1' : ''));
}

const base = () => studio.base;

async function setEngine(id, name) {
  const result = await post(base(), '/api/track/engine', { id, track: 'keys', type: 'synth', name });
  assert.equal(result.status, 200, JSON.stringify(result.data));
}

async function waitForJob(id, keepWarm) {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const response = await get(base(), '/api/jobs');
    const job = (response.data.jobs || []).find((item) => item.id === id);
    if (job && job.status !== 'running') return job;
    if (keepWarm) await keepWarm();
    await sleep(120);
  }
  throw new Error('render job did not finish in time');
}

async function renderTag(id, tag, options = {}, keepWarm) {
  const started = await post(base(), '/api/render', { id, tag, loudness: false, ...options });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  return waitForJob(started.data.job.id, keepWarm);
}

async function warm(id, tag) {
  const paths = [
    '/api/render?id=' + id + '&tag=' + tag,
    '/api/raw?id=' + id + '&tag=' + tag,
    '/api/measure?id=' + id + '&tag=' + tag,
    '/api/peaks?id=' + id + '&tag=' + tag + '&kind=raw&name=keys&buckets=64',
    '/api/peaks?id=' + id + '&tag=' + tag + '&kind=master&name=master&buckets=64',
    '/api/analyze?id=' + id + '&tag=' + tag + '&kind=master&name=master',
  ];
  for (const path of paths) {
    const response = await get(base(), path);
    assert.equal(response.status, 200, path + ' -> ' + response.status + ' ' + JSON.stringify(response.data));
  }
  await rawAudio(id, tag);
  await masterAudio(id, tag);
  await stemAudio(id, tag);
}

async function cachedSound(id, tag) {
  return {
    raw: await rawAudio(id, tag),
    master: await masterAudio(id, tag),
    stem: await stemAudio(id, tag),
    peaksRaw: (await get(base(), '/api/peaks?id=' + id + '&tag=' + tag + '&kind=raw&name=keys&buckets=64')).data,
    peaksMaster: (await get(base(), '/api/peaks?id=' + id + '&tag=' + tag + '&kind=master&name=master&buckets=64')).data,
    render: (await get(base(), '/api/render?id=' + id + '&tag=' + tag)).data,
    rawList: (await get(base(), '/api/raw?id=' + id + '&tag=' + tag)).data,
    measure: (await get(base(), '/api/measure?id=' + id + '&tag=' + tag)).data,
    analyze: (await get(base(), '/api/analyze?id=' + id + '&tag=' + tag + '&kind=master&name=master')).data,
  };
}

async function copyAtomic(source, target) {
  await mkdir(join(target, '..'), { recursive: true });
  const tmp = target + '.tmp-test';
  await copyFile(source, tmp);
  await rename(tmp, target);
}

async function installRender(song, tag, sourceTag) {
  const source = join(song, 'renders', sourceTag);
  const target = join(song, 'renders', tag);
  const receipt = JSON.parse(await readFile(join(source, 'render_receipt.json'), 'utf8'));
  receipt.tag = tag;
  await copyAtomic(join(source, 'master.wav'), join(target, 'master.wav'));
  await copyAtomic(join(source, 'stems', 'keys.wav'), join(target, 'stems', 'keys.wav'));
  const tmp = join(target, 'render_receipt.json.tmp-test');
  await writeFile(tmp, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
  await rename(tmp, join(target, 'render_receipt.json'));
}

before(async () => {
  temp = await tempDir('pawmusic-rendered-');
  const python = findPython();
  songDir = join(temp, 'song');
  secondDir = join(temp, 'second');
  await makeSong({
    python,
    root: songDir,
    name: 'Asset Freshness',
    bpm: 240,
    bars: 2,
    tracks: [{
      id: 'keys',
      engine: { type: 'synth', name: 'pluck', preset: null, params: {} },
      gain_db: -8,
      notes: [
        { beat: 0, dur: 1.5, pitch: 60, vel: 90, ch: 0, track: 0 },
        { beat: 4, dur: 1.5, pitch: 64, vel: 90, ch: 0, track: 0 },
      ],
    }],
  });
  await makeSong({
    python,
    root: secondDir,
    name: 'Second Song',
    bpm: 240,
    bars: 2,
    tracks: [{
      id: 'keys',
      engine: { type: 'synth', name: 'triangle', preset: null, params: {} },
      gain_db: -6,
      notes: [{ beat: 0, dur: 1.5, pitch: 67, vel: 90, ch: 0, track: 0 }],
    }],
  });
  studio = await startStudio({
    dataDir: join(temp, 'data'),
    engine: repoRoot,
    songs: [{ id: 'demo', dir: songDir }, { id: 'second', dir: secondDir }],
    python,
  });
  const first = await renderTag('demo', 'studio');
  assert.equal(first.status, 'done', JSON.stringify(first.error));
});

after(async () => {
  Helper.prototype.request = originalRequest;
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('assets installed under a tag by another process are served fresh by cached reads', async () => {
  await setEngine('demo', 'triangle');
  const alt = await renderTag('demo', 'alt');
  assert.equal(alt.status, 'done', JSON.stringify(alt.error));
  await setEngine('demo', 'pluck');
  await warm('demo', 'studio');
  const before = await cachedSound('demo', 'studio');
  assert.equal(before.master.sha, sha(await readFile(join(songDir, 'renders', 'studio', 'master.wav'))));

  await installRender(songDir, 'studio', 'alt');
  const receipt = await diskReceipt(songDir, 'studio');
  const rawDisk = join(songDir, '.paw_cache', receipt.raw_files.keys);
  const masterDisk = join(songDir, 'renders', 'studio', 'master.wav');
  assert.notEqual(sha(await readFile(rawDisk)), before.raw.sha);
  assert.notEqual(sha(await readFile(masterDisk)), before.master.sha);

  const after = await cachedSound('demo', 'studio');
  const rawFresh = await rawAudio('demo', 'studio', true);
  const masterFresh = await masterAudio('demo', 'studio', true);
  assert.equal(after.raw.sha, sha(await readFile(rawDisk)));
  assert.equal(after.raw.sha, rawFresh.sha);
  assert.notEqual(after.raw.sha, before.raw.sha);
  assert.equal(after.master.sha, sha(await readFile(masterDisk)));
  assert.equal(after.master.sha, masterFresh.sha);
  assert.notEqual(after.master.sha, before.master.sha);
  assert.equal(after.stem.sha, sha(await readFile(join(songDir, 'renders', 'studio', 'stems', 'keys.wav'))));
  assert.notEqual(after.stem.sha, before.stem.sha);
  assert.equal(after.rawList.tracks.keys.raw, receipt.raw_files.keys);
  assert.notEqual(after.rawList.tracks.keys.raw, before.rawList.tracks.keys.raw);
  assert.equal(after.render.receipt.tag, receipt.tag);
  assert.equal(after.render.receipt.master_rms_dbfs, receipt.master_rms_dbfs);
  assert.notEqual(after.render.receipt.master_rms_dbfs, before.render.receipt.master_rms_dbfs);
  assert.deepEqual(after.peaksRaw, (await get(base(), '/api/peaks?id=demo&tag=studio&kind=raw&name=keys&buckets=64&fresh=1')).data);
  assert.deepEqual(after.peaksMaster, (await get(base(), '/api/peaks?id=demo&tag=studio&kind=master&name=master&buckets=64&fresh=1')).data);
  assert.notDeepEqual(after.peaksRaw, before.peaksRaw);
  assert.notDeepEqual(after.peaksMaster, before.peaksMaster);
  assert.deepEqual(after.measure, (await get(base(), '/api/measure?id=demo&tag=studio&fresh=1')).data);
  assert.notDeepEqual(after.measure, before.measure);
  assert.deepEqual(after.analyze, (await get(base(), '/api/analyze?id=demo&tag=studio&kind=master&name=master&fresh=1')).data);
  assert.notDeepEqual(after.analyze, before.analyze);
});

test('a real same-tag agent render refreshes cached HTTP audio, peaks and metadata', async () => {
  await setEngine('demo', 'pluck');
  await warm('demo', 'studio');
  const before = await cachedSound('demo', 'studio');
  const job = await renderTag('demo', 'studio');
  assert.equal(job.status, 'done', JSON.stringify(job.error));
  const receipt = await diskReceipt(songDir, 'studio');
  const rawDisk = join(songDir, '.paw_cache', receipt.raw_files.keys);
  const masterDisk = join(songDir, 'renders', 'studio', 'master.wav');
  const after = await cachedSound('demo', 'studio');
  assert.equal(after.raw.sha, sha(await readFile(rawDisk)));
  assert.equal(after.raw.sha, (await rawAudio('demo', 'studio', true)).sha);
  assert.notEqual(after.raw.sha, before.raw.sha);
  assert.equal(after.master.sha, sha(await readFile(masterDisk)));
  assert.equal(after.master.sha, (await masterAudio('demo', 'studio', true)).sha);
  assert.notEqual(after.master.sha, before.master.sha);
  assert.equal(after.render.receipt.master_rms_dbfs, receipt.master_rms_dbfs);
  assert.deepEqual(after.peaksRaw, (await get(base(), '/api/peaks?id=demo&tag=studio&kind=raw&name=keys&buckets=64&fresh=1')).data);
  assert.deepEqual(after.peaksMaster, (await get(base(), '/api/peaks?id=demo&tag=studio&kind=master&name=master&buckets=64&fresh=1')).data);
  assert.deepEqual(after.measure, (await get(base(), '/api/measure?id=demo&tag=studio&fresh=1')).data);
});

test('repeated same-tag overwrites each refresh the cached audio', async () => {
  let previous = await cachedSound('demo', 'studio');
  for (const engine of ['triangle', 'sub_bass']) {
    await setEngine('demo', engine);
    await warm('demo', 'studio');
    const before = await cachedSound('demo', 'studio');
    const job = await renderTag('demo', 'studio');
    assert.equal(job.status, 'done', JSON.stringify(job.error));
    const receipt = await diskReceipt(songDir, 'studio');
    const after = await cachedSound('demo', 'studio');
    assert.equal(after.raw.sha, sha(await readFile(join(songDir, '.paw_cache', receipt.raw_files.keys))));
    assert.equal(after.master.sha, sha(await readFile(join(songDir, 'renders', 'studio', 'master.wav'))));
    assert.notEqual(after.raw.sha, before.raw.sha);
    assert.notEqual(after.master.sha, before.master.sha);
    assert.notEqual(after.master.sha, previous.master.sha);
    previous = after;
  }
});

test('tag and song caches stay isolated while each one refreshes', async () => {
  await warm('demo', 'studio');
  const studioBefore = await cachedSound('demo', 'studio');
  await warm('demo', 'alt');
  const altBefore = await cachedSound('demo', 'alt');
  assert.notEqual(altBefore.master.sha, studioBefore.master.sha);

  const second = await renderTag('second', 'studio');
  assert.equal(second.status, 'done', JSON.stringify(second.error));
  await warm('second', 'studio');
  const secondBefore = await cachedSound('second', 'studio');
  const secondReceipt = await diskReceipt(secondDir, 'studio');
  const secondRaw = secondReceipt.raw_files.keys;

  await setEngine('demo', 'pluck');
  await warm('demo', 'studio');
  const demoBeforeRender = await cachedSound('demo', 'studio');
  const demoJob = await renderTag('demo', 'studio');
  assert.equal(demoJob.status, 'done', JSON.stringify(demoJob.error));
  const demoAfter = await cachedSound('demo', 'studio');
  assert.equal(demoAfter.master.sha, sha(await readFile(join(songDir, 'renders', 'studio', 'master.wav'))));
  assert.notEqual(demoAfter.master.sha, demoBeforeRender.master.sha);

  const altAfter = await cachedSound('demo', 'alt');
  assert.equal(altAfter.master.sha, altBefore.master.sha);
  assert.equal(altAfter.raw.sha, altBefore.raw.sha);
  assert.equal((await masterAudio('demo', 'alt', true)).sha, altBefore.master.sha);

  const secondAfter = await cachedSound('second', 'studio');
  assert.equal(secondAfter.master.sha, secondBefore.master.sha);
  assert.equal(secondAfter.raw.sha, sha(await readFile(join(secondDir, '.paw_cache', secondRaw))));
  assert.equal(secondAfter.master.sha, sha(await readFile(join(secondDir, 'renders', 'studio', 'master.wav'))));
});

test('a trimmed same-tag render stops serving the previous cached raw stem', async () => {
  const full = await renderTag('demo', 'range');
  assert.equal(full.status, 'done', JSON.stringify(full.error));
  await setEngine('demo', 'triangle');
  await warm('demo', 'range');
  const before = await rawAudio('demo', 'range');
  const beforeMaster = await masterAudio('demo', 'range');
  assert.equal(before.status, 200);
  const trimmed = await renderTag('demo', 'range-alt', { start_bar: 0, end_bar: 1 });
  assert.equal(trimmed.status, 'done', JSON.stringify(trimmed.error));
  const trimmedReceipt = await diskReceipt(songDir, 'range-alt');
  assert.equal(trimmedReceipt.range.trimmed, true);
  const masterFresh = await masterAudio('demo', 'range-alt', true);
  assert.equal(masterFresh.status, 200);
  await installRender(songDir, 'range', 'range-alt');
  const receipt = await diskReceipt(songDir, 'range');
  assert.equal(receipt.range.trimmed, true);
  const cached = await rawAudio('demo', 'range');
  const fresh = await rawAudio('demo', 'range', true);
  assert.equal(fresh.status, 404);
  assert.equal(fresh.data.error.code, 'audio_missing');
  assert.equal(cached.status, 404);
  assert.equal(cached.data.error.code, 'audio_missing');
  const rawList = (await get(base(), '/api/raw?id=demo&tag=range')).data;
  assert.equal(rawList.tracks.keys.raw, null);
  const master = await masterAudio('demo', 'range');
  assert.equal(master.status, 200);
  assert.equal(master.sha, sha(await readFile(join(songDir, 'renders', 'range', 'master.wav'))));
  assert.equal(master.sha, masterFresh.sha);
  assert.notEqual(master.sha, beforeMaster.sha);
  const peaks = (await get(base(), '/api/peaks?id=demo&tag=range&kind=master&name=master&buckets=64')).data;
  assert.deepEqual(peaks, (await get(base(), '/api/peaks?id=demo&tag=range&kind=master&name=master&buckets=64&fresh=1')).data);
});

test('a failed render keeps serving the previous complete render', async () => {
  const full = await renderTag('demo', 'fail');
  assert.equal(full.status, 'done', JSON.stringify(full.error));
  await setEngine('demo', 'pluck');
  await warm('demo', 'fail');
  const before = await cachedSound('demo', 'fail');
  const receiptBytes = await readFile(join(songDir, 'renders', 'fail', 'render_receipt.json'));
  const masterBytes = await readFile(join(songDir, 'renders', 'fail', 'master.wav'));

  const invalid = await renderTag('demo', 'fail', { start_bar: 1, end_bar: 1 });
  assert.equal(invalid.status, 'failed');
  assert.ok(await readFile(join(songDir, 'renders', 'fail', 'render_receipt.json')).then((b) => b.equals(receiptBytes)));
  assert.ok(await readFile(join(songDir, 'renders', 'fail', 'master.wav')).then((b) => b.equals(masterBytes)));
  const afterInvalid = await cachedSound('demo', 'fail');
  assert.equal(afterInvalid.master.sha, before.master.sha);
  assert.equal(afterInvalid.raw.sha, before.raw.sha);
  assert.equal((await masterAudio('demo', 'fail', true)).sha, before.master.sha);

  await writeFile(join(songDir, 'renders', 'fail', '.publishing'), 'legacy marker\n', 'utf8');
  const blocked = await renderTag('demo', 'fail');
  assert.equal(blocked.status, 'failed');
  await rm(join(songDir, 'renders', 'fail', '.publishing'));
  assert.ok(await readFile(join(songDir, 'renders', 'fail', 'render_receipt.json')).then((b) => b.equals(receiptBytes)));
  assert.ok(await readFile(join(songDir, 'renders', 'fail', 'master.wav')).then((b) => b.equals(masterBytes)));
  const afterBlocked = await cachedSound('demo', 'fail');
  assert.equal(afterBlocked.master.sha, before.master.sha);
  assert.equal(afterBlocked.raw.sha, before.raw.sha);
  assert.equal((await rawAudio('demo', 'fail', true)).sha, before.raw.sha);
});

test('racing reads during a render return complete old or new audio, never a torn asset', async () => {
  const full = await renderTag('demo', 'race');
  assert.equal(full.status, 'done', JSON.stringify(full.error));
  await setEngine('demo', 'triangle');
  await warm('demo', 'race');
  const before = await cachedSound('demo', 'race');
  const started = await post(base(), '/api/render', { id: 'demo', tag: 'race', loudness: false });
  assert.equal(started.status, 200);
  let running = true;
  const samples = [];
  const worker = async () => {
    while (running) {
      const [master, raw, peaks] = await Promise.all([masterAudio('demo', 'race'), rawAudio('demo', 'race'), get(base(), '/api/peaks?id=demo&tag=race&kind=master&name=master&buckets=64')]);
      samples.push({ master, raw, peaks });
      await sleep(40);
    }
  };
  const workers = [worker(), worker()];
  const job = await waitForJob(started.data.job.id);
  running = false;
  await Promise.all(workers);
  assert.equal(job.status, 'done', JSON.stringify(job.error));
  const receipt = await diskReceipt(songDir, 'race');
  const after = await cachedSound('demo', 'race');
  const newMasterSha = sha(await readFile(join(songDir, 'renders', 'race', 'master.wav')));
  const newRawSha = sha(await readFile(join(songDir, '.paw_cache', receipt.raw_files.keys)));
  const newPeaks = (await get(base(), '/api/peaks?id=demo&tag=race&kind=master&name=master&buckets=64&fresh=1')).data;
  assert.equal(after.master.sha, newMasterSha);
  assert.equal(after.raw.sha, newRawSha);
  assert.notEqual(after.master.sha, before.master.sha);
  assert.notEqual(after.raw.sha, before.raw.sha);
  for (const sample of samples) {
    for (const [kind, oldSha, newSha] of [['master', before.master.sha, newMasterSha], ['raw', before.raw.sha, newRawSha]]) {
      const result = sample[kind];
      if (result.status === 200) assert.ok(result.sha === oldSha || result.sha === newSha, kind + ' returned torn audio');
      else assert.equal(result.data?.error?.code, 'render_busy', kind + ' failed with ' + JSON.stringify(result));
    }
    if (sample.peaks.status === 200) assert.ok(JSON.stringify(sample.peaks.data) === JSON.stringify(before.peaksMaster) || JSON.stringify(sample.peaks.data) === JSON.stringify(newPeaks), 'torn peaks');
    else assert.ok(['render_busy', 'audio_missing'].includes(sample.peaks.data?.error?.code), 'peaks failed with ' + JSON.stringify(sample.peaks));
  }
  assert.ok(samples.length > 0);
});

test('warm reads stay cached and do not call the engine helper again', async () => {
  await warm('demo', 'studio');
  for (const key of Object.keys(calls)) delete calls[key];
  await warm('demo', 'studio');
  const again = await cachedSound('demo', 'studio');
  assert.equal(again.master.status, 200);
  assert.deepEqual(calls, {});
});
