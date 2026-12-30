import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, makeSong, repoRoot, startMcp, tempDir } from './_harness.mjs';

// Which folder the connector takes its song list from, under a home of its own.
async function songsSeen({ shared, host, env = () => ({}) }) {
  const home = await tempDir('paw-data-dir-');
  const python = findPython();
  const folders = {
    shared: join(home, '.pawmusic', 'studio'),
    host: join(home, '.minimax', 'v2', 'plugin-data', 'liveboards', 'pawmusic'),
    empty: join(home, 'host-hands-over'),
  };
  for (const [name, wanted] of [['shared', shared], ['host', host]]) {
    if (!wanted) continue;
    const dir = join(home, 'songs', name);
    await makeSong({ python, root: dir, name, bpm: 120, bars: 1, tracks: [] });
    await mkdir(folders[name], { recursive: true });
    await writeFile(join(folders[name], 'config.json'), JSON.stringify({ engine: repoRoot, python, songs: [{ id: name, dir }], plugins: [] }));
  }
  const mcp = startMcp({ env: { PAWMUSIC_STUDIO_DATA: '', MINIMAX_PLUGIN_DATA: '', PLUGIN_DATA: '', HOME: home, USERPROFILE: home, ...env(folders) } });
  try {
    await mcp.request('initialize', { protocolVersion: '2025-11-25' });
    const res = await mcp.request('tools/call', { name: 'studio_status', arguments: {} });
    const text = res.result.content[0].text;
    const made = Object.fromEntries(Object.entries(folders).map(([name, dir]) => [name, existsSync(dir)]));
    return { songs: res.result.isError ? null : JSON.parse(text).songs.map((song) => song.id), made };
  } finally {
    await mcp.close();
    await cleanup(home);
  }
}

test('the shared folder is taken before a MiniMax plug-in folder', async () => {
  assert.deepEqual((await songsSeen({ shared: true, host: true })).songs, ['shared']);
});

test('the shared folder is taken before the folder a host hands over', async () => {
  assert.deepEqual((await songsSeen({ shared: true, host: true, env: (f) => ({ PLUGIN_DATA: f.host }) })).songs, ['shared']);
});

test('a song list that only a host folder has stays in use', async () => {
  assert.deepEqual((await songsSeen({ host: true })).songs, ['host']);
  assert.deepEqual((await songsSeen({ host: true, env: (f) => ({ MINIMAX_PLUGIN_DATA: f.host }) })).songs, ['host']);
});

test('a new install under a host that hands over a folder starts in the shared one', async () => {
  const { made } = await songsSeen({ env: (f) => ({ PLUGIN_DATA: f.empty }) });
  assert.deepEqual([made.shared, made.empty], [true, false]);
  assert.deepEqual((await songsSeen({ shared: true, env: (f) => ({ PLUGIN_DATA: f.empty }) })).songs, ['shared']);
});

test('PAWMUSIC_STUDIO_DATA still decides', async () => {
  assert.deepEqual((await songsSeen({ shared: true, host: true, env: (f) => ({ PAWMUSIC_STUDIO_DATA: f.host }) })).songs, ['host']);
});
