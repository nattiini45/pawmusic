// DOM-stub smoke test for the arrangement: every track's controls head its own lane, rendered or not,
// and a redraw keeps the same row (so focus and a drag in progress survive a mute, a solo or a resize).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const clientDir = existsSync(join(here, 'arrangement.js')) ? here : join(here, '..', 'miniapp', 'client');
const clientModule = (name) => pathToFileURL(join(clientDir, name)).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('/') && specifier.endsWith('.js')) return { url: clientModule(specifier.slice(1)), shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

// ---- DOM stub: compound selectors (tag, #id, .class, [attr], [attr="value"]) without combinators ----
const registry = new Map();
const parseSelector = (text) => {
  const part = { tag: null, id: null, classes: [], attrs: [] };
  const re = /([a-z]+)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/gi;
  let match;
  while ((match = re.exec(text))) {
    if (match[1]) part.tag = match[1].toUpperCase();
    else if (match[2]) part.id = match[2];
    else if (match[3]) part.classes.push(match[3]);
    else part.attrs.push([match[4], match[5]]);
  }
  return part;
};
class Text { constructor(text) { this.nodeType = 3; this.parentNode = null; this.textContent = text; } }
class Element {
  constructor(tag) {
    this.nodeType = 1; this.tagName = tag.toUpperCase(); this.childNodes = []; this.parentNode = null;
    this.attributes = new Map(); this.listeners = new Map(); this.className = ''; this._text = '';
    this.style = { props: new Map(), setProperty(k, v) { this.props.set(k, v); }, getPropertyValue(k) { return this.props.get(k) || ''; }, removeProperty(k) { this.props.delete(k); } };
    this.dataset = {}; this.hidden = false; this.disabled = false; this.value = ''; this.clientWidth = 0; this.clientHeight = 0;
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  get firstChild() { return this.childNodes[0] || null; }
  get classList() {
    const list = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c) => list().includes(c),
      add: (c) => { if (!list().includes(c)) this.className = [...list(), c].join(' '); },
      remove: (c) => { this.className = list().filter((x) => x !== c).join(' '); },
      toggle: (c, on) => { const want = on === undefined ? !list().includes(c) : Boolean(on); if (want) this.classList.add(c); else this.classList.remove(c); return want; },
    };
  }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === body; }
  get textContent() { return this.childNodes.length ? this.childNodes.map((n) => n.textContent).join('') : this._text; }
  set textContent(value) { for (const n of this.childNodes) n.parentNode = null; this.childNodes = []; this._text = String(value); }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'id') { this.id = String(value); registry.set(this.id, this); }
    else if (name === 'class') this.className = String(value);
    else if (name === 'value') this.value = String(value);
    else if (name === 'disabled') this.disabled = true;
    else if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(value);
  }
  getAttribute(name) { return name === 'class' ? this.className : this.attributes.has(name) ? this.attributes.get(name) : null; }
  appendChild(node) { if (node.parentNode) node.parentNode.removeChild(node); node.parentNode = this; this._text = ''; this.childNodes.push(node); return node; }
  append(...nodes) { for (const n of nodes) this.appendChild(typeof n === 'string' ? new Text(n) : n); }
  insertBefore(node, ref) { if (node.parentNode) node.parentNode.removeChild(node); node.parentNode = this; const i = this.childNodes.indexOf(ref); if (i < 0) this.childNodes.push(node); else this.childNodes.splice(i, 0, node); return node; }
  removeChild(node) { const i = this.childNodes.indexOf(node); if (i >= 0) this.childNodes.splice(i, 1); node.parentNode = null; return node; }
  replaceWith(node) { const parent = this.parentNode; if (!parent) return; const i = parent.childNodes.indexOf(this); if (node.parentNode) node.parentNode.removeChild(node); parent.childNodes[i] = node; node.parentNode = parent; this.parentNode = null; }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  removeEventListener() {}
  dispatchEvent() { return true; }
  matches(selector) {
    return selector.split(',').some((text) => {
      const p = parseSelector(text.trim());
      if (p.tag && p.tag !== this.tagName) return false;
      if (p.id && p.id !== this.id) return false;
      if (p.classes.some((c) => !this.classList.contains(c))) return false;
      return p.attrs.every(([k, v]) => (v === undefined ? this.attributes.has(k) : this.getAttribute(k) === v));
    });
  }
  querySelectorAll(selector) { const out = []; const walk = (n) => { for (const c of n.children) { if (c.matches(selector)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  focus() { document.activeElement = this; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; }
  getContext() { return new Proxy({}, { get: (t, k) => (k === 'measureText' ? () => ({ width: 8 }) : () => {}) }); }
}
const body = new Element('body');
const document = {
  body, activeElement: body, documentElement: new Element('html'),
  createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(String(text)),
  getElementById: (id) => registry.get(id) || null,
  querySelector: (s) => body.querySelector(s), querySelectorAll: (s) => body.querySelectorAll(s),
  addEventListener() {}, removeEventListener() {},
};
globalThis.document = document;
globalThis.window = { devicePixelRatio: 1, innerWidth: 1440, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
const make = (tag, id) => { const node = new Element(tag); node.setAttribute('id', id); body.appendChild(node); return node; };
for (const [tag, id] of [['div', 'timeline'], ['output', 'position'], ['input', 'loop'], ['div', 'meter'], ['canvas', 'roll'], ['canvas', 'velocity'], ['p', 'status'], ['audio', 'audio'], ['span', 'mode-note'], ['select', 'compare'], ['button', 'ab'], ['button', 'play'], ['button', 'stop']]) make(tag, id);

const { state } = await import(clientModule('state.js'));
const { renderTimeline } = await import(clientModule('arrangement.js'));
const { renderTracks, trackRow } = await import(clientModule('tracks.js'));

const track = (extra = {}) => ({ kind: 'midi', source: 'midi/x.mid', engine: { type: 'synth', name: 'pluck' }, gain_db: -6, pan: 0, mute: false, solo: false, locked: false, fx: [], sends: {}, automation: {}, ...extra });
function loadSong() {
  state.song = { status: { name: 'Demo', branch: 'main', commit: 'abc1234', bpm: 120, key: 'C', bars: 8 }, song: { name: 'Demo', bpm: 120, bars: 8, tracks: { drums: track(), bass: track({ solo: true }), keys: track() } } };
  state.mix = new Map(Object.entries(state.song.song.tracks).map(([id, t]) => [id, { gain_db: t.gain_db, pan: t.pan, mute: t.mute, solo: t.solo }]));
  // Only drums and bass are in the render; keys was added after it.
  state.render = { receipt: { seconds: 16 }, files: [] };
  state.raw = { tracks: { drums: { raw: 'drums.wav' }, bass: { raw: 'bass.wav' } } };
  state.peaks = new Map();
  state.selected = 'bass';
}
const lanes = () => registry.get('timeline').querySelectorAll('.lane').filter((lane) => (lane.getAttribute('data-key') || '').startsWith('track:'));
const head = (lane) => lane.children[0];

test('every track heads its own lane, including a track the render does not have yet', () => {
  loadSong();
  renderTimeline();
  const found = lanes();
  assert.deepEqual(found.map((lane) => lane.getAttribute('data-key')), ['track:drums', 'track:bass', 'track:keys']);
  for (const lane of found) {
    const id = lane.getAttribute('data-key').slice('track:'.length);
    assert.equal(head(lane), trackRow(id), id + ' lane is headed by its own control row');
    assert.ok(head(lane).querySelector('input[aria-label="' + id + ' gain in decibels"]'), id + ' gain fader is in its lane');
    assert.ok(head(lane).querySelector('button[aria-label="Mute ' + id + '"]'), id + ' mute key is in its lane');
  }
  const keysBody = found[2].children[1];
  assert.ok(keysBody.classList.contains('empty'), 'an unrendered track shows an empty lane');
  assert.equal(keysBody.querySelector('canvas'), null, 'an unrendered track draws no waveform');
  assert.match(keysBody.textContent, /Not in this render/);
});

test('a solo marks the other lanes silent and says so in their rows; the selected track lights its lane', () => {
  loadSong();
  renderTimeline();
  const [drums, bass, keys] = lanes();
  assert.ok(drums.classList.contains('silent'));
  assert.equal(head(drums).querySelector('.track-state').textContent, 'silent');
  assert.ok(!bass.classList.contains('silent'));
  assert.equal(head(bass).querySelector('.track-state').textContent, '');
  assert.ok(keys.classList.contains('silent'));
  assert.ok(bass.classList.contains('selected'));
  assert.equal(head(bass).querySelector('.track-name').getAttribute('aria-pressed'), 'true');
});

test('a redraw keeps each row and the focused control, and new rows take the old ones\' places', () => {
  loadSong();
  renderTimeline();
  const before = lanes().map(head);
  const mute = before[0].querySelector('button[aria-label="Mute drums"]');
  mute.focus();
  renderTimeline();
  assert.deepEqual(lanes().map(head), before, 'the same row nodes head the lanes after a redraw');
  assert.equal(document.activeElement, mute, 'focus stays on the control the user was on');
  renderTracks();
  const after = lanes().map(head);
  for (let i = 0; i < after.length; i += 1) assert.notEqual(after[i], before[i], 'renderTracks builds fresh rows');
  assert.deepEqual(after, ['drums', 'bass', 'keys'].map(trackRow), 'each fresh row stands where its track\'s old row stood');
  assert.equal(document.activeElement.getAttribute('aria-label'), 'Mute drums', 'focus moves to the same control in the fresh row');
});
