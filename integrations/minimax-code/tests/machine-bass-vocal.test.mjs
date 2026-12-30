// The Bass and Vocal machines on made-up takes, through the real Studio, sound core and renders.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
let temp, dir, studio, mcp;

// A plucked bass line peaking at -8 dBFS, and a sung-like tone with breaths and hiss between phrases.
const RECORD = String.raw`
import sys
from pathlib import Path
import numpy as np, soundfile as sf
root = Path(sys.argv[1]); sys.path.insert(0, sys.argv[2])
import project
rate = 48000
rng = np.random.default_rng(11)
bass = np.zeros(rate * 4)
for n, hz in enumerate((41.2, 55.0, 61.7, 49.0, 41.2, 73.4, 55.0, 49.0)):
    period = int(rate / hz)
    line = rng.uniform(-1, 1, period)
    note = np.empty(rate // 2)
    for i in range(len(note)):
        note[i] = line[i % period]
        line[i % period] = 0.499 * (line[i % period] + line[(i + 1) % period])
    bass[n * rate // 2 : (n + 1) * rate // 2] = note * np.linspace(1, 0.6, len(note))
bass *= 10 ** (-8 / 20) / np.abs(bass).max()
t = np.arange(rate * 4) / rate
sung = sum(np.sin(2 * np.pi * 180 * k * t + 0.3 * k * np.sin(2 * np.pi * 5 * t)) / k for k in range(1, 30))
voice = sung * (np.sin(2 * np.pi * 0.75 * t) > -0.3) * (0.6 + 0.4 * np.sin(2 * np.pi * 1.3 * t) ** 2)
hiss = np.diff(rng.standard_normal(len(t) + 1))
voice += hiss * ((t % 1.0) < 0.12) * 0.35
voice *= 10 ** (-8 / 20) / np.abs(voice).max()
(root / "audio").mkdir(exist_ok=True)
for name, take in (("Bass", bass), ("Vocal", voice)):
    sf.write(root / "audio" / (name + ".wav"), np.stack([take, take], 1), rate, subtype="FLOAT")
    project.add_track(root, track_id=name, kind="stem", source="audio/" + name + ".wav")
`;

// How far one render of the Bass track is from another at the same loudness, under the signal.
const HEARD = String.raw`
import sys
from pathlib import Path
import numpy as np
sys.path.insert(0, sys.argv[2])
import daw
x = np.asarray(daw.render_song(Path(sys.argv[1]), tag="heard", encode_flac=False, measure_loudness=False, tracks_only=True)["stems"]["Bass"], float)
np.save(sys.argv[3], x)
if len(sys.argv) > 4:
    before = np.load(sys.argv[4])
    x *= np.sqrt(np.sum(before ** 2) / np.sum(x ** 2))
    print(10 * np.log10(np.sum((before - x) ** 2) / np.sum(before ** 2) + 1e-30))
`;

const text = (reply) => reply.result.content[0].text;
async function ok(action, args = {}) {
  const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id: 'demo', ...args } } });
  assert.equal(reply.result.isError, false, action + ': ' + text(reply));
  return JSON.parse(text(reply));
}
const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const edit = async (...ops) => ok('tools.edit', { base: (await ok('get.tools')).base, ops });
const on = (machine, track) => (more = {}) => ({ op: 'machine', target: 'track:' + track, machine, ...more });
const bass = on('bass', 'Bass');
const vocal = on('vocal', 'Vocal');
const fx = async (track) => (await song()).tracks[track].fx ?? [];
const playing = async (track) => (await fx(track)).filter((stage) => !stage.bypass);
const part = async (kind, track) => (await fx(track)).find((stage) => stage.fx === kind);
const level = async (track) => (await ok('get.tools.measure', { target: 'track:' + track, compare: 'none' })).after.level;
const table = JSON.parse(await readFile(join(repoRoot, 'integrations/minimax-code/miniapp/client/machines.json'), 'utf8'));

before(async () => {
  temp = await tempDir('paw-bass-vocal-');
  dir = join(temp, 'song');
  await makeSong({ python, root: dir, name: 'Paper Lantern', bars: 2, tracks: [] });
  execFileSync(python, ['-B', '-c', RECORD, dir, join(repoRoot, 'Tools')], { encoding: 'utf8', timeout: 60000 });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python });
  mcp = startMcp({ mcpData: studio.dataDir });
});

after(async () => {
  mcp?.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('both machines have twelve starting points in four groups, and start as the builder chose', async () => {
  for (const [name, start, groups] of [['bass', 'forward-fingers', ['Finger', 'Clean', 'Driven', 'Sub']], ['vocal', 'clear-and-close', ['Natural', 'Pop', 'Warm', 'Telephone and effects']]]) {
    assert.equal(table[name].character, start);
    const entries = Object.values(table[name].characters);
    assert.ok(entries.every((entry) => entry.line && entry.group));
    assert.deepEqual(groups.map((group) => entries.filter((entry) => entry.group === group).length), [3, 3, 3, 3]);
  }
  await edit(bass());
  assert.deepEqual((await fx('Bass')).map((stage) => stage.fx), ['paw:gate', 'paw:comp', 'paw:trim', 'paw:bassamp', 'paw:trim', 'paw:low', 'paw:eq']);
  assert.equal((await part('paw:gate', 'Bass')).params.open_db, -60);
  await edit(vocal());
  assert.deepEqual((await fx('Vocal')).map((stage) => stage.fx), ['paw:breath', 'paw:deess', 'paw:eq', 'paw:comp', 'paw:reverb']);
  await ok('undo');
  await ok('undo');
});

test('the Driven starting points keep the amp off the lows, and the others do not', async () => {
  await edit(bass({ character: 'warm-valve-drive' }));
  assert.deepEqual((await part('paw:bassamp', 'Bass')).ranges, [{ id: 'over', lo_hz: 200 }]);
  const lows = async () => (await part('paw:eq', 'Bass')).params.bands.find((band) => band.id === 'lows').db;
  assert.equal(await lows(), 0);
  const low = async () => {
    const played = (await level('Bass'));
    return played.integrated_lufs;
  };
  await low();
  await edit(bass({ knobs: { lows: 0 } }));
  assert.equal(await lows(), -15);
  await edit(bass({ character: 'forward-fingers' }));
  assert.equal((await part('paw:bassamp', 'Bass')).ranges, undefined);
  for (let n = 0; n < 3; n += 1) await ok('undo');
});

test('Drive on Rock grind, whose amp is nearly full, is still heard both ways', async () => {
  const render = (file, against) => execFileSync(python, ['-B', '-c', HEARD, dir, join(repoRoot, 'Tools'), join(temp, file), ...(against ? [join(temp, against)] : [])], { encoding: 'utf8', timeout: 120000 }).trim();
  await edit(bass({ character: 'rock-grind' }));
  render('middle.npy');
  for (const at of [0, 100]) {
    await edit(bass({ knobs: { drive: at } }));
    const difference = Number(render('turned.npy', 'middle.npy').split('\n').pop());
    assert.ok(difference > -20, at + ': ' + difference);
    await ok('undo');
  }
  await ok('undo');
});

for (const [name, machine, track, knobs] of [['bass', bass, 'Bass', ['lowend', 'drive', 'punch']], ['vocal', vocal, 'Vocal', ['smooth', 'presence', 'space']]]) {
  test(`${name}: every starting point is heard at the same loudness, and every front knob changes it`, async () => {
    const plain = (await level(track)).integrated_lufs;
    await edit(machine());
    const heard = {};
    for (const character of Object.keys(table[name].characters)) {
      if (character !== (await song()).tracks[track].machines[0].character) await ok('tools.edit', { base: (await ok('get.tools')).base, ops: [machine({ character })], browse: 'list' });
      heard[character] = Math.round(((await level(track)).integrated_lufs - plain) * 100) / 100;
      const before = JSON.stringify(await playing(track));
      for (const knob of [...knobs, ...(name === 'bass' && table.bass.characters[character].group === 'Driven' ? ['lows'] : [])]) {
        for (const at of [0, 100]) {
          await edit(machine({ knobs: { [knob]: at } }));
          assert.notEqual(JSON.stringify(await playing(track)), before, `${character}: ${knob} at ${at}`);
          await ok('undo');
        }
      }
    }
    assert.ok(Object.values(heard).every((difference) => Math.abs(difference) <= 1), JSON.stringify(heard));
  });
}
