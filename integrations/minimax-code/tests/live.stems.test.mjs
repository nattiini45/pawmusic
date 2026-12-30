// Stale stems after a song switch: a load that was started for song A must not
// leave song A's buffers in the live mix, and song B's faders must never be
// applied to song A's audio.
import assert from 'node:assert/strict';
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

const elements = new Map();
const element = (id) => {
  if (!elements.has(id)) elements.set(id, { id, checked: false, style: {}, dataset: {}, setAttribute() {}, removeAttribute() {}, addEventListener() {}, append() {} });
  return elements.get(id);
};
globalThis.document = { getElementById: (id) => element(id), createElement: () => element('created'), addEventListener() {}, removeEventListener() {} };

const fetched = [];
let pending = [];
globalThis.fetch = (url) => {
  fetched.push(String(url));
  return new Promise((resolve) => {
    pending.push(() => resolve({ ok: true, arrayBuffer: async () => ({ from: String(url) }) }));
  });
};
const releaseAll = () => {
  const list = pending;
  pending = [];
  for (const release of list) release();
};

// Live plays through an AudioWorklet output stage, as in the browser.
globalThis.AudioWorkletNode = class { connect() {} };
globalThis.window = {
  devicePixelRatio: 1,
  addEventListener() {},
  removeEventListener() {},
  AudioContext: class {
    constructor() { this.state = 'running'; this.currentTime = 0; this.sampleRate = 48000; this.destination = {}; this.audioWorklet = { async addModule() {} }; }
    async resume() {}
    createGain() { return { gain: { value: 1, setTargetAtTime(value) { this.value = value; } }, connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 2048, connect() {}, getFloatTimeDomainData() {} }; }
    createChannelSplitter() { return { connect() {} }; }
    createChannelMerger() { return { connect() {} }; }
    createBufferSource() { return { buffer: null, loop: false, connect() {}, disconnect() {}, start() {}, stop() {} }; }
    async decodeAudioData(buffer) { return { duration: 2, length: 96000, from: buffer.from }; }
  },
};

const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { live } = await import(pathToFileURL(join(clientDir, 'live.js')).href);

const song = (ids) => ({ song: { bpm: 120, time_signature: [4, 4], bars: 8, loop: {}, tracks: Object.fromEntries(ids.map((id) => [id, { kind: 'midi', gain_db: 0, pan: 0, mute: false, solo: false }])) } });
const raw = (ids) => ({ frames: 96000, tracks: Object.fromEntries(ids.map((id) => [id, { raw: true }])) });
const render = (ids) => ({ receipt: { seconds: 2, track_stats: Object.fromEntries(ids.map((id) => [id, {}])) } });
const mix = (ids, gain) => new Map(ids.map((id) => [id, { gain_db: gain, pan: 0, mute: false, solo: false }]));

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settle(condition) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (condition()) return;
    await tick();
  }
  throw new Error('The expected condition was not reached.');
}

function loadSongState(id, ids, gain) {
  state.songId = id;
  state.tag = 'studio';
  state.song = song(ids);
  state.raw = raw(ids);
  state.render = render(ids);
  state.mix = mix(ids, gain);
}

test('a song switch drops stems that were still loading for the previous song', async () => {
  loadSongState('songA', ['drums', 'bass'], 0);
  const loading = live.load();
  await settle(() => pending.length >= 2);

  // Exactly what song.js loadSong() does when the user picks another song.
  live.stopVoices();
  live.buffers.clear();
  live.offset = 0;
  loadSongState('songB', ['drums', 'bass'], -6);

  releaseAll();
  const ok = await loading;

  assert.equal(ok, false, 'a load that outlived its song reports failure');
  assert.equal(live.buffers.size, 0, 'no buffer of song A survives the switch');
  assert.equal(live.voices.length, 0, 'no voice of song A is started');

  // The next load fetches song B only: no stem of song A is reused or mixed.
  fetched.length = 0;
  const reloading = live.load();
  await settle(() => pending.length >= 2);
  releaseAll();
  assert.equal(await reloading, true);
  assert.equal(fetched.length, 2);
  assert.ok(fetched.every((url) => url.includes('id=songB')), 'only song B stems are fetched');
  assert.ok([...live.buffers.values()].every((buffer) => String(buffer.from).includes('id=songB')));
  live.stopVoices();
});

test('a load for the current song still decodes and starts its stems', async () => {
  loadSongState('songC', ['drums', 'bass'], 0);
  const loading = live.load();
  await settle(() => pending.length >= 2);
  releaseAll();
  assert.equal(await loading, true);
  assert.deepEqual([...live.buffers.keys()].sort(), ['bass', 'drums']);
  assert.equal(await live.start(null), true);
  assert.deepEqual(live.voices.map((voice) => voice.id).sort(), ['bass', 'drums']);
  live.stopVoices();
});
