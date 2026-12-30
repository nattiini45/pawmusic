// Late responses must not attach the previous song's data, and the note undo
// history must be bounded without losing a song's history silently.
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
  body: makeElement('body'),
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


const waiting = new Map();
globalThis.fetch = (url) => {
  const path = String(url).split('?')[0];
  if (waiting.has(path)) {
    return new Promise((resolve) => {
      waiting.get(path).push(() => resolve({ ok: true, status: 200, json: async () => ({ recipe: { track: 'drums', role: 'generate', prompt: 'song A' }, report: { loudness: -14 } }) }));
    });
  }
  const data = path === '/api/take' ? { recipe: { track: 'drums', role: 'generate', prompt: 'song A' } } : path === '/api/analyze' ? { loudness: -14 } : {};
  return Promise.resolve({ ok: true, status: 200, json: async () => data });
};
const defer = (path) => { waiting.set(path, []); };
const release = (path) => {
  const list = waiting.get(path) || [];
  waiting.delete(path);
  for (const resolve of list) resolve();
};

const { state, takesLoading } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { hooks } = await import(pathToFileURL(join(clientDir, 'hooks.js')).href);
const { createRoll } = await import(pathToFileURL(join(clientDir, 'roll.js')).href);
const engine = await import(pathToFileURL(join(clientDir, 'engine.js')).href);
const tracks = await import(pathToFileURL(join(clientDir, 'tracks.js')).href);
void hooks;

test('the note undo history is bounded and says how many steps were dropped', () => {
  const host = makeElement('div');
  const canvas = makeElement('canvas');
  const velocity = makeElement('canvas');
  host.appendChild(canvas);
  host.appendChild(velocity);
  const roll = createRoll({ canvas, velocityCanvas: velocity, onCommit: () => {}, onSelect: () => {} });
  roll.setData([{ beat: 0, dur: 0.5, pitch: 60, vel: 90, ch: 0, track: 0 }], { editable: true, totalBeats: 64 });
  roll.selectAll();
  assert.equal(roll.copySelection(), 1);
  for (let step = 0; step < 120; step += 1) assert.equal(roll.paste(), 1);

  const info = roll.history();
  assert.equal(info.maxSteps, 100);
  assert.equal(info.steps, 100, 'the history is capped at the declared number of steps');
  assert.equal(info.dropped, 20, 'every dropped step is counted instead of vanishing silently');
  assert.ok(info.bytes <= info.maxBytes);
  assert.equal(roll.undo(), true, 'the kept history still undoes');
});

test('a take that lands after a song switch is dropped', async () => {
  state.songId = 'songA';
  state.takes = {};
  takesLoading.clear();
  defer('/api/take');
  const loading = tracks.loadTake('drums');
  await Promise.resolve();

  // What song.js loadSong() does when the user picks another song.
  state.songId = 'songB';
  state.takes = {};
  takesLoading.clear();
  release('/api/take');
  await loading;

  assert.equal(state.takes.drums, undefined, "song A's recipe is not offered for song B");
  assert.equal(takesLoading.has('drums'), false);
});

test('a take for the current song is still stored', async () => {
  state.songId = 'songB';
  state.takes = {};
  takesLoading.clear();
  await tracks.loadTake('drums');
  assert.equal(state.takes.drums.prompt, 'song A');
});

test('a sound report that lands after a render switch is dropped', async () => {
  state.songId = 'songA';
  state.tag = 'studio';
  state.pane = 'engine';
  state.report = null;
  state.render = { tag: 'studio', files: [{ kind: 'master', name: 'master', exists: true }], receipt: { seconds: 18 } };
  defer('/api/analyze');
  const loading = engine.loadReport();
  await Promise.resolve();

  // What song.js loadRender() does when another render is selected.
  state.tag = 'other';
  state.report = null;
  release('/api/analyze');
  await loading;

  assert.equal(state.report, null, "the previous render's report is not attached to the new one");
});

test('a sound report for the current render is still stored', async () => {
  state.songId = 'songA';
  state.tag = 'studio';
  state.pane = 'inspector';
  state.report = null;
  await engine.loadReport();
  assert.deepEqual(state.report, { loudness: -14 });
});
