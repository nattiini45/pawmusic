// Learn Mode's recorder on its own, without Studio: request bodies, paging and switching it off.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';
import { appendJournal } from '../miniapp/node/lib.mjs';
import { learnMode } from '../miniapp/node/learn.mjs';
import { cleanup, tempDir } from './_harness.mjs';

let temp;
let songs;

before(async () => {
  temp = await tempDir('pawmusic-learn-capture-');
  const dir = join(temp, 'song');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'song.json'), JSON.stringify({ tracks: { keys: { kind: 'audio', gain_db: -8 } } }));
  await mkdir(join(temp, 'data'), { recursive: true });
  songs = [{ id: 'demo', dir }];
});

after(async () => {
  if (temp) await cleanup(temp);
});

function recorder() {
  return learnMode({ dataDir: join(temp, 'data'), songs: () => songs, pollMs: 60000 });
}

async function call(learn, method, path, { body, actor = 'user' } = {}) {
  let out;
  const url = new URL(path, 'http://studio.local');
  await learn.route({ method, path: url.pathname, url, request: null, response: null, json: (_, data) => { out = data; }, readJson: async () => body, actor });
  return out;
}

test('a large chunked agent request reaches Studio whole while Learn is on', async () => {
  const learn = recorder();
  await learn.setEnabled(true);
  try {
    const body = Buffer.from(JSON.stringify({ id: 'demo', track: 'keys', notes: 'x'.repeat(3 * 1024 * 1024) }));
    const chunks = [];
    for (let at = 0; at < body.length; at += 64 * 1024) chunks.push(body.subarray(at, at + 64 * 1024));
    const request = Object.assign(Readable.from(chunks), { method: 'POST', url: '/api/midi', headers: { 'transfer-encoding': 'chunked' } });
    const response = { writeHead() { return this; }, end() { return this; } };
    const received = await learn.observe(request, response, 'agent', async () => {
      const parts = [];
      for await (const chunk of request) parts.push(chunk);
      return Buffer.concat(parts);
    });
    assert.equal(received.length, body.length);
    assert.ok(received.equals(body));
  } finally {
    await learn.close();
  }
});

test('more events than one page are all delivered, page by page', async () => {
  const learn = recorder();
  await learn.setEnabled(true);
  try {
    for (let i = 0; i < 160; i++) {
      const txn = '11111111-2222-4333-8444-' + String(i).padStart(12, '0');
      await call(learn, 'POST', '/api/learn/trace', { actor: 'agent', body: { phase: 'started', txn, tool: 'studio_set_sends', args: {} } });
      await call(learn, 'POST', '/api/learn/trace', { actor: 'agent', body: { phase: 'finished', txn, tool: 'studio_set_sends', ok: true } });
    }
    const seen = [];
    let since = 0;
    for (let page = 0; page < 10; page++) {
      const res = await call(learn, 'GET', '/api/learn/events?since=' + since);
      if (!res.events.length) break;
      seen.push(...res.events.map((event) => event.seq));
      since = Math.max(since, res.seq);
    }
    assert.equal(seen.length, 320);
    assert.equal(new Set(seen).size, 320);
  } finally {
    await learn.close();
  }
});

test('switching Learn off during an agent edit does not stop later edits being recorded', async () => {
  const learn = recorder();
  await learn.setEnabled(true);
  try {
    const txn = '11111111-2222-4333-8444-999999999999';
    await call(learn, 'POST', '/api/learn/trace', { actor: 'agent', body: { phase: 'started', txn, tool: 'studio_set_sends', args: { songId: 'demo', track: 'keys' } } });
    await learn.setEnabled(false);
    await learn.setEnabled(true);
    await call(learn, 'POST', '/api/learn/trace', { actor: 'agent', body: { phase: 'finished', txn, tool: 'studio_set_sends', ok: true } });
    await appendJournal(join(temp, 'data'), 'demo', { actor: 'agent', kind: 'track_update', target: 'keys', before: null, after: { gain_db: -10 }, text: 'Set keys gain -10 dB' });
    const res = await call(learn, 'GET', '/api/learn/events?since=0');
    assert.deepEqual(res.events.filter((event) => event.kind === 'journal' && !event.backfill).map((event) => event.text), ['Set keys gain -10 dB']);
  } finally {
    await learn.close();
  }
});
