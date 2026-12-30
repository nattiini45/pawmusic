import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { cleanup, findPython, get, pluginRoot, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const TAKES = ['accept', 'analyze', 'audition', 'discard', 'list', 'propose', 'revert'].map((verb) => 'takes.' + verb);

// A 4-bar song: a recorded drum take from the range-take suite's synthetic kit and a sustained tone.
const MAKE_DRUM_SONG = String.raw`
import importlib.util, sys
from pathlib import Path
import soundfile as sf
root, repo = Path(sys.argv[1]), Path(sys.argv[2])
spec = importlib.util.spec_from_file_location("range_take_fixture", repo / "tests" / "range_takes.py")
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
import project
project.init_song(root, name="Range Take", bpm=120.0, bars=4)
audio, _ = fixture.drum_take()
sf.write(str(root / "takes/drums.wav"), audio, 48000, subtype="FLOAT")
import numpy as np
tone = 0.2 * np.sin(2 * np.pi * 220.0 * np.arange(len(audio)) / 48000.0)
sf.write(str(root / "takes/keys.wav"), tone, 48000, subtype="FLOAT")
project.add_track(root, "drums", "stem", "takes/drums.wav")
project.add_track(root, "keys", "stem", "takes/keys.wav")
`;

// Rewrites a file with other audio of the same size and puts its modification time back.
const SWAP_IN_PLACE = String.raw`
import os, sys
import soundfile as sf
path = sys.argv[1]
st = os.stat(path)
audio, sr = sf.read(path, always_2d=True)
sf.write(path, audio * 0.5, sr, subtype=sf.info(path).subtype)
os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns))
assert os.stat(path).st_size == st.st_size and os.stat(path).st_mtime_ns == st.st_mtime_ns
`;

async function engineCopy(dir, { privateTakes }) {
  for (const folder of ['Tools', 'plugins', 'colab']) await cp(join(repoRoot, folder), join(dir, folder), { recursive: true });
  if (!privateTakes) await rm(join(dir, 'Tools', 'range_takes.py'));
  return dir;
}

const digest = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');

function helper(python) {
  const child = spawn(python, ['-B', join(pluginRoot, 'miniapp', 'node', 'pawmusic_helper.py'), '--serve'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buffer = '';
  const waiting = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      waiting.shift()?.(JSON.parse(line));
    }
  });
  const next = () => new Promise((resolve) => waiting.push(resolve));
  const ready = next();
  let id = 0;
  return {
    ready,
    request: (cmd, args) => {
      const answer = next();
      child.stdin.write(JSON.stringify({ id: ++id, cmd, args }) + '\n');
      return answer;
    },
    close: () => child.kill(),
  };
}

test('Studio and MCP offer the seven private take operations and run them end to end', { timeout: 600000 }, async () => {
  const temp = await tempDir('paw-takes-');
  const song = join(temp, 'song');
  const python = findPython();
  let studio, plain, mcp;
  try {
    execFileSync(python, ['-B', '-c', MAKE_DRUM_SONG, song, repoRoot], { cwd: join(repoRoot, 'Tools'), env: { ...process.env, PYTHONPATH: join(repoRoot, 'Tools') }, timeout: 120000, windowsHide: true });
    const publicEngine = await engineCopy(join(temp, 'public-engine'), { privateTakes: false });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'drums', dir: song }], python });
    plain = await startStudio({ dataDir: join(temp, 'plain'), engine: publicEngine, songs: [{ id: 'drums', dir: song }], python });
    mcp = startMcp({ mcpData: join(temp, 'data') });
    const call = async (action, args = {}) => {
      const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args } });
      return { error: res.result.isError, text: res.result.content[0].text };
    };
    const run = async (action, args = {}) => {
      const out = await call(action, args);
      assert.equal(out.error, false, out.text);
      return JSON.parse(out.text);
    };
    const refuse = async (operation, fields, id = 'drums') => {
      const out = await call('command', { operation, fields, ...(id ? { id } : {}) });
      assert.equal(out.error, true, operation + ' ran: ' + out.text);
      assert.ok(!out.text.includes(temp) && !out.text.includes(repoRoot), 'a refusal names a local path: ' + out.text);
      return out.text;
    };

    const registry = await run('get.commands');
    const withoutTakes = (await get(plain.base, '/api/commands')).data;
    assert.deepEqual(Object.keys(registry).filter((op) => op.startsWith('takes.')).sort(), TAKES);
    assert.deepEqual(Object.keys(withoutTakes).filter((op) => op.startsWith('takes.')), []);
    assert.deepEqual(Object.fromEntries(Object.entries(registry).filter(([op]) => !op.startsWith('takes.'))), withoutTakes);
    assert.equal(Object.keys(registry).length, Object.keys(withoutTakes).length + 7);
    assert.ok(registry['takes.propose'].properties['recipe-json']);
    assert.equal(registry['takes.propose'].properties['recipe-file'], undefined);
    assert.deepEqual(registry['takes.accept'].required.sort(), ['song_dir', 'take', 'variant']);
    assert.deepEqual(registry['takes.accept'].properties.variant.enum, ['B', 'C', 'D']);
    const refusedPlain = await post(plain.base, '/api/command', { operation: 'takes.list', fields: {}, id: 'drums' });
    assert.notEqual(refusedPlain.status, 200);

    const songJson = join(song, 'song.json');
    const original = await digest(join(song, 'takes/drums.wav'));
    const plan = await run('command', { operation: 'takes.analyze', fields: { track: 'drums', 'start-bar': 2, 'end-bar': 3 }, id: 'drums' });
    assert.equal(plan.result.track, 'drums');
    assert.equal(plan.result.start_bar, 2);

    const before = await digest(songJson);
    await refuse('takes.propose', { track: 'drums', 'start-bar': 2, 'end-bar': 3, 'recipe-file': [songJson] });
    await refuse('takes.propose', { track: 'drums', 'start-bar': 2, 'end-bar': 3, extra: 1 });
    await refuse('takes.propose', { track: 'drums', 'start-bar': '2', 'end-bar': 3 });
    await refuse('takes.propose', { track: 'drums', 'start-bar': 3, 'end-bar': 9 });
    await refuse('takes.propose', { track: 'keys', 'start-bar': 2, 'end-bar': 3 });
    await refuse('takes.propose', { track: 'drums', 'start-bar': 2, 'end-bar': 3, 'recipe-json': ['{"hits": [{"beat": 3.99, "voice": "cowbell"}]}'] });
    await refuse('takes.accept', { take: 'rt-0000000000', variant: 'B' });
    await refuse('takes.accept', { take: '../../escape', variant: 'B' });
    await refuse('takes.accept', { take: 'rt-0000000000', variant: 'Z' });
    await refuse('takes.revert', { track: 'drums' });
    await refuse('takes.list', { song_dir: '--help' }, null);
    assert.equal(await digest(songJson), before);

    const proposed = await run('command', { operation: 'takes.propose', fields: { track: 'drums', 'start-bar': 2, 'end-bar': 3, style: ['sparse', 'active'], seed: 3 }, id: 'drums' });
    const take = proposed.result.id;
    assert.match(take, /^rt-[0-9a-f]{10}$/);
    assert.deepEqual(Object.keys(proposed.result.variants).sort(), ['B', 'C']);
    assert.equal(await digest(songJson), before);
    const listed = await run('command', { operation: 'takes.list', fields: {}, id: 'drums' });
    assert.deepEqual(listed.result.map((row) => row.id), [take]);
    // The same path, size and modification time with other audio is still another recording.
    const drums = join(song, 'takes/drums.wav');
    const journal = join(song, '.paw_cache/undo/journal.json');
    const kept = [await readFile(drums), await readFile(journal)];
    execFileSync(python, ['-B', '-c', SWAP_IN_PLACE, drums], { timeout: 60000, windowsHide: true });
    assert.notEqual(await digest(drums), original);
    await refuse('takes.audition', { take, 'lead-bars': 1, 'after-bars': 0 });
    await refuse('takes.accept', { take, variant: 'B' });
    assert.equal(await digest(songJson), before);
    assert.deepEqual(await readFile(journal), kept[1]);
    assert.deepEqual((await readdir(join(song, 'takes'))).sort(), ['drums.wav', 'keys.wav']);
    await writeFile(drums, kept[0]);
    assert.equal(await digest(drums), original);
    const reel = await run('command', { operation: 'takes.audition', fields: { take, 'lead-bars': 1, 'after-bars': 0 }, id: 'drums' });
    assert.deepEqual(reel.result.order, ['A', 'B', 'C']);
    assert.equal(await digest(songJson), before);

    const accepted = await run('command', { operation: 'takes.accept', fields: { take, variant: 'B' }, id: 'drums' });
    assert.match(accepted.result.source, new RegExp(`^recordings/drums-${take}-B-[0-9a-f]{8}\\.wav$`));
    assert.equal(await digest(join(song, accepted.result.source)), proposed.result.variants.B.sha256);
    await run('command', { operation: 'project.undo', fields: {}, id: 'drums' });
    assert.equal(JSON.parse(await readFile(songJson, 'utf8')).tracks.drums.source, 'takes/drums.wav');
    await run('command', { operation: 'takes.accept', fields: { take, variant: 'C' }, id: 'drums' });
    const reverted = await run('command', { operation: 'takes.revert', fields: { track: 'drums' }, id: 'drums' });
    assert.equal(reverted.result.source, 'takes/drums.wav');
    assert.equal(await digest(join(song, 'takes/drums.wav')), original);

    await run('command', { operation: 'project.set-tempo', fields: { bpm: 100 }, id: 'drums' });
    const stale = await digest(songJson);
    await refuse('takes.accept', { take, variant: 'B' });
    assert.equal(await digest(songJson), stale);
    const gone = await run('command', { operation: 'takes.discard', fields: { take }, id: 'drums' });
    assert.equal(gone.result.discarded, take);
  } finally {
    mcp?.close?.();
    await studio?.close();
    await plain?.close();
    await cleanup(temp);
  }
});

test('the bridge rereads private operations per engine and per call', { timeout: 120000 }, async () => {
  const temp = await tempDir('paw-takes-engines-');
  const python = findPython();
  const bridge = helper(python);
  try {
    const plain = await engineCopy(join(temp, 'plain'), { privateTakes: false });
    const full = await engineCopy(join(temp, 'full'), { privateTakes: true });
    await bridge.ready;
    const ops = async (engine) => {
      const answer = await bridge.request('commands', { engine });
      assert.equal(answer.ok, true, JSON.stringify(answer.error));
      return Object.keys(answer.data);
    };
    const takes = (list) => list.filter((op) => op.startsWith('takes.')).sort();
    const first = await ops(full);
    assert.deepEqual(takes(first), TAKES);
    const others = await ops(plain);
    assert.deepEqual(takes(others), []);
    assert.deepEqual(first.filter((op) => !op.startsWith('takes.')), others);
    assert.deepEqual(takes(await ops(full)), TAKES);

    const module = join(full, 'Tools', 'range_takes.py');
    await rename(module, module + '.off');
    assert.deepEqual(await ops(full), others);
    const missing = await bridge.request('command', { engine: full, operation: 'takes.list', fields: { song_dir: join(temp, 'song') } });
    assert.equal(missing.ok, false);
    assert.ok(!JSON.stringify(missing.error).includes(temp));
    const source = await readFile(module + '.off', 'utf8');
    await rename(module + '.off', module);
    assert.deepEqual(takes(await ops(full)), TAKES);

    const renamed = source.replace('p = sub.add_parser("discard")', 'p = sub.add_parser("erase")');
    assert.notEqual(renamed, source);
    await writeFile(module, renamed, 'utf8');
    assert.deepEqual(await ops(full), others);
    await writeFile(module, 'def broken(:\n', 'utf8');
    assert.deepEqual(await ops(full), others);

    await rm(module);
    let linked = true;
    await symlink(join(repoRoot, 'Tools', 'range_takes.py'), module).catch((error) => {
      if (error.code !== 'EPERM') throw error;
      linked = false;
    });
    if (linked) assert.deepEqual(await ops(full), others);
  } finally {
    bridge.close();
    await cleanup(temp);
  }
});
