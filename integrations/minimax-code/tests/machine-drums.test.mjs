// The Drums machine on a made-up loop and on the built-in kit, through the real Studio, sound core and renders.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
let temp, dir, studio, mcp;

// Kick, snare and hat, peaking at -6 dBFS, and the same take 12 dB quieter and 12 dB louder.
const RECORD = String.raw`
import sys
from pathlib import Path
import numpy as np, soundfile as sf
root = Path(sys.argv[1]); sys.path.insert(0, sys.argv[2])
import project
rate = 48000
rng = np.random.default_rng(3)
take = np.zeros(rate * 4)
def put(at, sound):
    a = int(at * rate); take[a : a + len(sound)] += sound[: len(take) - a]
t = np.arange(rate // 3) / rate
for beat in range(16):
    at = beat * 0.25
    if beat % 4 in (0, 3):
        put(at, np.sin(2 * np.pi * (50 * t + 4 * (1 - np.exp(-t * 30)))) * np.exp(-t * 12))
    if beat % 4 == 2:
        put(at, rng.standard_normal(len(t)) * np.exp(-t * 22) * 0.45)
    put(at + 0.125, np.diff(rng.standard_normal(len(t) // 4 + 1)) * np.exp(-t[: len(t) // 4] * 60) * 0.12)
take *= 10 ** (-6 / 20) / np.abs(take).max()
(root / "audio").mkdir(exist_ok=True)
for name, gain in (("Drums", 0), ("Quiet", -12), ("Loud", 12)):
    sf.write(root / "audio" / (name + ".wav"), np.stack([take, take], 1) * 10 ** (gain / 20), rate, subtype="FLOAT")
    project.add_track(root, track_id=name, kind="stem", source="audio/" + name + ".wav")
`;

// How far the quiet track's output, raised by 24 dB, is from the loud one's, under the signal.
const NULL = String.raw`
import sys
from pathlib import Path
import numpy as np
sys.path.insert(0, sys.argv[2])
import daw
box = daw.render_song(Path(sys.argv[1]), tag="null", encode_flac=False, measure_loudness=False, tracks_only=True)["stems"]
loud, quiet = np.asarray(box["Loud"], float), np.asarray(box["Quiet"], float) * 10 ** (24 / 20)
print(10 * np.log10(np.sum((loud - quiet) ** 2) / np.sum(loud ** 2) + 1e-30))
`;

const text = (reply) => reply.result.content[0].text;
async function ok(action, args = {}) {
  const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id: 'demo', ...args } } });
  assert.equal(reply.result.isError, false, action + ': ' + text(reply));
  return JSON.parse(text(reply));
}
const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const edit = async (...ops) => ok('tools.edit', { base: (await ok('get.tools')).base, ops });
const drums = (more = {}, track = 'Drums') => ({ op: 'machine', target: 'track:' + track, machine: 'drums', ...more });
const fx = async (track = 'Drums') => (await song()).tracks[track].fx ?? [];
const all = async (kind, track) => (await fx(track)).filter((stage) => stage.fx === kind);
const part = async (kind, track) => (await all(kind, track))[0];
const level = async (track = 'Drums') => (await ok('get.tools.measure', { target: 'track:' + track, compare: 'none' })).after.level;
const table = JSON.parse(await readFile(join(repoRoot, 'integrations/minimax-code/miniapp/client/machines.json'), 'utf8')).drums;

before(async () => {
  temp = await tempDir('paw-drums-');
  dir = join(temp, 'song');
  const notes = Array.from({ length: 16 }, (_, i) => ({ beat: i / 2, dur: 0.4, pitch: [36, 42, 38, 42][i % 4], vel: 100 }));
  await makeSong({ python, root: dir, name: 'Paper Lantern', bars: 2, tracks: [{ id: 'Kit', engine: { type: 'synth', name: 'kit', preset: null, params: {} }, notes }] });
  execFileSync(python, ['-B', '-c', RECORD, dir, join(repoRoot, 'Tools')], { encoding: 'utf8', timeout: 60000 });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python });
  mcp = startMcp({ mcpData: studio.dataDir });
});

after(async () => {
  mcp?.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('a new Drums machine is Close and even, and the list has Punchy, Crushed, Natural and Lo-fi, three each', async () => {
  // Studio reads each tool's controls once: the level helpers must be among them before any machine is added.
  assert.ok((await ok('get.tools')).tools.some((tool) => tool.kind === 'paw:trim'), 'Studio knows the level helper before it is used');
  await edit(drums());
  const [record] = (await song()).tracks.Drums.machines;
  assert.equal(record.character, 'close-and-even');
  assert.deepEqual((await fx()).map((stage) => stage.fx), ['paw:transient', 'paw:comp', 'paw:reverb']);
  const entries = Object.values(table.characters);
  assert.ok(entries.every((entry) => entry.line && entry.group));
  assert.deepEqual(['Punchy', 'Crushed', 'Natural', 'Lo-fi'].map((group) => entries.filter((entry) => entry.group === group).length), [3, 3, 3, 3]);
  await ok('undo');
});

test('a level stage in front of the clipper, tape and lo-fi follows how loud the recording is, and gives it back', async () => {
  const at = async (track) => {
    await edit(drums({ character: 'clipped-and-dirty' }, track));
    assert.deepEqual((await fx(track)).map((stage) => stage.fx), ['paw:transient', 'paw:comp', 'paw:trim', 'paw:clip', 'paw:tape', 'paw:trim', 'paw:reverb']);
    const found = (await all('paw:trim', track)).map((stage) => stage.params.gain_db);
    await ok('undo');
    return found;
  };
  assert.deepEqual(await at('Drums'), [0, 0]);
  assert.deepEqual(await at('Quiet'), [12, -12]);
  assert.deepEqual(await at('Loud'), [-12, 12]);
});

test('the built-in kit is measured too, although it is no recording', async () => {
  await edit(drums({ character: 'clipped-and-dirty' }, 'Kit'));
  const [before, behind] = (await all('paw:trim', 'Kit')).map((stage) => stage.params.gain_db);
  assert.ok(before < -3, 'the built-in kit is louder than a -6 dBFS loop: ' + before);
  assert.equal(behind, -before);
  await ok('undo');
});

test('a loop 12 dB quieter and 12 dB louder sounds the same on every starting point with a fixed-level stage', async () => {
  const heard = {};
  for (const character of ['big-low-hits', 'clipped-and-dirty', 'old-cassette', 'dusty-record', 'small-radio']) {
    await edit(drums({ character }, 'Quiet'));
    await edit(drums({ character }, 'Loud'));
    heard[character] = Number(execFileSync(python, ['-B', '-c', NULL, dir, join(repoRoot, 'Tools')], { encoding: 'utf8', timeout: 120000 }).trim().split('\n').pop());
  }
  assert.ok(Object.values(heard).every((residual) => residual <= -30), JSON.stringify(heard));
});

test('the level stages are on when a fixed-level part is, and Level leaves them alone', async () => {
  await edit(drums());
  await edit(drums({ parts: { lofi: true } }));
  const on = async () => (await fx()).filter((stage) => !stage.bypass).map((stage) => stage.fx);
  assert.deepEqual(await on(), ['paw:transient', 'paw:comp', 'paw:trim', 'paw:media', 'paw:trim', 'paw:reverb']);
  await edit(drums({ knobs: { level: -6 } }));
  assert.deepEqual((await fx()).map((stage) => stage.out_db), [undefined, undefined, undefined, undefined, undefined, -6]);
  await edit(drums({ parts: { lofi: false } }));
  assert.deepEqual(await on(), ['paw:transient', 'paw:comp', 'paw:reverb']);
  for (let n = 0; n < 4; n += 1) await ok('undo');
});

test('every starting point is heard at the same loudness, and every front knob changes it', async () => {
  const plain = (await level()).integrated_lufs;
  await edit(drums());
  const heard = {};
  for (const character of Object.keys(table.characters)) {
    if (character !== (await song()).tracks.Drums.machines[0].character) await ok('tools.edit', { base: (await ok('get.tools')).base, ops: [drums({ character })], browse: 'list' });
    heard[character] = Math.round(((await level()).integrated_lufs - plain) * 100) / 100;
    const before = JSON.stringify(await fx());
    for (const knob of ['punch', 'glue', 'room']) {
      await edit(drums({ knobs: { [knob]: 100 } }));
      assert.notEqual(JSON.stringify(await fx()), before, character + ': ' + knob);
      await ok('undo');
    }
  }
  assert.ok(Object.values(heard).every((difference) => Math.abs(difference) <= 1), JSON.stringify(heard));
});
