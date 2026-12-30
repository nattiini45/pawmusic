// The string instruments from the shelf, and every control of them by an agent call, read back from the
// song file. The sample banks are two made-up tones in a runtime of their own.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { readOpenStrings, switched } from '../miniapp/client/strings-choice.mjs';
import { api, browserPost, cleanup, findPython, get, makeSong, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
let temp, dir, studio, mcp, catalogue;
const home = process.env.PAWMUSIC_HOME;

const text = (reply) => reply.result.content[0].text;
const call = (name, args) => mcp.request('tools/call', { name, arguments: args });
async function tool(name, args) {
  const reply = await call(name, args);
  assert.equal(reply.result.isError, false, name + ': ' + text(reply));
  return JSON.parse(text(reply));
}
const action = (name, args = {}) => tool('studio_action', { action: name, args: { id: 'demo', ...args } });
const refused = async (name, args, pattern) => {
  const reply = await call(name, args);
  assert.equal(reply.result.isError, true, name + ' was accepted: ' + text(reply).slice(0, 300));
  assert.match(text(reply), pattern);
};
const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const engine = async (id) => (await song()).tracks[id].engine;
const set = (track, spec) => tool('studio_set_engine', { songId: 'demo', track, ...spec });
const undo = () => tool('studio_undo', { songId: 'demo' });

async function bank(root, folder, name, frequency, key) {
  const at = join(root, folder);
  await mkdir(at, { recursive: true });
  execFileSync(python, ['-B', '-c', 'import sys, numpy as np, soundfile as sf\nt = np.arange(48000) / 48000\nsf.write(sys.argv[1], 0.4 * np.sin(2 * np.pi * float(sys.argv[2]) * t) * np.exp(-2 * t), 48000, subtype="FLOAT")', join(at, 'tone.wav'), String(frequency)]);
  await writeFile(join(at, name), '<region> sample=tone.wav lokey=0 hikey=127 pitch_keycenter=' + key + '\n', 'utf8');
}

before(async () => {
  temp = await tempDir('paw-strings-');
  dir = join(temp, 'song');
  const runtime = join(temp, 'runtime');
  await bank(runtime, 'Electric/EGuitarFSBS-direct-test', 'test_bridge.sfz', 164.81, 52);
  await bank(runtime, 'Bass/FreePats-ElectricBass-YR', 'FingerBassYR_test.sfz', 55, 33);
  await bank(join(temp, 'sounds'), '.', 'My Strings.sfz', 220, 57);
  process.env.PAWMUSIC_HOME = runtime;
  const notes = [{ beat: 0, dur: 1, pitch: 40, vel: 100 }, { beat: 1, dur: 1, pitch: 45, vel: 90 }, { beat: 2, dur: 2, pitch: 47, vel: 90 }];
  await makeSong({ python, root: dir, name: 'Paper Lantern', bars: 2, tracks: [{ id: 'Keys', notes }, { id: 'Held', notes }] });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python, plugins: [join(temp, 'sounds')] });
  mcp = startMcp({ mcpData: studio.dataDir });
  catalogue = (await tool('studio_instruments', {})).strings;
});

after(async () => {
  if (home === undefined) delete process.env.PAWMUSIC_HOME;
  else process.env.PAWMUSIC_HOME = home;
  await mcp?.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

const SHELF = [
  ['Ringing guitar', { type: 'strings', name: 'recorded', preset: 'clean-arpeggio' }],
  ['Strummed guitar', { type: 'strings', name: 'recorded', preset: 'strumming' }],
  ['Ringing bass', { type: 'strings', name: 'recorded', preset: 'fingered-bass' }],
  ['Ringing picked bass', { type: 'strings', name: 'recorded', preset: 'picked-bass' }],
  ['Modelled guitar', { type: 'strings', name: 'modelled', preset: 'modelled-guitar' }],
  ['Palm-muted guitar', { type: 'strings', name: 'modelled', preset: 'tight-muted' }],
  ['Lead guitar', { type: 'strings', name: 'modelled', preset: 'sustained-lead' }],
  ['Modelled bass', { type: 'strings', name: 'modelled', preset: 'modelled-bass' }],
];

test('every starting point is on the shelf by name with a short line', async () => {
  const listed = (await get(studio.base, '/api/shelf')).data.entries.filter((entry) => entry.group === 'pawmusic strings');
  assert.deepEqual(listed.map((entry) => [entry.name, entry.engine]), SHELF);
  assert.deepEqual(listed.map((entry) => entry.engine.preset).filter(Boolean).sort(), catalogue.presets.map((entry) => entry.name).sort());
  for (const entry of listed) assert.ok(entry.line.length > 10 && entry.line.length <= 45, entry.name + ': ' + entry.line);
});

test('the string instruments go on a new track or a chosen one, one Undo each', async () => {
  for (const [name, spec] of SHELF) {
    const [first] = (await action('get.shelf', { q: name.toLowerCase() })).entries;
    assert.deepEqual([first.name, first.kind], [name, 'instrument']);
    // The made-up runtime has no picked bass bank.
    assert.equal(first.installed, name !== 'Ringing picked bass', name);
    if (!first.installed) continue;
    const made = await action('shelf.add', { entry: name });
    assert.equal(made.target, 'track:' + name);
    assert.deepEqual(await engine(name), spec);
    await undo();
    assert.equal((await song()).tracks[name], undefined);
    await action('shelf.add', { entry: name, target: 'Keys' });
    assert.deepEqual(await engine('Keys'), spec);
    await undo();
    assert.equal((await engine('Keys')).type, 'synth');
  }
});

test('the journal names the strings once', async () => {
  await set('Keys', { type: 'strings', preset: 'strumming' });
  const last = (await get(studio.base, '/api/journal?id=demo')).data.entries.at(-1);
  assert.equal(last.text, 'Set Keys instrument to recorded strings, strumming');
  await undo();
});

test('a typed word finds them', async () => {
  for (const [word, name] of [['ringing', 'Ringing guitar'], ['physical modelling', 'Modelled guitar'], ['five string', 'Modelled bass'], ['palm muted', 'Palm-muted guitar'], ['strummed', 'Strummed guitar'], ['chugs', 'Palm-muted guitar']]) {
    assert.equal((await action('get.shelf', { q: word })).entries[0].name, name, word);
  }
  const slides = (await action('get.shelf', { q: 'slides' })).entries.map((entry) => entry.name);
  for (const name of ['Modelled guitar', 'Lead guitar', 'Modelled bass']) assert.ok(slides.includes(name), name + ' answers to slides: ' + slides.join(', '));
});

test('choosing another starting point keeps nothing of the one before, in one Undo step', async () => {
  const before_ = { type: 'strings', name: 'recorded', preset: 'fingered-bass', bank: 'finger-bass', tuning: 'bass-drop-d', settings: { ring: 0.5, mute: 0.4 } };
  await set('Keys', before_);
  // Every other one: the starting point the track already has is the same choice, covered below.
  for (const [name, spec] of SHELF.filter(([name]) => name !== 'Ringing picked bass' && name !== 'Ringing bass')) {
    await action('shelf.add', { entry: name, target: 'Keys' });
    assert.deepEqual(await engine('Keys'), spec, name);
    await undo();
    assert.deepEqual(await engine('Keys'), before_, name);
  }
  await undo();
});

// A value the control does not start at, for any control the core describes.
function other(control) {
  if (control.scale === 'choice') return control.values[(control.default + 1) % control.values.length];
  if (control.scale === 'switch') return !control.default;
  const up = control.default + (control.max - control.default) / 2;
  return Number((Math.round((up === control.default ? control.min : up) / control.step) * control.step).toFixed(6));
}

test('choosing the strings a track already plays keeps everything and adds no Undo step', async () => {
  const kept = { type: 'strings', name: 'recorded', preset: 'strumming', bank: 'finger-bass', tuning: 'bass-drop-d', settings: { ring: 0.5 } };
  await set('Keys', kept);
  const journal = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries;
  const page = async (body) => {
    const reply = await browserPost(studio.port, '/api/track/engine', { id: 'demo', track: 'Keys', ...body });
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
  };
  const ways = {
    'an agent naming the instrument': () => set('Keys', { type: 'strings', name: 'recorded' }),
    'an agent naming the starting point': () => set('Keys', { type: 'strings', preset: 'strumming' }),
    'the shelf': () => action('shelf.add', { entry: 'Strummed guitar', target: 'Keys' }),
    'the Inspector': () => page({ type: 'strings', name: 'recorded', preset: 'strumming' }),
  };
  for (const [way, choose] of Object.entries(ways)) {
    await choose();
    assert.deepEqual(await engine('Keys'), kept, way);
    assert.equal((await journal()).at(-1).unchanged, true, way);
  }
  // A field that is sent replaces that one, and an empty one clears it.
  await set('Keys', { type: 'strings', name: 'recorded', settings: { mute: 0.4 } });
  assert.deepEqual(await engine('Keys'), { ...kept, settings: { mute: 0.4 } });
  await set('Keys', { type: 'strings', name: 'recorded', tuning: '', settings: {} });
  const { tuning, settings, ...rest } = kept;
  assert.deepEqual(await engine('Keys'), rest);
  // The other instrument and another starting point start fresh.
  await set('Keys', { type: 'strings', preset: 'clean-arpeggio' });
  assert.deepEqual(await engine('Keys'), { type: 'strings', name: 'recorded', preset: 'clean-arpeggio' });
  await set('Keys', { type: 'strings', name: 'modelled' });
  assert.deepEqual(await engine('Keys'), { type: 'strings', name: 'modelled' });
  for (let i = 0; i < 5; i += 1) await undo();
  assert.equal((await engine('Keys')).type, 'synth');
});

test('every setting of both instruments is saved, read back and undone', async () => {
  for (const instrument of ['modelled', 'recorded']) {
    const controls = catalogue.settings[instrument];
    assert.ok(controls.length >= 9, instrument);
    await set('Keys', { type: 'strings', name: instrument });
    for (const control of controls) {
      const value = other(control);
      await set('Keys', { type: 'strings', name: instrument, settings: { [control.name]: value } });
      assert.deepEqual((await engine('Keys')).settings, { [control.name]: value }, instrument + ' ' + control.name);
      await undo();
      assert.equal((await engine('Keys')).settings, undefined, instrument + ' ' + control.name + ' undone');
    }
    await undo();
  }
});

test('starting point, bank, own SFZ, tuning and the instrument are saved and undone', async () => {
  const own = join(temp, 'sounds', 'My Strings.sfz');
  await set('Keys', { type: 'strings', preset: 'strumming' });
  assert.deepEqual(await engine('Keys'), { type: 'strings', name: 'recorded', preset: 'strumming' });
  for (const spec of [{ bank: 'finger-bass' }, { path: own }, { tuning: 'drop-d' }, { tuning: [38, 45, 50, 55, 59, 64] }]) {
    await set('Keys', { type: 'strings', name: 'recorded', preset: 'strumming', ...spec });
    assert.deepEqual(await engine('Keys'), { type: 'strings', name: 'recorded', preset: 'strumming', ...spec });
    await undo();
    assert.deepEqual(await engine('Keys'), { type: 'strings', name: 'recorded', preset: 'strumming' });
  }
  await refused('studio_set_engine', { songId: 'demo', track: 'Keys', type: 'strings', name: 'modelled', bank: 'finger-bass' }, /no sample bank/);
  await refused('studio_set_engine', { songId: 'demo', track: 'Keys', type: 'strings', name: 'recorded', bank: 'picked-bass' }, /not installed/);
  await undo();
});

test('switching between recorded and modelled keeps the tuning and only settings the other has', async () => {
  const cases = [
    { type: 'strings', name: 'recorded', preset: 'fingered-bass', settings: { ring: 0.5 } },
    { type: 'strings', name: 'modelled', preset: 'modelled-bass' },
    { type: 'strings', name: 'modelled', preset: 'sustained-lead', settings: { hardness: 0.9, ring: 0.4 } },
    { type: 'strings', name: 'modelled', tuning: 'bass5', settings: { style: 'fingers' } },
    { type: 'strings', name: 'recorded', bank: 'finger-bass' },
    { type: 'strings', name: 'recorded', preset: 'clean-arpeggio', tuning: 'drop-d' },
  ];
  for (const from of cases) {
    const to = switched(from, from.name === 'recorded' ? 'modelled' : 'recorded', catalogue);
    await set('Keys', to);
    const saved = await engine('Keys');
    assert.deepEqual(saved, to, JSON.stringify(from));
    await undo();
  }
  // A starting point belongs to one instrument: its settings go across written out.
  assert.deepEqual(switched(cases[0], 'modelled', catalogue), { type: 'strings', name: 'modelled', tuning: 'bass', settings: { ring: 0.5, touch: 0.95, strum_ms: 8 } });
  // modelled-bass sets controls only the model has, so what it shares is written out, and the bass keeps a bass bank.
  assert.deepEqual(switched(cases[1], 'recorded', catalogue), { type: 'strings', name: 'recorded', bank: 'finger-bass', settings: { ring: 0.2 } });
});

test('an SFZ of one\'s own that sounds like a bass keeps the bass tuning on the modelled strings', async () => {
  const own = join(temp, 'sounds', 'My Low.sfz');
  await writeFile(own, '<region> sample=tone.wav lokey=0 hikey=127 pitch_keycenter=33\n', 'utf8');
  await set('Keys', { type: 'strings', name: 'recorded', path: own });
  const print = (await api(studio.base, '/api/track/print?id=demo&track=Keys')).data;
  assert.equal(print.implied, 'bass', JSON.stringify(print));
  assert.equal(print.path, own);
  const from = await engine('Keys');
  assert.deepEqual(switched(from, 'modelled', catalogue, print.implied), { type: 'strings', name: 'modelled', tuning: 'bass' });
  await undo();
});

test('open strings are read as notes or numbers', () => {
  assert.deepEqual(readOpenStrings('D2 A2, D3 g3 Bb3 E4'), [38, 45, 50, 55, 58, 64]);
  assert.deepEqual(readOpenStrings('28 33 38 43'), [28, 33, 38, 43]);
  assert.equal(readOpenStrings('E2 H2'), null);
  assert.equal(readOpenStrings('   '), null);
});

test('a locked track keeps its instrument, and a stale write is refused', async () => {
  await action('shelf.add', { entry: 'Modelled guitar', target: 'Held' });
  await post(studio.base, '/api/track/lock', { id: 'demo', track: 'Held', locked: true });
  await refused('studio_set_engine', { songId: 'demo', track: 'Held', type: 'strings', name: 'modelled', settings: { mute: 1 } }, /lock/i);
  await refused('studio_action', { action: 'shelf.add', args: { id: 'demo', entry: 'Ringing bass', target: 'Held' } }, /lock/i);
  assert.deepEqual(await engine('Held'), { type: 'strings', name: 'modelled', preset: 'modelled-guitar' });
  // Studio's own page names the revision it loaded, and another writer has changed the instrument since.
  const first = await browserPost(studio.port, '/api/track/engine', { id: 'demo', track: 'Keys', type: 'strings', name: 'modelled' });
  assert.match(first.data.revision, /^[0-9a-f]{16}$/, JSON.stringify(first.data));
  await set('Keys', { type: 'strings', name: 'modelled', settings: { mute: 0.5 } });
  const stale = await browserPost(studio.port, '/api/track/engine', { id: 'demo', track: 'Keys', type: 'strings', name: 'modelled', expect_revision: first.data.revision });
  assert.equal(stale.status, 409, JSON.stringify(stale.data));
  assert.deepEqual((await engine('Keys')).settings, { mute: 0.5 });
});

async function render() {
  const started = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio' });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  for (let i = 0; i < 600; i += 1) {
    const job = (await get(studio.base, '/api/jobs?jobId=' + started.data.job.id)).data;
    const status = job.job?.status ?? job.jobs?.find((item) => item.id === started.data.job.id)?.status;
    if (status === 'done') return;
    assert.notEqual(status, 'failed', JSON.stringify(job));
    await sleep(200);
  }
  assert.fail('the render did not finish');
}

test('the print of the settings saved now is told apart from the one that was rendered', async () => {
  await action('shelf.add', { entry: 'Ringing guitar', target: 'Keys' });
  const print = async () => (await api(studio.base, '/api/track/print?id=demo&track=Keys')).data;
  const rendered = async () => (await get(studio.base, '/api/raw?id=demo&tag=studio&fresh=1')).data.tracks.Keys.raw;
  for (const loop of [false, true]) {
    if (loop) await post(studio.base, '/api/song/loop', { id: 'demo', loop: { enabled: true, start_bar: 0, end_bar: 2, tail_wrap_s: 2 } });
    await render();
    const first = await print();
    assert.equal(first.file, await rendered(), 'loop ' + loop);
    assert.equal(first.notes, 3);
    await set('Keys', { type: 'strings', name: 'recorded', preset: 'clean-arpeggio', settings: { mute: 0.5 } });
    assert.notEqual((await print()).file, await rendered(), 'after a change');
    await undo();
    assert.equal((await print()).file, await rendered(), 'after Undo');
  }
});

test('a sound bank that is missing is said before anything is added', async () => {
  const bare = await tempDir('paw-strings-bare-');
  const kept = process.env.PAWMUSIC_HOME;
  let other_;
  try {
    process.env.PAWMUSIC_HOME = join(bare, 'runtime');
    other_ = await startStudio({ dataDir: join(bare, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python });
    const listed = (await get(other_.base, '/api/shelf')).data.entries.filter((entry) => entry.group === 'pawmusic strings');
    assert.deepEqual(listed.map((entry) => [entry.name, entry.installed]), SHELF.map(([name, spec]) => [name, spec.name === 'modelled']));
    assert.match(listed[0].how, /setup\.cmd.*modelled strings need no sound bank/);
    const before_ = await readFile(join(dir, 'song.json'), 'utf8');
    const reply = await post(other_.base, '/api/shelf/add', { id: 'demo', entry: 'Ringing guitar' });
    assert.equal(reply.status, 409, JSON.stringify(reply.data));
    assert.equal(await readFile(join(dir, 'song.json'), 'utf8'), before_);
  } finally {
    process.env.PAWMUSIC_HOME = kept;
    await other_?.close();
    await cleanup(bare);
  }
});
