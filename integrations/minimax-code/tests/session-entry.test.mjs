// Every HTML entry point must start the studio session the same way: the
// cookie is only issued on a navigation to /dashboard, so a page opened at
// /index.html has to be sent there instead of failing with a bare 401.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bootstrapSession, readResponse } from '../miniapp/client/api.js';

function unauthorized() {
  return { ok: false, status: 401, json: async () => ({ error: { code: 'unauthorized', message: 'Open the local Studio dashboard to start a session.' } }) };
}

test('a 401 carries its status so the entry point can be corrected', async () => {
  await assert.rejects(() => readResponse(unauthorized()), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.code, 'unauthorized');
    return true;
  });
});

test('a page opened outside /dashboard is sent to /dashboard once', () => {
  const replaced = [];
  globalThis.window = { location: { pathname: '/index.html', replace: (url) => replaced.push(url) } };
  assert.equal(bootstrapSession({ status: 401 }), true);
  assert.deepEqual(replaced, ['/dashboard']);
});

test('a page already at /dashboard is not redirected in a loop', () => {
  const replaced = [];
  globalThis.window = { location: { pathname: '/dashboard', replace: (url) => replaced.push(url) } };
  assert.equal(bootstrapSession({ status: 401 }), false);
  assert.deepEqual(replaced, []);
});

test('other failures never navigate', () => {
  const replaced = [];
  globalThis.window = { location: { pathname: '/index.html', replace: (url) => replaced.push(url) } };
  assert.equal(bootstrapSession({ status: 500 }), false);
  assert.equal(bootstrapSession(new Error('offline')), false);
  assert.equal(bootstrapSession(null), false);
  assert.deepEqual(replaced, []);
});
