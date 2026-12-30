// Note saves: a large payload must survive a page close, and a note edit must
// not start a full render.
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

// ---- DOM stub ---------------------------------------------------------------

const registry = new Map();
const body = makeElement('body');

function makeElement(tag, id) {
  const node = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    id: id || '',
    childNodes: [],
    parentNode: null,
    attributes: new Map(),
    listeners: new Map(),
    style: {},
    dataset: {},
    className: '',
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    open: false,
    type: '',
    tabIndex: 0,
    clientWidth: 320,
    clientHeight: 120,
    width: 0,
    height: 0,
    _text: '',
    get children() { return this.childNodes.filter((child) => child.nodeType === 1); },
    get firstChild() { return this.childNodes[0] || null; },
    get nextSibling() {
      if (!this.parentNode) return null;
      const index = this.parentNode.childNodes.indexOf(this);
      return index < 0 ? null : this.parentNode.childNodes[index + 1] || null;
    },
    get textContent() { return this.childNodes.length ? this.childNodes.map((child) => child.textContent).join('') : this._text; },
    set textContent(value) { this.childNodes = []; this._text = String(value); },
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === 'id') { this.id = String(value); registry.set(String(value), this); }
      else if (name === 'class') this.className = String(value);
    },
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; },
    removeAttribute(name) { this.attributes.delete(name); },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    },
    append(...nodes) {
      for (const raw of nodes) {
        if (raw === null || raw === undefined || raw === false) continue;
        this.appendChild(typeof raw === 'string' || typeof raw === 'number' ? { nodeType: 3, textContent: String(raw), parentNode: null } : raw);
      }
    },
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const index = ref ? this.childNodes.indexOf(ref) : -1;
      if (index < 0) this.childNodes.push(child);
      else this.childNodes.splice(index, 0, child);
      return child;
    },
    removeChild(child) {
      const index = this.childNodes.indexOf(child);
      if (index >= 0) this.childNodes.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    fire(type, event) {
      const ev = Object.assign({ type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }, event || {});
      for (const fn of (this.listeners.get(type) || []).slice()) fn(ev);
      return ev;
    },
    focus() {},
    click() { this.fire('click', {}); },
    getContext() {
      return new Proxy({}, { get: (target, key) => (key === 'measureText' ? () => ({ width: 8 }) : () => {}) });
    },
    getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 120, right: 320, bottom: 120 }; },
  };
  if (id) registry.set(id, node);
  return node;
}

const attach = (node) => { document.body.appendChild(node); return node; };

globalThis.document = {
  body,
  documentElement: makeElement('html'),
  visibilityState: 'visible',
  activeElement: null,
  createElement: (tag) => makeElement(tag),
  createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
  getElementById: (id) => registry.get(id) || attach(makeElement('div', id)),
  addEventListener() {},
  removeEventListener() {},
  querySelector: () => null,
  querySelectorAll: () => [],
};
globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });


const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
};
const sessionWrites = [];
globalThis.sessionStorage = {
  getItem: () => null,
  setItem: (key, value) => sessionWrites.push([key, String(value)]),
  removeItem: () => {},
};

const calls = [];
let savedNotes = [];
globalThis.fetch = async (url, init) => {
  const path = String(url).split('?')[0];
  const body = init && init.body ? init.body : null;
  calls.push({ path, method: (init && init.method) || 'GET', body, keepalive: init && init.keepalive });
  const reply = (data) => ({ ok: true, status: 200, json: async () => data });
  if (path === '/api/midi') {
    if (!body) {
      return reply({
        track: 'drums', locked: false,
        to_json: { notes: savedNotes, cc: [], wheel: [], ticks_per_beat: 480 },
        inspect: { note_count: savedNotes.length, total_beats: 64 },
        validate: { valid: true, instrument: 'pluck' },
      });
    }
    savedNotes = JSON.parse(body).notes.map((note) => ({
      start_beat: note.beat, dur_beat: note.dur, pitch: note.pitch,
      velocity: note.vel, channel: note.ch, track: note.track,
    }));
    return reply({ inspect: { note_count: 2000, total_beats: 64, pitch_min_name: 'C2', pitch_max_name: 'C6', max_polyphony: 4 }, validate: { valid: true, instrument: 'pluck', errors: [] }, source: 'midi/drums.mid' });
  }
  if (path === '/api/journal') return reply({ entries: [] });
  return reply({});
};

const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { hooks } = await import(pathToFileURL(join(clientDir, 'hooks.js')).href);
const midi = await import(pathToFileURL(join(clientDir, 'midi.js')).href);

let renders = 0;
hooks.startRender = async () => { renders += 1; };
hooks.refreshJournal = async () => {};
hooks.renderInspector = () => {};

state.songId = 'demo';
state.song = { status: { name: 'Demo' }, song: { bpm: 120, bars: 16, time_signature: [4, 4], tracks: { drums: { kind: 'midi', source: 'midi/drums.mid' } } } };
state.midiTrack = 'drums';
state.midi = {
  track: 'drums',
  locked: false,
  to_json: { notes: [], cc: [], wheel: [], ticks_per_beat: 480 },
  inspect: { note_count: 2000, total_beats: 64, pitch_min_name: 'C2', pitch_max_name: 'C6', max_polyphony: 4 },
  validate: { valid: true, instrument: 'pluck', errors: [] },
};

// A dense drum part: 2000 notes at the measured 62-80 bytes per note.
const notes = Array.from({ length: 2000 }, (unused, index) => ({ beat: index * 0.125, dur: 0.125, pitch: 36 + (index % 24), vel: 90 + (index % 30), ch: 0, track: 0 }));

test('a note edit saves without starting a full render', async () => {
  midi.roll.setData(notes, { editable: true, bpm: 120, beatsPerBar: 4, totalBeats: 64 });
  midi.scheduleSave();
  assert.equal(await midi.flushSave(), true);
  const saves = calls.filter((entry) => entry.path === '/api/midi');
  assert.equal(saves.length, 1, 'the notes are written once');
  assert.equal(renders, 0, 'a note edit starts no render');
  assert.equal(calls.filter((entry) => entry.path === '/api/render').length, 0);
  // The track has no engine set, so it plays the built-in synth and is heard live.
  assert.equal(registry.get('status').textContent, 'Notes saved. The Live mix plays them now as a preview; re-render to print them.');
  // A plug-in instrument is heard only after a render.
  state.song.song.tracks.drums.engine = { type: 'vst3', path: 'Drums.vst3' };
  try {
    midi.roll.setData(notes.slice(1), { editable: true, bpm: 120, beatsPerBar: 4, totalBeats: 64 });
    midi.scheduleSave();
    assert.equal(await midi.flushSave(), true);
    assert.equal(renders, 0, 'a note edit starts no render');
    assert.equal(registry.get('status').textContent, 'Notes saved. Re-render to hear the change.');
  } finally {
    delete state.song.song.tracks.drums.engine;
  }
});

test('a committed edit is kept in localStorage before any save runs', () => {
  midi.roll.setData(notes, { editable: true, bpm: 120, beatsPerBar: 4, totalBeats: 64 });
  midi.scheduleSave();
  const stashed = JSON.parse(storage.get('pawmusic-studio-pending-save'));
  assert.equal(stashed.notes.length, 2000, 'the payload is kept as soon as the edit is committed');
  assert.equal(sessionWrites.length, 0, 'sessionStorage is no longer used');
  midi.cancelPendingSave();
});

test('a payload too large to save on unload warns that it will be lost', () => {
  midi.roll.setData(notes, { editable: true, bpm: 120, beatsPerBar: 4, totalBeats: 64 });
  midi.scheduleSave();
  const alert = registry.get('alert');
  assert.equal(alert.hidden, false, 'the warning is visible');
  assert.match(alert.textContent, /lost if you close the window/);
  midi.cancelPendingSave();
});

test('the warning names only the losses that remain', () => {
  midi.roll.setData(notes.slice(0, 10), { editable: true, bpm: 120, beatsPerBar: 4, totalBeats: 64 });
  midi.scheduleSave();
  midi.cancelPendingSave();
  assert.equal(registry.get('alert').hidden, true, 'a small save warns about nothing');

  midi.roll.setData(notes, { editable: true, bpm: 120, beatsPerBar: 4, totalBeats: 64 });
  midi.scheduleSave();
  midi.cancelPendingSave();
  const alert = registry.get('alert');
  assert.equal(alert.hidden, false, 'a large save warns');
  assert.match(alert.textContent, /lost if you close the window/);
  for (const phrase of ['new session', 'port', 'private window', 'storage', 'second large edit', 'another song']) {
    assert.ok(alert.textContent.includes(phrase), 'the warning names ' + phrase);
  }
});

test('a small payload warns about nothing', () => {
  midi.roll.setData(notes.slice(0, 10), { editable: true, bpm: 120, beatsPerBar: 4, totalBeats: 64 });
  midi.scheduleSave();
  assert.equal(registry.get('alert').hidden, true);
  midi.cancelPendingSave();
});

test('opening another song dismisses the stash even when the original song opens later', async () => {
  midi.roll.setData(notes, { editable: true, bpm: 120, beatsPerBar: 4, totalBeats: 64 });
  midi.scheduleSave();
  midi.cancelPendingSave();
  const before = calls.length;
  state.songId = 'other-song';
  try {
    assert.equal(await midi.replayStashedSave(), false);
  } finally {
    state.songId = 'demo';
  }
  assert.equal(await midi.replayStashedSave(), false);
  assert.equal(calls.length, before);
  assert.equal(storage.has('pawmusic-studio-pending-save'), false);
});

test('a large note payload survives a page close and is sent by the next session', async () => {
  midi.roll.setData(notes, { editable: true, bpm: 120, beatsPerBar: 4, totalBeats: 64 });
  midi.scheduleSave();
  assert.equal(midi.stashPendingSave(), true, 'the pending save is kept for the next session');
  midi.cancelPendingSave();
  const stashed = JSON.parse(storage.get('pawmusic-studio-pending-save'));
  assert.equal(stashed.songId, 'demo');
  assert.equal(stashed.trackId, 'drums');
  assert.equal(stashed.notes.length, 2000);
  assert.equal(sessionWrites.length, 0, 'the payload is kept in localStorage, not sessionStorage');

  midi.roll.setData(notes.slice(0, 10), { editable: true, bpm: 120, beatsPerBar: 4, totalBeats: 64 });
  state.midi.inspect.note_count = 10;
  const isSave = (entry) => entry.path === '/api/midi' && entry.method === 'POST';
  const before = calls.filter(isSave).length;
  assert.equal(await midi.replayStashedSave(), true);
  const replays = calls.filter(isSave);
  assert.equal(replays.length, before + 1, 'the next session sends the kept payload');
  const body = JSON.parse(replays[replays.length - 1].body);
  assert.equal(body.notes.length, 2000);
  assert.equal(midi.roll.getNotes().length, 2000);
  assert.equal(state.midi.inspect.note_count, 2000);
  assert.match(registry.get('notes-summary').textContent, /2000 notes/);
  assert.match(registry.get('status').textContent, /Recovered unsaved notes/);
  assert.ok(replays[replays.length - 1].body.length > 60000, 'the payload is above the keepalive limit');
  assert.equal(storage.has('pawmusic-studio-pending-save'), false, 'a recovered save is not replayed twice');
});
