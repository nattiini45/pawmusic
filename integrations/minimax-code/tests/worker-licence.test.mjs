// The saved licence choice must reach the local worker, and server redaction must not mangle text.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startStudio, get, post, browserPost, tempDir, cleanup, repoRoot, findPython } from './_harness.mjs';

const workerState = async (dataDir) => JSON.parse(await readFile(join(dataDir, 'worker', 'local_state.json'), 'utf8'));

async function submitJob(state, body) {
  const response = await fetch(state.url + '/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + state.token },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test('the saved licence choice governs the local worker', async () => {
  const dataDir = await tempDir('pawworkerlicence-');
  const studio = await startStudio({ dataDir, engine: repoRoot, songs: [], python: findPython() });
  try {
    const plan = (await get(studio.base, '/api/models')).data;
    const noncommercial = (plan.models || []).find((model) => model.commercial_ok === 'no');
    assert.ok(noncommercial, 'the plan lists a non-commercial model');

    await browserPost(studio.port, '/api/config', {
      engine: repoRoot,
      songs: [],
      plugins: [],
      licence: { policy: 'all', allow_conditional: true, allow_noncommercial: true },
    });
    assert.equal((await post(studio.base, '/api/worker/local/start', {})).status, 200);
    const permissive = await workerState(dataDir);
    assert.equal(permissive.policy, 'all');
    assert.equal((await get(studio.base, '/api/worker')).data.local.policy, 'all');

    await browserPost(studio.port, '/api/config', {
      engine: repoRoot,
      songs: [],
      plugins: [],
      licence: { policy: 'commercial', allow_conditional: false, allow_noncommercial: false },
    });
    const afterSave = (await get(studio.base, '/api/worker')).data;
    assert.equal(afterSave.local.running, false, 'saving a new choice stops the worker so it takes effect');

    assert.equal((await post(studio.base, '/api/worker/local/start', {})).status, 200);
    const strict = await workerState(dataDir);
    assert.equal(strict.policy, 'commercial');
    const refused = await submitJob(strict, { role: 'generate', engine: noncommercial.name, params: {}, upload_ids: [] });
    assert.equal(refused.status, 403, JSON.stringify(refused.data));
  } finally {
    await studio.close();
    await cleanup(dataDir);
  }
});

test('the server redacts configured folders without mangling ordinary text', async () => {
  const { redactPaths } = await import('../miniapp/node/server.mjs');
  const dirs = ['F:\\pawstudio\\engine', 'F:\\Temp\\song'];
  assert.equal(
    redactPaths('failed in F:\\pawstudio\\engine\\Tools\\paw.py and F:/Temp/song/renders/a.wav', dirs),
    'failed in <path>\\Tools\\paw.py and <path>/renders/a.wav',
  );
  assert.equal(redactPaths('a plain sentence with and/or text', dirs), 'a plain sentence with and/or text');
  assert.equal(redactPaths('the word Tempest stays', ['Temp']), 'the word Tempest stays');
});
