// A note of a built-in instrument's current version must be the same sound in Studio's preview as in the
// export: both play engine/paw-core.wasm, so the samples are compared bit for bit, with no tolerance.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { findPython, pluginRoot, repoRoot } from './_harness.mjs';

const clientDir = join(pluginRoot, 'miniapp', 'client');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: pathToFileURL(join(clientDir, specifier.slice(1))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
globalThis.fetch = async () => new Response(readFileSync(join(repoRoot, 'engine', 'paw-core.wasm')));

const synth = await import(pathToFileURL(join(clientDir, 'core-synth.js')).href);

// Each case is one note alone on its own track, printed by the export's own path.
const ENGINE = String.raw`
import base64, json, sys, tempfile
from pathlib import Path
import numpy as np
sys.path.insert(0, sys.argv[1])
import daw, midi_ops, project
cases = json.loads(sys.stdin.read())
out = []
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp) / 'song'
    project.init_song(root, 'preview', bpm=cases[0]['bpm'], bars=4)
    for i, case in enumerate(cases):
        notes = case.get('notes') or [case['note']]
        controls = [midi_ops.ControlEvent(c['beat'], 'control_change', c['ch'], control=c['control'], value=c['value']) for c in case['midi']['cc']]
        controls += [midi_ops.ControlEvent(c['beat'], 'pitchwheel', c['ch'], pitch=c['pitch']) for c in case['midi']['wheel']]
        midi_ops.write_midi(midi_ops.MidiDocument(960, case['bpm'], (4, 4), [midi_ops.Note(n['beat'], n['dur'], n['pitch'], n['vel'], n['ch']) for n in notes], controls), root / 'midi' / f'{i}.mid')
        project.add_track(root, f't{i}', 'midi', f'midi/{i}.mid', engine={'type': 'synth', 'name': case['name'], 'params': case['params']})
        track = project.load_song(root)['tracks'][f't{i}']
        frames = 8 * 48000
        audio = daw._render_raw_track(root, track, case['bpm'], 240 / case['bpm'], frames)
        out.append(base64.b64encode(np.ascontiguousarray(audio, dtype='<f4').tobytes()).decode('ascii'))
json.dump({'audio': out, 'sound': project.INSTRUMENT_SOUND}, sys.stdout)
`;

const exportAll = (cases) => new Promise((resolve, reject) => {
  const child = execFile(findPython(), ['-c', ENGINE, join(repoRoot, 'Tools')], { maxBuffer: 256 * 1024 * 1024, timeout: 120000 },
    (error, stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(JSON.parse(stdout))));
  child.stdin.end(JSON.stringify(cases));
});

const cc = (beat, control, value, ch = 0) => ({ beat, ch, control, value });
const bend = (beat, pitch, ch = 0) => ({ beat, ch, pitch });
const one = (name, note, params = {}, ccs = [], wheel = []) => ({
  name, params, bpm: 104, note: { beat: 1.5, dur: 0.75, pitch: 64, vel: 96, ch: 0, ...note }, midi: { cc: ccs, wheel },
});

const CASES = [
  one('saw', { pitch: 45 }),
  one('saw', { pitch: 96, dur: 4 }, { tone: 'full' }),
  one('square', { pitch: 57 }, { tone: 'clean' }),
  one('triangle', { pitch: 91, vel: 40 }),
  one('pad', { dur: 2 }),
  one('sub_bass', { pitch: 33 }),
  one('sine', {}),
  one('pluck', { beat: 2.25 }),
  one('pluck', { beat: 2.25, vel: 30 }, { attack: 'alive' }),
  one('pluck', { pitch: 52 }, { attack: 'steady' }),
  one('kit', { pitch: 36 }),
  one('kit', { pitch: 42, beat: 3.5 }),
  one('kit', { pitch: 49 }, { kit: 'big' }),
  one('saw', { pitch: 38, ch: 9 }, { kit: 'classic' }),
  one('saw', { dur: 2 }, {}, [cc(0, 11, 40), cc(2, 7, 110), cc(2.5, 11, 70)], [bend(0.5, 2048), bend(1.75, -8192), bend(2, 0)]),
  one('pluck', { dur: 0.5 }, {}, [cc(1.75, 64, 127), cc(3.5, 64, 0)]),
  one('saw', { dur: 0.5 }, {}, [cc(0, 64, 127), cc(4, 64, 0)]),
  one('saw', { dur: 0.01 }),
];

test('a preview note is the export note, sample for sample', async () => {
  const made = await exportAll(CASES);
  assert.equal(synth.INSTRUMENT_SOUND, made.sound, 'the client and the engine name the same revision');
  await synth.loadInstruments();
  CASES.forEach((c, index) => {
    const bytes = Buffer.from(made.audio[index], 'base64');
    const song = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
    const spb = 60 / c.bpm;
    const voice = synth.renderInstrumentNote({ name: c.name, params: c.params, note: c.note, midi: c.midi, secPerBeat: spb, maxS: 30 });
    const start = Math.round(c.note.beat * spb * 48000);
    const label = index + ' ' + c.name + ' ' + JSON.stringify(c.params);
    let worst = 0;
    let at = -1;
    let loudest = 0;
    for (let i = 0; i < song.length / 2; i += 1) {
      const left = i >= start && i - start < voice.left.length ? voice.left[i - start] : 0;
      const right = i >= start && i - start < voice.right.length ? voice.right[i - start] : 0;
      const off = Math.max(Math.abs(song[2 * i] - left), Math.abs(song[2 * i + 1] - right));
      if (off > worst) { worst = off; at = i; }
      loudest = Math.max(loudest, Math.abs(song[2 * i]));
    }
    assert.ok(loudest > 0.01, label + ' is silent in the export');
    assert.equal(worst, 0, label + ' differs by ' + worst + ' at sample ' + at);
  });
});

test('an open hat that a closed hat stops sounds in the preview as it does in the export', async () => {
  const hit = (pitch, beat, ch = 0) => ({ beat, dur: 0.25, pitch, vel: 100, ch });
  // [instrument, its settings, the track's notes]
  const tracks = [
    ['kit', {}, [hit(46, 1), hit(42, 1.25), hit(42, 2)]],
    ['kit', { kit: 'big' }, [hit(46, 1), hit(44, 1.1)]],
    ['kit', { kit: 'classic' }, [hit(46, 1), hit(42, 1.25)]],
    ['saw', {}, [hit(46, 1, 9), hit(42, 1.25, 9)]],
  ];
  const made = await exportAll(tracks.map(([name, params, notes]) => ({ name, params, bpm: 104, notes, midi: { cc: [], wheel: [] } })));
  await synth.loadInstruments();
  const spb = 60 / 104;
  tracks.forEach(([name, params, notes], index) => {
    const bytes = Buffer.from(made.audio[index], 'base64');
    const song = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
    const mix = new Float64Array(song.length);
    for (const note of notes) {
      const stop = synth.stoppedBy(name, note, notes, spb);
      const voice = synth.renderInstrumentNote({ name, params, note, midi: { cc: [], wheel: [] }, secPerBeat: spb, maxS: 30, stop });
      const start = Math.round(note.beat * spb * 48000);
      for (let i = 0; i < voice.left.length && 2 * (start + i) < mix.length; i += 1) {
        mix[2 * (start + i)] += voice.left[i];
        mix[2 * (start + i) + 1] += voice.right[i];
      }
    }
    let worst = 0;
    for (let i = 0; i < song.length; i += 1) worst = Math.max(worst, Math.abs(song[i] - mix[i]));
    // Each preview voice is rounded to float32 on its own before they are added.
    assert.ok(worst < 1e-6, index + ' ' + name + ' ' + JSON.stringify(params) + ' differs by ' + worst);
  });
});

test('a song or a track from before keeps the earlier preview', () => {
  const track = { engine: { type: 'synth', name: 'saw' } };
  assert.equal(synth.currentInstrument(track, {}), false);
  assert.equal(synth.currentInstrument(track, { sound: 1 }), false);
  assert.equal(synth.currentInstrument(track, { sound: 2 }), false);
  assert.equal(synth.currentInstrument(track, { sound: 3 }), true);
  assert.equal(synth.currentInstrument({ engine: { ...track.engine, sound: 3 } }, {}), true);
});
