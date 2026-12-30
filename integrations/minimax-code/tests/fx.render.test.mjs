// The pictures in a tool's panel are all drawn by one core: each must be as if it were the first.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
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
const bytes = readFileSync(join(clientDir, '..', '..', '..', '..', 'engine', 'paw-core.wasm'));
globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) });
const { renderReady, run } = await import('/tools/fx-render.js');
const { Core } = await import('/core-host.js');

test('a picture after many others has the same delay and samples as the first', async () => {
  const delays = [];
  const load = Core.prototype.load;
  Core.prototype.load = function (...args) {
    const layout = load.apply(this, args);
    delays.push(layout.stem_latency);
    return layout;
  };
  assert.ok(await renderReady());
  const input = Float32Array.from({ length: 12000 }, (_, n) => 0.4 * Math.sin(n * 0.03));
  const stage = { fx: 'paw:eq', id: 'e', params: { phase: 'linear', bands: [{ id: 'a', hz: 300, db: -6 }] } };
  const first = run(stage, input);
  let last;
  for (let k = 0; k < 5; k += 1) last = run(stage, input);
  assert.deepEqual(delays, Array(6).fill(delays[0]), 'the delay of each picture');
  assert.deepEqual(last, first);
});
