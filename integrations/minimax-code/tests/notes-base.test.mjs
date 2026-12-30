// Note saves name the file they were edited from, follow a combined save, and keep a refused draft.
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
let journalEntries = [];
let disk = { file_sha: 'a'.repeat(64), notes: [] };
let nextReply = null;
let reviewReply = null;
const toFile = (n) => ({ start_beat: n.beat, dur_beat: n.dur, pitch: n.pitch, velocity: n.vel, channel: n.ch, track: n.track });
globalThis.fetch = async (url, init) => {
  const path = String(url).split('?')[0];
  const body = init && init.body ? JSON.parse(init.body) : null;
  calls.push({ path, url: String(url), method: (init && init.method) || 'GET', body });
  const reply = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });
  if (path === '/api/midi' && !body) {
    return reply({ track: 'keys', locked: false, file_sha: disk.file_sha, to_json: { notes: disk.notes.map(toFile), cc: disk.cc || [], wheel: [], ticks_per_beat: 960 }, inspect: { note_count: disk.notes.length, total_beats: 32 }, validate: { valid: true, instrument: 'pluck', errors: [] } });
  }
  if (path === '/api/midi') {
    const answer = nextReply ? nextReply(body) : { merged: false, file_sha: 'b'.repeat(64), draft_sha: 'b'.repeat(64) };
    nextReply = null;
    if (answer.status) return reply({ error: { code: answer.code, message: answer.message } }, answer.status);
    if (!answer.merged) disk = { file_sha: answer.file_sha, notes: body.notes };
    return reply({ inspect: { note_count: body.notes.length, total_beats: 32 }, validate: { valid: true, instrument: 'pluck', errors: [] }, source: 'midi/keys.mid', written: true, ...answer });
  }
  if (path === '/api/midi/review') {
    return reply(reviewReply ? await reviewReply(body) : { file_sha: disk.file_sha, base_found: true, same: false, mine: body.notes, saved: disk.notes, conflicts: [], kept: { agent: [], yours: [] }, free_saved: [] });
  }
  if (path === '/api/journal') return reply({ entries: journalEntries });
  return reply({});
};

const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { hooks } = await import(pathToFileURL(join(clientDir, 'hooks.js')).href);
const midi = await import(pathToFileURL(join(clientDir, 'midi.js')).href);
const journal = await import(pathToFileURL(join(clientDir, 'journal.js')).href);
const { reviewLabel } = await import(pathToFileURL(join(clientDir, 'roll.js')).href);
const journalRefreshes = [];
hooks.startRender = async () => {};
hooks.refreshJournal = async (fromLoad) => { journalRefreshes.push(fromLoad); };
hooks.refreshReviewJournal = journal.refreshReviewJournal;
hooks.renderInspector = () => {};

const row = (beat, pitch) => ({ beat, dur: 3.9, pitch, vel: 100, ch: 0, track: 0 });
const eight = () => Array.from({ length: 8 }, (_, i) => row(i * 4, 69));
const saves = () => calls.filter((c) => c.path === '/api/midi' && c.method === 'POST');
const view = () => midi.roll.getNotes().map((n) => n.beat + ':' + n.pitch).join(' ');

async function open(notes, revision) {
  disk = { file_sha: revision, notes };
  state.songId = 'demo';
  state.song = { status: { name: 'Demo' }, song: { bpm: 120, bars: 8, time_signature: [4, 4], tracks: { keys: { kind: 'midi', source: 'midi/keys.mid' } } } };
  state.saveConflict = null;
  state.saveFailed = false;
  midi.cancelPendingSave();
  assert.equal(await midi.loadMidi('keys'), true);
}

function nudge(beat, pitch) {
  const notes = midi.roll.getNotes().map((n) => (n.beat === beat ? { ...n, pitch } : n));
  midi.roll.setData(notes, { editable: true });
  midi.scheduleSave();
}

test('a save names the file the roll loaded, and the next save the file it wrote', async () => {
  await open(eight(), '1'.repeat(64));
  nudge(16, 70);
  assert.equal(await midi.flushSave(), true);
  assert.equal(saves().at(-1).body.base, '1'.repeat(64));
  nudge(20, 70);
  assert.equal(await midi.flushSave(), true);
  assert.equal(saves().at(-1).body.base, 'b'.repeat(64));
});

test('a combined save shows the saved file in place and keeps a highlighted note that is still there', async () => {
  await open(eight(), '2'.repeat(64));
  nudge(16, 70);
  midi.roll.setZoom(2, 0, 0);
  const zoom = midi.roll.getZoom();
  midi.roll.selectAll();
  disk = { file_sha: '3'.repeat(64), notes: eight().map((n) => (n.beat === 4 ? { ...n, pitch: 71 } : n.beat === 16 ? { ...n, pitch: 70 } : n)) };
  nextReply = () => ({ merged: true, file_sha: '3'.repeat(64), draft_sha: '4'.repeat(64) });
  assert.equal(await midi.flushSave(), true);
  assert.equal(saves().at(-1).body.base, '2'.repeat(64));
  assert.equal(view(), '0:69 4:71 8:69 12:69 16:70 20:69 24:69 28:69');
  assert.equal(state.midi.file_sha, '3'.repeat(64));
  assert.equal(midi.roll.getZoom().zoom, zoom.zoom);
  assert.equal(midi.roll.getSelected().map((n) => n.beat + ':' + n.pitch).join(' '), '0:69 8:69 12:69 16:70 20:69 24:69 28:69', 'the note the agent changed is no longer highlighted');
  nudge(28, 60);
  assert.equal(await midi.flushSave(), true);
  assert.equal(saves().at(-1).body.base, '3'.repeat(64), 'the next save starts from the file now shown');
});

test('a combined save while the musician kept editing chains that edit from the notes it sent', async () => {
  await open(eight(), '5'.repeat(64));
  nudge(16, 70);
  nextReply = (body) => {
    nudge(20, 72);
    return { merged: true, file_sha: '6'.repeat(64), draft_sha: '7'.repeat(64) };
  };
  assert.equal(await midi.flushSave(), true);
  const sent = saves().slice(-2);
  assert.equal(sent[0].body.base, '5'.repeat(64));
  assert.equal(sent[1].body.base, '7'.repeat(64), 'the later edit names the draft the first save sent');
  assert.match(view(), /20:72/);
});

test('a refused save shows the agent note edit that caused it, and leaves other agent changes for the journal poll', async () => {
  storage.clear();
  state.journalSeq = 0;
  journalEntries = [
    { seq: 1, actor: 'user', kind: 'midi_edit', target: 'keys' },
    { seq: 2, actor: 'agent', kind: 'midi_edit', target: 'keys' },
  ];
  await conflict('j');
  assert.equal(state.journalSeq, 2, 'the agent note edit on this track is the one the review read; the journal poll has nothing left to reload');
  assert.equal(state.journal.length, 2);
  storage.clear();
  state.journalSeq = 0;
  journalEntries = [
    { seq: 1, actor: 'agent', kind: 'midi_edit', target: 'keys' },
    { seq: 2, actor: 'agent', kind: 'song_set', target: '' },
  ];
  await conflict('j');
  assert.equal(state.journalSeq, 1, 'a non-note agent change in the same window stays unseen for the journal poll');
  journalEntries = [];
  storage.clear();
  await open(eight(), 'z'.repeat(64));
});

test('an agent change on another track, or a whole-song undo, keeps the usual reload', async () => {
  storage.clear();
  await conflict('p');
  let loads = 0;
  hooks.loadSong = async () => { loads += 1; return true; };
  hooks.refreshOpenReview = midi.refreshOpenReview;
  try {
    for (const entry of [
      { actor: 'agent', kind: 'midi_edit', target: 'bass', seq: 3 },
      { actor: 'agent', kind: 'abc_edit', target: 'bass', seq: 4 },
      { actor: 'agent', kind: 'midi_ops', target: 'bass', seq: 5 },
      { actor: 'agent', kind: 'undo', target: '', seq: 6 },
      { actor: 'agent', kind: 'redo', target: '', seq: 7 },
      { actor: 'agent', kind: 'snapshot_restore', target: '', seq: 8 },
    ]) {
      const before = loads;
      const taken = await journal.onAgentEntries('demo', [entry]);
      assert.equal(taken, false, JSON.stringify(entry));
      assert.equal(loads, before + 1, JSON.stringify(entry) + ' reloads the song');
    }
  } finally {
    delete hooks.loadSong;
    delete hooks.refreshOpenReview;
    storage.clear();
    await open(eight(), 'z'.repeat(64));
  }
});

test('a review refresh that fails still reloads the song instead of dropping the agent change', async () => {
  storage.clear();
  await conflict('q');
  let loads = 0;
  hooks.loadSong = async () => { loads += 1; return true; };
  hooks.refreshOpenReview = async () => { throw new Error('unknown_track'); };
  try {
    const taken = await journal.onAgentEntries('demo', [{ actor: 'agent', kind: 'midi_edit', target: 'keys', seq: 4 }]);
    assert.equal(taken, false);
    assert.equal(loads, 1, 'the fallback reload ran');
  } finally {
    delete hooks.loadSong;
    delete hooks.refreshOpenReview;
    storage.clear();
    await open(eight(), 'z'.repeat(64));
  }
});

test('an agent note edit during a review is recomputed in place; the journal poll does not reload the song', async () => {
  storage.clear();
  await conflict('k');
  let loads = 0;
  hooks.loadSong = async () => { loads += 1; return true; };
  hooks.refreshOpenReview = midi.refreshOpenReview;
  try {
    disk = { file_sha: 'k2'.padEnd(64, '2'), notes: eight().map((n) => (n.beat === 4 ? { ...n, pitch: 71 } : n.beat === 24 ? { ...n, pitch: 74 } : n)) };
    const taken = await journal.onAgentEntries('demo', [{ actor: 'agent', kind: 'midi_edit', target: 'keys', seq: 3 }]);
    assert.equal(taken, true, 'the open review took the change itself');
    assert.equal(loads, 0, 'no full song reload');
    assert.equal(registry.get('midi-review').hidden, false, 'the review stays open');
    assert.equal(ghost(), '0:69 4:71 8:69 12:69 16:69 20:69 24:74 28:69', 'the dashed notes follow the newest saved file');
    assert.match(registry.get('midi-review-legend').textContent, /saved notes changed again/i);
  } finally {
    delete hooks.loadSong;
    delete hooks.refreshOpenReview;
    storage.clear();
    await open(eight(), 'z'.repeat(64));
  }
});

test('an agent change that is not a note edit still reloads the song, and an open review takes none of it', async () => {
  storage.clear();
  await conflict('m');
  let loads = 0;
  let seenOptions = null;
  hooks.loadSong = async (id, options) => { loads += 1; seenOptions = options; return true; };
  hooks.refreshOpenReview = midi.refreshOpenReview;
  try {
    const taken = await journal.onAgentEntries('demo', [{ actor: 'agent', kind: 'song_set', target: '', seq: 4 }]);
    assert.equal(taken, false);
    assert.equal(loads, 1);
    assert.deepEqual(seenOptions, { keepTag: true, inPlace: true });
  } finally {
    delete hooks.loadSong;
    delete hooks.refreshOpenReview;
    storage.clear();
    await open(eight(), 'z'.repeat(64));
  }
});

test('with no review open the review hook leaves the agent change to the usual reload', async () => {
  await open(eight(), 'n'.repeat(64));
  state.midiReview = null;
  assert.equal(await midi.refreshOpenReview([{ actor: 'agent', kind: 'midi_edit', target: 'keys', seq: 5 }]), false);
  storage.clear();
});

test('a refused save keeps the draft on screen and for review, and polling does not send it again', async () => {
  await open(eight(), '8'.repeat(64));
  nudge(4, 70);
  nextReply = () => ({ status: 409, code: 'midi_conflict', message: 'This edit and a newer saved change touch the same notes. Nothing was saved; review both versions.' });
  assert.equal(await midi.flushSave(), false, 'the refused save stops whatever waited for it: an Undo, a note operation, an agent flush');
  assert.equal(state.midiReview.trackId, 'keys');
  assert.match(registry.get('alert').textContent, /Not saved: .*same notes.*choose which to keep/);
  assert.equal(await midi.applyMidiOp('quantize', {}), null, 'a note operation waits for the choice');
  assert.equal(calls.filter((c) => c.path === '/api/midi/ops').length, 0);
  assert.equal(view(), '0:69 4:70 8:69 12:69 16:69 20:69 24:69 28:69');
  assert.equal(JSON.parse(storage.get('pawmusic-studio-midi-review')).find((r) => r.trackId === 'keys').notes.find((n) => n.beat === 4).pitch, 70);
  const sent = saves().length;
  assert.equal(await midi.flushSave(), true);
  assert.equal(await midi.loadMidi('keys'), true, 'a reload shows the draft again instead of replacing it');
  assert.equal(saves().length, sent, 'nothing is sent again until the musician chooses');
  assert.equal(view(), '0:69 4:70 8:69 12:69 16:69 20:69 24:69 28:69');
  nudge(8, 70);
  assert.equal(await midi.flushSave(), true);
  assert.equal(saves().length, sent, 'a further edit stays in the draft under review');
  await midi.keepSaved();
});

test('a combined save waits for a gesture in progress and then saves it on top of the notes it sent', async () => {
  await open(eight(), '9'.repeat(64));
  nudge(16, 70);
  const canvas = registry.get('roll');
  nextReply = () => {
    canvas.fire('pointerdown', { clientX: 300, clientY: 5, button: 0, pointerId: 1 });
    return { merged: true, file_sha: 'c'.repeat(64), draft_sha: 'd'.repeat(64) };
  };
  disk = { file_sha: 'c'.repeat(64), notes: eight().map((n) => (n.beat === 4 ? { ...n, pitch: 71 } : n.beat === 16 ? { ...n, pitch: 70 } : n)) };
  const flushed = midi.flushSave();
  await flushed;
  canvas.fire('pointerup', { clientX: 300, clientY: 5, button: 0, pointerId: 1 });
  assert.equal(midi.roll.getNotes().length, 9, 'the note drawn during the save is there');
  assert.equal(await midi.flushSave(), true);
  assert.equal(saves().at(-1).body.base, 'd'.repeat(64), 'the drawn note is saved on top of the notes the first save sent');
  assert.equal(saves().at(-1).body.notes.length, 9);
});

// ---- Review of a refused save: saved notes dashed over the solid draft ------------------------------

const REVIEW_KEY = 'pawmusic-studio-midi-review';
const ghost = () => (midi.roll.getGhost() || []).map((n) => n.beat + ':' + n.pitch).join(' ');
const reviews = () => JSON.parse(storage.get(REVIEW_KEY) || '[]');
const refuse = () => { nextReply = () => ({ status: 409, code: 'midi_conflict', message: 'This edit and a newer saved change touch the same notes. Nothing was saved; review both versions.' }); };

async function conflict(seed) {
  await open(eight(), seed + '0'.repeat(63));
  nudge(4, 70);
  disk = { file_sha: seed + '1'.repeat(63), notes: eight().map((n) => (n.beat === 4 ? { ...n, pitch: 71 } : n)) };
  refuse();
  await midi.flushSave();
}

test('a refused save opens a review: the draft stays solid, the saved notes are drawn dashed on the same roll, with both choices', async () => {
  storage.clear();
  await conflict('e');
  assert.equal(view(), '0:69 4:70 8:69 12:69 16:69 20:69 24:69 28:69', 'the draft is what the roll edits');
  assert.equal(ghost(), '0:69 4:71 8:69 12:69 16:69 20:69 24:69 28:69', 'the saved file, read again after the refusal');
  const box = registry.get('midi-review');
  assert.equal(box.hidden, false);
  assert.match(box.textContent, /dashed/i);
  assert.match(box.textContent, /filled: your edit, not saved/i);
  assert.equal(registry.get('keep-saved').disabled, false);
  assert.equal(registry.get('keep-mine').disabled, false);
  assert.equal(registry.get('retry-save').hidden, true, 'the choices replace Retry save');
  assert.match(registry.get('notes-summary').textContent, /your edit, not saved: 8 notes, A4 to Bb4 · saved: 8 notes, A4 to B4/, 'the summary names both versions, not the stale file');
  assert.deepEqual(reviews().map((r) => [r.songId, r.trackId, r.notes.find((n) => n.beat === 4).pitch]), [['demo', 'keys', 70]]);
  assert.equal(storage.has('pawmusic-studio-pending-save'), false, 'a refused draft is never replayed on its own');
});

test('during a review nothing blocks: saves flush, the track reloads into the same review, and edits stay in the draft without a save', async () => {
  storage.clear();
  await conflict('f');
  const sent = saves().length;
  assert.equal(await midi.flushSave(), true, 'a track switch, a song reload or Studio Undo can go ahead');
  disk = { file_sha: 'f2'.padEnd(64, '2'), notes: eight().map((n) => (n.beat === 4 ? { ...n, pitch: 71 } : n.beat === 28 ? { ...n, pitch: 60 } : n)) };
  assert.equal(await midi.loadMidi('keys'), true);
  assert.equal(view(), '0:69 4:70 8:69 12:69 16:69 20:69 24:69 28:69', 'the draft comes back after a reload');
  assert.equal(ghost(), '0:69 4:71 8:69 12:69 16:69 20:69 24:69 28:60', 'the dashed notes follow the file on disk');
  const canvas = registry.get('roll');
  canvas.fire('pointerdown', { clientX: 300, clientY: 5, button: 0, pointerId: 1 });
  canvas.fire('pointerup', { clientX: 300, clientY: 5, button: 0, pointerId: 1 });
  assert.equal(await midi.flushSave(), true);
  assert.equal(saves().length, sent, 'an edit during a review is kept, not sent');
  assert.equal(reviews()[0].notes.length, 9, 'the drawn note is in the kept draft');
  assert.equal(midi.roll.undo(), true);
  assert.equal(await midi.flushSave(), true);
  assert.equal(saves().length, sent, 'Undo in the roll changes the draft, it does not save or close the review');
  assert.equal(reviews()[0].notes.length, 8);
  assert.equal(reviews()[0].notes.find((n) => n.beat === 4).pitch, 70);
  assert.equal(registry.get('midi-review').hidden, false);
});

test('Keep saved reads the file again first: a third change is shown for review, then the saved notes replace the draft', async () => {
  storage.clear();
  await conflict('1');
  disk = { file_sha: '13'.padEnd(64, '3'), notes: eight().map((n) => (n.beat === 4 ? { ...n, pitch: 71 } : n.beat === 0 ? { ...n, pitch: 60 } : n)) };
  const sent = saves().length;
  await midi.keepSaved();
  assert.equal(registry.get('midi-review').hidden, false, 'the review stays open');
  assert.equal(ghost(), '0:60 4:71 8:69 12:69 16:69 20:69 24:69 28:69');
  assert.match(registry.get('alert').textContent, /changed again/i);
  assert.equal(view(), '0:69 4:70 8:69 12:69 16:69 20:69 24:69 28:69', 'the draft is untouched');
  await midi.keepSaved();
  assert.equal(registry.get('midi-review').hidden, true);
  assert.equal(view(), '0:60 4:71 8:69 12:69 16:69 20:69 24:69 28:69');
  assert.equal(midi.roll.getGhost(), null);
  assert.equal(state.midi.file_sha, '13'.padEnd(64, '3'));
  assert.deepEqual(reviews(), []);
  assert.equal(saves().length, sent, 'Keep saved writes nothing');
  nudge(12, 72);
  assert.equal(await midi.flushSave(), true);
  assert.equal(saves().at(-1).body.base, '13'.padEnd(64, '3'), 'editing goes on from the saved file');
});

test('Keep mine sends the solid notes with the saved controllers, only over the version shown; a refusal keeps the review', async () => {
  storage.clear();
  await conflict('2');
  disk.cc = [{ beat: 8, ch: 0, track: 0, control: 1, value: 20 }];
  await midi.loadMidi('keys');
  nextReply = () => ({ status: 409, code: 'midi_conflict', message: 'The saved notes changed again after you reviewed them. Nothing was saved; review the newer version.' });
  await midi.keepMine();
  let body = saves().at(-1).body;
  assert.equal(body.expect_file_sha, '2'.padEnd(64, '1'));
  assert.equal(body.base, '2'.padEnd(64, '0'), 'the version the draft was edited from, so the server keeps separate saved edits');
  assert.equal(body.choice, 'mine');
  assert.deepEqual(body.cc, [{ beat: 8, ch: 0, track: 0, control: 1, value: 20 }], 'the controllers of the saved file, not of the old view');
  assert.equal(body.notes.find((n) => n.beat === 4).pitch, 70);
  assert.equal(registry.get('midi-review').hidden, false);
  assert.equal(reviews().length, 1);
  nextReply = () => ({ merged: false, file_sha: '29'.padEnd(64, '9'), draft_sha: '29'.padEnd(64, '9') });
  await midi.keepMine();
  body = saves().at(-1).body;
  assert.equal(body.notes.find((n) => n.beat === 4).pitch, 70);
  assert.equal(registry.get('midi-review').hidden, true);
  assert.equal(midi.roll.getGhost(), null);
  assert.deepEqual(reviews(), []);
  assert.equal(view(), '0:69 4:70 8:69 12:69 16:69 20:69 24:69 28:69');
});

test('a review survives a reopen: the draft is never sent on its own, and comes back with the saved notes', async () => {
  storage.clear();
  await conflict('3');
  const kept = storage.get(REVIEW_KEY);
  midi.resetMidi();
  state.saveConflict = null;
  const sent = saves().length;
  assert.equal(await midi.replayStashedSave(), false);
  assert.equal(saves().length, sent, 'reopening sends nothing');
  disk = { file_sha: '3'.padEnd(64, '0'), notes: eight() };
  assert.equal(await midi.loadMidi('keys'), true);
  assert.equal(view(), '0:69 4:70 8:69 12:69 16:69 20:69 24:69 28:69');
  assert.equal(ghost(), '0:69 4:69 8:69 12:69 16:69 20:69 24:69 28:69', 'even when the newer change was undone meanwhile');
  assert.equal(registry.get('midi-review').hidden, false);
  assert.equal(storage.get(REVIEW_KEY), kept);
  assert.equal(saves().length, sent);
});

test('a review is kept in the tab when storage refuses it, and says so', async () => {
  storage.clear();
  const setItem = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  try {
    await conflict('4');
    assert.match(registry.get('alert').textContent, /only until this tab closes/);
    assert.equal(await midi.loadMidi('keys'), true);
    assert.equal(view(), '0:69 4:70 8:69 12:69 16:69 20:69 24:69 28:69', 'the draft comes back after a reload in the same tab');
    assert.equal(registry.get('midi-review').hidden, false);
    await midi.keepSaved();
    assert.equal(registry.get('midi-review').hidden, true);
  } finally {
    globalThis.localStorage.setItem = setItem;
  }
});

// ---- Only the conflicting notes are decided --------------------------------------------------------

const at = (list, edits) => list.map((n) => (n.beat in edits ? { ...n, pitch: edits[n.beat] } : n));
const SEEN = 'a0'.padEnd(64, '0');
const AGENT = 'a1'.padEnd(64, '1');
// The agent moved bar 1 to Bb4 (the clash) and bar 3 to C5; the musician moved bar 1 to Ab4 and bar 6 to B4.
const mixedReply = (body) => ({
  file_sha: disk.file_sha, base_found: true, same: false,
  mine: at(body.notes, { 8: 72 }), saved: at(body.notes, { 0: 70, 8: 72 }),
  conflicts: [{ mine: [row(0, 68)], saved: [row(0, 70)], removed: [row(0, 69)] }],
  kept: { agent: [row(8, 72)], yours: [row(20, 71)] },
  free_saved: [{ removed: [row(8, 69)], added: [row(8, 72)] }],
});

async function mixedConflict() {
  storage.clear();
  await open(eight(), SEEN);
  nudge(0, 68);
  nudge(20, 71);
  disk = { file_sha: AGENT, notes: at(eight(), { 0: 70, 8: 72 }) };
  reviewReply = mixedReply;
  refuse();
  assert.equal(await midi.flushSave(), false);
}

test('a review shows both sides\' separate edits in the solid notes and dashes only the conflicting saved notes', async () => {
  await mixedConflict();
  assert.equal(view(), '0:68 4:69 8:72 12:69 16:69 20:71 24:69 28:69', 'solid: what Keep my edit writes, with the agent\'s C5 and my B4');
  assert.equal(ghost(), '0:70 4:69 8:72 12:69 16:69 20:71 24:69 28:69', 'dashed: what Keep the agent\'s version writes, with my B4');
  const asked = calls.filter((c) => c.path === '/api/midi/review').at(-1).body;
  assert.equal(asked.base, SEEN, 'the review is computed from the exact version the draft was edited from');
  assert.equal(asked.notes.find((n) => n.beat === 8).pitch, 69);
  assert.equal(reviews()[0].base, SEEN);
  assert.equal(reviews()[0].notes.find((n) => n.beat === 8).pitch, 69, 'the agent\'s C5 is never kept as the musician\'s edit');
  const text = registry.get('midi-review').textContent;
  assert.match(text, /decides bar 1/);
  assert.match(text, /Kept either way: .*C5 in bar 3.*B4 in bar 6/);
  assert.equal(registry.get('keep-mine').textContent, 'Keep my bar 1');
  assert.match(registry.get('keep-saved').textContent, /bar 1$/);
});

test('an edit during the review stays the musician\'s; a reopen recomputes without promoting the agent\'s notes', async () => {
  await mixedConflict();
  const sent = saves().length;
  nudge(12, 60);
  assert.equal(await midi.flushSave(), true);
  const kept = reviews()[0].notes;
  assert.equal(kept.find((n) => n.beat === 12).pitch, 60);
  assert.equal(kept.find((n) => n.beat === 8).pitch, 69, 'the agent\'s C5 shown in the roll is not stored as mine');
  nudge(8, 74);
  assert.equal(reviews()[0].notes.find((n) => n.beat === 8).pitch, 74, 'changing the agent\'s separate note makes it the musician\'s edit');
  nudge(8, 72);
  assert.equal(reviews()[0].notes.find((n) => n.beat === 8).pitch, 69, 'putting it back leaves it the agent\'s again');
  const before = calls.filter((c) => c.path === '/api/midi/review').length;
  disk = { file_sha: 'a3'.padEnd(64, '3'), notes: at(eight(), { 0: 70, 8: 72, 24: 74 }) };
  assert.equal(await midi.loadMidi('keys'), true);
  assert.equal(calls.filter((c) => c.path === '/api/midi/review').length, before + 1, 'a reopen recomputes against the newest file');
  assert.equal(calls.filter((c) => c.path === '/api/midi/review').at(-1).body.notes.find((n) => n.beat === 8).pitch, 69);
  assert.equal(saves().length, sent, 'nothing is sent until the musician chooses');
});

test('Keep my edit and Keep the agent\'s version send the choice with the draft and its base, over the version shown', async () => {
  await mixedConflict();
  const result = at(eight(), { 0: 68, 8: 72, 20: 71 });
  nextReply = (body) => {
    disk = { file_sha: 'a4'.padEnd(64, '4'), notes: result };
    return { merged: true, written: true, file_sha: disk.file_sha, draft_sha: disk.file_sha };
  };
  await midi.keepMine();
  const body = saves().at(-1).body;
  assert.equal(body.choice, 'mine');
  assert.equal(body.base, SEEN);
  assert.equal(body.expect_file_sha, AGENT);
  assert.equal(body.notes.find((n) => n.beat === 8).pitch, 69, 'the draft, not the combined notes: the server combines');
  assert.equal(body.notes.find((n) => n.beat === 20).pitch, 71);
  assert.equal(registry.get('midi-review').hidden, true);
  assert.deepEqual(reviews(), []);
  assert.equal(view(), '0:68 4:69 8:72 12:69 16:69 20:71 24:69 28:69');
  await mixedConflict();
  nextReply = () => {
    disk = { file_sha: 'a5'.padEnd(64, '5'), notes: at(eight(), { 0: 70, 8: 72, 20: 71 }) };
    return { merged: true, written: true, file_sha: disk.file_sha, draft_sha: disk.file_sha };
  };
  await midi.keepSaved();
  assert.equal(saves().at(-1).body.choice, 'saved', 'the musician\'s B4 still has to be written');
  assert.equal(view(), '0:70 4:69 8:72 12:69 16:69 20:71 24:69 28:69');
  assert.equal(registry.get('midi-review').hidden, true);
});

test('a choice the server did not need to write closes the review and says nothing was written', async () => {
  await mixedConflict();
  nextReply = () => ({ merged: true, written: false, file_sha: AGENT, draft_sha: AGENT });
  await midi.keepMine();
  assert.equal(registry.get('midi-review').hidden, true);
  assert.match(registry.get('status').textContent, /nothing was written/i);
});

test('without the common base, both whole versions are shown with a warning, and the choice covers the whole part', async () => {
  storage.clear();
  await open(eight(), 'b0'.padEnd(64, '0'));
  nudge(8, 70);
  disk = { file_sha: 'b1'.padEnd(64, '1'), notes: at(eight(), { 0: 70 }) };
  reviewReply = (body) => ({ file_sha: disk.file_sha, base_found: false, same: false, mine: body.notes, saved: disk.notes, conflicts: [{ mine: body.notes, saved: disk.notes, removed: [] }], kept: { agent: [], yours: [] }, free_saved: [] });
  refuse();
  await midi.flushSave();
  assert.equal(view(), '0:69 4:69 8:70 12:69 16:69 20:69 24:69 28:69');
  assert.equal(ghost(), '0:70 4:69 8:69 12:69 16:69 20:69 24:69 28:69');
  const text = registry.get('midi-review').textContent;
  assert.match(text, /version you started from is not kept/i);
  assert.match(text, /separate changes may be lost/i);
  assert.equal(registry.get('keep-mine').textContent, 'Keep my whole part');
  assert.match(registry.get('keep-saved').textContent, /whole part$/);
  assert.equal(reviews().length, 1, 'both stay until the musician chooses');
});

test('when both results are the same, the review says so', async () => {
  await mixedConflict();
  reviewReply = (body) => ({ ...mixedReply(body), same: true, saved: at(body.notes, { 8: 72 }), conflicts: [{ mine: [], saved: [], removed: [row(0, 69)] }] });
  assert.equal(await midi.loadMidi('keys'), true);
  assert.match(registry.get('midi-review').textContent, /Both choices give the same notes/);
});

test('review labels name velocity and channel when they are what differs', () => {
  const a = { beat: 0, dur: 1, pitch: 69, vel: 60, ch: 0, track: 0 };
  assert.equal(reviewLabel(a, { ...a, pitch: 68, vel: 100 }, -1), 'A4 vel 60 saved');
  assert.equal(reviewLabel({ ...a, pitch: 68, vel: 100 }, a, 1), 'Ab4 vel 100 yours');
  assert.equal(reviewLabel({ ...a, vel: 100, ch: 1 }, { ...a, vel: 100, pitch: 68 }, -1), 'A4 ch 2 saved');
  assert.equal(reviewLabel({ ...a, vel: 100, pitch: 68 }, { ...a, vel: 100, ch: 1 }, 1), 'Ab4 ch 1 yours');
  assert.equal(reviewLabel({ ...a, pitch: 70 }, { ...a, pitch: 68 }, -1), 'Bb4 saved');
});

test('redrawing a note the saved version removed stores it once, not twice', async () => {
  storage.clear();
  await mixedConflict();
  const without = (list, beat) => list.filter((n) => n.beat !== beat);
  reviewReply = (body) => ({
    file_sha: disk.file_sha, base_found: true, same: false,
    mine: without(at(body.notes, { 8: 72 }), 4),
    saved: without(at(body.notes, { 0: 70, 8: 72 }), 4),
    conflicts: [{ mine: [row(0, 68)], saved: [row(0, 70)], removed: [row(0, 69)] }],
    kept: { agent: [row(8, 72)], yours: [row(20, 71)] },
    free_saved: [{ removed: [row(4, 69)], added: [] }],
  });
  assert.equal(await midi.loadMidi('keys'), true);
  assert.equal(view(), '0:68 8:72 12:69 16:69 20:71 24:69 28:69', 'the note the agent removed is gone from what Keep my edit writes');
  midi.roll.setData([...midi.roll.getNotes(), row(4, 69)], { editable: true });
  midi.scheduleSave();
  const stored = reviews()[0].notes.filter((n) => n.beat === 4);
  assert.equal(stored.length, 1, 'the redrawn note joins the musician draft once');
  assert.equal(midi.roll.getNotes().filter((n) => n.beat === 4).length, 1);
});

test('a saved change that arrives while the musician holds a drawn note is rolled in once the pointer lifts', async () => {
  storage.clear();
  await mixedConflict();
  const newer = at(eight(), { 0: 70, 8: 72, 24: 74 });
  disk = { file_sha: 'a3'.padEnd(64, '3'), notes: newer };
  reviewReply = (body) => ({
    file_sha: disk.file_sha, base_found: true, same: false,
    mine: at(body.notes, { 8: 72, 24: 74 }), saved: newer,
    conflicts: [{ mine: [row(0, 68)], saved: [row(0, 70)], removed: [row(0, 69)] }],
    kept: { agent: [row(8, 72), row(24, 74)], yours: [row(20, 71)] },
    free_saved: [{ removed: [], added: [row(8, 72)] }, { removed: [], added: [row(24, 74)] }],
  });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const canvas = registry.get('roll');
  canvas.fire('pointerdown', { clientX: 300, clientY: 5, button: 0, pointerId: 1 });
  midi.scheduleSave();
  await wait(520);
  assert.ok(!view().includes('24:74'), 'the roll waits while a drawn note is held');
  canvas.fire('pointerup', { clientX: 300, clientY: 5, button: 0, pointerId: 1 });
  midi.scheduleSave();
  await wait(520);
  assert.ok(view().includes('24:74'), 'the D5 is in the roll once the pointer lifts');
  assert.equal(reviews()[0].notes.filter((n) => n.beat === 24).map((n) => n.pitch).join(), '69', 'and the D5 is not stored as a musician edit');
});

test('an edit committed while a newer saved version waits to roll in keeps the base the roll shows out of the musician draft', async () => {
  storage.clear();
  const untouched = [4, 8, 12, 16, 24, 28];
  const replyFor = (p) => (body) => ({
    file_sha: disk.file_sha, base_found: true, same: false,
    mine: body.notes.map((n) => (untouched.includes(n.beat) ? { ...n, pitch: 69 + p } : n)),
    saved: eight().map((n) => ({ ...n, pitch: 69 + p })),
    conflicts: [0, 20].map((beat) => ({ mine: body.notes.filter((n) => n.beat === beat), saved: [row(beat, 69 + p)], removed: [row(beat, 69)] })),
    kept: { agent: untouched.map((beat) => row(beat, 69 + p)), yours: [] },
    free_saved: untouched.map((beat) => ({ removed: [row(beat, 69)], added: [row(beat, 69 + p)] })),
  });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await open(eight(), SEEN);
  nudge(0, 68);
  nudge(20, 70);
  disk = { file_sha: 'a6'.padEnd(64, '6'), notes: eight().map((n) => ({ ...n, pitch: n.pitch + 2 })) };
  reviewReply = replyFor(2);
  refuse();
  assert.equal(await midi.flushSave(), false);
  assert.equal(view(), '0:68 4:71 8:71 12:71 16:71 20:70 24:71 28:71', 'the roll shows the +2 saved notes as separate edits');
  const held = reviews()[0].notes.map((n) => n.beat + ':' + n.pitch).sort();
  disk = { file_sha: 'a7'.padEnd(64, '7'), notes: eight().map((n) => ({ ...n, pitch: n.pitch + 4 })) };
  reviewReply = replyFor(4);
  const canvas = registry.get('roll');
  canvas.fire('pointerdown', { clientX: 300, clientY: 5, button: 0, pointerId: 1 });
  assert.equal(await midi.refreshOpenReview([{ actor: 'agent', kind: 'midi_edit', target: 'keys', seq: 6 }]), true);
  assert.equal(midi.roll.getNotes().find((n) => n.beat === 4).pitch, 71, 'the newer +4 notes wait while the pointer is held');
  canvas.fire('pointerup', { clientX: 300, clientY: 5, button: 0, pointerId: 1 });
  midi.scheduleSave();
  const stored = reviews()[0].notes;
  assert.equal(stored.length, held.length + 1, 'the stored draft adds only the note the musician drew');
  assert.equal(stored.find((n) => n.beat === 4).pitch, 69, 'an untouched note stays at the base the roll was built from, not the older saved +2');
  assert.equal(stored.find((n) => n.beat === 0).pitch, 68);
  assert.equal(stored.find((n) => n.beat === 20).pitch, 70);
  await wait(520);
  assert.equal(midi.roll.getNotes().find((n) => n.beat === 4).pitch, 73, 'the newer +4 saved notes roll in after release');
  assert.equal(reviews()[0].notes.find((n) => n.beat === 4).pitch, 69, 'the stored draft still holds the base note, not the saved versions');
  nextReply = () => ({ merged: true, written: true, file_sha: 'a8'.padEnd(64, '8'), draft_sha: 'a8'.padEnd(64, '8') });
  await midi.keepMine();
  const sent = saves().at(-1).body.notes;
  assert.equal(sent.find((n) => n.beat === 4).pitch, 69, 'Keep my edit sends the base note, so the server keeps the newer saved 73');
  assert.equal(sent.find((n) => n.beat === 0).pitch, 68);
  assert.equal(sent.find((n) => n.beat === 20).pitch, 70);
});

test('a review result answered after a held gesture commits does not replace the newer draft or drop its selection', async () => {
  storage.clear();
  await mixedConflict();
  const canvas = registry.get('roll');
  let releaseFirst; const first = new Promise((resolve) => { releaseFirst = resolve; });
  let started; const startedPromise = new Promise((resolve) => { started = resolve; });
  let pending = true;
  reviewReply = async (body) => {
    const mine = at(body.notes, { 8: 72, 24: 74 });
    const saved = at(eight(), { 0: 70, 8: 72, 24: 74 });
    const result = {
      file_sha: disk.file_sha, base_found: true, same: false, mine, saved,
      conflicts: [{ mine: [row(0, 68)], saved: [row(0, 70)], removed: [row(0, 69)] }],
      kept: { agent: [row(8, 72), row(24, 74)], yours: [] },
      free_saved: [{ removed: [row(8, 69)], added: [row(8, 72)] }, { removed: [row(24, 69)], added: [row(24, 74)] }],
    };
    if (pending) { pending = false; started(); await first; }
    return result;
  };
  disk = { file_sha: 'a9'.padEnd(64, '9'), notes: at(eight(), { 0: 70, 8: 72, 24: 74 }) };
  canvas.fire('pointerdown', { clientX: 300, clientY: 5, button: 0, pointerId: 1 });
  const refreshing = midi.refreshOpenReview([{ actor: 'agent', kind: 'midi_edit', target: 'keys', seq: 6 }]);
  await startedPromise;
  canvas.fire('pointerup', { clientX: 300, clientY: 5, button: 0, pointerId: 1 });
  const drawn = midi.roll.getSelected();
  assert.equal(drawn.length, 1, 'the newly drawn note is selected');
  assert.equal(midi.roll.getNotes().length, 9, 'the drawn note is in the roll before the stale review answer lands');
  releaseFirst();
  assert.equal(await refreshing, true);
  assert.equal(midi.roll.getNotes().length, 9, 'the review answered for the older draft does not remove the note drawn during the hold');
  assert.equal(midi.roll.getNotes().some((n) => n.beat === 24 && n.pitch === 74), true, 'the newer saved note still rolls in');
  assert.deepEqual(midi.roll.getSelected().map((n) => n.beat + ':' + n.pitch), drawn.map((n) => n.beat + ':' + n.pitch), 'the newly drawn note stays selected after the roll-in');
  const stored = reviews()[0].notes;
  assert.equal(stored.some((n) => n.beat === drawn[0].beat && n.pitch === drawn[0].pitch), true, 'the draft keeps the drawn note');
});

test('replaceNotes keeps a selected note when a saved round trip moves its duration by one ULP, and drops changed notes', async () => {
  await open(eight(), 'c'.repeat(64));
  const same = { beat: 4, dur: 0.9197916666666668, pitch: 74, vel: 96, ch: 0, track: 0 };
  const changed = { beat: 8, dur: 0.9197916666666668, pitch: 72, vel: 96, ch: 0, track: 0 };
  midi.roll.setData([same, changed], { editable: true });
  midi.roll.selectAll();
  midi.roll.replaceNotes([{ ...same, dur: 0.9197916666666667 }, { ...changed, pitch: 73 }]);
  assert.deepEqual(midi.roll.getSelected().map((n) => n.beat + ':' + n.pitch), ['4:74'], 'the same note stays selected across the rounding, and the changed one is not selected');
});
