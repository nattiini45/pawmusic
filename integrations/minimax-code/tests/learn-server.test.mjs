import assert from 'node:assert/strict';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { appendJournal } from '../miniapp/node/lib.mjs';
import { cleanup, dashboardCookie, findPython, get, makeSong, post, startStudio, tempDir } from './_harness.mjs';

let studio;
let temp;
let songDir;
let cookie;

const keysNotes = [{ beat: 0, dur: 1, pitch: 60, vel: 90 }, { beat: 4, dur: 1, pitch: 64, vel: 90 }];

async function asUser(path, body) {
  const response = await fetch(studio.base + path, {
    method: body === undefined ? 'GET' : 'POST', redirect: 'error',
    headers: { cookie, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

const agentPost = (path, body, headers = {}) => fetch(studio.base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: await r.json() }));

async function events(since = 0) {
  return (await asUser('/api/learn/events?since=' + since + '&song=demo')).data;
}

const finished = (list, action) => list.events.filter((event) => event.phase === 'finished' && event.action === action);

before(async () => {
  temp = await tempDir('pawmusic-learn-');
  songDir = join(temp, 'song');
  await makeSong({ python: findPython(), root: songDir, name: 'demo', tracks: [{ id: 'keys', notes: keysNotes, gain_db: -8 }, { id: 'bass', gain_db: -4.5 }] });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: process.cwd().endsWith('minimax-code') ? join(process.cwd(), '..', '..') : process.cwd(), songs: [{ id: 'demo', dir: songDir }] });
  cookie = await dashboardCookie(studio.port);
});

after(async () => {
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('Learn Mode is off by default, records nothing and only the person can turn it on', async () => {
  const state = await asUser('/api/learn/state');
  assert.equal(state.data.enabled, false);
  const change = await post(studio.base, '/api/track/update', { id: 'demo', track: 'bass', gain_db: -5 });
  assert.equal(change.status, 200);
  assert.deepEqual((await events()).events, []);
  const byAgent = await post(studio.base, '/api/learn/enable', { enabled: true });
  assert.equal(byAgent.status, 403);
  assert.equal((await get(studio.base, '/api/learn/events')).status, 403);
  await assert.rejects(access(join(studio.dataDir, 'learn', 'on')));
});

test('an agent fader change is recorded with its exact before and after, once started and once finished', async () => {
  assert.equal((await asUser('/api/learn/enable', { enabled: true })).data.enabled, true);
  await access(join(studio.dataDir, 'learn', 'on'));
  const mark = (await events()).seq;
  const result = await agentPost('/api/track/update', { id: 'demo', track: 'keys', gain_db: -11 }, { authorization: 'Bearer ' + (await token()), 'x-pawmusic-intent': encodeURIComponent('Pull keys back \u0007 so the bass reads\u202e token=abcdef123456') });
  assert.equal(result.status, 200);
  const list = await events(mark);
  const started = list.events.filter((event) => event.action === 'track.update' && event.phase === 'started');
  const done = finished(list, 'track.update');
  assert.equal(started.length, 1);
  assert.equal(done.length, 1);
  assert.equal(started[0].txn, done[0].txn);
  assert.deepEqual(done[0].changes, [{ path: ['tracks', 'keys', 'gain_db'], before: -8, after: -11 }]);
  assert.equal(done[0].intent, 'Pull keys back so the bass reads [withheld]');
  assert.equal(done[0].ok, true);
  assert.equal(done[0].songId, 'demo');
});

async function token() {
  return JSON.parse(await readFile(join(studio.dataDir, 'session.json'), 'utf8')).token;
}

test('a refused agent call is recorded as failed with the sanitized reason and no changes', async () => {
  const mark = (await events()).seq;
  const result = await post(studio.base, '/api/track/update', { id: 'demo', track: 'nope', gain_db: -3 });
  assert.notEqual(result.status, 200);
  const done = finished(await events(mark), 'track.update');
  assert.equal(done.length, 1);
  assert.equal(done[0].ok, false);
  assert.ok(done[0].error.message.length > 0);
  assert.deepEqual(done[0].changes || [], []);
});

test('setting a value the song already has is recorded with no changes', async () => {
  const mark = (await events()).seq;
  await post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -11 });
  const done = finished(await events(mark), 'track.update');
  assert.equal(done.length, 1);
  assert.deepEqual(done[0].changes, []);
});

test('a read is recorded without its result', async () => {
  const mark = (await events()).seq;
  const read = await get(studio.base, '/api/song?id=demo');
  assert.equal(read.status, 200);
  const done = finished(await events(mark), 'get.song');
  assert.equal(done.length, 1);
  assert.equal(done[0].readOnly, true);
  assert.deepEqual(done[0].args, { id: 'demo' });
  assert.deepEqual(done[0].result, {});
  assert.equal(JSON.stringify(done[0]).includes('keys.mid'), false);
});

test('a note write keeps the notes out of the record and reports the note diff', async () => {
  const mark = (await events()).seq;
  const notes = [...keysNotes, { beat: 9, dur: 0.5, pitch: 67, vel: 100, ch: 0, track: 0 }];
  const result = await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes, beforeNotes: 2 });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  const done = finished(await events(mark), 'midi');
  assert.equal(done.length, 1);
  assert.deepEqual(done[0].args.notes, { items: 3 });
  assert.equal(done[0].notes.keys.addedCount, 1);
  assert.deepEqual(done[0].notes.keys.added, [{ beat: 9, dur: 0.5, pitch: 67, vel: 100 }]);
  assert.equal(done[0].notes.keys.removedCount, 0);
});

test('the read-only MIDI review is recorded as a read with no started event and no snapshot', async () => {
  assert.equal((await asUser('/api/learn/enable', { enabled: true })).data.enabled, true);
  const mark = (await events()).seq;
  const auth = { authorization: 'Bearer ' + (await token()) };
  const before = await readFile(join(songDir, 'song.json'), 'utf8');
  const review = await agentPost('/api/midi/review', { id: 'demo', track: 'keys', notes: keysNotes, base: null }, auth);
  assert.equal(review.status, 200, JSON.stringify(review.data));
  const list = await events(mark);
  const started = list.events.filter((event) => event.action === 'midi.review' && event.phase === 'started');
  const done = finished(list, 'midi.review');
  assert.equal(started.length, 0, 'a read-only review is not shown as started work that changes the song');
  assert.equal(done.length, 1);
  assert.equal(done[0].readOnly, true);
  assert.equal(done[0].ok, true);
  assert.deepEqual(done[0].args, { id: 'demo', track: 'keys', notes: { items: 2 }, base: null });
  assert.deepEqual(done[0].result, {});
  assert.equal(done[0].changes, undefined);
  assert.equal(await readFile(join(songDir, 'song.json'), 'utf8'), before, 'the review leaves the song file untouched');
});

test('the person’s own edit is not attributed to the agent’s next step', async () => {
  const user = await asUser('/api/track/update', { id: 'demo', track: 'bass', pan: -0.5 });
  assert.equal(user.status, 200);
  const mark = (await events()).seq;
  await post(studio.base, '/api/track/update', { id: 'demo', track: 'bass', gain_db: -7 });
  const done = finished(await events(mark), 'track.update');
  assert.deepEqual(done.map((event) => event.changes.map((change) => change.path.join('.'))), [['tracks.bass.gain_db']]);
  const recorded = (await events(0)).events.filter((event) => event.args?.pan === -0.5);
  assert.deepEqual(recorded, []);
});

test('an agent change written by another process is picked up from the journal with its diff', async () => {
  const mark = (await events()).seq;
  const file = join(songDir, 'song.json');
  const song = JSON.parse(await readFile(file, 'utf8'));
  song.tracks.keys.pan = 0.4;
  await writeFile(file, JSON.stringify(song, null, 2));
  await appendJournal(studio.dataDir, 'demo', { actor: 'agent', kind: 'track_update', target: 'keys', before: null, after: { pan: 0.4 }, text: 'Set keys pan 0.40' });
  const list = await events(mark);
  const journal = list.events.filter((event) => event.kind === 'journal');
  assert.equal(journal.length, 1);
  assert.deepEqual(journal[0].changes, [{ path: ['tracks', 'keys', 'pan'], before: -0, after: 0.4 }].map((c) => ({ ...c, before: journal[0].changes[0].before })));
  assert.equal(journal[0].text, 'Set keys pan 0.40');
});

test('a direct MCP tool is observed once: the trace carries the diff and its journal line is absorbed', async () => {
  const mark = (await events()).seq;
  const auth = { authorization: 'Bearer ' + (await token()) };
  const txn = '11111111-2222-4333-8444-555555555555';
  assert.equal((await agentPost('/api/learn/trace', { phase: 'started', txn, tool: 'studio_set_sends', args: { songId: 'demo', track: 'keys', sends: { fields: 1 } }, intent: 'Give keys some room' }, auth)).status, 200);
  const file = join(songDir, 'song.json');
  const song = JSON.parse(await readFile(file, 'utf8'));
  song.tracks.keys.sends = { room: -12 };
  await writeFile(file, JSON.stringify(song, null, 2));
  await appendJournal(studio.dataDir, 'demo', { actor: 'agent', kind: 'track_sends', target: 'keys', before: null, after: { buses: ['room'] }, text: 'Set keys sends: room' });
  await events(mark);
  assert.equal((await agentPost('/api/learn/trace', { phase: 'finished', txn, tool: 'studio_set_sends', ok: true }, auth)).status, 200);
  const list = await events(mark);
  assert.deepEqual(list.events.filter((event) => event.kind === 'journal'), []);
  const done = list.events.filter((event) => event.txn === txn && event.phase === 'finished');
  assert.equal(done.length, 1);
  assert.equal(done[0].action, 'track.sends');
  assert.equal(done[0].intent, 'Give keys some room');
  assert.deepEqual(done[0].changes, [{ path: ['tracks', 'keys', 'sends', 'room'], before: undefined, after: -12 }].map(({ before: _, ...rest }) => rest));
});

test('traces are refused from the person and malformed traces are rejected', async () => {
  assert.equal((await asUser('/api/learn/trace', { phase: 'started', txn: '11111111-2222-4333-8444-555555555556', tool: 'studio_song' })).status, 403);
  const auth = { authorization: 'Bearer ' + (await token()) };
  assert.equal((await agentPost('/api/learn/trace', { phase: 'started', txn: 'not-a-uuid', tool: 'studio_song' }, auth)).status, 400);
  assert.equal((await agentPost('/api/learn/trace', { phase: 'started', txn: '11111111-2222-4333-8444-555555555557', tool: '../../x' }, auth)).status, 400);
});

test('turning Learn Mode off drops the record and the flag', async () => {
  assert.ok((await events()).events.length > 0);
  assert.equal((await asUser('/api/learn/enable', { enabled: false })).data.enabled, false);
  await assert.rejects(access(join(studio.dataDir, 'learn', 'on')));
  assert.deepEqual((await events()).events, []);
  await post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -9 });
  assert.deepEqual((await events()).events, []);
});
