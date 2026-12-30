// DOM-stub smoke test for fx.js, history.js and the Inspector integration in tracks.js.
// No browser is involved: a minimal document stub and a stubbed fetch stand in for the studio.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// Works from miniapp/client/ as well as from integrations/minimax-code/tests/.
const clientDir = existsSync(join(here, 'fx.js')) ? here : join(here, '..', 'miniapp', 'client');
const clientModule = (name) => pathToFileURL(join(clientDir, name)).href;

// The client modules import each other with root-absolute URLs such as '/state.js'.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: clientModule(specifier.slice(1)), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

// ---- DOM stub ---------------------------------------------------------------

const registry = new Map();

class StubNode {
  constructor(nodeType, text) {
    this.nodeType = nodeType;
    this._text = text || '';
  }
  get textContent() {
    return this._text;
  }
  set textContent(value) {
    this._text = String(value);
  }
}

class StubElement {
  constructor(tag) {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this.dataset = {};
    this._text = '';
    this.className = '';
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.open = false;
    this.type = '';
    this.clientWidth = 0;
    this.clientHeight = 0;
    this.width = 0;
    this.height = 0;
  }
  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return index < 0 ? null : this.parentNode.childNodes[index + 1] || null;
  }
  get textContent() {
    return this.childNodes.length ? this.childNodes.map((node) => node.textContent).join('') : this._text;
  }
  set textContent(value) {
    this.childNodes = [];
    this._text = String(value);
  }
  setAttribute(name, value) {
    const text = String(value);
    this.attributes.set(name, text);
    if (name === 'id') {
      this.id = text;
      registry.set(text, this);
    } else if (name === 'class') this.className = text;
    else if (name === 'value') this.value = text;
    else if (name === 'type') this.type = text;
    else if (name === 'disabled') this.disabled = true;
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'disabled') this.disabled = false;
  }
  _adopt(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    return node;
  }
  appendChild(node) {
    this._adopt(node);
    this._text = '';
    this.childNodes.push(node);
    return node;
  }
  append(...nodes) {
    for (const raw of nodes) {
      if (raw === null || raw === undefined || raw === false) continue;
      const node = typeof raw === 'string' || typeof raw === 'number' ? new StubNode(3, String(raw)) : raw;
      this.appendChild(node);
    }
  }
  insertBefore(node, ref) {
    this._adopt(node);
    if (!ref) {
      this.childNodes.push(node);
      return node;
    }
    const index = this.childNodes.indexOf(ref);
    if (index < 0) this.childNodes.push(node);
    else this.childNodes.splice(index, 0, node);
    return node;
  }
  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index >= 0) this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  }
  fire(type, event) {
    const ev = Object.assign({ type, target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }, event || {});
    if (!ev.target) ev.target = this;
    for (const fn of (this.listeners.get(type) || []).slice()) fn(ev);
    return ev;
  }
  matches(selector) {
    return String(selector)
      .split(',')
      .some((part) => {
        const text = part.trim();
        if (!text) return false;
        let found = /^#([\w-]+)$/.exec(text);
        if (found) return this.id === found[1];
        found = /^([a-z]+)\[([\w-]+)\]$/i.exec(text);
        if (found) return this.tagName === found[1].toUpperCase() && (found[2] === 'open' ? Boolean(this.open) : this.attributes.has(found[2]));
        found = /^\.([\w-]+)$/.exec(text);
        if (found) return String(this.className).split(/\s+/).includes(found[1]);
        found = /^([a-z]+)$/i.exec(text);
        if (found) return this.tagName === found[1].toUpperCase();
        return false;
      });
  }
  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (node.matches(selector)) return node;
      node = node.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.childNodes || []) {
        if (child.nodeType === 1) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  focus() {}
  click() {
    this.fire('click', {});
  }
  getContext() {
    return new Proxy(
      {},
      {
        get: (target, key) => (key === 'measureText' ? () => ({ width: 8 }) : () => {}),
      },
    );
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  }
}

const body = new StubElement('body');
const documentElement = new StubElement('html');
const docListeners = new Map();
const document = {
  body,
  documentElement,
  visibilityState: 'visible',
  createElement: (tag) => new StubElement(tag),
  createTextNode: (text) => new StubNode(3, String(text)),
  getElementById: (id) => registry.get(id) || null,
  addEventListener(type, fn) {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
  removeEventListener(type, fn) {
    const list = docListeners.get(type);
    if (!list) return;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  },
  querySelector: (selector) => body.querySelector(selector),
  querySelectorAll: (selector) => body.querySelectorAll(selector),
  fire(type, event) {
    const ev = Object.assign({ type, target: body, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }, event || {});
    for (const fn of (docListeners.get(type) || []).slice()) fn(ev);
    return ev;
  },
};

globalThis.document = document;
globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '', color: '#000000' });
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };

function make(tag, id, parent) {
  const node = new StubElement(tag);
  if (id) node.setAttribute('id', id);
  if (parent) parent.appendChild(node);
  return node;
}

const topbar = make('div', null, body);
make('p', 'song-line', topbar);
make('select', 'song', topbar);
make('select', 'tag', topbar);
make('button', 'session-undo', topbar);
make('button', 'session-redo', topbar);
make('button', 'snapshot', topbar);
make('button', 'play', topbar);
make('button', 'stop', topbar);
make('button', 'add-track', topbar);
make('button', 'ab', topbar);
make('select', 'compare', topbar);
make('span', 'mode-note', topbar);
make('p', 'status', body);
make('p', 'alert', body);
make('div', 'pane-inspector', body);
make('div', 'pane-journal', body);
make('ul', 'tracks', body);
make('audio', 'audio', body);
const rollHost = make('div', null, body);
const rollCanvas = make('canvas', 'roll', rollHost);
const velocityCanvas = make('canvas', 'velocity', rollHost);
const confirmDialog = make('dialog', 'confirm-dialog', body);
const confirmForm = make('form', 'confirm', confirmDialog);
make('h2', 'confirm-title', confirmForm);
make('p', 'confirm-text', confirmForm);
make('label', 'confirm-input-wrap', confirmForm);
make('strong', 'confirm-word', confirmForm);
make('span', 'confirm-label', confirmForm);
make('span', 'confirm-instruction', confirmForm);
make('input', 'confirm-input', confirmForm);
make('button', 'confirm-cancel', confirmForm);
make('button', 'confirm-ok', confirmForm);

// ---- stubbed API ------------------------------------------------------------

const calls = [];
const state = { schema: [], presets: [], journalFor: () => [], undoState: null, snapshots: null, restoreCommit: null };

async function handleFetch(url, init) {
  const method = (init && init.method) || 'GET';
  const parsed = new URL(url, 'http://studio.local');
  const path = parsed.pathname;
  const bodyText = init && init.body ? JSON.parse(init.body) : null;
  calls.push({ method, path, body: bodyText, since: parsed.searchParams.get('since') });
  const reply = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
  if (method === 'GET' && path === '/api/fx/schema') return reply(200, state.schema);
  if (method === 'GET' && path === '/api/fx/presets') return reply(200, state.presets);
  if (method === 'POST' && path === '/api/track/fx') {
    const current = stateModule.state.song.song.tracks[bodyText.track];
    const updated = Object.assign({}, current, { fx: bodyText.fx });
    stateModule.state.song.song.tracks[bodyText.track] = updated;
    return reply(200, { track: updated, journal: { seq: 1 } });
  }
  if (method === 'GET' && path === '/api/journal') return reply(200, { entries: state.journalFor(Number(parsed.searchParams.get('since') || 0)) });
  if (method === 'POST' && (path === '/api/undo' || path === '/api/redo')) return reply(200, { state: state.undoState });
  if (method === 'GET' && path === '/api/snapshots') {
    if (!state.snapshots) return reply(404, { error: { code: 'not_found', message: 'Unknown route.' } });
    return reply(200, state.snapshots);
  }
  if (method === 'POST' && path === '/api/snapshot/restore') return reply(200, { commit: state.restoreCommit || bodyText.ref });
  return reply(404, { error: { code: 'not_found', message: 'Unknown route ' + path } });
}

globalThis.fetch = async (url, init) => handleFetch(String(url), init);

// ---- modules under test -----------------------------------------------------

const stateModule = await import(clientModule('state.js'));
const { hooks } = await import(clientModule('hooks.js'));
const fx = await import(clientModule('fx.js'));
const tracks = await import(clientModule('tracks.js'));
const history = await import(clientModule('history.js'));

const appState = stateModule.state;
let loadBehavior = async () => {};
let loadCount = 0;
const loadCalls = [];
hooks.loadSong = async (id, options) => {
  loadCount += 1;
  loadCalls.push(id);
  return loadBehavior(id, options);
};
hooks.renderInspector = tracks.renderInspector;

function makeSong(fxStages) {
  return {
    status: { name: 'Demo', branch: 'main', commit: 'abc1234', bpm: 120, key: 'C', bars: 8 },
    song: {
      name: 'Demo',
      bpm: 120,
      bars: 8,
      tracks: {
        bass: {
          kind: 'midi',
          source: 'midi/bass.mid',
          engine: { type: 'synth', name: 'pluck' },
          gain_db: 0,
          pan: 0,
          mute: false,
          solo: false,
          locked: false,
          fx: fxStages,
          sends: {},
        },
      },
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settle(condition) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (condition && condition()) return;
    await tick();
  }
  if (condition) throw new Error('The expected condition was not reached.');
}
const walk = (node) => {
  const out = [];
  const visit = (current) => {
    out.push(current);
    for (const child of current.childNodes || []) if (child.nodeType === 1) visit(child);
  };
  visit(node);
  return out;
};
const byLabel = (root, label) => walk(root).find((node) => node.getAttribute('aria-label') === label) || null;
const pane = () => registry.get('pane-inspector');
const fxCalls = () => calls.filter((entry) => entry.path === '/api/track/fx');

state.schema = [
  {
    fx: 'Delay',
    params: [
      { name: 'delay_seconds', type: 'number', min: 0, max: 30, default: 0.25, step: 0.01 },
      { name: 'mix', type: 'number', min: 0, max: 1, default: 0.5, step: 0.01 },
    ],
  },
  {
    fx: 'Reverb',
    params: [
      { name: 'room_size', type: 'number', min: 0, max: 1, default: 0.5, step: 0.01 },
      { name: 'wet_level', type: 'number', min: 0, max: 1, default: 0.33, step: 0.01 },
    ],
  },
];
state.presets = [{ name: 'builtin:room', chain: [{ fx: 'Reverb', room_size: 0.5, wet_level: 0.2 }] }];

test('mount() leaves session undo, redo and compare to history.js', () => {
  fx.mount();
  assert.equal(hooks.sessionUndo, undefined, 'the effects module no longer mounts session undo');
  assert.equal(hooks.sessionRedo, undefined, 'the effects module no longer mounts session redo');
  assert.equal(typeof hooks.clearFxProposals, 'function');
  assert.equal(registry.get('snapshot-open'), undefined, 'the Compare versions button comes from history.js');
});

test('the chain editor renders and a parameter edit round-trips through the API', async () => {
  appState.songId = 'demo';
  appState.song = makeSong([{ fx: 'Reverb', room_size: 0.5 }]);
  appState.selected = 'bass';
  appState.plugins = [];
  appState.instruments = [];
  appState.pane = 'inspector';
  appState.midiTrack = '';

  tracks.renderInspector();
  await settle(() => fx.fxData.attempted);
  await settle(() => pane().textContent.includes('Reverb') && pane().querySelectorAll('.fxedit-stage').length === 1);

  assert.match(pane().textContent, /Reverb/);
  assert.ok(byLabel(pane(), 'Effect to add to bass'), 'the add-stage select renders');
  assert.ok(byLabel(pane(), 'Effect preset for bass'), 'the preset select renders');
  const addSelect = byLabel(pane(), 'Effect to add to bass');
  assert.deepEqual(
    addSelect.querySelectorAll('option').map((option) => option.getAttribute('value')),
    ['Delay', 'Reverb'],
  );

  const slider = byLabel(pane(), 'room_size for bass stage 1');
  assert.ok(slider, 'the room_size slider renders from the schema');
  assert.equal(slider.tagName, 'INPUT');
  assert.equal(slider.getAttribute('type'), 'range');
  assert.equal(slider.value, '0.5');

  const before = fxCalls().length;
  slider.value = '0.8';
  slider.fire('change', { target: slider });
  await settle(() => fxCalls().length === before + 1);
  await settle(() => appState.song.song.tracks.bass.fx[0].room_size === 0.8);

  const post = fxCalls()[fxCalls().length - 1];
  assert.equal(post.method, 'POST');
  assert.deepEqual(post.body, { id: 'demo', track: 'bass', fx: [{ fx: 'Reverb', room_size: 0.8 }] });
  assert.deepEqual(appState.song.song.tracks.bass.fx, [{ fx: 'Reverb', room_size: 0.8 }]);
  await settle(() => byLabel(pane(), 'room_size for bass stage 1') && byLabel(pane(), 'room_size for bass stage 1').value === '0.8');

  // Add a stage chosen from the schema.
  const addBefore = fxCalls().length;
  const select = byLabel(pane(), 'Effect to add to bass');
  select.value = 'Delay';
  const addButton = walk(pane()).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Add stage');
  addButton.fire('click', {});
  await settle(() => fxCalls().length === addBefore + 1);
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, [{ fx: 'Reverb', room_size: 0.8 }, { fx: 'Delay' }]);
  await settle(() => pane().querySelectorAll('.fxedit-stage').length === 2);
  const delayMix = byLabel(pane(), 'mix for bass stage 2');
  assert.ok(delayMix, 'the new stage renders its schema sliders');
  assert.equal(delayMix.value, '0.5');

  // Reorder: move Delay up.
  const moveBefore = fxCalls().length;
  byLabel(pane(), 'Move Delay up on bass').fire('click', {});
  await settle(() => fxCalls().length === moveBefore + 1);
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, [{ fx: 'Delay' }, { fx: 'Reverb', room_size: 0.8 }]);
  await settle(() => pane().querySelectorAll('.fxedit-stage')[0].getAttribute('data-fx') === 'Delay');

  // Bypass: the stage stays in the stored chain with bypass: true at its own index, dimmed.
  const bypassBefore = fxCalls().length;
  byLabel(pane(), 'Bypass Delay on bass').fire('click', {});
  await settle(() => fxCalls().length === bypassBefore + 1);
  const bypassedChain = [{ fx: 'Delay', bypass: true }, { fx: 'Reverb', room_size: 0.8 }];
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, bypassedChain);
  assert.deepEqual(appState.song.song.tracks.bass.fx, bypassedChain);
  await settle(() => pane().querySelectorAll('.fxedit-stage')[0].className.includes('bypassed'));
  assert.equal(pane().querySelectorAll('.fxedit-stage').length, 2, 'a bypassed stage is not removed from the chain');
  assert.equal(pane().querySelectorAll('.fxedit-stage')[0].getAttribute('data-fx'), 'Delay');
  assert.equal(pane().querySelectorAll('.fxedit-stage')[0].getAttribute('aria-disabled'), 'true');
  assert.match(pane().textContent, /Bypassed/);
  assert.ok(byLabel(pane(), 'Enable Delay on bass'));

  // Reorder keeps the bypass flag on the moved stage.
  const downBefore = fxCalls().length;
  byLabel(pane(), 'Move Delay down on bass').fire('click', {});
  await settle(() => fxCalls().length === downBefore + 1);
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, [{ fx: 'Reverb', room_size: 0.8 }, { fx: 'Delay', bypass: true }]);
  await settle(() => pane().querySelectorAll('.fxedit-stage')[1] && pane().querySelectorAll('.fxedit-stage')[1].className.includes('bypassed') && pane().querySelectorAll('.fxedit-stage')[1].getAttribute('data-fx') === 'Delay');
  const upBefore = fxCalls().length;
  byLabel(pane(), 'Move Delay up on bass').fire('click', {});
  await settle(() => fxCalls().length === upBefore + 1);
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, bypassedChain);
  await settle(() => pane().querySelectorAll('.fxedit-stage')[0] && pane().querySelectorAll('.fxedit-stage')[0].className.includes('bypassed') && pane().querySelectorAll('.fxedit-stage')[0].getAttribute('data-fx') === 'Delay');

  // Removing another stage keeps the bypass flag on the remaining stage.
  const removeBefore = fxCalls().length;
  byLabel(pane(), 'Remove Reverb from bass').fire('click', {});
  await settle(() => fxCalls().length === removeBefore + 1);
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, [{ fx: 'Delay', bypass: true }]);
  await settle(() => pane().querySelectorAll('.fxedit-stage').length === 1);

  // Adding a stage keeps the bypass flag on the existing stage.
  const addAgainBefore = fxCalls().length;
  const addAgainSelect = byLabel(pane(), 'Effect to add to bass');
  addAgainSelect.value = 'Reverb';
  walk(pane()).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Add stage').fire('click', {});
  await settle(() => fxCalls().length === addAgainBefore + 1);
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, [{ fx: 'Delay', bypass: true }, { fx: 'Reverb' }]);
  await settle(() => pane().querySelectorAll('.fxedit-stage').length === 2);

  // A reload reads the persisted chain back: the bypassed stage is still there and still off.
  appState.song = makeSong(JSON.parse(JSON.stringify(appState.song.song.tracks.bass.fx)));
  tracks.renderInspector();
  await settle(() => pane().querySelectorAll('.fxedit-stage').length === 2 && pane().querySelectorAll('.fxedit-stage')[0].className.includes('bypassed'));
  assert.equal(pane().querySelectorAll('.fxedit-stage')[0].getAttribute('data-fx'), 'Delay', 'the bypassed stage survives a reload');
  assert.equal(pane().querySelectorAll('.fxedit-stage')[0].getAttribute('aria-disabled'), 'true');
  assert.ok(byLabel(pane(), 'Enable Delay on bass'), 'a bypassed stage can be enabled after a reload');

  // Enable it again: it stays at its old position and loses the flag.
  const enableBefore = fxCalls().length;
  byLabel(pane(), 'Enable Delay on bass').fire('click', {});
  await settle(() => fxCalls().length === enableBefore + 1);
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, [{ fx: 'Delay' }, { fx: 'Reverb' }]);
  await settle(() => pane().querySelectorAll('.fxedit-stage').length === 2 && !pane().querySelectorAll('.fxedit-stage')[0].className.includes('bypassed'));

  // Remove a stage.
  const removeReverbBefore = fxCalls().length;
  byLabel(pane(), 'Remove Reverb from bass').fire('click', {});
  await settle(() => fxCalls().length === removeReverbBefore + 1);
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, [{ fx: 'Delay' }]);
  await settle(() => pane().querySelectorAll('.fxedit-stage').length === 1);

  // Apply a preset.
  const presetBefore = fxCalls().length;
  const presetSelect = byLabel(pane(), 'Effect preset for bass');
  assert.ok(presetSelect, 'the effect preset select renders');
  presetSelect.value = '0';
  const presetButton = walk(pane()).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Apply preset');
  presetButton.fire('click', {});
  await settle(() => fxCalls().length === presetBefore + 1);
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, [{ fx: 'Reverb', room_size: 0.5, wet_level: 0.2 }]);
  await settle(() => pane().querySelectorAll('.fxedit-stage')[0].getAttribute('data-fx') === 'Reverb');
});

test('an agent effect change opens a review surface with per-stage accept and reject', async () => {
  appState.songId = 'demo';
  appState.song = makeSong([{ fx: 'Reverb', room_size: 0.5 }]);
  appState.selected = 'bass';
  appState.journalSeq = 0;
  const agentEntry = {
    seq: 5,
    actor: 'agent',
    kind: 'track_fx',
    target: 'bass',
    before: { fx: [{ fx: 'Reverb', room_size: 0.5 }] },
    after: { stages: ['Reverb', 'Delay'], cleared: false },
  };
  state.journalFor = (since) => (since < 5 ? [agentEntry] : []);
  loadBehavior = async () => {
    appState.song.song.tracks.bass.fx = [{ fx: 'Reverb', room_size: 0.9 }, { fx: 'Delay', mix: 0.4 }];
  };

  await hooks.loadSong('demo', { keepTag: true });
  await settle(() => pane().textContent.includes('Agent changed effects on bass'));
  const dialog = document.querySelector('#fx-review-dialog');
  assert.ok(dialog, 'the review dialog is created');
  assert.equal(dialog.open, true, 'the review dialog opens for the agent change');
  assert.match(pane().textContent, /Before: Reverb/);
  assert.match(pane().textContent, /After: Reverb → Delay/);
  assert.ok(byLabel(pane(), 'Reject added Delay on bass'));
  assert.ok(byLabel(pane(), 'Reject changed Reverb on bass'));

  // Reject the added stage: it is removed from the track chain.
  const before = fxCalls().length;
  byLabel(pane(), 'Reject added Delay on bass').fire('click', {});
  await settle(() => fxCalls().length === before + 1);
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, [{ fx: 'Reverb', room_size: 0.9 }]);
  await settle(() => pane().textContent.includes('Reverted'));

  // Reject the changed stage: the original parameters come back.
  const second = fxCalls().length;
  byLabel(pane(), 'Reject changed Reverb on bass').fire('click', {});
  await settle(() => fxCalls().length === second + 1);
  assert.deepEqual(fxCalls()[fxCalls().length - 1].body.fx, [{ fx: 'Reverb', room_size: 0.5 }]);
  assert.deepEqual(appState.song.song.tracks.bass.fx, [{ fx: 'Reverb', room_size: 0.5 }]);
  await settle(() => !pane().textContent.includes('Agent changed effects on bass'));
  assert.equal(dialog.open, false, 'the review dialog closes when every row is decided');

  // A second proposal where the whole chain is kept.
  const keptEntry = {
    seq: 8,
    actor: 'agent',
    kind: 'track_fx',
    target: 'bass',
    before: { fx: [{ fx: 'Reverb', room_size: 0.5 }] },
    after: { stages: ['Reverb', 'Delay'], cleared: false },
  };
  appState.journalSeq = 7;
  state.journalFor = (since) => (since < 8 ? [keptEntry] : []);
  loadBehavior = async () => {
    appState.song.song.tracks.bass.fx = [{ fx: 'Reverb', room_size: 0.5 }, { fx: 'Delay', mix: 0.4 }];
  };
  await hooks.loadSong('demo', { keepTag: true });
  await settle(() => pane().textContent.includes('Agent changed effects on bass'));
  const keepsBefore = fxCalls().length;
  byLabel(pane(), 'Keep all agent changes on bass').fire('click', {});
  await settle(() => !pane().textContent.includes('Agent changed effects on bass'));
  assert.equal(fxCalls().length, keepsBefore, 'keeping everything writes nothing');
  assert.deepEqual(appState.song.song.tracks.bass.fx, [{ fx: 'Reverb', room_size: 0.5 }, { fx: 'Delay', mix: 0.4 }]);
  assert.equal(document.querySelector('#fx-review-dialog').open, false);
});

test('session undo, redo and shortcuts call the API and report what changed', async () => {
  history.mountHistory();
  appState.songId = 'demo';
  appState.song = makeSong([{ fx: 'Reverb', room_size: 0.5 }]);
  appState.selected = 'bass';
  appState.journalSeq = 100;
  state.journalFor = () => [];
  const restored = JSON.parse(JSON.stringify(appState.song.song));
  restored.tracks.bass.gain_db = -3;
  state.undoState = { action: 'undo', restored: true, index: 1, total: 3, can_undo: false, can_redo: true, song: restored };
  loadCount = 0;
  loadBehavior = async () => {
    appState.song.song = JSON.parse(JSON.stringify(restored));
  };

  const undoBefore = calls.filter((entry) => entry.path === '/api/undo').length;
  await hooks.sessionUndo();
  const undos = calls.filter((entry) => entry.path === '/api/undo');
  assert.equal(undos.length, undoBefore + 1);
  assert.deepEqual(undos[undos.length - 1].body, { id: 'demo' });
  assert.equal(loadCount, 1, 'undo reloads the song');
  assert.equal(registry.get('status').textContent, 'Undid: bass (gain) · step 2 of 3.');

  // Ctrl+Z inside the piano roll belongs to the roll, not to session undo.
  const rollUndos = calls.filter((entry) => entry.path === '/api/undo').length;
  document.fire('keydown', { key: 'z', ctrlKey: true, target: rollCanvas });
  await settle(() => tick());
  assert.equal(calls.filter((entry) => entry.path === '/api/undo').length, rollUndos, 'the piano roll keeps its own undo');

  // Ctrl+Z elsewhere triggers session undo.
  document.fire('keydown', { key: 'z', ctrlKey: true, target: body });
  await settle(() => calls.filter((entry) => entry.path === '/api/undo').length === rollUndos + 1);
  await settle(() => registry.get('status').textContent === 'Undid: the last change · step 2 of 3.');

  // Ctrl+Shift+Z triggers redo.
  const redos = calls.filter((entry) => entry.path === '/api/redo').length;
  document.fire('keydown', { key: 'z', ctrlKey: true, shiftKey: true, target: body });
  await settle(() => calls.filter((entry) => entry.path === '/api/redo').length === redos + 1);
  assert.deepEqual(calls.filter((entry) => entry.path === '/api/redo').pop().body, { id: 'demo' });
  await settle(() => registry.get('status').textContent.startsWith('Redid: '));
});

test('the snapshot list falls back to the journal and restores after confirmation', async () => {
  appState.songId = 'demo';
  appState.song = makeSong([{ fx: 'Reverb', room_size: 0.5 }]);
  appState.journalSeq = 100;
  state.journalFor = () => [];
  state.snapshots = null;
  state.restoreCommit = 'abc1234';
  loadBehavior = async () => {};
  appState.journal = [{ seq: 3, at: '2026-01-02T03:04:05.000Z', actor: 'user', kind: 'snapshot', target: '', before: null, after: { message: 'Studio snapshot', commit: 'abc1234' } }];

  await history.openSnapshots();
  await settle(() => document.querySelector('#snapshot-dialog') && document.querySelector('#snapshot-dialog').textContent.includes('Studio snapshot'));
  const dialog = document.querySelector('#snapshot-dialog');
  assert.ok(dialog, 'the snapshot dialog is created');
  assert.equal(dialog.open, true);
  const restore = byLabel(dialog, 'Branch from snapshot abc1234');
  assert.ok(restore);

  restore.fire('click', {});
  assert.match(registry.get('confirm-title').textContent, /Branch from abc1234\?/);
  assert.match(registry.get('confirm-text').textContent, /newer versions will stay available/);
  registry.get('confirm').fire('submit', { preventDefault() {} });
  await settle(() => calls.some((entry) => entry.path === '/api/snapshot/restore'));
  const restoreCall = calls.filter((entry) => entry.path === '/api/snapshot/restore').pop();
  assert.deepEqual(restoreCall.body, { id: 'demo', ref: 'abc1234' });
  await settle(() => registry.get('status').textContent === 'Editing a new branch from abc1234.');
  assert.equal(dialog.open, false, 'the snapshot dialog closes after a restore');
});

test('the sounds of an instrument are one list with one of them checked, whichever kind of instrument the track has', async () => {
  appState.songId = 'demo';
  appState.song = makeSong([]);
  appState.selected = 'bass';
  appState.plugins = [];
  appState.instruments = [];
  appState.pane = 'inspector';
  appState.midiTrack = '';
  const row = (id, of, type, name, params) => ({ id, ...(of ? { of, choice: true } : {}), name: id, line: id, engine: { type, name, ...(params ? { params } : {}) } });
  appState.variants = [
    row('maple', undefined, 'paw', 'Maple'),
    row('maple-quick', 'maple', 'paw', 'Maple', { fade: 0 }),
    row('maple-earlier', 'maple', 'paw', 'Maple', { version: 'earlier' }),
    row('pluck', undefined, 'synth', 'pluck'),
    row('pluck-steady', 'pluck', 'synth', 'pluck', { attack: 'steady' }),
  ];
  for (const engine of [{ type: 'synth', name: 'pluck' }, { type: 'paw', name: 'Maple' }]) {
    appState.song.song.tracks.bass.engine = engine;
    tracks.renderInspector();
    const lists = walk(pane()).filter((node) => node.getAttribute('id') === 'inspector-variant');
    assert.equal(lists.length, 1, engine.type + ': one list of sounds');
  }
  appState.variants = [];
  await settle(() => fx.fxData.attempted);
});

test('pawmusic and plug-in instruments fold into one disclosure that states what is there, and open when one is in use', async () => {
  appState.songId = 'demo';
  appState.song = makeSong([]);
  appState.selected = 'bass';
  appState.plugins = [];
  appState.instruments = [];
  appState.pane = 'inspector';
  appState.midiTrack = '';
  const sources = () => walk(pane()).find((node) => node.tagName === 'DETAILS' && String(node.className).split(/\s+/).includes('sources'));

  tracks.renderInspector();
  let box = sources();
  assert.ok(box, 'one disclosure holds the other instrument sources');
  assert.equal(box.open, false, 'nothing installed and nothing in use: it stays folded');
  assert.match(box.childNodes[0].textContent, /Other instrument sources\s*None installed/);
  assert.ok(byLabel(box, 'pawmusic instrument for bass'), 'the pawmusic picker is inside it');
  assert.ok(byLabel(box, 'Plug-in instrument for bass'), 'the plug-in picker is inside it');

  appState.plugins = [{ name: 'Strings', path: 'C:/plugins/strings.vst3' }];
  tracks.renderInspector();
  box = sources();
  assert.equal(box.open, false);
  assert.match(box.childNodes[0].textContent, /Available$/, 'it says when a source is installed');

  appState.song.song.tracks.bass.engine = { type: 'vst3', path: 'C:/plugins/strings.vst3' };
  tracks.renderInspector();
  box = sources();
  assert.equal(box.open, true, 'a plug-in in use is never hidden behind the disclosure');
  assert.match(box.childNodes[0].textContent, /In use$/);
  await settle(() => fx.fxData.attempted);
});
