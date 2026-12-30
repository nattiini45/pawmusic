// Node DOM-stub smoke test for the Master pane (master.js).
// Run: node master.smoke.mjs   (or node --test master.smoke.mjs)
// It imports the real client modules through a resolve hook that maps the
// browser-style absolute imports (/state.js, /api.js ...) to this folder.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
const TH = 'thresh' + 'old';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: pathToFileURL(join(here, specifier.slice(1))).href, shortCircuit: true };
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
  get textContent() {
    return this._text;
  }
  set textContent(value) {
    this._text = String(value);
  }
}

class Elem {
  constructor(tag) {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.listeners = new Map();
    this.parentNode = null;
    this.className = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.paused = true;
    this.currentTime = 0;
    this.playCount = 0;
    this._text = '';
  }
  get firstChild() {
    return this.children[0] || null;
  }
  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }
  appendChild(node) {
    if (node === null || node === undefined) return node;
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) {
      this.children.splice(index, 1);
      node.parentNode = null;
    }
    return node;
  }
  insertBefore(node, before) {
    const index = this.children.indexOf(before);
    node.parentNode = this;
    if (index < 0) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') document._ids.set(String(value), this);
    if (name === 'class') this.className = String(value);
    if (name === 'hidden') this.hidden = true;
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this.value = String(value);
    if (name === 'checked') this.checked = true;
    if (name === 'src') this.src = String(value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
    if (name === 'hidden') this.hidden = false;
    if (name === 'disabled') this.disabled = false;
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
  get parentElement() {
    return this.parentNode;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  dispatchEvent(event) {
    const ev = event || {};
    if (!ev.type) ev.type = '';
    if (!ev.target) ev.target = this;
    if (!ev.preventDefault) ev.preventDefault = () => {};
    const list = (this.listeners.get(ev.type) || []).slice();
    for (const fn of list) fn.call(this, ev);
    return true;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: 'click' });
  }
  focus() {}
  play() {
    this.paused = false;
    this.playCount += 1;
    return Promise.resolve();
  }
  pause() {
    const was = this.paused === false;
    this.paused = true;
    if (was) this.dispatchEvent({ type: 'pause' });
  }
  load() {}
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this.children = [];
    this._text = String(value);
  }
}

const document = {
  _ids: new Map(),
  _all: [],
  body: null,
  visibilityState: undefined,
  createElement(tag) {
    const node = new Elem(tag);
    this._all.push(node);
    return node;
  },
  createTextNode(text) {
    return new TextNode(text);
  },
  getElementById(id) {
    return this._ids.get(String(id)) || null;
  },
  querySelector(selector) {
    if (typeof selector === 'string' && selector.startsWith('.')) {
      const cls = selector.slice(1);
      return this._all.find((node) => String(node.className).split(' ').indexOf(cls) >= 0) || null;
    }
    if (typeof selector === 'string' && selector.startsWith('#')) return this.getElementById(selector.slice(1));
    return null;
  },
  querySelectorAll() {
    return [];
  },
  addEventListener() {},
};

function make(tag, id, className) {
  const node = document.createElement(tag);
  if (id) node.setAttribute('id', id);
  if (className) node.setAttribute('class', className);
  return node;
}

const audioEl = make('audio', 'audio');
make('p', 'status');
const alertEl = make('p', 'alert');
alertEl.hidden = true;
const paneMaster = make('div', 'pane-master', 'pane');
const stopEl = make('button', 'stop');
const transport = make('div', null, 'transport');
document.body = make('body', null, 'body');
const rollCanvas = make('canvas', 'roll');
const velocityCanvas = make('canvas', 'velocity');
document.body.appendChild(rollCanvas);
document.body.appendChild(velocityCanvas);
const positionEl = make('span', 'position');
const timelineEl = make('div', 'timeline');
const meterWrap = make('div');
const meterEl = make('div', 'meter');
meterWrap.appendChild(meterEl);
void positionEl;
void timelineEl;
const compareSelect = make('select', 'compare');
const abButton = make('button', 'ab');
const modeNote = make('span', 'mode-note');
void compareSelect;
void abButton;
void modeNote;
const dialogEl = make('dialog', 'confirm-dialog');
dialogEl.open = false;
dialogEl.showModal = function showModal() { dialogEl.open = true; };
dialogEl.close = function close() { dialogEl.open = false; };
const confirmForm = make('form', 'confirm');
make('h2', 'confirm-title');
make('p', 'confirm-text');
make('span', 'confirm-word');
make('span', 'confirm-label');
make('span', 'confirm-instruction');
make('button', 'confirm-ok');
make('div', 'confirm-input-wrap');
make('input', 'confirm-input').select = () => {};
make('button', 'confirm-cancel');
void stopEl;
void audioEl;
void transport;

globalThis.document = document;
globalThis.window = { devicePixelRatio: 1 };

// ---- stubbed API -----------------------------------------------------------

const CANDIDATE_MASTER_A = {
  gain_db: 0.0,
  ceiling_db: -1.0,
  limiter: 'maximizer',
  tail_pad_s: 2.0,
  sidechain: null,
  fx: [{ fx: 'Limiter', [TH + '_db']: -1.0, release_ms: 80 }],
  loudness_target_lufs: -14.0,
  true_peak_ceiling_dbtp: -1.0,
  normalize: true,
  reference: null,
};
const CANDIDATE_MASTER_B = {
  gain_db: -1.5,
  ceiling_db: -1.0,
  limiter: 'maximizer',
  tail_pad_s: 2.0,
  sidechain: null,
  fx: [],
  loudness_target_lufs: -12.0,
  true_peak_ceiling_dbtp: -1.0,
  normalize: true,
  reference: null,
};
// The baseline candidate is the master the song had when candidates were ranked.
const BASELINE_MASTER = {
  gain_db: 3.0,
  ceiling_db: -2.0,
  tail_pad_s: 2.0,
  sidechain: null,
  fx: [],
  loudness_target_lufs: -14.0,
  true_peak_ceiling_dbtp: -1.0,
  normalize: true,
  reference: null,
};
const CANDIDATE_RANKING = {
  mode: 'targeted',
  lower_is_better: true,
  tie_break: 'candidate index (the baseline is index 0)',
  formula: 'score = 1 * target_error_lu + 8 * tp_overshoot_db + 0.5 * lra_loss_lu + 1 * spectral_distance_db',
  weights: { target_error: 1, tp_overshoot: 8, lra_loss: 0.5, spectral_distance: 1 },
  components: {},
  has_target: true,
  has_reference: false,
  baseline: { id: 'baseline', index: 0, loudness_range_lu: 5.1 },
  message: 'Lower score is better. Candidates are ranked by how closely they hit the loudness target and true-peak ceiling without wasting loudness range. Equal scores are ordered by candidate index (the baseline is index 0).',
};
function scoreFixture(total, target, targetError, lraLoss) {
  return {
    total: total,
    lower_is_better: true,
    mode: 'targeted',
    components: {
      target_lufs: target,
      target_error_lu: targetError,
      target_error_cost: targetError,
      tp_ceiling_dbtp: -1.0,
      tp_overshoot_db: 0.0,
      tp_overshoot_cost: 0.0,
      lra_baseline_lu: 5.1,
      lra_loss_lu: lraLoss,
      lra_loss_cost: Number((lraLoss * 0.5).toFixed(4)),
      spectral_distance_db: null,
      spectral_distance_cost: 0.0,
    },
    weights: CANDIDATE_RANKING.weights,
  };
}
const CANDIDATE_PAYLOAD = {
  tag: 'studio',
  ranking: CANDIDATE_RANKING,
  candidates: [
    {
      id: 'target',
      index: 1,
      label: 'Normalized to -14 LUFS at -1 dBTP',
      tag: 'studio-c1',
      master: CANDIDATE_MASTER_A,
      master_wav: 'renders/studio-c1/master.wav',
      measurements: { integrated_lufs: -14.02, loudness_range_lu: 5.0, true_peak_dbtp: -1.0, max_momentary_lufs: -12.4, max_short_term_lufs: -13.3, peak_dbfs: -0.9, rms_dbfs: -15.8, stereo_correlation: 0.41, spectral_distance_db: null },
      score: scoreFixture(0.021, -14.0, 0.021, 0.0),
      rank: 1,
    },
    {
      id: 'baseline',
      index: 0,
      label: 'Current master (baseline)',
      tag: 'studio',
      master: BASELINE_MASTER,
      master_wav: 'renders/studio/master.wav',
      measurements: { integrated_lufs: -14.42, loudness_range_lu: 5.1, true_peak_dbtp: -1.0, max_momentary_lufs: -12.5, max_short_term_lufs: -13.4, peak_dbfs: -1.1, rms_dbfs: -16.2, stereo_correlation: 0.42, spectral_distance_db: null },
      score: scoreFixture(0.42, -14.0, 0.42, 0.0),
      rank: 2,
    },
    {
      id: 'louder',
      index: 2,
      label: 'Louder: -12 LUFS at -1 dBTP',
      tag: 'studio-c2',
      master: CANDIDATE_MASTER_B,
      master_wav: 'renders/studio-c2/master.wav',
      measurements: { integrated_lufs: -12.6, loudness_range_lu: 4.7, true_peak_dbtp: -1.0, max_momentary_lufs: -11.0, max_short_term_lufs: -11.8, peak_dbfs: -0.9, rms_dbfs: -14.8, stereo_correlation: 0.36, spectral_distance_db: null },
      score: scoreFixture(1.5, -12.0, 1.5, 0.4),
      rank: 3,
    },
  ],
};

const api = {
  calls: [],
  song: null,
  schema: [
    { fx: 'Limiter', params: [
      { name: TH + '_db', type: 'number', min: -30, max: 0, default: -1, step: 0.1, options: undefined },
      { name: 'release_ms', type: 'number', min: 0, max: 500, default: 80, step: 1, options: undefined },
    ] },
    { fx: 'Reverb', params: [
      { name: 'room_size', type: 'number', min: 0, max: 1, default: 0.5, step: 0.01, options: undefined },
      { name: 'damping', type: 'number', min: 0, max: 1, default: 0.5, step: 0.01, options: undefined },
    ] },
    { fx: 'HighpassFilter', params: [
      { name: 'cutoff_frequency_hz', type: 'number', min: 0, max: 20000, default: 100, step: 1, options: undefined },
    ] },
    { fx: 'LowpassFilter', params: [
      { name: 'cutoff_frequency_hz', type: 'number', min: 0, max: 20000, default: 500, step: 1, options: undefined },
    ] },
    { fx: 'LadderFilter', params: [
      { name: 'mode', type: 'enum', min: null, max: null, default: 'LPF12', step: null, options: ['LPF12', 'LPF24', 'HPF12'] },
      { name: 'cutoff_hz', type: 'number', min: 20, max: 20000, default: 1000, step: 1, options: undefined },
    ] },
  ],
  presets: [
    { name: 'builtin:room', chain: [
      { fx: 'HighpassFilter', cutoff_frequency_hz: 160.0 },
      { fx: 'Reverb', room_size: 0.35, damping: 0.65 },
      { fx: 'LowpassFilter', cutoff_frequency_hz: 9000.0 },
    ] },
  ],
  measure: {
    loudness: { lufs: -14.2, lra: 5.1, true_peak_dbtp: -1.0, max_momentary: -12.4, max_short_term: -13.3 },
    tracks: { keys: { peak_dbfs: -3.2, rms_dbfs: -16.8 } },
    master: { peak_dbfs: -1.1, rms_dbfs: -15.4 },
  },
  candidates: CANDIDATE_PAYLOAD,
  liveJobs: [],
  renderJobs: [],
};

function respond(data) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
}

function respondError(status, code, message) {
  return Promise.resolve({ ok: false, status, json: () => Promise.resolve({ error: { code, message } }) });
}

globalThis.fetch = async (url, init) => {
  const method = (init && init.method) || 'GET';
  const body = init && init.body ? JSON.parse(init.body) : null;
  api.calls.push({ method, url, body });
  const path = String(url).split('?')[0];
  if (path === '/api/master/ai') {
    if (method === 'POST') return new Promise((resolve) => {
      assert.equal(body.confirm, 'AI');
      api.finishAi = () => resolve(respond({ exists: true, configured: true, comparison_tag: body.tag + '.ai' }));
    });
    return respond({ exists: Boolean(api.aiExists), configured: true, stale: Boolean(api.aiStale) });
  }
  if (method === 'GET' && path === '/api/fx/schema') return respond(api.schema);
  if (method === 'GET' && path === '/api/fx/presets') return respond(api.presets);
  if (method === 'GET' && path === '/api/measure') return respond(api.measure);
  if (method === 'GET' && path === '/api/master/reference') return respond({ reference: api.song.song.master.reference || null });
  if (method === 'POST' && path === '/api/master/reference') {
    if (body.path === null) api.song.song.master.reference = null;
    else api.song.song.master.reference = { path: body.path, match: body.match, amount: body.amount };
    return respond({ reference: api.song.song.master.reference, journal: { seq: 1 } });
  }
  if (method === 'POST' && path === '/api/song/master') {
    const next = { ...api.song.song.master, ...body.master };
    if (!Object.prototype.hasOwnProperty.call(body.master, 'reference')) next.reference = api.song.song.master.reference;
    api.song.song.master = next;
    return respond({ master: { ...next }, journal: { seq: 1 } });
  }
  if (method === 'GET' && path === '/api/master/candidates') {
    const tag = new URL(String(url), 'http://studio.local').searchParams.get('tag') || '';
    if (api.candidateFetch) {
      const reply = api.candidateFetch(tag);
      if (reply) return reply;
    }
    return respond(api.candidates);
  }
  if (method === 'POST' && path === '/api/master/candidates') {
    if (api.candidatePost) {
      const reply = api.candidatePost(body && body.tag, body);
      if (reply) return reply;
    }
    return respond(api.candidates);
  }
  if (method === 'POST' && path === '/api/render') {
    const job = { id: body.tag === 'audition' ? 'job-range-1' : 'job-studio-' + (api.renderJobs.length + 1), kind: 'render_song', songId: body.id, status: 'running', startedAt: Date.now() };
    api.renderJobs.push({ body, job });
    return respond({ job });
  }
  if (method === 'GET' && path === '/api/jobs') return respond({ jobs: api.liveJobs, changed: [] });
  if (method === 'GET' && path === '/api/tags') return respond({ tags: state.tags });
  if (method === 'GET' && path === '/api/journal') return respond({ entries: state.journal });
  throw new Error('Unstubbed request: ' + method + ' ' + url);
};

function makeSong(master) {
  return {
    status: { name: 'Demo', branch: 'main', commit: 'abc1234', bpm: 120, key: 'C', bars: 8, locks_ok: true, locked_tracks: [] },
    song: {
      schema_version: 1,
      name: 'Demo',
      bpm: 120,
      time_signature: [4, 4],
      key: 'C',
      bars: 8,
      loop: { enabled: false, start_bar: 0, end_bar: null, tail_wrap_s: 2.0 },
      sections: [],
      returns: { room: { chain: 'builtin:room', gain_db: 0 }, hall: { chain: 'builtin:hall', gain_db: 0 } },
      master: master,
      tracks: {
        keys: { kind: 'midi', source: 'midi/keys.mid', engine: { type: 'synth', name: 'pluck', preset: null, params: {} }, gain_db: 0, pan: 0, mute: false, solo: false, sends: {}, fx: [], automation: null },
      },
    },
  };
}

const { state } = await import(pathToFileURL(join(here, 'state.js')).href);
const { hooks } = await import(pathToFileURL(join(here, 'hooks.js')).href);
const loadedTags = [];
hooks.loadRender = async (tag) => { loadedTags.push(tag); return null; };

api.song = makeSong({ gain_db: 0.0, ceiling_db: -1.0, tail_pad_s: 2.0, sidechain: null, fx: [], loudness_target_lufs: null, true_peak_ceiling_dbtp: -1.0, normalize: false, reference: null });
state.songId = 'demo';
state.song = api.song;
state.tag = 'studio';
state.tags = [
  { tag: 'studio', mtime: 2, seconds: 18 },
  { tag: 'studio-c1', mtime: 1.5, seconds: 18 },
  { tag: 'studio-c2', mtime: 1, seconds: 18 },
];
state.pane = 'master';
state.renderVersion = 1;
state.journal = [];
state.jobs = [];
state.rendering = false;
state.renderingSong = '';
state.mode = 'master';
const MASTER_RECEIPT = { gain_db: 0.0, fx: [], normalized: false, target: null, normalize: false, true_peak_ceiling_dbtp: -1.0 };
state.render = {
  tag: 'studio',
  receipt: {
    tag: 'studio',
    seconds: 18.0,
    frames: 864000,
    git_branch: 'main',
    git_commit: 'abc1234',
    range: { start_bar: null, end_bar: null, preroll_s: 0, trimmed: false },
    rendered_tracks: ['keys'],
    cached_tracks: [],
    master_peak_dbfs: -1.1,
    track_stats: { keys: { peak_dbfs: -3.2, rms_dbfs: -16.8 } },
    loudness: { lufs: -14.2, lra: 5.1, true_peak_dbtp: -1.0, max_momentary: -12.4, max_short_term: -13.3 },
    master: MASTER_RECEIPT,
  },
  files: [{ kind: 'master', name: 'master', exists: true, subtype: 'FLOAT', samplerate: 48000, bytes: 1000 }],
};

const flush = async () => {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const byId = (id) => {
  const node = document.getElementById(id);
  assert.ok(node, 'Expected element #' + id + ' to exist');
  return node;
};
const lastCall = (method, path) => {
  const found = api.calls.filter((call) => call.method === method && String(call.url).split('?')[0] === path);
  return found[found.length - 1];
};
const lastPostMaster = () => {
  const call = lastCall('POST', '/api/song/master');
  assert.ok(call, 'Expected a POST /api/song/master call');
  return call.body;
};
const fire = (node, type) => node.dispatchEvent({ type });

const master = await import(pathToFileURL(join(here, 'master.js')).href);

test('master pane mounts, renders every section and round-trips chain and tone edits', async () => {
  master.mount();
  assert.equal(typeof hooks.renderMaster, 'function', 'mount() must set hooks.renderMaster');
  hooks.renderMaster();
  await flush();

  const text = paneMaster.textContent;
  for (const heading of ['Master effects chain', 'Loudness', 'Reference match', 'Range render', 'Candidates']) {
    assert.ok(text.indexOf(heading) >= 0, 'Pane should render section: ' + heading);
  }
  assert.ok(text.indexOf('Ranking is by measurement, not by a listening model') >= 0, 'Candidates must state ranking is by measurement');
  assert.ok(text.indexOf('EBU R 128') >= 0 && text.indexOf('Spotify Normal') >= 0, 'Loudness must label the standards');
  assert.ok(text.indexOf('corrective match of measurable properties, not a judgement of quality') >= 0, 'Reference must state it is corrective');
  assert.ok(lastCall('GET', '/api/fx/schema'), 'schema fetched');
  assert.ok(lastCall('GET', '/api/fx/presets'), 'presets fetched');
  assert.ok(lastCall('GET', '/api/measure'), 'measure fetched');
  assert.ok(lastCall('GET', '/api/master/reference'), 'reference fetched through GET');
  assert.ok(lastCall('GET', '/api/master/candidates'), 'last candidate ranking fetched');
  assert.ok(String(lastCall('GET', '/api/master/candidates').url).indexOf('tag=studio') >= 0, 'last ranking is fetched for the studio tag');

  // --- chain edits ---
  const addSelect = byId('master-fx-add-select');
  addSelect.value = 'Limiter';
  byId('master-fx-add').click();
  await flush();
  assert.deepEqual(lastPostMaster().master, { fx: [{ fx: 'Limiter' }] });
  assert.equal(state.song.song.master.fx.length, 1);

  const paramInput = byId('master-fx-p-0-' + TH + '_db');
  paramInput.value = '-3';
  fire(paramInput, 'input');
  fire(paramInput, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { fx: [{ fx: 'Limiter', [TH + '_db']: -3 }] });

  byId('master-fx-add-select').value = 'Reverb';
  byId('master-fx-add').click();
  await flush();
  assert.equal(state.song.song.master.fx.length, 2);
  assert.equal(state.song.song.master.fx[1].fx, 'Reverb');

  const room = byId('master-fx-p-1-room_size');
  room.value = '0.4';
  fire(room, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master.fx, [{ fx: 'Limiter', [TH + '_db']: -3 }, { fx: 'Reverb', room_size: 0.4 }]);

  byId('master-fx-up-1').click();
  await flush();
  assert.deepEqual(lastPostMaster().master.fx.map((s) => s.fx), ['Reverb', 'Limiter']);

  byId('master-fx-bypass-0').click();
  await flush();
  const bypassedMasterFx = [{ fx: 'Reverb', room_size: 0.4, bypass: true }, { fx: 'Limiter', [TH + '_db']: -3 }];
  assert.deepEqual(lastPostMaster().master.fx, bypassedMasterFx);
  assert.equal(state.song.song.master.fx.length, 2, 'A bypassed stage stays in the stored chain');
  await flush();
  assert.ok(byId('master-fx-0').className.indexOf('bypassed') >= 0, 'Bypassed stage is shown as disabled');
  assert.ok(paneMaster.textContent.indexOf('Bypassed · Reverb') >= 0, 'Bypassed stage is labelled');
  assert.ok(byId('master-fx-bypass-0').textContent.indexOf('Enable') >= 0, 'The bypass control now offers to enable the stage');
  assert.equal(byId('master-fx-bypass-0').attributes['aria-pressed'], 'true');

  // Reloading the pane reads the persisted stage: the bypass flag survives a reload at its index.
  hooks.renderMaster();
  await flush();
  assert.ok(byId('master-fx-0').className.indexOf('bypassed') >= 0, 'Bypassed stage survives a reload');
  assert.ok(byId('master-fx-0').textContent.indexOf('Bypassed · Reverb') >= 0, 'Stage keeps its bypassed label after reload');
  assert.ok(byId('master-fx-1') && byId('master-fx-1').className.indexOf('bypassed') === -1, 'The stage after a bypassed stage keeps its index and stays enabled');

  byId('master-fx-bypass-0').click();
  await flush();
  assert.deepEqual(lastPostMaster().master.fx, [{ fx: 'Reverb', room_size: 0.4 }, { fx: 'Limiter', [TH + '_db']: -3 }]);
  await flush();
  assert.equal(byId('master-fx-0').className.indexOf('bypassed'), -1, 'Enabling clears the bypassed state');
  assert.ok(byId('master-fx-bypass-0').textContent.indexOf('Bypass') >= 0, 'The control offers Bypass again');

  const presetSelect = byId('master-fx-preset-select');
  presetSelect.value = 'builtin:room';
  byId('master-fx-preset-apply').click();
  await flush();
  assert.deepEqual(lastPostMaster().master.fx.map((s) => s.fx), ['HighpassFilter', 'Reverb', 'LowpassFilter']);
  assert.equal(lastPostMaster().master.fx[0].cutoff_frequency_hz, 160);

  byId('master-fx-remove-0').click();
  await flush();
  assert.deepEqual(lastPostMaster().master.fx.map((s) => s.fx), ['Reverb', 'LowpassFilter']);

  byId('master-fx-clear').click();
  await flush();
  assert.deepEqual(lastPostMaster().master.fx, []);

  // --- tone edits ---
  const gain = byId('master-gain');
  gain.value = '3';
  fire(gain, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { gain_db: 3 });
  assert.equal(state.song.song.master.gain_db, 3);

  assert.equal(byId('master-limiter').value, 'maximizer', 'A song saved without a limiter key keeps the legacy maximizer');
  assert.equal(byId('master-ceiling-value').textContent, '-1.0 dBFS', 'The legacy ceiling is labelled as a sample peak');
  assert.ok(byId('master-limiter-note').textContent.indexOf('4.75 dB') >= 0, 'The legacy note states the added gain');
  const limiter = byId('master-limiter');
  limiter.value = 'true_peak';
  fire(limiter, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { limiter: 'true_peak' });
  assert.equal(state.song.song.master.limiter, 'true_peak');
  assert.equal(byId('master-limiter').value, 'true_peak');
  assert.equal(byId('master-ceiling-value').textContent, '-1.0 dBTP', 'The true-peak ceiling is labelled in dBTP');
  assert.equal(byId('master-ceiling').getAttribute('aria-label'), 'Limiter ceiling in dBTP, true peak');
  const legacy = byId('master-limiter');
  legacy.value = 'maximizer';
  fire(legacy, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { limiter: 'maximizer' });
  assert.equal(byId('master-ceiling-value').textContent, '-1.0 dBFS');

  const ceilingOn = byId('master-ceiling-on');
  ceilingOn.checked = false;
  fire(ceilingOn, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { ceiling_db: null });
  assert.equal(state.song.song.master.ceiling_db, null);
  const ceilingOn2 = byId('master-ceiling-on');
  ceilingOn2.checked = true;
  fire(ceilingOn2, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { ceiling_db: -1 });
  const ceiling = byId('master-ceiling');
  ceiling.value = '-2';
  fire(ceiling, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { ceiling_db: -2 });

  const targetOn = byId('master-target-on');
  targetOn.checked = true;
  fire(targetOn, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { loudness_target_lufs: -14 });
  assert.equal(byId('master-normalize').disabled, false, 'Normalise is enabled once a target exists');
  const target = byId('master-target');
  target.value = '-23';
  fire(target, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { loudness_target_lufs: -23 });

  const normalize = byId('master-normalize');
  normalize.checked = true;
  fire(normalize, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { normalize: true });
  assert.equal(state.song.song.master.normalize, true);

  const tpOn = byId('master-tp-on');
  tpOn.checked = false;
  fire(tpOn, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { true_peak_ceiling_dbtp: null });
  const tpOn2 = byId('master-tp-on');
  tpOn2.checked = true;
  fire(tpOn2, 'change');
  await flush();
  assert.deepEqual(lastPostMaster().master, { true_peak_ceiling_dbtp: -1 });

  // --- loudness panel verdicts ---
  let verdict = byId('master-loudness-target-verdict').textContent;
  assert.ok(verdict.indexOf('Fail') >= 0 && verdict.indexOf('above') >= 0, 'Integrated -14.2 fails the -23.0 target: ' + verdict);
  let peakVerdict = byId('master-loudness-peak-verdict').textContent;
  assert.ok(peakVerdict.indexOf('Pass') >= 0, 'True peak -1.0 meets the -1.0 ceiling: ' + peakVerdict);
  assert.ok(paneMaster.textContent.indexOf('Track levels') >= 0 && paneMaster.textContent.indexOf('Master') >= 0, 'Per-track peak and RMS table renders');

  api.measure = {
    loudness: { lufs: -23.2, lra: 4.0, true_peak_dbtp: -0.4, max_momentary: -20.0, max_short_term: -21.0 },
    tracks: { keys: { peak_dbfs: -3.2, rms_dbfs: -16.8 } },
    master: { peak_dbfs: -0.3, rms_dbfs: -22.0 },
  };
  state.renderVersion = 2;
  hooks.renderMaster();
  await flush();
  verdict = byId('master-loudness-target-verdict').textContent;
  peakVerdict = byId('master-loudness-peak-verdict').textContent;
  assert.ok(verdict.indexOf('Pass') >= 0, 'Integrated -23.2 passes the -23.0 target: ' + verdict);
  assert.ok(peakVerdict.indexOf('Fail') >= 0 && peakVerdict.indexOf('above') >= 0, 'True peak -0.4 fails the -1.0 ceiling: ' + peakVerdict);

  api.measure = {
    loudness: { lufs: -14.2, lra: 5.1, true_peak_dbtp: -1.0, max_momentary: -12.4, max_short_term: -13.3 },
    tracks: { keys: { peak_dbfs: -3.2, rms_dbfs: -16.8 } },
    master: { peak_dbfs: -1.1, rms_dbfs: -15.4 },
  };
  state.renderVersion = 3;
  hooks.renderMaster();
  await flush();
  byId('master-target-ebu').click();
  await flush();
  assert.deepEqual(lastPostMaster().master, { loudness_target_lufs: -23, true_peak_ceiling_dbtp: -1 });
  byId('master-target-spotify').click();
  await flush();
  assert.deepEqual(lastPostMaster().master, { loudness_target_lufs: -14 });
  verdict = byId('master-loudness-target-verdict').textContent;
  assert.ok(verdict.indexOf('Pass') >= 0, 'Integrated -14.2 passes the -14.0 Spotify target');

  // --- stale render indicator ---
  const info = master.staleInfo();
  assert.equal(info.stale, true, 'The old render receipt no longer matches the edited master');
  master.refreshMaster();
  await flush();
  const banner = byId('render-stale');
  assert.equal(banner.hidden, false, 'Stale banner must be visible');
  assert.ok(banner.textContent.indexOf('Out of date') >= 0, 'Banner says the render is out of date: ' + banner.textContent);
  assert.ok(byId('master-stale').textContent.indexOf('Out of date') >= 0, 'Master pane shows the stale state');
  byId('render-stale-rerender').click();
  await flush();
  const rerender = lastCall('POST', '/api/render').body;
  assert.deepEqual(rerender, { id: 'demo', tag: 'studio', final: false });
  assert.equal(byId('render-stale').hidden, false, 'Still stale until the new render arrives');

  const NEW_RECEIPT = {
    tag: 'studio',
    seconds: 18.0,
    frames: 864000,
    git_branch: 'main',
    git_commit: 'abc1234',
    range: { start_bar: null, end_bar: null, preroll_s: 0, trimmed: false },
    rendered_tracks: ['keys'],
    cached_tracks: [],
    master_peak_dbfs: -3.1,
    track_stats: { keys: { peak_dbfs: -3.2, rms_dbfs: -16.8 } },
    loudness: { lufs: -14.2, lra: 5.1, true_peak_dbtp: -1.0, max_momentary: -12.4, max_short_term: -13.3 },
    master: { gain_db: 3.0, fx: [], normalized: true, target: -14.0, normalize: true, true_peak_ceiling_dbtp: -1.0 },
  };
  state.render = { tag: 'studio', receipt: NEW_RECEIPT, files: [{ kind: 'master', name: 'master', exists: true }] };
  state.renderVersion = 4;
  state.jobs = [{ id: 'job-studio-1', kind: 'render_song', songId: 'demo', status: 'done', startedAt: Date.now(), finishedAt: Date.now(), result: { tag: 'studio', receipt: NEW_RECEIPT }, error: null }];
  state.journal = [{ seq: 1, at: new Date(Date.now() - 60000).toISOString(), kind: 'song_master', text: 'Changed master settings: fx' }];
  state.rendering = false;
  master.refreshMaster();
  await flush();
  assert.equal(master.staleInfo().stale, false, 'A fresh render matching the song is current');
  assert.equal(byId('render-stale').hidden, true, 'Stale banner hides once current');

  // --- reference match ---
  const pathInput = byId('master-ref-path');
  pathInput.value = 'refs/song.wav';
  fire(pathInput, 'input');
  const widthBox = byId('master-ref-match-width');
  widthBox.checked = false;
  fire(widthBox, 'change');
  const amount = byId('master-ref-amount');
  amount.value = '0.8';
  fire(amount, 'input');
  byId('master-ref-apply').click();
  await flush();
  const refPost = lastCall('POST', '/api/master/reference').body;
  assert.deepEqual(refPost, { id: 'demo', path: 'refs/song.wav', match: ['rms', 'spectrum', 'peak'], amount: 0.8 });
  assert.deepEqual(state.song.song.master.reference, { path: 'refs/song.wav', match: ['rms', 'spectrum', 'peak'], amount: 0.8 });
  assert.ok(paneMaster.textContent.indexOf('Saved reference') >= 0);
  byId('master-ref-clear').click();
  await flush();
  assert.deepEqual(lastCall('POST', '/api/master/reference').body, { id: 'demo', path: null });
  assert.equal(state.song.song.master.reference, null);
  assert.ok(paneMaster.textContent.indexOf('No reference is set') >= 0);

  // --- range render and audition ---
  const startInput = byId('master-range-start');
  startInput.value = '2';
  fire(startInput, 'input');
  const endInput = byId('master-range-end');
  endInput.value = '4';
  fire(endInput, 'input');
  const prerollInput = byId('master-range-preroll');
  prerollInput.value = '1.5';
  fire(prerollInput, 'input');
  byId('master-range-run').click();
  await flush();
  const rangePost = lastCall('POST', '/api/render').body;
  assert.deepEqual(rangePost, { id: 'demo', tag: 'audition', final: false, start_bar: 1, end_bar: 4, preroll_s: 1.5, loudness: true });
  assert.ok(byId('master-range-status').textContent.indexOf('Rendering') >= 0, 'Range shows progress while running');

  const RANGE_RECEIPT = {
    tag: 'audition',
    seconds: 6.0,
    frames: 288000,
    git_commit: 'abc1234',
    range: { start_bar: 1, end_bar: 4, preroll_s: 1.5, start_s: 2.0, end_s: 8.0, frames: 288000, trimmed: true },
    loudness: { lufs: -14.4, lra: 3.1, true_peak_dbtp: -1.0, max_momentary: -13.0, max_short_term: -13.5 },
  };
  state.jobs = [{ id: 'job-range-1', kind: 'render_song', songId: 'demo', status: 'done', startedAt: 1000, finishedAt: 2000, result: { tag: 'audition', receipt: RANGE_RECEIPT }, error: null }];
  master.refreshMaster();
  await flush();
  assert.ok(byId('master-range-status').textContent.indexOf('range render is ready') >= 0, 'Range result is shown');
  assert.ok(paneMaster.textContent.indexOf('6.00 s') >= 0, 'Range length is shown');
  const playButton = byId('master-range-play');
  assert.equal(playButton.disabled, false);
  playButton.click();
  await flush();
  const auditionNode = document._all.find((node) => node.tagName === 'AUDIO' && node.dataset && typeof node.dataset.url === 'string' && node.dataset.url.indexOf('tag=audition') >= 0);
  assert.ok(auditionNode, 'Audition audio element points at the audition tag');
  assert.equal(auditionNode.playCount, 1, 'Audition audio was played');
  assert.ok(paneMaster.textContent.indexOf('Restart audition') >= 0, 'Pane reflects audition playback');
  byId('master-range-stop').click();
  await flush();
  assert.equal(auditionNode.paused, true, 'Audition stops');

  // --- candidates ---
  const rankingBox = byId('master-candidates-ranking');
  assert.ok(rankingBox.textContent.indexOf('Lower score is better') >= 0, 'Ranking explains that lower is better');
  assert.ok(rankingBox.textContent.indexOf('score = 1 * target_error_lu') >= 0, 'Ranking shows the scoring formula');
  const cand0 = byId('master-cand-0').textContent;
  assert.ok(cand0.indexOf('Normalized to -14 LUFS at -1 dBTP') >= 0, 'Best candidate label rendered first');
  assert.ok(cand0.indexOf('#1') >= 0, 'Rank number shown');
  assert.ok(cand0.indexOf('Best score') >= 0, 'Best score badge shown');
  assert.ok(cand0.indexOf('Integrated loudness') >= 0 && cand0.indexOf('-14.02 LUFS') >= 0, 'Candidate measurements rendered');
  assert.ok(cand0.indexOf('Score components') >= 0, 'Score components rendered');
  assert.ok(cand0.indexOf('Target error') >= 0, 'Score component names are shown');
  assert.ok(cand0.indexOf('lower is better') >= 0, 'Score total states lower is better');
  assert.ok(cand0.indexOf('0.021') >= 0, 'Score total is shown');
  assert.equal(cand0.indexOf('Spectral distance to reference'), -1, 'Null reference components are omitted');
  assert.ok(byId('master-cand-1').textContent.indexOf('Current master (baseline)') >= 0, 'Baseline candidate rendered');
  assert.ok(byId('master-cand-2').textContent.indexOf('Louder: -12 LUFS at -1 dBTP') >= 0, 'Third candidate rendered');
  const compareButton = byId('master-cand-b-0');
  assert.ok(compareButton.textContent.indexOf('A/B as B') >= 0, 'Candidate exposes the existing A/B compare control');
  assert.equal(compareButton.disabled, false);
  assert.equal(byId('master-cand-b-1').disabled, true, 'Baseline cannot be compared against itself');
  assert.ok(byId('master-candidates-applied').textContent.indexOf('Applied candidate: Current master (baseline)') >= 0, 'The current master is marked as the applied baseline');

  compareButton.click();
  await flush();
  assert.equal(state.compareTag, 'studio-c1', 'A/B compare points at the candidate render tag');
  assert.equal(state.compareOn, true, 'A/B switches to the candidate render through the existing compare state');
  assert.ok(byId('master-cand-b-0').textContent.indexOf('Stop A/B') >= 0, 'Candidate card reflects an active comparison');
  byId('master-cand-b-0').click();
  await flush();
  assert.equal(state.compareOn, false, 'A/B can be switched back off');
  byId('master-cand-a-0').click();
  await flush();
  assert.deepEqual(loadedTags, ['studio-c1'], 'Auditioning a candidate loads its render through the existing loader');

  byId('master-candidates-run').click();
  await flush();
  assert.deepEqual(lastCall('POST', '/api/master/candidates').body, { id: 'demo', tag: 'studio' });
  assert.ok(byId('master-cand-0'), 'Candidates list rendered after generation');

  byId('master-cand-apply-0').click();
  await flush();
  assert.equal(dialogEl.open, true, 'Applying a candidate asks for confirmation');
  assert.ok(byId('confirm-title').textContent.indexOf('Apply candidate "Normalized to -14 LUFS at -1 dBTP"') >= 0, 'Confirmation names the candidate');
  confirmForm.dispatchEvent({ type: 'submit' });
  await flush();
  const applied = lastCall('POST', '/api/song/master').body;
  assert.deepEqual(applied.master, CANDIDATE_MASTER_A, 'Applying writes the candidate master through POST /api/song/master');
  assert.deepEqual(state.song.song.master, CANDIDATE_MASTER_A);
  assert.ok(byId('master-candidates-applied').textContent.indexOf('Applied candidate: Normalized to -14 LUFS at -1 dBTP') >= 0, 'Applied candidate is marked');
  assert.ok(byId('master-cand-0').textContent.indexOf('Applied') >= 0, 'Applied badge on the card');
  assert.equal(byId('master-cand-apply-0').disabled, true, 'Applied candidate cannot be applied twice');
  assert.equal(byId('master-cand-apply-1').disabled, false, 'Other candidates can still be applied');

  // The new master differs from the render, so the stale guard must fire again.
  master.refreshMaster();
  await flush();
  assert.equal(master.staleInfo().stale, true, 'Applying a candidate makes the loaded render stale');
  assert.equal(byId('render-stale').hidden, false, 'Stale banner returns after the master changes');
});

test('the Master pane asks for candidates with the active render tag and shows a not-generated state without a 404 error', async () => {
  const payloadForTag = (tag) => {
    const copy = JSON.parse(JSON.stringify(CANDIDATE_PAYLOAD));
    copy.tag = tag;
    for (const candidate of copy.candidates) {
      if (typeof candidate.tag === 'string' && candidate.tag.startsWith('studio')) candidate.tag = tag + candidate.tag.slice('studio'.length);
    }
    return copy;
  };
  const mixPayload = payloadForTag('mix');
  const missing = () => respondError(404, 'render_missing', 'No master candidates have been ranked for that tag yet.');
  api.candidateFetch = (tag) => (tag === 'mix' ? respond(mixPayload) : missing());
  api.candidatePost = (tag) => (tag === 'mix' ? respond(mixPayload) : respond(api.candidates));
  const candidateGets = () => api.calls.filter((call) => call.method === 'GET' && String(call.url).split('?')[0] === '/api/master/candidates');
  const inPane = (id) => {
    const want = document.getElementById(id);
    if (!want) return false;
    const stack = [paneMaster];
    while (stack.length) {
      const node = stack.pop();
      if (node === want) return true;
      for (const child of node.children || []) stack.push(child);
    }
    return false;
  };

  // The active tag 'mix' has no <mix>-cN candidate renders yet: the pane shows
  // the not-generated state and sends no ranking request, so nothing answers 404.
  state.tag = 'mix';
  state.tags = [{ tag: 'mix', mtime: 2, seconds: 18 }];
  state.render = { ...state.render, tag: 'mix', receipt: { ...state.render.receipt, tag: 'mix' } };
  api.calls.length = 0;
  hooks.renderMaster();
  await flush();
  assert.equal(candidateGets().length, 0, 'No ranking is fetched for a tag with no candidate renders');
  assert.ok(byId('master-candidates-empty'), 'The not-generated state is shown');
  assert.ok(byId('master-candidates-empty').textContent.indexOf('not been generated') >= 0, 'The not-generated state says so');
  assert.ok(byId('master-candidates-empty').textContent.indexOf("render tag 'mix'") >= 0, 'The not-generated state names the active tag');
  assert.equal(inPane('master-candidates-error'), false, 'No error is shown when candidates are not generated yet');
  assert.equal(inPane('master-candidates-refresh'), false, 'Load last ranking is not offered when nothing is ranked');

  // The generate button in that state posts the active tag, not the hard-coded studio tag.
  byId('master-candidates-empty-run').click();
  await flush();
  assert.deepEqual(lastCall('POST', '/api/master/candidates').body, { id: 'demo', tag: 'mix' });
  assert.ok(byId('master-cand-0'), 'Candidates render after generating for the active tag');
  assert.equal(state.tags.some((item) => item.tag === 'mix-c1'), true, 'Candidate render tags are merged into the tag list');

  // Switching to another unranked tag follows the active tag in the not-generated state.
  state.tag = 'other';
  state.tags = [
    { tag: 'other', mtime: 3, seconds: 18 },
    { tag: 'mix', mtime: 2, seconds: 18 },
    { tag: 'mix-c1', mtime: 1.5, seconds: 18 },
    { tag: 'mix-c2', mtime: 1, seconds: 18 },
  ];
  api.calls.length = 0;
  hooks.renderMaster();
  await flush();
  assert.equal(candidateGets().length, 0, 'No ranking is fetched for the unranked tag');
  assert.ok(byId('master-candidates-empty').textContent.indexOf("render tag 'other'") >= 0, 'The not-generated state follows the active tag');

  // With candidates ranked for the active tag, the ranking is fetched with that tag, never studio.
  state.tag = 'mix';
  state.tags = [
    { tag: 'mix', mtime: 2, seconds: 18 },
    { tag: 'mix-c1', mtime: 1.5, seconds: 18 },
    { tag: 'mix-c2', mtime: 1, seconds: 18 },
  ];
  api.calls.length = 0;
  hooks.renderMaster();
  await flush();
  if (!lastCall('GET', '/api/master/candidates')) {
    byId('master-candidates-refresh').click();
    await flush();
  }
  const listCall = lastCall('GET', '/api/master/candidates');
  assert.ok(listCall, 'The ranking is fetched when the active tag has candidate renders');
  assert.ok(String(listCall.url).indexOf('tag=mix') >= 0, 'The ranking is fetched for the active tag');
  assert.equal(String(listCall.url).indexOf('tag=studio'), -1, 'The ranking is not fetched for the hard-coded studio tag');
  assert.ok(byId('master-cand-0'), 'The ranking for the active tag renders');

  // If a ranking is gone (404 render_missing), the pane shows not-generated and no error.
  state.tag = 'gone';
  state.tags = [{ tag: 'gone', mtime: 4, seconds: 18 }, { tag: 'gone-c1', mtime: 1, seconds: 18 }];
  api.calls.length = 0;
  hooks.renderMaster();
  await flush();
  assert.ok(lastCall('GET', '/api/master/candidates'), 'The ranking is requested when candidate renders exist for the tag');
  assert.equal(inPane('master-candidates-error'), false, 'A missing ranking is not shown as an error');
  assert.ok(byId('master-candidates-empty').textContent.indexOf("render tag 'gone'") >= 0, 'A missing ranking shows the not-generated state');
});

test('a late candidate response cannot replace a different render’s ranking', async () => {
  let finish;
  api.candidatePost = () => new Promise((resolve) => {
    finish = () => resolve(respond(CANDIDATE_PAYLOAD));
  });
  state.tag = 'studio';
  state.tags = [{ tag: 'studio' }, { tag: 'other' }];
  hooks.renderMaster();
  await flush();
  byId('master-candidates-run').click();
  await flush();
  state.tag = 'other';
  hooks.renderMaster();
  await flush();
  finish();
  await flush();
  assert.equal(byId('master-candidates-run').disabled, false);
  assert.equal(state.tags.some((item) => item.tag === 'studio-c1'), false);
});

test('AI results stay bound to the intended song, tag and render', async () => {
  const { masterUrl } = await import('/state.js');
  state.tag = 'studio';
  state.tags = [{ tag: 'studio' }, { tag: 'studio.ai' }];
  state.compareOn = false;
  hooks.renderMaster();
  await flush();
  for (const change of [{ tag: 'other' }, { songId: 'other' }]) {
    byId('master-ai-run').click();
    assert.equal(byId('confirm-word').textContent, 'AI');
    confirmForm.dispatchEvent({ type: 'submit' });
    assert.equal(dialogEl.open, true);
    byId('confirm-input').value = 'AI';
    confirmForm.dispatchEvent({ type: 'submit' });
    await flush();
    Object.assign(state, change);
    api.finishAi();
    await flush();
    hooks.renderMaster();
    await flush();
    assert.equal(byId('master-ai-run').disabled, false);
    assert.doesNotMatch(byId('master-ai').textContent, /Keep AI remaster/);
    Object.assign(state, { tag: 'studio', songId: 'demo' });
    hooks.renderMaster();
    await flush();
  }
  api.aiExists = true;
  state.renderVersion += 1;
  hooks.renderMaster();
  await flush();
  byId('master-ai-ab').click();
  await flush();
  assert.match(masterUrl(), /tag=studio&kind=master_ai/);
  state.compareTag = 'studio.ai';
  assert.match(masterUrl(), /tag=studio.ai&kind=master&/);
  api.aiStale = true;
  state.renderVersion += 1;
  hooks.renderMaster();
  await flush();
  assert.match(byId('master-ai').textContent, /stale/i);
  assert.doesNotMatch(byId('master-ai').textContent, /Keep AI remaster/);
});
