// Session undo/redo and version compare must not depend on the effects module.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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


const docListeners = new Map();
document.addEventListener = (type, fn) => {
  if (!docListeners.has(type)) docListeners.set(type, []);
  docListeners.get(type).push(fn);
};
const topbar = makeElement('div');
document.body.appendChild(topbar);
topbar.appendChild(makeElement('button', 'snapshot'));
topbar.appendChild(makeElement('button', 'session-undo'));
topbar.appendChild(makeElement('button', 'session-redo'));

globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

const { hooks } = await import(pathToFileURL(join(clientDir, 'hooks.js')).href);
const history = await import(pathToFileURL(join(clientDir, 'history.js')).href);

test('history mounts on its own, without the effects module', () => {
  history.mountHistory();
  assert.equal(typeof hooks.sessionUndo, 'function');
  assert.equal(typeof hooks.sessionRedo, 'function');
  assert.ok(registry.get('snapshot-open'), 'Compare versions is available');
  assert.ok((docListeners.get('keydown') || []).length > 0, 'the session shortcut is registered');
});

test('the effects module no longer mounts history', async () => {
  const source = await readFile(join(clientDir, 'fx.js'), 'utf8');
  assert.doesNotMatch(source, /mountHistory/);
});

test('studio mounts history before the lazily loaded panels', async () => {
  const source = await readFile(join(clientDir, 'studio.js'), 'utf8');
  const mount = source.indexOf('mountHistory()');
  const features = source.indexOf('mountFeatures(');
  assert.ok(mount >= 0, 'studio.js mounts history');
  assert.ok(features >= 0 && mount < features, 'history is mounted before the panel modules load');
});

test('a track picked while Undo loads stays picked', async () => {
  const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
  const tracks = { first: {}, second: {} };
  Object.assign(state, { songId: 'song', song: { song: { tracks } }, selected: 'first' });
  hooks.selectTrack = (id) => { state.selected = id; };
  hooks.loadSong = async () => { hooks.selectTrack('second'); };
  await hooks.sessionUndo();
  assert.equal(state.selected, 'second');
});
