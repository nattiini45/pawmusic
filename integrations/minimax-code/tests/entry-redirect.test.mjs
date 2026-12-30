// The app must not be served at /index.html: the session cookie is issued only
// on a navigation to /dashboard, so that entry point has to redirect before any
// application code runs and no request on the way may answer 401.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanup, rawRequest, repoRoot, startStudio, tempDir } from './_harness.mjs';

test('/index.html redirects to /dashboard and the session starts with no 401', async () => {
  const dataDir = await tempDir('studio-entry-');
  const app = await startStudio({ dataDir, engine: repoRoot });
  try {
    const nav = { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    const statuses = [];
    const entry = await rawRequest(app.port, 'GET', '/index.html', nav);
    statuses.push(entry.status);
    assert.equal(entry.status, 302, 'the app is not served at /index.html');
    assert.equal(entry.headers.location, '/dashboard');
    const page = await rawRequest(app.port, 'GET', '/dashboard', nav);
    statuses.push(page.status);
    assert.equal(page.status, 200);
    const [setCookie] = page.headers['set-cookie'];
    assert.ok(setCookie, 'the dashboard navigation issues the session cookie');
    const browser = { cookie: setCookie.split(';')[0], 'sec-fetch-site': 'same-origin' };
    for (const path of ['/api/config', '/api/songs', '/api/doctor', '/api/jobs', '/api/session/next']) {
      const response = await rawRequest(app.port, 'GET', path, browser);
      statuses.push(response.status);
      assert.equal(response.status, 200, path);
    }
    assert.ok(!statuses.includes(401), 'no 401 anywhere on the entry path');
  } finally {
    await app.close();
    await cleanup(dataDir);
  }
});
