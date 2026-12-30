// The live note preview must sound like the engine's print of the same notes.
// Renders single notes, chords, drum hits, pitch wheel and expression through
// the real engine (Tools/daw.py render_builtin_synth) and through the preview
// voices, replaying the engine's own noise draws, then nulls the two.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { findPython, pluginRoot, repoRoot } from './_harness.mjs';

const synth = await import(pathToFileURL(join(pluginRoot, 'miniapp', 'client', 'preview-synth.js')).href);

const ENGINE = String.raw`
import base64, json, sys
import numpy as np
sys.path.insert(0, sys.argv[1])
import daw, midi_ops
cases = json.loads(sys.stdin.read())
out = []
for case in cases:
    notes = [midi_ops.Note(n['beat'], n['dur'], n['pitch'], n['vel'], n.get('ch', 0)) for n in case['notes']]
    controls = [midi_ops.ControlEvent(c['beat'], c['kind'], c['ch'], control=c.get('control'), value=c.get('value'), pitch=c.get('pitch')) for c in case.get('controls', [])]
    doc = midi_ops.MidiDocument(480, case['bpm'], (4, 4), notes, controls)
    params = case.get('params') or {}
    daw.S = case.get('rate', 48000)
    buf = daw.render_builtin_synth(doc, case['bpm'], case['frames'], synth_name=case['synth'], params=params)
    seed = int(params.get('seed', 1337))
    rng = np.random.default_rng(seed)
    uniform = []
    normals = []
    for n in notes:
        if case['synth'] == 'kit' or n.channel == 9:
            hit = 0.65 if n.pitch in (46, 49, 57) else 0.35
            normals.append(np.random.default_rng(seed + n.pitch).standard_normal(int(hit * daw.S)).tolist())
        elif case['synth'] == 'pluck':
            period = max(2, int(round(daw.S / max(20.0, daw._midi_hz(n.pitch)))))
            uniform.extend(rng.uniform(-1.0, 1.0, period).tolist())
    out.append({'audio': base64.b64encode(np.ascontiguousarray(buf, dtype='<f4').tobytes()).decode('ascii'), 'uniform': uniform, 'normals': normals, 'rate': daw.S})
json.dump(out, sys.stdout)
`;

function engineRender(cases) {
  return new Promise((resolve, reject) => {
    const child = execFile(findPython(), ['-c', ENGINE, join(repoRoot, 'Tools')], { maxBuffer: 256 * 1024 * 1024, timeout: 120000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolve(JSON.parse(stdout));
    });
    child.stdin.end(JSON.stringify(cases));
  });
}

function previewRender(c, draws, rate) {
  const frames = c.frames;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const spb = 60 / c.bpm;
  const controls = synth.channelControls({
    wheel: (c.controls || []).filter((e) => e.kind === 'pitchwheel').map((e) => ({ beat: e.beat, ch: e.ch, pitch: e.pitch })),
    cc: (c.controls || []).filter((e) => e.kind === 'control_change').map((e) => ({ beat: e.beat, ch: e.ch, control: e.control, value: e.value })),
  }, spb);
  let u = 0;
  const uniform = () => draws.uniform[u++];
  let hit = 0;
  for (const n of c.notes) {
    const start = n.beat * spb;
    const i0 = Math.max(0, synth.roundHalfEven(start * rate));
    if (i0 >= frames) continue;
    let voice;
    if (c.synth === 'kit' || (n.ch || 0) === 9) {
      const list = draws.normals[hit++];
      let k = 0;
      voice = synth.renderDrumHit({ pitch: n.pitch, velocity: n.vel, sampleRate: rate, normal: () => list[k++] });
    } else {
      voice = synth.renderSynthNote({ name: c.synth, pitch: n.pitch, velocity: n.vel, channel: n.ch || 0, startSec: start, durSec: n.dur * spb, sampleRate: rate, params: c.params || {}, controls, uniform, maxFrames: frames - i0 });
    }
    const count = Math.min(voice.left.length, frames - i0);
    for (let i = 0; i < count; i += 1) {
      left[i0 + i] = left[i0 + i] + voice.left[i];
      right[i0 + i] = right[i0 + i] + voice.right[i];
    }
  }
  return [left, right];
}

const dbfs = (value) => (value > 0 ? 20 * Math.log10(value) : -Infinity);

const CASES = [
  { label: 'sine middle C', synth: 'sine', notes: [{ beat: 0.5, dur: 1, pitch: 60, vel: 100 }] },
  { label: 'triangle', synth: 'triangle', notes: [{ beat: 0, dur: 0.75, pitch: 67, vel: 90 }] },
  { label: 'square high', synth: 'square', notes: [{ beat: 0.25, dur: 0.5, pitch: 84, vel: 110 }] },
  { label: 'saw chord', synth: 'saw', notes: [{ beat: 0, dur: 1, pitch: 57, vel: 96 }, { beat: 0, dur: 1, pitch: 64, vel: 80 }] },
  { label: 'sub bass', synth: 'sub_bass', notes: [{ beat: 0, dur: 1.5, pitch: 36, vel: 120 }] },
  { label: 'pad overlap', synth: 'pad', notes: [{ beat: 0, dur: 2, pitch: 60, vel: 70 }, { beat: 1, dur: 2, pitch: 64, vel: 70 }] },
  { label: 'pluck sequence', synth: 'pluck', notes: [{ beat: 0, dur: 0.5, pitch: 57, vel: 100 }, { beat: 1, dur: 1, pitch: 76, vel: 64 }] },
  { label: 'kit', synth: 'kit', notes: [36, 38, 39, 42, 46, 49, 45].map((pitch, i) => ({ beat: i * 0.5, dur: 0.25, pitch, vel: 100 - i * 5 })) },
  { label: 'drum channel on a pluck track', synth: 'pluck', notes: [{ beat: 0, dur: 0.25, pitch: 36, vel: 110, ch: 9 }, { beat: 0.5, dur: 0.5, pitch: 60, vel: 100 }] },
  { label: 'pitch wheel and expression', synth: 'sine', notes: [{ beat: 0, dur: 2, pitch: 69, vel: 100 }],
    controls: [{ beat: 0.5, kind: 'pitchwheel', ch: 0, pitch: 4096 }, { beat: 1, kind: 'pitchwheel', ch: 0, pitch: -8192 }, { beat: 0, kind: 'control_change', ch: 0, control: 11, value: 127 }, { beat: 1, kind: 'control_change', ch: 0, control: 11, value: 40 }] },
  { label: 'engine attack and release params', synth: 'saw', params: { attack_s: 0.05, release_s: 0.4 }, notes: [{ beat: 0, dur: 0.5, pitch: 48, vel: 127 }] },
].map((c) => ({ bpm: 120, frames: 48000 * 2, ...c }));

test('preview voices null against the engine print of the same notes', async () => {
  const printed = await engineRender(CASES);
  const results = [];
  for (const [index, c] of CASES.entries()) {
    const ref = new Float32Array(Buffer.from(printed[index].audio, 'base64').buffer.slice(0));
    const [left, right] = previewRender(c, printed[index], printed[index].rate);
    let peak = 0;
    let residual = 0;
    for (let i = 0; i < c.frames; i += 1) {
      peak = Math.max(peak, Math.abs(ref[2 * i]), Math.abs(ref[2 * i + 1]));
      residual = Math.max(residual, Math.abs(ref[2 * i] - left[i]), Math.abs(ref[2 * i + 1] - right[i]));
    }
    results.push({ label: c.label, peak_dbfs: dbfs(peak), residual_dbfs: dbfs(residual), relative_db: dbfs(residual) - dbfs(peak) });
  }
  if (process.env.PAWMUSIC_PREVIEW_PARITY_OUT) console.log(JSON.stringify(results, null, 1));
  for (const r of results) {
    assert.ok(r.peak_dbfs > -40, r.label + ' rendered silence in the engine: ' + JSON.stringify(r));
    assert.ok(r.relative_db < -100, r.label + ' preview differs from the engine print: ' + JSON.stringify(r));
  }
});

const PLUCK_NOTES = [36, 57, 76, 84, 94, 96].map((pitch, i) => ({ beat: i * 0.25, dur: 0.5, pitch, vel: 100 - i * 6 }));
const TUNING_CASES = [44100, 48000, 96000].flatMap((rate) => [undefined, 'original', 'tuned'].map((tuning) => ({
  label: 'pluck ' + (tuning || 'without a tuning') + ' at ' + rate, synth: 'pluck', rate, bpm: 120, frames: rate * 2,
  params: tuning ? { tuning } : {}, notes: PLUCK_NOTES,
})));

test('the live pluck nulls against the engine in both tunings at 44.1, 48 and 96 kHz', async () => {
  const printed = await engineRender(TUNING_CASES);
  const audio = [];
  for (const [index, c] of TUNING_CASES.entries()) {
    const ref = new Float32Array(Buffer.from(printed[index].audio, 'base64').buffer.slice(0));
    const [left, right] = previewRender(c, printed[index], c.rate);
    let peak = 0;
    let residual = 0;
    for (let i = 0; i < c.frames; i += 1) {
      peak = Math.max(peak, Math.abs(ref[2 * i]), Math.abs(ref[2 * i + 1]));
      residual = Math.max(residual, Math.abs(ref[2 * i] - left[i]), Math.abs(ref[2 * i + 1] - right[i]));
    }
    if (process.env.PAWMUSIC_PREVIEW_PARITY_OUT) console.log(c.label, dbfs(peak), dbfs(residual));
    assert.ok(dbfs(peak) > -40, c.label + ' rendered silence in the engine');
    assert.ok(dbfs(residual) - dbfs(peak) < -100, c.label + ' preview differs from the engine print by ' + dbfs(residual) + ' dBFS');
    audio.push(ref);
  }
  for (let r = 0; r < TUNING_CASES.length; r += 3) {
    assert.deepEqual(audio[r], audio[r + 1], 'no stored tuning must sound like the original loop');
    assert.notDeepEqual(audio[r], audio[r + 2], 'the tuned value must change the sound');
  }
});

test('support follows the engine: built-in synths without effects or clips', () => {
  assert.equal(synth.previewSupport({ kind: 'midi', engine: { type: 'synth', name: 'pad' } }).ok, true);
  assert.equal(synth.previewSupport({ kind: 'midi', engine: { type: 'synth', name: 'kit' }, fx: [] }).ok, true);
  assert.equal(synth.previewSupport({ kind: 'midi' }).name, 'pluck');
  assert.deepEqual(synth.previewSupport({ kind: 'midi', engine: { type: 'vst3', path: 'x.vst3' } }), { ok: false, reason: 'VST3 instrument' });
  assert.equal(synth.previewSupport({ kind: 'midi', engine: { type: 'sfz', path: 'x.sfz' } }).reason, 'SFZ instrument');
  assert.equal(synth.previewSupport({ kind: 'midi', engine: { type: 'paw', name: 'Cedar' } }).reason, 'pawmusic instrument');
  assert.equal(synth.previewSupport({ kind: 'midi', engine: { type: 'synth', name: 'saw' }, fx: [{ type: 'reverb' }] }).reason, 'track effects');
  assert.equal(synth.previewSupport({ kind: 'midi', engine: { type: 'synth', name: 'saw' }, clips: [{ start_bar: 0 }] }).reason, 'clips');
  assert.equal(synth.previewSupport({ kind: 'stem', engine: { type: 'audio' } }).ok, false);
});
