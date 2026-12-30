import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CoreProcessor } from '../miniapp/client/core-worklet.js';

// The blocks Live hands the core for the frames the audio thread reports.
function positions(frames, message) {
  const calls = [];
  const processor = new CoreProcessor({ processorOptions: { bytes: new Uint8Array(), ids: [], returns: [] } });
  const w = {
    memory: { buffer: new ArrayBuffer(0) },
    paw_seek: (position) => calls.push(['seek', position]),
    paw_jump: (position) => calls.push(['jump', position]),
    paw_run: () => {},
    paw_error_count: () => 0,
  };
  Object.assign(processor, { core: { w }, layout: { latency: 0 }, buffer: w.memory.buffer });
  processor.receive(message);
  const before = globalThis.currentFrame;
  for (const frame of frames) {
    globalThis.currentFrame = frame;
    processor.process([], []);
  }
  globalThis.currentFrame = before;
  return calls;
}

const start = { type: 'transport', at: 256, offset: 1000, loop: null };

test('a frame reported late does not move the song position', () => {
  assert.deepEqual(positions([0, 128, 256, 384, 384, 640, 768], start), [['seek', 1000]]);
  assert.deepEqual(positions([0, 128, 256, 384, 384, 384, 384, 384, 1024], start), [['seek', 1000]]);
});

test('audio time that really moved on moves the song position', () => {
  assert.deepEqual(positions([0, 128, 256, 1024, 1152], start), [['seek', 1000], ['jump', 1768]]);
});

test('a loop still wraps', () => {
  assert.deepEqual(positions([256, 384, 512, 512], { ...start, offset: 0, loop: [0, 256] }), [['seek', 0], ['jump', 0]]);
});

test('after Stop has played its tail out, a removed tool and its delay are gone', () => {
  const bytes = readFileSync(new URL('../../../engine/paw-core.wasm', import.meta.url));
  const eq = { fx: 'paw:eq', id: 'e', params: { phase: 'linear' } };
  const song = (fx) => ({ bpm: 120, sound: 2, tracks: { T: { fx } }, master: { mix: 'core' } });
  const make = () => {
    const sent = [];
    const processor = new CoreProcessor({ processorOptions: { bytes, ids: ['T'], returns: [] } });
    processor.port = { postMessage: (message) => sent.push(message) };
    const load = (fx) => {
      processor.receive({ type: 'load', song: song(fx) });
      return sent.filter((m) => m.type === 'loaded').at(-1).layout.latency;
    };
    let block = 0;
    const play = (count) => {
      const before = globalThis.currentFrame;
      for (let i = 0; i < count; i += 1, block += 1) {
        globalThis.currentFrame = block * 128;
        const silence = [new Float32Array(128), new Float32Array(128)];
        processor.process([silence], [silence.map(() => new Float32Array(128)), silence.map(() => new Float32Array(128))]);
      }
      globalThis.currentFrame = before;
    };
    return { processor, load, play };
  };
  const bare = make().load([]);
  const { processor, load, play } = make();
  const delayed = load([eq]);
  assert.ok(delayed > bare + 1000);
  processor.receive({ type: 'transport', at: 0, offset: 0, loop: null });
  play(20);
  processor.receive({ type: 'stop' });
  play(Math.ceil(delayed / 128) + 4);
  assert.equal(load([]), bare);
});

test('a preview listen reaches the core by track input and ends with Stop', () => {
  const calls = [];
  const processor = new CoreProcessor({ processorOptions: { bytes: new Uint8Array(), ids: [], returns: [] } });
  const layout = { latency: 0, inputs: [{ kind: 'track', name: 'pad' }, { kind: 'track', name: 'lead' }] };
  Object.assign(processor, { core: { w: { paw_listen: (...args) => calls.push(args) } }, layout });
  processor.receive({ type: 'listen', track: 'lead', node: 7, on: true });
  processor.receive({ type: 'listen', track: 'lead', node: null, on: true });
  processor.receive({ type: 'listen', track: 'gone', node: null, on: true });
  processor.receive({ type: 'stop' });
  assert.deepEqual(calls, [[1, 7, 1], [1, -1, 1], [0, -1, 0]]);
});
