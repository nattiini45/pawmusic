import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { actions } from '../miniapp/client/actions.mjs';
import { alignedTime, matchGain } from '../miniapp/client/version-time.js';
import { cleanup, findPython, get, makeSong, pluginRoot, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

test('registration covers every public API route and detects a missing registration', async () => {
  const source = (await Promise.all(['server.mjs', 'versions-routes.mjs', 'clip-routes.mjs', 'note-check-routes.mjs'].map((name) => readFile(join(pluginRoot, 'miniapp/node', name), 'utf8')))).join('\n');
  const required = new Set([...source.matchAll(/method === '(GET|POST)'.*?path === '(\/api\/[^']+)'/g)]
    // The model command route stays out of the agent catalog: it plants a
    // command line the local worker runs, so only the dashboard can set it.
    // Two routes stay out of the agent catalog: the model runtime setting and
    // the config route that decides which paths the studio operates on.
    // The upload route takes a sound file's bytes from the page; an agent names the file in clip/edit.
    .filter(([, method, path]) => !path.startsWith('/api/session') && path !== '/api/models/command' && path !== '/api/clip/file' && !(method === 'POST' && path === '/api/config')).map(([, method, path]) => method + ' ' + path));
  const check = (entries) => assert.deepEqual(new Set(entries.map(({ method, path }) => method + ' ' + path)), required);
  assert.ok(required.size > 60);
  assert.throws(() => check(actions.filter((entry) => entry.name !== 'export')), assert.AssertionError);
  check(actions);
});

test('compare uses the same beat at native speed and only attenuates', () => {
  const a = { bpm: 120, meter: [4, 4], lufs: -11, startBar: 2 };
  const b = { bpm: 90, meter: [4, 4], lufs: -17 };
  assert.equal(alignedTime(2, a, b, 'beats'), 8);
  assert.equal(alignedTime(2, a, b, 'seconds'), 2);
  assert.equal(matchGain(a, [a, b]), 10 ** (-6 / 20));
  assert.equal(matchGain(b, [a, b]), 1);
  assert.equal(matchGain(a, [a, { lufs: null }]), 1);
});

test('Studio, MCP and headless commands share songs, real exports, pins and isolation', async () => {
  const temp = await tempDir('paw-parity-');
  const root = join(temp, 'song');
  const dataDir = join(temp, 'data');
  const python = findPython();
  let studio, mcp;
  try {
    await makeSong({ python, root, bars: 2, tracks: [{ id: 'keys', notes: [{ beat: 0, dur: 1, pitch: 60, vel: 100 }] }] });
    studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
    mcp = startMcp({ mcpData: dataDir });
    const run = async (action, args = {}) => {
      const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args } });
      assert.equal(res.result.isError, false, res.result.content[0].text);
      return JSON.parse(res.result.content[0].text);
    };
    const catalog = await run('list');
    assert.deepEqual(catalog.actions, actions);
    const registry = await run('get.commands');
    for (const op of ['ingest.record', 'project.branch', 'daw.export-dawproject', 'daw.export-mmp', 'recover', 'midi.merge', 'remote.transcribe']) assert.ok(registry[op]);
    const status = await run('command', { operation: 'project.status', fields: { json: true }, id: 'demo' });
    assert.equal(status.result.bpm, 120);
    const refused = await post(studio.base, '/api/command', { operation: 'unlisted', fields: {} });
    assert.notEqual(refused.status, 200);
    const one = await run('snapshot', { id: 'demo', message: 'First mix' });
    assert.ok(one.audio, JSON.stringify(one));
    const audio = await run('get.audio', { id: 'demo', kind: 'version', name: one.audio, data: true });
    assert.equal(Buffer.from(audio.base64, 'base64').toString('ascii', 0, 4), 'RIFF');
    const before = await get(studio.base, '/api/compare?id=demo');
    assert.deepEqual(before.data.pins, [one.commit]);
    for (const format of ['dawproject', 'mmp']) {
      const exported = await run('export', { id: 'demo', format });
      assert.equal((await stat(exported.output)).size, exported.bytes);
      assert.ok(exported.bytes > 150);
    }
    const render = await run('get.render', { id: 'demo', tag: 'studio' });
    assert.equal(render.receipt.vst_host.mode, 'process');
    const raw = await run('get.raw', { id: 'demo', tag: 'studio' });
    assert.equal(raw.tracks.keys.raw, render.receipt.raw_files.keys);
    await studio.close();
    studio = null;
    const updated = await run('track.update', { id: 'demo', track: 'keys', gain_db: -4 });
    assert.ok(updated);
    const second = await run('snapshot', { id: 'demo', message: 'Second mix' });
    assert.notEqual(one.audio, second.audio);
    const pin = await run('compare', { id: 'demo', action: 'switch', ref: one.commit });
    assert.equal(pin.audio, one.audio);
    assert.deepEqual(pin.pins, [one.commit, second.commit]);
    const fork = await run('snapshot.restore', { id: 'demo', ref: one.commit });
    assert.match(fork.branch, /^version-/);
    const all = await run('get.snapshots', { id: 'demo' });
    assert.ok(all.snapshots.some((s) => s.commit === second.commit));
  } finally {
    await mcp?.close();
    await studio?.close();
    await cleanup(temp);
  }
});
