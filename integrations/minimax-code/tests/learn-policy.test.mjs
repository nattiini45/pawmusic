import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cameraFor, choose, measure } from '../miniapp/client/learn-policy.mjs';
import { initial, reduce } from '../miniapp/client/learn-follow.mjs';

const viewport = { width: 1440, height: 900 };
const at = (left, top, width, height) => measure({ left, top, width, height }, viewport);

test('a visible fader gets a frame; a wide fader gets a frame and a tint', () => {
  assert.deepEqual(pick(choose(at(300, 600, 26, 150))), { frame: true, tint: false, zoom: 'none' });
  assert.deepEqual(pick(choose(at(50, 320, 146, 60))), { frame: true, tint: true, zoom: 'none' });
});

test('a tiny MIDI event gets a frame and a close-up, a tiny control gets a frame and a camera zoom', () => {
  assert.deepEqual(pick(choose(at(500, 1200, 9, 6), { canvas: true })), { frame: true, tint: false, zoom: 'lens' });
  assert.deepEqual(pick(choose(at(118, 637, 9, 9))), { frame: true, tint: false, zoom: 'camera' });
});

test('linked targets are tinted so the pair reads as one, and a small one gets a close-up so the camera never pushes its partner off screen', () => {
  assert.deepEqual(pick(choose(at(46, 470, 92, 14), { linked: true, count: 2 })), { frame: true, tint: true, zoom: 'lens' });
  assert.deepEqual(pick(choose(at(46, 470, 92, 14), { count: 2 })), { frame: true, tint: false, zoom: 'lens' });
});

test('a large region is tinted instead of framed', () => {
  assert.deepEqual(pick(choose(at(0, 0, 1000, 600))), { frame: false, tint: true, zoom: 'none' });
});

test('no camera while the person drags; close-up instead of moving to an off-screen target', () => {
  const dragging = choose(at(118, 637, 9, 9), { busy: 'drag' });
  assert.equal(dragging.zoom, 'camera');
  assert.equal(dragging.deferred, true);
  assert.equal(choose(at(118, 1637, 9, 9)).zoom, 'lens');
  assert.equal(choose(at(118, 637, 9, 9), { narrow: true }).zoom, 'lens');
});

test('each method can be forced on or off alone, in pairs and all together', () => {
  const rect = at(300, 600, 26, 150);
  const combos = [];
  for (const frame of [false, true]) for (const tint of [false, true]) for (const zoom of ['none', 'lens', 'camera']) combos.push({ frame, tint, zoom });
  for (const overrides of combos) assert.deepEqual(pick(choose(rect, { overrides })), overrides);
});

test('reduced motion keeps every method but never animates', () => {
  const out = choose(at(118, 637, 9, 9), { reducedMotion: true });
  assert.equal(out.zoom, 'camera');
  assert.equal(out.motion, 'instant');
});

test('camera scale never pushes the target out of the viewport', () => {
  const big = cameraFor({ left: 100, top: 100, width: 900, height: 700 }, viewport);
  assert.equal(big.scale, 1.22);
  assert.equal(cameraFor({ left: 100, top: 100, width: 9, height: 9 }, viewport).scale, 1.8);
});

test('following moves to each new step; pausing holds the step and counts new ones', () => {
  let s = reduce(initial, { type: 'steps', song: 'demo', keys: ['a'], live: true });
  assert.equal(s.cursor, 'a');
  s = reduce(s, { type: 'steps', song: 'demo', keys: ['a', 'b'] });
  assert.equal(s.cursor, 'b');
  s = reduce(s, { type: 'pause' });
  s = reduce(s, { type: 'steps', song: 'demo', keys: ['a', 'b', 'c', 'd'] });
  assert.equal(s.cursor, 'b');
  assert.equal(s.unseen, 2);
  s = reduce(s, { type: 'follow' });
  assert.equal(s.cursor, 'd');
  assert.equal(s.unseen, 0);
});

test('inspecting an earlier step stops following, and returning hides emphasis without moving the cursor', () => {
  let s = reduce(initial, { type: 'steps', song: 'demo', keys: ['a', 'b', 'c'], live: true });
  s = reduce(s, { type: 'inspect', key: 'a' });
  assert.equal(s.following, false);
  s = reduce(s, { type: 'steps', song: 'demo', keys: ['a', 'b', 'c', 'd'] });
  assert.equal(s.cursor, 'a');
  s = reduce(s, { type: 'return' });
  assert.equal(s.shown, false);
  assert.equal(s.cursor, 'a');
  assert.equal(reduce(s, { type: 'inspect', key: 'zz' }), s);
});

test('switching songs drops the old cursor; a vanished step is not shown', () => {
  let s = reduce(initial, { type: 'steps', song: 'demo', keys: ['a', 'b'], live: true });
  s = reduce(s, { type: 'steps', song: 'other', keys: ['x'] });
  assert.equal(s.cursor, 'x');
  assert.equal(s.shown, false);
  s = reduce(s, { type: 'pause' });
  s = reduce(s, { type: 'inspect', key: 'x' });
  s = reduce(s, { type: 'steps', song: 'other', keys: ['y'] });
  assert.equal(s.cursor, null);
});

test('prev and next stay inside the list', () => {
  let s = reduce(initial, { type: 'steps', song: 'demo', keys: ['a', 'b'], live: true });
  s = reduce(s, { type: 'next' });
  assert.equal(s.cursor, 'b');
  s = reduce(reduce(reduce(s, { type: 'prev' }), { type: 'prev' }), { type: 'prev' });
  assert.equal(s.cursor, 'a');
});

function pick(out) {
  return { frame: out.frame, tint: out.tint, zoom: out.zoom };
}
