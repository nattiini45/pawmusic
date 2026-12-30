// One Studio per data folder, however many programs open it at once.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { execute, openStudio } from '../miniapp/node/session.mjs';
import { claimStudio } from '../miniapp/node/studio-claim.mjs';
import { cleanup, pluginRoot, tempDir } from './_harness.mjs';

const logger = { info() {}, warn() {}, error() {} };

test('two programs that open Studio at the same moment share one', async () => {
  const temp = await tempDir('paw-one-studio-');
  const context = { dataDir: join(temp, 'data'), pluginRoot, logger };
  const opened = [];
  try {
    opened.push(...await Promise.all([openStudio(context), openStudio(context)]));
    assert.equal(opened[0].url, opened[1].url);
    assert.equal(opened.filter((studio) => studio.dispose).length, 1);
    // A later opener joins too, and a closed Studio gives the folder back.
    assert.equal((await openStudio(context)).url, opened[0].url);
    await opened.find((studio) => studio.dispose).dispose();
    const again = await openStudio(context);
    assert.ok(again.dispose);
    await again.dispose();
  } finally {
    await cleanup(temp);
  }
});

test('the claim of a program that ends without closing is free again', async () => {
  const temp = await tempDir('paw-claim-');
  const dataDir = join(temp, 'data');
  const module = pathToFileURL(join(pluginRoot, 'miniapp/node/studio-claim.mjs')).href;
  const holder = spawn(process.execPath, ['--input-type=module', '-e',
    `import { claimStudio } from ${JSON.stringify(module)}; await claimStudio(${JSON.stringify(dataDir)}); console.log('held'); setInterval(() => {}, 1000);`],
  { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    assert.equal(await claimStudio(dataDir), undefined);
    const gone = new Promise((resolve) => holder.once('exit', resolve));
    holder.kill('SIGKILL');
    await gone;
    const release = await claimStudio(dataDir);
    assert.equal(typeof release, 'function');
    release();
  } finally {
    holder.kill('SIGKILL');
    await cleanup(temp);
  }
});
