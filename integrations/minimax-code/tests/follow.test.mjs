// The follow view: what it keeps of the agent's work, what it says about it, and that it writes nothing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { installGuard } from '../miniapp/client/follow-guard.mjs';
import { account, awayCard, closeup, closeupWindow, nowCard } from '../miniapp/client/follow-story.mjs';
import { buildSteps } from '../miniapp/client/learn-steps.mjs';
import { traceTool } from '../miniapp/node/learn-mcp.mjs';
import { statePicture } from '../miniapp/node/follow.mjs';
import { api, browserPost, cleanup, findPython, get, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

import { CARDS, IDS, NOW, OPTIONS, say, step } from './_follow_titles.mjs';

const ENGINEERING = /\blanes?\b|fader|automation|sidechain|compress|limiter|\bgain\b|Pads’s|\brender|→|schema/i;

test('every title the view can show is in everyday words, taken from the change itself', () => {
  for (const [name, events, title, options] of CARDS) {
    const [entry] = account(events, { ...OPTIONS, ...options }).entries;
    assert.deepEqual([name, entry?.title, entry?.fact, entry?.said], [name, title, title, false]);
    assert.doesNotMatch(title, ENGINEERING, name);
  }
  for (const [name, pageState, events, title] of NOW) {
    const card = nowCard(page(pageState), account(events, OPTIONS), { trackIds: IDS, clock: 12000 });
    assert.equal(card.title, title, name);
    assert.doesNotMatch(card.title + ' ' + card.pill, ENGINEERING, name);
  }
});

test('the agent’s words name the card, and what was measured stays under them', () => {
  const quieter = (extra, seq = 2) => step([{ path: ['tracks', 'Bass', 'gain_db'], before: -7, after: -10 }], extra, seq);
  const newest = (events) => account(events, OPTIONS).entries[0];
  const announcedFirst = newest([say('Making room for the kick in the bass'), quieter({ gap: 100 })]);
  assert.deepEqual([announcedFirst.title, announcedFirst.said, announcedFirst.fact], ['Making room for the kick in the bass', true, 'Bass gets quieter by 3 dB']);
  assert.equal(announcedFirst.why, '', 'the announcement is not repeated as its own reason');
  const given = newest([say('Making room'), quieter({ title: 'Tucking the bass in', gap: 100 })]);
  assert.deepEqual([given.title, given.said, given.fact], ['Tucking the bass in', true, 'Bass gets quieter by 3 dB'], 'the title given with a change wins over the announcement');
  const dressed = newest([quieter({ title: 'Made the bass louder' })]);
  assert.equal(dressed.fact, 'Bass gets quieter by 3 dB', 'an agent cannot make a change look like something else');
  assert.equal(newest([quieter({ title: 'x'.repeat(200) })]).title.length, 80);

  // One announcement titles one card: the first change under it, not the snapshot taken before it.
  const snapshot = step([], { action: 'snapshot', gap: 3000 }, 2);
  const two = account([say('Room for the voice'), snapshot, quieter({ gap: 3000 }, 3), step([{ path: ['tracks', 'Keys', 'pan'], before: 0, after: 0.3 }], { gap: 3000 }, 4)], OPTIONS).entries;
  assert.deepEqual(two.map((entry) => entry.title), ['Keys move to the right', 'Room for the voice', 'This version of the song is saved']);

  const quick = (i, extra = {}) => step([{ path: ['tracks', IDS[i], 'gain_db'], before: -7, after: -8 }], { gap: 100, ...extra }, i + 2);
  const merged = account([say('Evening out the drums'), quick(0), quick(1), quick(2)], OPTIONS).entries;
  assert.deepEqual(merged.map((entry) => [entry.title, entry.fact]), [['Evening out the drums', 'Kick, bass and keys get quieter by 1 dB']]);
  const apart = account([quick(0), quick(1, { title: 'Calming the bass' }), quick(2), quick(3)], OPTIONS).entries;
  assert.deepEqual(apart.map((entry) => entry.title), ['Pads get quieter by 1 dB', 'Keys get quieter by 1 dB', 'Calming the bass', 'Kick gets quieter by 1 dB'], 'a titled change keeps its own card');

  const taken = account([quieter({ title: 'Tucking the bass in' }, 1), step([{ path: ['tracks', 'Bass', 'gain_db'], before: -10, after: -7 }], { action: 'undo' }, 2)], OPTIONS).entries[0];
  assert.deepEqual([taken.title, taken.said], ['Took back: Bass gets quieter by 3 dB', false]);

  const under = nowCard(page({ doing: [{ action: 'track.update', readOnly: false, title: 'Tucking the bass in', args: { track: 'Bass' } }] }), account([], OPTIONS), { trackIds: IDS });
  assert.deepEqual([under.title, under.said, under.fact], ['Tucking the bass in', true, 'Working on Bass']);
  const away = awayCard(account([quieter({ title: 'Made the bass louder' })], OPTIONS), 0);
  assert.match(away.sub, /The newest: Bass gets quieter by 3 dB\./);
});

const fader = (seq, track, before, after, extra = {}) => ({ seq, kind: 'action', source: 'studio', phase: 'finished', ok: true, txn: 't' + seq, songId: 'demo', action: 'track.update', at: new Date(1000 + seq * (extra.gap ?? 100)).toISOString(),
  args: { track }, changes: [{ path: ['tracks', track, 'gain_db'], before, after }], notes: {}, before: 'b' + seq, after: 'a' + seq, ...extra });
const ids = ['Kick', 'Bass', 'Keys'];
const page = (extra) => ({ events: [], doing: [], say: null, question: null, ...extra });

test('in Follow no request that could write leaves the page', async () => {
  const sent = [];
  const scope = { fetch: async (url, init) => { sent.push((init?.method || 'GET') + ' ' + url); return {}; }, location: { href: 'http://127.0.0.1:1/dashboard' } };
  const guard = installGuard(scope);
  await scope.fetch('/api/undo', { method: 'POST', body: '{}' });
  guard.on = true;
  for (const path of ['/api/undo', '/api/track/update', '/api/midi', '/api/render', '/api/config', '/api/snapshot', '/api/learn/enable', '/api/export', '/api/generate', '/api/tools/edit', '/api/follow/say']) {
    await assert.rejects(scope.fetch(path, { method: 'POST', body: '{"id":"demo"}' }), { code: 'follow_view' }, path);
  }
  await assert.rejects(scope.fetch('/api/levels', { method: 'POST', body: '{"id":"demo","lanes":{}}' }), { code: 'follow_view' });
  await assert.rejects(scope.fetch({ url: 'http://127.0.0.1:1/api/redo', method: 'POST' }), { code: 'follow_view' });
  await assert.rejects(scope.fetch('/api/anything', { method: 'delete' }), { code: 'follow_view' });
  await scope.fetch('/api/song?id=demo');
  await scope.fetch('/api/session/reply', { method: 'POST', body: '{}' });
  await scope.fetch('/api/levels', { method: 'POST', body: '{"id":"demo"}' });
  await scope.fetch('/api/midi/review', { method: 'POST', body: '{}' });
  assert.deepEqual(sent, ['POST /api/undo', 'GET /api/song?id=demo', 'POST /api/session/reply', 'POST /api/levels', 'POST /api/midi/review']);
  guard.on = false;
  await scope.fetch('/api/undo', { method: 'POST' });
  assert.equal(sent.at(-1), 'POST /api/undo');
});

test('quick changes read as one line, with the state before the first and after the last', () => {
  const told = account([fader(1, 'Kick', -6, -8), fader(2, 'Bass', -6, -9), fader(3, 'Keys', -10, -12)], { trackIds: ids });
  assert.equal(told.entries.length, 1);
  assert.equal(told.entries[0].title, 'Kick, bass and keys get quieter');
  assert.deepEqual(told.entries[0].tracks, ids);
  assert.equal(told.entries[0].before, 'b1');
  assert.equal(told.entries[0].after, 'a3');
  const part = fader(4, 'Keys', 0, 0, { action: 'track.automation', changes: [{ path: ['tracks', 'Keys', 'automation', 'gain_db'], before: undefined, after: [[0, -20], [4, -12]] }] });
  const mixed = account([fader(1, 'Kick', -6, -8), fader(2, 'Bass', -6, -9), fader(3, 'Keys', -10, -12), part], { trackIds: ids });
  assert.deepEqual(mixed.entries.map((entry) => entry.count), [1, 3], 'a lane written among fader moves keeps its own line');
  const apart = account([fader(1, 'Kick', -6, -8, { gap: 10000 }), fader(2, 'Bass', -6, -9, { gap: 10000 })], { trackIds: ids });
  assert.deepEqual(apart.entries.map((entry) => entry.title), ['Bass gets quieter by 3 dB', 'Kick gets quieter by 2 dB']);
});

test('a change made while Studio was closed reads like any other, not as its raw value', () => {
  const sent = fader(1, 'Keys', 0, 0, { kind: 'journal', source: 'journal', action: undefined, text: 'Set sends on Keys', journalSeq: 1, journalKind: 'track', target: 'Keys', changes: [{ path: ['tracks', 'Keys', 'sends', 'hall'], before: undefined, after: -16 }] });
  assert.equal(account([sent], { trackIds: ids }).entries[0].title, 'Keys get some of the hall effect');
});

test('the card at the top draws what the change does, from the states kept with it', () => {
  const track = (extra = {}) => ({ gain_db: -8, lane: null, fx: [], notes: [[0, 1, 36]], ...extra });
  const picture = (tracks) => ({ tracks: { Kick: track(), Bass: track(), ...tracks } });
  const entry = (changes, extra = {}) => ({ changes, tracks: [], ...extra });
  const duck = { fx: 'paw:comp', id: 'duck-Kick', params: { range_db: 4, attack_ms: 5, release_ms: 120 }, key: { track: 'Kick' } };
  const added = { target: { kind: 'inserts', track: 'Bass', stage: 'duck-Kick' }, after: 'added' };
  const pair = closeup(entry([added]), picture(), picture({ Bass: track({ fx: [duck] }) }));
  assert.deepEqual([pair.kind, pair.source, pair.target, pair.depth], ['duck', 'Kick', 'Bass', 4]);
  const eq = { fx: 'paw:eq', id: 'e', params: { bands: [] } };
  assert.equal(closeup(entry([{ target: { kind: 'inserts', track: 'Bass', stage: 'e' } }]), picture(), picture({ Bass: track({ fx: [eq] }) })).kind, 'eq');
  const ridden = closeup(entry([{ target: { kind: 'automation', track: 'Bass' } }], { tracks: ['Kick', 'Bass'] }), picture(), picture({ Bass: track({ lane: [[0, -12]] }) }));
  assert.deepEqual([ridden.kind, ridden.source, ridden.target], ['lane', 'Kick', 'Bass']);
  assert.equal(closeup(entry([{ target: { kind: 'notes', track: 'Bass' } }]), picture(), picture()).kind, 'notes');
  const faded = { target: { kind: 'fader', track: 'Bass' }, delta: '−2.0 dB' };
  assert.equal(closeup(entry([faded]), picture(), picture()).kind, 'levels');
  const panned = closeup(entry([faded, { target: { kind: 'pan', track: 'Kick' }, after: 'L50' }]), picture(), picture());
  assert.deepEqual(panned.words, ['Bass −2.0 dB', 'Kick pan L50']);
  assert.equal(closeup(entry([{ target: { kind: 'master', field: 'gain_db' } }]), picture(), picture()), null, 'anything else keeps the two small pictures');
});

test('a lane close-up shows bars where the new line leaves the old one, wherever playback is', () => {
  const clock = { bpm: 120, bar: 2, beatsPerBar: 4 };
  const track = (lane) => ({ gain_db: -7, lane, notes: Array.from({ length: 128 }, (_, beat) => [beat, 0.5, 36]) });
  const ride = [[12, -7], [12.01, -13], [12.22, -7], [19, -7]];
  const before = { tracks: { Bass: track(null) } };
  const after = { tracks: { Bass: track(ride) } };
  const spec = { kind: 'lane', target: 'Bass', tracks: ['Bass'] };
  // Playback stands at bar 27 of 32, where the lane changes nothing.
  assert.deepEqual(closeupWindow(spec, { bars: null }, before, after, clock, 64, 52), { from: 24, length: 4, follows: true });
});

test('a duck frames the track it listens to as well as the one it lowers', () => {
  const stage = { fx: 'paw:comp', id: 'duck-Kick', params: { range_db: 4 }, key: { track: 'Kick' } };
  const duck = fader(1, 'Bass', 0, 0, { action: 'tools.edit', args: {}, changes: [{ path: ['tracks', 'Bass', 'fx'], before: [], after: [stage] }] });
  assert.deepEqual(account([duck], { trackIds: ids }).entries[0].tracks, ['Kick', 'Bass']);
});

test('an Undo or Redo made in quick succession keeps its own line', () => {
  const engine = (seq, action, before, after) => fader(seq, 'Keys', before, after, { action, args: {}, changes: [{ path: ['tracks', 'Keys', 'engine', 'name'], before, after }] });
  const titles = account([engine(1, 'track.engine', 'pluck', 'sine'), engine(2, 'undo', 'sine', 'pluck'), engine(3, 'redo', 'pluck', 'sine')], { trackIds: ids }).entries.map((entry) => entry.title).reverse();
  assert.deepEqual(titles, ['Keys get a new sound', 'Took back: Keys get a new sound', 'Put back: Keys get a new sound']);
});

test('the reason shown is the agent’s own, from the call or from what it said beforehand', () => {
  const say = { seq: 1, kind: 'say', at: new Date(1000).toISOString(), doing: 'Making room for the kick', why: 'They fight.', tracks: ['bass', 'track:Kick'] };
  const told = account([say, fader(2, 'Bass', -6, -9)], { trackIds: ids });
  assert.equal(told.entries[0].why, 'They fight.');
  assert.deepEqual(told.entries[0].tracks, ['Bass', 'Kick']);
  assert.equal(account([fader(2, 'Bass', -6, -9, { intent: 'Too loud.' })], { trackIds: ids }).entries[0].why, 'Too loud.');
  assert.equal(account([fader(2, 'Bass', -6, -9)], { trackIds: ids }).entries[0].why, '');
});

test('an announcement explains its own changes, not an Undo or a render that follow them', () => {
  const say = { seq: 1, kind: 'say', at: new Date(1000).toISOString(), doing: 'Room for the voice', why: 'It is crowded.', tracks: ['Keys', 'Bass', 'Kick'] };
  const undo = fader(4, 'Bass', -9, -6, { action: 'undo', gap: 3000 });
  const told = account([say, fader(2, 'Keys', -10, -12, { gap: 3000 }), fader(3, 'Bass', -6, -9, { gap: 3000 }), undo], { trackIds: ids });
  assert.equal(told.entries[0].why, '');
  assert.deepEqual(told.entries[0].tracks, ['Bass']);
  assert.deepEqual(told.entries[1].tracks, ['Bass', 'Kick'], 'a track another step changed belongs to that step');
  assert.deepEqual(told.entries[2].tracks, ['Keys', 'Kick']);
});

test('an Undo after a render still names what it took back', () => {
  const render = { seq: 2, kind: 'action', source: 'studio', phase: 'finished', ok: true, txn: 'r', songId: 'demo', action: 'render', at: new Date(20000).toISOString(), args: {}, changes: [], notes: {} };
  const undo = fader(3, 'Bass', -9, -6, { action: 'undo', gap: 10000 });
  const told = account([fader(1, 'Bass', -6, -9, { gap: 10000 }), render, undo], { trackIds: ids });
  assert.equal(told.entries[0].title, 'Took back: Bass gets quieter by 3 dB');
  assert.equal(told.entries.at(-1).taken, true);
  assert.equal(buildSteps([fader(1, 'Bass', -6, -9, { gap: 10000 }), render, undo])[0].undoneBy, 't3');
  // A redo is named after the change it puts back, not after the Undo.
  const redo = fader(4, 'Bass', -6, -9, { action: 'redo', gap: 10000 });
  assert.equal(account([fader(1, 'Bass', -6, -9, { gap: 10000 }), render, undo, redo], { trackIds: ids }).entries[0].title, 'Put back: Bass gets quieter by 3 dB');
});

test('a loop change names the setting and counts bars as people do', () => {
  const change = { seq: 1, kind: 'action', source: 'studio', phase: 'finished', ok: true, txn: 'l', songId: 'demo', action: 'song.loop', at: new Date(1000).toISOString(), args: {}, notes: {},
    changes: [{ path: ['loop', 'enabled'], before: false, after: true }, { path: ['loop', 'start_bar'], before: 0, after: 4 }, { path: ['loop', 'end_bar'], before: null, after: 12 }] };
  assert.deepEqual(account([change], { trackIds: ids }).entries[0].values, ['Loop off → on', 'Loop start bar 1 → bar 5', 'Loop end none → end of bar 12']);
});

test('the card at the top: a question first, then work under way, what comes next, and the last change', () => {
  const at = new Date(1000).toISOString();
  const say = { doing: 'Making room', why: 'Muddy.', tracks: ['Bass'], at };
  const clock = 5000;
  const told = account([{ seq: 1, kind: 'say', ...say }], { trackIds: ids });
  assert.equal(nowCard(page({ say }), told, { trackIds: ids, clock }).pill, 'Up next');
  const asked = nowCard(page({ say, question: { text: 'Keep it?', choices: ['Yes', 'No'] } }), told, { trackIds: ids, clock });
  assert.equal(asked.kind, 'ask');
  assert.deepEqual(asked.choices, ['Yes', 'No']);
  const measuring = nowCard(page({ doing: [{ action: 'get.measure', args: {} }] }), account([], { trackIds: ids }), { trackIds: ids, clock });
  assert.deepEqual([measuring.pill, measuring.title], ['Measuring', 'Measuring the sound']);
  const moving = nowCard(page({ doing: [{ action: 'track.update', readOnly: false, args: { track: 'Bass' } }] }), account([], { trackIds: ids }), { trackIds: ids, clock });
  assert.deepEqual([moving.pill, moving.title, moving.sub], ['Working', 'Working on Bass', ''], 'a change under way is not called reading');
  // A render after the announced change is not titled by the old announcement, nor in the past tense.
  const rendering = account([{ seq: 1, kind: 'say', ...say }, fader(2, 'Bass', -6, -9), { seq: 3, kind: 'job', source: 'job', phase: 'started', txn: 'job:1', jobId: '1', jobKind: 'render_song', jobStatus: 'running', songId: 'demo', at }], { trackIds: ids });
  assert.equal(nowCard(page({ say }), rendering, { trackIds: ids, clock }).title, 'Making a new mix of the song');
  const done = nowCard(page(), account([fader(1, 'Bass', -6, -9)], { trackIds: ids }), { trackIds: ids, clock });
  assert.deepEqual([done.kind, done.title], ['done', 'Bass gets quieter by 3 dB']);
  assert.equal(nowCard(page(), account([fader(1, 'Bass', -6, -9)], { trackIds: ids }), { trackIds: ids, clock: clock + 3600000 }).kind, 'rest');
});

test('coming back says what changed since, and offers to hear it as it was left', () => {
  const told = account([fader(1, 'Kick', -6, -8, { gap: 10000 }), fader(2, 'Bass', -6, -9, { gap: 10000 }), fader(3, 'Keys', -6, -7, { gap: 10000 })], { trackIds: ids });
  const card = awayCard(told, 1);
  assert.match(card.sub, /^2 changes on Keys, Bass\./);
  assert.deepEqual([card.left.before, card.left.after], ['b2', 'a3']);
  assert.equal(awayCard(told, 3), null);
});

const eventually = async (read, ready) => {
  for (let i = 0; i < 200; i++) {
    const value = await read();
    if (ready(value)) return value;
    await sleep(50);
  }
  return read();
};
const comesToRead = async (read, expected) => assert.deepEqual(await eventually(read, (value) => isDeepStrictEqual(value, expected)), expected);

const notes = (pitch) => Array.from({ length: 8 }, (_, i) => ({ beat: i, dur: 0.5, pitch, vel: 90, ch: 0 }));
const synth = { type: 'synth', name: 'pluck', preset: null, params: {} };

async function session(run) {
  const temp = await tempDir('paw-follow-');
  const dir = join(temp, 'song');
  const python = findPython();
  const it = { dir, temp, mcp: null, studio: null };
  try {
    await makeSong({ python, root: dir, name: 'Follow Sketch', bpm: 120, bars: 4, tracks: [{ id: 'bass', notes: notes(36), engine: synth, gain_db: -6 }, { id: 'keys', notes: notes(60), engine: synth }] });
    it.open = async () => { it.studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python }); await sleep(600); };
    await it.open();
    it.mcp = startMcp({ mcpData: it.studio.dataDir });
    it.tool = async (name, args) => {
      const reply = await it.mcp.request('tools/call', { name, arguments: args });
      assert.equal(reply.result.isError, false, name + ': ' + reply.result.content[0].text);
      return JSON.parse(reply.result.content[0].text);
    };
    it.follow = async () => (await get(it.studio.base, '/api/follow?id=demo')).data;
    await run(it);
  } finally {
    await it.mcp?.close();
    await it.studio?.close();
    await cleanup(temp);
  }
}

const songHash = async (dir) => {
  const hash = createHash('sha256').update(await readFile(join(dir, 'song.json')));
  for (const name of (await readdir(join(dir, 'midi'))).sort()) hash.update(await readFile(join(dir, 'midi', name)));
  return hash.digest('hex');
};

test('agent work is kept with its values, survives a restart, and covers changes made while Studio was closed', () => session(async (it) => {
  assert.deepEqual(await it.tool('studio_say', { songId: 'demo', doing: 'Lifting the keys', why: 'They are buried.', tracks: ['keys'], bars: [1, 2] }), { shown: true });
  await it.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: notes(64) });
  await it.tool('studio_set_automation', { songId: 'demo', track: 'bass', automation: { gain_db: [[0, -12], [2, -6]] } });
  assert.deepEqual(await it.tool('studio_ask', { songId: 'demo', question: 'Keep it higher?', choices: ['Yes', 'No'] }), { shown: true });
  let kept = await it.follow();
  assert.equal(kept.question.text, 'Keep it higher?');
  const write = kept.events.find((event) => event.action === 'midi' && event.phase === 'finished');
  assert.equal(write.notes.keys.addedCount + write.notes.keys.transposedCount > 0, true);
  const before = await get(it.studio.base, '/api/follow/state?id=demo&state=' + write.before);
  const after = await get(it.studio.base, '/api/follow/state?id=demo&state=' + write.after);
  assert.equal(before.data.tracks.keys.notes[0][2], 60);
  assert.equal(after.data.tracks.keys.notes[0][2], 64);

  const count = kept.events.length;
  await it.studio.close();
  await it.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: notes(67) });
  await it.open();
  kept = await it.follow();
  assert.equal(kept.events.length, count + 1, 'the history from before the restart, and the change made meanwhile');
  const missed = kept.events.at(-1);
  assert.equal(missed.kind, 'journal');
  assert.equal(missed.notes.keys.span.high, 67, 'a change made while Studio was closed keeps its values');
  assert.equal(kept.question, null, 'the song changed since the question was asked');

  // Turning Learn on lists old journal rows for Learn; the history must not take them a second time.
  await browserPost(it.studio.port, '/api/learn/enable', { enabled: true });
  await sleep(1200);
  assert.equal((await it.follow()).events.length, count + 1);
}));

test('while Studio only records, a call keeps the song itself and does not wait for Studio', () => session(async (it) => {
  const data = join(it.temp, 'held');
  await mkdir(join(data, 'follow'), { recursive: true });
  const reports = [];
  const held = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      if (request.url === '/api/session') return response.end(JSON.stringify({ session: 's1' }));
      reports.push(JSON.parse(body));
      held.push(response);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await writeFile(join(data, 'follow', 'on'), '{}');
    await writeFile(join(data, 'session.json'), JSON.stringify({ port: server.address().port, session: 's1', token: 'a'.repeat(64) }));
    await writeFile(join(data, 'config.json'), JSON.stringify({ engine: repoRoot, songs: [{ id: 'demo', dir: it.dir }] }));
    const asked = Date.now();
    let waited = null;
    await traceTool({ dataDir: data, name: 'studio_write_midi', args: { songId: 'demo', track: 'keys' }, tools: [] }, async () => {
      waited = Date.now() - asked;
      await writeFile(join(it.dir, 'midi', 'keys.mid'), 'changed');
      return {};
    });
    // A report that is waited for is given up after 800 ms.
    assert.ok(waited < 700, 'the call ran after ' + waited + ' ms');
    await eventually(() => reports, (list) => list.length > 0);
    assert.match(reports[0].before, /^[0-9a-f]{32}$/);
    const kept = await statePicture({ id: 'demo', dir: it.dir }, reports[0].before);
    assert.equal(kept.tracks.keys.notes[0][2], 60, 'the song as it was before the call');
  } finally {
    held.forEach((response) => response.end('{}'));
    server.closeAllConnections();
    server.close();
  }
}));

test('a write that changes nothing is not listed as a change, and each Undo is named after what it really took back', () => session(async (it) => {
  const told = async () => account((await it.follow()).events, { trackIds: ['bass', 'keys'] }).entries.map((entry) => entry.title).reverse();
  const level = (gain_db) => it.tool('studio_action', { action: 'track.update', args: { id: 'demo', track: 'bass', gain_db } });
  await level(-9);
  await level(-9);
  await it.tool('studio_set_engine', { songId: 'demo', track: 'keys', type: 'synth', name: 'sine' });
  await comesToRead(told, ['Bass gets quieter by 3 dB', 'Keys get a new sound']);
  await it.tool('studio_undo', { songId: 'demo' });
  await it.tool('studio_undo', { songId: 'demo' });
  await comesToRead(async () => (await told()).slice(2), ['Took back: Keys get a new sound', 'Took back: Bass gets quieter by 3 dB']);
  const before = await told();
  await it.studio.close();
  await level(-6);
  await it.open();
  await sleep(1200);
  assert.deepEqual(await told(), before, 'a write that changed nothing while Studio was closed');
}));

test('an Undo run as an engine operation is recorded as an Undo, so the next one and the account name the right change', () => session(async (it) => {
  const titles = async () => account((await it.follow()).events, { trackIds: ['bass', 'keys'] }).entries.map((entry) => entry.title).reverse();
  await it.tool('studio_action', { action: 'track.update', args: { id: 'demo', track: 'bass', gain_db: -9 } });
  await it.tool('studio_set_engine', { songId: 'demo', track: 'keys', type: 'synth', name: 'sine' });
  await it.tool('studio_action', { action: 'command', args: { id: 'demo', operation: 'project.undo' } });
  assert.equal((await it.tool('studio_journal', { songId: 'demo' })).next_undo, 'Set bass gain -9 dB');
  await comesToRead(async () => (await titles()).at(-1), 'Took back: Keys get a new sound');
  await it.tool('studio_action', { action: 'command', args: { id: 'demo', operation: 'project.redo' } });
  assert.match((await it.tool('studio_journal', { songId: 'demo' })).next_undo, /instrument/);
  await comesToRead(titles, ['Bass gets quieter by 3 dB', 'Keys get a new sound', 'Took back: Keys get a new sound', 'Put back: Keys get a new sound']);
}));

test('a tool change that moves the song to a newer file format is named for what it does, not for the format', () => session(async (it) => {
  const tools = await it.tool('studio_action', { action: 'get.tools', args: { id: 'demo' } });
  await it.tool('studio_action', { action: 'tools.edit', args: { id: 'demo', base: tools.base || tools.song_base, why: 'Room for the keys.', ops: [{ op: 'duck', from: 'keys', targets: ['bass'], amount_db: 4 }] } });
  const told = async () => account((await it.follow()).events, { trackIds: ['bass', 'keys'] }).entries.map((entry) => entry.title);
  await comesToRead(told, ['Bass gives way to the keys by up to 4 dB']);
  const [entry] = account((await it.follow()).events, { trackIds: ['bass', 'keys'] }).entries;
  assert.deepEqual([entry.values.filter((value) => /schema/i.test(value)), entry.more], [[], 0]);
}));

test('a title given with a change reaches the card, through a tool call and through studio_action', () => session(async (it) => {
  const listed = (await it.mcp.request('tools/list')).result.tools;
  for (const name of ['studio_set_engine', 'studio_action']) assert.match(listed.find((tool) => tool.name === name).inputSchema.properties.title.description, /everyday words/, name);
  assert.equal(listed.find((tool) => tool.name === 'studio_song').inputSchema.properties.title, undefined);
  await it.tool('studio_set_engine', { songId: 'demo', track: 'keys', type: 'synth', name: 'sine', title: 'Giving the keys a softer voice' });
  await it.tool('studio_action', { action: 'track.update', args: { id: 'demo', track: 'bass', gain_db: -9 }, title: 'Tucking the bass in' });
  const told = async () => account((await it.follow()).events, { trackIds: ['bass', 'keys'] }).entries.map((entry) => [entry.title, entry.said, entry.fact]).reverse();
  await comesToRead(told, [['Giving the keys a softer voice', true, 'Keys get a new sound'], ['Tucking the bass in', true, 'Bass gets quieter by 3 dB']]);
}));

test('two changes under way at once are each listed once, under the call that made them', () => session(async (it) => {
  const txn = randomUUID();
  const report = async (phase, more = {}) => assert.equal((await api(it.studio.base, '/api/learn/trace', { body: { phase, txn, tool: 'studio_write_midi', args: { songId: 'demo', track: 'keys' }, ...more } })).status, 200);
  await report('started');
  await it.tool('studio_set_automation', { songId: 'demo', track: 'bass', automation: { gain_db: [[0, -12], [2, -6]] } });
  const lane = (event) => (event.changes || []).some((change) => change.path[1] === 'bass');
  await eventually(it.follow, (kept) => kept.events.some((event) => event.phase === 'finished' && lane(event)));
  await report('finished', { ok: true });
  const events = (await it.follow()).events.filter((event) => event.phase === 'finished');
  assert.equal(events.filter(lane).length, 1, 'the bass lane is listed once');
  assert.equal(events.find(lane).action, 'track.automation');
}));

test('only a connected agent writes what the view says, and an answer closes the question', () => session(async (it) => {
  const person = await browserPost(it.studio.port, '/api/follow/say', { id: 'demo', doing: 'not an agent' });
  assert.equal(person.status, 403);
  assert.equal((await api(it.studio.base, '/api/follow/say', { body: { id: 'demo', doing: '' } })).status, 400);
  await it.tool('studio_ask', { songId: 'demo', question: 'Which ending?', choices: ['Old', 'New'] });
  assert.deepEqual(await it.tool('studio_ask', { songId: 'demo', answered: 'New' }), { shown: true });
  const kept = await it.follow();
  assert.equal(kept.question, null);
  assert.deepEqual(kept.events.map((event) => event.kind), ['ask', 'answer']);
}));

test('a history that cannot be written never fails the agent’s call', () => session(async (it) => {
  await it.studio.close();
  await rm(join(it.dir, '.pawmusic', 'follow'), { recursive: true, force: true });
  await mkdir(join(it.dir, '.pawmusic'), { recursive: true });
  await writeFile(join(it.dir, '.pawmusic', 'follow'), 'a file where the folder should be');
  await it.open();
  await it.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: notes(64) });
}));

// A WAV of one steady tone, 16-bit mono at 48 kHz.
const tone = (hz, seconds = 2) => {
  const frames = 48000 * seconds;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + frames * 2, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(96000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i += 1) wav.writeInt16LE(Math.round(9000 * Math.sin(2 * Math.PI * hz * i / 48000)), 44 + i * 2);
  return wav;
};

// A song with a recorded track and a reference the master is matched to, and one change made to it.
async function recorded(it, { seconds = 10, absolute = false } = {}) {
  const stem = join(it.dir, 'stems', 'vox.wav');
  const reference = join(it.dir, 'stems', 'reference.wav');
  await mkdir(join(it.dir, 'stems'), { recursive: true });
  await writeFile(stem, tone(330));
  await writeFile(reference, tone(550, seconds));
  const named = absolute ? reference : 'stems/reference.wav';
  execFileSync(findPython(), ['-B', '-c', 'import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); import project; root = Path(sys.argv[2]); project.add_track(root, track_id="vox", kind="stem", source="stems/vox.wav"); song = project.load_song(root); song.setdefault("master", {})["reference"] = {"path": sys.argv[3], "amount": 0.8}; project.save_song(root, song)', join(repoRoot, 'Tools'), it.dir, named], { windowsHide: true });
  await it.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: notes(72) });
  const written = (event) => event.action === 'midi' && event.phase === 'finished';
  const { before } = (await eventually(it.follow, (kept) => kept.events.some(written))).events.find(written);
  const folder = join(it.dir, '.pawmusic', 'follow');
  const manifestPath = join(folder, 'states', before + '.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const rendered = async () => {
    await rm(join(folder, 'audio', before + '.wav'), { force: true });
    for (let i = 0; i < 600; i++) {
      const answer = (await get(it.studio.base, '/api/follow/render?id=demo&state=' + before)).data;
      if (answer.status !== 'preparing') return answer;
      await sleep(200);
    }
    throw new Error('the render did not finish');
  };
  const sound = async () => {
    const answer = await rendered();
    assert.equal(answer.status, 'ready', answer.message);
    const response = await it.studio.fetch(it.studio.base + '/api/follow/audio?id=demo&state=' + before);
    assert.equal(response.status, 200);
    return createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex');
  };
  return { stem, reference, named, folder, manifest, manifestPath, rendered, sound };
}

test('before plays the audio the song had then, after a file is replaced or removed', () => session(async (it) => {
  const { stem, reference, folder, manifest, sound } = await recorded(it);
  assert.deepEqual(Object.keys(manifest.audio || {}).sort(), ['stems/reference.wav', 'stems/vox.wav'], 'the state keeps the audio the song reads');
  const heard = await sound();
  await writeFile(stem, tone(880));
  await writeFile(reference, tone(3000, 10));
  assert.equal(await sound(), heard, 'a newer recording under the same name is not heard as before');
  await rm(stem);
  await rm(reference);
  // Opening Studio clears what no state names; old dates make sure the kept audio is named.
  await it.studio.close();
  const long = new Date(Date.now() - 3600000);
  for (const name of await readdir(join(folder, 'blobs'))) await utimes(join(folder, 'blobs', name), long, long);
  await it.open();
  await it.follow();
  assert.equal(await sound(), heard, 'a removed recording is still there to hear');
}));

test('a state without a copy of the reference is refused, never heard with the current one', () => session(async (it) => {
  const { reference, manifest, manifestPath, rendered } = await recorded(it);
  delete manifest.audio['stems/reference.wav'];
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(reference, tone(3000, 10));
  const answer = await rendered();
  assert.equal(answer.status, 'failed', 'the current reference stood in for the one the state had');
  assert.match(answer.message, /no longer keeps/);
}));

test('a reference named by its full path is heard as it was, not as it is now', () => session(async (it) => {
  const { reference, sound } = await recorded(it, { absolute: true });
  const heard = await sound();
  await writeFile(reference, tone(3000, 10));
  assert.equal(await sound(), heard);
}));

test('older room sends use one measured response across two kept mixes', () => session(async (it) => {
  await it.tool('studio_set_sends', { songId: 'demo', track: 'keys', sends: { room: -12 } });
  await it.tool('studio_set_sends', { songId: 'demo', track: 'keys', sends: { room: -9 } });
  const done = (page) => page.events.filter((event) => event.phase === 'finished' && event.before && event.after);
  const { before, after } = done(await eventually(it.follow, (page) => done(page).length >= 2)).at(-1);
  const { status, data } = await get(it.studio.base, '/api/follow/live?id=demo&before=' + before + '&after=' + after);
  assert.equal(status, 200, JSON.stringify(data.error));
  assert.deepEqual(data.before.sounds, data.after.sounds);
  assert.equal(Object.keys(data.before.sounds).length, 1);
  assert.deepEqual(data.before.tracks, data.after.tracks);
  assert.notEqual(data.before.song.tracks.keys.sends.room, data.after.song.tracks.keys.sends.room);
  assert.equal(data.before.song.returns.room.chain.at(-1).fx, 'paw:cabinet');
  const file = Object.values(data.before.sounds)[0];
  const res = await it.studio.fetch(it.studio.base + '/api/follow/stem?id=demo&file=' + file);
  assert.equal(res.status, 200);
  assert.ok((await res.arrayBuffer()).byteLength > 48000);
  await it.tool('studio_action', { action: 'track.update', args: { id: 'demo', track: 'keys', mute: true } });
  const muted = done(await eventually(it.follow, (page) => done(page).length >= 3)).at(-1);
  const pair = await get(it.studio.base, '/api/follow/live?id=demo&before=' + muted.before + '&after=' + muted.after);
  assert.equal(pair.status, 200);
  assert.equal(pair.data.after.tracks.keys, undefined);
  assert.ok(pair.data.after.song.returns.room, 'the core still resolves a muted send');
  assert.deepEqual(pair.data.after.sounds, {});
}));

test('live comparison shares unchanged prints, streams the changed notes and never makes a master', () => session(async (it) => {
  await it.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: notes(72) });
  const written = (event) => event.action === 'midi' && event.phase === 'finished';
  const { before, after } = (await eventually(it.follow, (page) => page.events.some(written))).events.find(written);
  const untouched = await songHash(it.dir);
  const url = '/api/follow/live?id=demo&before=' + before + '&after=' + after;
  const { status, data } = await get(it.studio.base, url);
  assert.equal(status, 200, JSON.stringify(data.error));
  assert.equal(data.before.tracks.bass, data.after.tracks.bass);
  assert.notEqual(data.before.tracks.keys, data.after.tracks.keys);
  assert.equal(Object.keys(data.layouts).length, 3);
  for (const side of [data.before, data.after]) {
    const layout = data.layouts[side.tracks.keys];
    assert.ok(layout.frames > 48000 && layout.data >= 44 && layout.rate === 48000);
    const res = await it.studio.fetch(it.studio.base + '/api/follow/stem?id=demo&file=' + side.tracks.keys, { headers: { range: 'bytes=0-31' } });
    assert.equal(res.status, 206);
    assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString(), 'RIFF');
    assert.equal(side.song.master.ceiling_db, null);
    assert.equal(side.song.master.gain_db, 0);
  }
  const folder = join(it.dir, '.pawmusic', 'follow');
  assert.deepEqual(await readdir(join(folder, 'audio')).catch(() => []), []);
  assert.deepEqual(await readdir(join(folder, 'render', 'song', 'renders')).catch(() => []), []);
  assert.equal((await get(it.studio.base, '/api/follow/stem?id=demo&file=..%2Fsong.json')).status, 404);
  assert.equal((await get(it.studio.base, url.replace(before, 'f'.repeat(32)))).status, 404);
  assert.equal(await songHash(it.dir), untouched);
}));

test('idle cleanup keeps both sides of a primed pair streamable until Studio closes', () => session(async (it) => {
  await it.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: notes(72) });
  const written = (event) => event.action === 'midi' && event.phase === 'finished';
  const { before, after } = (await eventually(it.follow, (page) => page.events.some(written))).events.find(written);
  const { status, data } = await get(it.studio.base, '/api/follow/live?id=demo&before=' + before + '&after=' + after);
  assert.equal(status, 200, JSON.stringify(data.error));
  const clean = () => execFileSync(findPython(), ['-B', '-c',
    'import processed, sys; from pathlib import Path; processed.prune_follow(Path(sys.argv[1]), 0)', it.dir],
    { cwd: join(repoRoot, 'Tools'), windowsHide: true });
  clean();
  for (const side of [data.before, data.after]) {
    const res = await it.studio.fetch(it.studio.base + '/api/follow/stem?id=demo&file=' + side.tracks.keys, { headers: { range: 'bytes=400-463' } });
    assert.equal(res.status, 206);
    assert.equal((await res.arrayBuffer()).byteLength, 64);
  }
  const cache = join(it.dir, '.pawmusic', 'follow', 'live', 'song', '.paw_cache');
  await it.studio.close();
  clean();
  const left = await readdir(cache);
  assert.ok(!left.includes(data.before.tracks.keys) && !left.includes(data.after.tracks.keys));
}));

test('before and after are rendered from the kept states without touching the song', () => session(async (it) => {
  await it.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: notes(72) });
  const written = (event) => event.action === 'midi' && event.phase === 'finished';
  const write = (await eventually(it.follow, (kept) => kept.events.some(written))).events.find(written);
  const untouched = await songHash(it.dir);
  const sound = async (state) => {
    for (let i = 0; i < 600; i++) {
      const answer = (await get(it.studio.base, '/api/follow/render?id=demo&state=' + state)).data;
      assert.notEqual(answer.status, 'failed', answer.message);
      if (answer.status === 'ready') break;
      await sleep(200);
    }
    const response = await it.studio.fetch(it.studio.base + '/api/follow/audio?id=demo&state=' + state);
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };
  const before = await sound(write.before);
  const after = await sound(write.after);
  assert.equal(before.subarray(0, 4).toString(), 'RIFF');
  assert.notDeepEqual(before, after);
  assert.equal(await songHash(it.dir), untouched);
  assert.equal((await get(it.studio.base, '/api/follow/audio?id=demo&state=' + 'f'.repeat(32))).status, 404);
}));
