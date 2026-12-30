import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanup, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

for (const enabled of [false, true]) {
  test('local worker test adapter enabled = ' + enabled, async () => {
    const dataDir = await tempDir('paw-worker-');
    const saved = process.env.PAWMUSIC_ENABLE_TEST_ENGINE;
    let studio;
    try {
      if (enabled) process.env.PAWMUSIC_ENABLE_TEST_ENGINE = '1';
      else delete process.env.PAWMUSIC_ENABLE_TEST_ENGINE;
      studio = await startStudio({ dataDir, engine: repoRoot });
      const { status, data } = await post(studio.base, '/api/worker/local/start', {});
      assert.equal(status, 200);
      assert.equal(data.local.running, true);
      assert.equal(data.local.testEngine, enabled);
      assert.ok(data.local.models.length > 0);
      assert.equal(data.local.models.some((m) => m.name === 'test-stub'), enabled);
      const stopped = await post(studio.base, '/api/worker/local/stop', {});
      assert.equal(stopped.data.local.testEngine, false);
    } finally {
      if (saved === undefined) delete process.env.PAWMUSIC_ENABLE_TEST_ENGINE;
      else process.env.PAWMUSIC_ENABLE_TEST_ENGINE = saved;
      await studio?.close();
      await cleanup(dataDir);
    }
  });
}
