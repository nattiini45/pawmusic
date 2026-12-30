// A Studio click and a connected agent edit different properties of one track at the same time.
// Real processes throughout: the Studio server and its engine helper, the stdio MCP server and its
// own helper. One writer is paused inside its save after it read the song; the other runs meanwhile.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserPost, cleanup, findPython, get, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const holdHook = join(here, '_hold_save');
const libUrl = pathToFileURL(join(here, '..', 'miniapp', 'node', 'lib.mjs')).href;

async function waitFor(path) {
  for (let i = 0; i < 3000 && !existsSync(path); i += 1) await sleep(10);
  assert.ok(existsSync(path), path + ' never appeared');
}

async function mutedBassSong(tmp) {
  const python = findPython();
  const dir = join(tmp, 'song');
  await makeSong({ python, root: dir, name: 'Synthetic Harbor', bars: 2, tracks: [
    { id: 'bass', notes: [{ beat: 0, dur: 1, pitch: 40, vel: 90 }], engine: { type: 'synth', name: 'sub_bass', preset: null, params: {} } },
  ] });
  execFileSync(python, ['-B', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import project; project.update_track(sys.argv[2], "bass", mute=True)', join(repoRoot, 'Tools'), dir]);
  return dir;
}

function restore(saved) {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const bass = (song) => ({ engine: song.tracks.bass.engine.name, mute: song.tracks.bass.mute });
const disk = async (dir) => bass(JSON.parse(await readFile(join(dir, 'song.json'), 'utf8')));

async function race(held) {
  const tmp = await tempDir('paw-concurrent-');
  const dataDir = join(tmp, 'data');
  const hold = join(tmp, 'hold');
  const saved = { PYTHONPATH: process.env.PYTHONPATH, PAWM_TEST_HOLD: process.env.PAWM_TEST_HOLD };
  let studio;
  let agents;
  let mcp;
  try {
    const dir = await mutedBassSong(tmp);
    const holdEnv = { PYTHONPATH: holdHook, PAWM_TEST_HOLD: hold };
    // The connector writes through the Studio that started last, so each writer has a server and a helper
    // of its own and either one can be held in its save.
    const open = async (holds) => {
      if (holds) Object.assign(process.env, holdEnv);
      const server = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir }] });
      assert.equal((await get(server.base, '/api/song?id=demo&fresh=1')).status, 200);
      restore(saved);
      return server;
    };
    studio = await open(held === 'studio');
    agents = await open(held === 'agent');
    mcp = startMcp({ mcpData: dataDir, env: { PAWM_TEST_HOLD: '' } });
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    await mcp.request('tools/call', { name: 'studio_song', arguments: { songId: 'demo' } });

    const unmute = () => browserPost(studio.port, '/api/track/update', { id: 'demo', track: 'bass', mute: false });
    const engine = () => mcp.request('tools/call', { name: 'studio_set_engine', arguments: { songId: 'demo', track: 'bass', type: 'synth', name: 'sine' } });
    const first = held === 'studio' ? unmute() : engine();
    await waitFor(hold + '.ready');
    const second = held === 'studio' ? engine() : unmute();
    await Promise.race([second, sleep(1500)]);
    await writeFile(hold + '.go', '1');
    const [a, b] = await Promise.all([first, second]);
    const [studioReply, agentReply] = held === 'studio' ? [a, b] : [b, a];
    assert.equal(studioReply.status, 200, JSON.stringify(studioReply.data));
    assert.equal(agentReply.result.isError, false, JSON.stringify(agentReply.result));

    const both = { engine: 'sine', mute: false };
    assert.deepEqual(await disk(dir), both);
    assert.deepEqual(bass((await get(studio.base, '/api/song?id=demo&fresh=1')).data.song), both);
    const journal = (await get(studio.base, '/api/journal?id=demo')).data.entries;
    assert.deepEqual(journal.map((entry) => entry.seq), [1, 2]);
    assert.deepEqual(journal.map((entry) => entry.actor).sort(), ['agent', 'user']);

    await agents.close();
    await studio.close();
    studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir }] });
    assert.deepEqual(bass((await get(studio.base, '/api/song?id=demo&fresh=1')).data.song), both);
    // Each writer's Undo takes back its own edit, so the newest one's writer goes first.
    const press = async (action, entry) => {
      if (entry.actor === 'user') {
        const reply = await browserPost(studio.port, '/api/' + action, { id: 'demo' });
        assert.equal(reply.status, 200, JSON.stringify(reply.data));
      } else {
        const reply = await mcp.request('tools/call', { name: 'studio_' + action, arguments: { songId: 'demo' } });
        assert.equal(reply.result.isError, false, JSON.stringify(reply.result));
      }
    };
    const [older, newer] = journal;
    const steps = [];
    for (const [action, entry] of [['undo', newer], ['undo', older], ['redo', older], ['redo', newer]]) {
      await press(action, entry);
      steps.push(await disk(dir));
    }
    const middle = steps[0];
    assert.equal((middle.engine === 'sine') + (middle.mute === false), 1, 'one Undo reverts exactly one edit: ' + JSON.stringify(steps));
    assert.deepEqual(steps.slice(1), [{ engine: 'sub_bass', mute: true }, middle, both]);
    const seqs = (await get(studio.base, '/api/journal?id=demo')).data.entries.map((entry) => entry.seq);
    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6]);
  } finally {
    await mcp?.close();
    await agents?.close();
    await studio?.close();
    restore(saved);
    await cleanup(tmp);
  }
}

test('a Studio unmute held in its save keeps the agent engine change', { timeout: 120000 }, () => race('studio'));

test('an agent engine change held in its save keeps the Studio unmute', { timeout: 120000 }, () => race('agent'));

test('the newest journal row is the edit Undo reverts first when a Studio reply arrives late', { timeout: 120000 }, async () => {
  const tmp = await tempDir('paw-concurrent-');
  const dataDir = join(tmp, 'data');
  const hold = join(tmp, 'hold');
  const saved = { PYTHONPATH: process.env.PYTHONPATH, PAWM_TEST_HOLD: process.env.PAWM_TEST_HOLD, PAWM_TEST_HOLD_AT: process.env.PAWM_TEST_HOLD_AT };
  let studio;
  let agents;
  let mcp;
  try {
    const dir = await mutedBassSong(tmp);
    Object.assign(process.env, { PYTHONPATH: holdHook, PAWM_TEST_HOLD: hold, PAWM_TEST_HOLD_AT: 'reply' });
    studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir }] });
    assert.equal((await get(studio.base, '/api/song?id=demo&fresh=1')).status, 200);
    assert.ok(!existsSync(hold + '.ready'));
    restore(saved);
    // The agent writes through a second Studio, so its edit can land while the first one's reply is held.
    agents = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir }] });
    mcp = startMcp({ mcpData: dataDir, env: { PAWM_TEST_HOLD: '' } });
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    await mcp.request('tools/call', { name: 'studio_song', arguments: { songId: 'demo' } });

    const unmute = browserPost(studio.port, '/api/track/update', { id: 'demo', track: 'bass', mute: false });
    await waitFor(hold + '.ready');
    const engine = await mcp.request('tools/call', { name: 'studio_set_engine', arguments: { songId: 'demo', track: 'bass', type: 'synth', name: 'sine' } });
    assert.equal(engine.result.isError, false, JSON.stringify(engine.result));
    assert.deepEqual(await disk(dir), { engine: 'sine', mute: false });
    await sleep(1500);
    assert.deepEqual((await get(studio.base, '/api/journal?id=demo&since=0')).data.entries, [], 'the agent row waits for the earlier Studio row');
    await writeFile(hold + '.go', '1');
    assert.equal((await unmute).status, 200);

    const journal = (await get(studio.base, '/api/journal?id=demo&since=0')).data.entries;
    assert.deepEqual(journal.map((entry) => [entry.seq, entry.actor, entry.kind]), [[1, 'user', 'track_update'], [2, 'agent', 'track_engine']]);
    assert.deepEqual((await get(studio.base, '/api/journal?id=demo&since=2')).data.entries, []);
    // The newest row is the agent's, so the agent's Undo is the one that takes it back.
    const undone = await mcp.request('tools/call', { name: 'studio_undo', arguments: { songId: 'demo' } });
    assert.equal(undone.result.isError, false, JSON.stringify(undone.result));
    assert.deepEqual(await disk(dir), { engine: 'sub_bass', mute: false });
  } finally {
    await mcp?.close();
    await agents?.close();
    await studio?.close();
    restore(saved);
    await cleanup(tmp);
  }
});

const helperDir = join(here, '..', 'miniapp', 'node');
const stampTicket = (ticket) => execFileSync(findPython(), ['-B', '-c',
  'import json, sys; sys.path.insert(0, sys.argv[1]); import pawmusic_helper as h; h._stamp_ticket(json.loads(sys.argv[2]))', helperDir, JSON.stringify(ticket)]);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const exitedPid = async () => {
  const gone = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => gone.on('exit', resolve));
  return gone.pid;
};

test('a poll never numbers rows past a ticket whose owner finished its row while the poll was deciding', async () => {
  const tmp = await tempDir('paw-journal-');
  const kill = process.kill;
  const owner = Number(execFileSync('sh', ['-c', 'sleep 60 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }).trim());
  try {
    const { appendJournal, readJournal } = await import(libUrl);
    const path = join(tmp, 'journal', 'demo.jsonl');
    const agent = { path, id: 'a'.repeat(16), pid: owner };
    const user = { path, id: 'b'.repeat(16), pid: process.pid };
    await mkdir(join(tmp, 'journal'), { recursive: true });
    await writeFile(path, JSON.stringify({ ticket: agent.id, pid: agent.pid }) + '\n' + JSON.stringify({ ticket: user.id, pid: user.pid }) + '\n');
    const unmute = await appendJournal(tmp, 'demo', { actor: 'user', kind: 'track_update', target: 'bass' }, user);
    assert.equal(unmute.seq, null);
    process.kill = (pid, signal) => {
      if (pid === agent.pid && signal === 0) {
        process.kill = kill;
        appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), actor: 'agent', kind: 'track_engine', target: 'bass', id: agent.id }) + '\n');
        kill.call(process, owner, 'SIGKILL');
        const pause = new Int32Array(new SharedArrayBuffer(4));
        for (let i = 0; i < 500 && alive(owner); i += 1) Atomics.wait(pause, 0, 0, 10);
      }
      return kill.call(process, pid, signal);
    };
    const polled = await readJournal(tmp, 'demo', 0);
    process.kill = kill;
    const next = await readJournal(tmp, 'demo', polled.length ? polled[polled.length - 1].seq : 0);
    const reopened = await readJournal(tmp, 'demo', 0);
    assert.deepEqual(reopened.map((row) => [row.seq, row.actor]), [[1, 'agent'], [2, 'user']]);
    assert.deepEqual(polled.concat(next).map((row) => [row.seq, row.actor]), [[1, 'agent'], [2, 'user']]);
  } finally {
    process.kill = kill;
    if (alive(owner)) process.kill(owner, 'SIGKILL');
    await cleanup(tmp);
  }
});

test('rows after a dead ticket stay unnumbered while its void cannot be written', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const tmp = await tempDir('paw-journal-');
  const path = join(tmp, 'journal', 'demo.jsonl');
  try {
    const { readJournal } = await import(libUrl);
    await mkdir(join(tmp, 'journal'), { recursive: true });
    await writeFile(path, [{ seq: 1, actor: 'user', kind: 'export', target: 'mix' }, { ticket: 'a'.repeat(16), pid: await exitedPid() }, { actor: 'agent', kind: 'track_fx', target: 'bass', id: 'f'.repeat(16) }].map((row) => JSON.stringify(row)).join('\n') + '\n');
    await chmod(path, 0o444);
    assert.deepEqual((await readJournal(tmp, 'demo')).map((row) => [row.seq, row.kind]), [[1, 'export']]);
    await chmod(path, 0o644);
    assert.deepEqual((await readJournal(tmp, 'demo')).map((row) => [row.seq, row.kind]), [[1, 'export'], [2, 'track_fx']]);
  } finally {
    await cleanup(tmp);
  }
});

test('a torn last journal line never swallows the next ticket, row or void', { timeout: 60000 }, async () => {
  const tmp = await tempDir('paw-journal-');
  try {
    const { appendJournal, readJournal } = await import(libUrl);
    const path = join(tmp, 'journal', 'demo.jsonl');
    await mkdir(join(tmp, 'journal'), { recursive: true });
    const torn = '{"at":"2026-01-01T00:00:00.000Z","actor":"agent","kind":"tr';
    await writeFile(path, torn);
    const agent = { path, id: 'a'.repeat(16), pid: process.pid };
    const user = { path, id: 'b'.repeat(16), pid: process.pid };
    stampTicket(agent);
    stampTicket(user);
    await appendJournal(tmp, 'demo', { actor: 'user', kind: 'track_update', target: 'bass' }, user);
    await appendJournal(tmp, 'demo', { actor: 'agent', kind: 'track_engine', target: 'bass' }, agent);
    assert.deepEqual((await readJournal(tmp, 'demo')).map((row) => [row.seq, row.actor, row.kind]), [[1, 'agent', 'track_engine'], [2, 'user', 'track_update']]);

    await writeFile(path, torn, { flag: 'a' });
    const row = await appendJournal(tmp, 'demo', { actor: 'user', kind: 'export', target: 'mix' });
    assert.equal(row.seq, 3);

    await writeFile(path, torn, { flag: 'a' });
    const dead = { path, id: 'c'.repeat(16), pid: await exitedPid() };
    stampTicket(dead);
    await writeFile(path, torn, { flag: 'a' });
    await appendJournal(tmp, 'demo', { actor: 'agent', kind: 'track_fx', target: 'bass' });
    assert.deepEqual((await readJournal(tmp, 'demo', 3)).map((item) => [item.seq, item.kind]), [[4, 'track_fx']]);
    await writeFile(path, torn, { flag: 'a' });
    assert.deepEqual((await readJournal(tmp, 'demo')).map((item) => item.seq), [1, 2, 3, 4]);
    assert.ok((await readFile(path, 'utf8')).startsWith(torn), 'existing bytes are kept');
  } finally {
    await cleanup(tmp);
  }
});

test('large journal records from several processes stay whole', { timeout: 120000 }, async () => {
  const tmp = await tempDir('paw-journal-');
  try {
    const writer = 'const { appendJournal } = await import(process.argv[1]);' +
      'const big = "x".repeat(Number(process.argv[4]));' +
      'for (let i = 0; i < 20; i += 1) await appendJournal(process.argv[2], "demo", { actor: process.argv[3], kind: "track_automation", target: "bass", after: { automation: big } });';
    const run = (actor, size) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', writer, libUrl, tmp, actor, String(size)], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err))));
    });
    const { readJournal } = await import(libUrl);
    const path = join(tmp, 'journal', 'demo.jsonl');
    await mkdir(join(tmp, 'journal'), { recursive: true });
    const pid = await exitedPid();
    const stamps = Array.from({ length: 20 }, (_, i) => ({ path, id: i.toString(16).padStart(16, '0'), pid }));
    await Promise.all([run('user', 200000), run('agent', 300000), run('agent', 64), new Promise((resolve, reject) => {
      const child = spawn(findPython(), ['-B', '-c', 'import json, sys; sys.path.insert(0, sys.argv[1]); import pawmusic_helper as h\nfor t in json.loads(sys.argv[2]): h._stamp_ticket(t)', helperDir, JSON.stringify(stamps)], { stdio: 'ignore' });
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('stamp ' + code))));
    })]);
    const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(lines.filter((line) => line.actor).length, 60);
    assert.equal(lines.filter((line) => line.ticket).length, 20);
    assert.ok(lines.filter((line) => line.actor).every((line) => line.after.automation.length >= 64));
    assert.deepEqual((await readJournal(tmp, 'demo', 0, 1000)).map((row) => row.seq), Array.from({ length: 60 }, (_, i) => i + 1));
  } finally {
    await cleanup(tmp);
  }
});

test('a journal ticket keeps its place while its owner lives and is dropped once the owner is gone', { timeout: 60000 }, async () => {
  const tmp = await tempDir('paw-journal-');
  const other = join(tmp, 'other');
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  try {
    const { appendJournal, readJournal } = await import(libUrl);
    const path = join(tmp, 'journal', 'demo.jsonl');
    await mkdir(join(tmp, 'journal'), { recursive: true });
    await writeFile(path, JSON.stringify({ seq: 1, actor: 'user', kind: 'export', target: 'mix' }) + '\n' +
      JSON.stringify({ ticket: 'a'.repeat(16), pid: owner.pid }) + '\n' + JSON.stringify({ ticket: 'b'.repeat(16), pid: process.pid }) + '\n');
    const later = await appendJournal(tmp, 'demo', { actor: 'agent', kind: 'track_engine', target: 'bass' }, { path, id: 'b'.repeat(16), pid: process.pid });
    assert.equal(later.seq, null);
    await sleep(1200);
    assert.deepEqual((await readJournal(tmp, 'demo')).map((row) => [row.seq, row.kind]), [[1, 'export']]);
    assert.deepEqual(await readJournal(tmp, 'demo', 1), []);

    await mkdir(join(other, 'journal'), { recursive: true });
    assert.equal((await appendJournal(other, 'demo', { actor: 'user', kind: 'track_update', target: 'bass' })).seq, 1);

    const earlier = await appendJournal(tmp, 'demo', { actor: 'user', kind: 'track_update', target: 'bass' }, { path, id: 'a'.repeat(16), pid: owner.pid });
    assert.equal(earlier.seq, 2);
    assert.deepEqual((await readJournal(tmp, 'demo', 1)).map((row) => [row.seq, row.actor, row.kind]), [[2, 'user', 'track_update'], [3, 'agent', 'track_engine']]);

    await writeFile(path, JSON.stringify({ void: 'c'.repeat(16) }) + '\n' + JSON.stringify({ ticket: 'c'.repeat(16), pid: process.pid }) + '\n' +
      JSON.stringify({ ticket: 'd'.repeat(16), pid: owner.pid }) + '\n' + JSON.stringify({ ticket: 'e'.repeat(16), pid: process.pid }) + '\n', { flag: 'a' });
    await appendJournal(tmp, 'demo', { actor: 'agent', kind: 'track_fx', target: 'bass' }, { path, id: 'e'.repeat(16), pid: process.pid });
    assert.deepEqual((await readJournal(tmp, 'demo', 3)), [], 'a live owner holds later rows back');
    owner.kill('SIGKILL');
    await new Promise((resolve) => owner.on('exit', resolve));
    assert.deepEqual((await readJournal(tmp, 'demo', 3)).map((row) => [row.seq, row.kind]), [[4, 'track_fx']]);
    const voids = (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.void);
    assert.deepEqual(voids.map((row) => row.void), ['c'.repeat(16), 'd'.repeat(16)]);
    assert.deepEqual((await readJournal(tmp, 'demo')).map((row) => row.seq), [1, 2, 3, 4]);
    assert.deepEqual((await readJournal(other, 'demo')).map((row) => [row.seq, row.kind]), [[1, 'track_update']]);
  } finally {
    owner.kill('SIGKILL');
    await cleanup(tmp);
  }
});

test('journal entries from two processes get unique numbers in file order', { timeout: 60000 }, async () => {
  const tmp = await tempDir('paw-journal-');
  try {
    const writer = 'const { appendJournal } = await import(process.argv[1]);' +
      'await Promise.all(Array.from({ length: 40 }, (_, i) => appendJournal(process.argv[2], "demo", { actor: process.argv[3], kind: "track_update", target: "bass", text: String(i) })));';
    const run = (actor) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', writer, libUrl, tmp, actor], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err))));
    });
    await Promise.all([run('user'), run('agent'), run('agent')]);
    const lines = (await readFile(join(tmp, 'journal', 'demo.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const { readJournal } = await import(libUrl);
    const rows = await readJournal(tmp, 'demo', 0, 1000);
    assert.equal(lines.length, 120);
    assert.deepEqual(rows.map((row) => row.seq), Array.from({ length: 120 }, (_, i) => i + 1));
    assert.deepEqual(rows.map((row) => row.id), lines.map((line) => line.id));
  } finally {
    await cleanup(tmp);
  }
});

test('processes recovering after a crashed writer never share a journal number', { timeout: 120000 }, async () => {
  const tmp = await tempDir('paw-journal-');
  try {
    const writer = 'const { appendJournal } = await import(process.argv[1]);' +
      'const rows = await Promise.all(Array.from({ length: 5 }, () => appendJournal(process.argv[2], "demo", { actor: "agent", kind: "track_update", target: "bass" })));' +
      'process.stdout.write(JSON.stringify(rows.map((row) => row.seq)));';
    const gone = spawn(process.execPath, ['-e', '']);
    await new Promise((resolve) => gone.on('exit', resolve));
    for (let round = 0; round < 60; round += 1) {
      const dir = join(tmp, String(round));
      await mkdir(join(dir, 'journal'), { recursive: true });
      await writeFile(join(dir, 'journal', 'demo.jsonl.lock'), String(gone.pid) + ' crashed');
      const writers = await Promise.allSettled(Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', writer, libUrl, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.stderr.on('data', (chunk) => { err += chunk; });
        child.on('error', reject);
        child.on('close', (code, signal) => {
          let seqs;
          try {
            seqs = JSON.parse(out);
          } catch {}
          if (code === 0 && Array.isArray(seqs) && seqs.length === 5 && seqs.every(Number.isInteger)) resolve(seqs);
          else reject(new Error('writer exited ' + (signal ?? code) + ' with stdout ' + JSON.stringify(out) + ' and stderr ' + JSON.stringify(err)));
        });
      })));
      assert.deepEqual(writers.filter((item) => item.status === 'rejected').map((item) => item.reason.message), [], 'round ' + round);
      const returned = writers.map((item) => item.value);
      const { readJournal } = await import(libUrl);
      const seqs = (await readJournal(dir, 'demo')).map((row) => row.seq);
      assert.deepEqual(seqs, Array.from({ length: 40 }, (_, i) => i + 1), 'round ' + round);
      assert.deepEqual(returned.flat().sort((a, b) => a - b), seqs, 'round ' + round);
    }
  } finally {
    await cleanup(tmp);
  }
});

test('a journal written before this change keeps reading and numbering in file order', async () => {
  const tmp = await tempDir('paw-journal-');
  try {
    const { appendJournal, readJournal } = await import(libUrl);
    await mkdir(join(tmp, 'journal'), { recursive: true });
    const legacy = [
      { seq: 1, at: '2026-01-01T00:00:00.000Z', actor: 'user', kind: 'track_update', target: 'bass', text: 'Set bass unmuted' },
      { seq: 1, at: '2026-01-01T00:00:00.010Z', actor: 'agent', kind: 'track_engine', target: 'bass', text: 'Set bass instrument to synth sine' },
      { seq: 2, at: '2026-01-01T00:00:01.000Z', actor: 'user', kind: 'undo', target: '', text: 'Undid the last change' },
    ];
    await writeFile(join(tmp, 'journal', 'demo.jsonl'), legacy.map((row) => JSON.stringify(row)).join('\n') + '\n');
    assert.deepEqual((await readJournal(tmp, 'demo')).map((row) => [row.seq, row.actor, row.kind]), [[1, 'user', 'track_update'], [2, 'agent', 'track_engine'], [3, 'user', 'undo']]);
    assert.deepEqual((await readJournal(tmp, 'demo', 2)).map((row) => row.kind), ['undo']);
    const row = await appendJournal(tmp, 'demo', { actor: 'agent', kind: 'redo', target: '' });
    assert.equal(row.seq, 4);
    assert.deepEqual((await readJournal(tmp, 'demo', 3)).map((item) => [item.seq, item.kind]), [[4, 'redo']]);
  } finally {
    await cleanup(tmp);
  }
});
