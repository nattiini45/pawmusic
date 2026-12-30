// Live's measuring pass hands the audio thread's time back: after sound was
// lost it rests before it takes the next piece of the song.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: pathToFileURL(join(clientDir, specifier.slice(1))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { CoreMix, remeasure } = await import('/core-live.js');
const { Core } = await import('/core-host.js');

test('measuring rests while sound is being lost, and goes on once it is not', async () => {
  const sent = [];
  let worker = null;
  globalThis.Worker = class {
    constructor() { worker = this; }
    postMessage(message) { sent.push(message.type); }
    terminate() {}
  };
  let lost = 7;
  const mix = Object.assign(Object.create(CoreMix.prototype), {
    ids: ['a'], returns: [], wasm: new ArrayBuffer(8), loaded: '{}', worker: null, endWait: null, restMs: 150, lost: () => lost,
  });
  const buffer = { length: 96000, numberOfChannels: 1, getChannelData: () => new Float32Array(96000) };
  mix.pass(new Map([['a', buffer]]), async () => {});
  assert.deepEqual(sent, ['start']);
  const need = () => worker.onmessage({ data: { type: 'need', frame: 0, frames: 48000 } });
  await need();
  assert.deepEqual(sent, ['start', 'piece'], 'sound lost before the pass does not hold it up');
  lost += 1;
  const next = need();
  await sleep(100);
  lost += 1;
  await sleep(120);
  assert.equal(sent.length, 2, 'more was lost during the rest, so it goes on resting');
  await next;
  assert.deepEqual(sent, ['start', 'piece', 'piece']);
  // Reset the page-wide measuring worker before later tests stub Worker again.
  mix.problem = () => {};
  worker.onerror({ message: 'cleanup' });
});

test('stored values reach a core unchanged, and values for another song are refused', () => {
  const wasm = readFileSync(join(clientDir, '..', '..', '..', '..', 'engine', 'paw-core.wasm'));
  const open = (song) => {
    const core = new Core(wasm);
    core.load(song);
    return core;
  };
  const song = { bpm: 120, tracks: { a: { fx: [{ fx: 'paw:comp', id: 'c', params: { threshold_db: -30, ratio: 4 } }] } } };
  const measuring = open(song);
  measuring.w.paw_seek(0);
  for (let i = 0; i < 1500; i += 1) {
    const [left, right] = measuring.view(measuring.w.paw_input(0));
    for (let k = 0; k < left.length; k += 1) left[k] = right[k] = Math.sin((i * 128 + k) / 20) * (i < 750 ? 0.05 : 0.5);
    measuring.w.paw_run();
  }
  measuring.w.paw_solve();
  const values = measuring.lanes();
  assert.ok(values.lanes.length > 0 && values.lanes[0].corr.some((v) => v !== 0));
  const replaying = open(song);
  replaying.loadLanes(values);
  assert.deepEqual(replaying.lanes(), values);
  assert.throws(() => open({ bpm: 120, tracks: { a: {} } }).loadLanes(values), /don't fit this song/);
});

const HALL = () => ({
  bpm: 120, time_signature: [4, 4], bars: 4,
  tracks: { kick: { fx: [] }, pad: { fx: [], sends: { hall: -12 } } },
  returns: { hall: { chain: [{ fx: 'paw:comp', id: 'c', params: { threshold_db: -30, ratio: 4 }, key: { track: 'kick' } }] } },
});
const inUse = [{ name: 'return:hall/c', lane: 0 }];
const same = () => new Map([['kick', {}], ['pad', {}]]);

test('a partial pass for a return holds the track it is keyed from, and the core takes it', () => {
  const wasm = readFileSync(join(clientDir, '..', '..', '..', '..', 'engine', 'paw-core.wasm'));
  const before = { song: HALL(), stems: same() };
  const quieter = HALL();
  quieter.returns.hall.chain[0].params.threshold_db = -36;
  for (const after of [{ song: quieter, stems: before.stems }, { song: HALL(), stems: new Map([...before.stems, ['kick', {}]]) }]) {
    const passes = remeasure(before, after, inUse);
    const hall = passes.find((pass) => pass.returns.has('hall'));
    assert.ok(hall, 'the return was not measured again: ' + JSON.stringify(passes.map((pass) => [...pass.ids])));
    assert.deepEqual([...hall.ids].sort(), ['kick', 'pad']);
    for (const pass of passes) new Core(wasm).load(pass.song);
  }
});

test('a partial pass the core refuses is not kept as the levels of the song', async () => {
  globalThis.Worker = class {
    postMessage(message) {
      if (message.type === 'start') queueMicrotask(() => this.onmessage?.({ data: { type: 'failed', reason: 'refused' } }));
    }
    terminate() {}
  };
  const stems = same();
  const known = { song: HALL(), files: '', stems, values: { hop: 1, lanes: inUse, peaks: [] } };
  const after = HALL();
  after.returns.hall.chain[0].params.threshold_db = -36;
  const kept = [];
  const mix = Object.assign(Object.create(CoreMix.prototype), {
    ids: ['kick', 'pad'], returns: [], wasm: new ArrayBuffer(8), loaded: JSON.stringify(after), files: '', measureKey: 'k', worker: null, endWait: null, lost: null,
    layout: { tools: [{ name: 'return:hall/c' }] }, known, levelsFrom: null, take: async () => {}, problem: () => {},
  });
  await mix.values(stems, { find: async () => null, keep: async (song, values) => kept.push(values) }, 'k');
  assert.deepEqual([kept.length, mix.levelsFrom, mix.known === known], [0, null, true]);
});

test('a new print during a pass neither waits for it nor stops it for good', async () => {
  const runs = [];
  const mix = Object.assign(Object.create(CoreMix.prototype), {
    ids: ['a', 'b'], returns: [], files: '', loaded: '{}', needsMeasuring: true, measureKey: '', measuring: Promise.resolve(), busy: null, worker: null, endWait: null,
    values: (buffers, store, key) => new Promise((end) => runs.push({ key, end })),
  });
  const stems = new Map([['a', {}], ['b', {}]]);
  const soon = (work) => Promise.race([work.then(() => 'at once'), sleep(100).then(() => 'waited')]);
  void mix.measure(stems, 1, null);
  stems.set('a', {});
  assert.equal(await soon(mix.measure(stems, 1, null)), 'at once');
  assert.equal(runs.length, 2, 'a pass that has hardly begun starts again with the print');
  mix.busy.since -= 60000;
  for (const id of ['b', 'a']) {
    stems.set(id, {});
    assert.equal(await soon(mix.measure(stems, 1, null)), 'at once');
  }
  assert.equal(runs.length, 2, 'a pass under way is left to end');
  runs[1].end();
  await sleep(10);
  assert.equal(runs.length, 3, 'and the prints that came meanwhile are measured after it');
  assert.equal(runs[2].key, mix.measureKey);
  runs[2].end();
  await sleep(10);
  assert.equal(runs.length, 3);
});

test('a return keyed from another return falls back to the whole song when its source return changes', () => {
  const song = {
    bpm: 120, time_signature: [4, 4], bars: 4,
    tracks: { kick: { fx: [], sends: { room: -12 } }, pad: { fx: [], sends: { hall: -12 } } },
    returns: {
      room: { chain: [{ fx: 'paw:reverb', id: 'r' }] },
      hall: { chain: [{ fx: 'paw:comp', id: 'c', params: { threshold_db: -30, ratio: 4 }, key: { return: 'room' } }] },
    },
  };
  const stems = new Map([['kick', {}], ['pad', {}]]);
  const lanes = [{ name: 'return:hall/c', lane: 0 }];
  const senderGain = structuredClone(song);
  senderGain.tracks.kick.gain_db = -6;
  const roomGain = structuredClone(song);
  roomGain.returns.room.gain_db = -6;
  const roomStem = new Map(stems);
  roomStem.set('return:room', {});
  assert.equal(remeasure({ song, stems }, { song: senderGain, stems }, lanes), null, 'sender feeding source return');
  assert.equal(remeasure({ song, stems }, { song: roomGain, stems }, lanes), null, 'source return gain');
  assert.equal(remeasure({ song, stems }, { song, stems: roomStem }, lanes), null, 'source return stem');
});

test('a stale prefetched piece from a failed parts pass never resolves the fallback whole pass', { timeout: 5000 }, async () => {
  const { Worker: NodeWorker } = await import('node:worker_threads');
  const coreMeasureUrl = pathToFileURL(join(clientDir, 'core-measure.js')).href;
  const wasm = readFileSync(join(clientDir, '..', '..', '..', '..', 'engine', 'paw-core.wasm'));
  const song = {
    bpm: 120, bars: 8, time_signature: [4, 4], sound: 3,
    tracks: {
      a: { gain_db: 0, fx: [{ fx: 'paw:comp', id: 'c', params: { threshold_db: -30, ratio: 4 } }] },
      b: { gain_db: 0, fx: [] },
    },
  };
  const { latency, stem_latency: stemLatency } = new Core(wasm).load(song);
  // Child part worker succeeds on load/seek and chunks 1-2, then throws on chunk 3 while prefetched chunk 4 (['a']) is held.
  const workerSource = `
    import { parentPort, Worker as NodeWorker } from 'node:worker_threads';
    const child = ${JSON.stringify(`
      import { parentPort } from 'node:worker_threads';
      let runs = 0;
      parentPort.on('message', (data) => {
        if (data.op === 'bytes') parentPort.postMessage({ req: data.req, value: null });
        else if (data.op === 'load') {
          const isA = data.outputs[0][0] === 'track' && data.outputs[0][1] === 'a';
          const isMaster = data.outputs[0][0] === 'master';
          const lat = isMaster ? ${latency} : isA ? ${stemLatency} : 0;
          parentPort.postMessage({ req: data.req, value: { latency: lat, needs: isA } });
        } else if (data.op === 'seek' || data.op === 'free') parentPort.postMessage({ req: data.req, value: null });
        else if (data.op === 'run') {
          runs += 1;
          if (runs === 1) setTimeout(() => parentPort.postMessage({ req: data.req, failed: 'boom' }), 15);
          else parentPort.postMessage({ req: data.req, value: null });
        }
      });
    `)};
    globalThis.WorkerGlobalScope = class {};
    Object.setPrototypeOf(globalThis, globalThis.WorkerGlobalScope.prototype);
    Object.defineProperty(globalThis, 'navigator', { value: { hardwareConcurrency: 4 }, configurable: true });
    globalThis.Worker = class {
      constructor() {
        this.w = new NodeWorker(child, { eval: true });
        this.w.on('message', (data) => this.onmessage?.({ data }));
      }
      postMessage(msg, transfer) { this.w.postMessage(msg, transfer); }
      terminate() { return this.w.terminate(); }
    };
    globalThis.postMessage = (msg, transfer) => parentPort.postMessage(msg, transfer);
    parentPort.on('message', (data) => globalThis.onmessage?.({ data }));
    await import(${JSON.stringify(coreMeasureUrl)});
  `;
  const length = 96000 * 4;
  const worker = new NodeWorker(workerSource, { eval: true });
  const needs = [];
  let heldStale = null;
  let staleDelivered = false;
  try {
    const done = await new Promise((resolve, reject) => {
      worker.on('error', reject);
      worker.on('message', (msg) => {
        if (msg.type === 'need') {
          needs.push(msg.frame + ':' + msg.ids.join(','));
          if (msg.ids.length === 1 && msg.frame === 288000) {
            // Hold the prefetched chunk 4 subset reply until whole() starts asking for frame 0 ['a', 'b'].
            heldStale = msg;
            return;
          }
          if (msg.ids.length === 2 && msg.frame === 0 && heldStale && !staleDelivered) {
            staleDelivered = true;
            // Deliver the stale loud subset reply FIRST before whole()'s real silent 2-track reply.
            const bad = [new Float32Array(msg.frames), new Float32Array(msg.frames)];
            bad[0].fill(0.5);
            bad[1].fill(0.5);
            worker.postMessage({ type: 'piece', job: heldStale.job, req: heldStale.req, pieces: [bad] });
            setTimeout(() => {
              const good = msg.ids.map(() => [new Float32Array(msg.frames), new Float32Array(msg.frames)]);
              worker.postMessage({ type: 'piece', job: msg.job, req: msg.req, pieces: good });
            }, 20);
            return;
          }
          const pieces = msg.ids.map(() => [new Float32Array(msg.frames), new Float32Array(msg.frames)]);
          worker.postMessage({ type: 'piece', job: msg.job, req: msg.req, pieces });
        } else if (msg.type === 'done') resolve(msg);
        else if (msg.type === 'failed') reject(new Error(msg.reason));
      });
      worker.postMessage({
        type: 'start', job: 1,
        bytes: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength),
        song, ids: ['a', 'b'], returns: [], length, sounds: [],
        stems: { a: 'a', b: 'b' },
      });
    });
    assert.ok(staleDelivered, 'reproduced stale prefetched piece arriving during whole() fallback: ' + JSON.stringify(needs));
    const lane = done.lanes.lanes.find((l) => l.name === 'track:a/c');
    assert.ok(lane && lane.corr.every((v) => v === 0), 'fallback whole() was poisoned by stale prefetched piece: ' + JSON.stringify(lane?.corr.slice(0, 5)));
    // Also confirm CoreMix echoes message.req back on piece replies.
    const sent = [];
    globalThis.Worker = class {
      postMessage(message) { sent.push(message); }
      terminate() {}
    };
    const mix = Object.assign(Object.create(CoreMix.prototype), {
      ids: ['a'], returns: [], wasm: new ArrayBuffer(8), loaded: '{}', worker: null, endWait: null, restMs: 0, lost: () => 0,
    });
    const buffer = { length: 128, numberOfChannels: 1, getChannelData: () => new Float32Array(128) };
    mix.pass(new Map([['a', buffer]]), async () => {});
    const fakeWorker = mix.worker;
    await fakeWorker.onmessage({ data: { type: 'need', job: mix.job, req: 7, frame: 0, frames: 128, ids: ['a'] } });
    assert.equal(sent[1].type, 'piece');
    assert.equal(sent[1].req, 7);
    mix.problem = () => {};
    fakeWorker.onerror({ message: 'cleanup' });
  } finally {
    await worker.terminate();
  }
});
