// A remote edit of the open song (an agent fader, mute, note change or Undo) that the loaded
// render still covers is applied in place: Live keeps playing from where it is on the same
// stems, the track pick and the roll stay, and nothing is shown as missing meanwhile. A change
// the render cannot cover still reloads the song, a read that fails changes nothing, and a
// Pause, seek or song switch during the read wins over the refresh.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
// The roll is a canvas widget: a stub records what the refresh does to it.
const midiStub = 'data:text/javascript,' + encodeURIComponent(
  'const r = globalThis.__roll; export const roll = r; export let pendingSave = null;'
  + 'export function __setPending(v) { pendingSave = v; }'
  + 'export async function flushSave() { return globalThis.__flush ? globalThis.__flush() : true; }'
  + 'export function resetMidi() { r.setData([]); }'
  + 'export async function loadMidi(id) { (globalThis.__loadMidi = globalThis.__loadMidi || []).push(id); return globalThis.__onLoadMidi ? globalThis.__onLoadMidi(id) : true; }'
  + 'export function renderNotesInfo() {}'
  + 'export let refreshOpenReview;'
  + 'export function __setReviewHook(fn) { refreshOpenReview = fn; }'
  + 'export const reviewTracks = (songId) => (globalThis.__reviewTracks ? globalThis.__reviewTracks(songId) : []);');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '/midi.js') return { url: midiStub, shortCircuit: true };
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: pathToFileURL(join(clientDir, specifier.slice(1))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const roll = {
  notes: [], zoom: 1, scroll: 0, sets: 0,
  setData(notes) { this.notes = notes.map((n) => ({ ...n })); this.selected = []; this.away = []; this.zoom = 1; this.scroll = 0; this.sets += 1; },
  getNotes() { return this.notes.map((n) => ({ ...n })); },
  getZoom() { return { zoom: this.zoom, scrollBeat: this.scroll }; },
  setZoom(z) { this.zoom = z; }, setScroll(b) { this.scroll = b; },
  selected: [], away: [],
  drop(list) { this.away = list.map((n) => ({ ...n })); },
  dropped() { return this.away.map((n) => ({ ...n })); },
  setEditable() {}, setPlayhead() {},
  getSelected() { return this.selected.map((n) => ({ ...n })); },
  selectExactly(list) {
    const pool = [...this.notes];
    const picked = [];
    for (const want of list) {
      const i = pool.findIndex((n) => Math.abs(n.beat - want.beat) < 1e-6 && Math.abs(n.dur - want.dur) < 1e-6 && n.pitch === want.pitch && n.vel === want.vel
        && (n.ch ?? 0) === (want.ch ?? 0) && (n.track ?? 0) === (want.track ?? 0));
      if (i < 0) return false;
      picked.push(pool.splice(i, 1)[0]);
    }
    this.selected = this.notes.filter((n) => picked.includes(n));
    return true;
  },
};
globalThis.__roll = roll;

const elements = new Map();
const element = (id) => {
  if (!elements.has(id)) {
    elements.set(id, { id, checked: false, hidden: false, disabled: false, textContent: '', style: {}, dataset: {},
      parentElement: { setAttribute() {} }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, querySelectorAll: () => [],
      appended: [], append(...nodes) { this.appended.push(...nodes); } });
  }
  return elements.get(id);
};
Object.assign(element('audio'), { readyState: 4, currentTime: 0, paused: true, load() {}, play: async () => {}, pause() {} });
const created = (tag) => ({ tag, className: '', textContent: '', hidden: false, children: [], style: {}, dataset: {},
  setAttribute() {}, removeAttribute() {}, addEventListener() {}, append(...nodes) { this.children.push(...nodes); }, querySelectorAll: () => [] });
globalThis.document = { getElementById: (id) => element(id), createElement: (tag) => created(tag), createTextNode: (text) => ({ nodeType: 3, textContent: text }), addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
// The status line's hidden readout, read back with the visible text as a screen reader would.
const statusRead = () => element('status').textContent + element('status').appended.map((node) => node.textContent || '').join('');
element('status').textContent = '';
const clearStatus = () => { element('status').textContent = ''; element('status').title = ''; element('status').appended = []; element('alert').textContent = ''; };

// The server: answers are computed when a request arrives and delivered when the test releases it.
let server;
let held = [];
let failNext = null;
let failAlways = null;
let hold = false;
let onAsk = null;
let afterAnswer = null;
function answer(url) {
  const u = new URL(url, 'http://x');
  const path = u.pathname;
  if (onAsk) onAsk(path);
  if (failNext && failNext(path, u)) { failNext = null; return { status: 503, body: { error: { message: 'busy' } } }; }
  if (failAlways && failAlways(path, u)) return { status: 500, body: { error: { code: 'helper_failed', message: 'The MIDI file could not be read.' } } };
  const missing = (code, message) => ({ status: 404, body: { error: { code, message } } });
  if ((path === '/api/render' || path === '/api/raw') && !server.tags.some((item) => item.tag === u.searchParams.get('tag'))) return missing('render_missing', 'That render has no receipt.');
  if (path === '/api/midi' && !server.midi[u.searchParams.get('track')]) return missing('unknown_track', 'That track is not in the song.');
  if (path === '/api/midi/all') {
    const read = (track) => !(failAlways && failAlways('/api/midi', new URL('http://x/api/midi?track=' + track)));
    return { status: 200, body: structuredClone({ tracks: Object.fromEntries(Object.entries(server.midi).filter(([track]) => read(track))) }) };
  }
  const body = path === '/api/song' ? server.song : path === '/api/tags' ? { tags: server.tags } : path === '/api/render' ? server.render
    : path === '/api/raw' ? (u.searchParams.get('tag') === 'alt' ? server.altRaw : server.raw) : path === '/api/live/same' ? { same: true, gain_db: null, whole: true, newest: true } : path === '/api/live/print' ? { file: server.raw.tracks[u.searchParams.get('track')]?.raw ?? null } : path === '/api/midi' ? server.midi[u.searchParams.get('track')] : path === '/api/journal' ? { entries: server.journal.filter((entry) => entry.seq > Number(u.searchParams.get('since') || 0)), renders: server.renders || [] } : path === '/api/jobs' ? { jobs: server.jobs || [], changed: [] } : { peaks: [] };
  return { status: 200, body: structuredClone(body) };
}
globalThis.fetch = (url) => {
  const a = String(url).startsWith('/api/audio') ? { status: 200, body: null } : answer(String(url));
  if (afterAnswer) afterAnswer(String(url), a);
  const reply = { ok: a.status === 200, status: a.status, json: async () => a.body, arrayBuffer: async () => ({ from: String(url) }) };
  if (!hold) return Promise.resolve(reply);
  return new Promise((resolve) => held.push({ url: String(url), go: () => resolve(reply) }));
};
const release = (match = () => true) => { const list = held.filter((h) => match(h.url)); held = held.filter((h) => !match(h.url)); for (const h of list) h.go(); };

const ctxNow = { t: 10 };
const params = [];
const sources = [];
const windowListeners = new Map();
const windowEvent = (type, event) => { for (const fn of windowListeners.get(type) || []) fn(event); };
globalThis.AudioWorkletNode = class { connect() {} };
globalThis.window = {
  addEventListener(type, fn) { if (!windowListeners.has(type)) windowListeners.set(type, []); windowListeners.get(type).push(fn); },
  removeEventListener(type, fn) { const list = windowListeners.get(type) || []; const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); },
  AudioContext: class {
    constructor() { this.state = 'running'; this.sampleRate = 48000; this.destination = {}; this.audioWorklet = { async addModule() {} }; }
    get currentTime() { return ctxNow.t; }
    async resume() {}
    createGain() { const p = { value: 1, set: [], setTargetAtTime(v) { this.set.push(v); this.value = v; }, setValueAtTime(v) { this.set.push(v); this.value = v; }, cancelScheduledValues() {}, linearRampToValueAtTime(v) { this.set.push(v); this.value = v; } }; params.push(p); return { gain: p, connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 2048, connect() {}, getFloatTimeDomainData() {} }; }
    createChannelSplitter() { return { connect() {} }; }
    createChannelMerger() { return { connect() {} }; }
    createMediaElementSource() { return { connect() {}, disconnect() {} }; }
    createBufferSource() { const s = { buffer: null, started: null, stopped: false, connect() {}, disconnect() {}, start(when, offset) { this.started = { when, offset }; }, stop() { this.stopped = true; } }; sources.push(s); return s; }
    createBuffer(channels, length, sampleRate) { return { preview: true, numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, copyToChannel() {} }; }
    async decodeAudioData(buffer) { return { duration: 16, length: 768000, from: buffer.from }; }
  },
};

const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { live } = await import(pathToFileURL(join(clientDir, 'live.js')).href);
const playback = await import(pathToFileURL(join(clientDir, 'playback.js')).href);
const { hooks } = await import(pathToFileURL(join(clientDir, 'hooks.js')).href);
const song = await import(pathToFileURL(join(clientDir, 'song.js')).href);
const midiMod = await import(midiStub);
const { notePreview } = await import(pathToFileURL(join(clientDir, 'preview.js')).href);
const refresh = await import(pathToFileURL(join(clientDir, 'refresh.js')).href);
hooks.renderAll = () => {};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 30; i += 1) await tick(); };
const sounding = () => sources.filter((s) => s.started && !s.stopped);
const ids = ['drums', 'bass', 'take'];
const note = (beat, pitch) => ({ beat, dur: 1, pitch, vel: 90, ch: 0, track: 0 });
const midiData = (track, notes) => ({ track, locked: false, to_json: { notes: notes.map((n) => ({ start_beat: n.beat, dur_beat: n.dur, pitch: n.pitch, velocity: n.vel, channel: n.ch, track: 0 })), cc: [], wheel: [], ticks_per_beat: 480 }, inspect: { note_count: notes.length, total_beats: 32 }, validate: { valid: true, errors: [] } });

let songN = 0;
function makeServer() {
  const tracks = Object.fromEntries(ids.map((id) => [id, id === 'take' ? { kind: 'stem', source: 'stems/take-a.wav', gain_db: 0, pan: 0, mute: false, solo: false } : { kind: 'midi', source: 'midi/' + id + '.mid', gain_db: 0, pan: 0, mute: false, solo: false }]));
  return {
    song: { song: { bpm: 120, time_signature: [4, 4], bars: 8, loop: {}, sections: [], tracks }, status: { name: 'Probe' } },
    tags: [{ tag: 'studio' }],
    render: { tag: 'studio', receipt: { seconds: 16, track_stats: { drums: {}, bass: {}, take: {} }, raw_files: { drums: 'drums_0000000000000001.wav', bass: 'bass_0000000000000002.wav', take: 'take_0000000000000003.wav' } }, files: [{ exists: true, kind: 'master', name: 'master-flac' }] },
    raw: { frames: 768000, tracks: Object.fromEntries(ids.map((id) => [id, { raw: id + '.wav', kind: 'midi', gain_db: 0 }])) },
    midi: { drums: midiData('drums', [note(0, 36), note(1, 38)]), bass: midiData('bass', [note(0, 40), note(2, 43)]) },
    journal: [{ seq: 1, actor: 'user', kind: 'track_update' }],
  };
}
const agentEdit = (change, kind = 'track_update', target = '') => { change(server); server.journal.push({ seq: server.journal.length + 1, actor: 'agent', kind, target, at: new Date().toISOString() }); };
// What updateTrack does when the musician moves a control: the server saves it, then Studio shows it.
function musicianFader(id, gain) {
  server.song.song.tracks[id].gain_db = gain;
  server.journal.push({ seq: server.journal.length + 1, actor: 'user', kind: 'track_update' });
  state.song.song.tracks[id].gain_db = gain;
  state.mix.get(id).gain_db = gain;
  live.apply();
}
const releaseAll = async () => { for (let i = 0; i < 6; i += 1) { release(); await settle(); } };

// A loaded song playing Live from 2 s, with bass picked and drums open in the roll.
async function playing(mode = 'live', tweak = null) {
  if (state.playing) playback.pause();
  hold = false;
  failNext = null;
  failAlways = null;
  onAsk = null;
  afterAnswer = null;
  notePreview.clear();
  server = makeServer();
  if (tweak) tweak(server);
  midiMod.__setPending(null);
  state.songId = 'song-' + (songN += 1);
  state.songs = [{ id: state.songId }];
  await song.loadSong(state.songId);
  await settle();
  clearStatus();
  state.mode = mode;
  state.liveOk = true;
  state.selected = 'bass';
  state.midiTrack = 'drums';
  state.midi = server.midi.drums;
  roll.setData(server.midi.drums.to_json.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: 0 })));
  roll.zoom = 3;
  roll.scroll = 8;
  ctxNow.t = 10;
  await playback.playFrom(2);
  await settle();
  assert.equal(state.playing, true);
  ctxNow.t = 11;
  return { voices: [...live.voices], sounding: sounding(), song: state.song, render: state.render };
}

const agentReload = () => song.loadSong(state.songId, { keepTag: true, inPlace: true });

test('an agent fader and mute change while Live plays keeps the transport, its stems and the pick', { timeout: 5000 }, async () => {
  const before = await playing();
  const at = live.time();
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -6; s.song.song.tracks.drums.mute = true; s.raw.tracks.bass.gain_db = -6; });
  await agentReload();
  await settle();
  assert.equal(state.playing, true, 'still playing');
  assert.equal(element('play').textContent, 'Pause');
  assert.deepEqual(sounding(), before.sounding, 'the same stem voices keep sounding');
  assert.equal(sources.filter((s) => before.sounding.includes(s) && s.stopped).length, 0, 'no voice was stopped');
  assert.ok(Math.abs(live.time() - at) < 1e-9, 'the clock runs on from the same place');
  assert.equal(state.render, before.render, 'the render is kept, never cleared');
  assert.equal(state.mix.get('bass').gain_db, -6);
  assert.equal(state.mix.get('drums').mute, true);
  const bass = live.voices.find((v) => v.id === 'bass');
  const drums = live.voices.find((v) => v.id === 'drums');
  const g = Math.pow(10, -6 / 20) * Math.cos(Math.PI / 4) * Math.SQRT2;
  assert.ok(Math.abs(bass.left.gain.value - g) < 1e-9 && Math.abs(bass.right.gain.value - g) < 1e-9, 'bass moves to -6 dB on both sides');
  assert.equal(drums.left.gain.value, 0);
  assert.equal(drums.right.gain.value, 0);
  assert.equal(state.selected, 'bass', 'the pick stays');
  assert.equal(state.midiTrack, 'drums');
  assert.deepEqual([roll.zoom, roll.scroll], [3, 8], 'the roll view stays');
  assert.equal(state.journalSeq, server.journal.length, 'the change counts as seen');
  playback.pause();
});

test('an agent note change on the open roll track shows the new notes and keeps the view and transport', { timeout: 5000 }, async () => {
  const before = await playing();
  const sets = roll.sets;
  agentEdit((s) => { s.midi.drums = midiData('drums', [note(0, 36), note(1, 40)]); }, 'midi_edit', 'drums');
  await agentReload();
  await settle();
  assert.equal(state.playing, true);
  const drumsStem = before.voices.find((v) => v.id === 'drums').source;
  assert.deepEqual(sounding().filter((s) => !s.buffer?.preview), before.sounding.filter((s) => s !== drumsStem), 'every other stem keeps sounding, untouched');
  assert.equal(drumsStem.stopped, true, 'the open track leaves its older render');
  assert.ok(live.voices.some((v) => v.id === 'drums' && v.preview), 'and plays the agent\'s notes as a preview');
  assert.equal(roll.sets, sets + 1, 'the roll is replaced once, never emptied first');
  assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 40]);
  assert.deepEqual([roll.zoom, roll.scroll], [3, 8]);
  assert.deepEqual(state.midi.to_json.notes.map((n) => n.pitch), [36, 40]);
  playback.pause();
});

test('notes the musician changes during the read stay in the roll', { timeout: 5000 }, async () => {
  await playing();
  hold = true;
  agentEdit((s) => { s.midi.drums = midiData('drums', [note(0, 50)]); });
  const run = agentReload();
  await settle();
  roll.notes = [note(0, 36), note(1, 38), note(3, 42)];
  hold = false;
  release();
  await run;
  await settle();
  assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 38, 42]);
  assert.equal(state.playing, true);
  playback.pause();
});

test('a roll edit saved during the read keeps the view on the saved song: the read is not applied, the next one is', { timeout: 5000 }, async () => {
  await playing();
  server.song.revision = 'r1';
  state.song.revision = 'r1';
  hold = true;
  agentEdit((s) => { s.midi.drums = midiData('drums', [note(0, 50)]); s.song.revision = 'r2'; }, 'midi_edit');
  const run = agentReload();
  await settle();
  release();
  await settle();
  release();
  await settle();
  // The musician edits the roll and Studio saves it while the read is in flight.
  roll.notes = [note(0, 36), note(1, 38), note(3, 42)];
  server.midi.drums = midiData('drums', [note(0, 36), note(1, 38), note(3, 42)]);
  server.song.revision = 'r3';
  server.journal.push({ seq: server.journal.length + 1, actor: 'user', kind: 'midi_edit' });
  hold = false;
  release();
  await run;
  await settle();
  assert.notEqual(state.song.revision, 'r2', 'a song read from before the musician\'s save is not shown as current');
  assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 38, 42]);
  assert.equal(state.playing, true);
  await agentReload();
  await settle();
  assert.equal(state.song.revision, 'r3', 'the next read shows the song as saved');
  assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 38, 42]);
  assert.equal(state.journalSeq, server.journal.length);
  playback.pause();
});

test('a roll that already shows the notes on disk is not replaced, so its Undo history and highlight stay', { timeout: 5000 }, async () => {
  await playing();
  // The musician's own edit was saved earlier: the roll and the disk agree, Studio's last read does not.
  roll.notes = [note(0, 36), note(1, 40)];
  server.midi.drums = midiData('drums', [note(0, 36), note(1, 40)]);
  server.journal.push({ seq: server.journal.length + 1, actor: 'user', kind: 'midi_edit' });
  const sets = roll.sets;
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -4; });
  await agentReload();
  await settle();
  assert.equal(state.mix.get('bass').gain_db, -4);
  assert.equal(roll.sets, sets, 'the roll is not replaced with the notes it already shows');
  assert.deepEqual(state.midi.to_json.notes.map((n) => n.pitch), [36, 40], 'Studio\'s copy follows the disk');
  playback.pause();
});

test('a tool change that moves the song to the newer format keeps it playing', { timeout: 5000 }, async () => {
  const before = await playing((server) => { server.song.song.schema_version = 1; });
  agentEdit((s) => { s.song.song.schema_version = 2; s.song.song.tracks.bass.gain_db = -6; s.raw.tracks.bass.gain_db = -6; }, 'tools_edit');
  await agentReload();
  await settle();
  assert.equal(state.playing, true, 'still playing');
  assert.equal(sources.filter((s) => before.sounding.includes(s) && s.stopped).length, 0, 'no voice was stopped');
  playback.pause();
});

test('a change the render cannot cover still reloads the song', { timeout: 5000 }, async () => {
  for (const change of [(s) => { s.song.song.bpm = 100; }, (s) => { delete s.song.song.tracks.bass; }, (s) => { s.render.receipt.raw_files.bass = 'bass_0000000000000003.wav'; }, (s) => { s.tags = [{ tag: 'other' }]; },
    (s) => { s.song.song.tracks.bass.automation = { gain_db: [[0, -3]] }; }, (s) => { s.song.song.tracks.bass.fx = [{ fx: 'eq' }]; }, (s) => { s.song.song.loop = { enabled: true, start_bar: 1, end_bar: 2 }; },
    (s) => { s.song.song.tracks.keys = { kind: 'midi', source: 'midi/keys.mid', gain_db: 0, pan: 0, mute: false, solo: false }; }]) {
    const before = await playing();
    agentEdit(change);
    await agentReload();
    await settle();
    assert.equal(state.playing, true, 'the song plays on through the full reload');
    assert.notEqual(state.render, before.render);
  }
});

test('a render the musician picks during the read never gets the old render\'s stems', { timeout: 5000 }, async () => {
  await playing();
  server.tags = [{ tag: 'studio' }, { tag: 'alt' }];
  server.altRaw = { frames: 768000, tracks: Object.fromEntries(ids.map((id) => [id, { raw: id + '-alt.wav', kind: 'midi', gain_db: 0 }])) };
  hold = true;
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -3; });
  const run = agentReload();
  await settle();
  release();
  await settle();
  release();
  await settle();
  assert.ok(held.some((h) => h.url.startsWith('/api/raw') && h.url.includes('tag=studio')), 'the refresh is reading the old render');
  const picked = song.loadRender('alt');
  await settle();
  release((url) => url.includes('tag=studio') || url.startsWith('/api/midi'));
  await run;
  await settle();
  assert.equal(state.tag, 'alt');
  assert.notEqual(state.raw?.tracks.bass.raw, 'bass.wav', 'the old render\'s stems are not put under the new pick');
  assert.doesNotMatch(element('status').textContent, /Applied/);
  hold = false;
  release();
  await picked;
  await settle();
  assert.equal(state.raw.tracks.bass.raw, 'bass-alt.wav');
});

test('a render removed between the reads takes the full reload instead of a read error', { timeout: 5000 }, async () => {
  const before = await playing();
  server.tags = [{ tag: 'studio' }, { tag: 'other' }];
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -3; });
  onAsk = (path) => { if (path === '/api/render') { server.tags = [{ tag: 'other' }]; onAsk = null; } };
  await agentReload();
  await settle();
  onAsk = null;
  assert.notEqual(state.render, before.render, 'reloaded');
  assert.equal(state.tag, 'other');
  assert.doesNotMatch(element('alert').textContent || '', /could not read the change/);
});

test('a late 404 after the musician switched song or render never loads the superseded one', { timeout: 5000 }, async () => {
  for (const pick of ['song', 'render']) {
    await playing();
    server.tags = [{ tag: 'studio' }, { tag: 'alt' }];
    server.altRaw = structuredClone(server.raw);
    agentEdit((s) => { s.song.song.tracks.bass.gain_db = -3; });
    hold = true;
    const run = agentReload();
    await settle();
    release();
    await settle();
    onAsk = (path) => { if (path === '/api/render') { server.tags = [{ tag: 'alt' }]; onAsk = null; } };
    release();
    await settle();
    assert.ok(held.some((h) => h.url.startsWith('/api/render') && h.url.includes('tag=studio')), pick + ': the second read is in flight');
    const old = state.songId;
    const shown = state.song;
    const next = pick === 'song' ? song.loadSong('song-other') : song.loadRender('alt');
    await settle();
    release((url) => url.includes('tag=studio') || url.startsWith('/api/midi'));
    hold = false;
    await settle();
    release();
    await Promise.all([run, next]);
    await settle();
    if (pick === 'song') assert.equal(state.songId, 'song-other', 'the musician\'s song switch wins over the late 404');
    else {
      assert.equal(state.songId, old);
      assert.equal(state.tag, 'alt', 'the musician\'s render pick wins');
      assert.equal(state.song, shown, 'and no full reload of the song follows the late 404');
    }
  }
});

test('a new recorded source for an audio track takes the full reload, never the old take under the new name', { timeout: 5000 }, async () => {
  const before = await playing();
  agentEdit((s) => { s.song.song.tracks.take.source = 'stems/take-b.wav'; }, 'command');
  await agentReload();
  await settle();
  assert.equal(state.playing, true, 'the song plays on through the full reload');
  assert.notEqual(state.render, before.render);
  assert.equal(state.song.song.tracks.take.source, 'stems/take-b.wav');
});

test('a render that is gone takes the full reload instead of a read error and endless retries', { timeout: 5000 }, async () => {
  const before = await playing();
  agentEdit((s) => { s.tags = [{ tag: 'other' }]; }, 'command');
  const reads = [];
  const fetch0 = globalThis.fetch;
  globalThis.fetch = (url) => { reads.push(String(url)); return fetch0(url); };
  try { await agentReload(); } finally { globalThis.fetch = fetch0; }
  assert.deepEqual(reads.filter((url) => /^\/api\/(render|raw)\?.*tag=studio/.test(url)), [], 'the removed render is not read');
  await settle();
  assert.notEqual(state.render, before.render, 'reloaded');
  assert.equal(state.tag, 'other');
  assert.doesNotMatch(element('alert').textContent || '', /could not read the change/);
  assert.equal(state.journalSeq, server.journal.length);
});

test('removing the track open in the roll takes the full reload instead of a read error', { timeout: 5000 }, async () => {
  await playing();
  agentEdit((s) => { delete s.song.song.tracks.drums; delete s.midi.drums; delete s.raw.tracks.drums; delete s.render.receipt.raw_files.drums; }, 'track_remove');
  await agentReload();
  await settle();
  assert.equal(state.song.song.tracks.drums, undefined, 'the song shows the track gone');
  assert.doesNotMatch(element('alert').textContent || '', /could not read the change/);
  assert.equal(state.journalSeq, server.journal.length);
});

test('a fader the musician moves during the read keeps their value; the agent change lands on the next read', { timeout: 5000 }, async () => {
  await playing();
  hold = true;
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -6; });
  const run = agentReload();
  await settle();
  release();
  await settle();
  musicianFader('drums', -3);
  hold = false;
  await releaseAll();
  await run;
  await settle();
  assert.equal(state.mix.get('drums').gain_db, -3, 'the musician\'s fader is not reverted by an older read');
  const drums = live.voices.find((v) => v.id === 'drums');
  assert.ok(Math.abs(drums.left.gain.value - Math.pow(10, -3 / 20)) < 1e-9, 'and it is what plays');
  assert.equal(state.playing, true);
  await agentReload();
  await settle();
  assert.equal(state.mix.get('drums').gain_db, -3);
  assert.equal(state.mix.get('bass').gain_db, -6, 'the agent change lands on the next read');
  assert.equal(state.journalSeq, server.journal.length);
  playback.pause();
});

test('the status names the previewed track in a compact line with the full account behind it; a fader change says Live mix', { timeout: 5000 }, async () => {
  await playing();
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 41)]); }, 'midi_edit', 'bass');
  await agentReload();
  await settle();
  assert.equal(state.playing, true);
  assert.equal(element('status').textContent, 'Live previews the agent\'s notes on bass.');
  assert.equal(element('status').title, 'Live plays the agent\'s notes on bass as a preview: re-render to print them.');
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -2; });
  await agentReload();
  await settle();
  assert.equal(element('status').textContent, 'Applied the agent\'s mix change.');
  assert.match(element('status').title, /Applied the agent's mix change to the Live mix/);
  playback.pause();
  state.mode = 'master';
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -4; });
  await agentReload();
  await settle();
  assert.match(element('status').title, /re-render to hear it/, 'the engine master print does not follow a fader');
  state.mode = 'live';
});

test('a read that fails changes nothing and leaves the change unseen', { timeout: 5000 }, async () => {
  const before = await playing();
  const seen = state.journalSeq;
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -12; });
  failNext = (path) => path === '/api/song';
  await agentReload();
  await settle();
  assert.equal(state.playing, true);
  assert.equal(state.song, before.song, 'the old song stays shown');
  assert.equal(state.mix.get('bass').gain_db, 0);
  assert.equal(state.journalSeq, seen, 'the watcher reads the change again');
  assert.match(element('alert').textContent, /could not read the change/);
  await agentReload();
  await settle();
  assert.equal(state.mix.get('bass').gain_db, -12, 'the next read applies it');
  assert.equal(state.playing, true);
  playback.pause();
});

test('Pause, seek or a song switch during the read win over the refresh', { timeout: 5000 }, async () => {
  await playing();
  hold = true;
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -3; });
  let run = agentReload();
  await settle();
  playback.pause();
  playback.seek(5);
  hold = false;
  release();
  await run;
  await settle();
  assert.equal(state.playing, false, 'paused stays paused');
  assert.equal(sounding().length, 0);
  assert.equal(playback.position(), 5);
  assert.equal(state.mix.get('bass').gain_db, -3, 'the edit still lands');

  await playing();
  const old = state.songId;
  hold = true;
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -9; });
  run = agentReload();
  await settle();
  const other = song.loadSong('song-other');
  hold = false;
  release();
  await Promise.all([run, other]);
  await settle();
  assert.equal(state.songId, 'song-other', 'the switch wins');
  assert.notEqual(state.songId, old);
});

// Seeded orderings of agent edits, transport commands, failures and late answers.
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }
test('seeded orderings: the transport only follows the musician and the last applied change wins', { timeout: 60000 }, async () => {
  const seeds = Number(process.env.REFRESH_SEEDS || 60);
  for (let seed = 1; seed <= seeds; seed += 1) {
    const r = rng(seed);
    await playing();
    let want = true;
    const runs = [];
    const gainAt = new Map([[server.journal.length, 0]]);
    const trace = [];
    for (let step = 0; step < 12; step += 1) {
      const p = r();
      if (p < 0.35) {
        const gain = 0 - Math.round(r() * 24);
        agentEdit((s) => { s.song.song.tracks.bass.gain_db = gain; });
        gainAt.set(server.journal.length, gain);
        hold = r() < 0.5;
        if (r() < 0.2) failNext = (path) => path === '/api/song';
        trace.push('edit ' + gain + (hold ? ' held' : ''));
        runs.push(agentReload());
      } else if (p < 0.5) { playback.pause(); want = false; trace.push('pause'); }
      else if (p < 0.65) { runs.push(playback.playFrom(playback.position())); want = true; trace.push('play'); }
      else if (p < 0.75) { const to = Math.round(r() * 12); playback.seek(to); trace.push('seek ' + to); }
      else { release(); trace.push('release'); }
      await tick();
    }
    hold = false;
    failNext = null;
    release();
    await Promise.all(runs);
    await settle();
    runs.length = 0;
    const where = 'seed ' + seed + ': ' + trace.join(', ');
    // What Studio shows is never older than the change it counts as seen (a newer one read meanwhile
    // stays unseen and is read again).
    const from = [...gainAt.keys()].filter((seq) => seq <= state.journalSeq).pop();
    const allowed = [...gainAt].filter(([seq]) => seq >= from).map(([, gain]) => gain);
    assert.ok(allowed.includes(state.mix.get('bass').gain_db), where + ': shows ' + state.mix.get('bass').gain_db + ' at seen ' + state.journalSeq + ' (before any catch-up read)');
    if (state.journalSeq === server.journal.length) assert.equal(state.mix.get('bass').gain_db, server.song.song.tracks.bass.gain_db, where);
    if (state.journalSeq < server.journal.length) {
      await agentReload();
      await settle();
    }
    assert.equal(state.playing, want, where);
    assert.equal(sounding().length, want ? ids.length : 0, where);
    assert.equal(state.mix.get('bass').gain_db, server.song.song.tracks.bass.gain_db, where);
    assert.equal(state.journalSeq, server.journal.length, where);
    const bass = live.voices.find((v) => v.id === 'bass');
    if (want) assert.ok(Math.abs(bass.left.gain.value - Math.pow(10, server.song.song.tracks.bass.gain_db / 20)) < 1e-9, where);
    playback.pause();
  }
});

// ---- #02: the agent's new notes play as a preview as soon as Studio reads them ----

const previewOf = (id) => live.voices.find((v) => v.id === id && v.preview);
const stemOf = (id) => live.voices.find((v) => v.id === id && !v.preview);
const requests = [];
const fetchSeen = globalThis.fetch;
globalThis.fetch = (url, init) => { requests.push({ url: String(url), method: init?.method || 'GET' }); return fetchSeen(url, init); };

test('an agent note change on a built-in synth track off the roll plays as a preview at once, with no audition and no render', { timeout: 5000 }, async () => {
  const before = await playing();
  const at = live.time();
  requests.length = 0;
  const bassStem = stemOf('bass').source;
  // The playhead is at song 2.94 s: the note at beat 6 (3.0 s) falls in the first lookahead.
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(6, 42), note(12, 45)]); }, 'midi_edit', 'bass');
  await agentReload();
  await settle();
  assert.equal(state.playing, true);
  assert.ok(Math.abs(live.time() - at) < 1e-9, 'the clock runs on');
  assert.equal(bassStem.stopped, true, 'bass leaves its older render');
  assert.ok(previewOf('bass'), 'bass plays its new notes in the Live mix');
  assert.deepEqual(notePreview.debug().players.map((p) => p.id), ['bass']);
  assert.equal(stemOf('drums').source, before.voices.find((v) => v.id === 'drums').source, 'the open roll track keeps its render');
  assert.equal(before.voices.find((v) => v.id === 'drums').source.stopped, false);
  assert.equal(stemOf('take').source.stopped, false, 'the audio track keeps its stem');
  assert.equal(notePreview.debug().audition, 0, 'no note is auditioned');
  assert.deepEqual(requests.filter((r) => r.method !== 'GET'), [], 'nothing is saved, rendered or launched');
  const started = sources.filter((s) => s.buffer?.preview && s.started);
  assert.ok(started.length >= 1, 'a preview voice is scheduled');
  assert.equal(roll.getNotes().length, 2, 'the roll is untouched');
  playback.pause();
  assert.equal(sounding().length, 0, 'Pause stops the preview with everything else');
});

test('a note read that fails for a changed track off the roll leaves the change unseen, and the next read previews it', { timeout: 5000 }, async () => {
  await playing();
  const seen = state.journalSeq;
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(6, 42), note(12, 45)]); }, 'midi_edit', 'bass');
  failNext = (path, u) => path === '/api/midi' && u.searchParams.get('track') === 'bass';
  await agentReload();
  await settle();
  assert.equal(state.playing, true);
  assert.equal(previewOf('bass'), undefined, 'nothing to preview yet');
  assert.equal(state.journalSeq, seen, 'the watcher reads the change again');
  assert.match(element('alert').textContent, /could not read the change/);
  await agentReload();
  await settle();
  assert.ok(previewOf('bass'), 'the next read previews the agent\'s notes');
  assert.deepEqual(notePreview.debug().pitches.bass, [42, 45]);
  assert.equal(state.journalSeq, server.journal.length);
  playback.pause();
});

test('a track whose notes keep failing to read does not hold up the change: it keeps its render and the status says so', { timeout: 5000 }, async () => {
  await playing();
  // An agent Undo may reach any track; bass's MIDI file cannot be read (the helper answers 500 every time).
  agentEdit((s) => { s.song.song.tracks.drums.gain_db = -5; }, 'undo');
  failAlways = (path, u) => path === '/api/midi' && u.searchParams.get('track') === 'bass';
  await agentReload();
  await settle();
  assert.equal(state.playing, true);
  assert.equal(state.journalSeq, server.journal.length, 'the change is applied, not read again forever');
  assert.equal(state.mix.get('drums').gain_db, -5);
  assert.equal(previewOf('bass'), undefined, 'bass keeps its render');
  assert.match(element('status').title, /may also reach bass/);
  playback.pause();
});

test('a roll switched to another track and edited during the read keeps the musician\'s notes in the preview', { timeout: 5000 }, async () => {
  await playing();
  hold = true;
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 47)]); }, 'midi_edit', 'bass');
  const run = agentReload();
  await settle();
  release();
  await settle();
  // The musician opens bass in the roll and edits it before the refresh's note reads arrive.
  const mine = [note(0, 40), note(2, 43), note(4, 50)];
  state.midiTrack = 'bass';
  state.midi = server.midi.bass;
  roll.notes = mine.map((n) => ({ ...n }));
  notePreview.edited('bass', roll.getNotes(), state.midi);
  midiMod.__setPending(Promise.resolve(true));
  hold = false;
  release();
  await run;
  await settle();
  assert.deepEqual(notePreview.debug().pitches.bass, [40, 43, 50], 'the preview keeps the musician\'s newer notes');
  assert.deepEqual(roll.getNotes().map((n) => n.pitch), [40, 43, 50]);
  assert.equal(state.playing, true);
  playback.pause();
});

test('a track the preview cannot play keeps its render and the status names it and why', { timeout: 5000 }, async () => {
  for (const [engine, fx, reason] of [[{ type: 'vst3', name: 'Keys', path: 'plugins/keys.vst3' }, [], 'VST3 instrument'], [{ type: 'sfz', name: 'Strings' }, [], 'SFZ instrument'], [{ type: 'synth', name: 'saw' }, [{ fx: 'eq' }], 'track effects']]) {
    await playing('live', (s) => { s.song.song.tracks.bass.engine = engine; s.song.song.tracks.bass.fx = fx; });
    requests.length = 0;
    const bassStem = stemOf('bass').source;
    agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 47)]); }, 'midi_edit', 'bass');
    await agentReload();
    await settle();
    assert.equal(state.playing, true);
    assert.equal(bassStem.stopped, false, reason + ': the render keeps playing');
    assert.equal(previewOf('bass'), undefined, reason + ': no preview');
    assert.equal(element('status').textContent, 'bass keeps its render (' + reason + ').');
    assert.equal(element('status').title, 'bass (' + reason + ') still plays render studio: re-render to hear the agent\'s change.');
    assert.doesNotMatch(element('status').textContent + element('status').title, /preview|Applied/, reason + ': nothing claims the change is heard');
    assert.deepEqual(requests.filter((r) => r.method !== 'GET' || /plugin|instrument|render_song/.test(r.url)), [], reason + ': no plug-in or render is started');
    playback.pause();
  }
});

test('while paused the change only waits: nothing sounds until Play, then the preview plays from the playhead', { timeout: 5000 }, async () => {
  await playing();
  playback.pause();
  playback.seek(4);
  const count = sources.length;
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 42), note(9, 45)]); }, 'midi_edit', 'bass');
  await agentReload();
  await settle();
  assert.equal(state.playing, false);
  assert.equal(sources.slice(count).filter((s) => s.started).length, 0, 'nothing starts while paused');
  assert.equal(notePreview.debug().players.length, 0);
  assert.deepEqual(notePreview.tracks(), ['bass']);
  await playback.playFrom(playback.position());
  await settle();
  assert.ok(previewOf('bass'), 'Play starts the preview');
  assert.equal(stemOf('bass'), undefined, 'and never the old render of bass');
  playback.pause();
});

test('Master keeps the print: the status says Live has the preview', { timeout: 5000 }, async () => {
  await playing('master');
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 42)]); }, 'midi_edit', 'bass');
  await agentReload();
  await settle();
  assert.equal(element('status').textContent, 'Master plays render studio.');
  assert.equal(element('status').title, 'Master plays render studio. Switch to Live to hear bass as a preview, or re-render.');
  assert.equal(notePreview.debug().players.length, 0, 'no preview plays over the master print');
  state.mode = 'live';
  playback.pause();
});

test('an agent Undo that names no track previews only the tracks whose notes it changed', { timeout: 5000 }, async () => {
  await playing();
  await refresh.readBaseline();
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 38)]); }, 'undo');
  await agentReload();
  await settle();
  assert.ok(previewOf('bass'), 'bass changed: preview');
  assert.equal(previewOf('drums'), undefined, 'drums is unchanged: it keeps its render');
  assert.ok(stemOf('drums'));
  assert.equal(element('status').textContent, 'Live previews the notes on bass.', 'notes an Undo left are not called the agent\'s');
  playback.pause();
});

test('an agent Undo before any baseline says which tracks it may reach instead of claiming them current', { timeout: 5000 }, async () => {
  await playing();
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 38)]); }, 'undo');
  await agentReload();
  await settle();
  assert.equal(previewOf('bass'), undefined);
  assert.equal(element('status').textContent, 'The agent\'s change may reach bass.');
  assert.match(element('status').title, /The agent's change may also reach bass, which plays render studio until you re-render\.$/);
  assert.doesNotMatch(element('status').title, /drums/, 'the open roll is compared with what it shows');
  playback.pause();
});

test('a read held past Pause or a song switch never starts a preview afterwards', { timeout: 5000 }, async () => {
  await playing();
  hold = true;
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 42)]); }, 'midi_edit', 'bass');
  let run = agentReload();
  await settle();
  release();
  await settle();
  playback.pause();
  const count = sources.length;
  hold = false;
  await releaseAll();
  await run;
  await settle();
  assert.equal(state.playing, false);
  assert.equal(sources.slice(count).filter((s) => s.started && !s.stopped).length, 0, 'nothing sounds after Pause');

  await playing();
  hold = true;
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 43)]); }, 'midi_edit', 'bass');
  run = agentReload();
  await settle();
  release();
  await settle();
  const other = song.loadSong('song-other');
  hold = false;
  await releaseAll();
  await Promise.all([run, other]);
  await settle();
  assert.equal(state.songId, 'song-other');
  assert.deepEqual(notePreview.tracks(), [], 'the old song\'s change is not previewed in the new one');
  assert.equal(notePreview.debug().players.length, 0);
});

test('rapid agent revisions: the preview follows the latest notes and keeps voices of unchanged notes', { timeout: 5000 }, async () => {
  await playing();
  ctxNow.t = 11;
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(2, 42), note(3, 45)]); }, 'midi_edit', 'bass');
  await agentReload();
  await settle();
  const player = notePreview.debug().players.find((p) => p.id === 'bass');
  assert.ok(player);
  const kept = [...sources.filter((s) => s.buffer?.preview && s.started && !s.stopped)];
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(2, 42), note(3, 47)]); }, 'midi_edit', 'bass');
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(2, 42), note(3, 48)]); }, 'midi_edit', 'bass');
  await agentReload();
  await settle();
  assert.deepEqual(state.journalSeq, server.journal.length);
  const voice = previewOf('bass');
  assert.ok(voice);
  assert.equal(notePreview.debug().players.length, 1, 'one player, never a second copy of bass');
  assert.equal(kept.filter((s) => s.stopped).length, 0, 'the voice of the unchanged note at beat 2 keeps sounding');
  playback.pause();
});

test('a muted track stays silent in preview, and a render started after the agent saved takes over on the next start', { timeout: 5000 }, async () => {
  await playing('live', (s) => { s.song.song.tracks.bass.mute = true; s.raw.tracks.bass.mute = true; });
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 42)]); }, 'midi_edit', 'bass');
  server.journal[server.journal.length - 1].at = new Date(Date.now() - 5000).toISOString();
  await agentReload();
  await settle();
  const voice = previewOf('bass');
  assert.ok(voice);
  assert.equal(voice.left.gain.value, 0, 'mute holds in the preview');
  assert.equal(voice.right.gain.value, 0);
  playback.pause();
  // The agent saved its notes 5 s ago; Studio read them later. A render that started 2 s ago already
  // holds them, even though it started before Studio read the change.
  const savedAt = Date.parse(server.journal[server.journal.length - 1].at);
  state.jobs = [{ kind: 'render_song', songId: state.songId, status: 'done', startedAt: savedAt + 1, result: { tag: 'studio' } }];
  await playback.playFrom(playback.position());
  await settle();
  assert.equal(previewOf('bass'), undefined, 'a render that started after the agent saved plays instead of the preview');
  assert.ok(stemOf('bass'));
  state.jobs = [];
  playback.pause();
});

test('a later agent change never drops a running preview back to its render, not even for a read', { timeout: 5000 }, async () => {
  await playing();
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(6, 42), note(12, 45)]); }, 'midi_edit', 'bass');
  await agentReload();
  await settle();
  const voice = previewOf('bass');
  assert.ok(voice);
  const bassStarts = () => sources.filter((s) => !s.buffer?.preview && s.buffer?.from?.includes('name=bass')).length;
  const stems = bassStarts();
  // The server's note cache still holds the notes from before the agent's write.
  const stale = midiData('bass', [note(0, 40), note(2, 43)]);
  const fetch1 = globalThis.fetch;
  globalThis.fetch = (url, init) => (String(url).startsWith('/api/midi') && !String(url).includes('fresh=1') ? Promise.resolve({ ok: true, status: 200, json: async () => structuredClone(stale) }) : fetch1(url, init));
  try {
    agentEdit((s) => { s.song.song.tracks.drums.gain_db = -2; });
    await agentReload();
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await settle();
  } finally { globalThis.fetch = fetch1; }
  assert.equal(previewOf('bass'), voice, 'the same preview voice keeps playing');
  assert.equal(bassStarts(), stems, 'the old render of bass never restarts');
  assert.deepEqual(notePreview.debug().edits, ['bass']);
  assert.deepEqual(notePreview.debug().pitches.bass, [42, 45], 'it plays the agent\'s notes, never an older cached read');
  assert.equal(state.mix.get('drums').gain_db, -2);
  playback.pause();
});

test('a note baseline read that overlaps an agent change is dropped, so that change is never taken as the render', { timeout: 5000 }, async () => {
  await playing();
  hold = true;
  const reading = refresh.readBaseline();
  await settle();
  release((url) => url.startsWith('/api/journal'));
  await settle();
  // The agent's Undo lands while the baseline reads the notes.
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 38)]); }, 'undo');
  hold = false;
  await releaseAll();
  await reading;
  await agentReload();
  await settle();
  assert.equal(previewOf('bass'), undefined);
  assert.match(element('status').title, /may also reach bass,/, 'the change is named as unknown, not taken as already in the render');
  await refresh.readBaseline();
  agentEdit((s) => { s.midi.drums = midiData('drums', [note(0, 37)]); }, 'redo');
  await agentReload();
  await settle();
  assert.ok(previewOf('drums'), 'a baseline taken while the agent is quiet traces the next change');
  assert.equal(previewOf('bass'), undefined, 'bass is unchanged since that baseline');
  playback.pause();
});

test('an agent Undo after earlier agent edits names only the track it changed', { timeout: 5000 }, async () => {
  await playing('live', (s) => { s.song.song.tracks.take = { kind: 'midi', source: 'midi/take.mid', gain_db: 0, pan: 0, mute: false, solo: false, engine: { type: 'synth', name: 'saw' }, fx: [{ fx: 'eq' }] }; s.midi.take = midiData('take', [note(0, 50)]); });
  await refresh.readBaseline();
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(6, 42)]); }, 'midi_edit', 'bass');
  agentEdit((s) => { s.midi.take = midiData('take', [note(0, 52)]); }, 'midi_edit', 'take');
  await agentReload();
  await settle();
  assert.equal(element('status').textContent, 'Live previews the agent\'s notes on bass. take keeps its render (track effects).');
  assert.equal(element('status').title, 'Live plays the agent\'s notes on bass as a preview: re-render to print them. take (track effects) still plays render studio: re-render to hear the agent\'s change.');
  // The musician saves an edit of the open roll, then the agent undoes its bass edit.
  roll.notes = [note(0, 36), note(1, 39)];
  server.midi.drums = midiData('drums', [note(0, 36), note(1, 39)]);
  server.journal.push({ seq: server.journal.length + 1, actor: 'user', kind: 'midi_edit', target: 'drums' });
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(6, 40)]); }, 'undo');
  await agentReload();
  await settle();
  assert.equal(element('status').textContent, 'Live previews the notes on bass.', "neither the earlier take edit nor the musician's roll edit is named, and an Undo is not called new notes");
  assert.deepEqual(notePreview.debug().pitches.bass, [40]);
  playback.pause();
});

test('an agent edit still previews after the musician plays another song and comes back', { timeout: 5000 }, async () => {
  await playing();
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(6, 42), note(12, 45)]); }, 'midi_edit', 'bass');
  await agentReload();
  await settle();
  assert.ok(previewOf('bass'));
  const first = state.songId;
  const keep = server;
  // The other song has a track with the same id; its own render plays there.
  await song.loadSong('song-other');
  await settle();
  state.mode = 'live';
  state.liveOk = true;
  await playback.playFrom(0);
  await settle();
  assert.equal(previewOf('bass'), undefined, 'the other song plays its own bass render');
  assert.ok(stemOf('bass'));
  playback.pause();
  server = keep;
  await song.loadSong(first);
  await settle();
  state.mode = 'live';
  state.liveOk = true;
  await playback.playFrom(0);
  await settle();
  assert.ok(previewOf('bass'), 'back on the first song, bass plays the agent\'s notes, never its older render');
  assert.deepEqual(notePreview.debug().pitches.bass, [42, 45]);
  playback.pause();
});

test('the voices due at the playhead are rendered before the track leaves its render, so the switch never waits on synthesis', { timeout: 5000 }, async () => {
  // A seed no other test uses, so none of these voices is cached yet.
  await playing('live', (s) => { s.song.song.tracks.bass.engine = { type: 'synth', name: 'pluck', params: { seed: 4242 } }; });
  const bytes = () => notePreview.debug().cacheBytes;
  const stem = stemOf('bass').source;
  let atStop = null;
  const stop = stem.stop;
  stem.stop = function (when) { if (atStop === null) atStop = { bytes: bytes(), when }; return stop.call(this, when); };
  const atStart = bytes();
  // The playhead is at song 2.94 s, inside the note at beat 5 (2.5 s, one beat long) and before beat 6.
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(5, 42), note(6, 45), note(20, 47)]); }, 'midi_edit', 'bass');
  await agentReload();
  await settle();
  assert.ok(previewOf('bass'));
  assert.notEqual(atStop, null, 'bass leaves its render');
  assert.ok(atStop.bytes > atStart, 'the note sounding at the playhead and the next one are rendered before the render is told to stop');
  const preview = sources.filter((s) => s.buffer?.preview && s.started);
  assert.ok(preview.length >= 1);
  assert.ok(Math.min(...preview.map((s) => s.started.when)) <= atStop.when, 'the preview starts no later than the render ends');
  playback.pause();
});

test('a roll edit entering the preview crosses over ahead of the clock: no gap, no doubling past the fade, notes ready first', { timeout: 5000 }, async () => {
  await playing('live', (s) => { s.song.song.tracks.bass.engine = { type: 'synth', name: 'pluck', params: { seed: 5151 } }; });
  const bytes = () => notePreview.debug().cacheBytes;
  const voice = stemOf('bass');
  let atStop = null;
  const stop = voice.source.stop;
  voice.source.stop = function (when) { if (atStop === null) atStop = { bytes: bytes(), when }; return stop.call(this, when); };
  const atStart = bytes();
  const now = live.ctx.currentTime;
  // What midi.js commitNotes does after a roll gesture on an open built-in synth track.
  state.midiTrack = 'bass';
  state.midi = server.midi.bass;
  notePreview.edited('bass', [note(5, 42), note(6, 45)], state.midi);
  live.refreshPreview();
  const preview = previewOf('bass');
  assert.ok(preview, 'bass plays its edited notes');
  assert.ok(atStop.bytes > atStart, 'the voices due at the playhead are rendered before the render is told to stop');
  const started = sources.filter((s) => s.buffer?.preview && s.started);
  const at = Math.min(...started.map((s) => s.started.when));
  assert.ok(at > now, 'the switch is scheduled ahead of the audio clock');
  assert.ok(Math.abs(atStop.when - at - 0.01) < 1e-9, 'the render ends one 10 ms crossfade after the preview starts');
  assert.deepEqual(voice.input.gain.set.slice(-2), [1, 0], 'the render fades out');
  assert.deepEqual(preview.input.gain.set.slice(-2), [0, 1], 'the preview fades in');
  assert.equal(voice.ending, true);
  assert.equal(live.voices.filter((v) => v.id === 'bass' && !v.ending).length, 1, 'one voice of bass stays past the fade');
  playback.pause();
  assert.equal(sounding().length, 0, 'Pause still ends both at once');
});

test('a switch back before an earlier one sounds cancels the voice that never started, with no gap and no doubling', { timeout: 5000 }, async () => {
  await playing('live', (s) => { s.song.song.tracks.bass.engine = { type: 'synth', name: 'pluck', params: { seed: 7373 } }; });
  const render = stemOf('bass');
  state.midiTrack = 'bass';
  state.midi = server.midi.bass;
  notePreview.edited('bass', [note(5, 42), note(6, 45)], state.midi);
  live.refreshPreview();
  const pending = previewOf('bass');
  const at = pending.at;
  assert.ok(at > live.ctx.currentTime, 'the preview is scheduled and does not sound yet');
  // 30 ms later, before the switch is due, the edit is undone off the roll: bass goes back to its render.
  ctxNow.t += 0.03;
  notePreview.clear();
  live.refreshPreview();
  assert.equal(pending.ending, true);
  assert.equal(pending.input.gain.value, 0, 'the preview that never started stays silent');
  const back = live.voices.filter((v) => v.id === 'bass' && !v.ending);
  assert.equal(back.length, 1, 'one voice plays bass from the switch on');
  assert.ok(!back[0].preview);
  assert.equal(back[0].at, at, 'the render takes over where the preview would have started, so nothing drops');
  assert.equal(render.ending, true, 'the old render fades out at that same frame');
  playback.pause();
});

test('a new edit of a track the preview already plays renders its new voices before the old ones fade', { timeout: 5000 }, async () => {
  await playing('live', (s) => { s.song.song.tracks.bass.engine = { type: 'synth', name: 'pluck', params: { seed: 6262 } }; });
  state.midiTrack = 'bass';
  state.midi = server.midi.bass;
  notePreview.edited('bass', [note(5, 42), note(6, 45)], state.midi);
  live.refreshPreview();
  await settle();
  const old = sources.filter((s) => s.buffer?.preview && s.started && !s.stopped);
  assert.ok(old.length >= 1, 'the note at the playhead plays');
  const bytes = () => notePreview.debug().cacheBytes;
  let atFade = null;
  for (const source of old) {
    const stop = source.stop;
    source.stop = function (when) { if (atFade === null) atFade = bytes(); return stop.call(this, when); };
  }
  const before = bytes();
  notePreview.edited('bass', [note(5, 49), note(6, 52)], state.midi);
  assert.notEqual(atFade, null, 'the changed note fades');
  assert.ok(atFade > before, 'the new voices are rendered before the old ones fade');
  playback.pause();
});

test('a musician save of the same track after the agent\'s change is not passed off as the agent\'s notes', { timeout: 5000 }, async () => {
  await playing();
  // The agent writes bass; before Studio reads it, the musician's save of bass (from a view without the
  // agent's notes) lands after it in the journal and on disk.
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(6, 47)]); }, 'midi_edit', 'bass');
  server.midi.bass = midiData('bass', [note(0, 40), note(2, 44)]);
  server.journal.push({ seq: server.journal.length + 1, actor: 'user', kind: 'midi_edit', target: 'bass', at: new Date().toISOString() });
  await agentReload();
  await settle();
  const status = element('status').textContent;
  assert.equal(status, 'bass keeps your notes (see Journal).');
  assert.equal(element('status').title, 'You saved bass after the agent changed it, before Studio showed the change: bass keeps your notes, and the agent\'s change there may be gone (see Journal).');
  assert.doesNotMatch(status, /agent's new notes/);
  assert.deepEqual(notePreview.debug().pitches.bass, [40, 44], 'Live plays bass as it is on disk');
  playback.pause();
});

test('where Studio keeps the song as last loaded with its notes, an applied refresh moves it to the song as read', { timeout: 5000 }, async () => {
  await playing();
  const before = state.song;
  state.loaded = before;
  try {
    agentEdit((s) => { s.midi.drums = midiData('drums', [note(0, 36), note(1, 41)]); s.song.revision = 'r9'; }, 'midi_edit', 'drums');
    await agentReload();
    await settle();
    assert.equal(state.loaded, state.song);
    assert.equal(state.loaded.revision, 'r9');
  } finally { delete state.loaded; }
  playback.pause();
});

test('an agent Undo back to the notes the render holds keeps the preview and calls them neither new nor the render older', { timeout: 5000 }, async () => {
  await playing();
  await refresh.readBaseline();
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(6, 41), note(12, 45)]); }, 'midi_edit', 'bass');
  await agentReload();
  await settle();
  assert.deepEqual(notePreview.debug().pitches.bass, [41, 45], 'the preview holds the edited pitches');
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 40), note(2, 43)]); }, 'undo');
  await agentReload();
  await settle();
  // Studio cannot prove the stems it plays are the render of these notes (a render made again out of
  // process can leave older audio loaded), so the track keeps playing the notes as undone.
  assert.ok(previewOf('bass') && !previewOf('bass').ending, 'the preview stays');
  assert.deepEqual(notePreview.debug().pitches.bass, [40, 43], 'and plays the notes as undone');
  assert.equal(element('status').textContent, 'Live previews the notes on bass.');
  assert.doesNotMatch(element('status').textContent + element('status').title, /new notes|older|made before|again/);
  playback.pause();
});

test('a roll draft not yet saved holds the agent read, so its notes keep playing', { timeout: 5000 }, async () => {
  await playing();
  state.midiTrack = 'bass';
  state.midi = server.midi.bass;
  roll.setData([note(0, 40), note(2, 43)].map((n) => ({ ...n })));
  notePreview.edited('bass', [note(0, 52)], state.midi);
  live.refreshPreview();
  midiMod.__setPending(Promise.resolve(true));
  agentEdit(() => {}, 'undo');
  await agentReload();
  await settle();
  assert.ok(previewOf('bass') && !previewOf('bass').ending, 'the draft keeps playing');
  assert.deepEqual(notePreview.debug().pitches.bass, [52]);
  midiMod.__setPending(null);
  playback.pause();
});

test('the agent status lines stay short enough for the phone header, with the full account behind them', { timeout: 5000 }, async () => {
  await playing();
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 41)]); }, 'midi_edit', 'bass');
  const reading = refresh.READING;
  await agentReload();
  await settle();
  for (const line of [reading, element('status').textContent]) assert.ok(line.length <= 44, line);
  assert.ok(element('status').title.length > element('status').textContent.length);
  playback.pause();
});

// ---- round 13: a held gesture and an open review belong to the musician, not to the refresh ----
const midiOf = (track, notes, sha = 'sha-' + notes.map((n) => n.pitch).join('-')) => ({ ...midiData(track, notes), file_sha: sha });
const press = (id, pointerId = 1, button = 0) => windowEvent('pointerdown', { target: { id }, button, pointerId });
const lift = (pointerId = 1) => windowEvent('pointerup', { target: { id: 'roll' }, button: 0, pointerId });
const reviewOn = (track) => { state.midiReview = { songId: state.songId, trackId: track }; };
const noReview = () => { state.midiReview = null; delete roll.editing; globalThis.__reviewTracks = undefined; globalThis.__onLoadMidi = undefined; globalThis.__loadMidi = []; };

test('a pointer held on the roll or its velocity lane holds the refresh: the roll and its selection stay, and the next read applies the change', { timeout: 5000 }, async () => {
  await playing();
  const sets = roll.sets;
  const picked = roll.notes[1];
  roll.selected = [picked];
  press('roll');
  agentEdit((s) => { s.midi.drums = midiOf('drums', [note(0, 36), note(1, 40)]); }, 'midi_edit', 'drums');
  await agentReload();
  await settle();
  assert.equal(roll.sets, sets, 'the roll is not replaced under a held pointer');
  assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 38], 'the notes stay');
  assert.deepEqual(roll.getSelected().map((n) => n.pitch), [38], 'the selection stays');
  assert.equal(state.playing, true);
  assert.equal(previewOf('drums'), undefined, 'and the change waits');
  assert.equal(state.journalSeq, server.journal.length - 1, 'the change is still unseen');
  lift();
  press('velocity', 2);
  await agentReload();
  await settle();
  assert.equal(roll.sets, sets, 'a held pointer on the velocity lane holds it too');
  lift(2);
  await agentReload();
  await settle();
  assert.equal(roll.sets, sets + 1);
  assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 40], 'after release the next read applies the change');
  assert.equal(state.journalSeq, server.journal.length);
  playback.pause();
});

test('a review open on the roll track keeps the roll, its selection and the review on the poll, and previews nothing from the agent', { timeout: 5000 }, async () => {
  await playing();
  roll.editing = () => false;
  roll.selected = [roll.notes[0]];
  state.midi = midiOf('drums', [note(0, 36), note(1, 38)], 'same');
  server.midi.drums = midiOf('drums', [note(0, 36), note(1, 38)], 'same');
  reviewOn('drums');
  globalThis.__reviewTracks = () => ['drums'];
  globalThis.__loadMidi = [];
  const sets = roll.sets;
  try {
    agentEdit(() => {}, 'midi_edit', 'drums');
    await agentReload();
    await settle();
    assert.equal(roll.sets, sets, 'the roll is not replaced');
    assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 38], 'the draft stays filled');
    assert.deepEqual(roll.getSelected().map((n) => n.pitch), [36], 'the selection stays');
    assert.deepEqual(globalThis.__loadMidi, [], 'nothing is re-read while the saved file is the one the review shows');
    assert.equal(state.midiReview.trackId, 'drums', 'the review stays open');
    assert.equal(previewOf('drums'), undefined, 'the agent\'s saved notes are not played as a new change');
    assert.equal(notePreview.tracks().includes('drums'), false);
    assert.equal(element('status').textContent, 'Choose notes to keep on drums.');
    assert.doesNotMatch(statusRead(), /preview|Master plays|Agent|new notes/);
    assert.equal(state.playing, true);
  } finally { noReview(); }
  playback.pause();
});

test('a further agent write on the reviewed roll track is re-read by the midi module, which rebuilds the roll with the draft; the refresh restores the view', { timeout: 5000 }, async () => {
  await playing();
  roll.editing = () => false;
  roll.selected = [roll.notes[0]];
  roll.zoom = 1.5;
  roll.scroll = 2;
  state.midi = midiOf('drums', [note(0, 36), note(1, 38)], 'old');
  server.midi.drums = midiOf('drums', [note(0, 36), note(1, 40)], 'new');
  reviewOn('drums');
  globalThis.__reviewTracks = () => ['drums'];
  globalThis.__loadMidi = [];
  const sets = roll.sets;
  // The midi module's public loadMidi rebuilds the roll from the stored review (its draft notes) through
  // roll.setData, which clears the selection and resets zoom and scroll; it never writes the disk notes in.
  globalThis.__onLoadMidi = (id) => {
    roll.setData(roll.getNotes());
    state.midi = server.midi[id];
    state.midiReview = { songId: state.songId, trackId: id };
    return true;
  };
  try {
    agentEdit(() => {}, 'midi_edit', 'drums');
    await agentReload();
    await settle();
    assert.deepEqual(globalThis.__loadMidi, ['drums'], 'the review\'s own module re-reads the track');
    assert.equal(roll.sets, sets + 1, 'the refresh itself never replaces the roll; only the midi module\'s rebuild does');
    assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 38], 'the draft stays filled, not the disk notes');
    assert.deepEqual(roll.getSelected(), [], 'the midi module\'s rebuild clears the selection');
    assert.deepEqual(roll.getZoom(), { zoom: 1.5, scrollBeat: 2 }, 'the refresh restores the view after the rebuild');
    assert.equal(state.midi.file_sha, 'new', 'the newest saved version is the one shown');
    assert.equal(state.midiReview.trackId, 'drums');
    assert.equal(previewOf('drums'), undefined, 'nothing plays the agent\'s newest notes');
    assert.equal(element('status').textContent, 'Choose notes to keep on drums.');
    assert.doesNotMatch(statusRead(), /preview|Master plays|new notes/);
    assert.equal(state.playing, true);
  } finally { noReview(); }
  playback.pause();
});

test('with main\'s review hook, a further agent write on the reviewed roll track is recomputed in place: no roll rebuild, the selection and view stay', { timeout: 5000 }, async () => {
  await playing();
  roll.editing = () => false;
  roll.selected = [roll.notes[0]];
  roll.zoom = 1.5;
  roll.scroll = 2;
  state.midi = midiOf('drums', [note(0, 36), note(1, 38)], 'old');
  server.midi.drums = midiOf('drums', [note(0, 36), note(1, 40)], 'new');
  reviewOn('drums');
  globalThis.__reviewTracks = () => ['drums'];
  globalThis.__loadMidi = [];
  const asked = [];
  midiMod.__setReviewHook(async (entries) => {
    asked.push(entries);
    // What #52's refreshOpenReview does for the review: recompute from the newest saved file, in place.
    state.midi = server.midi.drums;
    return true;
  });
  const sets = roll.sets;
  try {
    agentEdit(() => {}, 'midi_edit', 'drums');
    await agentReload();
    await settle();
    assert.equal(asked.length, 1, 'the refresh asks the review module once');
    assert.ok(asked[0].length === 1 && asked[0][0].actor === 'agent' && asked[0][0].kind === 'midi_edit' && asked[0][0].target === 'drums', 'for a same-track note read');
    assert.deepEqual(globalThis.__loadMidi, [], 'the track is not loaded again');
    assert.equal(roll.sets, sets, 'the refresh never rebuilds the roll');
    assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 38], 'the draft stays filled');
    assert.deepEqual(roll.getSelected().map((n) => n.pitch), [36], 'the selection stays');
    assert.deepEqual(roll.getZoom(), { zoom: 1.5, scrollBeat: 2 }, 'the view stays');
    assert.equal(state.midi.file_sha, 'new', 'the newest saved version is the one shown');
    assert.equal(state.midiReview.trackId, 'drums');
    assert.equal(previewOf('drums'), undefined, 'nothing plays the agent\'s newest notes');
    assert.equal(element('status').textContent, 'Choose notes to keep on drums.');
    assert.match(statusRead(), /The agent saved a newer version on drums: your edit stays in the roll/);
    assert.equal(state.playing, true);
  } finally { midiMod.__setReviewHook(undefined); noReview(); }
  playback.pause();
});

test('with main\'s review hook, a hook that reports the view moved on stops the refresh without rebuilding the roll or previewing', { timeout: 5000 }, async () => {
  await playing();
  roll.editing = () => false;
  roll.selected = [roll.notes[0]];
  roll.zoom = 1.5;
  roll.scroll = 2;
  state.midi = midiOf('drums', [note(0, 36), note(1, 38)], 'old');
  server.midi.drums = midiOf('drums', [note(0, 36), note(1, 40)], 'new');
  reviewOn('drums');
  globalThis.__reviewTracks = () => ['drums'];
  globalThis.__loadMidi = [];
  let calls = 0;
  midiMod.__setReviewHook(async () => { calls += 1; return false; });
  const sets = roll.sets;
  clearStatus();
  try {
    agentEdit(() => {}, 'midi_edit', 'drums');
    await agentReload();
    await settle();
    assert.equal(calls, 1);
    assert.deepEqual(globalThis.__loadMidi, []);
    assert.equal(roll.sets, sets, 'the roll is not rebuilt');
    assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 38]);
    assert.deepEqual(roll.getSelected().map((n) => n.pitch), [36]);
    assert.deepEqual(roll.getZoom(), { zoom: 1.5, scrollBeat: 2 });
    assert.equal(previewOf('drums'), undefined);
    assert.equal(state.journalSeq, server.journal.length - 1, 'the change stays unseen for the next poll');
    assert.equal(element('status').textContent, '');
  } finally { midiMod.__setReviewHook(undefined); noReview(); }
  playback.pause();
});

test('a gesture held on the roll defers the review re-read until it ends', { timeout: 5000 }, async () => {
  await playing();
  let held = true;
  roll.editing = () => held;
  state.midi = midiOf('drums', [note(0, 36), note(1, 38)], 'old');
  server.midi.drums = midiOf('drums', [note(0, 36), note(1, 40)], 'new');
  reviewOn('drums');
  globalThis.__reviewTracks = () => ['drums'];
  globalThis.__loadMidi = [];
  const sets = roll.sets;
  globalThis.__onLoadMidi = (id) => { state.midi = server.midi[id]; return true; };
  try {
    agentEdit(() => {}, 'midi_edit', 'drums');
    await agentReload();
    await settle();
    assert.deepEqual(globalThis.__loadMidi, [], 'no re-read under a held gesture');
    assert.equal(roll.sets, sets);
    assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 38]);
    held = false;
    await agentReload();
    await settle();
    assert.deepEqual(globalThis.__loadMidi, ['drums'], 'after the gesture ends the review is re-read');
    assert.equal(roll.sets, sets);
  } finally { noReview(); }
  playback.pause();
});

test('a stored review on a track off the roll keeps it from being previewed and names it; an unrelated preview still plays', { timeout: 5000 }, async () => {
  await playing();
  roll.editing = () => false;
  globalThis.__reviewTracks = (songId) => (songId === state.songId ? ['bass'] : []);
  try {
    agentEdit((s) => { s.midi.bass = midiOf('bass', [note(0, 41), note(2, 45)]); }, 'midi_edit', 'bass');
    await agentReload();
    await settle();
    assert.equal(previewOf('bass'), undefined, 'the reviewed track is not previewed from the agent\'s saved notes');
    assert.equal(notePreview.tracks().includes('bass'), false);
    assert.equal(element('status').textContent, 'Choose notes to keep on bass.');
    assert.doesNotMatch(statusRead(), /preview|Master plays/);
    assert.equal(state.playing, true);
  } finally { noReview(); }
  playback.pause();
});

test('a review open on the roll track does not hide an unrelated track\'s preview, and leaves the reviewed roll alone', { timeout: 5000 }, async () => {
  await playing();
  roll.editing = () => false;
  state.midi = midiOf('drums', [note(0, 36), note(1, 38)], 'same');
  server.midi.drums = midiOf('drums', [note(0, 36), note(1, 38)], 'same');
  reviewOn('drums');
  globalThis.__reviewTracks = () => ['drums'];
  globalThis.__loadMidi = [];
  const sets = roll.sets;
  try {
    agentEdit((s) => { s.midi.bass = midiOf('bass', [note(0, 41), note(2, 45)]); }, 'midi_edit', 'bass');
    await agentReload();
    await settle();
    assert.ok(previewOf('bass'), 'bass plays the agent\'s change');
    assert.equal(roll.sets, sets, 'the reviewed roll is untouched');
    assert.equal(previewOf('drums'), undefined);
    assert.deepEqual(globalThis.__loadMidi, []);
    assert.equal(element('status').textContent, 'Live previews the agent\'s notes on bass.');
  } finally { noReview(); }
  playback.pause();
});

test('a pending draft refused by the server opens a review and the refresh waits for it instead of writing the roll', { timeout: 5000 }, async () => {
  await playing();
  roll.selected = [roll.notes[1]];
  state.midi = midiOf('drums', [note(0, 36), note(1, 38)], 'base');
  server.midi.drums = midiOf('drums', [note(0, 36), note(1, 40)], 'agent');
  const sets = roll.sets;
  midiMod.__setPending(true);
  globalThis.__flush = async () => { state.midiReview = { songId: state.songId, trackId: 'drums' }; globalThis.__reviewTracks = () => ['drums']; return false; };
  try {
    agentEdit(() => {}, 'midi_edit', 'drums');
    await agentReload();
    await settle();
    assert.equal(roll.sets, sets, 'the refused draft\'s roll is untouched');
    assert.deepEqual(roll.getSelected().map((n) => n.pitch), [38], 'selection stays');
    midiMod.__setPending(null);
    globalThis.__flush = async () => true;
    roll.editing = () => false;
    globalThis.__loadMidi = [];
    globalThis.__onLoadMidi = (id) => { state.midi = server.midi[id]; return true; };
    await agentReload();
    await settle();
    assert.deepEqual(globalThis.__loadMidi, ['drums'], 'the next read hands the reviewed track to the midi module');
    assert.equal(roll.sets, sets);
    assert.equal(element('status').textContent, 'Choose notes to keep on drums.');
  } finally { delete globalThis.__flush; midiMod.__setPending(null); noReview(); }
  playback.pause();
});

test('a flush that throws leaves the agent change unseen until the next read applies it', { timeout: 5000 }, async () => {
  await playing();
  agentEdit((s) => { s.midi.bass = midiOf('bass', [note(0, 41), note(2, 45)]); }, 'midi_edit', 'bass');
  clearStatus();
  const sets = roll.sets;
  globalThis.__flush = async () => { throw new Error('Pending MIDI could not be saved.'); };
  try {
    await agentReload();
    await settle();
    assert.equal(previewOf('bass'), undefined, 'nothing is read or previewed while the pending save cannot be flushed');
    assert.equal(state.journalSeq, server.journal.length - 1, 'the change stays unseen');
    assert.equal(roll.sets, sets, 'the roll is untouched');
    assert.equal(element('status').textContent, '', 'no status is set from a change that was not read');
    globalThis.__flush = async () => true;
    await agentReload();
    await settle();
    assert.ok(previewOf('bass'), 'the next read applies and previews the change');
    assert.equal(state.journalSeq, server.journal.length);
  } finally { delete globalThis.__flush; }
  playback.pause();
});

test('a rebuilt roll highlights the kept notes again, in place and after a full reload, and never another note for a changed one', { timeout: 5000 }, async () => {
  await playing();
  const pitches = () => roll.getSelected().map((n) => n.pitch);
  const drums = async (notes) => {
    agentEdit((s) => { s.midi.drums = midiData('drums', notes); }, 'midi_edit', 'drums');
    await agentReload();
    await settle();
    assert.deepEqual(roll.getNotes().map((n) => n.pitch), notes.map((n) => n.pitch));
  };
  roll.selectExactly([roll.getNotes()[1]]);
  await drums([note(0, 37), note(1, 38)]);
  assert.deepEqual(pitches(), [38], 'an edit of another note keeps the highlight');
  await drums([note(0, 37), note(1, 45)]);
  assert.deepEqual(pitches(), [], 'a rewritten highlighted note is not replaced by another one');
  roll.selectExactly([roll.getNotes()[1]]);
  globalThis.__onLoadMidi = (id) => {
    roll.setData(server.midi[id].to_json.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: 0 })));
    return true;
  };
  const sets = roll.sets;
  try {
    agentEdit((s) => { s.song.song.bpm = 100; }, 'command');
    await agentReload();
    await settle();
    assert.equal(roll.sets, sets + 2, 'the full reload empties the roll and loads it again');
    assert.deepEqual(pitches(), [45], 'the kept note is highlighted on the reloaded roll');
  } finally { delete globalThis.__onLoadMidi; }
  playback.pause();
});

test('a highlighted note that was changed is highlighted again once it is back, as after an Undo', { timeout: 5000 }, async () => {
  await playing();
  const pitches = () => roll.getSelected().map((n) => n.pitch);
  const drums = async (notes) => {
    agentEdit((s) => { s.midi.drums = midiData('drums', notes); }, 'midi_edit', 'drums');
    await agentReload();
    await settle();
  };
  await drums([note(0, 36), note(1, 38)]);
  roll.selectExactly([roll.getNotes()[1]]);
  await drums([note(0, 36), note(1, 45)]);
  assert.deepEqual(pitches(), []);
  await drums([note(0, 36), note(1, 45), note(2, 40)]);
  assert.deepEqual(pitches(), [], 'it is still not back');
  await drums([note(0, 36), note(1, 38)]);
  assert.deepEqual(pitches(), [38]);
  playback.pause();
});

test('the status readout never repeats the short line it follows', { timeout: 5000 }, async () => {
  await playing('master');
  clearStatus();
  agentEdit((s) => { s.midi.bass = midiData('bass', [note(0, 41)]); }, 'midi_edit', 'bass');
  await agentReload();
  await settle();
  assert.equal(element('status').textContent, 'Master plays render studio.');
  assert.equal(element('status').title, 'Master plays render studio. Switch to Live to hear bass as a preview, or re-render.');
  assert.equal(statusRead(), 'Master plays render studio. Switch to Live to hear bass as a preview, or re-render.');
  playback.pause();
  await playing('live');
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -2; });
  await agentReload();
  await settle();
  assert.equal(element('status').textContent, 'Applied the agent\'s mix change.');
  assert.equal(statusRead(), 'Applied the agent\'s mix change. Applied the agent\'s mix change to the Live mix · render studio.');
  playback.pause();
});

// ---- an agent change and the musician's own edits share one deferral ----
const { enqueueEditSave, beginDraft, endDraft } = await import(pathToFileURL(join(clientDir, 'edits.js')).href);
const agentMutesDrums = () => agentEdit((s) => { s.song.song.tracks.drums.mute = true; });
const tracked = (promise) => { const result = { done: false }; result.promise = promise.then(() => { result.done = true; }); return result; };

test('an agent change waits while the musician holds a control, then applies over the saved value', { timeout: 5000 }, async () => {
  await playing();
  const token = beginDraft(null, state.songId);
  state.mix.get('bass').gain_db = -47.5;
  agentMutesDrums();
  const reload = tracked(agentReload());
  await settle();
  assert.equal(state.mix.get('bass').gain_db, -47.5, 'the held value is not repainted');
  assert.equal(state.mix.get('drums').mute, false);
  assert.equal(state.journalSeq, server.journal.length - 1, 'the change stays unseen');
  assert.equal(reload.done, false);
  musicianFader('bass', -47.5);
  endDraft(token);
  await reload.promise;
  await settle();
  assert.equal(state.mix.get('drums').mute, true);
  assert.equal(state.mix.get('bass').gain_db, -47.5);
  assert.equal(state.playing, true);
  assert.equal(state.journalSeq, server.journal.length);
  playback.pause();
});

test('an agent change waits for an edit still being saved and keeps the saved value', { timeout: 5000 }, async () => {
  await playing();
  let finish;
  enqueueEditSave(state.songId, { key: 'bass.gain_db', run: () => new Promise((resolve) => { finish = resolve; }) });
  await settle();
  state.mix.get('bass').gain_db = -47.5;
  agentMutesDrums();
  const reload = tracked(agentReload());
  await settle();
  assert.equal(state.mix.get('bass').gain_db, -47.5, 'the value being saved is not repainted');
  assert.equal(state.mix.get('drums').mute, false);
  assert.equal(reload.done, false);
  musicianFader('bass', -47.5);
  finish();
  await reload.promise;
  await settle();
  assert.equal(state.mix.get('drums').mute, true);
  assert.equal(state.mix.get('bass').gain_db, -47.5);
  assert.equal(state.playing, true);
  playback.pause();
});

test('a failed edit save does not strand the agent change', { timeout: 5000 }, async () => {
  await playing();
  let fail;
  enqueueEditSave(state.songId, { key: 'bass.gain_db', run: () => new Promise((_, reject) => { fail = reject; }), onError: () => { state.mix.get('bass').gain_db = 0; } });
  await settle();
  state.mix.get('bass').gain_db = -47.5;
  agentMutesDrums();
  const reload = tracked(agentReload());
  await settle();
  assert.equal(reload.done, false);
  assert.equal(state.mix.get('drums').mute, false);
  fail(new Error('The edit could not be saved.'));
  await reload.promise;
  await settle();
  assert.equal(state.mix.get('drums').mute, true);
  assert.equal(state.mix.get('bass').gain_db, 0);
  assert.equal(state.journalSeq, server.journal.length);
  assert.equal(state.playing, true);
  playback.pause();
});

test('a control taken hold of during the read is not repainted by it', { timeout: 5000 }, async () => {
  await playing();
  agentMutesDrums();
  hold = true;
  const reload = tracked(agentReload());
  await settle();
  const token = beginDraft(null, state.songId);
  await releaseAll();
  await reload.promise;
  assert.equal(state.mix.get('drums').mute, false, 'nothing is applied under a held control');
  assert.equal(state.journalSeq, server.journal.length - 1);
  endDraft(token);
  hold = false;
  await agentReload();
  await settle();
  assert.equal(state.mix.get('drums').mute, true);
  playback.pause();
});

test('an edit saved during the read is not overwritten by the older answer and does not reload the song', { timeout: 5000 }, async () => {
  const before = await playing();
  agentMutesDrums();
  hold = true;
  const reload = tracked(agentReload());
  await settle();
  release((url) => url.startsWith('/api/journal'));
  await settle();
  await enqueueEditSave(state.songId, { key: 'master', run: async () => { server.song.song.master = { gain_db: -3 }; }, onSuccess: () => { state.song.song.master = { gain_db: -3 }; } }).done;
  await releaseAll();
  await reload.promise;
  assert.equal(state.render, before.render, 'the render is kept');
  assert.equal(state.playing, true);
  assert.deepEqual(state.song.song.master, { gain_db: -3 }, 'the saved edit stays');
  assert.equal(state.journalSeq, server.journal.length - 1);
  hold = false;
  await agentReload();
  await settle();
  assert.equal(state.mix.get('drums').mute, true);
  assert.deepEqual(state.song.song.master, { gain_db: -3 });
  assert.equal(state.playing, true);
  playback.pause();
});

// ---- an agent's instrument switch and render while Live plays --------------

const jobs = await import(pathToFileURL(join(clientDir, 'jobs.js')).href);
const switchBass = (name) => agentEdit((s) => { s.song.song.tracks.bass.engine = { type: 'synth', name, preset: null, params: {} }; }, 'track_engine', 'bass');
// What a finished render of the switched instrument leaves on disk: the same tag, a new bass stem.
const publish = () => { server.render.receipt.raw_files.bass = 'bass_000000000000000f.wav'; };
const agentJob = (status) => ({ id: 'agent-' + songN, kind: 'render_song', songId: state.songId, status, result: status === 'done' ? { tag: 'studio', receipt: { range: null } } : null });

test('an agent instrument switch is applied in place: Live keeps playing its stems until a render lands', { timeout: 5000 }, async () => {
  const before = await playing();
  const at = live.time();
  switchBass('saw');
  await agentReload();
  await settle();
  assert.equal(state.playing, true, 'still playing');
  assert.deepEqual(sounding(), before.sounding);
  assert.equal(before.sounding.filter((s) => s.stopped).length, 0, 'no voice was stopped');
  assert.ok(Math.abs(live.time() - at) < 1e-9);
  assert.equal(state.render, before.render);
  assert.equal(state.song.song.tracks.bass.engine.name, 'saw');
  assert.equal(state.journalSeq, server.journal.length);
  assert.doesNotMatch(element('status').textContent, /may reach/, 'an instrument switch changes no notes');
  playback.pause();
});

test('an agent variant switch on the same synth is played from the notes at once', { timeout: 5000 }, async () => {
  await playing('live', (s) => { s.song.song.tracks.bass.engine = { type: 'synth', name: 'saw', preset: null, params: {} }; });
  assert.ok(!notePreview.tracks().includes('bass'), 'the stem plays before the switch');
  agentEdit((s) => { s.song.song.tracks.bass.engine = { type: 'synth', name: 'saw', preset: null, params: { tone: 'full' } }; }, 'track_engine', 'bass');
  await agentReload();
  await settle();
  assert.equal(state.playing, true, 'still playing');
  assert.ok(notePreview.tracks().includes('bass'), 'the new sound plays without a render');
  playback.pause();
});

test('a variant switch leaves a roll edit that is not saved yet as it is', { timeout: 5000 }, async () => {
  await playing('live', (s) => { s.song.song.tracks.bass.engine = { type: 'synth', name: 'saw', preset: null, params: {} }; });
  state.midiTrack = 'bass';
  state.midi = server.midi.bass;
  const draft = [note(5, 42), note(6, 45)];
  notePreview.edited('bass', draft, state.midi);
  state.song.song.tracks.bass.engine = { type: 'synth', name: 'saw', preset: null, params: { tone: 'full' } };
  await notePreview.resound('bass');
  await settle();
  const rendered = () => ({ kind: 'render_song', songId: state.songId, status: 'done', startedAt: Date.now() + 1000, result: { tag: 'studio' } });
  state.jobs = [rendered()];
  notePreview.reconcile();
  assert.ok(notePreview.tracks().includes('bass'), 'a render made before the edit is saved does not take its place');
  notePreview.saved('bass', draft);
  state.jobs = [rendered()];
  notePreview.reconcile();
  assert.ok(!notePreview.tracks().includes('bass'), 'the preview still held the edited notes, so their save retires it');
  state.jobs = [];
  playback.pause();
});

test('a render that published before Studio read the switch is left to its job, which swaps the stem without a stop', { timeout: 5000 }, async () => {
  const before = await playing();
  const at = live.time();
  const bass = live.voices.find((v) => v.id === 'bass').source;
  switchBass('saw');
  publish();
  server.renders = ['agent-' + songN];
  server.jobs = [agentJob('running')];
  jobs.followRender('agent-' + songN);
  await settle();
  await agentReload();
  await settle();
  assert.equal(state.playing, true, 'still playing');
  assert.equal(before.sounding.filter((s) => s.stopped).length, 0, 'no voice was stopped');
  assert.equal(state.render, before.render, 'the render is left to the job');
  assert.equal(state.song.song.tracks.bass.engine.name, 'saw');
  const load = hooks.loadRender;
  hooks.loadRender = song.loadRender;
  try {
    server.jobs = [agentJob('done')];
    await jobs.pollJobs();
    await settle();
    assert.equal(state.playing, true);
    assert.ok(Math.abs(live.time() - at) < 1e-9, 'the playhead is kept');
    assert.deepEqual(state.render.receipt.raw_files, server.render.receipt.raw_files);
    assert.notEqual(live.voices.find((v) => v.id === 'bass' && !v.ending).source, bass, 'bass plays the new render');
  } finally {
    hooks.loadRender = load;
    playback.pause();
  }
});

test('a change the render cannot cover still reloads the song while a followed render is coming', { timeout: 5000 }, async () => {
  await playing();
  agentEdit((s) => { s.song.song.bpm = 100; });
  server.jobs = [agentJob('running')];
  jobs.followRender('agent-' + songN);
  await settle();
  await agentReload();
  await settle();
  assert.equal(state.playing, true);
  server.jobs = [];
  await jobs.pollJobs();
});

test('the journal watcher follows the renders listed with the journal, not the ones finished at song load', { timeout: 5000 }, async (t) => {
  await playing('live', (s) => { s.song.renders = ['agent-old']; });
  const watcher = await import(pathToFileURL(join(clientDir, 'journal.js')).href + '?watch=renders');
  const turns = async () => { for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  server.renders = ['agent-old'];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  watcher.watchAgent();
  t.mock.timers.tick(3000);
  await turns();
  assert.equal(jobs.renderComing(), false, 'finished before the load');
  server.renders = ['agent-new', 'agent-old'];
  server.jobs = [{ ...agentJob('running'), id: 'agent-new' }];
  t.mock.timers.tick(3000);
  await turns();
  assert.equal(jobs.renderComing(), true);
  server.jobs = [{ ...agentJob('failed'), id: 'agent-new' }];
  await jobs.pollJobs();
  assert.equal(jobs.renderComing(), false);
  t.mock.timers.reset();
  playback.pause();
});

// A header Undo reloads the song and then says what it undid. A journal poll that lands during that
// reload must not take the agent's older, already shown changes for new ones.
test('a journal poll during a reload of the open song does not announce old agent changes over the Undo status', { timeout: 5000 }, async (t) => {
  await playing();
  agentEdit((s) => { s.song.song.tracks.bass.gain_db = -6; });
  await agentReload();
  await settle();
  const watcher = await import(pathToFileURL(join(clientDir, 'journal.js')).href + '?watch=reload');
  const turns = async () => { for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  server.journal.push({ seq: server.journal.length + 1, actor: 'user', kind: 'undo' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  hold = true;
  const reload = song.loadSong(state.songId, { keepTag: true });
  await turns();
  // Everything but the journal answers, up to the load's own journal read.
  for (let i = 0; i < 6; i += 1) { release((url) => !url.startsWith('/api/journal')); await turns(); }
  watcher.watchAgent();
  t.mock.timers.tick(3000);
  await turns();
  const polled = held.filter((h) => h.url.includes('since='));
  assert.equal(polled.length, 1, 'the watcher polled while the song reloaded');
  hold = false;
  for (let i = 0; i < 6; i += 1) { release((url) => !url.includes('since=')); await turns(); }
  await reload;
  element('status').textContent = 'Undid: the last change.';
  release();
  await turns();
  assert.equal(element('status').textContent, 'Undid: the last change.');
  t.mock.timers.reset();
  playback.pause();
});

// Built-in tools behind the last plug-in are played by the sound core from the song, so a change to them needs
// no new render: Studio takes the song over and the core reloads while the transport runs.
async function toolRefresh(change, kind) {
  const before = await playing();
  const load = live.load;
  const loads = [];
  live.load = async () => { loads.push(state.song.song.tracks.bass); return true; };
  try {
    agentEdit(change, kind, 'bass');
    await agentReload();
    await settle();
  } finally {
    live.load = load;
  }
  return { before, loads };
}

const trim = (params = {}) => ({ fx: 'paw:trim', id: 'trim-1', params });

test('an agent built-in tool change applies while Live plays: no stop, the same voices, the core takes the new song', { timeout: 5000 }, async () => {
  const { before, loads } = await toolRefresh((s) => { s.song.song.tracks.bass.fx = [trim({ gain_db: -6 })]; }, 'track_fx');
  assert.equal(state.playing, true, 'still playing');
  assert.deepEqual(sounding(), before.sounding, 'the same stem voices keep sounding');
  assert.equal(state.render, before.render, 'the render is kept');
  assert.equal(loads.length, 1, 'the core took the song over');
  assert.equal(loads[0].fx[0].params.gain_db, -6, 'and it was the new song');
  assert.equal(state.journalSeq, server.journal.length, 'the change counts as seen');
  playback.pause();
});

test('the agent tool action applies sends, returns, master tools and level lanes in place; a hand edit of them still reloads', { timeout: 5000 }, async () => {
  const change = (s) => {
    s.song.song.tracks.bass.sends = { hall: -12 };
    s.song.song.tracks.bass.automation = { gain_db: [[0, -3], [4, -1]] };
    s.song.song.returns = { hall: { chain: [{ fx: 'paw:trim', id: 't' }], gain_db: 0 } };
    s.song.song.master = { mix: 'core', fx: [{ fx: 'paw:trim', id: 'm' }] };
  };
  const tool = await toolRefresh(change, 'tools_edit');
  assert.equal(state.playing, true, 'still playing');
  assert.deepEqual(sounding(), tool.before.sounding);
  assert.equal(tool.loads.length, 1);
  assert.deepEqual(state.song.song.tracks.bass.sends, { hall: -12 });
  playback.pause();
  const hand = await toolRefresh(change, 'track_update');
  assert.equal(state.playing, true, 'the same change from an ordinary entry takes the full reload, and the song plays on');
  assert.notEqual(state.render, hand.before.render);
});

for (const [kind, what, change] of [
  ['track_sends', 'a send', (s) => { s.song.song.tracks.bass.sends = { hall: -9 }; }],
  ['song_returns', 'a return', (s) => { s.song.song.returns = { hall: { chain: [{ fx: 'paw:trim', id: 't' }], gain_db: -3 } }; }],
  ['song_master', 'the master', (s) => { s.song.song.master = { ceiling_db: -1.5, gain_db: -2 }; }],
  ['track_automation', 'a level lane', (s) => { s.song.song.tracks.bass.automation = { gain_db: [[0, -9], [4, -2]] }; }],
  ['song_sections', 'the sections', (s) => { s.song.song.sections = [{ id: 'a', name: 'A', start_bar: 0, end_bar: 4 }]; }],
  ['track_add', 'a new track', (s) => { s.song.song.tracks.keys = { kind: 'midi', source: 'midi/keys.mid', gain_db: 0 }; s.midi.keys = structuredClone(s.midi.bass); }],
  ['undo', 'a send back with Undo', (s) => { s.song.song.tracks.bass.sends = { hall: -30 }; }],
]) {
  test('applies while Live plays, without a stop: the agent changing ' + what, { timeout: 5000 }, async () => {
    const { before } = await toolRefresh(change, kind);
    assert.equal(state.playing, true, 'still playing');
    assert.deepEqual(sounding(), before.sounding, 'the same stem voices keep sounding');
    assert.equal(state.render, before.render, 'the render is kept');
    assert.equal(state.journalSeq, server.journal.length, 'the change counts as seen');
    playback.pause();
  });
}

// The musician's own Undo: the server takes the change back and Studio asks for it by its journal number.
async function ownStep(take, { had = null, seenFirst = false } = {}) {
  const before = await playing('live', had);
  const load = live.load;
  live.load = async () => true;
  try {
    take(server);
    const seq = server.journal.push({ seq: server.journal.length + 1, actor: 'user', kind: 'undo', target: '', at: new Date().toISOString() });
    // The journal watcher may have read the entry before the Undo was answered.
    if (seenFirst) state.journalSeq = seq;
    await song.loadSong(state.songId, { keepTag: true, inPlace: true, own: seq });
    await settle();
  } finally {
    live.load = load;
  }
  return before;
}

for (const [what, had, change, seenFirst] of [
  ['a send', (s) => { s.song.song.tracks.bass.sends = { hall: -9 }; }, (s) => { delete s.song.song.tracks.bass.sends; }],
  ['a send, also once the watcher has seen the entry', (s) => { s.song.song.tracks.bass.sends = { hall: -9 }; }, (s) => { delete s.song.song.tracks.bass.sends; }, true],
  ['a return', null, (s) => { s.song.song.returns = { hall: { chain: [{ fx: 'paw:trim', id: 't' }], gain_db: -3 } }; }],
  ['the master', null, (s) => { s.song.song.master = { ceiling_db: -1.5, gain_db: -2 }; }],
  ['a level lane', null, (s) => { s.song.song.tracks.bass.automation = { gain_db: [[0, -9], [4, -2]] }; }],
  ['a tool', null, (s) => { s.song.song.tracks.bass.fx = [trim({ gain_db: -6 })]; }],
]) {
  test('the musician\'s Undo goes into the song while it plays: ' + what, { timeout: 5000 }, async () => {
    const before = await ownStep(change, { had, seenFirst });
    assert.equal(state.playing, true, 'still playing');
    assert.deepEqual(sounding(), before.sounding, 'the same stem voices keep sounding');
    assert.equal(state.render, before.render, 'the render is kept');
    assert.equal(state.journalSeq, server.journal.length, 'the change counts as seen');
    playback.pause();
  });
}

test('an agent removing a track still reloads the song', { timeout: 5000 }, async () => {
  const { before } = await toolRefresh((s) => { delete s.song.song.tracks.bass; }, 'undo');
  assert.equal(state.playing, true);
  assert.notEqual(state.render, before.render);
});

test('a first tool change, which also moves the song to the newer file format, applies while Live plays', { timeout: 5000 }, async () => {
  const { before } = await toolRefresh((s) => { s.song.song.tracks.bass.fx = [trim({ gain_db: -6 })]; s.song.song.schema_version = 2; }, 'tools_edit');
  assert.equal(state.playing, true, 'still playing');
  assert.equal(state.render, before.render, 'the render is kept');
  assert.equal(state.song.song.schema_version, 2);
  playback.pause();
});

test('the musician\'s Undo that takes a track away loads the song again', { timeout: 5000 }, async () => {
  const before = await ownStep((s) => { delete s.song.song.tracks.bass; });
  assert.notEqual(state.render, before.render);
  assert.equal(state.song.song.tracks.bass, undefined);
});

test('a change to the printed part of a chain still reloads, also from the tool action', { timeout: 5000 }, async () => {
  const { before } = await toolRefresh((s) => { s.song.song.tracks.bass.fx = [{ fx: 'Reverb' }, trim()]; }, 'tools_edit');
  assert.equal(state.playing, true);
  assert.notEqual(state.render, before.render);
});

test('a held tool knob makes the agent change wait, and it lands after the release', { timeout: 5000 }, async () => {
  await playing();
  const load = live.load;
  live.load = async () => true;
  try {
    windowEvent('pointerdown', { button: 0, pointerId: 7, target: { closest: (selector) => (selector === '[data-tool-control]' ? {} : null) } });
    agentEdit((s) => { s.song.song.tracks.bass.fx = [trim({ gain_db: -6 })]; }, 'tools_edit', 'bass');
    await agentReload();
    await settle();
    assert.equal(state.song.song.tracks.bass.fx, undefined, 'nothing is applied while the knob is held');
    assert.ok(state.journalSeq < server.journal.length, 'the change stays unseen');
    windowEvent('pointerup', { pointerId: 7 });
    await agentReload();
    await settle();
    assert.equal(state.song.song.tracks.bass.fx[0].params.gain_db, -6);
  } finally {
    live.load = load;
  }
  playback.pause();
});

// The page's journal position must never be newer than the song it loaded. A second write landing
// between the journal read and the song read stays unseen; the watcher catches it up afterwards
// without disturbing a pending note edit, the transport, zoom or the roll's place.
test('a write between the journal position and the song read is never counted as seen; the catch-up keeps pending edits, playback, zoom and place', { timeout: 5000 }, async (t) => {
  await playing();
  playback.pause();
  let fired = false;
  const gain = -6;
  afterAnswer = (url) => {
    if (fired || !/^\/api\/(song|journal)(\?|$)/.test(url)) return;
    fired = true;
    agentEdit((s) => { s.song.song.tracks.bass.gain_db = gain; s.raw.tracks.bass.gain_db = gain; });
  };
  try {
    await song.loadSong(state.songId, { keepTag: true });
    await settle();
  } finally {
    afterAnswer = null;
  }
  assert.equal(fired, true, 'the second write landed between the journal position and the song read');
  assert.equal(server.journal.length, 2);
  assert.equal(state.song.song.tracks.bass.gain_db, gain, 'the song read after the journal position contains the write');
  assert.equal(state.journalSeq < server.journal.length || state.song.song.tracks.bass.gain_db === gain, true, 'the page never counts an entry as seen while showing the older song');

  state.selected = 'bass';
  state.midiTrack = 'drums';
  state.midi = server.midi.drums;
  roll.setData(server.midi.drums.to_json.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity, ch: n.channel, track: 0 })));
  roll.zoom = 3;
  roll.scroll = 8;
  state.mode = 'live';
  state.liveOk = true;
  ctxNow.t = 10;
  await playback.playFrom(2);
  await settle();
  assert.equal(state.playing, true);
  ctxNow.t = 11;
  const before = { render: state.render, sounding: sounding(), at: live.time() };

  const turns = async () => { for (let i = 0; i < 80; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const savedLoad = hooks.loadSong;
  const savedReview = hooks.refreshOpenReview;
  hooks.loadSong = song.loadSong;
  delete hooks.refreshOpenReview;
  const draft = [note(0, 36), note(1, 50)];
  roll.notes = draft.map((n) => ({ ...n }));
  midiMod.__setPending(Promise.resolve(true));
  const sets = roll.sets;
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const watcher = await import(pathToFileURL(join(clientDir, 'journal.js')).href + '?watch=between');
    watcher.watchAgent();
    t.mock.timers.tick(3000);
    await turns();
    assert.equal(state.journalSeq, 1, 'the second entry stays unseen while the pending edit holds the catch-up');
    assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 50], 'the pending edit stays');
    assert.equal(state.playing, true, 'the transport stays');
    assert.deepEqual([roll.zoom, roll.scroll], [3, 8], 'the roll view stays');
    assert.equal(roll.sets, sets, 'nothing reloaded under the pending edit');
    server.midi.drums = midiData('drums', draft);
    server.journal.push({ seq: server.journal.length + 1, actor: 'user', kind: 'midi_edit', target: 'drums', at: new Date().toISOString() });
    midiMod.__setPending(null);
    t.mock.timers.tick(3000);
    await turns();
    assert.equal(state.journalSeq, server.journal.length, 'the catch-up sees every entry once the pending edit is saved');
    assert.deepEqual(roll.getNotes().map((n) => n.pitch), [36, 50], 'the saved pending edit stays in the roll');
    assert.equal(state.song.song.tracks.bass.gain_db, gain);
    assert.equal(state.mix.get('bass').gain_db, gain);
    assert.equal(state.playing, true, 'still playing');
    assert.equal(state.render, before.render, 'the render is kept');
    assert.deepEqual(sounding(), before.sounding, 'the same voices keep sounding');
    assert.equal(live.time(), before.at, 'the clock runs on from the same place');
    assert.deepEqual([roll.zoom, roll.scroll], [3, 8], 'the zoom and place stay');
    assert.equal(state.selected, 'bass', 'the track pick stays');
    assert.equal(state.journalSeq, server.journal.length, 'the same change is not read again forever');
  } finally {
    midiMod.__setPending(null);
    if (savedReview === undefined) delete hooks.refreshOpenReview;
    else hooks.refreshOpenReview = savedReview;
    if (savedLoad === undefined) delete hooks.loadSong;
    else hooks.loadSong = savedLoad;
    t.mock.timers.reset();
    playback.pause();
  }
});
