import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, pluginRoot, repoRoot, startStudio, tempDir } from './_harness.mjs';

const VERSION = '0.1.0-beta.26';
const vendor = join(pluginRoot, 'miniapp', 'client', 'vendor', 'ui-sdk');
const CONSUMER_ENTRIES = ['segmented-control', 'toggle', 'select', 'toolbar', 'listbox', 'collapsible'];
const SPECIFIER = /(?<![\w$."'`])(?:from|import)\s*\(?\s*(["'`])([^"'`\s]*)\1/g;
const DYNAMIC = /(?<![\w$."'`])import\s*\(/g;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

async function listFiles(dir, prefix = '') {
  const out = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) out.push(...await listFiles(dir, rel));
    else out.push(rel);
  }
  return out.sort();
}

// Relative module specifiers of one file, plus every dynamic import that is not a string literal.
function specifiers(source) {
  const found = [...source.matchAll(SPECIFIER)].map((match) => match[2]);
  const literalDynamic = [...source.matchAll(/(?<![\w$."'`])import\s*\(\s*["'`]/g)].length;
  return { found, computedDynamic: [...source.matchAll(DYNAMIC)].length - literalDynamic };
}

// Names the web.js loader imports from its sibling web/ folder.
function loaderNames(source) {
  const list = /`([a-z-]+(?:\.[a-z-]+)+)`\.split\(`\.`\)/.exec(source);
  return list ? list[1].split('.') : [];
}

// Every problem found in a vendored copy, compared with its own provenance record.
async function verifyVendor(dir) {
  const problems = [];
  const record = await readJson(join(dir, 'provenance.json'));
  const license = await readFile(join(dir, 'LICENSE')).catch(() => null);
  if (!license) problems.push('missing LICENSE');
  else if (sha256(license) !== record.license.sha256) problems.push('altered LICENSE');
  const browser = join(dir, 'browser');
  const actual = (await listFiles(browser)).map((rel) => 'browser/' + rel);
  const expected = Object.keys(record.files).sort();
  for (const rel of expected) if (!actual.includes(rel)) problems.push('missing ' + rel);
  for (const rel of actual) if (!expected.includes(rel)) problems.push('unexpected ' + rel);
  for (const rel of actual.filter((item) => expected.includes(item))) {
    const bytes = await readFile(join(dir, rel));
    if (sha256(bytes) !== record.files[rel]) problems.push('altered ' + rel);
    if (!rel.endsWith('.js')) continue;
    const source = bytes.toString('utf8');
    const { found, computedDynamic } = specifiers(source);
    if (rel === 'browser/web.js') {
      if (computedDynamic !== 1) problems.push('unexpected dynamic import in ' + rel);
      const names = loaderNames(source);
      if (!names.length) problems.push('no loader list in ' + rel);
      for (const name of names) if (!actual.includes('browser/web/' + name + '.js')) problems.push('loader target missing: ' + name);
    } else if (computedDynamic) problems.push('computed import in ' + rel);
    for (const spec of found) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        problems.push('non-relative import ' + JSON.stringify(spec) + ' in ' + rel);
        continue;
      }
      const target = posix.normalize(posix.join(posix.dirname(rel), spec));
      if (!target.startsWith('browser/')) problems.push('import leaves browser/: ' + spec + ' in ' + rel);
      else if (!actual.includes(target)) problems.push('unresolved import ' + spec + ' in ' + rel);
    }
  }
  return problems;
}

// The files a page loads after importing the given component entries.
async function closure(entries) {
  const seen = new Set();
  const queue = entries.map((name) => 'browser/web/' + name + '.js');
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const { found } = specifiers(await readFile(join(vendor, rel), 'utf8'));
    for (const spec of found) queue.push(posix.normalize(posix.join(posix.dirname(rel), spec)));
  }
  return [...seen].sort();
}

let studio;
let temp;

before(async () => {
  temp = await tempDir('pawmusic-ui-sdk-');
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, python: findPython(), songs: [] });
});

after(async () => {
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('the package pins both UI SDK packages exactly and installs nothing', async () => {
  const pkg = await readJson(join(pluginRoot, 'package.json'));
  assert.deepEqual(pkg.devDependencies, { '@ui-sdk/core': VERSION, '@ui-sdk/web': VERSION });
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.scripts, undefined);
  assert.equal(pkg.license, 'MIT');
  const record = await readJson(join(vendor, 'provenance.json'));
  assert.equal(record.packages['@ui-sdk/web'].version, VERSION);
  assert.equal(record.packages['@ui-sdk/core'].version, VERSION);
  for (const item of Object.values(record.packages)) {
    assert.match(item.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
    assert.match(item.sha256, /^[a-f0-9]{64}$/);
  }
});

test('the vendored browser build matches its record byte for byte and loads only its own files', async () => {
  assert.deepEqual(await verifyVendor(vendor), []);
  const record = await readJson(join(vendor, 'provenance.json'));
  assert.ok(Object.keys(record.files).includes('browser/web.js'));
  assert.ok(Object.keys(record.files).includes('browser/web.css'));
});

test('the verifier catches a missing, an altered, an extra and an off-origin file', async () => {
  const copy = join(temp, 'altered');
  await cp(vendor, copy, { recursive: true });
  const chunk = (await listFiles(join(copy, 'browser', 'web', 'chunks')))[0];
  const chunkPath = join(copy, 'browser', 'web', 'chunks', chunk);
  const bytes = await readFile(chunkPath);
  bytes[bytes.length - 1] ^= 1;
  await writeFile(chunkPath, bytes);
  await rm(join(copy, 'browser', 'web', 'toggle.js'));
  await writeFile(join(copy, 'browser', 'web', 'extra.js'), 'export {};\n');
  const entry = join(copy, 'browser', 'web', 'collapsible.js');
  await writeFile(entry, (await readFile(entry, 'utf8')) + 'import "https://ui-sdk.dev/web@0.js";\n');
  await writeFile(join(copy, 'LICENSE'), 'MIT\n');
  const problems = await verifyVendor(copy);
  assert.ok(problems.includes('altered browser/web/chunks/' + chunk), problems.join('\n'));
  assert.ok(problems.includes('missing browser/web/toggle.js'), problems.join('\n'));
  assert.ok(problems.includes('loader target missing: toggle'), problems.join('\n'));
  assert.ok(problems.includes('unexpected browser/web/extra.js'), problems.join('\n'));
  assert.ok(problems.includes('altered browser/web/collapsible.js'), problems.join('\n'));
  assert.ok(problems.includes('non-relative import "https://ui-sdk.dev/web@0.js" in browser/web/collapsible.js'), problems.join('\n'));
  assert.ok(problems.includes('altered LICENSE'), problems.join('\n'));
});

test('Studio serves each consumer entry and its whole import closure unchanged', async () => {
  const files = await closure(CONSUMER_ENTRIES);
  assert.ok(files.length > CONSUMER_ENTRIES.length);
  for (const rel of [...files, 'browser/web.js', 'browser/web.css']) {
    const response = await fetch(studio.base + '/vendor/ui-sdk/' + rel);
    assert.equal(response.status, 200, rel);
    const type = response.headers.get('content-type') || '';
    assert.match(type, rel.endsWith('.css') ? /^text\/css/ : /^text\/javascript/, rel);
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(sha256(body), sha256(await readFile(join(vendor, rel))), rel);
  }
});

test('the dashboard registers nothing globally and loads no UI SDK stylesheet', async () => {
  const page = await readFile(join(pluginRoot, 'miniapp', 'client', 'index.html'), 'utf8');
  assert.doesNotMatch(page, /vendor\/ui-sdk\/browser\/web\.(js|css)/);
});

test('notices scope Apache-2.0 to the vendored SDK and keep MIT for pawmusic code', async () => {
  const license = await readFile(join(vendor, 'LICENSE'), 'utf8');
  assert.match(license, /^\s*Apache License\s+Version 2\.0, January 2004/);
  assert.match(license, /Copyright 2026 Vercel, Inc\./);
  const notice = await readFile(join(pluginRoot, 'NOTICE.md'), 'utf8');
  assert.match(notice, /miniapp\/client\/vendor\/ui-sdk\//);
  assert.match(notice, /Apache-2\.0/);
  const thirdParty = await readFile(join(repoRoot, 'THIRD_PARTY.md'), 'utf8');
  assert.match(thirdParty, /UI SDK.*0\.1\.0-beta\.26.*Apache-2\.0/);
  const mit = await readFile(join(pluginRoot, 'LICENSE'), 'utf8');
  assert.match(mit, /^MIT License/);
});
