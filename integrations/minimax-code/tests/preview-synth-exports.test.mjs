// The desktop window loads miniapp/client/preview-synth.js under Node from the connected
// Studio. Its export names and place stay stable for that import.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { pluginRoot } from './_harness.mjs';

test('preview-synth exports the names the window imports under Node', async () => {
  const synth = await import(pathToFileURL(join(pluginRoot, 'miniapp', 'client', 'preview-synth.js')).href);
  assert.deepEqual(Object.keys(synth).sort(), [
    'channelControls',
    'hashSeed',
    'midiHz',
    'noiseSource',
    'previewSupport',
    'renderDrumHit',
    'renderSynthNote',
    'roundHalfEven',
  ]);
});
