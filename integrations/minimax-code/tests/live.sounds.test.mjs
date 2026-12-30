// An edit while the song plays sends the audio thread only the recordings its core does not hold.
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
const { CoreMix } = await import('/core-live.js');
const { Core } = await import('/core-host.js');

test('a recording is sent once, and again after the core forgot it or when it changes', async () => {
  const core = new Core(readFileSync(join(clientDir, '..', '..', '..', '..', 'engine', 'paw-core.wasm')));
  const sent = [];
  // The audio thread: a real core behind the message.
  const mix = Object.assign(Object.create(CoreMix.prototype), {
    loaded: '', files: '', held: new Map(), faders: new Map(),
    ask: async (message) => {
      sent.push(message.sounds.map(([name]) => name).join());
      return { layout: core.load(message.song, message.sounds), needs: false };
    },
  });
  const samples = (level) => Float32Array.from({ length: 512 }, (_, i) => (i < 2 ? level : 0));
  const first = [['h', samples(0.5), 'a.raw']];
  const song = (amount, cabinet = true) => ({ bpm: 120, tracks: { T: { fx: [...(cabinet ? [{ fx: 'paw:cabinet', id: 'c', file: 'h' }] : []), { fx: 'paw:trim', id: 't', params: { gain_db: amount } }] } } });
  await mix.load(song(0), first);
  await mix.load(song(-3), first);
  await mix.load(song(-6), [['h', samples(0.25), 'b.raw']]);
  await mix.load(song(-6, false), [['h', samples(0.25), 'b.raw']]);
  await mix.load(song(-9), [['h', samples(0.25), 'b.raw']]);
  assert.deepEqual(sent, ['h', '', 'h', '', 'h']);
  // A core that lost it anyway gets it again instead of refusing the song.
  sent.length = 0;
  core.load(song(0, false));
  await mix.load(song(-12), [['h', samples(0.25), 'b.raw']]);
  assert.deepEqual(sent, ['', 'h']);
});
