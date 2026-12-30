// The Guitar machine on a made-up recording, through the real Studio, the real sound core and real renders.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
let temp, dir, studio, mcp;

// Plucked strings, one take peaking at -8 dBFS and the same take 12 dB quieter.
const RECORD = String.raw`
import sys
from pathlib import Path
import numpy as np, soundfile as sf
root = Path(sys.argv[1]); sys.path.insert(0, sys.argv[2])
import project
rate = 48000
rng = np.random.default_rng(7)
take = np.zeros(rate * 4)
for n, hz in enumerate((82.4, 123.5, 164.8, 196.0, 246.9, 329.6, 196.0, 123.5)):
    period = int(rate / hz)
    line = rng.uniform(-1, 1, period)
    note = np.empty(rate // 2)
    for i in range(len(note)):
        note[i] = line[i % period]
        line[i % period] = 0.498 * (line[i % period] + line[(i + 1) % period])
    take[n * rate // 2 : (n + 1) * rate // 2] = note * np.linspace(1, 0.6, len(note))
take *= 10 ** (-8 / 20) / np.abs(take).max()
(root / "audio").mkdir(exist_ok=True)
for name, gain in (("Guitar", 0), ("Quiet", -12)):
    sf.write(root / "audio" / (name + ".wav"), np.stack([take, take], 1) * 10 ** (gain / 20), rate, subtype="FLOAT")
    project.add_track(root, track_id=name, kind="stem", source="audio/" + name + ".wav")
`;

const text = (reply) => reply.result.content[0].text;
async function ok(action, args = {}) {
  const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id: 'demo', ...args } } });
  assert.equal(reply.result.isError, false, action + ': ' + text(reply));
  return JSON.parse(text(reply));
}
const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const edit = async (...ops) => ok('tools.edit', { base: (await ok('get.tools')).base, ops });
const guitar = (more = {}, track = 'Guitar') => ({ op: 'machine', target: 'track:' + track, machine: 'guitar', ...more });
const fx = async (track = 'Guitar') => (await song()).tracks[track].fx ?? [];
const part = async (kind, track) => (await fx(track)).find((stage) => stage.fx === kind);
const level = async (track = 'Guitar') => (await ok('get.tools.measure', { target: 'track:' + track, compare: 'none' })).after.level;
const table = JSON.parse(await readFile(join(repoRoot, 'integrations/minimax-code/miniapp/client/machines.json'), 'utf8')).guitar;

before(async () => {
  temp = await tempDir('paw-guitar-');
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

test('a new Guitar machine is Crunch Dry, and the list has Clean, Crunch, Lead and Ambient, each Dry, Roomy and Wide', async () => {
  await edit(guitar());
  const [record] = (await song()).tracks.Guitar.machines;
  assert.equal(record.character, 'crunch-dry');
  assert.deepEqual((await fx()).map((stage) => stage.fx), ['paw:gate', 'paw:amp', 'paw:reverb']);
  assert.equal((await part('paw:amp')).params.voice, 'crunch mid');
  const names = Object.values(table.characters).map((entry) => entry.name);
  assert.deepEqual(names.sort(), ['Clean', 'Crunch', 'Lead', 'Ambient'].flatMap((group) => ['Dry', 'Roomy', 'Wide'].map((word) => group + ' ' + word)).sort());
  assert.ok(Object.values(table.characters).every((entry) => entry.line && entry.group));
  await ok('undo');
});

test('the gate has no Auto level, and its thresholds follow how loud the recording is', async () => {
  await edit(guitar());
  await edit(guitar({}, 'Quiet'));
  const [loud, quiet] = [await part('paw:gate'), await part('paw:gate', 'Quiet')];
  assert.equal('auto_level' in loud, false);
  assert.equal(loud.params.open_db, -42);
  assert.equal(quiet.params.open_db, -54);
  assert.equal(quiet.params.close_db, loud.params.close_db - 12);
  await edit(guitar({ character: 'ambient-roomy' }, 'Quiet'));
  assert.equal((await part('paw:gate', 'Quiet')).params.open_db, -72);
  await ok('undo');
  await ok('undo');
  await ok('undo');
});

test('a gate kept in his own setting follows the recording it is put on', async () => {
  await edit(guitar());
  await ok('tools.settings.save', { target: 'track:Guitar', machine: 'guitar', name: 'Loud take' });
  await edit({ op: 'use', target: 'track:Quiet', setting: 'Loud take' });
  assert.equal((await part('paw:gate', 'Quiet')).params.open_db, -54);
  await ok('undo');
  await ok('undo');
});

test('Drive does something on Clean and Ambient: past the middle a pedal joins', async () => {
  for (const character of ['clean-dry', 'clean-roomy', 'clean-wide', 'ambient-dry', 'ambient-roomy', 'ambient-wide']) {
    await edit(guitar({ character }));
    assert.equal(await part('paw:drive'), undefined, character + ' has no pedal until Drive asks for it');
    const middle = await level();
    await edit(guitar({ knobs: { drive: 100 } }));
    const pedal = await part('paw:drive');
    assert.deepEqual([pedal.bypass, pedal.mix, pedal.params.drive_db], [undefined, 1, 18]);
    assert.deepEqual((await fx()).map((stage) => stage.fx).slice(0, 3), ['paw:gate', 'paw:drive', 'paw:amp']);
    const pushed = await level();
    assert.ok(middle.peak_to_average_db - pushed.peak_to_average_db > 1, `${character}: ${middle.peak_to_average_db} to ${pushed.peak_to_average_db}`);
    await edit(guitar({ knobs: { drive: 50 } }));
    assert.equal((await part('paw:drive')).mix, 0);
    await ok('undo');
    await ok('undo');
    await ok('undo');
  }
});

test('Space moves the echo and the room together', async () => {
  await edit(guitar({ character: 'ambient-dry' }));
  const at = async () => [(await part('paw:delay')).params.amount_db, (await part('paw:reverb')).params.amount_db];
  const middle = await at();
  await edit(guitar({ knobs: { space: 100 } }));
  const up = await at();
  await edit(guitar({ knobs: { space: 0 } }));
  const down = await at();
  assert.ok(up[0] > middle[0] && up[1] > middle[1], JSON.stringify([middle, up]));
  assert.ok(down[0] < middle[0] - 10 && down[1] < middle[1] - 10, JSON.stringify([middle, down]));
  await ok('undo');
  await ok('undo');
  await ok('undo');
});

test('every starting point is heard at the same loudness', async () => {
  const plain = (await level()).integrated_lufs;
  await edit(guitar());
  const heard = {};
  for (const character of Object.keys(table.characters)) {
    if (character !== (await song()).tracks.Guitar.machines[0].character) await ok('tools.edit', { base: (await ok('get.tools')).base, ops: [guitar({ character })], browse: 'list' });
    heard[character] = Math.round(((await level()).integrated_lufs - plain) * 100) / 100;
  }
  assert.ok(Object.values(heard).every((difference) => Math.abs(difference) <= 0.5), JSON.stringify(heard));
});
