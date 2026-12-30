// One table of names: searching it, and adding from it by name, through the same routes Studio's shelf uses.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
let temp, dir, studio, mcp;

const text = (reply) => reply.result.content[0].text;
const raw = (action, args = {}) => mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id: 'demo', ...args } } });
async function ok(action, args) {
  const reply = await raw(action, args);
  assert.equal(reply.result.isError, false, action + ': ' + text(reply));
  return JSON.parse(text(reply));
}
async function refused(action, args, pattern) {
  const reply = await raw(action, args);
  assert.equal(reply.result.isError, true, action + ' was accepted: ' + text(reply).slice(0, 300));
  assert.match(text(reply), pattern);
}
const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const first = async (q) => (await ok('get.shelf', { q })).entries[0];

before(async () => {
  temp = await tempDir('paw-shelf-');
  dir = join(temp, 'song');
  const sounds = join(temp, 'sounds');
  await mkdir(sounds, { recursive: true });
  await writeFile(join(sounds, 'Glass Marimba.sfz'), '<region> sample=none.wav\n', 'utf8');
  await makeSong({ python, root: dir, name: 'Paper Lantern', bars: 2, tracks: [{ id: 'Keys', notes: [{ beat: 0, dur: 1, pitch: 60, vel: 90 }] }] });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python, plugins: [sounds] });
  mcp = startMcp({ mcpData: studio.dataDir });
});

after(async () => {
  mcp?.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('a sound is found by what producers call it, with where it lives', async () => {
  assert.deepEqual([(await first('phaser')).name, (await first('phaser')).where], ['Phaser', 'Shelf › Effects › Modulation']);
  for (const [word, name] of [['sidechain', 'Duck tracks'], ['bounce', 'Export audio'], ['autotune', 'Pitch correction'], ['denoise', 'Remove noise'], ['vinyl', 'Vinyl'], ['digital vibrance', 'Vibrance']]) {
    assert.equal((await first(word)).name, name, word);
  }
});

test('a tool or instrument comes before its variants, and a variant typed by its own name comes first', async () => {
  for (const [word, name] of [['attack', 'Attack and sustain'], ['warm', 'Saturation'], ['boost', 'Low end'], ['chorus', 'Chorus'], ['echo', 'Delay'], ['ringing', 'Ringing guitar'], ['clean', 'Repair']]) {
    assert.equal((await first(word)).name, name, word);
    const listed = (await ok('get.shelf', { q: word })).entries.map((entry) => Boolean(entry.of));
    assert.deepEqual(listed, [...listed].sort(), word);
  }
  for (const [words, name] of [['punch late grab', 'Compressor, punch late grab'], ['strummed guitar', 'Strummed guitar'], ['slap echo', 'Space: Slap echo'], ['wide lead guitar', 'Guitar: Lead Wide'], ['bright and open', 'Master: Bright and open']]) {
    assert.equal((await first(words)).name, name, words);
  }
});

// Studio's desktop window maps each id to a place of its own, so an id is never renamed or dropped.
test('the ids the window knows stay, and a search returns as many as the shelf shows', async () => {
  const listed = (await ok('get.shelf')).entries.map((entry) => entry.id);
  for (const id of ['vibrance', 'phaser', 'flanger', 'telephone', 'vinyl', 'piano', 'export-audio', 'export-project', 'render-preview', 'recover-stems', 'generate', 'new-track', 'versions', 'snapshot', 'undo', 'duck', 'balance', 'noise', 'hum', 'clicks', 'declip', 'tune', 'automate', 'master', 'reference', 'quantize', 'learn', 'follow', 'plugin-folders', 'settings', 'many-files']) {
    assert.ok(listed.includes(id), id);
  }
  assert.ok((await ok('get.shelf', { q: 'e' })).entries.length > 20);
});

test('a typed instrument name finds the instrument before its sounds, and a sound is found by its own name', async () => {
  const { entries } = await ok('get.shelf');
  const sounds = entries.filter((entry) => entry.choice);
  assert.ok(sounds.length > 30);
  for (const main of entries.filter((entry) => sounds.some((sound) => sound.of === entry.id))) {
    assert.equal((await first(main.name)).id, main.id, main.name);
  }
  for (const sound of sounds) assert.equal((await first(sound.name)).id, sound.id, sound.name);
});

test('effects are added by their own names, one Undo each', async () => {
  for (const [name, fx, key, value] of [['Phaser', 'paw:chorus', 'mode', 'phaser'], ['flanger', 'paw:chorus', 'mode', 'flanger'], ['Doubler', 'paw:chorus', 'mode', 'doubler'], ['Telephone', 'paw:media', 'kind', 'telephone'], ['Vinyl', 'paw:media', 'kind', 'record']]) {
    await ok('shelf.add', { entry: name, target: 'Keys' });
    const [stage] = (await song()).tracks.Keys.fx;
    assert.deepEqual([stage.fx, stage.params[key]], [fx, value], name);
    await ok('undo');
    assert.deepEqual((await song()).tracks.Keys.fx ?? [], []);
  }
  await ok('shelf.add', { entry: 'Vibrance', target: 'master', character: 'warm', amount: 30 });
  assert.deepEqual([(await song()).master.machines[0].character, (await song()).master.machines[0].amount], ['warm', 30]);
  await ok('undo');
  await refused('shelf.add', { entry: 'Limiter', target: 'Keys' }, /master only/);
  await refused('shelf.add', { entry: 'sidechain', target: 'Keys' }, /not something to add.*Who lowers whom/);
  await refused('shelf.add', { entry: 'wobbulator', target: 'Keys' }, /Nothing on the shelf/);
});

test('every tool that is ready is on the shelf, and String Detail on a MIDI track follows its notes', async () => {
  const described = JSON.parse(await readFile(join(repoRoot, 'engine', 'tools.json'), 'utf8')).tools;
  const listed = new Set((await ok('get.shelf')).entries.map((entry) => entry.add?.tool));
  assert.deepEqual(described.filter((tool) => tool.status === 'ready' && !listed.has(tool.kind)).map((tool) => tool.kind), []);
  await ok('shelf.add', { entry: 'String Detail', target: 'Keys' });
  assert.equal((await song()).tracks.Keys.fx[0].notes_from, 'Keys');
  await ok('undo');
});

test('a player finds the amps by the words they type', async () => {
  for (const word of ['amp', 'combo', 'stack', 'overdriven', 'crunch', 'high gain', 'clean amp', 'guitar amp']) assert.equal((await first(word)).name, 'Guitar amp', word);
  assert.equal((await first('bass amp')).name, 'Bass amp');
});

test('an instrument goes on the named track, or on a new one', async () => {
  await ok('shelf.add', { entry: 'Pad', target: 'Keys' });
  assert.equal((await song()).tracks.Keys.engine.name, 'pad');
  const made = await ok('shelf.add', { entry: 'Drum kit' });
  assert.equal(made.target, 'track:Drum kit');
  assert.equal((await song()).tracks['Drum kit'].engine.name, 'kit');
  assert.equal((await ok('shelf.add', { entry: 'Drum kit' })).target, 'track:Drum kit 2');
  for (let i = 0; i < 3; i += 1) await ok('undo');
});

test('a trusted SFZ file is on the shelf and plays on a new track; a bank that is missing says how to get it', async () => {
  const own = (await ok('get.shelf', { q: 'Glass Marimba' })).entries[0];
  assert.equal(own.group, 'Your SFZ files');
  await ok('shelf.add', { entry: own.id });
  assert.equal((await song()).tracks['Glass Marimba'].engine.type, 'sfz');
  await ok('undo');
  const piano = await first('piano');
  if (piano.installed) {
    await ok('shelf.add', { entry: piano.id });
    assert.equal((await song()).tracks[piano.name].engine.bank, 'piano');
    await ok('undo');
  } else {
    await refused('shelf.add', { entry: piano.id }, /not installed.*setup\.cmd/);
  }
});
