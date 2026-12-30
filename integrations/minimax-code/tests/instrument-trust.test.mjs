import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, makeSong, post, rawRequest, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

test('Studio and MCP enforce configured instrument folders and pick up revocation', async () => {
  const temp = await tempDir('studio-instruments-');
  const dataDir = join(temp, 'data'), root = join(temp, 'song');
  const trusted = join(temp, 'trusted'), sibling = join(temp, 'trusted-other');
  let studio, mcp;
  try {
    await mkdir(trusted);
    await mkdir(sibling);
    await symlink(sibling, join(trusted, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await makeSong({ python: findPython(), root, tracks: [{ id: 'keys' }] });
    studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: root }], plugins: [trusted] });
    mcp = startMcp({ mcpData: dataDir });
    const set = (type, path) => post(studio.base, '/api/track/engine', { id: 'demo', track: 'keys', type, path });
    const before = () => readFile(join(root, 'song.json'), 'utf8');
    for (const type of ['vst3', 'sfz']) {
      const file = 'fixture.' + type;
      for (const dir of [trusted, sibling]) await writeFile(join(dir, file), 'inert');
      const original = await before();
      for (const dir of [sibling, join(trusted, 'linked')]) {
        const res = await set(type, join(dir, file));
        assert.equal(res.status, 400, JSON.stringify(res.data));
        assert.equal(await before(), original);
      }
      const assign = (where) => mcp.request('tools/call', { name: 'studio_set_engine',
        arguments: { songId: 'demo', track: 'keys', type, path: join(where, file) } });
      assert.equal((await assign(sibling)).result.isError, true);
      assert.equal((await assign(trusted)).result.isError, false);
      assert.equal((await set(type, join(trusted, file))).status, 200);
    }
    const settings = { engine: repoRoot, songs: [root], plugins: [] };
    // The config route decides which paths the studio operates on, so it takes
    // the dashboard session.
    const nav = await rawRequest(studio.port, 'GET', '/dashboard', { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
    const cookie = nav.headers['set-cookie'][0].split(';')[0];
    const saved = await fetch(studio.base + '/api/config', { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', cookie, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify(settings) });
    assert.equal(saved.status, 200);
    assert.equal((await set('sfz', join(trusted, 'fixture.sfz'))).status, 400);
    const response = await mcp.request('tools/call', { name: 'studio_set_engine',
      arguments: { songId: 'demo', track: 'keys', type: 'sfz', path: join(trusted, 'fixture.sfz') } });
    assert.equal(response.result.isError, true);
  } finally {
    await mcp?.close();
    await studio?.close();
    await cleanup(temp);
  }
});
