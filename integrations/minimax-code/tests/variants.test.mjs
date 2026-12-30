// Every named variant in the table of names: added by its name, saved, read back by the agent, and one Undo away.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
let temp, dir, studio, mcp;

async function ok(action, args = {}) {
  const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id: 'demo', ...args } } });
  const text = reply.result.content[0].text;
  assert.equal(reply.result.isError, false, action + ': ' + text);
  return JSON.parse(text);
}
const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const table = async () => JSON.parse(await readFile(new URL('../miniapp/client/names.json', import.meta.url), 'utf8')).entries;

before(async () => {
  temp = await tempDir('paw-variants-');
  dir = join(temp, 'song');
  await makeSong({ python, root: dir, name: 'Paper Lantern', bars: 2, tracks: [{ id: 'Keys', notes: [{ beat: 0, dur: 1, pitch: 60, vel: 90 }] }] });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python });
  mcp = startMcp({ mcpData: studio.dataDir });
});

after(async () => {
  mcp?.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('a variant has a name, a line and a main entry, and no two share a name', async () => {
  const entries = await table();
  const ids = new Set(entries.map((entry) => entry.id));
  const names = entries.map((entry) => entry.name.toLowerCase());
  assert.equal(new Set(names).size, names.length);
  for (const entry of entries.filter((item) => item.of)) {
    assert.ok(ids.has(entry.of), entry.id + ' points at ' + entry.of);
    assert.ok(entry.name && entry.line, entry.id);
  }
});

test('the agent finds every variant by its name', async () => {
  for (const entry of (await table()).filter((item) => item.of)) {
    assert.equal((await ok('get.shelf', { q: entry.name })).entries[0].id, entry.id, entry.name);
  }
});

test('every effect variant is added by name, saved, read back and undone in one step', async () => {
  for (const entry of (await table()).filter((item) => item.of && item.kind === 'effect')) {
    const target = entry.only === 'master' ? 'master' : 'track:Keys';
    const stages = async () => (target === 'master' ? (await song()).master.fx : (await song()).tracks.Keys.fx) ?? [];
    const before = await stages();
    await ok('shelf.add', { entry: entry.name, target });
    const added = (await stages()).find((stage) => !before.some((old) => old.id === stage.id));
    assert.equal(added.fx, entry.add.tool, entry.name);
    for (const [key, value] of Object.entries(entry.add.params)) assert.equal(added.params[key], value, entry.name + ' ' + key);
    const read = JSON.stringify(await ok('get.tools', { target }));
    for (const [key, value] of Object.entries(entry.add.params)) assert.ok(read.includes(JSON.stringify(key) + ':' + JSON.stringify(value)), entry.name + ': the agent does not read back ' + key);
    await ok('undo');
    assert.deepEqual(await stages(), before, entry.name);
  }
});

// The names that are not an entry to add: they are a setting of the master, of a clip's correction, of
// the drum-fill takes and of the master's own suggestion.
const SONG = String.raw`
import importlib.util, sys
from pathlib import Path
import numpy as np, soundfile as sf
root, repo = Path(sys.argv[1]), Path(sys.argv[2])
sys.path.insert(0, str(repo / 'Tools'))
spec = importlib.util.spec_from_file_location('range_take_fixture', repo / 'tests' / 'range_takes.py')
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
import project
project.init_song(root, name='Paper Lantern', bpm=120.0, bars=4)
drums, _ = fixture.drum_take()
sf.write(str(root / 'takes/drums.wav'), drums, 48000, subtype='FLOAT')
t = np.arange(len(drums)) / 48000.0
sung = 0.2 * sum(np.sin(2 * np.pi * 227.0 * k * t) / k for k in range(1, 6))
sf.write(str(root / 'takes/voice.wav'), sung.astype(np.float32), 48000, subtype='FLOAT')
project.add_track(root, 'drums', 'stem', 'takes/drums.wav')
project.add_track(root, 'voice', 'stem', 'takes/voice.wav')
`;

test('the agent sets every named choice that is not an entry to add, and reads it back', async () => {
  const other = join(temp, 'recorded');
  execFileSync(python, ['-B', '-c', SONG, other, repoRoot], { timeout: 120000, windowsHide: true });
  const own = await startStudio({ dataDir: join(temp, 'data-recorded'), engine: repoRoot, songs: [{ id: 'demo', dir: other }], python });
  const agent = startMcp({ mcpData: own.dataDir });
  try {
    const call = async (name, args) => {
      const reply = await agent.request('tools/call', { name, arguments: args });
      const text = reply.result.content[0].text;
      assert.equal(reply.result.isError, false, name + ': ' + text);
      return JSON.parse(text);
    };
    const action = (name, args = {}) => call('studio_action', { action: name, args: { id: 'demo', ...args } });
    const saved = async () => JSON.parse(await readFile(join(other, 'song.json'), 'utf8'));

    // The master that only turns the song down.
    const before = (await saved()).master.limiter;
    await call('studio_set_master', { songId: 'demo', master: { limiter: 'fixed_gain' } });
    assert.equal((await saved()).master.limiter, 'fixed_gain');
    assert.match(JSON.stringify(await call('studio_song', { songId: 'demo' })), /"limiter":"fixed_gain"/);
    await action('undo');
    assert.equal((await saved()).master.limiter, before);

    // Pitch correction's starting points.
    const clips = await action('get.clip', { track: 'voice' });
    assert.deepEqual(Object.values(clips.correction_starts).map((start) => start.name), ['Hard tune', 'Firm', 'Gentle']);
    await action('clip.edit', { track: 'voice', base: clips.base, ops: [{ op: 'tune', clip: 'c1', scale: 'chromatic', start: 'firm' }] });
    assert.equal((await saved()).tracks.voice.clips[0].tune.speed_ms, 40);
    await action('undo');
    assert.equal((await saved()).tracks.voice.clips?.[0]?.tune, undefined);

    // The drum fill's short fade.
    const made = await action('command', { operation: 'takes.propose', fields: { track: 'drums', 'start-bar': 2, 'end-bar': 3, ending: 'short_fade' } });
    assert.match(JSON.stringify(made), /"ending":"short_fade"/);

    // The three master suggestions.
    const named = {};
    for (const strength of ['light', 'strong']) {
      named[strength] = JSON.stringify((await action('tools.suggest', { kind: 'master', strength })).proposals.map((proposal) => proposal.ops));
    }
    assert.notEqual(named.light, named.strong);
  } finally {
    agent.close();
    await own.close();
  }
});
