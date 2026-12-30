// Machines with named knobs and parts that are on or off, through the real Studio, the real sound core and real renders.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, get, makeSong, pluginRoot, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
let temp, dir, studio, mcp;

const text = (reply) => reply.result.content[0].text;
async function ok(action, args = {}) {
  const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id: 'demo', ...args } } });
  assert.equal(reply.result.isError, false, action + ': ' + text(reply));
  return JSON.parse(text(reply));
}
async function refused(ops, pattern) {
  const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action: 'tools.edit', args: { id: 'demo', base: await base(), ops } } });
  assert.equal(reply.result.isError, true, 'accepted: ' + text(reply).slice(0, 300));
  assert.match(text(reply), pattern);
}
const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const base = async () => (await ok('get.tools')).base;
const edit = async (...ops) => ok('tools.edit', { base: await base(), ops });
const measured = async () => (await ok('get.tools.measure', { target: 'track:Keys', compare: 'none' })).after.level;
before(async () => {
  temp = await tempDir('paw-machines-');
  dir = join(temp, 'song');
  const tracks = [
    { id: 'Keys', engine: { type: 'synth', name: 'pluck', preset: null, params: {} }, notes: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ beat: i, dur: 0.75, pitch: 55 + (i % 5) * 3, vel: 100 })) },
    { id: 'Bass', engine: { type: 'synth', name: 'sub_bass', preset: null, params: {} }, notes: [0, 2, 4, 6].map((beat) => ({ beat, dur: 1.5, pitch: 33, vel: 100 })) },
    { id: 'Thing', engine: { type: 'synth', name: 'kit', preset: null, params: {} }, notes: [0, 2, 4, 6].map((beat) => ({ beat, dur: 0.5, pitch: 36, vel: 100 })) },
  ];
  await makeSong({ python, root: dir, name: 'Paper Lantern', bars: 2, tracks });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python });
  mcp = startMcp({ mcpData: studio.dataDir });
});

after(async () => {
  mcp?.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

const keysFx = async () => (await song()).tracks.Keys.fx ?? [];
const machine = (name, more = {}) => ({ op: 'machine', target: 'track:Keys', machine: name, ...more });
const undo = async (times) => { for (let step = 0; step < times; step += 1) await ok('undo'); };

test('a machine with knobs has a tool only for the parts that are on', async () => {
  await edit(machine('movement'));
  const [record] = (await song()).tracks.Keys.machines;
  assert.deepEqual((await keysFx()).map((stage) => [stage.fx, stage.params.mode]), [['paw:chorus', 'chorus']]);
  assert.deepEqual(record.knobs, { amount: 50, speed: 50, depth: 50 });
  assert.deepEqual(Object.keys(record.tools), ['chorus']);
  assert.equal(record.on.chorus, true);
  assert.equal(record.on.phaser, false);
  await undo(1);
  assert.deepEqual(await keysFx(), []);
});

test('a knob moves its controls, and another starting point keeps the knobs and plays its own part', async () => {
  await edit(machine('movement'));
  await edit(machine('movement', { knobs: { speed: 100, amount: 75 } }));
  assert.deepEqual([(await keysFx())[0].params.rate_hz, (await keysFx())[0].params.amount_pct], [4, 150]);
  await edit(machine('movement', { character: 'phaser' }));
  const [chorus, phaser] = await keysFx();
  assert.deepEqual([chorus.bypass, phaser.bypass, phaser.params.mode, phaser.params.rate_hz], [true, undefined, 'phaser', 4]);
  await edit(machine('movement', { parts: { flanger: true } }));
  assert.deepEqual((await keysFx()).map((stage) => Boolean(stage.bypass)), [true, true, false]);
  await refused([machine('movement', { parts: { chorus: true, phaser: true } })], /one of its parts at a time/);
  await refused([machine('movement', { amount: 40 })], /no amount/);
  await refused([machine('movement', { knobs: { grit: 1 } })], /amount, speed, depth/);
  await refused([machine('movement', { parts: { chorus: 50 } })], /true or false/);
  await undo(4);
});

test('turning a knob that moves nothing that is on switches that part on, in its place in the chain', async () => {
  await edit(machine('synth'));
  assert.deepEqual((await keysFx()).map((stage) => stage.fx), ['paw:filter', 'paw:reverb']);
  await edit(machine('synth', { knobs: { drive: 80 } }));
  assert.deepEqual((await keysFx()).map((stage) => stage.fx), ['paw:filter', 'paw:drive', 'paw:reverb']);
  assert.equal((await keysFx())[1].params.drive_db, 17.6);
  await edit(machine('synth', { parts: { drive: false } }));
  assert.equal((await keysFx())[1].bypass, true);
  await undo(3);
});

test('Level trims the last tool that plays and never the fader', async () => {
  const gain = (await song()).tracks.Keys.gain_db;
  await edit(machine('keys'));
  const before_ = await measured();
  await edit(machine('keys', { knobs: { level: -6 } }));
  assert.deepEqual((await keysFx()).map((stage) => stage.out_db), [undefined, undefined, -6]);
  const after_ = await measured();
  assert.ok(Math.abs(before_.integrated_lufs - after_.integrated_lufs - 6) <= 0.3, `${before_.integrated_lufs} -> ${after_.integrated_lufs} LUFS`);
  await edit(machine('keys', { parts: { reverb: false } }));
  assert.deepEqual((await keysFx()).map((stage) => stage.out_db), [undefined, -6, undefined]);
  await edit(machine('keys', { knobs: { level: 0 } }));
  assert.ok((await keysFx()).every((stage) => stage.out_db === undefined));
  assert.equal((await song()).tracks.Keys.gain_db, gain);
  await undo(4);
});

test('a part taken out by hand stays out until it is switched on again', async () => {
  await edit(machine('keys'));
  const reverb = (await song()).tracks.Keys.machines[0].tools.reverb;
  await edit({ op: 'remove', target: 'track:Keys', tool: reverb });
  await edit(machine('keys', { character: 'soft' }));
  await edit(machine('keys', { knobs: { space: 80 } }));
  assert.ok((await keysFx()).every((stage) => stage.fx !== 'paw:reverb'));
  await edit(machine('keys', { parts: { reverb: true } }));
  assert.equal((await keysFx()).at(-1).fx, 'paw:reverb');
  await undo(5);
});

test('every starting point with every part on is accepted on a track, a return and the master, and leaves no trace', async () => {
  const table = JSON.parse(await readFile(join(pluginRoot, 'miniapp', 'client', 'machines.json'), 'utf8'));
  const channels = async () => { const held = await song(); return [held.tracks.Keys, held.returns.room, held.master]; };
  const plain = await channels();
  for (const [name, definition] of Object.entries(table)) {
    if (!definition.knobs) continue;
    for (const character of Object.keys(definition.characters)) {
      for (const target of definition.only ? [definition.only] : ['track:Keys', 'return:room', 'master']) {
        const all = Object.fromEntries(definition.parts.map((part) => [part.id, true]));
        const turned = Object.fromEntries(definition.knobs.map((knob) => [knob.id, knob.max ?? 100]));
        await edit({ op: 'machine', target, machine: name, character, knobs: turned, ...(definition.one_of ? {} : { parts: all }) });
        await edit({ op: 'machine', target, machine: name, remove: true });
        await undo(2);
      }
    }
  }
  assert.deepEqual(await channels(), plain);
});

test('the song says what each track does, from its name first and then its instrument', async () => {
  const { data } = await get(studio.base, '/api/song?id=demo&fresh=1');
  assert.deepEqual(data.jobs, { Keys: 'keys', Bass: 'bass', Thing: 'drums' });
});

test('Master goes on the master only and its knobs steer the limiter', async () => {
  await refused([{ op: 'machine', target: 'track:Keys', machine: 'master' }], /master only/);
  await edit({ op: 'machine', target: 'master', machine: 'master' });
  const limiter = async () => (await song()).master.fx.find((stage) => stage.fx === 'paw:limit');
  assert.deepEqual([(await limiter()).params.target_lufs, (await limiter()).params.ceiling_db, (await limiter()).auto_level], [-14, -1, undefined]);
  await edit({ op: 'machine', target: 'master', machine: 'master', character: 'punch', knobs: { loudness: -11, ceiling: -2 } });
  assert.deepEqual([(await limiter()).params.target_lufs, (await limiter()).params.ceiling_db, (await limiter()).params.character], [-11, -2, 'punch']);
  assert.deepEqual((await song()).master.fx.map((stage) => stage.fx), ['paw:eq', 'paw:low', 'paw:width', 'paw:clip', 'paw:limit']);
  await undo(2);
});

test('the shelf has one entry per id, and the machines without tools say how their job is done', async () => {
  const table = JSON.parse(await readFile(join(pluginRoot, 'miniapp', 'client', 'names.json'), 'utf8')).entries;
  assert.equal(new Set(table.map((entry) => entry.id)).size, table.length);
  for (const [name, how] of [['Ducking', /op:'duck'/], ['Repair', /get\.clip\.problems/]]) {
    const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action: 'shelf.add', args: { id: 'demo', entry: name, target: 'track:Keys' } } });
    assert.equal(reply.result.isError, true);
    assert.match(text(reply), how);
  }
});

test('on a return a machine plays the effect alone', async () => {
  await edit({ op: 'machine', target: 'return:room', machine: 'space', character: 'echo' });
  const room = (await song()).returns.room;
  const added = room.chain.filter((stage) => Object.values(room.machines[0].tools).includes(stage.id));
  assert.deepEqual(added.map((stage) => [stage.fx, stage.params.dry, stage.auto_level]), [['paw:reverb', 0, false], ['paw:delay', 0, false]]);
  await undo(1);
});
