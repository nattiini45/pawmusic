export async function readResponse(res) {
  if (res.ok) return res.json();
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  const error = new Error((payload && payload.error && payload.error.message) || 'Request failed with status ' + res.status + '.');
  error.code = payload && payload.error && payload.error.code;
  error.status = res.status;
  throw error;
}

// The session cookie is issued only on a document navigation to /dashboard.
// Any other HTML entry point (for example /index.html) therefore answers 401
// on its first API call: send it there once so every entry point starts the
// same way.
export function bootstrapSession(error) {
  const location = typeof window !== 'undefined' && window.location ? window.location : null;
  if (!error || error.status !== 401 || !location || typeof location.replace !== 'function') return false;
  if (location.pathname === '/dashboard') return false;
  location.replace('/dashboard');
  return true;
}

import { listPart } from './actions.mjs';

// Which Studio tab sends a write, which load of the song its view shows and which revision that load had,
// so the server can keep that tab's view current through its own edits (see context.js, which fills these in).
const client = globalThis.crypto?.randomUUID?.() || 'client-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
export const studio = { tab: globalThis.crypto?.randomUUID?.() || String(Math.random()).slice(2), client, view: () => '', load: () => '', shows: () => '' };

export function studioHeaders() {
  const view = studio.view();
  const load = studio.load();
  return { 'x-pawmusic-tab': studio.tab, 'x-pawmusic-client': studio.client, ...(view && load ? { 'x-pawmusic-view': view, 'x-pawmusic-load': load } : {}) };
}

export const getJson = (url) => fetch(url, { headers: { accept: 'application/json' } }).then(readResponse);

// A write that replaces a whole list names the revision of the song this page holds as it is sent, so
// a change another writer made to that list since is not lost.
const named = (url, body) => {
  if (!body || body.expect_revision !== undefined || !listPart(url.slice('/api/'.length).replaceAll('/', '.'), body)) return body;
  const revision = studio.shows(body.id);
  return revision ? { ...body, expect_revision: revision } : body;
};

export const postJson = (url, body, signal) => {
  const init = { method: 'POST', headers: { 'content-type': 'application/json', ...studioHeaders() }, body: JSON.stringify(named(url, body)) };
  if (signal) init.signal = signal;
  return fetch(url, init).then(readResponse);
};
