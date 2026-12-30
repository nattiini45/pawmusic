import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

let studio;
let temp;
let songDir;
let python;

before(async () => {
  temp = await tempDir('pawmusic-api-');
  python = findPython();
  songDir = join(temp, 'song');
  await makeSong({
    python,
    root: songDir,
    name: 'demo',
    tracks: [
      {
        id: 'keys',
        notes: [
          { beat: 0.13, dur: 0.5, pitch: 72, vel: 100, ch: 0, track: 0 },
          { beat: 0.62, dur: 0.4, pitch: 48, vel: 90, ch: 0, track: 0 },
        ],
        fx: [{ fx: 'Reverb', room_size: 0.4 }],
      },
    ],
  });
  await writeFile(join(songDir, 'ref.wav'), 'RIFF0000WAVE', 'utf8');
  studio = await startStudio({
    dataDir: join(temp, 'data'),
    engine: repoRoot,
    songs: [{ id: 'demo', dir: songDir }],
    python,
  });
});

after(async () => {
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('GET and POST /api/track/automation round-trip curves', async () => {
  const empty = await get(studio.base, '/api/track/automation?id=demo&track=keys');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.automation, {});

  const automation = {
    gain_db: [[0, -3], [8, 0]],
    pan: [[0, -0.5], [4, 0.5]],
    sends: { room: [[0, -6], [8, -12]] },
    fx: [{ stage: 0, param: 'wet_level', points: [[0, 0.2], [8, 0.6]] }],
  };
  const saved = await post(studio.base, '/api/track/automation', { id: 'demo', track: 'keys', automation });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.track.automation, automation);

  const loaded = await get(studio.base, '/api/track/automation?id=demo&track=keys');
  assert.equal(loaded.status, 200);
  assert.deepEqual(loaded.data.automation, automation);

  const song = await get(studio.base, '/api/song?id=demo');
  assert.deepEqual(song.data.song.tracks.keys.automation, automation);

  const clamped = await post(studio.base, '/api/track/automation', { id: 'demo', track: 'keys', automation: { gain_db: [[0, -3]], pan: [[0, 2], [4, -2]] } });
  assert.equal(clamped.status, 200);
  assert.deepEqual(clamped.data.track.automation.pan, [[0, 1], [4, -1]]);
  assert.deepEqual(clamped.data.track.automation.gain_db, [[0, -3]]);

  const bad = await post(studio.base, '/api/track/automation', { id: 'demo', track: 'keys', automation: { pan: [[0, 'loud']] } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'invalid_value');
});

test('POST /api/song/loop stores loop bounds', async () => {
  const saved = await post(studio.base, '/api/song/loop', { id: 'demo', loop: { enabled: true, start_bar: 1, end_bar: 4, tail_wrap_s: 1.25 } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.loop.enabled, true);
  assert.equal(saved.data.loop.start_bar, 1);
  assert.equal(saved.data.loop.end_bar, 4);
  assert.equal(saved.data.loop.tail_wrap_s, 1.25);

  const song = await get(studio.base, '/api/song?id=demo');
  assert.equal(song.data.song.loop.enabled, true);
  assert.equal(song.data.song.loop.end_bar, 4);

  const bad = await post(studio.base, '/api/song/loop', { id: 'demo', loop: { surprise: 1 } });
  assert.equal(bad.status, 400);
});

test('POST /api/song/master updates and validates the master section', async () => {
  const saved = await post(studio.base, '/api/song/master', {
    id: 'demo',
    master: {
      gain_db: -2,
      normalize: true,
      fx: [{ fx: 'Limiter', threshold_db: -1, release_ms: 80 }],
      loudness_target_lufs: -14,
      true_peak_ceiling_dbtp: -1.5,
      reference: { path: 'ref.wav', match: ['rms'], amount: 0.5 },
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.master.gain_db, -2);
  assert.equal(saved.data.master.ceiling_db, -1);
  assert.equal(saved.data.master.normalize, true);
  assert.equal(saved.data.master.loudness_target_lufs, -14);
  assert.equal(saved.data.master.true_peak_ceiling_dbtp, -1.5);
  assert.deepEqual(saved.data.master.fx, [{ fx: 'Limiter', threshold_db: -1, release_ms: 80 }]);
  assert.deepEqual(saved.data.master.reference, { path: 'ref.wav', match: ['rms'], amount: 0.5 });

  const song = await get(studio.base, '/api/song?id=demo');
  assert.deepEqual(song.data.song.master.reference, { path: 'ref.wav', match: ['rms'], amount: 0.5 });
  assert.equal(song.data.song.master.normalize, true);

  const unknown = await post(studio.base, '/api/song/master', { id: 'demo', master: { bogus: 1 } });
  assert.equal(unknown.status, 400);
  const missingRef = await post(studio.base, '/api/song/master', { id: 'demo', master: { reference: { path: 'nope.wav', match: ['rms'], amount: 0.2 } } });
  assert.equal(missingRef.status, 400);
});

test('GET and POST /api/master/reference read, set and clear the reference', async () => {
  const current = await get(studio.base, '/api/master/reference?id=demo');
  assert.equal(current.status, 200);
  assert.deepEqual(current.data.reference, { path: 'ref.wav', match: ['rms'], amount: 0.5 });

  const saved = await post(studio.base, '/api/master/reference', { id: 'demo', path: 'ref.wav', match: ['spectrum', 'width'], amount: 0.25 });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.reference, { path: 'ref.wav', match: ['spectrum', 'width'], amount: 0.25 });

  const cleared = await post(studio.base, '/api/master/reference', { id: 'demo', path: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.reference, null);
  const after = await get(studio.base, '/api/master/reference?id=demo');
  assert.equal(after.data.reference, null);

  const bad = await post(studio.base, '/api/master/reference', { id: 'demo', path: 'ref.wav', match: ['loudness'] });
  assert.equal(bad.status, 400);
});

test('bypass flags round-trip through track and master effect routes', async () => {
  const saved = await post(studio.base, '/api/track/fx', {
    id: 'demo',
    track: 'keys',
    fx: [
      { fx: 'Reverb', room_size: 0.4 },
      { fx: 'Gain', gain_db: -3, bypass: true },
    ],
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.track.fx, [
    { fx: 'Reverb', room_size: 0.4 },
    { fx: 'Gain', gain_db: -3, bypass: true },
  ]);
  const song = await get(studio.base, '/api/song?id=demo');
  assert.deepEqual(song.data.song.tracks.keys.fx, saved.data.track.fx);

  const master = await post(studio.base, '/api/song/master', {
    id: 'demo',
    master: { fx: [{ fx: 'Limiter', threshold_db: -1, release_ms: 80, bypass: true }] },
  });
  assert.equal(master.status, 200);
  assert.deepEqual(master.data.master.fx, [{ fx: 'Limiter', threshold_db: -1, release_ms: 80, bypass: true }]);

  const bad = await post(studio.base, '/api/track/fx', {
    id: 'demo',
    track: 'keys',
    fx: [{ fx: 'Gain', gain_db: -3, bypass: 'yes' }],
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'invalid_value');
});

test('GET /api/measure answers from the receipt and does not render', async () => {
  const renders = join(songDir, 'renders', 'studio');
  await mkdir(renders, { recursive: true });
  const receipt = {
    tag: 'studio',
    loudness: { integrated_lufs: -14.2, lra: 4.1, true_peak_dbtp: -1.1, max_momentary: -12.0, max_short_term: -13.0 },
    track_stats: { keys: { peak_dbfs: -3.5, rms_dbfs: -18.2 } },
    master_peak_dbfs: -1.2,
    master_rms_dbfs: -14.4,
  };
  await writeFile(join(renders, 'render_receipt.json'), JSON.stringify(receipt), 'utf8');

  const measured = await get(studio.base, '/api/measure?id=demo&tag=studio');
  assert.equal(measured.status, 200);
  assert.deepEqual(measured.data.loudness, receipt.loudness);
  assert.deepEqual(measured.data.tracks, receipt.track_stats);
  assert.deepEqual(measured.data.master, { peak_dbfs: -1.2, rms_dbfs: -14.4 });

  const missing = await get(studio.base, '/api/measure?id=demo&tag=never-rendered');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error.code, 'render_missing');
  await assert.rejects(() => readFile(join(songDir, 'renders', 'never-rendered', 'render_receipt.json')));
  await assert.rejects(() => readFile(join(songDir, 'renders', 'studio', 'master.wav')));
});

test('GET /api/fx/schema introspects allowed Pedalboard effects', async () => {
  const response = await get(studio.base, '/api/fx/schema');
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(response.data));
  const names = response.data.map((entry) => entry.fx);
  assert.ok(names.includes('Reverb'));
  assert.ok(names.includes('Limiter'));
  assert.ok(names.includes('HighpassFilter'));
  assert.ok(!names.includes('VST3Plugin'));
  assert.ok(!names.includes('Chain'));
  assert.ok(!names.includes('Pedalboard'));
  for (const effect of response.data) {
    assert.equal(typeof effect.fx, 'string');
    assert.ok(Array.isArray(effect.params));
    for (const param of effect.params) {
      for (const key of ['name', 'type', 'min', 'max', 'default', 'step']) {
        assert.ok(Object.prototype.hasOwnProperty.call(param, key), effect.fx + ' parameter is missing ' + key);
      }
      assert.equal(typeof param.name, 'string');
      assert.equal(typeof param.type, 'string');
    }
  }
  const reverb = response.data.find((entry) => entry.fx === 'Reverb');
  const room = reverb.params.find((param) => param.name === 'room_size');
  assert.equal(room.type, 'number');
  assert.equal(room.min, 0);
  assert.equal(room.max, 1);
  assert.equal(room.default, 0.5);
  assert.equal(room.step, 0.01);
  const limiter = response.data.find((entry) => entry.fx === 'Limiter');
  const threshold = limiter.params.find((param) => param.name === 'threshold_db');
  assert.equal(threshold.default, -10);
  const ladder = response.data.find((entry) => entry.fx === 'LadderFilter');
  const mode = ladder.params.find((param) => param.name === 'mode');
  assert.equal(mode.type, 'enum');
  assert.ok(Array.isArray(mode.options) && mode.options.includes('LPF12'));
  // What Live's copy takes is the engine's own layout, where the mode has a slot ahead of the settings.
  assert.deepEqual([...ladder.lead, ...Object.values(ladder.defaults)], [0, 200, 0, 1]);
  // Effects without a WASM implementation (FFmpeg-only and Mix, whose KIND is -1) must not expose a live kind.
  const mix = response.data.find((entry) => entry.fx === 'Mix');
  assert.equal(mix.kind, undefined);
  for (const entry of response.data) {
    if (entry.kind !== undefined) assert.ok(Number.isInteger(entry.kind) && entry.kind >= 0, entry.fx + ' kind must be >= 0');
  }
});

test('GET /api/fx/presets lists builtin and file chains', async () => {
  const response = await get(studio.base, '/api/fx/presets');
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(response.data));
  const names = response.data.map((entry) => entry.name);
  for (const wanted of ['builtin:room', 'builtin:hall', 'builtin:plate', 'Hearth', 'Longhall']) {
    assert.ok(names.includes(wanted), 'missing preset ' + wanted);
  }
  for (const entry of response.data) {
    assert.equal(typeof entry.name, 'string');
    assert.ok(Array.isArray(entry.chain));
    assert.ok(entry.chain.length > 0);
    assert.equal(typeof entry.chain[0].fx, 'string');
  }
});

test('POST /api/midi/ops quantizes, transposes, humanizes, splits and merges a track', async () => {
  const quantized = await post(studio.base, '/api/midi/ops', { id: 'demo', track: 'keys', op: 'quantize', args: { grid: 0.25, strength: 1, swing: 0 } });
  assert.equal(quantized.status, 200);
  assert.equal(quantized.data.notes.length, 2);
  const byPitch = Object.fromEntries(quantized.data.notes.map((note) => [note.pitch, note]));
  assert.equal(byPitch[72].beat, 0.25);
  assert.equal(byPitch[48].beat, 0.5);
  for (const note of quantized.data.notes) {
    for (const key of ['beat', 'dur', 'pitch', 'vel', 'ch', 'track']) assert.ok(Object.prototype.hasOwnProperty.call(note, key));
  }

  const up = await post(studio.base, '/api/midi/ops', { id: 'demo', track: 'keys', op: 'transpose', args: { semitones: 12 } });
  assert.equal(up.status, 200);
  assert.deepEqual(up.data.notes.map((note) => note.pitch).sort((a, b) => a - b), [60, 84]);

  const down = await post(studio.base, '/api/midi/ops', { id: 'demo', track: 'keys', op: 'transpose', args: { semitones: -12 } });
  assert.equal(down.status, 200);
  assert.deepEqual(down.data.notes.map((note) => note.pitch).sort((a, b) => a - b), [48, 72]);
  const beforeHumanize = JSON.stringify(down.data.notes);

  const humanized = await post(studio.base, '/api/midi/ops', { id: 'demo', track: 'keys', op: 'humanize', args: { timing_beats: 0.02, vel_jitter: 5, seed: 7 } });
  assert.equal(humanized.status, 200);
  assert.equal(humanized.data.notes.length, 2);
  assert.notEqual(JSON.stringify(humanized.data.notes), beforeHumanize);

  const split = await post(studio.base, '/api/midi/ops', { id: 'demo', track: 'keys', op: 'split', args: { mode: 'pitch', split_pitch: 60 } });
  assert.equal(split.status, 200);
  assert.equal(split.data.notes.length, 1);
  assert.equal(split.data.notes[0].pitch, 48);
  assert.deepEqual(split.data.created, ['keys_treble']);
  const song = await get(studio.base, '/api/song?id=demo');
  assert.ok(song.data.song.tracks.keys_treble);
  assert.equal(song.data.song.tracks.keys_treble.kind, 'midi');
  const treble = await get(studio.base, '/api/midi?id=demo&track=keys_treble');
  assert.equal(treble.data.to_json.notes.length, 1);
  assert.equal(treble.data.to_json.notes[0].pitch, 72);

  const merged = await post(studio.base, '/api/midi/ops', { id: 'demo', track: 'keys', op: 'merge', args: { tracks: ['keys_treble'] } });
  assert.equal(merged.status, 200);
  assert.equal(merged.data.notes.length, 2);
  assert.deepEqual(merged.data.notes.map((note) => note.pitch).sort((a, b) => a - b), [48, 72]);
  const afterMerge = await get(studio.base, '/api/midi?id=demo&track=keys');
  assert.equal(afterMerge.data.to_json.notes.length, 2);

  const bad = await post(studio.base, '/api/midi/ops', { id: 'demo', track: 'keys', op: 'explode', args: {} });
  assert.equal(bad.status, 400);
});

test('sections, undo/redo and snapshot restore work with the real engine', async () => {
  await rm(join(songDir, 'ref.wav'), { force: true });
  await rm(join(songDir, 'renders'), { recursive: true, force: true });
  const saved = await post(studio.base, '/api/song/sections', {
    id: 'demo',
    sections: [
      { id: 'chorus', name: 'Chorus', start_bar: 4, end_bar: 8, color: '#ff8844' },
      { id: 'intro', name: 'Intro', start_bar: 0, end_bar: 4, color: '#6b8cff' },
    ],
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.sections.map((section) => section.id), ['intro', 'chorus']);

  const loaded = await get(studio.base, '/api/song/sections?id=demo');
  assert.deepEqual(loaded.data.sections, saved.data.sections);

  const undone = await post(studio.base, '/api/undo', { id: 'demo' });
  assert.equal(undone.status, 200);
  assert.equal(undone.data.state.action, 'undo');
  assert.deepEqual(undone.data.state.song.sections, []);

  const redone = await post(studio.base, '/api/redo', { id: 'demo' });
  assert.equal(redone.status, 200);
  assert.equal(redone.data.state.action, 'redo');
  assert.deepEqual(redone.data.state.song.sections.map((section) => section.id), ['intro', 'chorus']);

  const snap = await post(studio.base, '/api/snapshot', { id: 'demo', message: 'api test checkpoint' });
  assert.equal(snap.status, 200);
  const snapshots = await get(studio.base, '/api/snapshots?id=demo');
  assert.equal(snapshots.status, 200);
  assert.ok(Array.isArray(snapshots.data.snapshots));
  assert.ok(snapshots.data.snapshots.length >= 1);
  const latest = snapshots.data.snapshots[0];
  assert.ok(latest.commit.startsWith(snap.data.commit) || snap.data.commit.startsWith(latest.commit));
  assert.equal(latest.ref, latest.commit);
  assert.equal(latest.subject, 'api test checkpoint');
  assert.equal(typeof snapshots.data.branch, 'string');
  assert.ok(snapshots.data.branch.length > 0);
  const restored = await post(studio.base, '/api/snapshot/restore', { id: 'demo', ref: 'main' });
  assert.equal(restored.status, 200);
  assert.equal(typeof restored.data.commit, 'string');
  assert.ok(restored.data.commit.length > 0);
});
