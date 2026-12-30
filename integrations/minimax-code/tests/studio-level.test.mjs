// The window level is published once in miniapp/studio.json, packaged with the
// MiniMax app, and served by a running Studio in GET /api/session.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, get, pluginRoot, repoRoot, startStudio, tempDir } from './_harness.mjs';

test('the window level is four in studio.json, in the MiniMax package list and in /api/session', async () => {
  const level = JSON.parse(await readFile(join(pluginRoot, 'miniapp', 'studio.json'), 'utf8'));
  assert.deepEqual(level, { window: 4 });
  const manifest = JSON.parse(await readFile(join(pluginRoot, 'miniapp', 'miniapp.json'), 'utf8'));
  const artifacts = Object.values(manifest.artifacts).flat();
  assert.ok(artifacts.includes('./miniapp/studio.json'), 'MiniMax packaging carries miniapp/studio.json');

  const temp = await tempDir('paw-level-');
  const dataDir = join(temp, 'data');
  const studio = await startStudio({ dataDir, engine: repoRoot });
  try {
    const session = await get(studio.base, '/api/session');
    assert.equal(session.status, 200, JSON.stringify(session.data));
    assert.equal(session.data.window, 4);
    assert.equal(session.data.session, JSON.parse(await readFile(join(dataDir, 'session.json'), 'utf8')).session);
  } finally {
    await studio.close();
  }
  try {
    const oldRoot = join(temp, 'old-plugin');
    const oldStudio = await startStudio({ pluginRoot: oldRoot, dataDir: join(temp, 'old-data'), engine: repoRoot, python: findPython() });
    try {
      const session = await get(oldStudio.base, '/api/session');
      assert.equal(session.status, 200);
      assert.equal('window' in session.data, false, 'no file means older than level 1');
    } finally {
      await oldStudio.close();
    }
  } finally {
    await cleanup(temp);
  }
});
