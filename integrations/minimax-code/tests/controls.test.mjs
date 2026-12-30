import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const clientDir = existsSync(join(here, 'controls.js')) ? here : join(here, '..', 'miniapp', 'client');
const clientModule = (name) => pathToFileURL(join(clientDir, name)).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('/') && specifier.endsWith('.js')) return { url: clientModule(specifier.slice(1)), shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

// A small DOM: enough for h(), custom properties, events and pointer capture.
class Style {
  constructor() { this.props = new Map(); }
  setProperty(name, value) { this.props.set(name, String(value)); }
  getPropertyValue(name) { return this.props.get(name) || ''; }
}
class Text { constructor(text) { this.nodeType = 3; this.textContent = text; } }
class Element {
  constructor(tag) {
    this.nodeType = 1; this.tagName = tag.toUpperCase(); this.children = []; this.parentElement = null;
    this.attributes = new Map(); this.listeners = new Map(); this.style = new Style(); this.className = '';
    this._text = ''; this.disabled = false; this.focused = false; this.captured = null;
  }
  get classList() { return { contains: (name) => this.className.split(/\s+/).includes(name) }; }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(value) { this.children = []; this._text = String(value); }
  setAttribute(name, value) { this.attributes.set(name, value); if (name === 'value') this.value = value; else if (name === 'disabled') this.disabled = true; else this[name] = value; }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  append(...nodes) { for (const node of nodes) { if (node.parentElement) node.parentElement.children.splice(node.parentElement.children.indexOf(node), 1); node.parentElement = this; this.children.push(node); } }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    for (const fn of this.listeners.get(event.type) || []) fn(event);
    if (event.bubbles && this.parentElement) this.parentElement.dispatchEvent(event);
    return true;
  }
  focus() { this.focused = true; }
  setPointerCapture(id) { this.captured = id; }
}
globalThis.Event = class { constructor(type, init = {}) { this.type = type; this.bubbles = Boolean(init.bubbles); } };
globalThis.document = { createElement: (tag) => new Element(tag), createTextNode: (text) => new Text(text), getElementById: () => null };

const { state } = await import(clientModule('state.js'));
const controls = await import(clientModule('controls.js'));
const { h } = await import(clientModule('state.js'));

const panInput = (value = '0') => h('input', { type: 'range', min: '-1', max: '1', step: '0.05', value });
const pointer = (type, init) => Object.assign({ type, button: 0, pointerId: 7, shiftKey: false, preventDefault() {} }, init);
const events = (node) => { const seen = []; for (const type of ['input', 'change']) node.addEventListener(type, () => seen.push(type)); return seen; };

test('each track keeps its tone by position, and the palette repeats after eight tracks', () => {
  state.song = { song: { tracks: Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['t' + i, {}])) } };
  assert.deepEqual(['t0', 't1', 't7', 't8', 't9'].map(controls.trackTone), ['1', '2', '8', '1', '2']);
  assert.equal(controls.trackTone('missing'), '1');
  state.song = null;
});

test('pan and level readouts use DAW notation with a typographic minus', () => {
  assert.deepEqual([0, -0.25, 0.5, -1, 1, 0.001].map(controls.fmtPan), ['C', 'L25', 'R50', 'L100', 'R100', 'C']);
  assert.deepEqual([-3, 2, 0, -12.25].map(controls.fmtLevel), ['\u22123.0', '+2.0', '0.0', '\u221212.3']);
});

test('the printed scale places each mark by its dB position, draws unity heavier and labels the floor by its real value', () => {
  const scale = controls.faderScale(-48, 12);
  assert.equal(scale.getAttribute('aria-hidden'), 'true');
  const marks = scale.children.map((mark) => [mark.textContent, mark.className, mark.getAttribute('style')]);
  assert.deepEqual(marks.map((mark) => mark[0]), ['+12', '+6', '0', '\u22126', '\u221212', '\u221224', '\u221248']);
  assert.equal(marks.find((mark) => mark[0] === '0')[1], 'unity');
  assert.equal(marks.filter((mark) => mark[1] === 'unity').length, 1);
  assert.equal(marks[0][2], '--p: 1.0000');
  assert.equal(marks.find((mark) => mark[0] === '0')[2], '--p: 0.8000');
  assert.equal(marks.at(-1)[2], '--p: 0.0000');
  assert.deepEqual(controls.faderScale(-60, 6, [6, 0, -12]).children.map((mark) => mark.textContent), ['+6', '0', '\u221212']);
  const sends = controls.faderScale(-60, 12, [12, 0, -12, -24, -60], 'off').children;
  assert.deepEqual(sends.map((mark) => mark.textContent), ['+12', '0', '\u221212', '\u221224', 'off']);
  assert.equal(sends.find((mark) => mark.textContent === '\u221224').getAttribute('style'), '--p: 0.5000');
});

test('a rail publishes its value as a fill share and follows input', () => {
  const input = controls.rail(h('input', { type: 'range', min: '-48', max: '12', value: '0' }));
  assert.equal(input.style.getPropertyValue('--v'), '80.00%');
  input.value = '-48';
  input.dispatchEvent(new Event('input'));
  assert.equal(input.style.getPropertyValue('--v'), '0.00%');
});

test('the pan dial moves the native input by vertical drag, finer with Shift, and centres on double click', () => {
  const input = panInput('0');
  const dial = controls.panDial(input);
  const seen = events(input);
  assert.equal(dial.className, 'pan-dial');
  assert.equal(dial.style.getPropertyValue('--t'), '0.5000');
  dial.dispatchEvent(pointer('pointerdown', { clientY: 100 }));
  assert.equal(input.focused, true);
  assert.equal(dial.captured, 7);
  dial.dispatchEvent(pointer('pointermove', { clientY: 70 }));
  dial.dispatchEvent(pointer('pointerup', { clientY: 70 }));
  assert.equal(input.value, '0.4');
  assert.equal(dial.style.getPropertyValue('--t'), '0.7000');
  assert.deepEqual(seen.splice(0), ['input', 'change']);

  dial.dispatchEvent(pointer('pointerdown', { clientY: 100 }));
  dial.dispatchEvent(pointer('pointermove', { clientY: 130, shiftKey: true }));
  dial.dispatchEvent(pointer('pointerup', { clientY: 130 }));
  assert.equal(input.value, '0.3');

  dial.dispatchEvent(pointer('dblclick', {}));
  assert.equal(input.value, '0');
  assert.equal(dial.style.getPropertyValue('--t'), '0.5000');
  assert.deepEqual(seen.splice(0), ['input', 'change', 'input', 'change']);
});

test('the pan dial clamps at the ends, ignores a press without movement and does nothing while disabled', () => {
  const input = panInput('0.9');
  const dial = controls.panDial(input);
  const seen = events(input);
  dial.dispatchEvent(pointer('pointerdown', { clientY: 100 }));
  dial.dispatchEvent(pointer('pointermove', { clientY: -400 }));
  dial.dispatchEvent(pointer('pointerup', {}));
  assert.equal(input.value, '1');
  dial.dispatchEvent(pointer('pointerdown', { clientY: 100 }));
  dial.dispatchEvent(pointer('pointerup', {}));
  assert.deepEqual(seen.splice(0), ['input', 'change']);
  input.disabled = true;
  dial.dispatchEvent(pointer('pointerdown', { clientY: 100 }));
  dial.dispatchEvent(pointer('pointermove', { clientY: 0 }));
  dial.dispatchEvent(pointer('dblclick', {}));
  assert.equal(input.value, '1');
  assert.deepEqual(seen, []);
});

test('changing Shift during a pan drag keeps the value continuous and only changes the rate from there on', () => {
  const input = panInput('0');
  const dial = controls.panDial(input);
  dial.dispatchEvent(pointer('pointerdown', { clientY: 100 }));
  dial.dispatchEvent(pointer('pointermove', { clientY: 70 }));
  assert.equal(input.value, '0.4');
  dial.dispatchEvent(pointer('pointermove', { clientY: 69, shiftKey: true }));
  assert.equal(input.value, '0.4');
  dial.dispatchEvent(pointer('pointermove', { clientY: 39, shiftKey: true }));
  assert.equal(input.value, '0.5');
  dial.dispatchEvent(pointer('pointermove', { clientY: 24 }));
  assert.equal(input.value, '0.7');
  dial.dispatchEvent(pointer('pointerup', {}));
});

test('a group label in a menu may be set in capitals, but the options inside it keep their own case and spacing', () => {
  const css = readdirSync(clientDir).filter((f) => f.endsWith('.css')).map((f) => readFileSync(join(clientDir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')).join('\n');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selectors: m[1].split(',').map((s) => s.trim()), body: m[2] }));
  const groupCaps = rules.filter((r) => r.selectors.some((s) => /(^|\s)optgroup$/.test(s)) && /text-transform:\s*uppercase/.test(r.body));
  assert.ok(groupCaps.length, 'no capitalised group label to check');
  const reset = rules.filter((r) => r.selectors.some((s) => /optgroup\s*>?\s*option$/.test(s)));
  assert.ok(reset.some((r) => /text-transform:\s*none/.test(r.body)), 'options inherit the group label\'s capitals');
  if (groupCaps.some((r) => /letter-spacing/.test(r.body))) assert.ok(reset.some((r) => /letter-spacing:\s*normal/.test(r.body)), 'options inherit the group label\'s letter spacing');
});

test('in-page scrolling keeps clear of the sticky transport at whatever height it wraps to', () => {
  const observers = [];
  globalThis.ResizeObserver = class { constructor(fn) { this.fn = fn; this.seen = []; observers.push(this); } observe(node) { this.seen.push(node); } };
  try {
    const bar = h('section', { class: 'transport' });
    const root = h('html', {});
    controls.keepClearOf(bar, root);
    assert.deepEqual(observers[0].seen, [bar]);
    observers[0].fn([{ target: bar, borderBoxSize: [{ blockSize: 104 }] }]);
    assert.equal(root.style.getPropertyValue('--pm-transport-h'), '104px');
    observers[0].fn([{ target: bar, borderBoxSize: [{ blockSize: 143.4 }] }]);
    assert.equal(root.style.getPropertyValue('--pm-transport-h'), '144px');
  } finally {
    delete globalThis.ResizeObserver;
  }
  assert.equal(controls.keepClearOf(h('section', {}), h('html', {})), null);
  assert.equal(controls.keepClearOf(null), null);
});

test('a compact engine tag drops the redundant synth prefix from view but keeps the full label', () => {
  const tag = controls.engineTag({ type: 'synth', name: 'sub_bass' });
  assert.equal(tag.textContent, 'synth sub_bass');
  assert.equal(tag.getAttribute('title'), 'synth sub_bass');
  const [kind, name] = tag.children;
  assert.equal(kind.className, 'tag-kind');
  assert.equal(kind.textContent, 'synth ');
  assert.equal(name.textContent, 'sub_bass');
  for (const engine of [{ type: 'paw', name: 'Felt Piano' }, { type: 'vst3' }, null]) {
    const plain = controls.engineTag(engine);
    assert.equal(plain.children.length, 0);
    assert.equal(plain.textContent, plain.getAttribute('title'));
  }
  assert.equal(controls.engineTag({ type: 'paw', name: 'Felt Piano' }).textContent, 'paw Felt Piano');
});

test('an info key is a UI SDK popover: a named trigger button, and the note inside the popover content', () => {
  const note = h('p', { class: 'muted', text: 'Live meters are pre-fader.' });
  const root = controls.infoButton('About the meters', note);
  assert.equal(root.tagName, 'UI-POPOVER');
  const [trigger, content] = root.children;
  assert.equal(trigger.tagName, 'UI-POPOVER-TRIGGER');
  const key = trigger.children[0];
  assert.equal(key.tagName, 'BUTTON');
  assert.equal(key.getAttribute('type'), 'button');
  assert.equal(key.getAttribute('aria-label'), 'About the meters');
  assert.equal(content.tagName, 'UI-POPOVER-CONTENT');
  assert.equal(content.getAttribute('side'), 'bottom');
  assert.deepEqual(content.children, [note]);
});
