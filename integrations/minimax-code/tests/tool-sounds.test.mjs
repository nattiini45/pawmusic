// The sounds of one tool, as its card lists them: from made-up entries of the table of names.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { soundOp, soundsOf } from '../miniapp/client/names.mjs';

const entry = (id, params, more = {}) => ({ id, kind: 'effect', name: id, add: { tool: 'paw:made-up', ...(params ? { params } : {}) }, ...more });
const entries = [
  entry('plain'),
  entry('bright', { tone: 8 }, { of: 'plain', match: { tone: 8 } }),
  entry('bright-wide', { tone: 8, width: 150 }, { of: 'plain', match: { tone: 8, width: 150 } }),
  entry('lone', { mode: 'b' }, { match: { mode: 'b' } }),
];
const stage = (params) => ({ fx: 'paw:made-up', id: 'made-up-1', params });
const found = (params) => soundsOf(entries, stage(params));

test('the list is the entry and what stands under it, with the one that is on', () => {
  assert.deepEqual(found({}).items.map((item) => item.id), ['plain', 'bright', 'bright-wide']);
  assert.equal(found({}).current, 'plain');
  assert.equal(found({ tone: 8 }).current, 'bright');
  assert.equal(found({ tone: 8, width: 150 }).current, 'bright-wide');
  assert.equal(found({ tone: 3 }).current, '', 'turned by hand, it is none of them');
});

test('a sound whose entry says nothing to match is still the one that is on', () => {
  const list = [entry('clean'), entry('hot', { mode: 'hot' }, { of: 'clean' }), entry('hot-dark', { mode: 'hot', shade: 'dark' }, { of: 'clean' })];
  const on = (params) => soundsOf(list, stage(params), [{ name: 'mode', default: 'soft' }, { name: 'shade', default: 'even' }]).current;
  assert.equal(on({}), 'clean');
  assert.equal(on({ mode: 'hot' }), 'hot');
  assert.equal(on({ mode: 'hot', shade: 'dark', drive: 9 }), 'hot-dark', 'a knob no sound sets does not take the name away');
  assert.equal(on({ mode: 'soft', shade: 'even' }), 'clean', 'a default said out loud is the default');
  assert.equal(on({ shade: 'dark' }), '');
});

test('a list stays when the entry it hangs under is itself matched by a setting', () => {
  const list = [entry('band', { voice: 'band' }, { match: { voice: 'band' } }), entry('vowel', { voice: 'vowel' }, { of: 'band' })];
  assert.equal(soundsOf(list, stage({ voice: 'vowel' })).current, 'vowel');
  assert.equal(soundsOf(list, stage({ voice: 'band' })).current, 'band');
});

test('a tool with nothing to choose between has no list', () => {
  assert.equal(found({ mode: 'b' }), null);
  assert.equal(soundsOf([entry('plain')], stage({})), null);
  assert.equal(soundsOf(entries, { fx: 'paw:other', params: {} }), null);
});

test('picking a sound puts every control it does not set back to its default', () => {
  const [, bright] = found({}).items;
  assert.deepEqual(soundOp(bright, 'track:Keys', stage({ width: 150, mix: 0.5 })), { op: 'set', target: 'track:Keys', tool: 'made-up-1', params: { width: null, mix: null, tone: 8 } });
});
