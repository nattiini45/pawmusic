// Who made each change. An agent's tools go in the same way as the Studio's own actions, so the open page
// saves first; Undo takes back only the caller's own change; any step can be taken back by itself.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { browserPost, cleanup, dashboardCookie, findPython, get, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const note = (beat, pitch) => ({ beat, dur: 1, pitch, vel: 90, ch: 0 });

async function setup(t) {
  const tmp = await tempDir('paw-authors-');
  const dir = join(tmp, 'song');
  const python = findPython();
  await makeSong({ python, root: dir, bars: 8, tracks: [{ id: 'keys', notes: [note(0, 60), note(4, 62)] }, { id: 'bass', notes: [note(0, 36)] }] });
  const studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', title: 'Codex', version: '1' } });
  let page = null;
  t.after(async () => {
    await page?.close();
    await mcp.close?.();
    await studio.close();
    await cleanup(tmp);
  });
  const tool = async (name, args) => {
    const res = (await mcp.request('tools/call', { name, arguments: { songId: 'demo', ...args } })).result;
    return { error: res.isError, text: res.content[0].text, data: res.isError ? null : JSON.parse(res.content[0].text) };
  };
  const person = (path, body = {}) => browserPost(studio.port, path, { id: 'demo', ...body });
  const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
  const midi = async (track = 'keys') => (await get(studio.base, '/api/midi?id=demo&fresh=1&track=' + track)).data.to_json;
  const pitches = async (track) => (await midi(track)).notes.map((item) => item.pitch);
  const journal = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries;
  const openPage = async (onFlush) => { page = await standInPage(studio, onFlush); };
  return { dir, python, studio, mcp, tool, person, song, midi, pitches, journal, openPage };
}

// A Studio page as the server sees one: it polls, and answers a flush by saving what it has pending.
async function standInPage(studio, onFlush) {
  const client = 'stand-in-page-0001';
  const headers = { cookie: await dashboardCookie(studio.port), 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
  const base = 'http://127.0.0.1:' + studio.port;
  const asked = [];
  let open = true;
  const next = async () => (await fetch(base + '/api/session/next?client=' + client + '&kind=page', { headers })).json();
  await next();
  const loop = (async () => {
    while (open) {
      const command = await next();
      if (command.id) {
        asked.push(command.body.action);
        let reply;
        try {
          reply = { result: await onFlush(client) };
        } catch (error) {
          reply = { error: error.message };
        }
        await fetch(base + '/api/session/reply', { method: 'POST', headers, body: JSON.stringify({ id: command.id, client, ...reply }) });
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  return { asked, close: async () => { open = false; await loop; } };
}

test('a page that cannot save its edits stops an agent tool as it stops a Studio action', async (t) => {
  const s = await setup(t);
  assert.equal((await s.tool('studio_set_engine', { track: 'bass', type: 'synth', name: 'sine' })).error, false);
  const before = await s.song();
  const notes = await s.pitches();
  await s.openPage(() => { throw new Error('two notes are not saved yet'); });
  for (const [name, args] of [
    ['studio_write_midi', { track: 'keys', notes: [note(0, 72)] }],
    ['studio_set_sends', { track: 'keys', sends: {} }],
    ['studio_set_engine', { track: 'keys', type: 'synth', name: 'saw' }],
    ['studio_add_track', { track: 'lead' }],
    ['studio_midi_ops', { track: 'keys', op: 'transpose', args: { semitones: 2 } }],
    ['studio_undo', {}],
  ]) {
    const res = await s.tool(name, args);
    assert.equal(res.error, true, name + ' wrote although the page could not save');
    assert.match(res.text, /two notes are not saved yet/, name);
  }
  assert.deepEqual(await s.song(), before);
  assert.deepEqual(await s.pitches(), notes);
});

test('an agent Undo leaves the note the page saved as it was asked to', async (t) => {
  const s = await setup(t);
  assert.equal((await s.tool('studio_set_engine', { track: 'bass', type: 'synth', name: 'sine' })).error, false);
  let pending = true;
  await s.openPage(async () => {
    if (!pending) return {};
    pending = false;
    const doc = (await get(s.studio.base, '/api/midi?id=demo&fresh=1&track=keys')).data;
    const notes = doc.to_json.notes.map((item) => note(item.start_beat, item.pitch));
    const saved = await s.person('/api/midi', { track: 'keys', notes: [...notes, note(8, 67)], cc: [], wheel: [], ticks_per_beat: 960, base: doc.file_sha });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    return {};
  });
  const undone = await s.tool('studio_undo', {});
  assert.equal(undone.error, false, undone.text);
  assert.match(undone.data.undid, /instrument/);
  assert.equal((await s.song()).tracks.bass.engine.name, 'pluck');
  assert.deepEqual(await s.pitches(), [60, 62, 67], 'the note the musician drew stays');
});

test('the journal names the agent, Ctrl+Z is the musician\'s own, and an agent\'s changes come back by step or by time', async (t) => {
  const s = await setup(t);
  const was = (await s.song()).tracks.keys.gain_db;
  assert.equal((await s.person('/api/track/update', { track: 'keys', gain_db: -9 })).status, 200);
  assert.equal((await s.tool('studio_set_engine', { track: 'bass', type: 'synth', name: 'sine' })).error, false);
  assert.equal((await s.tool('studio_midi_ops', { track: 'keys', op: 'transpose', args: { semitones: 12 } })).error, false);
  const rows = await s.journal();
  const mine = rows.filter((row) => row.actor === 'agent');
  assert.deepEqual(mine.map((row) => row.agent), ['Codex', 'Codex']);
  assert.ok(rows.every((row) => row.steps?.length === 1), JSON.stringify(rows.map((row) => row.steps)));

  const undone = await s.person('/api/undo');
  assert.equal(undone.status, 200, JSON.stringify(undone.data));
  assert.equal((await s.song()).tracks.keys.gain_db, was, 'the musician\'s fader goes back');
  assert.equal((await s.song()).tracks.bass.engine.name, 'sine', 'the agent\'s work stays');
  const nothing = await s.person('/api/undo');
  assert.equal(nothing.status, 409);
  assert.match(nothing.data.error.message, /Nothing of your own to undo.*Codex/);

  const one = await s.person('/api/history/take-back', { steps: mine[0].steps });
  assert.equal(one.status, 200, JSON.stringify(one.data));
  assert.deepEqual(one.data.took, [mine[0].text]);
  assert.equal((await s.song()).tracks.bass.engine.name, 'pluck');
  assert.deepEqual(await s.pitches(), [72, 74], 'the other agent change stays');

  const history = (await get(s.studio.base, '/api/history?id=demo')).data.steps;
  const since = history.find((step) => step.n === mine[0].steps[0]).at;
  const rest = await s.person('/api/history/take-back', { since, agent: 'Codex' });
  assert.equal(rest.status, 200, JSON.stringify(rest.data));
  assert.deepEqual(await s.pitches(), [60, 62]);
  assert.equal((await s.journal()).at(-1).kind, 'take_back');
  const again = await s.person('/api/history/take-back', { steps: mine[0].steps });
  assert.equal(again.status, 409);
  assert.match(again.data.error.message, /already taken back/);
});

test('studio_write_midi keeps the controllers and pitch wheel the file has', async (t) => {
  const s = await setup(t);
  const doc = (await get(s.studio.base, '/api/midi?id=demo&fresh=1&track=keys')).data;
  const cc = [{ beat: 1, ch: 0, track: 0, control: 11, value: 80 }];
  const wheel = [{ beat: 2, ch: 0, track: 0, pitch: 1000 }];
  const saved = await s.person('/api/midi', { track: 'keys', notes: [note(0, 60)], cc, wheel, ticks_per_beat: 960, base: doc.file_sha });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const was = await s.midi();
  assert.equal((await s.tool('studio_write_midi', { track: 'keys', notes: [note(0, 65)] })).error, false);
  const now = await s.midi();
  assert.deepEqual(now.notes.map((item) => item.pitch), [65]);
  assert.deepEqual([now.cc, now.wheel], [was.cc, was.wheel]);
});

test('OK closes a notice for good, after a reload and for the other window', async (t) => {
  const s = await setup(t);
  execFileSync(s.python, ['-B', '-c', 'import sys\nfrom pathlib import Path\nsys.path.insert(0, sys.argv[2])\nimport project\nproject._notice(Path(sys.argv[1]), "interrupted", "A change was taken back.")', s.dir, join(repoRoot, 'Tools')], { stdio: 'pipe' });
  const notices = async () => (await get(s.studio.base, '/api/song?id=demo&fresh=1')).data.status.notices.map((row) => row.id);
  const [id] = await notices();
  assert.ok(id);
  const agent = await fetch(s.studio.base + '/api/session/notice-ok', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'demo', ids: [id] }) });
  assert.notEqual(agent.status, 200);
  assert.deepEqual(await notices(), [id]);
  const ok = await s.person('/api/session/notice-ok', { ids: [id] });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual(await notices(), []);
  assert.deepEqual((await get(s.studio.base, '/api/journal?id=demo')).data.read_notices, [id]);
});
