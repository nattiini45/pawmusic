import test from 'node:test';
import assert from 'node:assert/strict';
import { rollBusy, rollNeedsLoad, rollLoadFailed } from '../miniapp/client/learn-roll.mjs';

test('an active roll edit or MIDI review holds Learn back', () => {
  assert.equal(rollBusy(null, false), false);
  assert.equal(rollBusy(null, true), true);
  assert.equal(rollBusy({ songId: 'glass', trackId: 'keys' }, false), true);
  assert.equal(rollBusy({ songId: 'glass', trackId: 'keys' }, true), true);
});

test('a notes target needs a load when the roll is on another track or unloaded', () => {
  assert.equal(rollNeedsLoad('pad', true, 'keys'), true);
  assert.equal(rollNeedsLoad('keys', false, 'keys'), true);
  assert.equal(rollNeedsLoad('', false, 'keys'), true);
  assert.equal(rollNeedsLoad('keys', true, 'keys'), false);
  assert.equal(rollNeedsLoad('pad', true, null), false);
});

test('only a confirmed false is a failed roll attempt; success and superseded stay retryable', () => {
  assert.equal(rollLoadFailed(true), false);
  assert.equal(rollLoadFailed(undefined), false);
  assert.equal(rollLoadFailed(false), true);
});
