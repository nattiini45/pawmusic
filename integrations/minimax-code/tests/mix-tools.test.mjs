// An agent with only the connector reads, levels, ducks, tries and rides a generated song. Loudness is
// read back from the engine's own render with ffmpeg, not from the code under test.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { buildSteps } from '../miniapp/client/learn-steps.mjs';
import { cleanup, dashboardCookie, findPython, makeSong, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

// The balance the generated song is built to, in LU against the voice.
const BALANCE = {
  Vocal: 0, 'Backing Vocals': -8, Kick: -3, Snare: -5, Hats: -14, Perc: -12, Bass: -4, Guitar: -8, Piano: -9, Pad: -12, Strings: -11, FX: -14,
};
const WRONG = [7, -9, 11, -6, 10, -8, -11, 6, 9, -7, 8, -10];
const NAMES = Object.keys(BALANCE);

const stemLoudness = String.raw`
import json, re, subprocess, sys
from pathlib import Path
root = Path(sys.argv[1]); sys.path.insert(0, sys.argv[2])
import daw
daw.render_song(root, tag='check', encode_flac=False, measure_loudness=False)
def lufs(path, args=()):
    run = subprocess.run(['ffmpeg', '-nostdin', '-hide_banner', '-nostats', *args, '-i', str(path), '-af', 'ebur128', '-f', 'null', '-'], capture_output=True, text=True, check=True)
    return float(re.search(r'I:\s+(-?[0-9.]+)', run.stderr.split('Summary:')[-1])[1])
print(json.dumps({p.stem: lufs(p) for p in (root / 'renders' / 'check' / 'stems').glob('*.wav')}))
`;

let temp;
let studio;
let mcp;
let dir;
const python = findPython();
const stems = () => JSON.parse(execFileSync(python, ['-B', '-c', stemLoudness, dir, join(repoRoot, 'Tools')], { encoding: 'utf8', timeout: 120000 }));
const raw = () => readFile(join(dir, 'song.json'), 'utf8');
const song = async () => JSON.parse(await raw());
const save = (data) => execFileSync(python, ['-B', '-c', 'import json,sys\nfrom pathlib import Path\nsys.path.insert(0, sys.argv[2])\nimport project\nproject.save_song(Path(sys.argv[1]), json.loads(sys.stdin.read()))', dir, join(repoRoot, 'Tools')], { input: JSON.stringify(data) });
const history = () => readFile(join(dir, '.paw_history', 'journal.json'), 'utf8').catch(() => '');

const call = async (action, args = {}, why) => {
  const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id: 'demo', ...args }, ...(why ? { why } : {}) } });
  const text = reply.result.content[0].text;
  return reply.result.isError ? { error: text, code: reply.result.structuredContent.error.code } : JSON.parse(text);
};
const ok = async (action, args, why) => {
  const answer = await call(action, args, why);
  assert.equal(answer.error, undefined, action + ': ' + answer.error);
  return answer;
};
const refused = async (action, args, reason) => {
  const was = await raw();
  const answer = await call(action, args);
  assert.match(answer.error ?? 'it was accepted', reason);
  assert.equal(await raw(), was, 'nothing was written');
};
// One call is one exact Undo: undoing gives the very bytes from before, redoing the bytes after.
async function oneUndo(write) {
  const was = await raw();
  const answer = await write();
  const now = await raw();
  assert.notEqual(now, was, 'the call changed the song');
  await ok('undo');
  assert.equal(await raw(), was, 'one Undo restores the exact file');
  await ok('redo');
  assert.equal(await raw(), now);
  return answer;
}

const offBalance = (levels, by = 1) => NAMES.filter((name) => Math.abs(levels[name] - levels.Vocal - BALANCE[name]) > by);

before(async () => {
  temp = await tempDir('paw-mix-');
  dir = join(temp, 'song');
  const tracks = NAMES.map((id, i) => {
    const bass = id === 'Kick' || id === 'Bass';
    const beats = id === 'Kick' ? [0, 1, 2, 3, 4, 5, 6, 7] : id === 'Snare' || id === 'Hats' || id === 'Perc' ? [1, 3, 5, 7] : [0, 4];
    const length = id === 'Kick' ? 0.4 : beats.length > 2 ? 0.5 : 3;
    const loud = id === 'Vocal' ? [100, 45] : [100, 100];
    return {
      id,
      engine: { type: 'synth', name: bass ? 'sub_bass' : 'pluck', preset: null, params: {} },
      notes: beats.map((beat, n) => ({ beat: beat + (id === 'Bass' ? 0.5 : 0), dur: length, pitch: bass ? 33 + i % 3 : 55 + i * 2, vel: loud[n % loud.length] })),
    };
  });
  await makeSong({ python, root: dir, name: 'Synthetic Quarry', bars: 2, tracks });
  // Faders that give the known balance, then a different mistake on every one.
  const flat = stems();
  const data = await song();
  NAMES.forEach((name, i) => { data.tracks[name].gain_db = Math.round((-34 + BALANCE[name] - flat[name] + WRONG[i]) * 100) / 100; });
  // These tests are about the mixing tools and read the signals of the earlier instruments.
  NAMES.forEach((name) => { data.tracks[name].engine.sound = 1; });
  assert.ok(NAMES.every((name) => data.tracks[name].gain_db > -55 && data.tracks[name].gain_db < 12), JSON.stringify(data.tracks));
  save(data);
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python });
  mcp = startMcp({ mcpData: studio.dataDir });
});

after(async () => {
  mcp?.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('levelling moves no fader unless a first balance is asked for', async () => {
  const was = await raw();
  const looked = await ok('tools.suggest', { kind: 'levels' });
  assert.equal(looked.job, 'check');
  assert.match(looked.faders, /no fader is moved.*first: true/);
  assert.deepEqual(looked.moves, []);
  assert.equal(looked.proposal, undefined, 'there is nothing to keep');
  assert.equal(looked.ops, undefined);
  assert.equal(looked.trim_db, 0);
  // Layers of one job are one question, so there are fewer than there are faders out of place.
  assert.ok(looked.questions.length >= 3, JSON.stringify(looked.questions));
  for (const move of looked.questions) {
    assert.match(move.question, /On purpose/);
    // Twelve tracks are fewer than the limits were read from, so no place for the fader is suggested.
    assert.ok(Number.isFinite(move.from_db) && !('to_db' in move), JSON.stringify(move));
  }

  const checked = await ok('tools.suggest', { kind: 'check' });
  assert.ok(checked.questions.some((item) => item.kind === 'level'), JSON.stringify(checked.questions));
  assert.deepEqual(checked.ops || [], []);
  assert.match(checked.faders, /no fader is moved.*first: true/);

  const first = await ok('tools.suggest', { kind: 'levels', first: true });
  assert.equal(first.job, 'first balance');
  assert.match(first.faders, /only a little nearer/);
  assert.ok(first.moves.length >= 6 && first.proposal, JSON.stringify(first));
  await refused('tools.suggest', { kind: 'levels', first: 'yes' }, /first is true or false/);
  assert.equal(await raw(), was, 'no suggestion saves anything');

  // One track pushed far past the rest of a song this sparse is asked about. Fuller songs name it: tests/mix_judgement.py.
  const whole = await ok('tools.suggest', { kind: 'levels', first: true, max_db: 24 });
  await ok('tools.keep', { proposal: whole.proposal });
  const gain = (await song()).tracks.Guitar.gain_db ?? 0;
  const read = await ok('get.tools');
  await ok('tools.edit', { base: read.base, ops: [{ op: 'channel', target: 'track:Guitar', gain_db: Math.min(12, gain + 20) }] });
  const loud = await ok('tools.suggest', { kind: 'check' });
  assert.equal(loud.job, 'check');
  assert.deepEqual(loud.problems.filter((item) => item.kind === 'level'), [], JSON.stringify(loud.problems));
  const soft = loud.questions.find((item) => item.track === 'Guitar' && item.kind === 'level');
  assert.ok(soft && !('suggested_db' in soft) && soft.plays_in_bars.length, JSON.stringify(loud.questions));
  assert.equal(loud.proposal, undefined, JSON.stringify(loud.ops));
  assert.deepEqual(loud.ops || [], []);
  const asked = (await ok('tools.suggest', { kind: 'levels' })).questions.find((item) => item.track === 'Guitar');
  assert.equal(asked.question, 'Guitar: louder than usual for guitar. On purpose?');
  await ok('undo');
  await ok('undo');
  assert.equal(await raw(), was);
});

test('one loud track in a song of six: nothing is named, no move is suggested, it is only asked about', async () => {
  const sparse = await tempDir('paw-sparse-');
  const line = (pitches, dur) => Array.from({ length: Math.floor(32 / dur) }, (_, i) => ({ beat: i * dur, dur: dur * 0.9, pitch: pitches[i % pitches.length], vel: 100 }));
  const parts = [['Vocal', [67, 69, 71, 72], 1, -12], ['Kick', [36], 1, -14], ['Bass', [36, 38, 41, 43], 2, -16], ['Keys', [60, 64, 67, 64], 0.5, 6],
    ['Pad', [55, 59, 62, 59], 4, -26], ['Guitar', [52, 55, 59], 1, -20]];
  const six = join(sparse, 'song');
  await makeSong({ python, root: six, name: 'Sparse Quarry', bars: 8, tracks: parts.map(([id, pitches, dur, gain_db]) => ({ id, notes: line(pitches, dur), gain_db })) });
  const other = await startStudio({ dataDir: join(sparse, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: six }], python });
  const connector = startMcp({ mcpData: other.dataDir });
  try {
    const agent = async (args) => {
      const reply = await connector.request('tools/call', { name: 'studio_action', arguments: { action: 'tools.suggest', args: { id: 'demo', ...args } } });
      assert.equal(reply.result.isError ?? false, false, reply.result.content[0].text);
      return JSON.parse(reply.result.content[0].text);
    };
    const page = (await post(other.base, '/api/tools/suggest', { id: 'demo', kind: 'levels' })).data;
    for (const answer of [page, await agent({ kind: 'levels' }), await agent({ kind: 'check' })]) {
      const all = [...(answer.moves ?? []), ...(answer.problems ?? []), ...answer.questions].filter((item) => item.kind === 'level' || item.kind === undefined);
      assert.deepEqual(all.filter((item) => item.fault || 'suggested_db' in item || 'to_db' in item), [], JSON.stringify(all));
      assert.deepEqual(all.filter((item) => /far too|should it/.test(item.plain + item.question)), [], JSON.stringify(all));
      assert.equal(all.find((item) => item.track === 'Keys')?.question, 'Keys: louder than usual for keys. On purpose?', JSON.stringify(all));
    }
  } finally {
    connector.close();
    await other.close();
    await cleanup(sparse);
  }
});

test('levelling brings twelve wrong faders back into what is usual for their jobs, as one Undo', async () => {
  assert.ok(offBalance(stems()).length >= 9, 'the song starts out of balance');
  assert.ok(offBalance(stems(), 5).length >= 6, 'half of them far out');
  // A fixed-gain fake: every fader at the same value.
  const tools = await ok('get.tools');
  await ok('tools.edit', { base: tools.base, ops: NAMES.map((name) => ({ op: 'channel', target: 'track:' + name, gain_db: -12 })) });
  assert.ok(offBalance(stems(), 5).length >= 3, 'a fixed gain does not balance the song');
  await ok('undo');

  const was = await raw();
  // These faders are wrong by up to 11 dB on purpose, so the proposal is asked to go all the way.
  const suggestion = await ok('tools.suggest', { kind: 'levels', first: true, max_db: 24 });
  assert.equal(await raw(), was, 'a suggestion saves nothing');
  assert.equal(suggestion.lead, 'Vocal');
  const stored = JSON.parse(await readFile(join(studio.dataDir, 'tools', 'demo.json'), 'utf8')).measurements;
  for (const move of suggestion.moves) {
    const measured = stored[move.measurement];
    assert.equal(measured.track, move.track);
    for (const value of [measured.integrated_lufs, measured.target_lufs]) assert.ok(move.reason.includes(value.toFixed(1)), move.reason);
  }
  const [first, second] = suggestion.moves.map((move) => move.track);
  await refused('tools.keep', { proposal: suggestion.proposal, drop: ['Nobody'] }, /drop names what this proposal changes/);
  await refused('tools.keep', { proposal: suggestion.proposal, drop: suggestion.moves.map((move) => move.track) }, /Everything was dropped/);
  assert.equal(await raw(), was, 'a refused keep saves nothing');
  await oneUndo(async () => {
    const part = await ok('tools.keep', { proposal: suggestion.proposal, drop: [first] });
    assert.deepEqual(part.dropped, ['track:' + first]);
    assert.ok(!part.targets.includes('track:' + first), JSON.stringify(part.targets));
    assert.ok(part.targets.includes('track:' + second), JSON.stringify(part.targets));
    assert.ok(!(('track:' + first) in part.track_reasons));
  });
  await ok('undo');
  await oneUndo(() => ok('tools.keep', { proposal: suggestion.proposal }, 'Start from a balance by role.'));
  // A track already in its usual range stays where it is, so this is a range and not one exact balance.
  const levels = stems();
  assert.deepEqual(offBalance(levels, 5), [], JSON.stringify(Object.fromEntries(NAMES.map((n) => [n, +(levels[n] - levels.Vocal - BALANCE[n]).toFixed(2)]))));
  const checked = await ok('tools.suggest', { kind: 'check', first: true });
  assert.deepEqual(checked.problems.filter((problem) => problem.kind === 'level').map((problem) => problem.track), [], 'nothing is left out of range');
  const journal = await mcp.request('tools/call', { name: 'studio_journal', arguments: { songId: 'demo' } });
  const kept = JSON.parse(journal.result.content[0].text).entries.filter((entry) => entry.kind === 'tools_keep').at(-1);
  // The voice is where it should be, so the first change is another track.
  assert.match(kept.text, /^Start from a balance by role\. track:Backing Vocals: gain_db/);
});

test('levelling holds back at 6 dB, asks about a larger gap, and goes further when told', async () => {
  const stored = async () => (JSON.parse(await readFile(join(studio.dataDir, 'tools', 'demo.json'), 'utf8'))).measurements;
  const read = await ok('get.tools');
  await ok('tools.edit', { base: read.base, ops: [{ op: 'channel', target: 'track:Guitar', gain_db: (await song()).tracks.Guitar.gain_db - 20 }] });
  const was = await raw();
  const held = await ok('tools.suggest', { kind: 'levels', first: true });
  for (const move of held.moves) assert.ok(Math.abs(move.to_db - move.from_db) <= 6.01, JSON.stringify(move));
  const guitar = held.moves.find((move) => move.track === 'Guitar');
  assert.ok(Math.abs(guitar.to_db - guitar.from_db - 6) < 0.01, JSON.stringify(guitar));
  assert.equal(guitar.question, 'Guitar: far below the rest. On purpose?');
  assert.ok(guitar.beyond.to_db - guitar.from_db > 15, JSON.stringify(guitar));
  assert.ok(!/LUFS|LU /.test(guitar.plain), guitar.plain);
  assert.match(guitar.plain, /^Guitar: much too quiet next to Vocal\. Up 6\.0 dB\.$/);
  assert.ok((await stored())[guitar.measurement]);

  const further = await ok('tools.suggest', { kind: 'levels', first: true, full: ['track:Guitar'] });
  const all = further.moves.find((move) => move.track === 'Guitar');
  assert.ok(all.full && !all.question && all.to_db - all.from_db > 15, JSON.stringify(all));
  assert.equal(all.to_db, guitar.beyond.to_db);
  for (const move of further.moves.filter((move) => move.track !== 'Guitar')) assert.ok(Math.abs(move.to_db - move.from_db) <= 6.01, JSON.stringify(move));
  assert.equal(await raw(), was, 'neither suggestion saves anything');
  await refused('tools.suggest', { kind: 'levels', full: ['Nobody'] }, /full names heard tracks/);
  await ok('undo');
});

test('one call makes one track duck several others, and it is heard', async () => {
  const tools = await ok('get.tools');
  const targets = ['Bass', 'Pad', 'Piano', 'Guitar'];
  const before = await ok('get.tools.measure', { target: 'track:Bass' });
  const edited = await oneUndo(() => ok('tools.edit', { base: tools.base, ops: [{ op: 'duck', from: 'Kick', targets, amount_db: 9 }] }));
  assert.deepEqual(edited.targets, targets.map((name) => 'track:' + name));
  const now = await song();
  for (const name of targets) assert.deepEqual(now.tracks[name].fx.at(-1).key, { track: 'Kick' });
  const after = await ok('get.tools.measure', { target: 'track:Bass' });
  const meter = after.after.movement[0].reduction_db;
  assert.ok(meter.most > 5 && meter.most <= 9.01, JSON.stringify(meter));
  assert.ok(before.after.level.integrated_lufs - after.after.level.integrated_lufs > 1, 'the bass is quieter in the render');
  assert.ok(Math.abs(after.difference.integrated_lu - (after.after.level.integrated_lufs - after.before.level.integrated_lufs)) < 0.01);
  assert.equal(after.source, 'render');
  assert.match(after.core, /^[0-9a-f]{12}$/);
});

test('the meters of a punch compressor show the times it really takes', async () => {
  const tools = await ok('get.tools');
  const params = { threshold_db: -40, ratio: 10, attack_ms: 10, release_ms: 100, character: 'punch' };
  await ok('tools.edit', { base: tools.base, ops: [{ op: 'add', target: 'track:Snare', tool: 'paw:comp', id: 'punchy', params }] });
  const measured = await ok('get.tools.measure', { target: 'track:Snare' });
  const meter = measured.after.movement.find((tool) => tool.id === 'punchy');
  assert.ok(meter.reduction_db.typical > 3, JSON.stringify(meter));
  assert.ok(meter.attack_ms.typical > 11 && meter.release_ms.typical < 90, JSON.stringify(meter));
  await ok('undo');
});

test('a chain of ducks in one call: the lowered track lowers the next', async () => {
  const tools = await ok('get.tools');
  await oneUndo(() => ok('tools.edit', { base: tools.base, ops: [
    { op: 'duck', from: 'Vocal', targets: ['Strings'], amount_db: 4 },
    { op: 'duck', from: 'Strings', targets: ['Perc'], amount_db: 4 },
  ] }));
  await refused('tools.edit', { base: (await ok('get.tools')).base, ops: [{ op: 'duck', from: 'Perc', targets: ['Vocal'] }] }, /circle/i);
});

test('a stale base and a locked track are refused and nothing is written', async () => {
  const read = await ok('get.tools');
  await ok('tools.edit', { target: 'track:Pad', base: read.channels['track:Pad'].base, ops: [{ op: 'channel', pan: -0.2 }] });
  await refused('tools.edit', { target: 'track:Pad', base: read.channels['track:Pad'].base, ops: [{ op: 'channel', pan: 0.2 }] }, /track:Pad changed since you read it/);
  await refused('tools.edit', { target: 'track:Pad', ops: [{ op: 'channel', pan: 0.2 }] }, /base/);
  await ok('track.lock', { track: 'FX', locked: true });
  const locked = (await song()).tracks.FX;
  const now = await ok('get.tools');
  await refused('tools.edit', { base: now.base, ops: [{ op: 'channel', target: 'track:FX', gain_db: 0 }] }, /locked/);
  await refused('tools.edit', { base: now.base, ops: [{ op: 'duck', from: 'Kick', targets: ['FX'] }] }, /locked/);
  await ok('tools.edit', { base: now.base, ops: [{ op: 'channel', target: 'track:Snare', gain_db: 3 }, { op: 'channel', target: 'track:Vocal', gain_db: 2 }] });
  const suggestion = await ok('tools.suggest', { kind: 'levels', first: true });
  assert.ok(suggestion.moves.every((move) => move.track !== 'FX'));
  await ok('tools.keep', { proposal: suggestion.proposal });
  assert.deepEqual((await song()).tracks.FX, locked, 'the locked track is as it was');
  await ok('track.lock', { track: 'FX', locked: false });
});

test('reading the catalogue is enough to set every control, and illegal values are refused with the range', async () => {
  const table = await ok('get.tools', { detail: true });
  // Every built tool, and the gain tool once a song uses it for a duck.
  assert.ok(table.tools.some((tool) => tool.kind === 'paw:limit'));
  assert.ok(table.tools.every((tool) => tool.status !== 'stub' && tool.about && tool.delay_samples >= 0), JSON.stringify(table.tools.map((t) => [t.kind, t.status])));
  // Nothing the core knows is missing from what the agent reads.
  const core = JSON.parse(await readFile(join(repoRoot, 'engine', 'tools.json'), 'utf8'));
  for (const tool of table.tools) {
    // A kind can have several versions; the agent is offered the newest.
    const known = core.tools.filter((item) => item.kind === tool.kind).sort((a, b) => b.version - a.version)[0];
    assert.deepEqual(tool.controls.map((c) => c.name), known.controls.map((c) => c.name));
    assert.deepEqual(tool.groups, known.groups);
  }
  for (const tool of table.tools) {
    const added = await ok('tools.edit', { target: 'track:Guitar', base: (await ok('get.tools')).base, ops: [{ op: 'add', tool: tool.kind, id: 'probe' }] });
    let base = added.base;
    const set = async (change) => {
      const answer = await call('tools.edit', { target: 'track:Guitar', base, ops: [{ op: 'set', tool: 'probe', ...change }] });
      if (answer.error && answer.code === 'no_change') return;
      assert.equal(answer.error, undefined, tool.kind + ' ' + JSON.stringify(change) + ': ' + answer.error);
      base = answer.base;
    };
    const standard = table.standard.filter((control) => tool.auto_level || !['auto_level', 'out_db'].includes(control.name));
    const every = async (control, change) => {
      const values = control.scale === 'choice' ? control.values : control.scale === 'switch' ? [true, false] : [control.min, control.max, control.default];
      for (const value of values) await set(change(value));
      if (control.scale === 'linear' || control.scale === 'log') {
        await refused('tools.edit', { target: 'track:Guitar', base, ops: [{ op: 'set', tool: 'probe', ...change(control.max + 1) }] },
          new RegExp('between ' + control.min + ' and ' + control.max));
      }
    };
    for (const control of tool.controls) await every(control, (value) => ({ params: { [control.name]: value } }));
    for (const control of standard) await every(control, (value) => ({ [control.name]: value }));
    for (const group of tool.groups) {
      await set({ params: { [group.name]: [{ id: 'i1' }] } });
      for (const control of group.controls) await every(control, (value) => ({ params: { [group.name]: [{ id: 'i1', [control.name]: value }] } }));
    }
    await refused('tools.edit', { target: 'track:Guitar', base, ops: [{ op: 'set', tool: 'probe', params: { loudness: 1 } }] }, /unknown control 'loudness'; valid: /);
    await ok('tools.edit', { target: 'track:Guitar', base, ops: [{ op: 'remove', tool: 'probe' }] });
  }
  await refused('tools.edit', { target: 'track:Guitar', base: (await ok('get.tools')).base, ops: [{ op: 'add', tool: 'paw:rider' }] }, /not built yet/);
});

test('proposals are level-matched and leave the song and its history alone until one is kept', async () => {
  const was = [await raw(), await history()];
  const tried = await ok('tools.try', { why: 'The voice is buried.', start_bar: 0, end_bar: 2, proposals: [
    { name: 'Voice up', why: 'One fader.', ops: [{ op: 'channel', target: 'track:Vocal', gain_db: 6 }] },
    { name: 'Pad back', why: 'Make room.', ops: [{ op: 'duck', from: 'Vocal', targets: ['Pad'], amount_db: 6 }] },
  ] });
  assert.deepEqual([await raw(), await history()], was, 'trying saves nothing');
  assert.equal(tried.versions.length, 3);
  assert.match(tried.versions[0].proposal, /-untouched$/);
  const heard = tried.versions.map((version) => {
    const run = execFileSync(python, ['-B', '-c', 'import re,subprocess,sys\nr=subprocess.run(["ffmpeg","-nostdin","-hide_banner","-nostats","-i",sys.argv[1],"-af","ebur128","-f","null","-"],capture_output=True,text=True,check=True)\nprint(re.search(r"I:\\s+(-?[0-9.]+)",r.stderr.split("Summary:")[-1])[1])', join(dir, 'renders', version.tag, 'master.wav')], { encoding: 'utf8' });
    return Number(run);
  });
  assert.ok(Math.max(...heard) - Math.min(...heard) <= 0.15, 'equal loudness: ' + heard.join(', '));
  assert.ok(Math.abs(tried.versions[1].match_db - tried.versions[0].match_db) > 0.2, 'matching had something to do');
  const audio = await ok('get.audio', { tag: 'try-1', kind: 'master', name: 'master', data: true });
  assert.ok(audio.base64.length > 1000);
  await ok('tools.keep', { proposal: tried.versions[0].proposal });
  assert.equal(await raw(), was[0], 'keeping untouched keeps the song');
  await oneUndo(() => ok('tools.keep', { proposal: tried.versions[2].proposal }));
  // The song has moved on; an older proposal must not be applied to it.
  await refused('tools.keep', { proposal: tried.versions[1].proposal }, /changed since this proposal|changes nothing/);
});

test('the rider writes a volume lane by phrase that the person can edit', async () => {
  const suggestion = await ok('tools.suggest', { kind: 'rider', target: 'track:Vocal' });
  assert.ok(suggestion.moves.length >= 2, JSON.stringify(suggestion));
  assert.ok(Math.max(...suggestion.moves.map((m) => m.gain_db)) - Math.min(...suggestion.moves.map((m) => m.gain_db)) > 3, JSON.stringify(suggestion.moves));
  await oneUndo(() => ok('tools.keep', { proposal: suggestion.proposal }));
  const now = await song();
  assert.ok(now.tracks.Vocal.automation.gain_db.length >= 2);
  assert.equal(now.master.mix, 'core');
  const lane = await ok('get.track.automation', { track: 'Vocal' });
  // The reply counts bars from 1; the song file keeps positions from 0.
  const told = lane.automation.gain_db.map((point) => [point.bar - 1 + (point.beat - 1) / 4, point.value]);
  const kept = now.tracks.Vocal.automation.gain_db;
  assert.equal(told.length, kept.length);
  told.forEach(([position, value], i) => assert.ok(Math.abs(position - kept[i][0]) < 1e-4 && value === kept[i][1], JSON.stringify([told[i], kept[i]])));
});

test('tools on a return and on the master take a key and automation, and they are heard', async () => {
  await ok('song.returns', { returns: { space: { chain: [], gain_db: 0 } } });
  const tools = await ok('get.tools');
  await oneUndo(() => ok('tools.edit', { base: tools.base, ops: [
    { op: 'send', target: 'track:Pad', bus: 'space', db: -6 },
    { op: 'add', target: 'return:space', tool: 'paw:trim', id: 'dip', params: { duck_db: 12, threshold_db: -50 }, key: { track: 'Kick' } },
    { op: 'add', target: 'master', tool: 'paw:trim', id: 'fade' },
    { op: 'automate', target: 'master', tool: 'fade', param: 'gain_db', points: [[0, 0], [1, -12]] },
  ] }));
  const now = await song();
  assert.deepEqual(now.returns.space.chain[0].key, { track: 'Kick' });
  assert.deepEqual(now.master.automation.fx.map((lane) => [lane.tool, lane.param, lane.points]), [['fade', 'gain_db', [[0, 0], [1, -12]]]]);
  const bus = await ok('get.tools.measure', { target: 'return:space' });
  assert.ok(bus.after.movement[0].reduction_db.most > 8, JSON.stringify(bus.after.movement));
  const tail = await ok('get.tools.measure', { target: 'master', start_bar: 1, end_bar: 2 });
  assert.ok(Math.abs(tail.difference.integrated_lu + 12) < 1, JSON.stringify(tail.difference));
});

test('tone and compressor suggestions become real tools that the meters show working', async (t) => {
  const table = await ok('get.tools');
  if (!['paw:eq', 'paw:comp'].every((kind) => table.tools.some((tool) => tool.kind === kind))) return t.skip('this engine has no EQ and compressor yet');
  // A part whose phrases are alternately loud and about 8 dB quieter.
  const tool_call = (name, args) => mcp.request('tools/call', { name, arguments: { songId: 'demo', ...args } });
  await tool_call('studio_add_track', { track: 'Talk', synth: 'pluck' });
  await tool_call('studio_write_midi', { track: 'Talk', notes: [0, 2, 4, 6].map((beat, i) => ({ beat, dur: 1, pitch: 60 + i, vel: i % 2 ? 48 : 120 })) });
  // A played note is never a fault, so the tone rules are given a real resonance to find.
  await ok('tools.edit', { target: 'track:Talk', base: (await ok('get.tools')).base, ops: [{ op: 'add', tool: 'paw:eq', id: 'peak', params: { bands: [{ id: 'p', type: 'bell', hz: 1500, db: 30, q: 3 }] } }] });
  for (const [kind, tool, args] of [['tone', 'paw:eq', { target: 'track:Talk' }], ['comp', 'paw:comp', { target: 'track:Talk' }]]) {
    const was = await raw();
    const suggestion = await ok('tools.suggest', { kind, ...args });
    assert.equal(await raw(), was, 'a suggestion saves nothing');
    assert.ok(suggestion.findings.length && suggestion.ops.length, kind + ' ' + JSON.stringify(suggestion));
    for (const found of suggestion.findings) assert.ok(found.reason.includes(found.measured_db.toFixed(1)), found.reason);
    await oneUndo(() => ok('tools.keep', { proposal: suggestion.proposal }));
    const op = suggestion.ops[0];
    const chain = (await song()).tracks[op.target.slice(6)].fx;
    const stage = chain.find((item) => item.fx === tool);
    assert.ok(stage, JSON.stringify(chain));
    const heard = await ok('get.tools.measure', { target: op.target });
    const meters = heard.after.movement.find((item) => item.id === stage.id);
    assert.ok(meters, JSON.stringify(heard.after.movement));
    if (kind === 'comp') assert.ok(meters.reduction_db.most > 1, JSON.stringify(meters));
  }
});

test('Learn Mode names the tool, the control and both values, with the reason, also for a first lane', async () => {
  const cookie = await dashboardCookie(studio.port);
  const person = async (path, body) => (await fetch(studio.base + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', body: body && JSON.stringify(body),
    headers: { cookie, 'sec-fetch-site': 'same-origin', ...(body ? { 'content-type': 'application/json' } : {}) },
  })).json();
  const change = async (ops, why) => ok('tools.edit', { base: (await ok('get.tools')).base, ops }, why);
  await change([{ op: 'add', target: 'track:Snare', tool: 'paw:limit', id: 'cap', params: { ceiling_db: -1 } }]);
  await person('/api/learn/enable', { enabled: true });
  await change([{ op: 'set', target: 'track:Snare', tool: 'cap', params: { ceiling_db: -3 } }], 'The snare pokes out.');
  await change([{ op: 'automate', target: 'track:Snare', param: 'gain_db', points: [[0, -20], [1, -23]] }]);
  await change([{ op: 'automate', target: 'return:space', tool: 'dip', param: 'duck_db', points: [[0, 3], [1, 9]] }]);
  const steps = buildSteps((await person('/api/learn/events?since=0&song=demo')).events).filter((step) => step.action === 'tools.edit');
  assert.equal(steps.length, 3, JSON.stringify(steps.map((step) => step.what)));
  assert.match(steps[0].what, /Snare limiter ceiling .?1 dB → .?3 dB/);
  assert.deepEqual(steps[0].why, { kind: 'agent', text: 'The snare pokes out.' });
  assert.match(steps[1].what, /Snare gain automation 0 points → 2 points/);
  assert.match(steps[2].what, /space dip duck_db automation 0 points → 2 points/);
});

test('the shaping rules are reachable as suggestions, and their moves can be kept', async (t) => {
  const table = await ok('get.tools');
  const offered = ['smooth', 'deess', 'transient', 'align', 'breath'].filter((kind) => table.tools.some((tool) => tool.kind === 'paw:' + kind));
  if (!['deess', 'transient', 'align', 'breath'].every((kind) => offered.includes(kind))) return t.skip('this engine has no shaping tools yet');
  const studioCall = async (name, args) => {
    const reply = await mcp.request('tools/call', { name, arguments: { songId: 'demo', ...args } });
    assert.ok(!reply.result.isError, name + ': ' + reply.result.content[0].text);
  };
  // The same sharp bursts on a voice and on a part that is not one, and a second kick a few milliseconds late.
  const bursts = [0, 1, 2, 3, 4, 5, 6, 7].map((beat) => (beat % 2 ? { beat, dur: 0.15, pitch: 112, vel: 120 } : { beat, dur: 0.6, pitch: 57, vel: 90 }));
  for (const track of ['Vox', 'Shaker']) {
    await studioCall('studio_add_track', { track, synth: 'pluck' });
    await studioCall('studio_write_midi', { track, notes: bursts });
  }
  await studioCall('studio_add_track', { track: 'KickTwin', synth: 'sub_bass' });
  await studioCall('studio_write_midi', { track: 'KickTwin', notes: [0, 1, 2, 3, 4, 5, 6, 7].map((beat) => ({ beat: beat + 0.006, dur: 0.4, pitch: 35, vel: 100 })) });
  const added = await song();
  for (const track of ['Vox', 'Shaker', 'KickTwin']) added.tracks[track].engine.sound = 1;
  save(added);

  const stored = async () => JSON.parse(await readFile(join(studio.dataDir, 'tools', 'demo.json'), 'utf8')).measurements;
  // Alignment reads every track, so a locked one must be dropped from what it says and does.
  await ok('track.lock', { track: 'KickTwin', locked: true });
  const held = await ok('tools.suggest', { kind: 'align', lead: 'track:Kick' });
  assert.deepEqual([held.findings.filter((found) => found.track === 'KickTwin'), (held.ops || []).filter((op) => op.target === 'track:KickTwin')], [[], []], JSON.stringify(held));
  await ok('track.lock', { track: 'KickTwin', locked: false });
  let repeats = 0;
  // A tool the engine holds back is said so, and proposes nothing.
  if (!offered.includes('smooth')) {
    const none = await ok('tools.suggest', { kind: 'smooth' });
    assert.deepEqual([none.findings, none.proposal], [[], undefined]);
    assert.match(none.note, /no paw:smooth yet/);
  }
  for (const [kind, args] of [['smooth', {}], ['transient', {}], ['align', { lead: 'track:Kick' }]].filter(([kind]) => offered.includes(kind))) {
    const was = await raw();
    const suggestion = await ok('tools.suggest', { kind, ...args });
    assert.equal(await raw(), was, 'a suggestion saves nothing');
    assert.ok(suggestion.findings.length && suggestion.ops.length, kind + ' ' + JSON.stringify(suggestion));
    const measured = await stored();
    for (const found of suggestion.findings) assert.equal(measured[found.measurement].reason, found.reason);
    await oneUndo(() => ok('tools.keep', { proposal: suggestion.proposal }));
    const op = suggestion.ops[0];
    assert.ok((await song()).tracks[op.target.slice(6)].fx.some((stage) => stage.fx === 'paw:' + kind), kind);
    // Asking again changes the tool that is there; it never stacks a second one.
    const again = await ok('tools.suggest', { kind, ...args });
    for (const next of again.ops || []) {
      const chain = (await song()).tracks[next.target.slice(6)].fx || [];
      if (!chain.some((stage) => stage.fx === 'paw:' + kind)) continue;
      assert.equal(next.op, 'set', JSON.stringify(next));
      repeats += 1;
    }
  }
  assert.ok(repeats > 0, 'at least one second ask met a tool that was already there');
  const voice = await ok('tools.suggest', { kind: 'deess' });
  assert.deepEqual(voice.findings.map((found) => found.track), ['Vox'], JSON.stringify(voice));
  const named = await ok('tools.suggest', { kind: 'deess', target: 'track:Shaker' });
  assert.deepEqual(named.findings.map((found) => found.track), ['Shaker'], 'a named track is looked at whatever it is');
  await ok('track.lock', { track: 'Vox', locked: true });
  const locked = await ok('tools.suggest', { kind: 'deess' });
  assert.deepEqual([locked.findings, locked.proposal], [[], undefined], 'a locked voice is left alone');
  await ok('track.lock', { track: 'Vox', locked: false });
  await ok('tools.suggest', { kind: 'breath' });
});

// Integrated loudness of a file as ffmpeg meters it, with its decimals.
const meter = (path) => Number([...execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-nostats', '-i', path, '-af', 'ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.I:file=-', '-f', 'null', '-'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).matchAll(/lavfi\.r128\.I=(-?[0-9.]+)/g)].at(-1)[1]);

test('three suggested masters are heard at one loudness, kept as one Undo and replaced by the next', async () => {
  // Without master automation the estimate itself lands on the target. The song here fades its master by 12 dB.
  const faded = await raw();
  await ok('tools.edit', { base: (await ok('get.tools')).base, ops: [{ op: 'automate', target: 'master', tool: 'fade', param: 'gain_db', points: [] }] });
  assert.equal((await song()).master.automation?.fx, undefined, 'the fade is gone');
  const plain = (await ok('tools.suggest', { kind: 'master', target_lufs: -16 })).proposals.map((p) => p.result.lufs);
  assert.ok(plain.length === 3 && plain.every((lufs) => Math.abs(lufs + 16) < 0.3), JSON.stringify(plain));
  await ok('undo');
  const was = await raw();
  assert.equal(was, faded, 'the fade is back');
  const found = await ok('tools.suggest', { kind: 'master', target_lufs: -16 });
  assert.equal(await raw(), was, 'a suggestion saves nothing');
  assert.equal(found.proposals.length, 3);
  assert.match(found.rules, /no trained model/);
  assert.equal(new Set(found.proposals.map((p) => JSON.stringify(p.ops))).size, 3);
  for (const move of found.proposals.flatMap((p) => p.moves)) assert.ok(move.reason && move.measured, JSON.stringify(move));
  const tried = await ok('tools.try', { target: 'master', proposals: found.proposals.map(({ name, why, ops }) => ({ name, why, ops })) });
  assert.equal(tried.versions.length, 4);
  // With the fade, what counts is the file: each master, kept and exported, lands on the target, and the estimate is near it.
  const rendered = [];
  for (const version of tried.versions.slice(1)) {
    await ok('tools.keep', { proposal: version.proposal });
    stems();
    rendered.push(meter(join(dir, 'renders', 'check', 'master.wav')));
    await ok('undo');
  }
  const estimated = found.proposals.map((p) => p.result.lufs);
  const seen = JSON.stringify({ rendered, estimated });
  assert.ok(rendered.every((lufs) => Math.abs(lufs + 16) <= 0.3), 'a rendered master misses the target: ' + seen);
  assert.ok(estimated.every((lufs, i) => Math.abs(lufs - rendered[i]) <= 0.3), 'an estimate is far from its render: ' + seen);
  console.error('faded master', seen);
  const heard = tried.versions.map((v) => v.channels.master.integrated_lufs + v.match_db);
  assert.ok(Math.max(...heard) - Math.min(...heard) < 0.2, JSON.stringify(heard));
  await oneUndo(() => ok('tools.keep', { proposal: found.proposals[0].proposal }, 'Keep the clean master.'));
  const kept = (await song()).master.fx.map((s) => s.id);
  assert.ok(kept.includes('suggest_limit'), JSON.stringify(kept));
  const again = await ok('tools.suggest', { kind: 'master', target_lufs: -16 });
  assert.deepEqual(again.replaces.filter((id) => id.startsWith('suggest_')), kept.filter((id) => id.startsWith('suggest_')));
  await ok('tools.keep', { proposal: again.proposals[2].proposal });
  const now = (await song()).master.fx.map((s) => s.id);
  assert.equal(now.filter((id) => id === 'suggest_limit').length, 1, JSON.stringify(now));
});

test('matching a reference writes an ordinary EQ and refuses a file outside the song', async () => {
  execFileSync(python, ['-B', '-c', 'import sys\nimport numpy as np\nimport soundfile as sf\nx = np.random.default_rng(3).standard_normal((192000, 2))\nx[1:] -= 0.9 * x[:-1]\nsf.write(sys.argv[1], 0.1 * x / x.std(), 48000)', join(dir, 'reference.wav')]);
  const was = await raw();
  const found = await ok('tools.suggest', { kind: 'match', reference: 'reference.wav', amount: 0.5 });
  assert.equal(await raw(), was, 'a suggestion saves nothing');
  assert.equal(found.ops.at(-1).tool, 'paw:eq');
  assert.ok(found.ops.at(-1).params.bands.length > 0 && found.moves.length > 0);
  await oneUndo(() => ok('tools.keep', { proposal: found.proposal }));
  assert.ok((await song()).master.fx.some((s) => s.id === 'match_eq' && s.fx === 'paw:eq'));
  await refused('tools.suggest', { kind: 'match', reference: '../reference.wav' }, /outside the song folder|does not exist/);
  await refused('tools.suggest', { kind: 'match' }, /reference/);
});

test('an agent keeps a tool to ranges of frequencies, moves them and takes them away', async () => {
  const change = async (ops) => ok('tools.edit', { target: 'track:Pad', base: (await ok('get.tools')).base, ops });
  const stage = async () => (await song()).tracks.Pad.fx.find((item) => item.id === 'part');
  await oneUndo(() => change([{ op: 'add', tool: 'paw:trim', id: 'part', params: { gain_db: -12 }, ranges: [{ id: 'low', hi_hz: 300 }] }]));
  assert.deepEqual((await stage()).ranges, [{ id: 'low', hi_hz: 300 }]);
  await change([{ op: 'set', tool: 'part', ranges: [{ id: 'high', lo_hz: 4000, wet: 0.5 }] }]);
  assert.deepEqual((await stage()).ranges, [{ id: 'high', lo_hz: 4000, wet: 0.5 }]);
  await refused('tools.edit', { target: 'track:Pad', base: (await ok('get.tools')).base, ops: [{ op: 'set', tool: 'part', ranges: [{ id: 'x', lo_hz: 900, hi_hz: 100 }] }] }, /above lo_hz/);
  await change([{ op: 'set', tool: 'part', ranges: null }]);
  assert.equal('ranges' in (await stage()), false);
  await change([{ op: 'remove', tool: 'part' }]);
});

test('an agent puts tools side by side, and the group holds when its head goes', async () => {
  const chain = async () => (await song()).tracks.Pad.fx.filter((item) => String(item.fx).startsWith('paw:'));
  const shape = async () => (await chain()).map((item) => [item.id, item.beside === true]);
  const change = async (ops) => ok('tools.edit', { target: 'track:Pad', base: (await ok('get.tools')).base, ops });
  const before = await shape();
  await change([
    { op: 'add', tool: 'paw:trim', id: 'one', params: { gain_db: -6 } },
    { op: 'add', tool: 'paw:trim', id: 'two', params: { gain_db: -3 }, beside: true },
    { op: 'add', tool: 'paw:trim', id: 'three', params: { gain_db: -2 }, beside: true },
  ]);
  assert.deepEqual((await shape()).slice(before.length), [['one', false], ['two', true], ['three', true]]);
  await change([{ op: 'remove', tool: 'one' }]);
  assert.deepEqual((await shape()).slice(before.length), [['two', false], ['three', true]]);
  await change([{ op: 'set', tool: 'three', beside: false }]);
  assert.deepEqual((await shape()).slice(before.length), [['two', false], ['three', false]]);
  await change([{ op: 'remove', tool: 'two' }, { op: 'remove', tool: 'three' }]);
  assert.deepEqual(await shape(), before);
});

test('saved settings and lettered states keep the ranges of a tool', async () => {
  const change = async (ops) => ok('tools.edit', { target: 'track:Pad', base: (await ok('get.tools')).base, ops });
  const stage = async (track) => (await song()).tracks[track].fx.find((item) => item.id === 'kept');
  const ranges = [{ id: 'low', hi_hz: 300 }];
  await change([{ op: 'add', tool: 'paw:trim', id: 'kept', params: { gain_db: -6 }, ranges }]);
  const saved = (await ok('tools.settings.save', { target: 'track:Pad', tool: 'kept', name: 'Low end only' })).saved;
  await ok('tools.settings.apply', { target: 'track:Guitar', setting: saved.id, base: (await ok('get.tools')).base });
  assert.deepEqual((await song()).tracks.Guitar.fx.find((item) => item.fx === 'paw:trim').ranges, ranges);
  await ok('tools.state', { target: 'track:Pad', tool: 'kept', state: 'B', base: (await ok('get.tools')).base });
  await change([{ op: 'set', tool: 'kept', ranges: null }]);
  await ok('tools.state', { target: 'track:Pad', tool: 'kept', state: 'A', base: (await ok('get.tools')).base });
  assert.deepEqual((await stage('Pad')).ranges, ranges);
  await ok('tools.settings.delete', { setting: saved.id });
});

test('an older song keeps its sound until it is moved over, and a tool put on it works as tools do now', async () => {
  const data = await song();
  const newest = data.sound;
  assert.ok(newest > 1, 'a new song is marked with the newest sound');
  delete data.sound;
  // A recording stretched before there was a choice of method.
  execFileSync(python, ['-B', '-c', 'import sys\nimport numpy as np\nimport soundfile as sf\nx = 0.1 * np.sin(2 * np.pi * 220 * np.arange(96000) / 48000)\nsf.write(sys.argv[1], np.stack([x, x], 1), 48000)', join(dir, 'stems', 'loop.wav')]);
  data.tracks.Loop = { kind: 'stem', source: 'stems/loop.wav', gain_db: -20, pan: 0, mute: false, solo: false, sends: {}, fx: [], clips: [{ id: 'c1', start_bar: 0, stretch: 1.1, edit: 1 }] };
  const loop = async () => (await song()).tracks.Loop.clips[0];
  execFileSync(python, ['-B', '-c', 'import json,sys\nfrom pathlib import Path\nsys.path.insert(0, sys.argv[2])\nimport project\nproject.save_song(Path(sys.argv[1]), json.loads(sys.stdin.read()))', dir, join(repoRoot, 'Tools')], { input: JSON.stringify(data) });
  const read = await ok('get.tools');
  assert.equal(read.song.sound, 1);
  assert.equal(read.song.newest_sound, newest);
  const edit = async (ops) => ok('tools.edit', { target: 'track:Piano', base: (await ok('get.tools')).base, ops });
  const added = async () => (await song()).tracks.Piano.fx.find((item) => item.id === 'late');
  await edit([{ op: 'add', tool: 'paw:trim', id: 'late', params: { gain_db: -1 } }]);
  assert.equal((await added()).sound, newest);
  assert.equal((await song()).sound, undefined, 'the rest of the song keeps its sound');
  assert.equal((await loop()).sound, undefined, 'a stretched clip keeps its sound');
  await ok('track.lock', { track: 'Piano', locked: true });
  await refused('tools.edit', { base: (await ok('get.tools')).base, ops: [{ op: 'sound' }] }, /locked/);
  await ok('track.lock', { track: 'Piano', locked: false });
  const base = (await ok('get.tools')).base;
  await oneUndo(() => ok('tools.edit', { base, ops: [{ op: 'sound' }] }));
  assert.equal((await song()).sound, newest);
  assert.equal((await added()).sound, undefined, 'its own mark says nothing more');
  assert.equal((await loop()).sound, newest, 'the stretched clip takes the new method');
  assert.equal((await loop()).heard, 'chords', 'and keeps what it was heard as, so a later trim does not change it');
  await refused('tools.edit', { base: (await ok('get.tools')).base, ops: [{ op: 'sound' }] }, /already has the newest sound/);
});

test('a song moves over when only its own mark says which sound it plays', async () => {
  const data = await song();
  const newest = data.sound;
  delete data.sound;
  execFileSync(python, ['-B', '-c', 'import json,sys\nfrom pathlib import Path\nsys.path.insert(0, sys.argv[2])\nimport project\nproject.save_song(Path(sys.argv[1]), json.loads(sys.stdin.read()))', dir, join(repoRoot, 'Tools')], { input: JSON.stringify(data) });
  const tools = await ok('get.tools');
  const moved = await oneUndo(() => ok('tools.edit', { base: tools.base, ops: [{ op: 'sound' }] }));
  assert.equal((await song()).sound, newest);
  assert.ok(moved.targets.includes('track:Piano'), 'the channels with built-in tools are read again: ' + moved.targets);
});

test('moving an older song to the newest sound ends its loop export at the loop end', async () => {
  const data = await song();
  delete data.sound;
  delete data.loop.past_end;
  execFileSync(python, ['-B', '-c', 'import json,sys\nfrom pathlib import Path\nsys.path.insert(0, sys.argv[2])\nimport project\nproject.save_song(Path(sys.argv[1]), json.loads(sys.stdin.read()))', dir, join(repoRoot, 'Tools')], { input: JSON.stringify(data) });
  await ok('tools.edit', { base: (await ok('get.tools')).base, ops: [{ op: 'sound' }] });
  assert.equal((await song()).loop.past_end, 'cut');
});

test('every sound choice is in the tool list with its line, and picking one on an older song moves that tool alone', async () => {
  const data = await song();
  const newest = data.sound;
  delete data.sound;
  data.tracks.Piano.fx = [{ fx: 'paw:reverb', id: 'room' }, { fx: 'paw:tape', id: 'reel' }];
  execFileSync(python, ['-B', '-c', 'import json,sys\nfrom pathlib import Path\nsys.path.insert(0, sys.argv[2])\nimport project\nproject.save_song(Path(sys.argv[1]), json.loads(sys.stdin.read()))', dir, join(repoRoot, 'Tools')], { input: JSON.stringify(data) });
  for (const [kind, name] of [['paw:limit', 'low_end'], ['paw:reverb', 'tail'], ['paw:tape', 'detail'], ['paw:filter', 'detail']]) {
    const answer = await ok('get.tools', { kind });
    const control = answer.tools?.find((tool) => tool.kind === kind)?.controls.find((c) => c.name === name);
    assert.ok(control, kind);
    assert.ok(control.values.includes('earlier'), kind);
    assert.equal(control.lines.length, control.values.length, kind);
  }
  const stage = async (id) => (await song()).tracks.Piano.fx.find((item) => item.id === id);
  const set = async (tool, params) => ({ target: 'track:Piano', base: (await ok('get.tools')).base, ops: [{ op: 'set', tool, params }] });
  await refused('tools.edit', await set('room', { tail: 'earlier' }), /already plays the earlier sound/);
  const args = await set('room', { tail: 'drifting' });
  await oneUndo(() => ok('tools.edit', args));
  assert.equal((await stage('room')).sound, newest);
  assert.equal((await stage('room')).params.tail, 'drifting');
  assert.equal((await stage('reel')).sound, undefined, 'its neighbour keeps its sound');
  assert.equal((await song()).sound, undefined, 'and so does the song');
  await ok('tools.edit', await set('room', { tail: 'earlier' }));
  assert.equal((await stage('room')).params.tail, 'earlier');

  const master = async (op) => ({ base: (await ok('get.tools')).base, ops: [{ op: 'channel', target: 'master', ...op }] });
  await refused('tools.edit', await master({ low_end: 'bass_apart', limiter: 'maximizer' }), /limiter: true_peak/);
  await ok('tools.edit', await master({ limiter: 'true_peak', ceiling_db: -2 }));
  await refused('tools.edit', await master({ low_end: 'round' }), /must be one of/);
  const chosen = await master({ low_end: 'bass_apart' });
  await oneUndo(() => ok('tools.edit', chosen));
  assert.equal((await song()).master.low_end, 'bass_apart');
  await ok('tools.edit', await master({ low_end: null }));
  assert.equal((await song()).master.low_end, undefined);
});
