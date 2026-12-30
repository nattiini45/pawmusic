import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffSong, diffNotes, readMidiNotes, encodeMidiForTest } from '../miniapp/node/learn-diff.mjs';

const song = () => ({
  bpm: 112, bars: 16, key: 'C', time_signature: [4, 4],
  loop: { enabled: false, start_bar: 0, end_bar: null },
  sections: [{ id: 'intro', name: 'Intro', start_bar: 0, end_bar: 4 }],
  returns: { room: { chain: 'builtin:room', gain_db: 0 } },
  master: { gain_db: 0, ceiling_db: -1, fx: [] },
  tracks: {
    keys: { id: 'keys', kind: 'midi', source: 'midi/keys.mid', gain_db: -8, pan: -0.25, mute: false, solo: false, fx: [], sends: {}, automation: {}, engine: { type: 'synth', name: 'pluck' } },
    bass: { id: 'bass', kind: 'midi', source: 'midi/bass.mid', gain_db: -4.5, pan: 0, mute: false, solo: false, fx: [], sends: {}, automation: {}, engine: { type: 'synth', name: 'sub_bass' } },
  },
});

test('a fader move is one change with its exact before and after', () => {
  const a = song();
  const b = song();
  b.tracks.keys.gain_db = -11;
  assert.deepEqual(diffSong(a, b), [{ path: ['tracks', 'keys', 'gain_db'], before: -8, after: -11 }]);
});

test('identical songs have no changes and key order does not matter', () => {
  const a = song();
  const b = Object.fromEntries(Object.entries(song()).reverse());
  assert.deepEqual(diffSong(a, song()), []);
  assert.deepEqual(Object.keys(b)[0], 'tracks');
  assert.deepEqual(diffSong(a, b), []);
});

test('a new send, an added track and a removed track are reported at the right depth', () => {
  const a = song();
  const b = song();
  b.tracks.keys.sends = { room: -12 };
  delete b.tracks.bass;
  b.tracks.pad = { id: 'pad', kind: 'midi', gain_db: -12 };
  const changes = diffSong(a, b);
  assert.deepEqual(changes.find((c) => c.path.join('.') === 'tracks.keys.sends.room'), { path: ['tracks', 'keys', 'sends', 'room'], before: undefined, after: -12 });
  assert.equal(changes.find((c) => c.path.join('.') === 'tracks.bass').after, undefined);
  assert.equal(changes.find((c) => c.path.join('.') === 'tracks.pad').before, undefined);
  assert.equal(changes.length, 3);
});

test('arrays of effect stages and automation points compare as whole values', () => {
  const a = song();
  const b = song();
  b.tracks.keys.fx = [{ fx: 'Compressor', threshold_db: -18 }];
  b.tracks.keys.automation = { gain_db: [[4, -8], [8, -14]] };
  const changes = diffSong(a, b);
  assert.deepEqual(changes.map((c) => c.path.join('.')), ['tracks.keys.automation.gain_db', 'tracks.keys.fx']);
  assert.deepEqual(changes[1].after, [{ fx: 'Compressor', threshold_db: -18 }]);
});

test('diffs are capped and say so', () => {
  const a = { tracks: {} };
  const b = { tracks: {} };
  for (let i = 0; i < 500; i++) b.tracks['t' + i] = { gain_db: i };
  const changes = diffSong(a, b, { limit: 50 });
  assert.equal(changes.length, 51);
  assert.deepEqual(changes[50], { path: [], truncated: 450 });
});

test('a missing song on either side is not a diff', () => {
  assert.deepEqual(diffSong(null, song()), []);
  assert.deepEqual(diffSong(song(), undefined), []);
});

test('MIDI notes are read back as beats, pitch, velocity and duration', () => {
  const bytes = encodeMidiForTest([{ beat: 0, dur: 1, pitch: 60, vel: 90 }, { beat: 2.5, dur: 0.25, pitch: 64, vel: 70 }], 480);
  assert.deepEqual(readMidiNotes(bytes), [{ beat: 0, dur: 1, pitch: 60, vel: 90 }, { beat: 2.5, dur: 0.25, pitch: 64, vel: 70 }]);
});

test('running status, note-on velocity zero and meta events are handled', () => {
  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0];
  const events = [
    0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20,
    0x00, 0x90, 60, 100,
    0x00, 64, 80,
    0x83, 0x60, 60, 0,
    0x00, 64, 0,
    0x00, 0xff, 0x2f, 0x00,
  ];
  const track = [0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, events.length, ...events];
  assert.deepEqual(readMidiNotes(Uint8Array.from([...header, ...track])), [
    { beat: 0, dur: 1, pitch: 60, vel: 100 },
    { beat: 0, dur: 1, pitch: 64, vel: 80 },
  ]);
});

test('broken MIDI bytes read as null, never throw', () => {
  assert.equal(readMidiNotes(Uint8Array.from([1, 2, 3])), null);
  assert.equal(readMidiNotes(Uint8Array.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 1, 0xe0, 0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 40, 0x00, 0x90])), null);
});

test('note diff separates added, removed, moved, transposed and velocity changes', () => {
  const before = [
    { beat: 0, dur: 1, pitch: 60, vel: 90 },
    { beat: 1, dur: 1, pitch: 62, vel: 90 },
    { beat: 2, dur: 1, pitch: 64, vel: 90 },
    { beat: 3, dur: 1, pitch: 65, vel: 90 },
    { beat: 4, dur: 1, pitch: 67, vel: 90 },
  ];
  const after = [
    { beat: 0, dur: 1, pitch: 60, vel: 90 },
    { beat: 1.5, dur: 1, pitch: 62, vel: 90 },
    { beat: 2, dur: 1, pitch: 63, vel: 90 },
    { beat: 3, dur: 1, pitch: 65, vel: 50 },
    { beat: 8, dur: 0.5, pitch: 72, vel: 100 },
  ];
  const d = diffNotes(before, after);
  assert.equal(d.unchanged, 1);
  assert.deepEqual(d.moved, [{ before: before[1], after: after[1] }]);
  assert.deepEqual(d.transposed, [{ before: before[2], after: after[2] }]);
  assert.deepEqual(d.velocity, [{ before: before[3], after: after[3] }]);
  assert.deepEqual(d.removed, [before[4]]);
  assert.deepEqual(d.added, [after[4]]);
  assert.deepEqual(d.span, { firstBeat: 1, lastBeat: 8.5, low: 62, high: 72 });
});

test('note diff of identical lists is empty and has no span', () => {
  const notes = [{ beat: 0, dur: 1, pitch: 60, vel: 90 }];
  const d = diffNotes(notes, notes.map((n) => ({ ...n })));
  assert.equal(d.added.length + d.removed.length + d.moved.length + d.transposed.length + d.velocity.length + d.resized.length, 0);
  assert.equal(d.span, null);
});
