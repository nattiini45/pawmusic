// The licence choice is made in Settings only: the page must not render or send it.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
const STUBS = {
  '/jobs.js': 'export const pollJobs = () => {}; export const cancelJob = () => {};',
  '/dialogs.js': 'export const askDialog = async () => true;',
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      if (STUBS[specifier]) return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[specifier]), shortCircuit: true };
      return { url: pathToFileURL(join(clientDir, specifier.slice(1))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

// ---- minimal DOM stub ------------------------------------------------------

class TextNode {
  constructor(text) {
    this.nodeType = 3;
    this.parentNode = null;
    this._text = String(text);
  }
  get textContent() { return this._text; }
  set textContent(value) { this._text = String(value); }
}

class Elem {
  constructor(tag) {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.style = {};
    this.listeners = new Map();
    this.parentNode = null;
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this._text = '';
  }
  get firstChild() { return this.children[0] || null; }
  append(...nodes) { for (const node of nodes) this.appendChild(node); }
  appendChild(node) {
    if (node === null || node === undefined) return node;
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) { this.children.splice(index, 1); node.parentNode = null; }
    return node;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') document._ids.set(String(value), this);
    if (name === 'class') this.className = String(value);
  }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) { this.children = []; this._text = String(value); }
}

const document = {
  _ids: new Map(),
  body: null,
  createElement(tag) { return new Elem(tag); },
  createTextNode(text) { return new TextNode(text); },
  getElementById(id) { return this._ids.get(String(id)) || null; },
  querySelector() { return null; },
  querySelectorAll() { return []; },
  addEventListener() {},
};
globalThis.document = document;
document.body = document.createElement('body');

function walk(node, out = []) {
  out.push(node);
  for (const child of node.children || []) walk(child, out);
  return out;
}

test('the page source builds no licence flags', async () => {
  for (const file of ['generate.js', 'tracks.js', 'state.js', 'actions.mjs']) {
    const source = await readFile(join(clientDir, file), 'utf8');
    for (const pattern of ['allowConditional', 'allowNoncommercial', 'Allow conditional licences', 'Allow non-commercial models']) {
      assert.equal(source.includes(pattern), false, file + ' still mentions ' + pattern);
    }
  }
});

test('the models panel renders no licence control', async () => {
  const box = document.createElement('div');
  box.setAttribute('id', 'models-box');
  document.body.appendChild(box);
  const { state } = await import('/state.js');
  state.models = {
    gpu: { name: 'cpu', total_gb: 0, free_gb: 0 },
    free_gb: 12,
    policy: 'commercial',
    policy_source: 'default',
    recommended: '',
    models: [{
      name: 'yue2-3b',
      title: 'YuE2 3B (GGUF)',
      family: 'YuE2',
      roles: ['generate'],
      license: 'CC BY-NC 4.0',
      commercial_ok: 'no',
      allowed: false,
      fits: true,
      ready: false,
      setup: 'manual',
      engine_ready: true,
      default_vram_gb: 8,
      need_gb: 5,
      summary: 'Full songs with vocals.',
    }],
  };
  const { renderModels } = await import('/generate.js');
  renderModels();
  const nodes = walk(box);
  const checkboxes = nodes.filter((node) => node.tagName === 'INPUT' && node.attributes.type === 'checkbox');
  assert.equal(checkboxes.length, 0, 'the models panel still renders licence checkboxes');
  const text = nodes.map((node) => node.textContent || '').join(' ');
  assert.equal(/Allow conditional|Allow non-commercial/i.test(text), false, text.slice(0, 200));
  assert.match(text, /saved licence setting/);
});
