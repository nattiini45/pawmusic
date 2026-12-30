// The master suggestion is measured when it is asked for. Opening or changing a song renders nothing: that
// held the whole song in memory for a suggestion nobody had asked for.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, get, makeSong, pluginRoot, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('opening and changing a song renders nothing in the background; asking measures it', async () => {
  const temp = await tempDir('paw-prepare-');
  const dir = join(temp, 'song');
  const notes = Array.from({ length: 16 }, (_, beat) => ({ beat, dur: 0.75, pitch: 48, vel: 100 }));
  await makeSong({ python, root: dir, name: 'Synthetic Harbour', bars: 4, tracks: [{ id: 'keys', notes }] });
  const studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python });
  const measured = join(dir, '.paw_cache', 'master', 'premaster.npy');
  try {
    assert.equal((await get(studio.base, '/api/song?id=demo')).status, 200);
    assert.equal((await get(studio.base, '/api/tools?id=demo')).status, 200);
    assert.equal((await post(studio.base, '/api/song/loop', { id: 'demo', loop: { enabled: true, start_bar: 0, end_bar: 2 } })).status, 200);
    // The background measurement used to start three seconds after the last change.
    await sleep(8000);
    assert.equal(existsSync(measured), false, 'the song was rendered although nothing asked');
    const reply = await post(studio.base, '/api/tools/suggest', { id: 'demo', kind: 'master', prepare: true });
    assert.equal(reply.data.prepared, true, JSON.stringify(reply.data));
    assert.equal(existsSync(measured), true);
  } finally {
    await studio.close();
    await cleanup(temp);
  }
});

// A sampler that loads its bank and plays nothing.
const SILENT_SFIZZ = [
  'import ctypes, sys, tempfile, pathlib',
  'sys.path[:0] = [sys.argv[1]]',
  'import mido, rack',
  'class Sampler:',
  '    def __init__(self, path): self.made = {}',
  '    def __getattr__(self, name):',
  '        answer = {"sfizz_create_synth": 1, "sfizz_load_file": True, "sfizz_get_num_regions": 1}.get(name)',
  '        def call(*args): return answer',
  '        return self.made.setdefault(name, call)',
  'ctypes.CDLL = Sampler',
  'midi = pathlib.Path(tempfile.mkdtemp()) / "a.mid"',
  'file = mido.MidiFile(); track = mido.MidiTrack(); file.tracks.append(track)',
  'track.append(mido.Message("note_on", note=1, velocity=90)); track.append(mido.Message("note_off", note=1, time=480)); file.save(midi)',
  'try: rack.instrument(midi.with_name("harp.sfz"), midi, midi.with_name("out.wav"))',
  'except ValueError as exc: print(exc)',
].join('\n');

test('a sampler that makes no sound is an error that names its bank', () => {
  const out = execFileSync(python, ['-B', '-c', SILENT_SFIZZ, join(repoRoot, 'Tools')], { encoding: 'utf8' });
  assert.match(out, /harp\.sfz made no sound/);
});

test('a mix that cannot be measured says why for each track', async () => {
  const script = [
    'import json, sys',
    'sys.path[:0] = [sys.argv[1], sys.argv[2]]',
    'import pawmusic_helper as helper',
    'class Render:',
    '    def render_song(self, *a, **k): return None',
    'import daw',
    'def render(root, **options):',
    '    daw._publish_render(None, {}, {}, None, {"partial": True, "track_errors": {"keys": "The SFZ bank harp.sfz made no sound for these notes."}})',
    'daw.render_song = render',
    'try: helper.run("tools_suggest", {"engine": sys.argv[3], "song": sys.argv[4], "data_dir": sys.argv[5], "song_id": "demo", "kind": "master"})',
    'except helper.BridgeError as exc: print(json.dumps([exc.code, exc.message]), file=sys.stderr)',
  ].join('\n');
  const temp = await tempDir('paw-why-');
  try {
    const dir = await makeSong({ python, root: join(temp, 'song'), bars: 1, tracks: [{ id: 'keys', notes: [{ beat: 0, dur: 1, pitch: 60, vel: 90 }] }] });
    const run = spawnSync(python, ['-B', '-c', script, join(pluginRoot, 'miniapp/node'), join(repoRoot, 'Tools'), repoRoot, dir, join(temp, 'data')], { encoding: 'utf8' });
    const [code, message] = JSON.parse(run.stderr.trim().split('\n').pop());
    assert.equal(code, 'job_failed');
    assert.match(message, /keys \(The SFZ bank harp\.sfz made no sound/);
  } finally {
    await cleanup(temp);
  }
});

// One SFZ track and one audio track, rendered through the helper: what an agent is told when either fails.
const FAILING = [
  'import json, sys, pathlib',
  'sys.path[:0] = [sys.argv[1], sys.argv[2]]',
  'import pawmusic_helper as helper',
  'import project, rack',
  'song = pathlib.Path(sys.argv[4])',
  'mode = sys.argv[6]',
  'data = project.load_song(song)',
  'if mode == "no sampler":',
  '    rack.sfz = song / "nowhere" / "sfizz_render.exe"',
  'if mode == "no recording":',
  '    (song / data["tracks"]["vox"]["source"]).unlink()',
  '    del data["tracks"]["keys"]',
  '    project.save_song(song, data)',
  'base = {"engine": sys.argv[3], "song": str(song), "data_dir": sys.argv[5], "song_id": "demo"}',
  'for cmd, extra in (("render_song", {"tag": "full", "final": True}), ("tools_measure", {"target": "master"})):',
  '    try:',
  '        helper.run(cmd, {**base, **extra})',
  '        print(json.dumps(["ok", cmd]), file=sys.stderr)',
  '    except helper.BridgeError as exc:',
  '        print(json.dumps([exc.code, helper._error(exc)["message"]]), file=sys.stderr)',
].join('\n');

const MAKE_SFZ_SONG = [
  'import sys, pathlib',
  'sys.path[:0] = [sys.argv[1]]',
  'import numpy as np, soundfile as sf, mido, project',
  'root = pathlib.Path(sys.argv[2])',
  'bank = root.parent / "bank"; bank.mkdir()',
  '(bank / "harp.sfz").write_text("<region> sample=a.wav")',
  'project.init_song(root, name="Synthetic Harbour", bpm=120, bars=2)',
  'audio = root / "voice.wav"; sf.write(audio, np.ones((48000, 2)) * 0.1, 48000, subtype="FLOAT")',
  'midi = root / "keys.mid"',
  'file = mido.MidiFile(); track = mido.MidiTrack(); file.tracks.append(track)',
  'track.append(mido.Message("note_on", note=60, velocity=90)); track.append(mido.Message("note_off", note=60, time=480)); file.save(midi)',
  'project.add_track(root, "keys", "midi", midi, engine={"type": "sfz", "path": str(bank / "harp.sfz")})',
  'project.add_track(root, "vox", "stem", audio)',
].join('\n');

for (const [mode, expected] of [
  ['untrusted', /keys \(.*outside the configured trusted plug-in folders.*harp\.sfz/],
  ['no sampler', /keys \(The SFZ sampler \(sfizz\) is not installed.*harp\.sfz/],
  ['no recording', /vox \(.*voice\.wav/],
]) {
  test(`a failed render names the track, the file and the reason: ${mode}`, async () => {
    const temp = await tempDir('paw-failed-');
    try {
      const dir = join(temp, 'song');
      const made = spawnSync(python, ['-B', '-c', MAKE_SFZ_SONG, join(repoRoot, 'Tools'), dir], {
        encoding: 'utf8', env: { ...process.env, PAWMUSIC_TRUSTED_PLUGIN_DIRS: JSON.stringify([join(temp, 'bank')]) },
      });
      assert.equal(made.status, 0, made.stderr);
      const trusted = mode === 'untrusted' ? [] : [join(temp, 'bank')];
      const run = spawnSync(python, ['-B', '-c', FAILING, join(pluginRoot, 'miniapp/node'), join(repoRoot, 'Tools'), repoRoot, dir, join(temp, 'data'), mode], {
        encoding: 'utf8', env: { ...process.env, PAWMUSIC_TRUSTED_PLUGIN_DIRS: JSON.stringify(trusted), OPENBLAS_NUM_THREADS: '1' },
      });
      const replies = run.stderr.split('\n').filter((line) => line.startsWith('["')).map((line) => JSON.parse(line));
      assert.equal(replies.length, 2, run.stderr);
      for (const [code, message] of replies) {
        assert.equal(code, 'job_failed', message);
        assert.match(message, expected);
        assert.ok(!message.includes(temp), message);
      }
    } finally {
      await cleanup(temp);
    }
  });
}

// An assert that fails ends a render without a reason, and `python -O` drops it.
test('no render code relies on assert', () => {
  const script = [
    'import ast, pathlib, sys',
    'for folder in sys.argv[1:]:',
    '    for path in sorted(pathlib.Path(folder).rglob("*.py")):',
    '        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):',
    '            if isinstance(node, ast.Assert): print(f"{path.name}:{node.lineno}")',
  ].join('\n');
  assert.equal(execFileSync(python, ['-B', '-c', script, join(repoRoot, 'Tools'), join(pluginRoot, 'miniapp/node')], { encoding: 'utf8' }), '');
});
