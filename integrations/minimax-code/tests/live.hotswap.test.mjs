// A render that finishes while Live plays must not interrupt what is heard:
// tracks whose audio did not change keep sounding untouched, and changed
// tracks switch to the new audio on one future sample frame, at the position
// the old voice is playing there. Pause, seeks, song switches and newer
// renders still win while the new stems load.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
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
Object.assign(element('audio'), { readyState: 4, currentTime: 0, paused: true, loop: false, src: '', load() {}, play: async () => {}, pause() {} });
globalThis.document = { getElementById: (id) => element(id), createElement: () => element('created'), addEventListener() {}, removeEventListener() {} };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};

const RATE = 48000;
const SECONDS = 8;
// What the server renders right now: one content version per track.
let content = {};
let served = {};
let fetched = [];
let held = [];
// Track names whose stem requests answer with an error.
const failing = new Set();
globalThis.fetch = (url) => {
  const href = String(url);
  fetched.push(href);
  return new Promise((resolve) => {
    held.push((only) => {
      if (only && !only(href)) return false;
      const name = /[?&]name=([^&]*)/.exec(href);
      const version = name ? content[decodeURIComponent(name[1])] : undefined;
      const ok = !(href.startsWith('/api/audio') && name && failing.has(decodeURIComponent(name[1])));
      resolve({ ok, status: ok ? 200 : 500, json: async () => answer(href), arrayBuffer: async () => ({ href, version }) });
      return true;
    });
  });
};
const answer = (url) => (url.startsWith('/api/render') ? served.render : url.startsWith('/api/raw') ? served.raw : url.startsWith('/api/midi') ? { to_json: { notes: [] } } : { peaks: [] });
const release = (only) => { held = held.filter((go) => !go(only)); };
const notStems = (url) => !url.startsWith('/api/audio');
const stemsHeld = () => fetched.some((url) => url.startsWith('/api/audio')) && held.length > 0;

const param = (value) => ({
  value,
  events: [],
  setTargetAtTime(target, when) { this.events.push(['target', target, when]); },
  setValueAtTime(target, when) { this.events.push(['set', target, when]); },
  linearRampToValueAtTime(target, when) { this.events.push(['ramp', target, when]); },
  cancelScheduledValues(when) { this.events.push(['cancel', when]); },
});
const sources = [];
// Live plays through an AudioWorklet output stage, as in the browser.
globalThis.AudioWorkletNode = class { connect() {} };
globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
  AudioContext: class {
    constructor() { this.state = 'running'; this.currentTime = 1; this.sampleRate = RATE; this.destination = {}; this.audioWorklet = { async addModule() {} }; }
    async resume() { this.state = 'running'; }
    createGain() { return { gain: param(1), connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 2048, connect() {}, getFloatTimeDomainData() {} }; }
    createChannelSplitter() { return { connect() {} }; }
    createChannelMerger() { return { connect() {} }; }
    createMediaElementSource() { return { connect() {} }; }
    createBufferSource() {
      const ctx = this;
      const source = { buffer: null, loop: false, started: null, stopAt: null, onended: null, input: null,
        connect(node) { this.input = node; }, disconnect() {},
        start(when, offset) { this.started = { when, offset }; },
        stop(when) { if (this.stopAt === null || (when ?? ctx.currentTime) < this.stopAt) this.stopAt = when ?? ctx.currentTime; } };
      sources.push(source);
      return source;
    }
    async decodeAudioData(data) {
      const frames = SECONDS * RATE;
      const channels = [0, 1].map((c) => new Float32Array(frames).fill(data.version * 0.01 + c * 0.001));
      return { href: data.href, version: data.version, length: frames, duration: SECONDS, sampleRate: RATE, numberOfChannels: 2, getChannelData: (c) => channels[c] };
    }
  },
};

const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { live } = await import(pathToFileURL(join(clientDir, 'live.js')).href);
const playback = await import(pathToFileURL(join(clientDir, 'playback.js')).href);
const { hooks } = await import(pathToFileURL(join(clientDir, 'hooks.js')).href);
const { loadRender } = await import(pathToFileURL(join(clientDir, 'song.js')).href);
const { notePreview } = await import(pathToFileURL(join(clientDir, 'preview.js')).href);
// Preview players pump on an interval: none may outlive the tests.
after(() => {
  if (playback.engaged()) playback.pause();
  live.stopVoices();
  notePreview.clear();
});
hooks.renderAll = () => {};

const ids = ['drums', 'bass', 'keys'];
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 30; i += 1) await tick(); };
const ctx = () => live.ctx;
// Sounding at context time t: started at or before t and not stopped by then.
const soundingAt = (t) => sources.filter((s) => s.started && s.started.when <= t && (s.stopAt === null || s.stopAt > t));
const voiceOf = (source) => live.voices.find((voice) => voice.source === source);
const played = (id) => sources.filter((s) => s.started && s.buffer && String(s.buffer.href).includes('name=' + id));
const isFrame = (seconds) => Math.abs(seconds * RATE - Math.round(seconds * RATE)) < 1e-6;

function reset() {
  if (playback.engaged()) playback.pause();
  playback.stopAll();
  release();
  fetched = [];
  state.songId = 'song-' + Math.random();
  state.tag = 'studio';
  state.mode = 'live';
  state.song = { song: { bpm: 120, time_signature: [4, 4], bars: 4, loop: {}, tracks: Object.fromEntries(ids.map((id) => [id, { kind: 'midi', gain_db: 0, pan: 0 }])) } };
  state.raw = { frames: SECONDS * RATE, tracks: Object.fromEntries(ids.map((id) => [id, { raw: id + '_0000000000000001.wav' }])) };
  state.render = { receipt: { seconds: SECONDS, track_stats: Object.fromEntries(ids.map((id) => [id, {}])) }, files: [{ exists: true, kind: 'master', name: 'master-flac' }] };
  served = { render: state.render, raw: state.raw };
  state.mix = new Map(ids.map((id) => [id, { gain_db: id === 'bass' ? -3 : 0, pan: 0, mute: false, solo: false }]));
  state.liveOk = true;
  state.compareOn = false;
  content = Object.fromEntries(ids.map((id) => [id, 1]));
  element('loop').checked = false;
  failing.clear();
  notePreview.clear();
  live.buffers.clear();
  live.offset = 0;
  sources.length = 0;
}

async function playing(from, previews = 0) {
  const start = playback.playFrom(from);
  for (let i = 0; i < 3; i += 1) { await settle(); release(); }
  await start;
  assert.equal(state.playing, true);
  assert.equal(soundingAt(live.startedAt).length, ids.length - previews);
}

// The engine rendered again: the receipt names new raw files for changed tracks.
function rendered(changes) {
  for (const [id, version] of Object.entries(changes)) {
    content[id] = version;
  }
  served = {
    render: { ...state.render, receipt: { ...state.render.receipt } },
    raw: { frames: SECONDS * RATE, tracks: Object.fromEntries(ids.map((id) => [id, { raw: id + '_' + String(content[id]).padStart(16, '0') + '.wav' }])) },
  };
}

async function reloadAll(reload) {
  for (let i = 0; i < 6; i += 1) { await settle(); release(); }
  await reload;
  await settle();
}

test('An unchanged re-render under playing Live leaves every voice sounding untouched', { timeout: 5000 }, async () => {
  reset();
  await playing(2);
  const before = sources.slice();
  const clock = [live.startedAt, live.offset];
  ctx().currentTime = 3.4;
  rendered({});
  await reloadAll(loadRender('studio', true));
  assert.equal(sources.length, before.length, 'no voice is started again');
  assert.ok(before.every((s) => s.stopAt === null), 'no voice is stopped, so nothing drops out');
  assert.deepEqual([live.startedAt, live.offset], clock, 'the transport clock is unchanged');
  assert.equal(state.playing, true);
  assert.ok(fetched.some((url) => url.startsWith('/api/audio') && url.includes('fresh=1')), 'the new stems are read past the server cache');
  playback.stopAll();
  assert.equal(soundingAt(ctx().currentTime + 1).length, 0);
});

test('A changed track switches on one future frame at the playing position, the others keep sounding', { timeout: 5000 }, async () => {
  reset();
  await playing(2);
  const [drums, bass, keys] = ['drums', 'bass', 'keys'].map((id) => played(id)[0]);
  ctx().currentTime = 3.4;
  rendered({ bass: 2 });
  const reload = loadRender('studio', true);
  for (let i = 0; i < 6; i += 1) { await settle(); release(); }
  const swapNow = ctx().currentTime;
  await reload;
  await settle();
  assert.equal(drums.stopAt, null, 'drums never stop');
  assert.equal(keys.stopAt, null, 'keys never stop');
  const next = played('bass').filter((s) => s !== bass);
  assert.equal(next.length, 1, 'one new bass voice');
  const fresh = next[0];
  assert.equal(fresh.buffer.version, 2, 'the new voice plays the new render');
  const at = fresh.started.when;
  assert.ok(at > swapNow, 'the switch is scheduled ahead of the audio clock');
  assert.ok(isFrame(at), 'the switch lands on a sample frame');
  const position = live.offset + (at - live.startedAt);
  assert.ok(Math.abs(fresh.started.offset - position) < 1e-9, 'the new voice starts where the old one is playing at that frame');
  assert.ok(bass.stopAt !== null && bass.stopAt >= at, 'the old bass plays up to the switch');
  // Old and new overlap only inside a short fade, so the edge neither clicks nor doubles.
  const fade = bass.stopAt - at;
  assert.ok(fade >= 0 && fade <= 0.02, 'the overlap is at most 20 ms');
  if (fade > 0) {
    const out = voiceOf(bass) ? voiceOf(bass).input.gain.events : bass.input.gain.events;
    const inn = voiceOf(fresh).input.gain.events;
    assert.deepEqual(out.filter((e) => e[0] !== 'cancel'), [['set', 1, at], ['ramp', 0, at + fade]]);
    assert.deepEqual(inn.filter((e) => e[0] !== 'cancel'), [['set', 0, at], ['ramp', 1, at + fade]]);
  }
  for (const t of [at - 1 / RATE, at + fade + 1 / RATE]) {
    assert.deepEqual(soundingAt(t).map((s) => String(s.buffer.href).match(/name=(\w+)/)[1]).sort(), ['bass', 'drums', 'keys'], 'one voice per track at ' + t);
  }
  const gains = voiceOf(fresh);
  assert.ok(Math.abs(gains.left.gain.value - Math.SQRT1_2 * Math.SQRT2 * Math.pow(10, -3 / 20)) < 1e-6, 'the new voice starts at its fader level, not at unity');
  playback.stopAll();
  assert.equal(soundingAt(ctx().currentTime + 1).length, 0);
  assert.equal(live.voices.length, 0);
});

test('Pause while the new stems load wins: nothing restarts afterwards', { timeout: 5000 }, async () => {
  reset();
  await playing(1);
  ctx().currentTime = 2;
  rendered({ bass: 2, keys: 2 });
  const reload = loadRender('studio', true);
  for (let i = 0; i < 4; i += 1) { await settle(); release(notStems); }
  assert.ok(stemsHeld(), 'the reload is fetching stems');
  const count = sources.length;
  playback.pause();
  await reloadAll(reload);
  assert.equal(sources.length, count, 'no voice starts after the Pause');
  assert.equal(soundingAt(ctx().currentTime + 0.5).length, 0);
  assert.equal(state.playing, false);
  assert.equal(live.running, false);
});

test('A seek while the new stems load plays from the seek, and the switch follows the new position', { timeout: 5000 }, async () => {
  reset();
  await playing(1);
  ctx().currentTime = 2;
  rendered({ bass: 2 });
  const reload = loadRender('studio', true);
  for (let i = 0; i < 4; i += 1) { await settle(); release(notStems); }
  assert.ok(stemsHeld());
  playback.seek(5);
  const afterSeek = sources.filter((s) => s.started && s.stopAt === null);
  assert.equal(afterSeek.length, ids.length, 'the current render keeps playing from the seek');
  assert.ok(afterSeek.every((s) => s.started.offset === 5));
  await reloadAll(reload);
  const bass = played('bass').filter((s) => s.buffer.version === 2);
  assert.equal(bass.length, 1);
  assert.ok(Math.abs(bass[0].started.offset - (5 + (bass[0].started.when - live.startedAt))) < 1e-9);
  assert.ok(afterSeek.filter((s) => !String(s.buffer.href).includes('name=bass')).every((s) => s.stopAt === null));
  playback.stopAll();
});

test('A newer render replaces a switch still loading: only the newest audio sounds, once per track', { timeout: 5000 }, async () => {
  reset();
  await playing(0);
  ctx().currentTime = 1.5;
  rendered({ bass: 2 });
  const first = loadRender('studio', true);
  for (let i = 0; i < 4; i += 1) { await settle(); release(notStems); }
  assert.ok(stemsHeld());
  rendered({ bass: 3 });
  const second = loadRender('studio', true);
  await reloadAll(Promise.all([first, second]));
  const t = ctx().currentTime + 1;
  const now = soundingAt(t);
  assert.equal(now.length, ids.length, 'one voice per track');
  assert.equal(now.find((s) => String(s.buffer.href).includes('name=bass')).buffer.version, 3);
  assert.ok(played('drums').length === 1, 'drums were never restarted');
  playback.stopAll();
});

test('A render that lands while stopped is what the next Play hears', { timeout: 5000 }, async () => {
  reset();
  await playing(0);
  playback.pause();
  rendered({ keys: 4 });
  await reloadAll(loadRender('studio', true));
  fetched = [];
  await playing(live.offset);
  assert.equal(soundingAt(live.startedAt).find((s) => String(s.buffer.href).includes('name=keys')).buffer.version, 4);
  assert.ok(fetched.filter((url) => url.startsWith('/api/audio')).every((url) => url.includes('fresh=1')));
  playback.stopAll();
});

test('Inside a loop the switch starts at the wrapped position', { timeout: 5000 }, async () => {
  reset();
  element('loop').checked = true;
  state.song.song.loop = { enabled: true, start_bar: 0, end_bar: 1 };
  await playing(1.5);
  ctx().currentTime = 3.3;
  rendered({ bass: 2 });
  await reloadAll(loadRender('studio', true));
  const bass = played('bass').find((s) => s.buffer.version === 2);
  const raw = live.offset + (bass.started.when - live.startedAt);
  assert.ok(raw > 2, 'the playhead has wrapped');
  assert.ok(Math.abs(bass.started.offset - (raw % 2)) < 1e-9);
  assert.equal(bass.loop, true);
  playback.stopAll();
});

test('Past the end of a changed stem no fragment of it is started', { timeout: 5000 }, async () => {
  reset();
  await playing(SECONDS - 0.12);
  ctx().currentTime = live.startedAt + 0.1;
  rendered({ bass: 2 });
  await reloadAll(loadRender('studio', true));
  assert.equal(played('bass').filter((s) => s.buffer.version === 2).length, 0);
  playback.stopAll();
});

test('Inside the last 10 ms of a changed stem the switch starts at the playing position, so nothing already heard sounds again', { timeout: 5000 }, async () => {
  reset();
  await playing(SECONDS - 0.12);
  ctx().currentTime = live.startedAt + 0.015;
  rendered({ bass: 2 });
  await reloadAll(loadRender('studio', true));
  const fresh = played('bass').filter((s) => s.buffer.version === 2);
  assert.equal(fresh.length, 1, 'one new bass voice');
  const at = fresh[0].started.when;
  const position = live.offset + (at - live.startedAt);
  assert.ok(position > SECONDS - 0.01 && position < SECONDS, 'the switch frame falls inside the last 10 ms of the stem');
  assert.ok(Math.abs(fresh[0].started.offset - position) < 1e-9, 'the new voice starts where the old one plays at that frame');
  playback.stopAll();
});

test('While a finished render loads, the playing render stays loaded so Stop and Pause stay available', { timeout: 5000 }, async () => {
  reset();
  await playing(1);
  const current = state.render;
  ctx().currentTime = 2;
  rendered({ bass: 2 });
  const reload = loadRender('studio', true);
  await settle();
  assert.ok(fetched.some((url) => url.startsWith('/api/render')) && held.length > 0, 'the new render is still loading');
  // tracks.js disables Play and Stop while state.render is empty.
  assert.equal(state.render, current, 'the playing render is still loaded');
  assert.ok(state.raw, 'its stems are still known');
  playback.stopAll();
  await reloadAll(reload);
  assert.equal(state.playing, false);
  assert.equal(soundingAt(ctx().currentTime + 0.5).length, 0);
  assert.equal(state.render, served.render, 'the new render is loaded afterwards');
});

test('A stem that fails to load keeps its current render playing, and the next load retries it', { timeout: 5000 }, async () => {
  reset();
  await playing(1);
  const [drums, bass] = ['drums', 'bass'].map((id) => played(id)[0]);
  ctx().currentTime = 2;
  rendered({ bass: 2, keys: 2 });
  failing.add('bass');
  await reloadAll(loadRender('studio', true));
  assert.equal(drums.stopAt, null);
  assert.equal(bass.stopAt, null, 'the current bass keeps playing until its replacement can play');
  assert.equal(played('keys').filter((s) => s.buffer.version === 2).length, 1, 'the stems that did load switch over');
  playback.pause();
  failing.clear();
  fetched = [];
  await playing(live.offset);
  assert.ok(fetched.some((url) => url.includes('name=bass') && url.includes('fresh=1')), 'the failed stem is fetched again');
  assert.equal(soundingAt(live.startedAt).find((s) => String(s.buffer.href).includes('name=bass')).buffer.version, 2);
  playback.stopAll();
});

test('A preview kept across a hot switch to another render follows the mixer of the new one', { timeout: 5000 }, async () => {
  reset();
  notePreview.edited('keys', [], null);
  await playing(1, 1);
  assert.ok(live.voices.some((voice) => voice.preview && voice.id === 'keys'));
  ctx().currentTime = 2;
  rendered({});
  await reloadAll(loadRender('final', true));
  assert.equal(state.tag, 'final');
  const kept = live.voices.filter((voice) => !voice.ending);
  assert.equal(kept.length, ids.length);
  assert.ok(kept.every((voice) => voice.key === live.key), 'every playing voice belongs to the loaded render');
  playback.stopAll();
  notePreview.clear();
});

test('Editing a track whose switch is still pending crosses its outgoing render into the preview at that switch', { timeout: 5000 }, async () => {
  reset();
  await playing(1);
  const keys = played('keys')[0];
  ctx().currentTime = 2;
  rendered({ keys: 2 });
  await reloadAll(loadRender('studio', true));
  assert.ok(keys.stopAt > ctx().currentTime, 'the switch is still ahead');
  const incoming = played('keys').filter((s) => s !== keys);
  assert.equal(incoming.length, 1);
  notePreview.edited('keys', [], null);
  live.refreshPreview();
  const now = ctx().currentTime;
  const preview = live.voices.find((voice) => voice.id === 'keys' && voice.preview && !voice.ending);
  assert.ok(preview, 'keys plays its edited notes');
  assert.equal(preview.at, incoming[0].started.when, 'the preview takes over where the new render would have started');
  assert.ok(incoming[0].stopAt <= incoming[0].started.when, 'the new render of keys never sounds');
  assert.ok(Math.abs(keys.stopAt - preview.at - 0.01) < 1e-9, 'the outgoing render crosses into the preview over the 10 ms fade');
  assert.deepEqual(soundingAt(preview.at + 0.0101).filter((s) => String(s.buffer.href).includes('name=keys')), [], 'no keys render sounds beside the preview past the fade');
  assert.ok(soundingAt(now + 0.5).every((s) => !String(s.buffer.href).includes('name=keys')));
  assert.equal(live.voices.filter((voice) => voice.id === 'keys' && !voice.ending).length, 1, 'only the preview plays keys');
  playback.stopAll();
  notePreview.clear();
});
