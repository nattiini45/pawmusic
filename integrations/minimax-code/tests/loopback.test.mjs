import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { join } from 'node:path';
import { cleanup, rawRequest, repoRoot, startStudio, tempDir } from './_harness.mjs';

test('Studio checks its listener and denies anonymous reads, writes, media and control', async () => {
  const dataDir = await tempDir('studio-auth-');
  const app = await startStudio({ dataDir, engine: repoRoot });
  try {
    for (const path of ['config', 'session', 'session/next', 'audio', 'jobs', 'commands']) {
      const response = await fetch(app.base + '/api/' + path);
      assert.equal(response.status, 401, path);
    }
    const url = app.base + '/api/config';
    const write = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(write.status, 401);
    const { token } = JSON.parse(await readFile(join(dataDir, 'session.json'), 'utf8'));
    assert.equal(token.length, 64);
    const headers = { authorization: 'Bearer ' + token };
    for (const host of ['other.invalid', 'localhost:3', '127.0.0.1', '127.0.0.1.invalid:' + app.port]) {
      assert.equal((await rawRequest(app.port, 'GET', '/dashboard', { host })).status, 403);
    }
    assert.equal((await fetch(url, { headers: { ...headers, origin: 'https://other.invalid' } })).status, 403);
    assert.equal((await fetch(url, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const ok = await fetch(url, { headers });
    assert.equal(ok.status, 200);
    assert.ok(!(await ok.text()).includes(token));
    const page = await fetch(app.base + '/dashboard');
    assert.equal(page.headers.get('set-cookie'), null);
    assert.ok(!(await page.text()).includes(token));
    const nav = await rawRequest(app.port, 'GET', '/dashboard', {
      'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
    });
    const [setCookie] = nav.headers['set-cookie'];
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.ok(!setCookie.includes(token));
    const cookie = setCookie.split(';')[0];
    const browser = { cookie, 'sec-fetch-site': 'same-origin' };
    assert.equal((await rawRequest(app.port, 'GET', '/api/config', browser)).status, 200);
    assert.equal((await rawRequest(app.port, 'GET', '/api/config', { cookie, 'sec-fetch-site': 'same-site' })).status, 403);
    assert.ok(!JSON.stringify(app.entries).includes(token));
  } finally {
    await app.close();
    await cleanup(dataDir);
  }
});
