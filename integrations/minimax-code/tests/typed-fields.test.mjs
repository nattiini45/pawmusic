// Export and Add return read their text field only when pressed and the song does not store it, so what
// was typed stays through any repaint of the Engine tab or the mixer's routing view, focused or not.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
// The roll is a canvas widget these two views never draw.
const midiStub = 'data:text/javascript,' + encodeURIComponent('export const roll = {}; export let pendingSave = null;'
  + ['flushSave', 'resetMidi', 'loadMidi', 'renderNotesInfo', 'reviewTracks'].map((name) => 'export function ' + name + '() {}').join(''));
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '/midi.js') return { url: midiStub, shortCircuit: true };
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: pathToFileURL(join(clientDir, specifier.slice(1))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const create = (tag) => {
  const node = {
    tagName: String(tag).toUpperCase(), nodeType: 1, className: '', textContent: '', value: '', hidden: false, disabled: false,
    style: {}, dataset: {}, attributes: {}, childNodes: [], listeners: {},
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    removeAttribute(name) { delete this.attributes[name]; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    append(...nodes) { this.childNodes.push(...nodes); },
    removeChild(child) { this.childNodes.splice(this.childNodes.indexOf(child), 1); },
    get firstChild() { return this.childNodes[0] || null; },
  };
  return node;
};
const roots = new Map();
globalThis.document = {
  activeElement: null,
  getElementById: (id) => { if (!roots.has(id)) roots.set(id, create('div')); return roots.get(id); },
  createElement: create,
  createTextNode: (text) => ({ nodeType: 3, textContent: String(text), childNodes: [] }),
  addEventListener() {}, removeEventListener() {}, querySelector: () => null, visibilityState: 'visible',
};
globalThis.window = { addEventListener() {}, removeEventListener() {} };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ presets: [] }) });

const { state } = await import(pathToFileURL(join(clientDir, 'state.js')).href);
const { renderEngine } = await import(pathToFileURL(join(clientDir, 'engine.js')).href);
const { renderRoutingView } = await import(pathToFileURL(join(clientDir, 'returns.js')).href);

const find = (node, label) => {
  if (node.attributes?.['aria-label'] === label) return node;
  for (const child of node.childNodes || []) {
    const found = find(child, label);
    if (found) return found;
  }
  return null;
};
const type = (field, value) => {
  field.value = value;
  for (const fn of field.listeners.input || []) fn({ target: field });
};
const open = (songId) => {
  state.songId = songId;
  state.song = { song: { tracks: {}, returns: {} }, status: { name: songId } };
};
const exportPath = () => { renderEngine(); return find(roots.get('pane-engine'), 'Export path'); };
const busName = () => find(renderRoutingView({}), 'New return bus name');

for (const [what, field, text] of [['export path', exportPath, 'mixes/final.dawproject'], ['new bus name', busName, 'plate_two']]) {
  test('the ' + what + ' stays through repaints, stays with its song and can be cleared', () => {
    open('one-' + what);
    const first = field();
    assert.equal(first.value, '');
    type(first, text);
    const next = field();
    assert.notEqual(next, first, 'the repaint made a new field');
    assert.equal(next.value, text);
    open('two-' + what);
    assert.equal(field().value, '', 'another song has its own field');
    open('one-' + what);
    const back = field();
    assert.equal(back.value, text);
    type(back, '');
    assert.equal(field().value, '');
  });
}
