// Edited notes on built-in synth tracks play live instead of the track's stale
// render: the render buffer is never started for that track, notes are
// scheduled on the transport clock (including loop wraps and edits made while
// playing), stop releases every voice, and unsupported tracks keep the render.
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

const param = () => ({
  value: 1, events: [],
  setTargetAtTime(value) { this.value = value; },
  setValueAtTime(value, at) { this.events.push(['set', value, at]); },
  linearRampToValueAtTime(value, at) { this.events.push(['ramp', value, at]); },
  cancelScheduledValues() {},
});
const sources = [];
class FakeContext {
  constructor() { this.state = 'running'; this.currentTime = 0; this.sampleRate = 48000; this.destination = {}; }
  async resume() {}
  createGain() { return { gain: param(), connect() {}, disconnect() {} }; }
  createAnalyser() { return { fftSize: 2048, connect() {}, getFloatTimeDomainData() {} }; }
  createChannelSplitter() { return { connect() {}, disconnect() {} }; }
  createChannelMerger() { return { connect() {}, disconnect() {} }; }
  createBuffer(channels, length, rate) {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return { length, numberOfChannels: channels, sampleRate: rate, duration: length / rate, data, copyToChannel(arr, ch) { data[ch].set(arr); } };
  }
  createBufferSource() {
    const source = { buffer: null, loop: false, started: null, stopped: null, connect() {}, disconnect() {},
      start(when, offset) { this.started = { when, offset: offset || 0 }; }, stop(when) { this.stopped = when ?? this.started?.when ?? 0; } };
    sources.push(source);
    return source;
  }
  async decodeAudioData() { return { duration: 4, length: 192000 }; }
}
globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {}, AudioContext: FakeContext };

const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { live } = await import(pathToFileURL(join(clientDir, 'live.js')).href);
const { notePreview } = await import(pathToFileURL(join(clientDir, 'preview.js')).href);

const RENDERED = { duration: 4, length: 192000, rendered: true };
const note = (beat, pitch, dur = 0.5) => ({ beat, dur, pitch, vel: 100, ch: 0, track: 0 });

function setup(extra = {}) {
  notePreview.clear();
  sources.length = 0;
  state.songId = 'song';
  state.tag = 'studio';
  state.jobs = [];
  state.song = { song: { bpm: 120, time_signature: [4, 4], bars: 2, loop: {}, tracks: {
    lead: { kind: 'midi', engine: { type: 'synth', name: 'sine', params: {} }, gain_db: 0, pan: 0 },
    pad: { kind: 'midi', engine: { type: 'synth', name: 'pad', params: {} }, fx: [{ fx: 'Reverb' }], gain_db: 0, pan: 0 },
    ...extra,
  } } };
  state.mix = new Map(Object.keys(state.song.song.tracks).map((id) => [id, { gain_db: 0, pan: 0, mute: false, solo: false }]));
  live.ctx = new FakeContext();
  live.out = live.ctx.createGain();
  live.key = 'song|studio';
  live.buffers = new Map([['lead', RENDERED], ['pad', RENDERED]]);
  live.voices = [];
  live.running = false;
}

const renderSources = () => sources.filter((s) => s.buffer === RENDERED && s.started);
const noteSources = () => sources.filter((s) => s.buffer && !s.buffer.rendered && s.started);

test('an edited synth track plays its notes live and never its stale render', () => {
  setup();
  notePreview.edited('lead', [note(0, 72), note(1, 76)], null);
  assert.equal(live.startVoices(0), true);
  const when0 = live.startedAt;
  assert.equal(renderSources().length, 1, 'only the pad render starts');
  assert.equal(live.voices.filter((v) => v.id === 'lead').length, 1);
  assert.ok(live.voices.find((v) => v.id === 'lead').preview);
  assert.deepEqual(noteSources().map((s) => s.started.when), [when0], 'the first note starts with the transport');
  live.ctx.currentTime = when0 + 0.4;
  live.voices.find((v) => v.id === 'lead').source.pump();
  const starts = noteSources().map((s) => s.started.when);
  assert.equal(starts.length, 2);
  assert.ok(Math.abs(starts[1] - (when0 + 0.5)) < 1e-9, 'beat 1 at 120 BPM starts 0.5 s after beat 0');
  live.stopVoices();
});

test('the transport wraps at the loop end and plays the edited notes again', () => {
  setup();
  notePreview.edited('lead', [note(0, 72)], null);
  element('loop').checked = true;
  state.song.song.loop = { enabled: true, start_bar: 0, end_bar: 1 };
  live.startVoices(1.5);
  element('loop').checked = false;
  const player = live.voices.find((v) => v.id === 'lead').source;
  const when0 = live.startedAt;
  for (let t = 0; t <= 1; t += 0.02) {
    live.ctx.currentTime = when0 + t;
    player.pump();
  }
  const starts = noteSources().map((s) => s.started.when);
  assert.equal(starts.length, 1);
  assert.ok(Math.abs(starts[0] - (when0 + 0.5)) < 1e-9, 'the bar-1 note plays when the 2 s loop wraps');
  live.stopVoices();
});

test('starting inside a note plays the rest of it from the right offset', () => {
  setup();
  notePreview.edited('lead', [note(0, 72, 2)], null);
  live.startVoices(0.4);
  const [first] = noteSources();
  assert.ok(Math.abs(first.started.offset - 0.4) < 1e-9);
  live.stopVoices();
});

test('edits while playing: a deleted note is cancelled, an inserted note is scheduled, unchanged notes keep sounding', () => {
  setup();
  notePreview.edited('lead', [note(0, 72, 1), note(0.75, 74)], null);
  live.startVoices(0);
  const when0 = live.startedAt;
  const player = live.voices.find((v) => v.id === 'lead').source;
  live.ctx.currentTime = when0 + 0.2;
  player.pump();
  const [held, removed] = noteSources();
  notePreview.edited('lead', [note(0, 72, 1), note(1.5, 79)], null);
  assert.equal(held.stopped, null, 'the sounding note that did not change keeps playing');
  assert.notEqual(removed.stopped, null, 'the note that was deleted before it started is stopped');
  for (let t = 0.2; t <= 0.9; t += 0.02) {
    live.ctx.currentTime = when0 + t;
    player.pump();
  }
  const fresh = noteSources().filter((s) => s !== held && s !== removed);
  assert.equal(fresh.length, 1);
  assert.ok(Math.abs(fresh[0].started.when - (when0 + 0.75)) < 1e-9);
  live.stopVoices();
});

test('the first edit while the render plays swaps that track to live notes without doubling it', () => {
  setup();
  live.startVoices(0);
  live.running = true;
  assert.equal(renderSources().length, 2);
  const leadRender = live.voices.find((v) => v.id === 'lead').source;
  live.ctx.currentTime = live.startedAt + 0.3;
  notePreview.edited('lead', [note(0, 72, 2)], null);
  live.refreshPreview();
  assert.notEqual(leadRender.stopped, null, 'the stale render of the lead stops');
  assert.deepEqual(live.voices.filter((v) => v.id === 'lead' && !v.ending).map((v) => Boolean(v.preview)), [true]);
  assert.equal(noteSources().length, 1, 'the held note resumes inside its length');
  const start = noteSources()[0].started.when;
  assert.ok(start > live.ctx.currentTime, 'the switch is scheduled ahead of the clock');
  assert.ok(Math.abs(leadRender.stopped - start - 0.01) < 1e-9, 'the render ends one 10 ms crossfade after the notes start, not later');
  live.stopVoices();
});

test('stop releases every preview voice with a short fade', () => {
  setup();
  notePreview.edited('lead', [note(0, 72, 4)], null);
  live.startVoices(0);
  live.ctx.currentTime = live.startedAt + 0.1;
  live.voices.find((v) => v.id === 'lead').source.pump();
  live.stopVoices();
  for (const source of noteSources()) {
    assert.notEqual(source.stopped, null);
    assert.ok(source.stopped - live.ctx.currentTime < 0.02, 'voices stop within 20 ms');
  }
  assert.deepEqual(notePreview.debug().players, []);
});

test('a synth track with effects keeps its render and gets no live notes', () => {
  setup();
  notePreview.edited('pad', [note(0, 60)], null);
  live.startVoices(0);
  assert.equal(renderSources().length, 2);
  assert.ok(live.voices.every((v) => !v.preview));
  assert.equal(notePreview.audition(live.ctx, live.out, 'pad', [note(0, 60)]), false);
  live.stopVoices();
});

test('a render that started after the edit was saved replaces the preview again', () => {
  setup();
  notePreview.edited('lead', [note(0, 72)], null);
  notePreview.saved('lead', [note(0, 72)]);
  const savedAt = Date.now();
  state.jobs = [{ kind: 'render_song', songId: 'song', status: 'done', startedAt: savedAt - 5000, result: { tag: 'studio' } }];
  live.startVoices(0);
  assert.ok(live.voices.some((v) => v.id === 'lead' && v.preview), 'an older render does not contain the edit');
  live.stopVoices();
  state.jobs.push({ kind: 'render_song', songId: 'song', status: 'done', startedAt: savedAt + 1000, result: { tag: 'studio' } });
  sources.length = 0;
  live.startVoices(0);
  assert.equal(renderSources().length, 2, 'the newer render plays for both tracks');
  assert.ok(live.voices.every((v) => !v.preview));
  live.stopVoices();
});

test('an audition starts now, and the next audition fades the previous one', () => {
  setup();
  live.ctx.currentTime = 3;
  assert.equal(notePreview.audition(live.ctx, live.out, 'lead', [note(0, 72), note(0, 76)]), true);
  const first = noteSources();
  assert.equal(first.length, 2);
  assert.ok(first.every((s) => s.started.when === 3));
  live.ctx.currentTime = 3.05;
  notePreview.audition(live.ctx, live.out, 'lead', [note(0, 74)]);
  assert.ok(first.every((s) => s.stopped !== null && s.stopped <= 3.05 + 0.02));
  assert.equal(noteSources().length, 3);
  notePreview.stopAudition(live.ctx);
});

// Review round 1 regressions.
let midiOnDisk = null;
let failNext = [];
let reads = 0;
globalThis.fetch = async (url) => {
  if (!String(url).startsWith('/api/midi?')) throw new Error('unexpected fetch ' + url);
  reads += 1;
  const fail = failNext.shift();
  if (fail) return fail();
  if (!midiOnDisk) return { ok: false, status: 404, json: async () => ({ error: { code: 'unknown_track', message: 'That track is not in this song.' } }) };
  return { ok: true, json: async () => midiOnDisk };
};
const networkDown = () => { throw new TypeError('Failed to fetch'); };
const busy = () => ({ ok: false, status: 503, json: async () => ({ error: { code: 'helper_busy', message: 'The helper is busy.' } }) });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const toDisk = (notes) => ({ to_json: { notes: notes.map((n) => ({ start_beat: n.beat, dur_beat: n.dur, pitch: n.pitch, velocity: n.vel, channel: n.ch, track: n.track })), cc: [], wheel: [] } });

test('a song reload re-reads the saved notes of a previewed track that is not open in the roll', async () => {
  setup({ bass: { kind: 'midi', engine: { type: 'synth', name: 'sine', params: {} }, gain_db: 0, pan: 0 } });
  live.buffers.set('bass', RENDERED);
  state.midiTrack = 'bass';
  notePreview.edited('bass', [note(0, 40)], null);
  notePreview.saved('bass', [note(0, 40)]);
  state.midiTrack = 'lead';
  // History Undo restored the original bass notes on disk and reloaded the song.
  midiOnDisk = toDisk([note(0, 36)]);
  state.song = { song: { ...state.song.song } };
  live.startVoices(0);
  assert.ok(live.voices.some((v) => v.id === 'bass' && !v.preview), 'the render plays while the saved notes are read');
  live.running = true;
  await flush();
  await flush();
  assert.deepEqual(live.voices.filter((v) => v.id === 'bass' && !v.ending).map((v) => Boolean(v.preview)), [true], 'the read-back notes take over without doubling');
  assert.ok(live.voices.filter((v) => v.id === 'bass' && v.ending).every((v) => !v.preview && v.source.stopped !== null), 'the render only fades out');
  const bass = live.voices.find((v) => v.id === 'bass' && !v.ending);
  bass.source.pump();
  live.stopVoices();
  // A track whose notes cannot be read falls back to its render.
  midiOnDisk = null;
  state.song = { song: { ...state.song.song } };
  live.startVoices(0);
  await flush();
  await flush();
  assert.equal(notePreview.replaces('bass'), false);
  live.stopVoices();
  state.midiTrack = '';
});

test('voices of tracks with different expression curves are not shared through the cache', () => {
  setup({ twin: { kind: 'midi', engine: { type: 'synth', name: 'sine', params: {} }, gain_db: 0, pan: 0 } });
  const loud = { cc: [{ beat: 0, ch: 0, control: 11, value: 127 }], wheel: [] };
  const soft = { cc: [{ beat: 0, ch: 0, control: 11, value: 20 }], wheel: [] };
  notePreview.edited('lead', [note(0, 72)], { to_json: loud });
  notePreview.edited('twin', [note(0, 72)], { to_json: soft });
  live.startVoices(0);
  const [a, b] = noteSources();
  const peak = (s) => s.buffer.data[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.notEqual(a.buffer, b.buffer);
  assert.ok(peak(a) > 4 * peak(b), 'CC11 20 plays much softer than CC11 127');
  live.stopVoices();
});

test('starting inside a release tail or a drum decay plays the rest of it', () => {
  setup({ beat: { kind: 'midi', engine: { type: 'synth', name: 'kit', params: {} }, gain_db: 0, pan: 0 } });
  state.song.song.tracks.lead.engine.name = 'pad';
  notePreview.edited('lead', [note(0, 60, 1)], null);
  notePreview.edited('beat', [note(0, 49, 0.25)], null);
  live.startVoices(0.6);
  const offsets = noteSources().map((s) => Math.round(s.started.offset * 1000) / 1000).sort();
  assert.deepEqual(offsets, [0.6, 0.6], 'pad release (0.5 s + 0.35 s) and crash decay (0.65 s) still sound at 0.6 s');
  live.stopVoices();
});

test('reading back unchanged notes keeps the save time, so the render that has them takes over', () => {
  setup();
  state.midiTrack = 'lead';
  notePreview.edited('lead', [note(0, 72)], null);
  notePreview.saved('lead', [note(0, 72)]);
  const renderStarted = Date.now() + 1;
  while (Date.now() <= renderStarted) { /* wait one millisecond */ }
  notePreview.loaded('lead', [note(0, 72)], { to_json: { cc: [], wheel: [] } });
  state.jobs = [{ kind: 'render_song', songId: 'song', status: 'done', startedAt: renderStarted, result: { tag: 'studio' } }];
  live.startVoices(0);
  assert.ok(live.voices.every((v) => !v.preview), 'the render started after the save plays');
  live.stopVoices();
  state.midiTrack = '';
});

function editedBass() {
  setup({ bass: { kind: 'midi', engine: { type: 'synth', name: 'sine', params: {} }, gain_db: 0, pan: 0 } });
  live.buffers.set('bass', RENDERED);
  state.midiTrack = 'bass';
  notePreview.edited('bass', [note(0, 40)], null);
  notePreview.saved('bass', [note(0, 40)]);
  state.midiTrack = 'lead';
  element('alert').textContent = '';
  element('status').textContent = '';
}

test('a transient read failure keeps the edit, says the render plays, and recovers on the retry', async () => {
  for (const failure of [networkDown, busy]) {
    editedBass();
    midiOnDisk = toDisk([note(0, 40)]);
    failNext = [failure];
    reads = 0;
    state.song = { song: { ...state.song.song } };
    live.startVoices(0);
    live.running = true;
    await flush();
    await flush();
    assert.ok(notePreview.debug().edits.includes('bass'), 'the edit survives a failed read');
    assert.match(element('alert').textContent, /edited notes of bass could not be read.*plays its render until they are; retrying/);
    assert.ok(live.voices.some((v) => v.id === 'bass' && !v.preview), 'the render plays, flagged, while the read is retried');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flush();
    assert.equal(reads, 2, 'the read is retried once');
    assert.deepEqual(live.voices.filter((v) => v.id === 'bass' && !v.ending).map((v) => Boolean(v.preview)), [true], 'the edit plays again after the retry, once');
    assert.ok(live.voices.filter((v) => v.id === 'bass' && v.ending).every((v) => !v.preview && v.source.stopped !== null), 'the render only fades out');
    assert.match(element('status').textContent, /Read the edited notes of bass again/);
    live.stopVoices();
  }
  state.midiTrack = '';
});

test('a retry after Undo plays the restored notes, not the undone edit', async () => {
  editedBass();
  // Undo restored pitch 36 on disk; the preview held the edit at pitch 40.
  midiOnDisk = toDisk([note(0, 36, 2)]);
  failNext = [networkDown];
  state.song = { song: { ...state.song.song } };
  live.startVoices(0);
  live.running = true;
  await flush();
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await flush();
  live.stopVoices();
  sources.length = 0;
  live.startVoices(0);
  const [voice] = noteSources();
  const left = voice.buffer.data[0];
  let crossings = 0;
  for (let i = 1; i < 48000; i += 1) if ((left[i - 1] < 0) !== (left[i] < 0)) crossings += 1;
  const hz = crossings / 2;
  assert.ok(Math.abs(hz - 65.4) < 2, 'the preview plays pitch 36 (65.4 Hz), heard ' + hz + ' Hz');
  live.stopVoices();
  state.midiTrack = '';
});

test('a track that is gone drops its preview at once and is not read again', async () => {
  editedBass();
  midiOnDisk = null;
  failNext = [];
  reads = 0;
  state.song = { song: { ...state.song.song } };
  live.startVoices(0);
  await flush();
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(reads, 1, 'a not-found answer is final');
  assert.equal(notePreview.debug().edits.includes('bass'), false);
  live.stopVoices();
  // A track removed from the song is dropped without a read.
  editedBass();
  reads = 0;
  const tracks = { ...state.song.song.tracks };
  delete tracks.bass;
  state.song = { song: { ...state.song.song, tracks } };
  live.startVoices(0);
  await flush();
  assert.equal(reads, 0);
  assert.equal(notePreview.debug().edits.includes('bass'), false);
  live.stopVoices();
  state.midiTrack = '';
});

test('a retry that runs while the song is being read again keeps the edit', async () => {
  editedBass();
  midiOnDisk = toDisk([note(0, 40)]);
  failNext = [busy];
  reads = 0;
  const reloaded = { song: { ...state.song.song } };
  state.song = reloaded;
  live.startVoices(0);
  await flush();
  await flush();
  // Another Undo starts: song.js clears the song while it waits for the server.
  state.song = null;
  await new Promise((resolve) => setTimeout(resolve, 300));
  await flush();
  state.song = reloaded;
  assert.equal(reads, 2, 'the retry ran while the song was cleared');
  assert.ok(notePreview.replaces('bass'), 'the edit is still previewed');
  live.stopVoices();
  state.midiTrack = '';
});
