// A whole-part note save names the file it was edited from. Real processes throughout: the Studio
// server and its helper, the stdio connector and its own helper, the saved MIDI file read back.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { browserPost, cleanup, findPython, get, makeSong, post, startMcp, startStudio, tempDir, repoRoot } from './_harness.mjs';

const row = (beat, pitch, extra = {}) => ({ beat, dur: 3.9, pitch, vel: 100, ch: 0, track: 0, ...extra });
const eight = () => Array.from({ length: 8 }, (_, i) => row(i * 4, 69));
const view = (notes) => notes.map((n) => [n.beat ?? n.start_beat, n.pitch, n.vel ?? n.velocity, n.ch ?? n.channel].join(':')).sort().join(' ');
const roll = (doc) => doc.to_json.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: n.track }));
const change = (notes, beat, fields) => notes.map((n) => (n.beat === beat ? { ...n, ...fields } : n));

async function setup(t, tracks = [{ id: 'keys', notes: eight() }]) {
  const tmp = await tempDir('paw-merge-');
  const dir = join(tmp, 'song');
  await makeSong({ python: findPython(), root: dir, bars: 8, tracks });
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
    let data = null;
    try { data = JSON.parse(res.content[0].text); } catch { data = res.content[0].text; }
    return { error: res.isError, data, code: res.structuredContent?.error?.code };
  };
  const read = async (track = 'keys') => (await get(studio.base, '/api/midi?id=demo&fresh=1&track=' + track)).data;
  const bytes = async (track = 'keys') => readFile(join(dir, 'midi', track + '.mid'));
  const sha = async (track = 'keys') => createHash('sha256').update(await bytes(track)).digest('hex');
  const save = (doc, notes, extra = {}) => browserPost(port, '/api/midi', {
    id: 'demo', track: doc.track, notes, cc: doc.to_json.cc, wheel: doc.to_json.wheel, ticks_per_beat: doc.to_json.ticks_per_beat, beforeNotes: doc.inspect.note_count, base: doc.file_sha, ...extra,
  });
  const history = async () => JSON.parse(await readFile(join(dir, '.paw_cache', 'undo', 'journal.json'), 'utf8'));
  // Undo takes back the caller's own last change, so a step says who presses it.
  const step = async (what, by = 'musician') => {
    if (by !== 'agent') return browserPost(port, '/api/' + what, { id: 'demo' });
    const res = await tool('studio_' + what, { songId: 'demo' });
    return { status: res.error ? 409 : 200, data: res.data };
  };
  return { dir, studio, port, tool, read, bytes, sha, save, history, step };
}

test('a note read reports the revision of the exact saved bytes', async (t) => {
  const s = await setup(t);
  const doc = await s.read();
  assert.equal(doc.file_sha, await s.sha());
});

test('a Studio save from an older view keeps an agent edit to a different note, each its own Undo step', async (t) => {
  const s = await setup(t);
  const seen = await s.read();
  const agent = await s.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: change(roll(seen), 4, { pitch: 71 }) });
  assert.equal(agent.error, false, JSON.stringify(agent.data));
  const afterAgent = await s.sha();
  const res = await s.save(seen, change(roll(seen), 16, { pitch: 70 }));
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.merged, true);
  const now = await s.read();
  assert.equal(view(roll(now)), view(change(change(roll(seen), 4, { pitch: 71 }), 16, { pitch: 70 })));
  assert.equal(res.data.file_sha, await s.sha());
  assert.notEqual(res.data.draft_sha, res.data.file_sha);
  const journal = (await get(s.studio.base, '/api/journal?id=demo')).data.entries.map((e) => e.actor + ' ' + e.kind);
  assert.deepEqual(journal, ['agent midi_edit', 'user midi_edit']);
  assert.equal((await s.step('undo')).status, 200);
  assert.equal(await s.sha(), afterAgent);
  assert.equal((await s.step('undo', 'agent')).status, 200);
  assert.equal(await s.sha(), seen.file_sha);
  assert.equal((await s.step('redo', 'agent')).status, 200);
  assert.equal(await s.sha(), afterAgent);
  assert.equal((await s.step('redo')).status, 200);
  assert.equal(await s.sha(), res.data.file_sha);
});

test('the same note changed on both sides is refused and nothing is written', async (t) => {
  const s = await setup(t);
  const seen = await s.read();
  await s.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: change(roll(seen), 4, { pitch: 71 }) });
  const saved = await s.sha();
  const steps = (await s.history()).states?.length;
  const res = await s.save(seen, change(roll(seen), 4, { pitch: 70 }));
  assert.equal(res.status, 409, JSON.stringify(res.data));
  assert.equal(res.data.error.code, 'midi_conflict');
  assert.equal(await s.sha(), saved);
  assert.equal((await s.history()).states?.length, steps);
  const kinds = (await get(s.studio.base, '/api/journal?id=demo')).data.entries.map((e) => e.actor);
  assert.deepEqual(kinds, ['agent']);
});

test('a velocity change and a pitch change to one note, or a note added over a changed one, are refused', async (t) => {
  const s = await setup(t);
  const seen = await s.read();
  await s.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: change(roll(seen), 8, { vel: 60 }) });
  const saved = await s.sha();
  assert.equal((await s.save(seen, change(roll(seen), 8, { pitch: 70 }))).status, 409);
  assert.equal((await s.save(seen, [...roll(seen), row(9, 69)])).status, 409);
  assert.equal(await s.sha(), saved);
});

test('an unknown base is refused once the file has changed; an exact base writes as before', async (t) => {
  const s = await setup(t);
  const seen = await s.read();
  const plain = await s.save(seen, change(roll(seen), 16, { pitch: 70 }));
  assert.equal(plain.status, 200);
  assert.equal(plain.data.merged, false);
  assert.equal(plain.data.file_sha, await s.sha());
  assert.equal(plain.data.draft_sha, plain.data.file_sha);
  const before = await s.sha();
  const res = await s.save(seen, roll(seen), { base: 'f'.repeat(64) });
  assert.equal(res.status, 409);
  assert.equal(await s.sha(), before);
  assert.equal((await s.save(seen, roll(seen), { base: 'nope' })).status, 400);
});

test('the next save after a merged one starts from the draft it sent, and after a reload from the file', async (t) => {
  const s = await setup(t);
  const seen = await s.read();
  await s.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: change(roll(seen), 4, { pitch: 71 }) });
  const one = change(roll(seen), 16, { pitch: 70 });
  const first = await s.save(seen, one);
  assert.equal(first.data.merged, true);
  const two = change(one, 20, { pitch: 72 });
  const second = await s.save({ ...seen, file_sha: first.data.draft_sha }, two);
  assert.equal(second.status, 200, JSON.stringify(second.data));
  const expected = change(change(change(roll(seen), 4, { pitch: 71 }), 16, { pitch: 70 }), 20, { pitch: 72 });
  assert.equal(view(roll(await s.read())), view(expected));
  const reread = await s.read();
  const third = await s.save(reread, change(roll(reread), 28, { pitch: 60 }));
  assert.equal(third.data.merged, false);
});

test('two saves from the same view that touch different notes both land, in commit order', async (t) => {
  const s = await setup(t);
  const seen = await s.read();
  const steps = (await s.history()).states.length;
  const [a, b] = await Promise.all([s.save(seen, change(roll(seen), 0, { pitch: 70 })), s.save(seen, change(roll(seen), 28, { pitch: 70 }))]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal([a.data.merged, b.data.merged].filter(Boolean).length, 1);
  assert.equal(view(roll(await s.read())), view(change(change(roll(seen), 0, { pitch: 70 }), 28, { pitch: 70 })));
  assert.equal((await s.history()).states.length, steps + 2);
});

test('the connector protects a musician save when it names the revision it read, and replaces when it does not', async (t) => {
  const s = await setup(t);
  const run = async (action, args) => s.tool('studio_action', { action, args });
  const agentView = (await run('get.midi', { id: 'demo', track: 'keys' })).data;
  assert.equal(agentView.file_sha, await s.sha());
  const seen = await s.read();
  assert.equal((await s.save(seen, change(roll(seen), 16, { pitch: 70 }))).status, 200);
  const bound = await run('midi', { id: 'demo', track: 'keys', notes: change(roll(agentView), 4, { pitch: 71 }), cc: agentView.to_json.cc, wheel: agentView.to_json.wheel, ticks_per_beat: agentView.to_json.ticks_per_beat, base: agentView.file_sha });
  assert.equal(bound.error, false, JSON.stringify(bound.data));
  assert.equal(bound.data.merged, true);
  assert.equal(view(roll(await s.read())), view(change(change(roll(seen), 4, { pitch: 71 }), 16, { pitch: 70 })));
  const direct = await s.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: change(roll(agentView), 12, { pitch: 60 }), base: agentView.file_sha });
  assert.equal(direct.error, false, JSON.stringify(direct.data));
  assert.equal(direct.data.merged, true);
  const replace = await s.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: roll(agentView) });
  assert.equal(replace.error, false);
  assert.equal(view(roll(await s.read())), view(roll(agentView)));
});

test('controllers and pitch bends merge by lane; deletes, moves, duplicates and channels stay exact', async (t) => {
  const s = await setup(t, [{ id: 'keys', notes: [row(0, 60), row(0, 60), row(0, 60, { ch: 1 }), row(8, 64), row(16, 67)] }]);
  const start = await s.read();
  const cc = [{ beat: 0, ch: 0, track: 0, control: 7, value: 100 }, { beat: 8, ch: 0, track: 0, control: 1, value: 10 }];
  const wheel = [{ beat: 4, ch: 0, track: 0, pitch: 512 }];
  assert.equal((await s.save(start, roll(start), { cc, wheel })).status, 200);
  const seen = await s.read();
  assert.equal(seen.to_json.cc.length, 2);
  const agentCc = seen.to_json.cc.map((c) => (c.control === 7 ? { ...c, value: 90 } : c));
  const agent = await post(s.studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: roll(seen).filter((n) => n.beat !== 8), cc: agentCc, wheel: seen.to_json.wheel, ticks_per_beat: seen.to_json.ticks_per_beat, base: seen.file_sha });
  assert.equal(agent.status, 200, JSON.stringify(agent.data));
  const mine = roll(seen).map((n) => (n.beat === 16 ? { ...n, beat: 18 } : n.ch === 1 ? { ...n, vel: 50 } : n));
  const res = await s.save(seen, mine);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const now = await s.read();
  assert.equal(view(roll(now)), view(mine.filter((n) => n.beat !== 8)));
  assert.deepEqual(now.to_json.cc.map((c) => c.control + '=' + c.value).sort(), ['1=10', '7=90']);
  assert.deepEqual(now.to_json.wheel.map((w) => w.beat + ':' + w.pitch), ['4:512']);
  const laneClash = await s.save(seen, roll(seen), { cc: seen.to_json.cc.map((c) => (c.control === 7 ? { ...c, value: 80 } : c)) });
  assert.equal(laneClash.status, 409);
  const reread = await s.read();
  const twin = roll(reread).filter((n) => n.beat === 0 && n.ch === 0);
  assert.equal(twin.length, 2);
  const otherAgent = await post(s.studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: [...roll(reread).filter((n) => !(n.beat === 0 && n.ch === 0)), twin[0]], cc: reread.to_json.cc, wheel: reread.to_json.wheel, ticks_per_beat: reread.to_json.ticks_per_beat, base: reread.file_sha });
  assert.equal(otherAgent.status, 200);
  const dup = await s.save(reread, [...roll(reread).filter((n) => !(n.beat === 0 && n.ch === 0)), twin[0]]);
  assert.equal(dup.status, 409, 'both removed one of two identical notes: which one is a guess');
});

test('controller events at one beat keep their file order through a combined save', async (t) => {
  const s = await setup(t);
  const start = await s.read();
  const cc = [{ beat: 0, ch: 0, track: 0, control: 7, value: 100 }, { beat: 0, ch: 0, track: 0, control: 7, value: 0 }];
  const wheel = [{ beat: 2, ch: 0, track: 0, pitch: 300 }, { beat: 2, ch: 0, track: 0, pitch: -300 }];
  assert.equal((await s.save(start, roll(start), { cc, wheel })).status, 200);
  const seen = await s.read();
  const order = (doc) => doc.to_json.cc.map((c) => c.value).join(' ') + ' | ' + doc.to_json.wheel.map((w) => w.pitch).join(' ');
  assert.equal(order(seen), '100 0 | 300 -300');
  await s.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: change(roll(seen), 4, { pitch: 71 }), base: seen.file_sha });
  const res = await s.save(seen, change(roll(seen), 16, { pitch: 70 }));
  assert.equal(res.data.merged, true);
  assert.equal(order(await s.read()), '100 0 | 300 -300', 'the last value at a beat still wins');
});

test('Keep mine writes the draft exactly over the reviewed saved notes, with the saved controllers, as one Undo step', async (t) => {
  const s = await setup(t);
  const start = await s.read();
  const cc = [{ beat: 0, ch: 0, track: 0, control: 7, value: 100 }];
  assert.equal((await s.save(start, roll(start), { cc })).status, 200);
  const seen = await s.read();
  const agentCc = [{ beat: 0, ch: 0, track: 0, control: 7, value: 90 }, { beat: 8, ch: 0, track: 0, control: 1, value: 20 }];
  const agent = await post(s.studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: change(roll(seen), 4, { pitch: 71 }), cc: agentCc, wheel: [], ticks_per_beat: 960, base: seen.file_sha });
  assert.equal(agent.status, 200, JSON.stringify(agent.data));
  const draft = change(change(roll(seen), 4, { pitch: 70 }), 16, { pitch: 68 });
  assert.equal((await s.save(seen, draft)).status, 409);
  const saved = await s.read();
  const steps = (await s.history()).states.length;
  const res = await s.save(saved, draft, { expect_file_sha: saved.file_sha });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.merged, false);
  const now = await s.read();
  assert.equal(view(roll(now)), view(draft), 'the file holds exactly the solid notes');
  assert.deepEqual(now.to_json.cc.map((c) => c.beat + ':' + c.control + '=' + c.value), ['0:7=90', '8:1=20'], 'the saved controllers stay');
  assert.equal(res.data.file_sha, await s.sha());
  assert.equal((await s.history()).states.length, steps + 1);
  assert.equal((await s.step('undo')).status, 200);
  assert.equal(await s.sha(), saved.file_sha, 'Undo brings back the saved version byte for byte');
});

test('Keep mine is refused when the saved notes changed again after the review, even by a separate edit', async (t) => {
  const s = await setup(t);
  const seen = await s.read();
  await s.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: change(roll(seen), 4, { pitch: 71 }) });
  const draft = change(roll(seen), 4, { pitch: 70 });
  assert.equal((await s.save(seen, draft)).status, 409);
  const reviewed = await s.read();
  await s.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: change(roll(reviewed), 28, { pitch: 60 }), base: reviewed.file_sha });
  const third = await s.sha();
  const steps = (await s.history()).states.length;
  const res = await s.save(reviewed, draft, { expect_file_sha: reviewed.file_sha });
  assert.equal(res.status, 409, JSON.stringify(res.data));
  assert.equal(res.data.error.code, 'midi_conflict');
  assert.match(res.data.error.message, /changed again/);
  assert.equal(await s.sha(), third, 'the third change stays');
  assert.equal((await s.history()).states.length, steps);
  assert.equal((await s.save(reviewed, draft, { expect_file_sha: 'nope' })).status, 400);
});

// ---- Review of a refused save: only the conflicting notes are decided ---------------------------

const notesOf = (doc) => view(roll(doc));
const lanes = (doc) => doc.to_json.cc.map((c) => c.beat + ':' + c.control + '=' + c.value).sort().join(' ') + ' | ' + doc.to_json.wheel.map((w) => w.beat + ':' + w.pitch).join(' ');

// Original: eight A4s, CC7 100 at beat 0, CC1 30 at beat 12, a bend of 512 at beat 4. The agent moves
// bar 1 to Bb4 (the clash) and bar 3 to C5 (separate), and changes CC7 and the bend. The musician,
// from the original, moves bar 1 to Ab4 (the clash) and bar 6 to B4 (separate); the save is refused.
async function mixed(t) {
  const s = await setup(t);
  const start = await s.read();
  const cc = [{ beat: 0, ch: 0, track: 0, control: 7, value: 100 }, { beat: 12, ch: 0, track: 0, control: 1, value: 30 }];
  const wheel = [{ beat: 4, ch: 0, track: 0, pitch: 512 }];
  assert.equal((await s.save(start, roll(start), { cc, wheel })).status, 200);
  const seen = await s.read();
  const run = (action, args) => s.tool('studio_action', { action, args });
  const agentWrite = async (doc, notes, extra = {}) => {
    const res = await run('midi', { id: 'demo', track: 'keys', notes, cc: doc.to_json.cc, wheel: doc.to_json.wheel, ticks_per_beat: doc.to_json.ticks_per_beat, base: doc.file_sha, ...extra });
    assert.equal(res.error, false, JSON.stringify(res.data));
    return s.read();
  };
  const agent = await agentWrite(seen, change(change(roll(seen), 0, { pitch: 70 }), 8, { pitch: 72 }), {
    cc: seen.to_json.cc.map((c) => (c.control === 7 ? { ...c, value: 90 } : c)), wheel: [{ beat: 4, ch: 0, track: 0, pitch: 1000 }],
  });
  const draft = change(change(roll(seen), 0, { pitch: 68 }), 20, { pitch: 71 });
  const refused = await s.save(seen, draft);
  assert.equal(refused.status, 409, JSON.stringify(refused.data));
  return { s, seen, agent, draft, agentWrite };
}

const choose = (s, base, draft, shown, choice, extra = {}) => browserPost(s.port, '/api/midi', { id: 'demo', track: 'keys', notes: draft, base, expect_file_sha: shown, choice, ...extra });
const review = (s, base, draft) => browserPost(s.port, '/api/midi/review', { id: 'demo', track: 'keys', notes: draft, base });

test('a review names only the conflicting notes, and both results keep each side\'s separate edits', async (t) => {
  const { s, seen, agent, draft } = await mixed(t);
  const res = await review(s, seen.file_sha, draft);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const r = res.data;
  assert.equal(r.file_sha, agent.file_sha);
  assert.equal(r.base_found, true);
  assert.equal(view(r.mine), '0:68:100:0 12:69:100:0 16:69:100:0 20:71:100:0 24:69:100:0 28:69:100:0 4:69:100:0 8:72:100:0', 'Keep my edit: Ab4 at bar 1, the agent\'s C5 and my B4');
  assert.equal(view(r.saved), '0:70:100:0 12:69:100:0 16:69:100:0 20:71:100:0 24:69:100:0 28:69:100:0 4:69:100:0 8:72:100:0', 'Keep the saved notes: Bb4 at bar 1, the agent\'s C5 and my B4');
  assert.deepEqual(r.conflicts.map((c) => [view(c.mine), view(c.saved)]), [['0:68:100:0', '0:70:100:0']]);
  assert.deepEqual(view(r.kept.agent), '8:72:100:0');
  assert.deepEqual(view(r.kept.yours), '20:71:100:0');
  assert.equal(r.same, false);
  assert.equal(await s.sha(), agent.file_sha, 'a review reads; it writes nothing');
});

test('Keep my edit keeps the agent\'s separate edits and one made during the review, as one musician step; Undo goes back step by step', async (t) => {
  const { s, seen, agent, draft, agentWrite } = await mixed(t);
  const during = await agentWrite(agent, change(roll(agent), 24, { pitch: 74 }));
  const steps = (await s.history()).states.length;
  const res = await choose(s, seen.file_sha, draft, during.file_sha, 'mine');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.written, true);
  const now = await s.read();
  assert.equal(notesOf(now), '0:68:100:0 12:69:100:0 16:69:100:0 20:71:100:0 24:74:100:0 28:69:100:0 4:69:100:0 8:72:100:0');
  assert.equal(lanes(now), '0:7=90 12:1=30 | 4:1000', 'the agent\'s controller and bend changes stay');
  assert.equal((await s.history()).states.length, steps + 1);
  const journal = (await get(s.studio.base, '/api/journal?id=demo')).data.entries.map((e) => e.actor + ' ' + e.kind);
  assert.equal(journal.at(-1), 'user midi_edit');
  assert.equal((await s.step('undo')).status, 200);
  assert.equal(await s.sha(), during.file_sha, 'Undo brings back the last saved version byte for byte, bends and controllers included');
  assert.equal((await s.step('undo', 'agent')).status, 200);
  assert.equal(await s.sha(), agent.file_sha, 'a further Undo reverts the agent\'s edit made during the review');
});

test('Keep the saved notes keeps the musician\'s separate edit, as one musician step', async (t) => {
  const { s, seen, agent, draft } = await mixed(t);
  const steps = (await s.history()).states.length;
  const res = await choose(s, seen.file_sha, draft, agent.file_sha, 'saved');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.written, true);
  const now = await s.read();
  assert.equal(notesOf(now), '0:70:100:0 12:69:100:0 16:69:100:0 20:71:100:0 24:69:100:0 28:69:100:0 4:69:100:0 8:72:100:0');
  assert.equal(lanes(now), '0:7=90 12:1=30 | 4:1000');
  assert.equal((await s.history()).states.length, steps + 1);
  assert.equal((await s.step('undo')).status, 200);
  assert.equal(await s.sha(), agent.file_sha);
});

test('the review recomputes from the exact common base: an agent edit undone meanwhile does not come back as the musician\'s', async (t) => {
  const { s, seen, agent, draft, agentWrite } = await mixed(t);
  const back = await agentWrite(agent, change(roll(agent), 8, { pitch: 69 }));
  const r = (await review(s, seen.file_sha, draft)).data;
  assert.equal(r.file_sha, back.file_sha);
  assert.match(view(r.mine), /(^| )8:69:/, 'bar 3 follows the newest saved file');
  assert.deepEqual(r.kept.agent, []);
  const res = await choose(s, seen.file_sha, draft, back.file_sha, 'mine');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.match(notesOf(await s.read()), /(^| )8:69:/);
});

test('a choice that changes nothing on disk writes nothing and adds no Undo step', async (t) => {
  const s = await setup(t);
  const seen = await s.read();
  await s.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: change(roll(seen), 4, { pitch: 71 }), base: seen.file_sha });
  const draft = change(roll(seen), 4, { pitch: 70 });
  assert.equal((await s.save(seen, draft)).status, 409);
  const saved = await s.sha();
  const steps = (await s.history()).states.length;
  const entries = (await get(s.studio.base, '/api/journal?id=demo')).data.entries.length;
  const res = await choose(s, seen.file_sha, draft, saved, 'saved');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.written, false);
  assert.equal(res.data.file_sha, saved);
  assert.equal(await s.sha(), saved);
  assert.equal((await s.history()).states.length, steps);
  assert.equal((await get(s.studio.base, '/api/journal?id=demo')).data.entries.length, entries);
});

test('when both removed one of two identical notes, both results are the same and neither choice writes', async (t) => {
  const s = await setup(t, [{ id: 'keys', notes: [row(0, 69), ...eight()] }]);
  const seen = await s.read();
  const one = roll(seen).filter((n, i, all) => !(n.beat === 0 && all.findIndex((m) => m.beat === 0) === i));
  await s.tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: one, base: seen.file_sha });
  assert.equal((await s.save(seen, one)).status, 409);
  const saved = await s.sha();
  const r = (await review(s, seen.file_sha, one)).data;
  assert.equal(r.same, true);
  const steps = (await s.history()).states.length;
  for (const choice of ['mine', 'saved']) {
    const res = await choose(s, seen.file_sha, one, saved, choice);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.written, false);
  }
  assert.equal(await s.sha(), saved);
  assert.equal((await s.history()).states.length, steps);
});

test('without the common base the review is whole-part: Keep my edit writes the draft exactly, Keep the saved notes writes nothing', async (t) => {
  const { s, seen, agent, draft } = await mixed(t);
  const blobs = join(s.dir, '.paw_cache', 'undo', 'blobs', seen.file_sha);
  await rm(blobs, { force: true });
  const r = (await review(s, seen.file_sha, draft)).data;
  assert.equal(r.base_found, false);
  assert.equal(view(r.mine), view(draft));
  assert.equal(view(r.saved), view(roll(agent)));
  assert.deepEqual(r.kept, { agent: [], yours: [] });
  const none = await choose(s, seen.file_sha, draft, agent.file_sha, 'saved');
  assert.equal(none.data.written, false);
  assert.equal(await s.sha(), agent.file_sha);
  const mine = await choose(s, seen.file_sha, draft, agent.file_sha, 'mine');
  assert.equal(mine.status, 200, JSON.stringify(mine.data));
  const now = await s.read();
  assert.equal(notesOf(now), view(draft));
  assert.equal(lanes(now), '0:7=90 12:1=30 | 4:1000');
  assert.equal((await s.step('undo')).status, 200);
  assert.equal(await s.sha(), agent.file_sha);
});

test('a choice keeps the stale-review guard: a newer saved version refuses it and nothing is written', async (t) => {
  const { s, seen, agent, draft, agentWrite } = await mixed(t);
  const during = await agentWrite(agent, change(roll(agent), 24, { pitch: 74 }));
  const steps = (await s.history()).states.length;
  for (const choice of ['mine', 'saved']) {
    const res = await choose(s, seen.file_sha, draft, agent.file_sha, choice);
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.match(res.data.error.message, /changed again/);
  }
  assert.equal(await s.sha(), during.file_sha);
  assert.equal((await s.history()).states.length, steps);
  assert.equal((await choose(s, seen.file_sha, draft, during.file_sha, 'both')).status, 400);
  assert.equal((await choose(s, seen.file_sha, draft, undefined, 'mine')).status, 400, 'a choice names the version it was made over');
});

test('a combined result whose timings cannot share a resolution is a timing conflict, not a changed saved version', async (t) => {
  const s = await setup(t);
  const seen = await s.read();
  const run = (action, args) => s.tool('studio_action', { action, args });
  // The agent saves at 1000 ticks per beat: bar 3 moves to C5, and a short note lands one tick after
  // bar 5. The musician, from the 960-ticks-per-beat base, changes bar 6 and adds a note one tick
  // after bar 4. Both edits are separate; no single resolution up to 9600 ticks per beat holds both.
  const agentNotes = change(roll(seen), 8, { pitch: 71 }).concat([{ beat: 16.001, dur: 0.1, pitch: 62, vel: 100, ch: 0, track: 0 }]);
  const agent = await run('midi', { id: 'demo', track: 'keys', notes: agentNotes, cc: seen.to_json.cc, wheel: seen.to_json.wheel, ticks_per_beat: 1000, base: seen.file_sha });
  assert.equal(agent.error, false, JSON.stringify(agent.data));
  const saved = await s.read();
  assert.equal(saved.to_json.ticks_per_beat, 1000);
  const draft = change(roll(seen), 20, { pitch: 71 }).concat([{ beat: 12 + 1 / 960, dur: 0.1, pitch: 60, vel: 100, ch: 0, track: 0 }]);
  const steps = (await s.history()).states.length;
  const res = await s.save(seen, draft);
  assert.equal(res.status, 409, JSON.stringify(res.data));
  assert.equal(res.data.error.code, 'midi_timing', JSON.stringify(res.data.error));
  assert.match(res.data.error.message, /timings that cannot be written together/);
  assert.equal(await s.sha(), saved.file_sha, 'nothing was written');
  assert.equal((await s.history()).states.length, steps);
});
