import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, makeStubSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

test('the generic command route refuses a billed remote start without the typed confirmation', async () => {
  const temp = await tempDir('studio-remote-');
  const dataDir = join(temp, 'data');
  const empty = join(temp, 'bin');
  await mkdir(empty);
  const app = await startStudio({ dataDir, engine: repoRoot });
  // With no colab CLI on the PATH the engine cannot allocate a VM, so the
  // route's decision is the only thing this test can observe. The engine
  // helper starts on the first request and inherits this environment.
  const savedPath = process.env.PATH;
  process.env.PATH = empty;
  try {
    const start = await post(app.base, '/api/command', { operation: 'remote.start', fields: { session: 'pawmusic' } });
    assert.equal(start.status, 400, JSON.stringify(start.data));
    assert.equal(start.data.error.code, 'confirm_required');
    const dedicated = await post(app.base, '/api/worker/colab/start', { session: 'pawmusic' });
    assert.equal(dedicated.status, 400, JSON.stringify(dedicated.data));
    assert.equal(dedicated.data.error.code, 'confirm_required');
  } finally {
    await app.close();
    process.env.PATH = savedPath;
    await cleanup(temp);
  }
});

test('generating on Colab needs the typed START confirmation', async () => {
  const temp = await tempDir('studio-colab-');
  const dataDir = join(temp, 'data');
  const song = join(temp, 'song');
  await makeStubSong(song);
  const app = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: song }] });
  try {
    const generate = (extra) => post(app.base, '/api/generate', { id: 'demo', track: 'keys', role: 'generate', engine: 'test-stub', prompt: 'a part', where: 'colab', ...extra });
    for (const extra of [{}, { confirm: true }, { confirm: 'start' }]) {
      const result = await generate(extra);
      assert.equal(result.status, 400, JSON.stringify(result.data));
      assert.equal(result.data.error.code, 'confirm_required');
    }
  } finally {
    await app.close();
    await cleanup(temp);
  }
});
