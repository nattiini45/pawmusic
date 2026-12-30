import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, pluginRoot, rawRequest, repoRoot, startStudio, tempDir } from './_harness.mjs';

let studio;
let temp;
let root;

before(async () => {
  temp = await tempDir('pawmusic-static-');
  root = join(temp, 'plugin');
  const client = join(root, 'miniapp', 'client');
  const nodeDir = join(root, 'miniapp', 'node');
  await mkdir(client, { recursive: true });
  await mkdir(nodeDir, { recursive: true });
  await writeFile(join(nodeDir, 'pawmusic_helper.py'), '# stub helper\n', 'utf8');
  await writeFile(join(nodeDir, 'server.mjs'), 'SECRET SERVER FILE\n', 'utf8');
  await writeFile(join(nodeDir, 'secret.txt'), 'SECRET\n', 'utf8');
  await writeFile(join(nodeDir, 'seed-config.json'), JSON.stringify({ engine: '', python: '', songs: [] }), 'utf8');
  await writeFile(join(client, 'studio.js'), 'console.log("studio");\n', 'utf8');
  await writeFile(join(client, 'index.html'), '<!doctype html><title>studio</title>\n', 'utf8');
  await writeFile(join(client, 'extra-module.js'), 'export const extra = 1;\n', 'utf8');
  await writeFile(join(client, 'vendor.mjs'), 'export default 2;\n', 'utf8');
  await writeFile(join(client, 'data.json'), '{"ok":true}\n', 'utf8');
  await writeFile(join(client, 'notes.txt'), 'not allowed\n', 'utf8');
  studio = await startStudio({
    pluginRoot: root,
    dataDir: join(temp, 'data'),
    engine: repoRoot,
    python: findPython(),
    songs: [],
  });
});

after(async () => {
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('a new ES module under client/ is served with a JavaScript content type', async () => {
  const response = await fetch(studio.base + '/extra-module.js');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /^text\/javascript/);
  assert.equal(await response.text(), 'export const extra = 1;\n');
});

test('HEAD serves a new module without a body', async () => {
  const response = await fetch(studio.base + '/extra-module.js', { method: 'HEAD' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /^text\/javascript/);
  assert.equal(await response.text(), '');
});

test('new module extensions map to their content types', async () => {
  const mjs = await fetch(studio.base + '/vendor.mjs');
  assert.equal(mjs.status, 200);
  assert.match(mjs.headers.get('content-type') || '', /^text\/javascript/);
  assert.equal(await mjs.text(), 'export default 2;\n');
  const json = await fetch(studio.base + '/data.json');
  assert.equal(json.status, 200);
  assert.match(json.headers.get('content-type') || '', /^application\/json/);
});

test('existing STATIC entries keep working', async () => {
  const script = await fetch(studio.base + '/studio.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type') || '', /^text\/javascript/);
  const page = await fetch(studio.base + '/dashboard');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') || '', /^text\/html/);
});

test('traversal attempts return 404 and never leak node/', async () => {
  for (const rawPath of ['/../node/server.mjs', '/%2e%2e/node/server.mjs', '/client/../node/server.mjs', '/..\\node\\server.mjs', '/%2e%2e%2fnode%2fserver.mjs']) {
    const response = await rawRequest(studio.port, 'GET', rawPath);
    assert.equal(response.status, 404, rawPath + ' should be 404');
    assert.ok(!response.body.includes('SECRET'), rawPath + ' leaked a file outside client/');
  }
});

test('a linked directory inside client/ pointing outside is refused', async () => {
  const link = join(root, 'miniapp', 'client', 'external');
  // A Windows junction needs no developer-mode permission. Verify it works
  // before requesting the same file through Studio.
  await symlink(join(root, 'miniapp', 'node'), link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(await readFile(join(link, 'server.mjs'), 'utf8'), /SECRET/);
  const response = await rawRequest(studio.port, 'GET', '/external/server.mjs');
  assert.equal(response.status, 404);
  assert.ok(!response.body.includes('SECRET'));
});

test('an extension outside the allowlist is refused', async () => {
  const response = await rawRequest(studio.port, 'GET', '/notes.txt');
  assert.equal(response.status, 404);
});
