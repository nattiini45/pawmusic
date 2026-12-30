// Two writers on one song. Real processes throughout: the Studio server and its helper, the stdio
// connector and its own helper, the saved song read back.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { recordJournal } from '../miniapp/node/lib.mjs';
import { browserPost, cleanup, dashboardCookie, findPython, get, makeSong, post, startMcp, startStudio, tempDir, repoRoot } from './_harness.mjs';

const row = (beat, pitch) => ({ beat, dur: 1, pitch, vel: 100, ch: 0, track: 0 });
const fx = (...gains) => gains.map((gain_db) => ({ fx: 'Gain', gain_db }));

async function setup(t) {
  const tmp = await tempDir('paw-revision-');
  const dir = join(tmp, 'song');
  await makeSong({ python: findPython(), root: dir, bars: 8, tracks: [
    { id: 'keys', notes: [row(0, 60), row(4, 62)], fx: fx(-1) },
    { id: 'bass', notes: [row(0, 40)], fx: fx(-2) },
  ] });
  const studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  t.after(async () => {
    mcp.close?.();
    await studio.close();
    await cleanup(tmp);
  });
  const port = Number(new URL(studio.base).port);
  const tool = async (name, args) => {
    const res = (await mcp.request('tools/call', { name, arguments: args })).result;
    let data = res.content[0].text;
    try { data = JSON.parse(data); } catch { /* a plain refusal */ }
    return { error: res.isError, data, code: res.structuredContent?.error?.code };
  };
  const song = async () => (await get(studio.base, '/api/song?id=demo&fresh=1')).data;
  // The Studio page: a browser cookie, never the connector's token.
  const page = (path, body) => browserPost(port, path, { id: 'demo', ...body });
  const window = async (path, body) => {
    const key = JSON.parse(await readFile(join(studio.dataDir, 'window.json'), 'utf8')).key;
    const res = await fetch(studio.base + path, { method: 'POST', headers: { authorization: 'Window ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'demo', ...body }) });
    return { status: res.status, data: await res.json() };
  };
  const journal = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries;
  // What Ctrl+Z in the Studio page would take back: the journal row that made the musician's newest step.
  const pageNextUndo = async () => {
    const res = await fetch(studio.base + '/api/history?id=demo', { headers: { cookie: await dashboardCookie(port), 'sec-fetch-site': 'same-origin' } });
    const { next_undo: step } = await res.json();
    return (await journal()).findLast((entry) => entry.steps?.includes(step?.n))?.text;
  };
  return { dir, studio, port, tool, song, page, window, journal, pageNextUndo };
}

test('a replaced effect chain that another writer changed is refused, in words, and nothing is written', async (t) => {
  const s = await setup(t);
  const seen = (await s.song()).revision;
  assert.equal((await s.page('/api/track/fx', { track: 'keys', fx: fx(-1, -3), expect_revision: seen })).status, 200);
  const late = await s.window('/api/track/fx', { track: 'keys', fx: fx(-6), expect_revision: seen });
  assert.equal(late.status, 409, JSON.stringify(late.data));
  assert.equal(late.data.error.code, 'changed_since_read');
  assert.match(late.data.error.message, /keys's effects changed \(now Gain, Gain\)/);
  assert.deepEqual((await s.song()).song.tracks.keys.fx.map((stage) => stage.gain_db), [-1, -3]);
});

test('writers on other tracks and on other parts of one track do not block each other', async (t) => {
  const s = await setup(t);
  const seen = (await s.song()).revision;
  assert.equal((await s.page('/api/track/fx', { track: 'keys', fx: fx(-3), expect_revision: seen })).status, 200);
  assert.equal((await s.window('/api/track/fx', { track: 'bass', fx: fx(-4), expect_revision: seen })).status, 200);
  assert.equal((await s.window('/api/song/sections', { sections: [{ id: 'a', name: 'Verse', start_bar: 0, end_bar: 4, color: '#888888' }], expect_revision: seen })).status, 200);
  assert.equal((await s.window('/api/track/update', { track: 'keys', gain_db: -5, expect_revision: seen })).status, 200);
  const now = (await s.song()).song;
  assert.equal(now.tracks.keys.fx[0].gain_db, -3);
  assert.equal(now.tracks.bass.fx[0].gain_db, -4);
  assert.equal(now.tracks.keys.gain_db, -5);
  assert.equal(now.sections.length, 1);
});

test('one writer may write the same list twice from one read, but not over another writer', async (t) => {
  const s = await setup(t);
  const seen = (await s.song()).revision;
  const first = await s.window('/api/track/fx', { track: 'keys', fx: fx(-3), expect_revision: seen });
  assert.equal(first.status, 200);
  assert.match(first.data.revision, /^[0-9a-f]{16}$/);
  assert.equal((await s.window('/api/track/fx', { track: 'keys', fx: fx(-4), expect_revision: seen })).status, 200);
  assert.equal((await s.page('/api/track/fx', { track: 'keys', fx: fx(-9), expect_revision: (await s.song()).revision })).status, 200);
  assert.equal((await s.window('/api/track/fx', { track: 'keys', fx: fx(-5), expect_revision: seen })).status, 409);
});

test('the page and the other window may not replace a filled list without a revision; an empty one needs none', async (t) => {
  const s = await setup(t);
  for (const send of [s.page, s.window]) {
    const blind = await send('/api/track/fx', { track: 'keys', fx: [] });
    assert.equal(blind.status, 409, JSON.stringify(blind.data));
    assert.equal(blind.data.error.code, 'revision_required');
    const notes = await send('/api/midi', { track: 'keys', notes: [row(0, 70)] });
    assert.equal(notes.data.error.code, 'revision_required');
  }
  assert.equal((await s.page('/api/song/sections', { sections: [{ id: 'a', name: 'Intro', start_bar: 0, end_bar: 2, color: '#888888' }] })).status, 200);
  assert.equal((await post(s.studio.base, '/api/track/fx', { id: 'demo', track: 'keys', fx: [] })).status, 200, 'other callers keep working');
});

test('every other write refuses when the part it names has changed', async (t) => {
  const s = await setup(t);
  const setUp = async (path, body) => assert.equal((await s.page(path, { ...body, expect_revision: (await s.song()).revision })).status, 200, path);
  await setUp('/api/song/returns', { returns: { room: { chain: [], gain_db: -6 } } });
  const cases = [
    ['/api/track/sends', { track: 'keys', sends: { room: -12 } }, { track: 'keys', sends: { room: -18 } }],
    ['/api/song/returns', { returns: { room: { chain: [], gain_db: -9 } } }, { returns: { room: { chain: [], gain_db: -3 } } }],
    ['/api/track/automation', { track: 'keys', automation: { gain_db: [[0, -3]] } }, { track: 'keys', automation: { pan: [[0, 1]] } }],
    ['/api/song/sections', { sections: [{ id: 'a', name: 'One', start_bar: 0, end_bar: 2, color: '#888888' }] }, { sections: [] }],
    ['/api/song/master', { master: { gain_db: -2 } }, { master: { gain_db: -4 } }],
    ['/api/song/loop', { loop: { enabled: true } }, { loop: { enabled: false } }],
    ['/api/song/set', { bpm: 130 }, { bpm: 90 }],
    ['/api/track/update', { track: 'keys', pan: 0.5 }, { track: 'keys', pan: -0.5 }],
    ['/api/track/lock', { track: 'bass', locked: true }, { track: 'bass', locked: false }],
    ['/api/abc', { track: 'keys', abc: 'X:1\nL:1/4\nK:C\nC D E F|' }, { track: 'keys', abc: 'X:1\nL:1/4\nK:C\nG G G G|' }],
    ['/api/midi/ops', { track: 'keys', op: 'transpose', args: { semitones: 1 } }, { track: 'keys', op: 'transpose', args: { semitones: 2 } }],
    ['/api/track/remove', { track: 'keys' }, { track: 'keys' }],
  ];
  for (const [path, first, second] of cases.slice(0, -1)) {
    const seen = (await s.song()).revision;
    await setUp(path, first);
    const saved = (await s.song()).revision;
    const late = await s.window(path, { ...second, expect_revision: seen });
    assert.equal(late.status, 409, path + ' ' + JSON.stringify(late.data));
    assert.equal(late.data.error.code, 'changed_since_read', path);
    assert.equal((await s.song()).revision, saved, path + ' wrote nothing');
  }
  const seen = (await s.song()).revision;
  await setUp('/api/track/update', { track: 'keys', gain_db: -11 });
  for (const [path, body] of [['/api/track/remove', { track: 'keys' }], ['/api/undo', {}], ['/api/redo', {}]]) {
    const late = await s.window(path, { ...body, expect_revision: seen });
    assert.equal(late.status, 409, path + ' ' + JSON.stringify(late.data));
    assert.match(late.data.error.message, /keys/, path);
  }
  assert.ok((await s.song()).song.tracks.keys);
});

test('two writers at once on one list: exactly one lands', async (t) => {
  const s = await setup(t);
  const seen = (await s.song()).revision;
  const both = await Promise.all([
    s.page('/api/track/fx', { track: 'keys', fx: fx(-3), expect_revision: seen }),
    s.window('/api/track/fx', { track: 'keys', fx: fx(-4), expect_revision: seen }),
  ]);
  assert.deepEqual(both.map((res) => res.status).sort(), [200, 409]);
});

test('the connector sends what its agent read, without being asked', async (t) => {
  const s = await setup(t);
  assert.equal((await s.tool('studio_song', { songId: 'demo' })).error, false);
  await s.page('/api/track/fx', { track: 'keys', fx: fx(-1, -7), expect_revision: (await s.song()).revision });
  const late = await s.tool('studio_set_fx', { songId: 'demo', track: 'keys', fx: fx(-2) });
  assert.equal(late.error, true, JSON.stringify(late.data));
  assert.equal(late.code, 'changed_since_read');
  const viaAction = await s.tool('studio_action', { action: 'track.fx', args: { id: 'demo', track: 'keys', fx: fx(-2) } });
  assert.equal(viaAction.error, true, JSON.stringify(viaAction.data));
  assert.equal((await s.tool('studio_set_fx', { songId: 'demo', track: 'bass', fx: fx(-8) })).error, false, 'another track');
  assert.equal((await s.tool('studio_song', { songId: 'demo' })).error, false);
  assert.equal((await s.tool('studio_set_fx', { songId: 'demo', track: 'keys', fx: fx(-2) })).error, false);
  assert.equal((await s.tool('studio_set_fx', { songId: 'demo', track: 'keys', fx: fx(-3) })).error, false, 'its own write again');
});

test('an agent that never read a list is not refused for having written it before', async (t) => {
  const s = await setup(t);
  assert.equal((await s.tool('studio_set_fx', { songId: 'demo', track: 'keys', fx: fx(-2) })).error, false);
  await s.page('/api/track/fx', { track: 'keys', fx: fx(-7), expect_revision: (await s.song()).revision });
  assert.equal((await s.tool('studio_set_fx', { songId: 'demo', track: 'keys', fx: fx(-3) })).error, false, 'as before the check');
});

test('the other window is recorded as the person, and no other credential can claim it', async (t) => {
  const s = await setup(t);
  assert.equal((await s.window('/api/track/update', { track: 'keys', gain_db: -3 })).status, 200);
  const claimed = await fetch(s.studio.base + '/api/track/update', { method: 'POST', headers: { authorization: 'Bearer ' + JSON.parse(await readFile(join(s.studio.dataDir, 'session.json'), 'utf8')).token, 'content-type': 'application/json', 'x-pawmusic-writer': 'window', 'x-pawmusic-surface': 'window', via: 'window' }, body: JSON.stringify({ id: 'demo', track: 'keys', gain_db: -4, via: 'window' }) });
  assert.equal(claimed.status, 200);
  const rows = await s.journal();
  assert.deepEqual(rows.map((row) => [row.actor, row.via ?? '']), [['user', 'window'], ['agent', '']]);
  const forged = await fetch(s.studio.base + '/api/track/update', { method: 'POST', headers: { authorization: 'Window ' + 'a'.repeat(64), 'content-type': 'application/json' }, body: JSON.stringify({ id: 'demo', track: 'keys', gain_db: -5 }) });
  assert.equal(forged.status, 401);
  for (const [path, body] of [['/api/config', { engine: s.dir }], ['/api/learn/enable', { enabled: true }], ['/api/master/ai', { confirm: 'AI' }]]) {
    assert.equal((await s.window(path, body)).status, 403, path);
  }
});

test('a write that changes nothing says so and is never named as what Undo removes, whoever sends it', async (t) => {
  const s = await setup(t);
  const { token } = JSON.parse(await readFile(join(s.studio.dataDir, 'session.json'), 'utf8'));
  const agent = async (path, body) => {
    const res = await fetch(s.studio.base + path, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'demo', ...body }) });
    return { status: res.status, data: await res.json() };
  };
  const writes = [
    ['/api/track/update', { track: 'bass', gain_db: -2 }],
    ['/api/track/fx', { track: 'bass', fx: fx(-4) }],
    ['/api/song/sections', { sections: [{ id: 'a', name: 'Verse', start_bar: 0, end_bar: 4, color: '#888888' }] }],
    ['/api/song/loop', { loop: { enabled: true, start_bar: 0, end_bar: 4 } }],
  ];
  const revision = async () => (await s.song()).revision;
  const send = async (who, path, body) => who(path, { ...body, expect_revision: await revision() });
  for (const [path, body] of writes) assert.equal((await send(s.page, path, body)).status, 200, path);
  assert.equal((await send(s.page, '/api/track/update', { track: 'keys', gain_db: -3 })).status, 200);
  const real = (await s.journal()).at(-1).text;
  const nextUndo = s.pageNextUndo;
  assert.equal(await nextUndo(), real);

  const before = await revision();
  for (const [name, who] of [['page', s.page], ['window', s.window], ['agent', agent]]) {
    for (const [path, body] of writes) {
      const res = await send(who, path, body);
      assert.equal(res.status, 200, name + ' ' + path + ' ' + JSON.stringify(res.data));
      assert.equal(res.data.revision, before, name + ' ' + path);
      assert.equal(res.data.journal?.unchanged, true, name + ' ' + path);
      assert.match(res.data.journal.text, /^Nothing changed: /, name + ' ' + path);
      assert.equal(res.data.unchanged, undefined);
    }
  }
  assert.equal((await s.tool('studio_set_fx', { songId: 'demo', track: 'bass', fx: fx(-4) })).error, false);
  const rows = await s.journal();
  assert.equal(rows.at(-1).unchanged, true);
  assert.deepEqual(rows.filter((item) => item.unchanged).map((item) => item.state), Array(13).fill(undefined));
  assert.equal(await nextUndo(), real);

  const undone = await s.page('/api/undo', {});
  assert.equal(undone.status, 200);
  assert.equal(undone.data.undid, real);
  assert.equal((await s.song()).song.tracks.keys.gain_db ?? 0, 0);
});

test('an engine command that only reads, and an export, are not what Undo removes', async (t) => {
  const s = await setup(t);
  const command = async (operation, fields = {}) => {
    const res = await s.page('/api/command', { operation, fields });
    assert.equal(res.status, 200, operation + ' ' + JSON.stringify(res.data));
    assert.equal(res.data.unchanged, undefined);
    return (await s.journal()).at(-1);
  };
  const nextUndo = s.pageNextUndo;
  const changed = await command('project.set-tempo', { bpm: 90 });
  assert.equal(changed.unchanged, undefined);
  assert.equal(await nextUndo(), changed.text);
  assert.equal((await command('project.status')).unchanged, true);
  assert.equal((await command('project.set-tempo', { bpm: 90 })).unchanged, true);
  await recordJournal(s.studio.dataDir, 'demo', 'user', 'export', 'studio', null, { format: 'wav' });
  assert.equal(await nextUndo(), changed.text);
});
