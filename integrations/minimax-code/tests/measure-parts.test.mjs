// The part-by-part measuring must give the values of one pass over the whole song, bit for bit: Live keeps
// them under the song's name and the export plays what it finds there.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { Core, BLOCK } = await import('../miniapp/client/core-host.js');
const { Measure } = await import('../miniapp/client/core-measure.js');
const { Part, split, measureParts } = await import('../miniapp/client/measure-parts.js');
const bytes = readFileSync(join(root, '..', '..', 'engine', 'paw-core.wasm'));

const RATE = 48000;
const SECONDS = 14;
const length = RATE * SECONDS;

// Notes of changing strength in passages of clearly different level, so that the values move.
function stem(seed) {
  let x = seed * 7919 + 1;
  const rand = () => (x = (x * 48271) % 2147483647) / 2147483647;
  const out = [new Float32Array(length), new Float32Array(length)];
  let level = 0.2;
  let hz = 110;
  let strength = 1;
  for (let n = 0; n < length; n += 1) {
    if (n % (RATE * 3 + seed * 4800) === 0) level = [0.03, 0.15, 0.45][Math.floor(rand() * 3)];
    if (n % 12000 === 0) {
      hz = 60 + 900 * rand();
      strength = 0.3 + rand();
    }
    const v = level * strength * Math.exp(-(n % 12000) / 5000) * (Math.sin((2 * Math.PI * hz * n) / RATE) + 0.3 * (rand() - 0.5));
    out[0][n] = v;
    out[1][n] = v * (seed % 2 ? 0.6 : 1);
  }
  return out;
}

const comp = (id, threshold, extra = {}) => ({ fx: 'paw:comp', id, params: { threshold_db: threshold, ratio: 4 }, ...extra });
const eq = (id) => ({ fx: 'paw:eq', id, params: { bands: [{ id: 'b', type: 0, hz: 300, db: -5 }] } });
const BASE = { bpm: 120, bars: 8, time_signature: [4, 4], sound: 3 };
const SONGS = {
  'tools on tracks and a master with a limiter': {
    tracks: { a: { gain_db: -8, pan: -0.3, fx: [eq('e'), comp('c', -30)] }, b: { gain_db: -6, fx: [comp('c', -24)] }, c: { gain_db: -12, pan: 0.5, fx: [] } },
    master: { mix: 'core', limiter: 'true_peak', ceiling_db: -1, fx: [eq('me'), comp('mc', -20)] },
  },
  'returns, sends, solo and a muted track': {
    tracks: { a: { gain_db: -6, sends: { room: -8, echo: -14 }, fx: [comp('c', -28)] }, b: { gain_db: -6, mute: true, sends: { room: -6 }, fx: [eq('e')] }, c: { gain_db: -9, sends: { echo: -10 }, fx: [comp('c', -26)] } },
    returns: { room: { gain_db: -3, chain: [{ fx: 'paw:reverb', id: 'r' }, comp('rc', -30)] }, echo: { gain_db: -6, chain: [{ fx: 'paw:delay', id: 'd' }] } },
    master: { mix: 'core', fx: [comp('mc', -18)] },
  },
  'a key, a multiband and a tool that looks ahead': {
    tracks: { kick: { gain_db: -6, fx: [comp('c', -30)] }, bass: { gain_db: -8, fx: [comp('d', -30, { key: { track: 'kick' } })] }, pad: { gain_db: -10, fx: [{ fx: 'paw:multiband', id: 'm' }] } },
    master: { mix: 'core', fx: [{ fx: 'paw:multiband', id: 'mm' }, comp('mc', -18)] },
  },
  'automation of a fader, a send and a tool': {
    tracks: { a: { gain_db: -6, sends: { echo: -12 }, automation: { gain_db: [[0, -12], [4, 0]], sends: { echo: [[0, -30], [3, -6]] }, fx: [{ stage: 0, tool: 'c', param: 'threshold_db', points: [[0, -20], [5, -36]] }] }, fx: [comp('c', -24)] } },
    returns: { echo: { gain_db: -6, chain: [{ fx: 'paw:delay', id: 'd' }, comp('ec', -30)] } },
    master: { mix: 'core', fx: [comp('mc', -18)] },
  },
};

const full = (name) => ({ ...BASE, ...structuredClone(SONGS[name]) });

// One pass over the whole song, as before.
function whole(song, stems) {
  const ids = Object.keys(song.tracks);
  const measure = new Measure(bytes, song, ids, length);
  for (;;) {
    while (measure.wanted > 0) measure.run(ids.map((id) => [0, 1].map((c) => stems[id][c].subarray(measure.frame, measure.frame + measure.wanted))));
    if (!measure.again()) return measure.finish();
  }
}

async function byParts(song, stems, cache = new Map()) {
  const ids = Object.keys(song.tracks);
  const parts = split(song, ids);
  assert.ok(parts, 'the song splits');
  const core = new Core(bytes);
  const layout = core.load(song);
  const total = Math.ceil((length + Math.max(layout.latency, layout.stem_latency)) / BLOCK) * BLOCK;
  const measured = [];
  const found = await measureParts({
    parts,
    layout,
    order: core.lanes().lanes.map((l) => l.name + '#' + l.lane),
    total,
    stemKeys: (name) => name + ':' + (stems[name] ? stems[name].serial : 0),
    load: async (spec, delay, lanes) => {
      const part = new Part(bytes, spec.song, spec.inputs.map((i) => [i.kind, i.name]), spec.outputs, delay, lanes);
      if (!lanes && part.needs) measured.push(spec.kind);
      part.free = () => {};
      return part;
    },
    read: async (frame, frames) => Object.fromEntries(ids.map((id) => [id, stems[id].map((c) => c.slice(frame, frame + frames))])),
    known: (key) => cache.get(key) || null,
    keep: (key, lanes) => cache.set(key, lanes),
  });
  return { found, measured };
}

const stemsOf = (song) => Object.fromEntries(Object.keys(song.tracks).map((id, i) => [id, Object.assign(stem(i + 1), { serial: i + 1 })]));

for (const name of Object.keys(SONGS)) {
  test('part by part gives the values of the whole pass: ' + name, async () => {
    const song = full(name);
    const stems = stemsOf(song);
    const one = whole(song, stems);
    const { found } = await byParts(song, stems);
    assert.ok(found, 'the parts add up');
    assert.ok(one.lanes.length > 0);
    assert.deepEqual(found.lanes, one.lanes);
    assert.deepEqual(found.peaks, one.peaks);
  });
}

test('after a change only what it reaches is measured, and the values are still the whole pass', async () => {
  const song = full('returns, sends, solo and a muted track');
  const stems = stemsOf(song);
  const cache = new Map();
  const first = await byParts(song, stems, cache);
  assert.deepEqual(first.measured.sort(), ['master', 'return', 'return', 'track', 'track', 'track']);
  const again = await byParts(song, stems, cache);
  assert.deepEqual(again.measured, [], 'nothing changed, so nothing is measured');
  assert.deepEqual(again.found.lanes, first.found.lanes);

  song.master.fx[0].params.threshold_db = -24;
  const master = await byParts(song, stems, cache);
  assert.deepEqual(master.measured, ['master']);
  assert.deepEqual(master.found.lanes, whole(song, stems).lanes);

  song.tracks.c.fx[0].params.threshold_db = -33;
  const track = await byParts(song, stems, cache);
  assert.deepEqual(track.measured.sort(), ['master', 'return', 'track']);
  assert.deepEqual(track.found.lanes, whole(song, stems).lanes);
});

test('a song only the whole pass can measure is not split', () => {
  const song = full('tools on tracks and a master with a limiter');
  const ids = Object.keys(song.tracks);
  assert.equal(split({ ...song, sound: 1 }, ids), null, 'older sound');
  assert.equal(split({ ...song, master: { ...song.master, sidechain: { key_track: 'a' } } }, ids), null, 'the older side-chain');
  assert.equal(split({ ...song, master: { ...song.master, fx: [comp('mc', -20, { key: { track: 'a' } })] } }, ids), null, 'a key on the master');
  assert.equal(split({ ...song, tracks: { ...song.tracks, a: { fx: [comp('c', -20, { file: 'x' })] } } }, ids), null, 'a tool that reads a recording');
});

test('sweeps request only needed stems, skip unused outputs, transfer only unshared buffers, and keep finished/pinned parts exact', async () => {
  const song = full('returns, sends, solo and a muted track');
  // Remove b's send so later sweeps do not request stem b, and give echo a comp so room and echo measure together sharing track a.
  delete song.tracks.b.sends;
  song.returns.echo.chain.push(comp('ec', -24));
  const ids = Object.keys(song.tracks);
  const stems = stemsOf(song);
  const parts = split(song, ids);
  const core = new Core(bytes);
  const layout = core.load(song);
  const total = Math.ceil((length + Math.max(layout.latency, layout.stem_latency)) / BLOCK) * BLOCK;
  const askedStems = [];
  const wantOuts = [];
  const movedShared = [];
  const movedUnique = [];
  const scheduleCalls = [];
  const found = await measureParts({
    parts,
    layout,
    order: core.lanes().lanes.map((l) => l.name + '#' + l.lane),
    total,
    stemKeys: (name) => name + ':' + stems[name].serial,
    load: async (spec, delay, lanes) => {
      const part = new Part(bytes, spec.song, spec.inputs.map((i) => [i.kind, i.name]), spec.outputs, delay, lanes);
      const run = part.run.bind(part);
      part.run = (pieces, frames, wantOut = true, transfer = []) => {
        wantOuts.push([spec.kind, wantOut]);
        if (spec.kind === 'return') {
          const aIndex = spec.inputs.findIndex((i) => i.name === 'a');
          const cIndex = spec.inputs.findIndex((i) => i.name === 'c');
          // Track a sends to both room and echo, so its buffer must not transfer unless delayed by Line.
          if (spec.outputs[0][1] === 'room' && aIndex >= 0) {
            const pair = pieces[aIndex];
            movedShared.push(pair.some((ch) => transfer.includes(ch.buffer)));
          }
          // Track c sends only to echo, so its output buffer transfers cleanly.
          if (spec.outputs[0][1] === 'echo' && cIndex >= 0) {
            const pair = pieces[cIndex];
            movedUnique.push(pair.every((ch) => transfer.includes(ch.buffer)));
          }
        }
        return run(pieces, frames, wantOut);
      };
      part.free = () => {};
      return part;
    },
    schedule: async (running) => {
      scheduleCalls.push(running.map((p) => [p.spec.kind, p.passRan, p.measuring]));
    },
    read: async (frame, frames, wanted) => {
      askedStems.push([...wanted].sort().join(','));
      return Object.fromEntries(wanted.map((id) => [id, stems[id].map((c) => c.slice(frame, frame + frames))]));
    },
  });
  assert.ok(found, 'parts add up');
  assert.deepEqual(found.lanes, whole(song, stems).lanes);
  assert.ok(wantOuts.some(([kind, want]) => kind === 'track' && want === false), 'unconsumed track outputs are skipped');
  assert.ok(wantOuts.some(([kind, want]) => kind === 'track' && want === true), 'consumed sender outputs are returned');
  assert.ok(askedStems.some((names) => names === 'a,c'), 'later sweeps request only needed stems');
  assert.ok(scheduleCalls.length >= 2, 'schedule hook runs before every sweep');
  // Echo takes track a (shared with room, must NOT transfer) and track c (unique in the return sweep, shared once master runs).
  assert.ok(movedUnique.some(Boolean) && movedUnique.some((v) => !v), 'unique return inputs transfer only when unshared');
  assert.ok(movedShared.length > 0 && movedShared.every((v) => !v), 'return input shared across two returns is not transferred');
});
