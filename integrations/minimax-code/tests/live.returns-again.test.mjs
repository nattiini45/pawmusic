// Live asks for a return's response again when something that response is made of changes.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
const stub = (code) => 'data:text/javascript,' + encodeURIComponent(code);
const stubs = {
  '/state.js': stub('export const state = {}; export const enc = encodeURIComponent; export const timing = () => ({ bar: 2 });'),
  '/api.js': stub('export const getJson = async () => ({});'),
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (stubs[specifier]) return { url: stubs[specifier], shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { state } = await import(stubs['/state.js']);
const { Returns } = await import(pathToFileURL(join(clientDir, 'live-returns.js')).href);

const song = () => ({
  bpm: 120, time_signature: [4, 4], sound: 3, loop: { enabled: false }, tracks: { a: { gain_db: 0 } },
  returns: { echo: { gain_db: 0, chain: [{ fx: 'paw:trim', id: 't' }] } },
});
const signature = (change) => {
  const made = song();
  change(made);
  state.song = { song: made };
  return new Returns({ revision: 0 }).signatureFor('key');
};

test('a return response is asked for again when what it is made of changes', () => {
  const plain = signature(() => {});
  const changes = {
    'first automation': (s) => { s.returns.echo.automation = { fx: [{ tool: 't', param: 'gain_db', points: [[0, -6]] }] }; },
    tempo: (s) => { s.bpm = 90; },
    meter: (s) => { s.time_signature = [3, 4]; },
    'sound revision': (s) => { delete s.sound; },
    loop: (s) => { s.loop = { enabled: true, start_bar: 0, end_bar: 2 }; },
    'the way plug-ins are printed': (s) => { s.returns.echo.plugin_print = 2; },
  };
  for (const [what, change] of Object.entries(changes)) assert.notEqual(signature(change), plain, what);
});

test('a fader or a return level leaves the response as it is', () => {
  const plain = signature(() => {});
  assert.equal(signature((s) => { s.tracks.a.gain_db = -3; }), plain);
  assert.equal(signature((s) => { s.returns.echo.gain_db = -3; }), plain);
});
