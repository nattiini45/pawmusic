// Starting points tried from a list, and a machine's settings saved under a name, through the real Studio.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, makeSong, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
let temp, dir, other, studio, mcp;

const text = (reply) => reply.result.content[0].text;
async function ok(action, args = {}, id = 'demo') {
  const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id, ...args } } });
  assert.equal(reply.result.isError, false, action + ': ' + text(reply));
  return JSON.parse(text(reply));
}
const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const edit = async (ops, more = {}) => ok('tools.edit', { base: (await ok('get.tools')).base, ops, ...more });
const movement = (more = {}) => ({ op: 'machine', target: 'track:Keys', machine: 'movement', ...more });
const record = async () => (await song()).tracks.Keys.machines?.[0];
const sound = async () => (await record())?.character;
const tried = (character, browse) => edit([movement({ character })], { browse });

const refused = async (action, args, pattern, id = 'demo') => {
  const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id, ...args } } });
  assert.equal(reply.result.isError, true, 'accepted: ' + text(reply).slice(0, 300));
  assert.match(text(reply), pattern);
};

before(async () => {
  temp = await tempDir('paw-starts-');
  dir = join(temp, 'song');
  const tracks = [{ id: 'Keys', engine: { type: 'synth', name: 'pluck', preset: null, params: {} }, notes: [0, 1, 2, 3].map((i) => ({ beat: i, dur: 0.75, pitch: 55 + i * 3, vel: 100 })) }];
  await makeSong({ python, root: dir, name: 'Paper Lantern', bars: 1, tracks });
  other = join(temp, 'other');
  await makeSong({ python, root: other, name: 'Tin Harbour', bars: 1, tracks });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }, { id: 'second', dir: other }], python });
  mcp = startMcp({ mcpData: studio.dataDir });
});

after(async () => {
  mcp?.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('what is tried from one open list is one Undo step, back to before the first', async () => {
  await edit([movement()]);
  const written = async () => (await readFile(join(dir, '.pawmusic', 'history', 'steps.jsonl'), 'utf8')).trim().split('\n').length;
  const lines = await written();
  for (const character of ['phaser', 'flanger', 'auto-pan', 'phaser', 'flanger']) await tried(character, 'list-1');
  assert.equal(await written(), lines + 1, 'the history lists the run once, not every sound tried');
  assert.equal(await sound(), 'flanger');
  await ok('undo');
  assert.equal(await sound(), 'chorus');
  await ok('redo');
  assert.equal(await sound(), 'flanger');
  await ok('undo');
  await ok('undo');
  assert.equal(await record(), undefined);
});

test('another edit in between, or another list, starts a new step', async () => {
  await edit([movement()]);
  await tried('phaser', 'list-2');
  await edit([movement({ knobs: { speed: 80 } })]);
  await tried('flanger', 'list-2');
  await tried('auto-pan', 'list-3');
  await ok('undo');
  assert.equal(await sound(), 'flanger');
  await ok('undo');
  assert.deepEqual([await sound(), (await record()).knobs.speed], ['phaser', 80]);
  await ok('undo');
  assert.deepEqual([await sound(), (await record()).knobs.speed], ['phaser', 50]);
  await ok('undo');
  assert.equal(await sound(), 'chorus');
  await ok('undo');
  assert.equal(await record(), undefined);
});

test('trying and coming back to exactly what was there leaves no step behind', async () => {
  const vibrance = (more = {}) => ({ op: 'machine', target: 'track:Keys', machine: 'vibrance', ...more });
  await edit([vibrance()]);
  await edit([vibrance({ character: 'shine' })], { browse: 'list-4' });
  await edit([vibrance({ character: 'punch' })], { browse: 'list-4' });
  await ok('undo');
  assert.equal(await record(), undefined);
});

const fx = async (where = dir) => JSON.parse(await readFile(join(where, 'song.json'), 'utf8')).tracks.Keys.fx ?? [];
const played = (stages) => stages.filter((stage) => !stage.bypass).map((stage) => ({ fx: stage.fx, params: stage.params, mix: stage.mix, out_db: stage.out_db }));
const editIn = async (id, ops) => ok('tools.edit', { base: (await ok('get.tools', {}, id)).base, ops }, id);
const save = async (name, more = {}) => (await ok('tools.settings.save', { target: 'track:Keys', machine: 'space', name, ...more })).saved;

test('a machine as it stands is kept under his own name and used in another song', async () => {
  const space = (more) => ({ op: 'machine', target: 'track:Keys', machine: 'space', ...more });
  await editIn('demo', [space({ character: 'hall', knobs: { amount: 80, size: 70 } })]);
  await editIn('demo', [{ op: 'set', target: 'track:Keys', tool: (await fx()).find((s) => s.fx === 'paw:reverb').id, params: { predelay_ms: 33 } }]);
  const kept = await save('My big hall');
  assert.deepEqual([kept.what, kept.machine, kept.character, kept.scope], ['machine', 'space', 'hall', 'user']);
  const mine = (await ok('get.tools.settings', { machine: 'space' }, 'second')).settings;
  assert.deepEqual(mine.map((item) => item.name), ['My big hall']);
  const applied = await ok('tools.settings.apply', { target: 'track:Keys', setting: 'My big hall', base: (await ok('get.tools', {}, 'second')).bases?.['track:Keys'] ?? (await ok('get.tools', {}, 'second')).base }, 'second');
  assert.equal(applied.changed, true);
  assert.deepEqual(played(await fx(other)), played(await fx()));
  const [made] = JSON.parse(await readFile(join(other, 'song.json'), 'utf8')).tracks.Keys.machines;
  assert.deepEqual([made.machine, made.character, made.knobs.amount, made.knobs.size], ['space', 'hall', 80, 70]);
  await ok('undo', {}, 'second');
  assert.deepEqual(await fx(other), []);
});

test('it sets a machine that is already there, parts he did not have included, as one step', async () => {
  const space = (more) => ({ op: 'machine', target: 'track:Keys', machine: 'space', ...more });
  await editIn('second', [space({ character: 'echo' }), { op: 'add', target: 'track:Keys', tool: 'paw:gate' }]);
  const before = played(await fx(other));
  await editIn('second', [{ op: 'use', target: 'track:Keys', setting: 'My big hall' }]);
  const now = await fx(other);
  assert.deepEqual(played(now.filter((stage) => stage.fx !== 'paw:gate')), played(await fx()));
  assert.equal(now.some((stage) => stage.fx === 'paw:gate'), true, 'a tool that is not the machine\'s stays');
  assert.equal(now.some((stage) => stage.fx === 'paw:delay'), false, 'a part the setting does not have is gone');
  await ok('undo', {}, 'second');
  assert.deepEqual(played(await fx(other)), before);
  await ok('undo', {}, 'second');
});

test('new machines of a kind begin with the one he chose: his own or a starting point', async () => {
  const add = { op: 'machine', target: 'track:Keys', machine: 'space' };
  const character = async () => JSON.parse(await readFile(join(other, 'song.json'), 'utf8')).tracks.Keys.machines?.[0]?.character;
  await ok('tools.settings.rename', { machine: 'space', start: 'My big hall' });
  await editIn('second', [add]);
  assert.deepEqual(played(await fx(other)), played(await fx()));
  await ok('undo', {}, 'second');
  await ok('tools.settings.rename', { machine: 'space', start: 'plate' });
  await editIn('second', [add]);
  assert.equal(await character(), 'plate');
  await ok('undo', {}, 'second');
  await editIn('second', [{ ...add, character: 'echo' }]);
  assert.equal(await character(), 'echo', 'what is asked for comes before the choice');
  await ok('undo', {}, 'second');
  await ok('tools.settings.rename', { machine: 'space', start: '' });
  await editIn('second', [add]);
  assert.equal(await character(), 'room');
  await ok('undo', {}, 'second');
  await refused('tools.settings.rename', { machine: 'space', start: 'cathedral' }, /no starting point or saved setting/);
  await save('Only here', { scope: 'song' });
  await refused('tools.settings.rename', { machine: 'space', start: 'Only here' }, /kept for every song/);
});

test('a starting point and his own sound are found by name and added from the search', async () => {
  const found = async (q) => (await ok('get.shelf', { q })).entries[0];
  assert.equal((await found('wide lead guitar')).id, 'guitar:lead-wide');
  assert.equal((await found('dark pad')).id, 'synth:dark');
  const shelf = await ok('get.shelf');
  assert.equal(shelf.entries.some((entry) => entry.of && entry.kind !== 'instrument'), false, 'a machine or a tool lists its sounds on its card, not on the shelf');
  assert.ok(shelf.entries.some((entry) => entry.id === 'strummed-guitar'), 'every instrument is on the shelf');
  assert.ok(shelf.entries.some((entry) => entry.id === 'guitar'));
  await ok('shelf.add', { entry: 'Guitar: Lead Wide', target: 'Keys' }, 'second');
  const machine = async () => JSON.parse(await readFile(join(other, 'song.json'), 'utf8')).tracks.Keys.machines[0];
  assert.equal((await machine()).character, 'lead-wide');
  await ok('shelf.add', { entry: 'guitar:clean-dry', target: 'Keys' }, 'second');
  assert.equal((await machine()).character, 'clean-dry');
  await ok('tools.settings.save', { target: 'track:Keys', machine: 'guitar', name: 'Porch at night' }, 'second');
  const mine = await found('porch');
  assert.deepEqual([mine.name, mine.machine, mine.of], ['Porch at night', 'guitar', 'guitar']);
  await ok('undo', {}, 'second');
  await ok('undo', {}, 'second');
  await ok('shelf.add', { entry: mine.id, target: 'Keys' }, 'second');
  assert.equal((await machine()).character, 'clean-dry');
  await ok('undo', {}, 'second');
  await ok('tools.settings.delete', { setting: 'Porch at night' }, 'second');
});

test('a deleted setting is no longer what new machines begin with', async () => {
  await ok('tools.settings.rename', { machine: 'space', start: 'My big hall' });
  await ok('tools.settings.delete', { setting: 'My big hall' });
  assert.equal((await ok('get.tools.settings')).new_machines_start_with, undefined);
  await editIn('second', [{ op: 'machine', target: 'track:Keys', machine: 'space' }]);
  assert.equal((await fx(other)).length, 1);
  await ok('undo', {}, 'second');
});

test('instruments tried from the open list are one Undo step', async () => {
  const instrument = async () => (await song()).tracks.Keys.engine.name;
  const started = await instrument();
  for (const name of ['pad', 'square', 'sine']) {
    const reply = await post(studio.base, '/api/track/engine', { id: 'demo', track: 'Keys', type: 'synth', name, browse: 'open-list' });
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
  }
  assert.equal(await instrument(), 'sine');
  await ok('undo');
  assert.equal(await instrument(), started);
});

test('his own strings setup is kept under a name, listed with the instruments and put back whole', async () => {
  const engine = async (track = 'Keys') => (await song()).tracks[track].engine;
  await ok('shelf.add', { entry: 'Lead guitar', target: 'Keys' });
  const changed = await post(studio.base, '/api/track/engine', { id: 'demo', track: 'Keys', type: 'strings', name: 'modelled', preset: 'sustained-lead', tuning: 'drop-d', settings: { mute: 0.4 } });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  const kept = await engine();
  await ok('tools.settings.save', { target: 'track:Keys', instrument: true, name: 'Attic slide' });
  await ok('shelf.add', { entry: 'Modelled bass', target: 'Keys' });
  const listed = (await ok('get.shelf')).entries.find((entry) => entry.name === 'Attic slide');
  assert.deepEqual([listed?.kind, listed?.group], ['instrument', 'Yours'], 'listed with the instruments');
  assert.equal((await ok('get.shelf', { q: 'attic' })).entries[0].id, listed.id, 'found by its name');
  await ok('shelf.add', { entry: 'Attic slide', target: 'Keys' });
  assert.deepEqual(await engine(), kept);
  // The same starting point without his changes, then his setup again by the saved-settings op.
  await ok('shelf.add', { entry: 'Lead guitar', target: 'Keys' });
  await post(studio.base, '/api/track/engine', { id: 'demo', track: 'Keys', type: 'strings', name: 'modelled', preset: 'sustained-lead', tuning: '', settings: {} });
  await ok('tools.edit', { base: (await ok('get.tools')).base, ops: [{ op: 'use', target: 'track:Keys', setting: 'Attic slide' }] });
  assert.deepEqual(await engine(), kept);
  await ok('undo');
  assert.notDeepEqual(await engine(), kept);
  // A setup of the same starting point without changes of his own takes his changes off again.
  await ok('shelf.add', { entry: 'Modelled bass', target: 'Keys' });
  await ok('shelf.add', { entry: 'Lead guitar', target: 'Keys' });
  const plain = await engine();
  await ok('tools.settings.save', { target: 'track:Keys', instrument: true, name: 'Plain lead' });
  await ok('shelf.add', { entry: 'Attic slide', target: 'Keys' });
  await ok('shelf.add', { entry: 'Plain lead', target: 'Keys' });
  assert.deepEqual(await engine(), plain);
  await refused('tools.settings.save', { target: 'master', instrument: true, name: 'No strings' }, /does not play pawmusic.s strings/);
  await ok('tools.settings.delete', { setting: 'Attic slide' });
  await ok('tools.settings.delete', { setting: 'Plain lead' });
});
