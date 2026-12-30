// A transport command given while Play is still starting (stems loading,
// the context resuming or the master's play() pending) must win over that
// start: Stop and Pause leave nothing sounding, a newer Play or seek decides
// where playback begins, and a superseded start never restarts or stops later.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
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
const answer = (url) => {
  if (url.startsWith('/api/render')) return served.render;
  if (url.startsWith('/api/raw')) return served.raw;
  if (url.startsWith('/api/live/same')) return { same: true, gain_db: null, whole: true, newest: true };
  if (url.startsWith('/api/live/print')) return { file: served.raw?.tracks?.[new URL(url, 'http://x').searchParams.get('track')]?.raw ?? null };
  return { peaks: [] };
};
const stemsPending = () => fetches.length > 0;
const releaseFetches = (only) => {
  fetches = fetches.filter((release) => !release(only));
};
const notStems = (url) => !url.startsWith('/api/audio');

let resumes = [];
const sources = [];
// Live plays through an AudioWorklet output stage, as in the browser.
globalThis.AudioWorkletNode = class { connect() {} };
globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
  AudioContext: class {
    constructor() { this.state = 'suspended'; this.currentTime = 1; this.sampleRate = 48000; this.destination = {}; this.audioWorklet = { async addModule() {} }; }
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
const { loadRender } = await import(pathToFileURL(join(clientDir, 'song.js')).href);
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

test('Stop while the Live stems are still loading leaves the transport stopped and silent', { timeout: 3000 }, async () => {
  reset('live');
  const start = playback.playFrom(0);
  playback.stopAll();
  releaseResumes();
  await settle();
  releaseFetches();
  await start;
  await settle();
  assert.equal(sounding().length, 0, 'no stem may start after Stop');
  assert.equal(live.running, false);
  assert.equal(state.playing, false);
  assert.equal(label(), 'Play');
  assert.equal(playback.position(), 0);
});

test('Play again after Stop during loading starts once, from the newer start', { timeout: 3000 }, async () => {
  reset('live');
  const first = playback.playFrom(0);
  playback.stopAll();
  playback.seek(3);
  const second = playback.playFrom(3);
  releaseResumes();
  await settle();
  releaseFetches();
  await Promise.all([first, second]);
  await settle();
  assert.equal(sounding().length, ids.length, 'one voice per stem');
  assert.deepEqual(sounding().map((source) => source.started.offset), [3, 3]);
  assert.equal(state.playing, true);
  assert.equal(label(), 'Pause');
  playback.stopAll();
  assert.equal(sounding().length, 0);
});

test('A seek while Live is starting decides where playback begins', { timeout: 3000 }, async () => {
  reset('live');
  const start = playback.playFrom(0);
  playback.seek(5);
  releaseResumes();
  await settle();
  releaseFetches();
  await start;
  await settle();
  assert.deepEqual(sounding().map((source) => source.started.offset), [5, 5]);
  assert.equal(state.playing, true);
  playback.stopAll();
});

test('Switching to the master while Live is starting leaves both paths stopped', { timeout: 3000 }, async () => {
  reset('live');
  const start = playback.playFrom(0);
  playback.setMode('master');
  releaseResumes();
  await settle();
  releaseFetches();
  await start;
  await settle();
  assert.equal(sounding().length, 0);
  assert.equal(live.running, false);
  assert.equal(playCalls, 0);
  assert.equal(state.playing, false);
  assert.equal(state.mode, 'master');
});

test('Stop while the master play() is pending pauses it without an error', { timeout: 3000 }, async () => {
  reset('master');
  const start = playback.playFrom(0);
  releaseResumes();
  await settle();
  assert.equal(playCalls, 1);
  playback.stopAll();
  await start;
  await settle();
  assert.equal(audio.paused, true);
  assert.equal(state.playing, false);
  assert.equal(label(), 'Play');
  assert.equal(element('alert').textContent, '', 'a cancelled start is not a playback failure');
});

test('Stop while the context resumes keeps the master from ever starting', { timeout: 3000 }, async () => {
  reset('master');
  const start = playback.playFrom(0);
  playback.pause();
  releaseResumes();
  await start;
  await settle();
  if (pendingPlay) pendingPlay.resolve();
  await settle();
  assert.equal(audio.paused, true);
  assert.equal(state.playing, false);
  assert.equal(label(), 'Play');
});

test('A seek while the master is starting decides where playback begins', { timeout: 3000 }, async () => {
  reset('master');
  const start = playback.playFrom(2);
  playback.seek(4);
  releaseResumes();
  await settle();
  pendingPlay?.resolve();
  await start;
  assert.equal(audio.currentTime, 4);
  assert.equal(state.playing, true);
  playback.stopAll();
});

test('An uninterrupted start still plays, pauses and stops', { timeout: 3000 }, async () => {
  reset('live');
  const start = playback.playFrom(2);
  releaseResumes();
  await settle();
  releaseFetches();
  await start;
  assert.equal(state.playing, true);
  assert.deepEqual(sounding().map((source) => source.started.offset), [2, 2]);
  playback.pause();
  assert.equal(sounding().length, 0);
  assert.equal(state.playing, false);
  reset('master');
  const master = playback.playFrom(1);
  releaseResumes();
  await settle();
  pendingPlay.resolve();
  await master;
  assert.equal(state.playing, true);
  assert.equal(audio.currentTime, 1);
  playback.stopAll();
  assert.equal(audio.paused, true);
  assert.equal(audio.currentTime, 0);
});

test('A render Live cannot play still falls back to the master and starts', { timeout: 3000 }, async () => {
  reset('live');
  state.raw = null;
  const start = playback.playFrom(1);
  await settle();
  releaseResumes();
  await settle();
  assert.equal(state.mode, 'master');
  pendingPlay.resolve();
  await start;
  assert.equal(state.playing, true);
  assert.equal(audio.currentTime, 1);
  playback.stopAll();
  assert.equal(audio.paused, true);
});

test('Reloading the render while Live is starting cancels that start', { timeout: 3000 }, async () => {
  reset('live');
  const start = playback.playFrom(0);
  const reload = loadRender('studio', false);
  releaseResumes();
  await settle();
  releaseFetches();
  await start;
  await settle();
  assert.equal(sounding().length, 0);
  assert.equal(live.running, false);
  assert.equal(state.playing, false);
  for (let round = 0; round < 3; round += 1) {
    releaseFetches();
    await settle();
  }
  await reload;
  assert.equal(sounding().length, 0);
});

test('Stop while a new render is loading under playing Live keeps it from restarting', { timeout: 3000 }, async () => {
  reset('live');
  const start = playback.playFrom(0);
  releaseResumes();
  await settle();
  releaseFetches();
  await start;
  assert.equal(state.playing, true);
  const reload = loadRender('studio', true);
  // The stems are asked for as soon as the render is read; the waveforms no longer come before them.
  await settle();
  releaseFetches();
  await settle();
  assert.ok(stemsPending(), 'the reload is fetching the new stems');
  playback.stopAll();
  releaseFetches();
  await reload;
  await settle();
  assert.equal(sounding().length, 0);
  assert.equal(live.running, false);
  assert.equal(state.playing, false);
});

test('A new render arriving while Live is starting does not cancel that Play', { timeout: 3000 }, async () => {
  reset('live');
  const start = playback.playFrom(2);
  const reload = loadRender('studio', true);
  releaseResumes();
  for (let round = 0; round < 3; round += 1) {
    await settle();
    releaseFetches(notStems);
  }
  await settle();
  assert.ok(stemsPending(), 'the Play is still loading its stems');
  releaseFetches();
  await settle();
  releaseFetches();
  await Promise.all([start, reload]);
  await settle();
  assert.equal(state.playing, true);
  assert.equal(sounding().length, ids.length);
  assert.deepEqual(sounding().map((source) => source.started.offset), [2, 2]);
  playback.stopAll();
  assert.equal(sounding().length, 0);
});

test('A different render arriving while Live is starting plays only that render, in Live', { timeout: 3000 }, async () => {
  reset('live');
  const start = playback.playFrom(1);
  releaseResumes();
  await settle();
  assert.ok(stemsPending(), 'the Play is loading the first render');
  const reload = loadRender('other', true);
  for (let round = 0; round < 6; round += 1) {
    await settle();
    releaseFetches();
  }
  await Promise.all([start, reload]);
  await settle();
  assert.equal(state.mode, 'live');
  assert.equal(state.playing, true);
  assert.equal(playCalls, 0, 'the master never starts');
  assert.equal(sounding().length, ids.length);
  assert.ok(sounding().every((source) => source.buffer.from.includes('tag=other')), 'only the new render sounds');
  assert.deepEqual(sounding().map((source) => source.started.offset), [1, 1]);
  playback.stopAll();
  assert.equal(sounding().length, 0);
  assert.equal(live.running, false);
});

test('A Play waiting for a render that fails to load is dropped, not left half-started', { timeout: 3000 }, async () => {
  reset('live');
  const start = playback.playFrom(0);
  releaseResumes();
  await settle();
  const reload = loadRender('broken', true);
  served.fail = true;
  for (let round = 0; round < 4; round += 1) {
    await settle();
    releaseFetches();
  }
  await Promise.all([start, reload]);
  await settle();
  assert.equal(sounding().length, 0);
  assert.equal(state.playing, false);
  assert.equal(playback.engaged(), false);
  assert.equal(playCalls, 0);
  assert.equal(label(), 'Play');
});
