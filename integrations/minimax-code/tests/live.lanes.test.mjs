// The meters of a track a worker runs are read at the song position being heard, not where the
// worker has got to.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as turn, setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Lanes } from '../miniapp/client/lanes/engine.js';
import { Feed } from '../miniapp/client/lanes/feed.js';
import { choose } from '../miniapp/client/lanes/lanes.js';
import { remembers } from '../miniapp/client/lanes/plan.js';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: pathToFileURL(join(clientDir, specifier.slice(1))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { CoreMix } = await import('/core-live.js');

const RATE = 48000;

test('a meter of a track a worker runs shows what is heard, not what is rendered ahead', async () => {
  const feed = new Feed();
  const queue = [];
  const bytes = readFileSync(new URL('../../../engine/paw-core.wasm', import.meta.url));
  const lanes = new Lanes(bytes, { send: (message) => feed.take(message), tell: () => {}, later: (fn) => queue.push(fn) });
  const song = { bpm: 120, tracks: { a: { fx: [{ fx: 'paw:comp', id: 'c', params: { threshold_db: -30, ratio: 4 } }] } }, master: {} };
  // Silent for half a second, then loud.
  const stem = Float32Array.from({ length: 2 * RATE }, (_, i) => (i < RATE / 2 ? 0 : 0.8 * Math.sin(i / 20)));
  lanes.song([{ key: 'a', song, text: JSON.stringify(song), preRoll: 0.5 }]);
  lanes.stem('a', { samples: [stem, stem.slice()] });
  lanes.start(1, 0, null);
  for (let i = 0; i < 500; i += 1) {
    await turn();
    queue.shift()?.();
  }
  assert.ok(feed.has('a', 1, 0.9 * RATE, 128), 'the worker is well ahead');
  const count = feed.tools.get('a').count;
  assert.ok(count > 0, 'the compressor has a meter');
  const places = Int32Array.from({ length: count }, (_, i) => i);
  const at = (seconds) => {
    const out = new Float32Array(count);
    feed.meters('a', seconds * RATE, places, out);
    return [...out];
  };
  const quiet = at(0.25);
  assert.deepEqual(at(0.1), quiet);
  assert.notDeepEqual(at(0.75), quiet);
});

test('workers are taken into use above the line and left only well below it, and not while it plays', () => {
  assert.equal(choose(false, 0.45, false), false);
  assert.equal(choose(false, 0.55, true), true);
  // Between the lines a song stays where it is.
  assert.equal(choose(true, 0.45, false), true);
  assert.equal(choose(true, 0.3, true), true);
  assert.equal(choose(true, 0.3, false), false);
  assert.equal(choose(true, null, false), true);
});

test('a chain whose tail a short run cannot rebuild stays with the audio thread', () => {
  assert.equal(remembers([{ fx: 'paw:eq', id: 'e' }, { fx: 'paw:delay', id: 'd' }]), true);
  assert.equal(remembers([{ fx: 'paw:reverb', id: 'r' }]), true);
  assert.equal(remembers([{ fx: 'paw:comp', id: 'c' }, { fx: 'paw:amp', id: 'a' }]), false);
  assert.equal(remembers(undefined), false);
});

test('CoreMix.load waits for the first cost measurement, not later stopped edits', async () => {
  const pending = [];
  let groups = [];
  let planned = 0;
  const makeMix = () => Object.assign(Object.create(CoreMix.prototype), {
    ids: ['a'],
    loaded: '',
    files: '',
    held: new Map(),
    faders: new Map(),
    started: null,
    weighedCost: false,
    ask: async () => ({ layout: { tools: [] }, needs: false }),
    warm: () => {},
    lanes: {
      active: true,
      forced: false,
      cost: null,
      groups: () => groups,
      plan: () => {
        planned += 1;
        return groups.length ? new Promise((resolve) => pending.push(resolve)) : Promise.resolve();
      },
    },
  });
  const settlesWithin = (promise, ms) => Promise.race([
    promise.then(() => true),
    sleep(ms).then(() => false),
  ]);

  const mix = makeMix();
  // First load with no built-in tools does not wait or consume the initial wait.
  assert.equal(await settlesWithin(mix.load({ tracks: { a: {} } }), 30), true);
  assert.equal(planned, 1);

  // First load with a built-in tool waits until the measurement finishes.
  groups = [['a']];
  const firstWithTool = mix.load({ tracks: { a: { fx: [{ fx: 'paw:eq', id: 'e' }] } } });
  assert.equal(await settlesWithin(firstWithTool, 30), false, 'first load with tools must wait for cost');
  pending.pop()();
  assert.equal(await settlesWithin(firstWithTool, 30), true);
  assert.equal(planned, 2);

  // Later stopped edits re-measure in the background without blocking load(), even if cost stayed null.
  const secondEdit = mix.load({ tracks: { a: { fx: [{ fx: 'paw:eq', id: 'e', params: { bands: [] } }] } } });
  assert.equal(await settlesWithin(secondEdit, 30), true, 'later stopped edits must not wait on cost measurement');
  assert.equal(planned, 3);
  while (pending.length) pending.pop()();
});
