// When a loop wraps, sound still inside a tool's delay keeps the automation of the place it came from.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CoreProcessor } from '../miniapp/client/core-worklet.js';

const bytes = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'engine', 'paw-core.wasm'));
const BLOCK = 128;
const BAR = 96000;
// The loop ends between two blocks.
const loop = [2 * BAR, 3 * BAR - 37];
// Full level in the loop's first half and at its end, 60 dB down before the loop and in between.
const gain_db = [[2, -60], [2, 0], [2.5, 0], [2.5, -60], [2.9, -60], [2.9, 0]];
const quiet = (q) => q < 2 * BAR || (q >= 2.5 * BAR && q < 2.9 * BAR);
const ranges = [{ id: 'r1', lo_hz: 200, hi_hz: 2000 }, { id: 'r2', lo_hz: 4000, hi_hz: 8000 }];

for (const [name, fx] of [['a tool with a delay before the fader', [{ fx: 'paw:comp', id: 'c', params: { ratio: 1 }, auto_level: false, ranges }]], ['no delay', []]]) {
  test(`a loop wraps each part of the graph when its sound gets there: ${name}`, () => {
    const sent = [];
    const processor = new CoreProcessor({ processorOptions: { bytes, ids: ['T'], returns: [] } });
    processor.port = { postMessage: (message) => sent.push(message) };
    processor.receive({ type: 'load', song: { bpm: 120, bars: 16, sound: 2, tracks: { T: { fx, automation: { gain_db } } }, master: { mix: 'core' } } });
    const { latency } = sent.find((m) => m.type === 'loaded').layout;
    processor.receive({ type: 'transport', at: 0, offset: loop[0], loop });
    const rounds = 3;
    const blocks = Math.ceil((rounds * (loop[1] - loop[0])) / BLOCK);
    const position = (k) => loop[0] + (k % (loop[1] - loop[0]));
    const out = new Float32Array(blocks * BLOCK);
    const before = globalThis.currentFrame;
    for (let b = 0; b < blocks; b += 1) {
      globalThis.currentFrame = b * BLOCK;
      // The page's sources wrap to the sample.
      const left = new Float32Array(BLOCK).fill(0.5);
      const heard = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
      processor.process([[left, left]], [[new Float32Array(BLOCK), new Float32Array(BLOCK)], heard]);
      out.set(heard[0], b * BLOCK);
    }
    globalThis.currentFrame = before;
    let wrong = 0;
    let first = '';
    for (let i = latency + 4800; i < out.length; i += 1) {
      const q = position(i - latency);
      // A step in the lane is heard over one piece of 16 samples.
      if ([2 * BAR, 2.5 * BAR, 2.9 * BAR].some((edge) => q - edge >= 0 && q - edge < 16)) continue;
      const want = quiet(q) ? 0.0005 : 0.5;
      if (Math.abs(out[i] - want) > 0.01) {
        wrong += 1;
        first ||= `${out[i].toFixed(4)} instead of ${want} at sample ${i}, left, bar ${(1 + q / BAR).toFixed(3)} (delay ${latency})`;
      }
    }
    assert.equal(wrong, 0, `${wrong} samples wrong, the first ${first}`);
  });
}
