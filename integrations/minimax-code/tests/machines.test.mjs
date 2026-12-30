// Vibrance: one control over four of the song's own tools, through the real Studio, the real sound core and real renders.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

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
const vibrance = (more = {}) => ({ op: 'machine', target: 'track:Keys', machine: 'vibrance', ...more });
const measured = async () => (await ok('get.tools.measure', { target: 'track:Keys', compare: 'none' })).after.level;
const PCM = `
import sys, json, hashlib
sys.path.insert(0, sys.argv[2])
import daw, numpy as np
result = daw.render_song(sys.argv[1], tag=sys.argv[3], use_cache=False, encode_flac=False, measure_loudness=False)
import soundfile as sf
audio, _rate = sf.read(result["master_wav"], dtype="float32", always_2d=True)
print(json.dumps(hashlib.sha256(audio.tobytes()).hexdigest()))
`;
const pcm = (tag) => JSON.parse(execFileSync(python, ['-B', '-c', PCM, dir, join(repoRoot, 'Tools'), tag], { encoding: 'utf8', timeout: 120000 }).trim().split('\n').at(-1));

before(async () => {
  temp = await tempDir('paw-machines-');
  dir = join(temp, 'song');
  const tracks = [
    { id: 'Keys', engine: { type: 'synth', name: 'pluck', preset: null, params: {} }, notes: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ beat: i, dur: 0.75, pitch: 55 + (i % 5) * 3, vel: 100 })) },
    { id: 'Bass', engine: { type: 'synth', name: 'sub_bass', preset: null, params: {} }, notes: [0, 2, 4, 6].map((beat) => ({ beat, dur: 1.5, pitch: 33, vel: 100 })) },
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

test('adding Vibrance puts four ordinary tools on the channel and records which belong together', async () => {
  await edit(vibrance());
  const keys = (await song()).tracks.Keys;
  assert.deepEqual(keys.fx.map((stage) => stage.fx), ['paw:drive', 'paw:eq', 'paw:transient', 'paw:width']);
  assert.equal(keys.machines.length, 1);
  assert.equal(keys.machines[0].amount, 70);
  assert.equal(keys.machines[0].character, 'punch');
  assert.deepEqual(Object.values(keys.machines[0].tools).sort(), keys.fx.map((stage) => stage.id).sort());
  assert.ok(keys.fx.every((stage) => stage.auto_level && !stage.bypass));
  const read = await ok('get.tools', { target: 'track:Keys' });
  assert.equal(read.channels['track:Keys'].machines[0].machine, 'vibrance');
  await ok('undo');
  assert.equal((await song()).tracks.Keys.machines, undefined);
  assert.deepEqual((await song()).tracks.Keys.fx ?? [], []);
});

test('at amount 0 not one sample of the song changes', async () => {
  const plain = pcm('plain');
  await edit(vibrance({ amount: 0 }));
  assert.ok((await song()).tracks.Keys.fx.every((stage) => stage.bypass));
  assert.equal(pcm('zero'), plain);
  await edit(vibrance({ amount: 60 }));
  assert.notEqual(pcm('sixty'), plain);
  await ok('undo');
  await ok('undo');
  assert.equal(pcm('after'), plain);
});

test('turned all the way up it changes the colour and not the loudness', async () => {
  const before_ = await measured();
  for (const character of ['shine', 'warm', 'punch']) {
    await edit(vibrance({ amount: 100, character }));
    const at = await measured();
    assert.ok(Math.abs(at.integrated_lufs - before_.integrated_lufs) <= 1, `${character}: ${before_.integrated_lufs} -> ${at.integrated_lufs} LUFS`);
    await ok('undo');
  }
});

test('turning it again moves the same tools, and a tool set by hand keeps what the control does not move', async () => {
  await edit(vibrance({ amount: 40 }));
  const first = (await song()).tracks.Keys;
  const width = first.machines[0].tools.width;
  await edit({ op: 'set', target: 'track:Keys', tool: width, params: { split_low_hz: 180 } });
  await edit(vibrance({ amount: 80, parts: { punch: 0 } }));
  const next = (await song()).tracks.Keys;
  assert.deepEqual(next.fx.map((stage) => stage.id), first.fx.map((stage) => stage.id));
  const stage = next.fx.find((item) => item.id === width);
  assert.equal(stage.params.split_low_hz, 180);
  assert.equal(stage.params.high_pct, 114.4);
  assert.equal(next.fx.find((item) => item.id === next.machines[0].tools.punch).bypass, true);
  await ok('undo');
  await ok('undo');
  await ok('undo');
});

test('another starting point changes the sound and leaves the big control and the parts where they are', async () => {
  await edit(vibrance({ amount: 40, parts: { width: 150 } }));
  for (const character of ['shine', 'warm', 'punch']) {
    await edit(vibrance({ character }));
    const [record] = (await song()).tracks.Keys.machines;
    assert.deepEqual([record.character, record.amount, record.parts.width, record.parts.punch], [character, 40, 150, 100]);
  }
  for (let step = 0; step < 4; step += 1) await ok('undo');
});

test('removing the machine or its tools leaves no trace of it', async () => {
  await edit({ op: 'add', target: 'track:Keys', tool: 'paw:delay' });
  const without = (await song()).tracks.Keys.fx;
  await edit(vibrance());
  await edit(vibrance({ remove: true }));
  assert.deepEqual((await song()).tracks.Keys.fx, without);
  assert.equal((await song()).tracks.Keys.machines, undefined);
  await edit(vibrance());
  const tools = Object.values((await song()).tracks.Keys.machines[0].tools);
  await edit(...tools.map((tool) => ({ op: 'remove', target: 'track:Keys', tool })));
  assert.equal((await song()).tracks.Keys.machines, undefined);
});

test('tools taken out on the Mixer take their machine with them', async () => {
  await edit(vibrance());
  await ok('track.fx', { track: 'Keys', fx: [], expect_revision: (await ok('get.song')).revision });
  assert.equal((await song()).tracks.Keys.machines, undefined);
  await ok('undo');
  assert.equal((await song()).tracks.Keys.machines.length, 1);
  await ok('undo');
});

test('a tool added after one of its tools was taken out is not taken over by it', async () => {
  for (const together of [false, true]) {
    const had = (await song()).tracks.Keys.fx ?? [];
    await edit(vibrance());
    const taken = (await song()).tracks.Keys.machines[0].tools.brilliance;
    const ops = [{ op: 'remove', target: 'track:Keys', tool: taken }, { op: 'add', target: 'track:Keys', tool: 'paw:eq' }];
    if (together) await edit(...ops);
    else for (const op of ops) await edit(op);
    const own = (await song()).tracks.Keys.fx.find((stage) => stage.fx === 'paw:eq');
    assert.ok(!Object.values((await song()).tracks.Keys.machines[0].tools).includes(own.id), own.id);
    await edit(vibrance({ amount: 20 }));
    assert.deepEqual((await song()).tracks.Keys.fx.find((stage) => stage.id === own.id), own);
    await edit(vibrance({ remove: true }));
    assert.deepEqual((await song()).tracks.Keys.fx, [...had, own]);
    for (let step = 0; step < (together ? 4 : 5); step += 1) await ok('undo');
  }
});

test('changing the level of a return keeps its machine', async () => {
  await edit({ op: 'machine', target: 'return:room', machine: 'vibrance' });
  const room = (await song()).returns.room;
  await ok('song.returns', { returns: { room: { chain: room.chain, gain_db: -9 } }, expect_revision: (await ok('get.song')).revision });
  const moved = (await song()).returns.room;
  assert.equal(moved.gain_db, -9);
  assert.deepEqual(moved.machines, room.machines);
  await ok('song.returns', { returns: { room: { chain: 'builtin:room', gain_db: -9 } }, expect_revision: (await ok('get.song')).revision });
  assert.equal((await song()).returns.room.machines, undefined);
  for (let step = 0; step < 3; step += 1) await ok('undo');
});

test('a song with Vibrance on a track, a return and the master opens without a notice', async () => {
  await edit(vibrance(), { op: 'machine', target: 'return:room', machine: 'vibrance' }, { op: 'machine', target: 'master', machine: 'vibrance' });
  const held = await song();
  assert.deepEqual([held.tracks.Keys, held.returns.room, held.master].map((channel) => channel.machines.length), [1, 1, 1]);
  const { status } = await ok('get.song');
  assert.deepEqual(status.notices.filter((row) => row.kind === 'unknown_content'), []);
  await ok('undo');
});

test('Vibrance on a song made before the current sound works as tools do now', async () => {
  const file = join(dir, 'song.json');
  const before = await readFile(file, 'utf8');
  const older = JSON.parse(before);
  delete older.sound;
  older.tracks.Bass.fx = [{ fx: 'paw:trim', id: 'held', params: { gain_db: -1 } }];
  await writeFile(file, JSON.stringify(older, null, 2) + '\n');
  const { newest_sound: newest } = (await ok('get.tools')).song;
  assert.ok(newest > 1);
  await edit(vibrance({ target: 'track:Bass' }));
  const held = await song();
  assert.equal(held.sound, undefined);
  assert.deepEqual(held.tracks.Bass.fx.map((stage) => stage.sound), [undefined, newest, newest, newest, newest]);
  await ok('undo');
  await writeFile(file, before);
});

test('the master and a return take it too, and a mistake names what would work', async () => {
  await edit({ op: 'machine', target: 'master', machine: 'vibrance', amount: 30 });
  assert.equal((await song()).master.machines[0].amount, 30);
  await edit({ op: 'machine', target: 'return:room', machine: 'vibrance' });
  assert.equal((await song()).returns.room.machines.length, 1);
  await refused([vibrance({ character: 'gold' })], /punch, shine, warm/);
  await refused([{ op: 'machine', target: 'track:Keys', machine: 'bass-station' }], /vibrance/);
});
