import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ABSwitch } from '../miniapp/client/ab-switch.js';
import { pairedLevels, Listen, measurement } from '../miniapp/client/follow-core.js';

test('reversing a fade halfway keeps the two gains complementary, including at the turn', () => {
  const output = {};
  const ramps = [];
  const context = {
    currentTime: 1,
    createGain() {
      const gain = {
        cancelScheduledValues() {},
        setValueAtTime(value, time) { ramps.push([value, time]); },
        linearRampToValueAtTime(value, time) { ramps.push([value, time]); },
      };
      return { gain, connect(node) { assert.equal(node, output); } };
    },
  };
  const ab = new ABSwitch(context, output, 'before');
  assert.equal(ab.before.gain.value, 1);
  assert.equal(ab.after.gain.value, 0);
  ab.select('after');
  const end = ramps[1][1];
  assert.ok(end > 1 && end < 1.03);
  context.currentTime = (end + 1) / 2;
  ab.select('before');
  assert.ok(Math.abs(ramps[4][0] - 0.5) < 1e-10);
  for (const i of [0, 1, 4, 5]) {
    assert.equal(ramps[i][0] + ramps[i + 2][0], 1);
    assert.equal(ramps[i][1], ramps[i + 2][1]);
  }
  assert.equal(ramps[5][0], 1);
});

test('a tool uses its own saved values on both sides or estimates on both, never a partial set', () => {
  const values = (corr) => ({
    hop: 480,
    lanes: ['one', 'two', 'two'].map((name, i) => ({ name, lane: i === 2 ? 1 : 0, corr: [corr], input: [1] })),
    peaks: [{ name: 'duck', peak: 1, loudest: 2 }],
  });
  const a = values(1);
  const b = values(2);
  b.lanes.pop();
  b.peaks = [];
  const [before, after] = pairedLevels(a, b);
  assert.deepEqual(before.lanes, [a.lanes[0]]);
  assert.deepEqual(after.lanes, [b.lanes[0]]);
  assert.deepEqual(before.peaks, []);
  assert.deepEqual(pairedLevels(a, null), [null, null]);
  assert.equal(a.lanes.length, 3);
});

test('only independent auto-level inputs are measured; links, sends with auto, automation and changed prints matter', () => {
  const stage = { fx: 'paw:eq', id: 'eq' };
  const dry = { fx: 'paw:reverb', id: 'room', auto_level: false };
  const side = {
    tracks: { a: 'a.wav', b: 'b.wav' }, sounds: {},
    song: { bpm: 100, tracks: { a: { fx: [stage, dry] }, b: { fx: [dry] } }, returns: { r: { chain: [dry] } }, master: { mix: 'core' } },
  };
  const changed = (edit) => {
    const other = structuredClone(side);
    edit(other);
    return measurement(other);
  };
  const plan = measurement(side);
  assert.deepEqual(plan.tracks, { a: 'a.wav' });
  assert.deepEqual(plan.song.tracks.a.fx, [stage]);
  assert.deepEqual(changed((s) => { s.song.tracks.b.fx[0].params = { size: 2 }; }), plan);
  assert.notDeepEqual(changed((s) => { s.tracks.a = 'another.wav'; }), plan);
  assert.notDeepEqual(changed((s) => { s.song.tracks.a.fx[0].params = { bands: [] }; }), plan);
  for (const edit of [
    (s) => { s.song.tracks.a.fx[0].link = 'group'; },
    (s) => { s.song.tracks.a.fx[0].key = 'b'; },
    (s) => { s.song.tracks.a.automation = { fx: [{ tool: 'eq' }] }; },
    (s) => { s.song.returns.r.chain[0].auto_level = true; },
  ]) assert.deepEqual(changed(edit).tracks, side.tracks);
});

test('the real core nulls on an identical pair across chunk boundaries, including pre-roll and latency', async () => {
  const bytes = await readFile(new URL('../../../engine/paw-core.wasm', import.meta.url));
  const track = { fx: [{ fx: 'paw:reverb', id: 'room', params: {} }] };
  const data = { song: { bpm: 120, tracks: { tone: track }, master: { mix: 'core' } }, tracks: { tone: 'tone.wav' } };
  const start = 16397;
  const make = () => new Listen(bytes, data, [], null, start, 0);
  const read = (from, length) => Promise.resolve([0, 1].map((c) => Float32Array.from({ length }, (_, k) => Math.cos((from + k) / (17 + c)) * 0.2)));
  const a = make();
  const b = make();
  const all = await a.read(21419, read);
  const one = await b.read(11802, read);
  const two = await b.read(9617, read);
  for (let c = 0; c < 2; c++) {
    assert.ok(all[c].some((x) => Math.abs(x) > 0.05));
    assert.deepEqual(one[c], all[c].slice(0, 11802));
    assert.deepEqual(two[c], all[c].slice(11802));
  }
});
