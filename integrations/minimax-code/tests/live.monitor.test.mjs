// Live monitoring is wired as the only way a Live track reaches the
// speakers: every track strip feeds one AudioWorklet stage (6 dB of headroom
// into a -1 dBTP true-peak limiter) that feeds the output. The engine master
// keeps its direct route. If the stage cannot run, Live never starts
// unprotected: Play falls back to the engine master and says why.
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
    elements.set(id, { id, hidden: false, disabled: false, textContent: '', style: {}, dataset: {},
      parentElement: { setAttribute() {} }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, append() {}, querySelectorAll: () => [] });
  }
  return elements.get(id);
};
const audio = Object.assign(element('audio'), { readyState: 4, currentTime: 0, paused: true, plays: 0, load() {}, async play() { this.plays += 1; this.paused = false; }, pause() { this.paused = true; } });
globalThis.document = { getElementById: (id) => element(id), createElement: () => element('created'), addEventListener() {}, removeEventListener() {} };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => ({ from: String(url) }) });

// A graph that remembers every connection.
let nodes = [];
const node = (kind, extra = {}) => {
  const item = { kind, targets: [], connect(target) { this.targets.push(target); return target; }, disconnect() { this.targets = []; }, ...extra };
  nodes.push(item);
  return item;
};
let modules = [];
let failModule = null;
let contexts = 0;
const workletNodes = [];
globalThis.AudioWorkletNode = class {
  constructor(ctx, name, options) {
    if (!modules.length) throw Object.assign(new Error('no module'), { name: 'InvalidStateError' });
    Object.assign(this, node('worklet'), { ctx, name, options, onprocessorerror: null });
    workletNodes.push(this);
  }
};
globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
  AudioContext: class {
    constructor() {
      contexts += 1;
      this.state = 'running'; this.currentTime = 1; this.sampleRate = 48000; this.destination = node('destination');
      this.audioWorklet = { addModule: async (url) => { await Promise.resolve(); if (failModule) throw failModule; modules.push(url); } };
    }
    async resume() {}
    createGain() { return node('gain', { gain: { value: 1, setTargetAtTime() {}, setValueAtTime() {}, linearRampToValueAtTime() {} } }); }
    createAnalyser() { return node('analyser', { fftSize: 2048, getFloatTimeDomainData() {} }); }
    createChannelSplitter() { return node('split'); }
    createChannelMerger() { return node('merge'); }
    createMediaElementSource() { return node('media'); }
    createBufferSource() { return node('buffer', { buffer: null, started: null, start(when, offset) { this.started = { when, offset }; }, stop() {} }); }
    async decodeAudioData(buffer) { return { duration: 8, length: 384000, from: buffer.from }; }
  },
};

const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { live } = await import(pathToFileURL(join(clientDir, 'live.js')).href);
const playback = await import(pathToFileURL(join(clientDir, 'playback.js')).href);

const ids = ['drums', 'bass'];
function song(mode) {
  if (state.playing) playback.pause();
  state.songId = 'song-' + Math.random();
  state.tag = 'studio';
  state.song = { song: { bpm: 120, time_signature: [4, 4], bars: 4, loop: {}, tracks: Object.fromEntries(ids.map((id) => [id, { kind: 'midi', gain_db: 0, pan: 0 }])) } };
  state.raw = { frames: 384000, tracks: Object.fromEntries(ids.map((id) => [id, { raw: true }])) };
  state.render = { receipt: { seconds: 8, track_stats: Object.fromEntries(ids.map((id) => [id, {}])) }, files: [{ exists: true, kind: 'master', name: 'master-flac' }] };
  state.mix = new Map(ids.map((id) => [id, { gain_db: 0, pan: 0, mute: false, solo: false }]));
  state.liveOk = true;
  state.liveNote = '';
  state.compareOn = false;
  state.mode = mode;
  live.buffers.clear();
  element('alert').textContent = '';
}
function fresh() {
  live.stopVoices();
  live.running = false;
  live.ctx = null;
  live.out = null;
  live.monitor = null;
  live.monitoring = null;
  nodes = [];
  modules = [];
  workletNodes.length = 0;
  failModule = null;
}
// Every node a source reaches by following connections.
const reach = (from) => {
  const seen = new Set();
  const walk = (item) => { if (!item || seen.has(item)) return; seen.add(item); for (const target of item.targets || []) walk(target); };
  walk(from);
  return seen;
};

test('one output stage is loaded and connected once, even when several callers start audio together', async () => {
  fresh();
  await Promise.all([live.ensure(), live.ensure(), live.ensure()]);
  assert.equal(await live.monitoring, true);
  assert.deepEqual(modules, ['/live-limiter.js']);
  assert.equal(workletNodes.length, 1);
  const stage = workletNodes[0];
  assert.equal(stage.name, 'pawmusic-live-limiter');
  assert.deepEqual(stage.options, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
  assert.deepEqual(stage.targets, [live.out], 'the stage feeds the output and nothing else');
  assert.equal(live.monitor, stage);
  assert.ok(reach(live.out).has(live.ctx.destination));
});

test('every Live track reaches the output only through the stage, never directly', async () => {
  fresh();
  song('live');
  await playback.playFrom(0);
  assert.equal(state.playing, true);
  assert.equal(state.mode, 'live');
  assert.equal(live.voices.length, ids.length);
  const stage = live.monitor;
  for (const voice of live.voices) {
    const merges = nodes.filter((item) => item.kind === 'merge' && reach(voice.input).has(item));
    assert.equal(merges.length, 1);
    assert.deepEqual(merges[0].targets, [stage], 'strip ' + voice.id + ' feeds the stage');
    assert.ok(!voice.input.targets.includes(live.out));
    // Removing the stage must cut the track off from the speakers: there is no second route.
    const saved = stage.targets;
    stage.targets = [];
    assert.ok(!reach(voice.source).has(live.ctx.destination), 'strip ' + voice.id + ' has no route around the stage');
    stage.targets = saved;
    assert.ok(reach(voice.source).has(live.ctx.destination));
  }
  playback.pause();
});

test('the engine master keeps its direct route to the output, outside the stage', async () => {
  fresh();
  song('master');
  audio.plays = 0;
  await playback.playFrom(0);
  assert.equal(audio.plays, 1);
  const source = playback.mediaSource;
  assert.deepEqual(source.targets, [live.out]);
  assert.ok(!reach(source).has(live.monitor), 'the master never passes the Live stage');
  playback.pause();
});

test('when the stage cannot load, Live never starts and Play falls back to the engine master with the reason', async () => {
  fresh();
  failModule = Object.assign(new Error('module failed'), { name: 'AbortError' });
  song('live');
  audio.plays = 0;
  await playback.playFrom(0);
  assert.equal(await live.monitoring, false);
  assert.equal(nodes.filter((item) => item.kind === 'buffer').length, 0, 'no Live stem was even created');
  assert.equal(live.voices.length, 0);
  assert.equal(state.liveOk, false);
  assert.match(state.liveNote, /output limiter/);
  assert.equal(state.mode, 'master');
  assert.equal(audio.plays, 1, 'the engine master plays instead');
  assert.equal(element('mode-note').textContent, state.liveNote);
  assert.equal(element('mode-live').disabled, true);
  playback.pause();
});

test('a processor error during Live hands playback to the master at the same place and keeps Live off', async () => {
  fresh();
  song('live');
  await playback.playFrom(2);
  assert.equal(live.voices.length, ids.length);
  const stage = live.monitor;
  const merges = live.voices.map((voice) => nodes.find((item) => item.kind === 'merge' && reach(voice.input).has(item)));
  assert.equal(merges.filter(Boolean).length, ids.length);
  audio.plays = 0;
  stage.onprocessorerror(new Event('processorerror'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(state.liveOk, false);
  assert.match(element('alert').textContent, /output limiter/);
  // The Live voices stay on the failed stage, which outputs silence, and stop there instead of being rerouted around it.
  for (const merge of merges) assert.ok(merge.targets.every((target) => target === stage));
  assert.equal(live.voices.length, 0, 'Live stops');
  assert.equal(state.mode, 'master');
  assert.equal(state.playing, true, 'playback continues on the master');
  assert.equal(audio.plays, 1);
  assert.ok(Math.abs(audio.currentTime - 2) < 0.5, 'the master continues where Live was');
  assert.equal(element('mode-live').disabled, true);
  assert.equal(element('mode-note').textContent, state.liveNote);
  assert.equal(live.monitor, null, 'auditions no longer target the failed stage');
  playback.pause();
  state.mode = 'live';
  audio.plays = 0;
  const built = nodes.filter((item) => item.kind === 'buffer').length;
  await playback.playFrom(0);
  assert.equal(nodes.filter((item) => item.kind === 'buffer').length, built, 'no new Live stem after the failure');
  assert.equal(state.mode, 'master');
  assert.equal(audio.plays, 1);
  playback.pause();
});

test('the Live mode note says the mix plays 6 dB down into a -1 dBTP limiter', () => {
  state.mode = 'live';
  assert.match(playback.modeNote(), /6 dB down into a −1 dBTP peak limiter/);
  assert.doesNotMatch(playback.modeNote(), /no sidechain, returns or limiter/);
});
