import assert from 'node:assert/strict';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { cleanup, dashboard, findPython, get, makeSong, pluginRoot, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';
import { studioChange } from '../miniapp/node/cocreation.mjs';
import { start } from '../miniapp/node/server.mjs';
import { traceTool } from '../miniapp/node/learn-mcp.mjs';

const json = async (path) => JSON.parse(await readFile(path, 'utf8'));

test('Windows setup checks out current source and retains the locked asset release', async () => {
  const guide = await readFile(join(repoRoot, 'STUDIO.md'), 'utf8');
  const lock = await json(join(repoRoot, 'studio.lock.json'));
  assert.equal(lock.tag, 'studio-win64-1');
  assert.match(guide, /^git clone --branch main .* studio\s*$/m);
  assert.ok(!guide.includes("gh auth"));
  assert.ok(!guide.includes('--branch ' + lock.tag));
});

test('Codex marketplace starts the bundled connector and shares a single Studio with another client', async () => {
  const catalog = await json(join(repoRoot, '.agents/plugins/marketplace.json'));
  const entry = catalog.plugins.find((item) => item.name === 'pawmusic');
  assert.equal(resolve(repoRoot, entry.source.path), pluginRoot);
  const plugin = await json(join(pluginRoot, 'plugin.json'));
  const miniMax = await json(join(pluginRoot, '.minimax-plugin/plugin.json'));
  assert.equal(miniMax.version, plugin.version, 'MiniMax and Codex must ship the same release');
  assert.equal(plugin.name, entry.name);
  assert.ok((await stat(join(pluginRoot, plugin.extensions['com.openai'].interface.logo))).isFile());
  assert.match(await readFile(join(pluginRoot, 'skills/pawmusic-studio/SKILL.md'), 'utf8'), /studio_open/);
  const server = (await json(join(pluginRoot, 'mcp.json'))).mcpServers.pawmusic;
  assert.equal(server.type, 'stdio');
  assert.equal(server.command, 'node');
  const args = server.args.map((arg) => arg.replace('${PLUGIN_ROOT}', pluginRoot));
  const mcpData = await tempDir('paw-codex-');
  const owner = startMcp({ mcpData, args });
  const guest = startMcp({ mcpData });
  async function call(client, name, params = {}) {
    const { result } = await client.request('tools/call', { name, arguments: params });
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  try {
    const { result } = await owner.request('initialize', { protocolVersion: '2025-11-25' });
    assert.equal(result.serverInfo.version, plugin.version);
    assert.match(result.instructions, /^Co-create in the open pawmusic Studio/);
    assert.match(result.instructions, /Never use shell scripts/);
    const [opened, second] = await Promise.all([call(owner, 'studio_open'), call(owner, 'studio_open')]);
    assert.deepEqual(opened, second);
    assert.equal(opened.owned, true);
    assert.match(opened.url, /^http:\/\/127\.0\.0\.1:\d+\/dashboard$/);
    assert.match(await (await fetch(opened.url)).text(), /pawmusic Studio/);
    assert.deepEqual(await call(guest, 'studio_open'), { url: opened.url, owned: false });
    assert.deepEqual(await call(guest, 'studio_close'), { closed: false });
    assert.ok((await fetch(opened.url)).ok);
    assert.deepEqual(await call(owner, 'studio_close'), { closed: true });
    await assert.rejects(stat(join(mcpData, 'session.json')), { code: 'ENOENT' });
    const config = await call(owner, 'studio_action', { action: 'get.config' });
    assert.deepEqual(config.songs, []);
    await assert.rejects(stat(join(mcpData, 'session.json')), { code: 'ENOENT' });
  } finally {
    await Promise.all([owner.close(), guest.close()]);
    await cleanup(mcpData);
  }
});

test('Codex distinguishes reads and dashboard controls from song changes and auditions', () => {
  const action = (action, args = {}) => studioChange('studio_action', { action, args: { id: 'demo', ...args } });
  for (const name of ['get.song', 'get.context', 'levels', 'transport', 'compare', 'midi.review', 'batch.plan']) assert.equal(action(name), null, name);
  for (const name of ['midi', 'track.fx', 'song.set', 'render', 'generate', 'tools.try', 'tools.masters', 'command', 'undo', 'snapshot', 'export']) assert.equal(action(name).id, 'demo', name);
  assert.equal(action('levels', { lanes: {} }).id, 'demo');
  assert.equal(action(' render ').id, 'demo');
  assert.equal(action('recover').dashboardOnly, true);
  assert.equal(action('command', { operation: 'project.init', id: undefined }).dashboardOnly, true);
  assert.equal(action('command', { operation: 'remote.status', id: undefined }), null);
  assert.throws(() => action('command', { id: undefined, fields: { song_dir: 'offscreen' } }), { code: 'song_required' });
  for (const name of ['studio_sections', 'studio_master_reference', 'plugin_status', 'studio_master_candidates']) assert.equal(studioChange(name, { songId: 'demo', read: true }), null);
  for (const name of ['studio_write_midi', 'studio_render', 'studio_sections', 'studio_master_candidates', 'plugin_route', 'plugin_rollback']) assert.equal(studioChange(name, { songId: 'demo', sections: [] }).id, 'demo');
});

test('Codex can run the engine commands that only read, and no card claims a change for them', () => {
  const command = (operation, more = {}) => studioChange('studio_action', { action: 'command', args: { operation, ...more } });
  for (const operation of ['studio.plan', 'studio.check', 'perform.list', 'samples.list', 'ingest.devices', 'midi.inspect', 'midi.validate']) assert.equal(command(operation), null, operation);
  for (const operation of ['project.status', 'project.log', 'project.branches', 'project.verify-locks', 'takes.list']) assert.equal(command(operation, { id: 'demo' }), null, operation);
  assert.equal(command('project.memory', { id: 'demo' }), null);
  assert.equal(command('project.memory', { id: 'demo', fields: { append: 'kept the chorus' } }).id, 'demo');
  assert.equal(command('project.set-tempo', { id: 'demo' }).id, 'demo');
  assert.equal(command('recover').dashboardOnly, true);
  for (const operation of ['midi.from-json', 'perform.play', 'daw.render', 'studio.install']) assert.throws(() => command(operation), { code: 'song_required' }, operation);
});

test('a short-lived Studio runtime that closes leaves the open Studio recording, so Codex still edits', async () => {
  const temp = await tempDir('paw-codex-flag-');
  const dataDir = join(temp, 'data');
  const flag = join(dataDir, 'follow', 'on');
  let studio, older;
  const quiet = { info() {}, warn() {}, error() {} };
  const recording = async () => {
    for (let i = 0; i < 100; i++) {
      try { return JSON.parse(await readFile(flag, 'utf8')).session; } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
    }
    assert.fail('Studio never recorded');
  };
  try {
    studio = await startStudio({ dataDir, engine: repoRoot, songs: [] });
    const first = await recording();
    const headless = await start({ dataDir, pluginRoot, logger: quiet, headless: true, apiToken: 'b'.repeat(64), listen: { host: '127.0.0.1', port: 0 }, signal: new AbortController().signal });
    await headless.dispose();
    assert.equal(await recording(), first);
    older = studio;
    studio = await startStudio({ dataDir, engine: repoRoot, songs: [] });
    for (let i = 0; i < 100 && (await recording()) === first; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    const second = await recording();
    assert.notEqual(second, first);
    await older.close();
    older = null;
    assert.equal(await recording(), second);
    await studio.close();
    studio = null;
    await assert.rejects(stat(flag), { code: 'ENOENT' });
  } finally {
    await older?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('Codex edits with only the desktop window open, and refuses when the window shows something else', async () => {
  const temp = await tempDir('paw-codex-window-');
  const dataDir = join(temp, 'data');
  const dir = join(temp, 'song');
  let studio, mcp, stop = false, poll;
  try {
    await makeSong({ python: findPython(), root: dir, tracks: [{ id: 'bass' }] });
    studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir }] });
    const { key } = await json(join(dataDir, 'window.json'));
    let shows = 'demo';
    let unsaved = false;
    const window = async (method, path, body) => (await fetch(studio.base + path, {
      method, redirect: 'error', headers: { authorization: 'Window ' + key, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })).json();
    const next = '/api/session/next?client=window-12345678&kind=window';
    await window('GET', next);
    poll = (async () => {
      while (!stop) {
        const request = await window('GET', next);
        if (!request.id) { await new Promise((resolve) => setTimeout(resolve, 50)); continue; }
        const result = request.type === 'context'
          ? { version: 1, tab: { tab: 'window-12345678', load: '1', songId: shows, visible: true, focused: true, comparing: false }, song: { id: shows }, passage: null,
              pending: { unsavedNotes: unsaved, saveFailed: false, loading: false }, ambiguity: request.body.id && request.body.id !== shows ? ['different-song-open'] : [] }
          : { saved: true };
        await window('POST', '/api/session/reply', { id: request.id, client: 'window-12345678', result });
      }
    })();
    mcp = startMcp({ mcpData: dataDir, args: [join(pluginRoot, 'miniapp/node/pawmusic-mcp.mjs'), '--codex'] });
    const gain = async (db) => (await mcp.request('tools/call', { name: 'studio_action', arguments: { action: 'track.update', args: { id: 'demo', track: 'bass', gain_db: db } } })).result;
    const bass = async () => (await json(join(dir, 'song.json'))).tracks.bass.gain_db;
    const first = await gain(-4);
    assert.equal(first.isError, false, first.content[0].text);
    assert.equal(await bass(), -4);
    shows = 'another-song';
    assert.equal((await gain(-5)).structuredContent.error.code, 'studio_required');
    shows = 'demo';
    unsaved = true;
    assert.equal((await gain(-6)).structuredContent.error.code, 'studio_required');
    assert.equal(await bass(), -4);
  } finally {
    stop = true;
    await poll;
    await mcp?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('a lost final acknowledgement still answers short', async () => {
  const dataDir = await tempDir('paw-codex-short-');
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = (data) => res.end(JSON.stringify(data));
    if (req.url === '/api/session') return reply({ session: 'test' });
    if (req.url.startsWith('/api/context')) return reply({ connected: true, song: { id: 'demo' }, tab: { songId: 'demo', visible: true } });
    if (req.url === '/api/follow/say') return reply({ shown: true });
    if (req.url === '/api/undo') return reply({ undid: 'a change', state: { revision: 'r2', song: { notes: 'x'.repeat(20000) } } });
    if (JSON.parse(body).phase === 'finished') res.statusCode = 503;
    reply({});
  });
  let mcp;
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await mkdir(join(dataDir, 'follow'));
    await writeFile(join(dataDir, 'follow', 'on'), '');
    await writeFile(join(dataDir, 'session.json'), JSON.stringify({ port: server.address().port, session: 'test', token: 'a'.repeat(64) }));
    mcp = startMcp({ mcpData: dataDir, args: [join(pluginRoot, 'miniapp/node/pawmusic-mcp.mjs'), '--codex'] });
    const { result } = await mcp.request('tools/call', { name: 'studio_action', arguments: { action: 'undo', args: { id: 'demo' } } });
    assert.match(result.structuredContent.followWarning, /Do not repeat/, result.content[0].text);
    assert.equal(result.structuredContent.state.revision, 'r2');
    assert.equal(result.structuredContent.state.song, undefined);
  } finally {
    await mcp?.close();
    server.closeAllConnections();
    server.close();
    await cleanup(dataDir);
  }
});

test('Codex needs a live matching song and sends the Follow card before each change', async () => {
  const temp = await tempDir('paw-codex-follow-');
  const dataDir = join(temp, 'data');
  const dir = join(temp, 'song');
  let studio, board, mcp;
  try {
    await makeSong({ python: findPython(), root: dir, tracks: [{ id: 'bass' }] });
    const song = () => json(join(dir, 'song.json'));
    const before = await song();
    mcp = startMcp({ mcpData: dataDir, args: [join(pluginRoot, 'miniapp/node/pawmusic-mcp.mjs'), '--codex'] });
    const call = async (name, args) => (await mcp.request('tools/call', { name, arguments: args })).result;
    const update = () => call('studio_action', { action: 'track.update', args: { id: 'demo', track: 'bass', gain_db: -4 }, title: 'Tucking the bass in' });
    const add = () => call('studio_add_track', { songId: 'demo', track: 'keys', synth: 'pluck' });
    const blocked = async (run) => {
      const result = await run();
      assert.equal(result.structuredContent?.error?.code, 'studio_required', result.content[0].text);
      assert.deepEqual(await song(), before);
    };
    await blocked(update);
    await blocked(add);
    studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir }] });
    await blocked(update);
    board = await dashboard(studio.port);
    const show = (id, more = {}) => board.answer(() => ({ song: { id }, tab: { songId: id, visible: true }, ambiguity: [], ...more }));
    show('other');
    await blocked(update);
    await blocked(add);
    show('demo', { pending: { unsavedNotes: true } });
    await blocked(update);
    show('demo', { ambiguity: ['another-studio-tab'] });
    await blocked(add);
    show('demo', { tab: { songId: 'demo', visible: false } });
    await blocked(update);
    show('demo');
    for (const run of [update, add]) {
      const result = await run();
      assert.equal(result.isError, false, result.content[0].text);
    }
    const changed = await song();
    assert.equal(changed.tracks.bass.gain_db, -4);
    assert.ok(changed.tracks.keys);
    const { events } = (await get(studio.base, '/api/follow?id=demo')).data;
    const messages = events.filter((event) => event.kind === 'say');
    assert.equal(messages.length, 2);
    assert.equal(messages[0].doing, 'Tucking the bass in');
    assert.deepEqual(messages[0].tracks, ['bass']);
    assert.deepEqual(messages[1].tracks, ['keys']);
    for (const [i, action] of ['track.update', 'track.add'].entries()) {
      const step = events.find((event) => event.action === action && event.phase === 'finished' && event.ok);
      assert.ok(step?.seq > messages[i].seq, JSON.stringify(events));
      assert.ok(step.before && step.after && step.before !== step.after);
    }
  } finally {
    await board?.close();
    await mcp?.close();
    await studio?.close();
    await cleanup(temp);
  }
});

test('Codex refuses a missing Follow or trace acknowledgement and never repeats a completed edit', async () => {
  const dataDir = await tempDir('paw-codex-ack-');
  let fault = 'say';
  let ran = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = (data) => res.end(JSON.stringify(data));
    if (req.url === '/api/session') return reply({ session: 'test' });
    if (req.url === '/api/context?id=demo') return reply({ connected: true, song: { id: 'demo' }, tab: { songId: 'demo', visible: true } });
    if (req.url === '/api/follow/say') return reply({ shown: fault !== 'say' });
    if (JSON.parse(body).phase === fault) res.statusCode = 503;
    reply({});
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await mkdir(join(dataDir, 'follow'));
    await writeFile(join(dataDir, 'follow', 'on'), '');
    await writeFile(join(dataDir, 'session.json'), JSON.stringify({ port: server.address().port, session: 'test', token: 'a'.repeat(64) }));
    const change = () => traceTool({ coCreate: true, dataDir, name: 'studio_action', tools: [], args: { action: 'render', args: { id: 'demo' } } }, () => ({ applied: ++ran }));
    await assert.rejects(change, { code: 'studio_required' });
    fault = 'started';
    await assert.rejects(change, { code: 'studio_required' });
    assert.equal(ran, 0);
    fault = 'finished';
    const result = await change();
    assert.equal(result.applied, 1);
    assert.match(result.followWarning, /Do not repeat/);
    assert.equal(ran, 1);
  } finally {
    server.close();
    await cleanup(dataDir);
  }
});

test('a project Studio creates joins its song list, once', async () => {
  const temp = await tempDir('paw-codex-new-');
  const made = join(temp, 'made');
  const listed = join(temp, 'listed');
  await makeSong({ python: findPython(), root: listed, bars: 2, tracks: [] });
  const studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'kept', dir: listed }], python: findPython() });
  const init = async (dir) => {
    const response = await studio.fetch(studio.base + '/api/command', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'project.init', fields: { song_dir: dir, name: 'New', bars: 2 } }) });
    return { status: response.status, data: await response.json() };
  };
  const listedIn = async () => (await studio.fetch(studio.base + '/api/config').then((response) => response.json())).songs;
  try {
    await rm(listed, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    const already = await init(listed + '/');
    assert.equal(already.status, 200, JSON.stringify(already.data));
    assert.equal(already.data.id, 'kept');
    assert.deepEqual((await listedIn()).map((song) => song.id), ['kept']);
    const first = await init(made);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.id, 'made');
    assert.deepEqual((await listedIn()).map((song) => [song.id, song.dir]), [['kept', listed], ['made', made]]);
    assert.notEqual((await init(made)).status, 200, 'the engine refuses a folder with a song in it');
    assert.equal((await listedIn()).length, 2);
  } finally {
    await studio.close();
    await cleanup(temp);
  }
});
