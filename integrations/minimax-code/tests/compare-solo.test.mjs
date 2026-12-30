// Solo can only offer tracks that every filled column holds, or a column would fail to prepare.
import assert from 'node:assert/strict';
import test from 'node:test';
import { soloChoices } from '../miniapp/client/compare-solo.js';

test('solo offers only tracks every filled column holds', () => {
  const song = ['drums', 'bass', 'keys'];
  assert.deepEqual(soloChoices(song, [['drums'], ['bass'], null]), [], 'a drums snapshot and a bass snapshot share no track');
  assert.deepEqual(soloChoices(song, [['bass'], null, ['bass', 'keys']]), ['bass']);
  assert.deepEqual(soloChoices(song, [null, null]), song, 'the current song and unrestricted columns hold every track');
  assert.deepEqual(soloChoices(song, [['bass', 'pad']]), ['bass'], 'a track the song no longer has is not offered');
});
