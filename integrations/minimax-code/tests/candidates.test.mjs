import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, get, makeSong, pluginRoot, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

let studio;
let temp;
let songDir;
let python;

before(async () => {
  temp = await tempDir('pawmusic-candidates-');
  python = findPython();
  songDir = join(temp, 'song');
  await makeSong({
    python,
    root: songDir,
    name: 'candidates',
    bpm: 120,
    bars: 2,
    tracks: [
      {
        id: 'keys',
        notes: [
          { beat: 0.0, dur: 0.9, pitch: 72, vel: 100, ch: 0, track: 0 },
          { beat: 1.0, dur: 0.9, pitch: 48, vel: 90, ch: 0, track: 0 },
          { beat: 2.0, dur: 0.9, pitch: 60, vel: 95, ch: 0, track: 0 },
        ],
      },
    ],
  });
  studio = await startStudio({
    dataDir: join(temp, 'data'),
    engine: repoRoot,
    songs: [{ id: 'demo', dir: songDir }],
    python,
  });
});

after(async () => {
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

async function waitForJob(id) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const response = await get(studio.base, '/api/jobs');
    const job = (response.data.jobs || []).find((item) => item.id === id);
    if (job && job.status !== 'running') return job;
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
  }
  throw new Error('render job did not finish in time');
}

test('POST /api/master/candidates renders and ranks; GET reads the last set without rendering', async () => {
  const posted = await post(studio.base, '/api/master/candidates', {
    id: 'demo',
    tag: 'mtest',
    strategies: [
      { id: 'target', label: 'Target -18', master: { normalize: true, loudness_target_lufs: -18, true_peak_ceiling_dbtp: -1 } },
      { id: 'safe', label: 'Target -18, ceiling -2', master: { normalize: true, loudness_target_lufs: -18, true_peak_ceiling_dbtp: -2 } },
    ],
  });
  assert.equal(posted.status, 200);
  const data = posted.data;
  assert.equal(data.tag, 'mtest');
  assert.ok(Array.isArray(data.candidates));
  assert.equal(data.candidates.length, 3);
  assert.equal(data.ranking.mode, 'targeted');
  assert.match(data.ranking.formula, /target_error_lu/);
  assert.deepEqual(data.ranking.weights, { target_error: 3, tp_overshoot: 8, lra_loss: 0.5, spectral_distance: 1 });
  assert.ok(data.ranking.message.includes('candidate index'));
  assert.ok(data.ranking.message.includes('loudness target'));
  const ids = data.candidates.map((candidate) => candidate.id);
  assert.ok(ids.includes('baseline') && ids.includes('target') && ids.includes('safe'));
  const baseline = data.candidates.find((candidate) => candidate.id === 'baseline');
  assert.equal(baseline.index, 0);
  for (const candidate of data.candidates) {
    for (const key of ['id', 'index', 'rank', 'label', 'master', 'measurements', 'score', 'master_wav']) {
      assert.ok(Object.prototype.hasOwnProperty.call(candidate, key), candidate.id + ' is missing ' + key);
    }
    for (const key of ['integrated_lufs', 'loudness_range_lu', 'true_peak_dbtp', 'max_momentary_lufs', 'max_short_term_lufs', 'peak_dbfs', 'rms_dbfs', 'stereo_correlation']) {
      assert.equal(typeof candidate.measurements[key], 'number', candidate.id + ' measurement ' + key);
      assert.ok(Number.isFinite(candidate.measurements[key]), candidate.id + ' measurement ' + key);
    }
    assert.equal(candidate.measurements.spectral_distance_db, null);
    assert.equal(typeof candidate.score.total, 'number');
    assert.ok(candidate.score.components && typeof candidate.score.components === 'object');
    for (const key of ['target_error_cost', 'tp_overshoot_cost', 'lra_loss_cost', 'spectral_distance_cost']) {
      assert.equal(typeof candidate.score.components[key], 'number');
    }
  }
  const order = data.candidates.map((candidate) => [candidate.score.total, candidate.index]);
  const sorted = [...order].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  assert.deepEqual(order, sorted);
  assert.deepEqual(data.candidates.map((candidate) => candidate.rank), data.candidates.map((_, position) => position + 1));

  const file = join(songDir, 'renders', 'mtest', 'master_candidates.json');
  const beforeText = await readFile(file, 'utf8');
  const beforeMtime = (await stat(file)).mtimeMs;
  const read = await get(studio.base, '/api/master/candidates?id=demo&tag=mtest');
  assert.equal(read.status, 200);
  assert.deepEqual(read.data, data);
  assert.equal(await readFile(file, 'utf8'), beforeText);
  assert.equal((await stat(file)).mtimeMs, beforeMtime);

  const missing = await get(studio.base, '/api/master/candidates?id=demo&tag=never-ranked');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error.code, 'render_missing');

  const badStrategies = await post(studio.base, '/api/master/candidates', { id: 'demo', strategies: 'nope' });
  assert.equal(badStrategies.status, 400);
  assert.equal(badStrategies.data.error.code, 'invalid_value');

  const badMaster = await post(studio.base, '/api/master/candidates', { id: 'demo', tag: 'bad', strategies: [{ id: 'x', master: { bogus: 1 } }] });
  assert.equal(badMaster.status, 400);
  assert.equal(badMaster.data.error.code, 'invalid_value');

  const badTag = await post(studio.base, '/api/master/candidates', { id: 'demo', tag: '../evil' });
  assert.equal(badTag.status, 400);
  assert.equal(badTag.data.error.code, 'invalid_name');
});

test('the baseline candidate is byte-identical to a normal render and a candidate can be applied', async () => {
  const posted = await post(studio.base, '/api/master/candidates', {
    id: 'demo',
    tag: 'mbase',
    strategies: [{ id: 'target', label: 'Target -18', master: { normalize: true, loudness_target_lufs: -18, true_peak_ceiling_dbtp: -1 } }],
  });
  assert.equal(posted.status, 200);
  const baseline = posted.data.candidates.find((candidate) => candidate.id === 'baseline');
  const normalStarted = await post(studio.base, '/api/render', { id: 'demo', tag: 'normal' });
  const normalJob = await waitForJob(normalStarted.data.job.id);
  assert.equal(normalJob.status, 'done');
  const normalBytes = await readFile(join(songDir, 'renders', 'normal', 'master.wav'));
  assert.ok(normalBytes.equals(await readFile(baseline.master_wav)), 'the baseline candidate must be byte-identical to a normal render');

  const target = posted.data.candidates.find((candidate) => candidate.id === 'target');
  const applied = await post(studio.base, '/api/song/master', { id: 'demo', master: target.master });
  assert.equal(applied.status, 200);
  assert.deepEqual(applied.data.master, target.master);
  const song = await get(studio.base, '/api/song?id=demo');
  assert.deepEqual(song.data.song.master, target.master);
  const appliedStarted = await post(studio.base, '/api/render', { id: 'demo', tag: 'applied' });
  const appliedJob = await waitForJob(appliedStarted.data.job.id);
  assert.equal(appliedJob.status, 'done');
  const appliedBytes = await readFile(join(songDir, 'renders', 'applied', 'master.wav'));
  assert.ok(appliedBytes.equals(await readFile(target.master_wav)), 'applying a candidate master must reproduce its master render');
});

test('consecutive MIDI writes undo one step at a time', async () => {
  const initial = await get(studio.base, '/api/midi?id=demo&track=keys');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data.to_json.notes.map((note) => note.pitch), [72, 48, 60]);

  const write1 = await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: [{ beat: 0, dur: 0.5, pitch: 60, vel: 100, ch: 0 }] });
  assert.equal(write1.status, 200);
  const write2 = await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: [{ beat: 0, dur: 0.5, pitch: 64, vel: 100, ch: 0 }] });
  assert.equal(write2.status, 200);
  const latest = await get(studio.base, '/api/midi?id=demo&track=keys');
  assert.deepEqual(latest.data.to_json.notes.map((note) => note.pitch), [64]);

  const undo1 = await post(studio.base, '/api/undo', { id: 'demo' });
  assert.equal(undo1.status, 200);
  const back1 = await get(studio.base, '/api/midi?id=demo&track=keys');
  assert.deepEqual(back1.data.to_json.notes.map((note) => note.pitch), [60], 'one undo must step back exactly one MIDI write');
  const undo2 = await post(studio.base, '/api/undo', { id: 'demo' });
  assert.equal(undo2.status, 200);
  const back2 = await get(studio.base, '/api/midi?id=demo&track=keys');
  assert.deepEqual(back2.data.to_json.notes.map((note) => note.pitch), [72, 48, 60], 'a second undo must step back to the previous MIDI write');

  const redo = await post(studio.base, '/api/redo', { id: 'demo' });
  assert.equal(redo.status, 200);
  const forward = await get(studio.base, '/api/midi?id=demo&track=keys');
  assert.deepEqual(forward.data.to_json.notes.map((note) => note.pitch), [60]);
});

function startMcp({ dataDir }) {
  const script = join(pluginRoot, 'miniapp', 'node', 'pawmusic-mcp.mjs');
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, PAWMUSIC_STUDIO_DATA: dataDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = pending.get(message.id);
      if (entry) {
        pending.delete(message.id);
        entry.resolve(message);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', () => {});
  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('MCP request timed out: ' + method));
        }, 120000);
        pending.set(id, {
          resolve: (message) => {
            clearTimeout(timer);
            resolve(message);
          },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    async close() {
      child.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            /* already gone */
          }
          resolve();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

test('MCP studio_master_candidates lists, renders, ranks and re-reads candidates', async () => {
  const mcpData = join(temp, 'mcp-data');
  await mkdir(mcpData, { recursive: true });
  await writeFile(join(mcpData, 'config.json'), JSON.stringify({ engine: repoRoot, python, songs: [{ id: 'demo', dir: songDir }], plugins: [] }, null, 2) + '\n', 'utf8');
  const session = startMcp({ dataDir: mcpData });
  try {
    const init = await session.request('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.result.serverInfo.name, 'pawmusic');
    const list = await session.request('tools/list', {});
    const tool = list.result.tools.find((entry) => entry.name === 'studio_master_candidates');
    assert.ok(tool, 'studio_master_candidates must be listed');
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['read', 'songId', 'strategies', 'tag']);

    const called = await session.request('tools/call', {
      name: 'studio_master_candidates',
      arguments: {
        songId: 'demo',
        tag: 'mcp',
        strategies: [{ id: 'quiet', label: 'Quiet', master: { normalize: true, loudness_target_lufs: -22, true_peak_ceiling_dbtp: -1 } }],
      },
    });
    assert.equal(called.result.isError, false, called.result.content[0] && called.result.content[0].text);
    const data = JSON.parse(called.result.content[0].text);
    assert.equal(data.tag, 'mcp');
    assert.deepEqual(data.candidates.map((candidate) => candidate.id).sort(), ['baseline', 'quiet']);
    assert.equal(data.ranking.mode, 'targeted');
    assert.ok(data.ranking.formula.includes('target_error_lu'));
    const quiet = data.candidates.find((candidate) => candidate.id === 'quiet');
    assert.ok(Math.abs(quiet.measurements.integrated_lufs - (-22)) < 1.0, 'quiet should hit -22 LUFS, got ' + quiet.measurements.integrated_lufs);

    const reread = await session.request('tools/call', { name: 'studio_master_candidates', arguments: { songId: 'demo', tag: 'mcp', read: true } });
    assert.equal(reread.result.isError, false);
    assert.deepEqual(JSON.parse(reread.result.content[0].text), data);

    const missing = await session.request('tools/call', { name: 'studio_master_candidates', arguments: { songId: 'demo', tag: 'no-such-tag', read: true } });
    assert.equal(missing.result.isError, true);
  } finally {
    await session.close();
  }
});
