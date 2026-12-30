// Opening Compare while Play is still starting (stems loading, the context
// resuming or the master's play() pending) must leave the main song silent.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
const rollStub = 'data:text/javascript,' + encodeURIComponent('export const roll = { setPlayhead() {}, setEditable() {} };'
  + 'export async function flushSave() { return true; } export function resetMidi() {} export async function loadMidi() {}');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '/midi.js') return { url: rollStub, shortCircuit: true };
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: pathToFileURL(join(clientDir, specifier.slice(1))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const elements = new Map();
const element = (id) => {
  if (!elements.has(id)) {
    elements.set(id, { id, checked: false, hidden: false, disabled: false, textContent: '', style: {}, dataset: {},
      parentElement: { setAttribute() {} }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, append() {}, querySelectorAll: () => [] });
  }
  return elements.get(id);
};

// The master element behaves like Chrome's: pause() while play() is pending
// rejects that play() with an AbortError.
let playCalls = 0;
let pendingPlay = null;
const audio = Object.assign(element('audio'), {
  readyState: 4, currentTime: 0, paused: true, loop: false, src: '',
  load() {},
  play() {
    playCalls += 1;
    return new Promise((resolve, reject) => {
      pendingPlay = { resolve: () => { pendingPlay = null; audio.paused = false; resolve(); }, reject };
    });
  },
  pause() {
    audio.paused = true;
    if (pendingPlay) {
      const { reject } = pendingPlay;
      pendingPlay = null;
      reject(Object.assign(new Error('The play() request was interrupted by a call to pause().'), { name: 'AbortError' }));
    }
  },
});
globalThis.document = { getElementById: (id) => element(id), createElement: () => element('created'), addEventListener() {}, removeEventListener() {} };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};

let fetches = [];
globalThis.fetch = (url) => new Promise((resolve) => {
  fetches.push((only) => (only && !only(String(url)) ? false : (resolve({ ok: !(served.fail && String(url).startsWith('/api/r')), status: 200, json: async () => answer(String(url)), arrayBuffer: async () => ({ from: String(url) }) }), true)));
});
let served = {};
const answer = (url) => (url.startsWith('/api/render') ? served.render : url.startsWith('/api/raw') ? served.raw : { peaks: [] });
const stemsPending = () => fetches.length > 0;
const releaseFetches = (only) => {
  fetches = fetches.filter((release) => !release(only));
};
const notStems = (url) => !url.startsWith('/api/audio');

let resumes = [];
const sources = [];
globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
  AudioContext: class {
    constructor() { this.state = 'suspended'; this.currentTime = 1; this.sampleRate = 48000; this.destination = {}; }
    resume() { return new Promise((resolve) => resumes.push(() => { this.state = 'running'; resolve(); })); }
    createGain() { return { gain: { value: 1, setTargetAtTime() {} }, connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 2048, connect() {}, getFloatTimeDomainData() {} }; }
    createChannelSplitter() { return { connect() {} }; }
    createChannelMerger() { return { connect() {} }; }
    createMediaElementSource() { return { connect() {} }; }
    createBufferSource() {
      const source = { buffer: null, started: null, stopped: false, connect() {}, disconnect() {}, start(when, offset) { this.started = { when, offset }; }, stop() { this.stopped = true; } };
      sources.push(source);
      return source;
    }
    async decodeAudioData(buffer) { return { duration: 8, length: 384000, from: buffer.from }; }
  },
};
const releaseResumes = () => {
  const list = resumes;
  resumes = [];
  for (const release of list) release();
};

const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { live } = await import(pathToFileURL(join(clientDir, 'live.js')).href);
const playback = await import(pathToFileURL(join(clientDir, 'playback.js')).href);
const { hooks } = await import(pathToFileURL(join(clientDir, 'hooks.js')).href);
const { comparison } = await import(pathToFileURL(join(clientDir, 'versions.js')).href);
hooks.renderAll = () => {};

const ids = ['drums', 'bass'];
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 20; i += 1) await tick(); };
const sounding = () => sources.filter((source) => source.started && !source.stopped);
const label = () => element('play').textContent;

function reset(mode) {
  if (state.playing) playback.pause();
  playback.stopAll();
  releaseFetches();
  releaseResumes();
  if (pendingPlay) pendingPlay.reject(Object.assign(new Error('reset'), { name: 'AbortError' }));
  pendingPlay = null;
  state.songId = 'song-' + Math.random();
  state.tag = 'studio';
  state.song = { song: { bpm: 120, time_signature: [4, 4], bars: 4, loop: {}, tracks: Object.fromEntries(ids.map((id) => [id, { kind: 'midi', gain_db: 0, pan: 0 }])) } };
  state.raw = { frames: 384000, tracks: Object.fromEntries(ids.map((id) => [id, { raw: true }])) };
  state.render = { receipt: { seconds: 8, track_stats: Object.fromEntries(ids.map((id) => [id, {}])) }, files: [{ exists: true, kind: 'master', name: 'master-flac' }] };
  served = { render: state.render, raw: state.raw };
  state.mix = new Map(ids.map((id) => [id, { gain_db: 0, pan: 0, mute: false, solo: false }]));
  state.liveOk = true;
  state.compareOn = false;
  state.mode = mode;
  live.buffers.clear();
  live.offset = 0;
  if (live.ctx) live.ctx.state = 'suspended';
  sources.length = 0;
  playCalls = 0;
  audio.paused = true;
  audio.currentTime = 0;
  element('alert').textContent = '';
}

// Opening Compare stops the main song. A Play that is still starting when
// Compare opens must not start the song underneath it once its audio arrives.
for (const mode of ['live', 'master']) {
  test('Compare opened while the ' + mode + ' Play is still starting leaves the song silent', { timeout: 3000 }, async () => {
    reset(mode);
    const start = playback.playFrom(0);
    try { comparison(element('dialog'), element('mount'), []); } catch {}
    releaseResumes();
    await settle();
    releaseFetches((url) => !notStems(url));
    await settle();
    if (pendingPlay) pendingPlay.resolve();
    await start;
    await settle();
    assert.equal(sounding().length, 0, 'no stem may start under Compare');
    assert.equal(audio.paused, true, 'the master may not start under Compare');
    assert.equal(state.playing, false);
    assert.equal(label(), 'Play');
  });
}
