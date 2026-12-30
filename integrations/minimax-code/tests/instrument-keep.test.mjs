// Choosing the plug-in a track already plays keeps its saved sound and settings, through every way a
// person or an agent can choose one, and for each way the same plug-in may be written down.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, get, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const SETUP = String.raw`
import json, sys
from pathlib import Path
root, trusted, out = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
sys.path.insert(0, sys.argv[4])
import project, plugin_paths, plugin_host, midi_ops
project.init_song(root, name='Keep', bpm=120, bars=2)
class_id = '0123456789ABCDEF' * 2
def state(byte):
    preset = plugin_host._preset(class_id, b'comp' + bytes([byte]), b'')
    return plugin_paths.make_state(preset, {'name': 'Fake'}, {'gain_db': -6.0})
saved = state(1)
new_state = state(2)
(out / 'newstate.json').write_text(json.dumps(new_state), encoding='utf-8')
tracks = json.loads(sys.argv[5])
for tid, spec in tracks.items():
    midi_ops.from_json({'bpm': 120, 'notes': [{'beat': 0, 'dur': 1, 'pitch': 60, 'vel': 100}]}, root / f'midi/{tid}.mid')
    engine = {'type': 'vst3', 'path': str(trusted / spec['path']), 'params': {'gain_db': -6.0}, 'state': saved, 'param_ids': {'gain_db': 0}}
    project.add_track(root, tid, 'midi', f'midi/{tid}.mid', engine=engine)
`;

async function makeBundle(folder) {
  const name = 'Bundle';
  const bundle = join(folder, name + '.vst3');
  let binary, inner;
  if (process.platform === 'darwin') {
    binary = join(bundle, 'Contents', 'MacOS', name);
    inner = join(bundle, 'Contents', 'MacOS', name + '.vst3');
  } else {
    const arch = process.platform === 'win32'
      ? (process.arch === 'arm64' ? 'arm64-win' : 'x86_64-win')
      : (process.arch === 'arm64' ? 'aarch64-linux' : 'x86_64-linux');
    const leaf = process.platform === 'win32' ? '.vst3' : '.so';
    binary = join(bundle, 'Contents', arch, name + leaf);
    inner = process.platform === 'win32' ? binary : join(bundle, 'Contents', arch, name + '.vst3');
  }
  await mkdir(join(binary, '..'), { recursive: true });
  await writeFile(binary, 'inert module');
  if (inner !== binary) await writeFile(inner, 'inert module');
  return { bundle, inner };
}

test('choosing the same plug-in again keeps its saved sound and settings on every path', async (t) => {
  const temp = await tempDir('studio-keep-');
  const dataDir = join(temp, 'data'), root = join(temp, 'song'), trusted = join(temp, 'plugins');
  let studio, mcp;
  try {
    await mkdir(trusted);
    const fake = join(trusted, 'Fake.vst3'), other = join(trusted, 'Other.vst3');
    await writeFile(fake, 'inert plugin');
    await writeFile(other, 'another inert plugin');
    const { bundle, inner } = await makeBundle(trusted);
    const python = findPython();
    execFileSync(python, ['-B', '-c', SETUP, root, trusted, temp, join(repoRoot, 'Tools'),
      JSON.stringify({ keys: { path: 'Fake.vst3' }, bundle: { path: 'Bundle.vst3' }, inner: { path: relative(trusted, inner) }, other: { path: 'Fake.vst3' } })],
      { encoding: 'utf8', timeout: 120000, windowsHide: true, env: { ...process.env, PAWMUSIC_TRUSTED_PLUGIN_DIRS: JSON.stringify([trusted]) } });
    const newState = JSON.parse(await readFile(join(temp, 'newstate.json'), 'utf8'));
    studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: root }], plugins: [trusted] });
    mcp = startMcp({ mcpData: dataDir });
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'keep-test', version: '0' } });
    const song = async () => JSON.parse(await readFile(join(root, 'song.json'), 'utf8'));
    const engine = async (tid = 'keys') => (await song()).tracks[tid].engine;
    const journal = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries;
    const nextUndo = async () => JSON.parse((await mcp.request('tools/call', { name: 'studio_journal', arguments: { songId: 'demo' } })).result.content[0].text).next_undo;
    const before = await engine();
    const patch = join(root, 'patches', before.state.sha256 + '.vstpreset');
    assert.ok(await readFile(patch, 'utf8'));
    assert.equal(before.params.gain_db, -6);
    assert.deepEqual(before.param_ids, { gain_db: 0 });

    // A real edit first, so the journal has something Undo could take back.
    assert.equal((await post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -1 })).status, 200);

    function check(answer, tid = 'keys') {
      const spec = answer.track.engine;
      assert.ok(spec.state, 'saved sound kept');
      assert.equal(spec.state.sha256, before.state.sha256);
      assert.equal(spec.state.bytes, before.state.bytes);
      assert.equal(spec.state.data, undefined, 'Studio answers carry only checksum and size');
    }
    async function unchanged(name, bytes, records = true) {
      assert.ok((await readFile(join(root, 'song.json'))).equals(bytes), name + ' wrote the song');
      if (records) {
        const row = (await journal()).at(-1);
        assert.equal(row.unchanged, true, name + ' journal row says unchanged');
        assert.match(row.text, /^Nothing changed: /, name);
      }
      const saved = await engine();
      assert.equal(saved.state.sha256, before.state.sha256, name + ' kept the saved sound');
      assert.equal(saved.state.data, undefined, name + ' song.json keeps only checksum and size');
      assert.deepEqual(saved.params, { gain_db: -6 }, name + ' kept the plug-in params');
      assert.deepEqual(saved.param_ids, { gain_db: 0 }, name + ' kept the knob numbers');
      assert.equal(saved.path, before.path, name + ' kept the plug-in path');
      assert.ok(await readFile(patch, 'utf8'), name + ' kept the sound file');
    }

    async function checkWay(name, choose, records = true) {
      const bytes = await readFile(join(root, 'song.json'));
      const undo = await nextUndo();
      const rows = (await journal()).length;
      await choose();
      await unchanged(name, bytes, records);
      if (records) assert.equal((await journal()).length, rows + 1, name + ' adds its journal row');
      else assert.equal((await journal()).length, rows, name + ' adds no journal row of its own');
      assert.equal(await nextUndo(), undo, name + ' is not what Undo takes back');
    }

    // Inspector: POST /api/track/engine.
    await checkWay('inspector', async () => {
      const res = await post(studio.base, '/api/track/engine', { id: 'demo', track: 'keys', type: 'vst3', path: fake });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      check(res.data);
    });

    // The shelf: POST /api/shelf/add onto the track.
    await checkWay('shelf', async () => {
      const entries = (await get(studio.base, '/api/shelf')).data.entries;
      const entry = entries.find((item) => item.kind === 'instrument' && item.engine?.type === 'vst3' && item.engine.path === before.path);
      assert.ok(entry, 'the plug-in is on the shelf');
      const res = await post(studio.base, '/api/shelf/add', { id: 'demo', entry: entry.id, target: 'track:keys' });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      check(res.data);
    });

    // The agent: MCP studio_set_engine.
    await checkWay('agent', async () => {
      const res = (await mcp.request('tools/call', { name: 'studio_set_engine',
        arguments: { songId: 'demo', track: 'keys', type: 'vst3', path: fake } })).result;
      assert.equal(res.isError, false, JSON.stringify(res));
      check(JSON.parse(res.content[0].text));
    });

    // The typed command: project.update-track with the engine as JSON.
    await checkWay('command', async () => {
      const res = await post(studio.base, '/api/command', { id: 'demo', operation: 'project.update-track',
        fields: { id: 'keys', 'engine-json': JSON.stringify({ type: 'vst3', path: fake }) } });
      assert.equal(res.status, 200, JSON.stringify(res.data));
    });

    // The command line on its own, as it runs in the engine folder.
    await checkWay('cli', async () => {
      execFileSync(python, ['-B', join(repoRoot, 'Tools', 'project.py'), 'update-track', root, '--id', 'keys',
        '--engine-json', JSON.stringify({ type: 'vst3', path: fake })],
        { encoding: 'utf8', timeout: 120000, windowsHide: true, env: { ...process.env, PAWMUSIC_TRUSTED_PLUGIN_DIRS: JSON.stringify([trusted]) } });
    }, false);

    // The same plug-in written down another way is the same plug-in.
    const forms = {
      dots: join(trusted, '.', 'Fake.vst3'),
      doubled: process.platform === 'win32' ? trusted + sep + 'Fake.vst3' : trusted + '//Fake.vst3',
    };
    if (process.platform === 'win32') {
      forms.slashes = fake.replaceAll('\\', '/');
      forms.case = fake.replace(/[A-Za-z]/g, (text) => (text === text.toLowerCase() ? text.toUpperCase() : text.toLowerCase()));
    }
    const rel = relative(process.cwd(), fake);
    if (rel && !isAbsolute(rel)) forms.relative = rel;
    for (const [name, form] of Object.entries(forms)) {
      await checkWay('path ' + name, async () => {
        const res = await post(studio.base, '/api/track/engine', { id: 'demo', track: 'keys', type: 'vst3', path: form });
        assert.equal(res.status, 200, name + ' ' + JSON.stringify(res.data));
        check(res.data);
      });
    }

    // The bundle folder and the file inside it are the same plug-in.
    for (const [tid, oldPath, choosePath] of [['bundle', bundle, inner], ['inner', inner, bundle]]) {
      const saved = await engine(tid);
      assert.equal(saved.path, oldPath);
      const bytes = await readFile(join(root, 'song.json'));
      const res = await post(studio.base, '/api/track/engine', { id: 'demo', track: tid, type: 'vst3', path: choosePath });
      assert.equal(res.status, 200, tid + ' ' + JSON.stringify(res.data));
      assert.equal((await engine(tid)).state.sha256, saved.state.sha256, tid + ' kept the sound');
      assert.equal((await engine(tid)).path, oldPath, tid + ' kept its path');
      assert.ok((await readFile(join(root, 'song.json'))).equals(bytes), tid + ' wrote the song');
      assert.equal((await journal()).at(-1).unchanged, true, tid + ' journal row says unchanged');
    }

    // A different plug-in starts without the old sound; settings the request names are its own.
    const changed = await post(studio.base, '/api/track/engine', { id: 'demo', track: 'other', type: 'vst3', path: other, params: { gain_db: -2 } });
    assert.equal(changed.status, 200, JSON.stringify(changed.data));
    const nowOther = await engine('other');
    assert.equal(nowOther.path, other);
    assert.equal(nowOther.state, undefined);
    assert.deepEqual(nowOther.params, { gain_db: -2 });
    assert.ok(await readFile(patch, 'utf8'), 'the old sound file stays with the earlier undo step');

    // A request with its own sound uses that sound.
    const own = await post(studio.base, '/api/command', { id: 'demo', operation: 'project.update-track',
      fields: { id: 'keys', 'engine-json': JSON.stringify({ type: 'vst3', path: fake, state: newState }) } });
    assert.equal(own.status, 200, JSON.stringify(own.data));
    const saved = await engine();
    assert.equal(saved.state.sha256, newState.sha256);
    assert.notEqual(saved.state.sha256, before.state.sha256);
    assert.equal(saved.params, undefined, 'a new sound does not inherit the old parameter overrides');
    assert.equal(saved.param_ids, undefined, 'a new sound does not inherit the old knob numbers');
  } finally {
    await mcp?.close();
    await studio?.close();
    await cleanup(temp);
  }
});
