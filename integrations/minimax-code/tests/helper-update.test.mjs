import assert from 'node:assert/strict';
import { appendFile, cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as lib from '../miniapp/node/lib.mjs';
import { cleanup, findPython, pluginRoot, tempDir } from './_harness.mjs';

// The helper's own answer to a command it doesn't know: enough to see which process gave it.
const refused = (helper) => helper.request('not_a_command', { read: true }).catch((error) => error.code);

test('a helper whose files were updated is replaced and the request still answered', async () => {
  const dir = await tempDir('pawmusic-update-');
  const helper = new lib.Helper({ pluginRoot: dir, config: () => ({ python: findPython() }) });
  try {
    await cp(join(pluginRoot, 'miniapp/node'), join(dir, 'miniapp/node'), { recursive: true });
    await mkdir(join(dir, 'miniapp/client'), { recursive: true });
    await cp(join(pluginRoot, 'miniapp/client/machines.json'), join(dir, 'miniapp/client/machines.json'));
    assert.equal(await refused(helper), 'unknown_command');
    const before = helper.child.pid;
    assert.equal(await refused(helper), 'unknown_command');
    assert.equal(helper.child.pid, before);

    await appendFile(join(dir, 'miniapp/node/mix_tools.py'), '\n');
    // Both are already waiting at the old helper when it finds out.
    assert.deepEqual(await Promise.all([refused(helper), refused(helper)]), ['unknown_command', 'unknown_command']);
    assert.notEqual(helper.child.pid, before);
    assert.ok(lib.updates.at > 0);
  } finally {
    helper.dispose();
    await cleanup(dir);
  }
});

test('late reads and their dedicated workers cannot restart a closed Studio', async () => {
  const life = new AbortController();
  let starts = 0;
  const helper = new lib.Helper({ pluginRoot, config: () => { starts++; return { python: findPython() }; }, lifetime: life.signal });
  try {
    assert.equal(await refused(helper), 'unknown_command');
    const before = starts;
    life.abort();
    helper.dispose();
    assert.equal(await refused(helper), 'helper_stopped');
    await assert.rejects(helper.request('clip_print'), { code: 'helper_stopped' });
    await assert.rejects(helper.restore({}, 'before'), { code: 'helper_stopped' });
    assert.equal(starts, before);
    assert.equal(helper.child, null);
    assert.equal(helper.workers.size, 0);
    assert.equal(helper.pending.size, 0);
  } finally { helper.dispose(); }
});

test('closing Studio during interpreter selection cancels the pending start', async () => {
  const life = new AbortController();
  const helper = new lib.Helper({ pluginRoot, config: () => ({ python: findPython() }), lifetime: life.signal });
  try {
    const starting = refused(helper);
    life.abort();
    assert.equal(await starting, 'helper_stopped');
    assert.equal(helper.child, null);
  } finally { helper.dispose(); }
});
