// The one-second ticker must update values in place: a control the user is
// touching keeps focus and an in-progress drag is not thrown away.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');

const midiStub = 'data:text/javascript,' + encodeURIComponent('export async function flushSave() { return true; } export const roll = { setPlayhead() {} };');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '/midi.js') return { url: midiStub, shortCircuit: true };
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: pathToFileURL(join(clientDir, specifier.slice(1))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

// ---- DOM stub ---------------------------------------------------------------

const registry = new Map();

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

globalThis.document = {
  body: makeElement('body'),
  documentElement: makeElement('html'),
  visibilityState: 'visible',
  activeElement: null,
  createElement: (tag) => makeElement(tag),
  createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
  getElementById: (id) => registry.get(id) || makeElement('div', id),
  addEventListener() {},
  removeEventListener() {},
  querySelector: () => null,
  querySelectorAll: () => [],
};
globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };

const walk = (node) => {
  const out = [];
  const visit = (current) => {
    out.push(current);
    for (const child of current.childNodes || []) if (child.nodeType === 1) visit(child);
  };
  visit(node);
  return out;
};


const REPLIES = {
  '/api/fx/schema': [],
  '/api/fx/presets': [],
  '/api/measure': { loudness: { lufs: -14 }, tracks: {}, master: {} },
  '/api/master/reference': { reference: null },
  '/api/master/candidates': { candidates: [] },
  '/api/master/ai': { exists: false, configured: false },
  '/api/journal': { entries: [] },
  '/api/jobs': { jobs: [], changed: [] },
  '/api/tags': { tags: [] },
};
globalThis.fetch = async (url) => {
  const path = String(url).split('?')[0];
  const data = Object.prototype.hasOwnProperty.call(REPLIES, path) ? REPLIES[path] : {};
  return { ok: true, status: 200, json: async () => data };
};

const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { hooks } = await import(pathToFileURL(join(clientDir, 'hooks.js')).href);
const master = await import(pathToFileURL(join(clientDir, 'master.js')).href);

state.songId = 'demo';
state.tag = 'studio';
state.pane = 'master';
state.journal = [];
state.jobs = [];
state.rendering = false;
state.renderingSong = '';
state.song = {
  status: { name: 'Demo', branch: 'main', commit: 'abc1234', bpm: 120, key: 'C', bars: 8 },
  song: {
    name: 'Demo',
    bpm: 120,
    bars: 8,
    time_signature: [4, 4],
    loop: { enabled: false },
    returns: {},
    master: { gain_db: 0, ceiling_db: -1, tail_pad_s: 2, sidechain: null, fx: [], normalize: false, reference: null },
    tracks: { keys: { kind: 'midi', source: 'midi/keys.mid', engine: { type: 'synth', name: 'pluck' }, gain_db: 0, pan: 0, mute: false, solo: false, sends: {}, fx: [] } },
  },
};
state.render = { tag: 'studio', files: [{ kind: 'master', name: 'master', exists: true }], receipt: { tag: 'studio', seconds: 18, frames: 864000, track_stats: { keys: {} }, master: { gain_db: 0, fx: [], normalize: false } } };
void hooks;

const sameNodes = (a, b) => a.length === b.length && a.every((node, index) => node === b[index]);

test('a render in flight never rebuilds the pane or drops the dragged control', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  master.mount();
  master.renderMaster();
  const pane = registry.get('pane-master');
  const gain = registry.get('master-gain');
  const before = walk(pane);
  document.activeElement = gain;
  gain.value = '-3';

  // A render starts and job events force ticks while the drag is held.
  state.rendering = true;
  state.renderingSong = 'demo';
  state.jobs = [{ id: 'job-1', kind: 'render_song', songId: 'demo', status: 'running' }];
  master.refreshMaster();
  t.mock.timers.tick(1000);
  master.refreshMaster();
  t.mock.timers.tick(1000);

  assert.ok(sameNodes(walk(pane), before), 'not one node of the pane was replaced');
  assert.equal(document.activeElement, gain, 'the dragged control keeps focus');
  assert.equal(gain.value, '-3', 'the in-progress drag keeps its value');

  // The pane is brought up to date once the render has finished.
  state.jobs = [];
  state.rendering = false;
  master.refreshMaster();
  assert.ok(!sameNodes(walk(pane), before), 'the pane is rebuilt after the render');
});

test('a tick keeps the control under the cursor, its focus and an in-progress drag', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  master.mount();
  master.renderMaster();

  const pane = registry.get('pane-master');
  const gain = registry.get('master-gain');
  assert.ok(pane && gain, 'the master pane and its gain control exist');

  // The user is dragging the gain slider: it has focus and a value mid-drag.
  document.activeElement = gain;
  gain.value = '-3';

  // A render starts, so the ticker signature changes and the tick does work.
  state.rendering = true;
  state.renderingSong = 'demo';
  state.jobs = [{ id: 'job-1', kind: 'render_song', songId: 'demo', status: 'running' }];
  t.mock.timers.tick(1000);

  assert.equal(registry.get('pane-master'), pane, 'the pane is not torn down');
  assert.ok(walk(pane).includes(gain), 'the control under the cursor is still in the pane');
  assert.equal(document.activeElement, gain, 'the control keeps focus');
  assert.equal(gain.value, '-3', 'the in-progress drag keeps its value');
});
