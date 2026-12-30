// Sound lost while playing: how often, and never more time than the audio
// clock has fallen behind.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { after, mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
const rollStub = 'data:text/javascript,' + encodeURIComponent('export const roll = { setPlayhead() {}, setEditable() {} };'
  + 'export async function flushSave() { return true; } export function resetMidi() {} export async function loadMidi() {} export function reviewTracks() { return []; }');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '/midi.js') return { url: rollStub, shortCircuit: true };
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: pathToFileURL(join(clientDir, specifier.slice(1))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const element = () => ({ style: {}, dataset: {}, parentElement: { setAttribute() {} }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, append() {}, querySelectorAll: () => [] });
globalThis.document = { getElementById: element, createElement: element, addEventListener() {}, removeEventListener() {} };
const { live } = await import('/live.js');

let wall = 0;
mock.method(performance, 'now', () => wall * 1000);
after(() => mock.restoreAll());

// Half a second of the page's clock, during which the sound thread gets as far as said.
function play(ctx, clock, under = 0, events = 0) {
  wall += 0.5;
  ctx.currentTime += clock;
  if (ctx.playbackStats) {
    ctx.playbackStats.underrunDuration += under;
    ctx.playbackStats.underrunEvents += events;
  }
  live.watch.look();
}

function start(stats) {
  const ctx = { state: 'running', currentTime: 3, ...(stats ? { playbackStats: { underrunDuration: 2, underrunEvents: 9 } } : {}) };
  Object.assign(live, { ctx, watch: null, dropouts: 0, missed: 0 });
  live.watchTime();
  clearInterval(live.watch.timer);
  return ctx;
}

test('an underrun counter that says more than the clock lost is not believed', () => {
  const ctx = start(true);
  play(ctx, 0.5);
  assert.deepEqual([live.dropouts, live.missed], [0, 0]);
  for (let i = 0; i < 20; i += 1) play(ctx, 0.475, 0.5, 40);
  assert.equal(live.dropouts, 800);
  assert.ok(Math.abs(live.missed - 0.55) < 1e-9, 'half a second behind, and the slack: ' + live.missed);
});

test('a short underrun the clock cannot show is still counted with its time', () => {
  const ctx = start(true);
  play(ctx, 0.5, 0.005, 1);
  assert.equal(live.dropouts, 1);
  assert.ok(Math.abs(live.missed - 0.005) < 1e-9, String(live.missed));
});

test('without a counter the clock alone says it', () => {
  const ctx = start(false);
  play(ctx, 0.49);
  play(ctx, 0.3);
  assert.equal(live.dropouts, 1);
  assert.ok(Math.abs(live.missed - 0.2) < 1e-9);
});
