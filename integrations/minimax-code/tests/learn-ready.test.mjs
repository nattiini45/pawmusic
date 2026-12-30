import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSteps } from '../miniapp/client/learn-steps.mjs';
import { expectations, judgeControl, judgeModel, judgeNotes, newestFor, RELOAD_MS, studioSettled } from '../miniapp/client/learn-ready.mjs';

const at = '2026-12-21T08:00:00.000Z';
const fader = (seq, txn, before, after) => [
  { seq, txn, kind: 'action', source: 'studio', surface: 'mcp', action: 'track.update', phase: 'started', at, songId: 'demo', args: {} },
  { seq: seq + 1, txn, kind: 'action', source: 'studio', surface: 'mcp', action: 'track.update', phase: 'finished', ok: true, at, songId: 'demo', args: {}, changes: [{ path: ['tracks', 'keys', 'gain_db'], before, after }] },
];
const song = (gain) => ({ tracks: { keys: { gain_db: gain }, pad: { pan: 0.2 } } });

test('a value step is ready only once the loaded song holds its after-value', () => {
  const [step] = buildSteps(fader(1, 'a', -8, -11));
  const expect = expectations(step).get(JSON.stringify({ kind: 'fader', track: 'keys' }));
  assert.deepEqual(expect, { path: ['tracks', 'keys', 'gain_db'], after: -11, checks: [{ path: ['tracks', 'keys', 'gain_db'], after: -11 }] });
  assert.deepEqual(judgeModel({ expect, song: song(-8), fresh: true }), { state: 'wait', reason: 'reload' });
  assert.deepEqual(judgeModel({ expect, song: song(-11), fresh: true }), { state: 'ready' });
  assert.deepEqual(judgeModel({ expect, song: song(-9), fresh: false }), { state: 'changed', now: -9 });
});

test('an older step is never waited for once a newer step changed the same control', () => {
  const steps = buildSteps([...fader(1, 'a', -8, -11), ...fader(3, 'b', -11, -14)]);
  const target = steps[0].targets[0];
  assert.equal(newestFor(steps, target).key, 'b');
  assert.equal(newestFor([steps[0]], target).key, 'a');
  assert.ok(RELOAD_MS >= 5000);
});

test('Studio counts as settled only with the song, the roll notes and the render lanes loaded', () => {
  assert.deepEqual(studioSettled({ song: null }), { settled: false, reason: 'song' });
  assert.deepEqual(studioSettled({ song: {}, midiTrack: 'keys', midiLoaded: false }), { settled: false, reason: 'roll' });
  assert.deepEqual(studioSettled({ song: {}, midiTrack: 'keys', midiLoaded: true, tag: 'mix', renderLoaded: true, lanesLoaded: false }), { settled: false, reason: 'render' });
  assert.deepEqual(studioSettled({ song: {}, midiTrack: '', tag: '' }), { settled: true, reason: null });
  assert.deepEqual(studioSettled({ song: {}, midiTrack: 'keys', midiLoaded: true, tag: 'mix', renderLoaded: true, lanesLoaded: true }), { settled: true, reason: null });
});

test('a note step waits for the roll to hold the raised note and drop the old one', () => {
  const diff = { added: [], removed: [], moved: [], velocity: [], resized: [], transposed: [{ before: { beat: 8, dur: 1, pitch: 70, vel: 90 }, after: { beat: 8, dur: 1, pitch: 72, vel: 90 } }], addedCount: 0, removedCount: 0, movedCount: 0, velocityCount: 0, resizedCount: 0, transposedCount: 1, span: { firstBeat: 8, lastBeat: 9, low: 70, high: 72 }, beforeCount: 2, afterCount: 2 };
  const [step] = buildSteps([{ seq: 1, txn: 'n', kind: 'action', source: 'studio', action: 'midi', phase: 'finished', ok: true, at, songId: 'demo', args: {}, notes: { keys: diff } }]);
  const expect = expectations(step).get(JSON.stringify(step.targets[0]));
  assert.deepEqual(expect.notes.present, [{ beat: 8, dur: 1, pitch: 72, vel: 90 }]);
  assert.deepEqual(judgeNotes({ expect, roll: { loaded: false, notes: [] }, fresh: true }), { state: 'wait', reason: 'roll' });
  assert.deepEqual(judgeNotes({ expect, roll: { loaded: true, notes: [{ beat: 8, dur: 1, pitch: 70 }] }, fresh: true }), { state: 'wait', reason: 'reload' });
  assert.deepEqual(judgeNotes({ expect, roll: { loaded: true, notes: [{ beat: 0, dur: 1, pitch: 60 }, { beat: 8.00001, dur: 1, pitch: 72 }] }, fresh: true }), { state: 'ready' });
  assert.deepEqual(judgeNotes({ expect, roll: { loaded: true, notes: [{ beat: 8, dur: 1, pitch: 74 }] }, fresh: false }), { state: 'changed' });
});

test('a control is pointed at only once it shows the loaded value', () => {
  assert.deepEqual(judgeControl({ shown: -8, model: -11, step: 0.5 }), { state: 'wait', reason: 'control' });
  assert.deepEqual(judgeControl({ shown: -11, model: -11, step: 0.5 }), { state: 'ready' });
  assert.deepEqual(judgeControl({ shown: -11.2, model: -11.25, step: 0.1 }), { state: 'ready' });
  assert.deepEqual(judgeControl({ shown: -60, model: undefined, min: -60, kind: 'send' }), { state: 'ready' });
  assert.deepEqual(judgeControl({ shown: -12, model: undefined, min: -60, kind: 'send' }), { state: 'wait', reason: 'control' });
  assert.deepEqual(judgeControl({ shown: NaN, model: -11 }), { state: 'ready' });
});

test('an automation lane step expects its exact points', () => {
  const points = [[7.5, -11], [8, -14], [16, -14]];
  const [step] = buildSteps([{ seq: 1, txn: 'g', kind: 'action', source: 'studio', action: 'track.automation', phase: 'finished', ok: true, at, songId: 'demo', args: {}, changes: [{ path: ['tracks', 'keys', 'automation', 'gain_db'], before: undefined, after: points }] }], { faders: { keys: -11 } });
  const expect = expectations(step).get(JSON.stringify(step.targets[0]));
  assert.deepEqual(expect.after, points);
  assert.equal(judgeModel({ expect, song: { tracks: { keys: { automation: { gain_db: points } } } }, fresh: true }).state, 'ready');
  assert.equal(judgeModel({ expect, song: { tracks: { keys: {} } }, fresh: true }).state, 'wait');
});

const noteStep = (seq, txn, change) => ({ seq, txn, kind: 'action', source: 'studio', action: 'midi', phase: 'finished', ok: true, at, songId: 'demo', args: {}, notes: { keys: { added: [], removed: [], moved: [], velocity: [], resized: [], transposed: [], addedCount: 0, removedCount: 0, movedCount: 0, velocityCount: 0, resizedCount: 0, transposedCount: 0, beforeCount: 2, afterCount: 2, ...change } } });

test('a later step on the same notes or lane supersedes an older one that landed elsewhere', () => {
  const up = (from, to) => ({ transposed: [{ before: { beat: 8, dur: 1, pitch: from, vel: 90 }, after: { beat: 8, dur: 1, pitch: to, vel: 90 } }], transposedCount: 1, span: { firstBeat: 8, lastBeat: 9, low: Math.min(from, to), high: Math.max(from, to) } });
  const notes = buildSteps([noteStep(1, 'c-d', up(60, 62)), noteStep(2, 'd-e', up(62, 64))]);
  assert.notEqual(JSON.stringify(notes[0].targets[0]), JSON.stringify(notes[1].targets[0]));
  assert.equal(newestFor(notes, notes[0].targets[0]).key, 'd-e');
  const lane = (seq, txn, points) => ({ seq, txn, kind: 'action', source: 'studio', action: 'track.automation', phase: 'finished', ok: true, at, songId: 'demo', args: {}, changes: [{ path: ['tracks', 'keys', 'automation', 'gain_db'], before: undefined, after: points }] });
  const lanes = buildSteps([lane(1, 'early', [[1, -11], [2, -14]]), lane(2, 'late', [[9, -11], [12, -14]])], { faders: { keys: -11 } });
  assert.equal(newestFor(lanes, lanes[0].targets[0]).key, 'late');
});

test('an effects change and a removed send wait until Studio shows them', () => {
  const step = (change) => buildSteps([{ seq: 1, txn: 'x', kind: 'action', source: 'studio', action: 'track.update', phase: 'finished', ok: true, at, songId: 'demo', args: {}, changes: [change] }])[0];
  const fx = step({ path: ['tracks', 'keys', 'fx'], before: [], after: [{ fx: 'eq', low_db: -3 }] });
  const fxExpect = expectations(fx).get(JSON.stringify(fx.targets[0]));
  assert.ok(fxExpect, 'an effects step has a check');
  assert.equal(judgeModel({ expect: fxExpect, song: { tracks: { keys: { fx: [] } } }, fresh: true }).state, 'wait');
  assert.equal(judgeModel({ expect: fxExpect, song: { tracks: { keys: { fx: [{ fx: 'eq', low_db: -3 }] } } }, fresh: true }).state, 'ready');
  const off = step({ path: ['tracks', 'keys', 'sends', 'room'], before: -12, after: undefined });
  const offExpect = expectations(off).get(JSON.stringify(off.targets[0]));
  assert.ok(offExpect, 'a removed send has a check');
  assert.equal(judgeModel({ expect: offExpect, song: { tracks: { keys: { sends: { room: -12 } } } }, fresh: true }).state, 'wait');
  assert.equal(judgeModel({ expect: offExpect, song: { tracks: { keys: { sends: {} } } }, fresh: true }).state, 'ready');
});

test('a velocity edit waits for the roll to show the new velocity', () => {
  const [step] = buildSteps([noteStep(1, 'v', { velocity: [{ before: { beat: 8, dur: 1, pitch: 70, vel: 90 }, after: { beat: 8, dur: 1, pitch: 70, vel: 60 } }], velocityCount: 1, span: { firstBeat: 8, lastBeat: 9, low: 70, high: 70 } })]);
  const expect = expectations(step).get(JSON.stringify(step.targets[0]));
  assert.deepEqual(judgeNotes({ expect, roll: { loaded: true, notes: [{ beat: 8, dur: 1, pitch: 70, vel: 90 }] }, fresh: true }), { state: 'wait', reason: 'reload' });
  assert.deepEqual(judgeNotes({ expect, roll: { loaded: true, notes: [{ beat: 8, dur: 1, pitch: 70, vel: 60 }] }, fresh: true }), { state: 'ready' });
});
