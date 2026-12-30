// The licence terms a model runs under come from saved settings, never from a request.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startStudio, get, browserPost, tempDir, cleanup, repoRoot, findPython } from './_harness.mjs';

const serverSource = join(repoRoot, 'integrations', 'minimax-code', 'miniapp', 'node', 'server.mjs');
const NONCOMMERCIAL = 'yue2-3b';

async function studio() {
  const dataDir = await tempDir('pawlicence-');
  const started = await startStudio({ dataDir, engine: repoRoot, songs: [], python: findPython() });
  return { ...started, dataDir, close: async () => { await started.close(); await cleanup(dataDir); } };
}

function model(plan, name) {
  const found = (plan.models || []).find((item) => item.name === name);
  assert.ok(found, 'the plan lists ' + name + ': ' + (plan.models || []).map((item) => item.name).join(', '));
  return found;
}

async function savedConfig(dataDir) {
  return JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8'));
}

test('an existing configuration without a licence field keeps today\'s behaviour', async () => {
  const s = await studio();
  try {
    const config = (await get(s.base, '/api/config')).data;
    assert.deepEqual(config.licence, { policy: 'commercial', allow_conditional: false, allow_noncommercial: false });
    const plan = (await get(s.base, '/api/models')).data;
    assert.equal(plan.policy, 'commercial');
    assert.equal(plan.policy_source, 'default');
    assert.equal(model(plan, NONCOMMERCIAL).allowed, false);
  } finally {
    await s.close();
  }
});

test('saving settings persists the licence choice', async () => {
  const s = await studio();
  try {
    const saved = await browserPost(s.port, '/api/config', {
      engine: repoRoot,
      songs: [],
      plugins: [],
      licence: { policy: 'all', allow_conditional: true, allow_noncommercial: true },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual((await savedConfig(s.dataDir)).licence, { policy: 'all', allow_conditional: true, allow_noncommercial: true });
    assert.deepEqual((await get(s.base, '/api/config')).data.licence, { policy: 'all', allow_conditional: true, allow_noncommercial: true });
  } finally {
    await s.close();
  }
});

test('the saved choice is what the bridge uses', async () => {
  const s = await studio();
  try {
    await browserPost(s.port, '/api/config', {
      engine: repoRoot,
      songs: [],
      plugins: [],
      licence: { policy: 'all', allow_conditional: true, allow_noncommercial: true },
    });
    const plan = (await get(s.base, '/api/models')).data;
    assert.equal(plan.policy, 'all');
    assert.equal(plan.policy_source, 'saved');
    assert.equal(model(plan, NONCOMMERCIAL).allowed, true);
  } finally {
    await s.close();
  }
});

test('saving other settings keeps an existing licence choice', async () => {
  const s = await studio();
  try {
    await browserPost(s.port, '/api/config', {
      engine: repoRoot,
      songs: [],
      plugins: [],
      licence: { policy: 'all', allow_conditional: true, allow_noncommercial: true },
    });
    await browserPost(s.port, '/api/config', { engine: repoRoot, songs: [], plugins: [] });
    assert.deepEqual((await savedConfig(s.dataDir)).licence, { policy: 'all', allow_conditional: true, allow_noncommercial: true });
    const plan = (await get(s.base, '/api/models')).data;
    assert.equal(plan.policy_source, 'saved');
    assert.equal(model(plan, NONCOMMERCIAL).allowed, true);
  } finally {
    await s.close();
  }
});

test('a request cannot widen the licence policy', async () => {
  const s = await studio();
  try {
    const plain = (await get(s.base, '/api/models')).data;
    const widened = (await get(s.base, '/api/models?allowConditional=1&allowNoncommercial=1')).data;
    assert.equal(model(widened, NONCOMMERCIAL).allowed, false);
    assert.deepEqual(
      widened.models.map((item) => [item.name, item.allowed]),
      plain.models.map((item) => [item.name, item.allowed]),
    );
  } finally {
    await s.close();
  }
});

test('the server forwards no licence flags from a request and passes the data folder', async () => {
  const source = await readFile(serverSource, 'utf8');
  const forwarded = source.split('\n').filter((line) => line.includes('helper.request(') || line.includes('args: {'));
  assert.ok(forwarded.length > 0, 'the server still talks to the helper');
  for (const line of forwarded) {
    for (const pattern of ['allow_conditional', 'allow_noncommercial', 'allowConditional', 'allowNoncommercial', 'policy']) {
      assert.equal(line.includes(pattern), false, 'still forwards ' + pattern + ': ' + line.trim());
    }
  }
  const generate = source.slice(source.indexOf("path === '/api/generate'"), source.indexOf("path === '/api/worker/local/start'"));
  assert.equal(generate.includes('data_dir: context.dataDir'), true, 'generate forwards data_dir');
  const colab = source.slice(source.indexOf("path === '/api/worker/colab/start'"), source.indexOf("path === '/api/worker/colab/stop'"));
  assert.equal(colab.includes('data_dir: context.dataDir'), true, 'colab start forwards data_dir');
});
