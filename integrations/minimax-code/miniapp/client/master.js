import { $, state, audio, enc, h, clear, facts, clamp, setStatus, fmtDb, AI_COMPARE, renderKey } from '/state.js';
import { getJson, postJson } from '/api.js';
import { hooks } from '/hooks.js';
import { startRender, pollJobs } from '/jobs.js';
import { askDialog } from '/dialogs.js';
import * as edits from '/edits.js';
import { held, older } from '/heard.js';
import { queueMasterWrite, queueMasterReferenceWrite } from '/songEdits.js';
import { channelPanel } from '/tools/channel.js';
import { keepFocus, holdForMenu } from '/tools/focus.js';
import { stageName, def as toolDef, loadTable } from '/tools/store.js';
import { word } from '/tools/format.js';

// Master pane: master chain and tone, loudness panel, reference match, range
// render with audition, measured master candidates, and the stale-render guard.
// The engine owns song.json; every edit here goes through POST /api/song/master,
// POST /api/master/reference or POST /api/render and is read back from the reply.

const FULL_TAG = 'studio';
const AUDITION_TAG = 'audition';
const REF_DIMS = ['rms', 'spectrum', 'width', 'peak'];
const TARGET_TOLERANCE = 0.5;
const MASTER_ORDER = ['gain_db', 'ceiling_db', 'limiter', 'low_end', 'tail_pad_s', 'sidechain', 'fx', 'loudness_target_lufs', 'true_peak_ceiling_dbtp', 'normalize', 'reference'];
const MIX_KINDS = new Set([
  'tools_edit',
  'tools_keep',
  'track_update',
  'midi_edit',
  'abc_edit',
  'track_add',
  'track_remove',
  'track_engine',
  'track_fx',
  'track_sends',
  'song_returns',
  'song_set',
  'track_automation',
  'song_master',
  'song_loop',
  'master_reference',
  'midi_ops',
  'undo',
  'redo',
  'snapshot_restore',
  'generate',
]);

const STANDARDS = [
  { key: 'ebu', name: 'EBU R 128', target: -23.0, ceiling: -1.0, detail: '−23.0 LUFS integrated, true peak no higher than −1 dBTP.' },
  { key: 'spotify', name: 'Spotify Normal', target: -14.0, ceiling: null, detail: '−14.0 LUFS integrated. Spotify turns louder music down to its Normal level.' },
];

const MEASURE_ROWS = [
  { label: 'Integrated loudness', unit: 'LUFS', aliases: ['lufs', 'integrated_lufs', 'integrated', 'loudness_lufs', 'loudness'] },
  { label: 'Loudness range', unit: 'LU', aliases: ['lra', 'loudness_range', 'loudness_range_lu', 'loudness_range_lufs'] },
  { label: 'True peak', unit: 'dBTP', aliases: ['true_peak_dbtp', 'true_peak', 'true_peak_dbfs', 'tp_dbtp'] },
  { label: 'Max momentary', unit: 'LUFS', aliases: ['max_momentary', 'max_momentary_lufs', 'momentary_max', 'momentary'] },
  { label: 'Max short-term', unit: 'LUFS', aliases: ['max_short_term', 'max_short_term_lufs', 'short_term_max', 'short_term'] },
  { label: 'Peak', unit: 'dBFS', aliases: ['peak_dbfs', 'peak'] },
  { label: 'RMS', unit: 'dBFS', aliases: ['rms_dbfs', 'rms'] },
  { label: 'Stereo correlation', unit: '', aliases: ['stereo_correlation', 'correlation'] },
  { label: 'Spectral distance to reference', unit: 'dB', aliases: ['spectral_distance_db', 'spectral_distance', 'spectral_distance_to_reference_db', 'reference_spectral_distance_db', 'reference_spectral_distance', 'spectral_distance_to_reference'] },
];

const lib = { schema: undefined, presets: undefined, schemaLoading: false, presetsLoading: false, schemaError: '', presetsError: '' };
const measure = { key: '', data: null, error: '', loading: false, loadingKey: '', seq: 0 };
const refCache = { key: '', loading: false, loadingKey: '', error: '', seq: 0 };
const refForm = { songId: '', path: '', match: REF_DIMS.slice(), amount: 0.5, dirty: false, error: '', saving: false };
const cand = { songId: '', tag: '', list: null, meta: null, error: '', loading: false, loadingKey: '', pendingJob: '', loadKey: '', seq: 0 };
const ai = { songId: '', tag: '', data: null, error: '', loading: false, loadingKey: '', loadKey: '', running: false, runKey: '', prompt: '', seq: 0 };
const range = { songId: '', startBar: 1, endBar: 4, preroll: 2, jobId: '', running: false, error: '', receipt: null, url: '', label: '', prevTag: '' };
const staleBaselines = new Map();

let auditionEl = null;
let banner = null;
let bannerText = null;
let olderMark = null;
let bannerButton = null;
let mounted = false;
let tickTimer = null;
let lastTickSig = '';

// ---- pure helpers ----------------------------------------------------------

function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

export function mixFingerprint(song) {
  if (!song) return '';
  const tracks = {};
  for (const id of Object.keys(song.tracks || {}).sort()) {
    const item = song.tracks[id] || {};
    tracks[id] = {
      kind: item.kind,
      source: item.source,
      engine: item.engine,
      gain_db: item.gain_db,
      pan: item.pan,
      mute: item.mute,
      solo: item.solo,
      sends: item.sends,
      fx: item.fx,
      automation: item.automation,
    };
  }
  return stableStringify({ bpm: song.bpm, bars: song.bars, time_signature: song.time_signature, loop: song.loop, master: song.master, returns: song.returns, tracks });
}

function masterOf() {
  return state.song && state.song.song && state.song.song.master && typeof state.song.song.master === 'object' ? state.song.song.master : null;
}

function numOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function numOrNull(value) {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function fmtLufs(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(1) + ' LUFS' : '–';
}

function formatParam(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value);
  return Number.isInteger(number) ? String(number) : String(Number(number.toFixed(3)));
}

function formatScore(value) {
  const number = Number(value);
  if (typeof value === 'number' && Number.isFinite(number)) return Number.isInteger(number) ? String(number) : number.toFixed(3);
  return String(value);
}

function formatMeasurement(value, unit) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value);
  const text = Number.isInteger(number) ? String(number) : number.toFixed(2);
  return unit ? text + ' ' + unit : text;
}

function humanize(key) {
  return String(key).replace(/_/g, ' ');
}

function hostOf(url) {
  const index = String(url).indexOf('?');
  return index < 0 ? String(url) : String(url).slice(0, index);
}

function rerenderPane() {
  if (state.pane === 'master' && $('pane-master')) renderMaster();
}

function playbackModule() {
  return import('/playback.js').then((mod) => mod).catch(() => null);
}

// ---- master settings -------------------------------------------------------

function masterGroupBusy(songId, currentId) {
  return edits.pendingEntries(songId).some((entry) => entry.id !== currentId && entry.group === 'master') || edits.failures(songId).some((item) => item.group === 'master');
}

async function saveMaster(patch) {
  const songId = state.songId;
  if (!songId || !state.song) return null;
  const entry = queueMasterWrite(songId, patch, {
    onSuccess: async (res, item) => {
      if (state.songId !== songId || !state.song) return;
      if (item.isLatestGroup() && !masterGroupBusy(songId, item.id)) setStatus('Master saved.', false);
      tickStale(true);
    },
    onError: async (error, item) => {
      if (state.songId !== songId) return;
      if (item.isLatestKey()) setStatus('The master settings could not be saved: ' + (error && error.message ? error.message : 'unknown error'), true);
      tickStale(true);
      rerenderPane();
    },
    onSettled: async (item, outcome) => {
      if (outcome && outcome.aborted) return;
      if (state.songId === songId) {
        tickStale(true);
        rerenderPane();
      }
    },
  });
  const outcome = await entry.done;
  return outcome && outcome.ok && outcome.value ? outcome.value.master || null : null;
}

// ---- effects library -------------------------------------------------------

function fxSpec(name) {
  return (Array.isArray(lib.schema) ? lib.schema : []).find((entry) => entry && entry.fx === name) || null;
}

function ensureFxLib() {
  if (lib.schema === undefined && !lib.schemaLoading) void loadSchema();
  if (lib.presets === undefined && !lib.presetsLoading) void loadPresets();
}

async function loadSchema() {
  lib.schemaLoading = true;
  lib.schemaError = '';
  try {
    const data = await getJson('/api/fx/schema');
    const list = Array.isArray(data) ? data : data && Array.isArray(data.schema) ? data.schema : [];
    lib.schema = list.filter((entry) => entry && typeof entry.fx === 'string');
  } catch (error) {
    lib.schema = null;
    lib.schemaError = 'The effect parameter list could not be read: ' + (error && error.message ? error.message : 'unknown error');
  }
  lib.schemaLoading = false;
  rerenderPane();
}

async function loadPresets() {
  lib.presetsLoading = true;
  lib.presetsError = '';
  try {
    const data = await getJson('/api/fx/presets');
    const list = Array.isArray(data) ? data : data && Array.isArray(data.presets) ? data.presets : [];
    lib.presets = list.filter((entry) => entry && typeof entry.name === 'string');
  } catch (error) {
    lib.presets = null;
    lib.presetsError = 'The chain presets could not be read: ' + (error && error.message ? error.message : 'unknown error');
  }
  lib.presetsLoading = false;
  rerenderPane();
}

function activeFx() {
  const master = masterOf();
  return Array.isArray(master && master.fx) ? master.fx.map((stage) => ({ ...stage })) : [];
}

function cleanChain(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item === 'string' && item.trim()) out.push({ fx: item.trim() });
    else if (item && typeof item === 'object' && typeof item.fx === 'string' && item.fx.trim()) out.push({ ...item });
  }
  return out;
}

async function saveFx(next) {
  return saveMaster({ fx: next });
}

async function addStage(name) {
  if (!name) return;
  const chain = activeFx();
  chain.push({ fx: name });
  await saveFx(chain);
}

async function setParam(index, name, value) {
  const chain = activeFx();
  if (!chain[index]) return;
  chain[index] = { ...chain[index], [name]: value };
  await saveFx(chain);
}

async function moveStage(index, delta) {
  const chain = activeFx();
  const target = index + delta;
  if (index < 0 || index >= chain.length || target < 0 || target >= chain.length) return;
  const copy = chain[index];
  chain[index] = chain[target];
  chain[target] = copy;
  await saveFx(chain);
}

async function removeStage(index) {
  const chain = activeFx();
  if (index < 0 || index >= chain.length) return;
  chain.splice(index, 1);
  await saveFx(chain);
}

async function toggleBypass(index) {
  const chain = activeFx();
  if (index < 0 || index >= chain.length) return;
  if (chain[index].bypass === true) delete chain[index].bypass;
  else chain[index].bypass = true;
  await saveFx(chain);
}

async function applyPreset(name) {
  const preset = (Array.isArray(lib.presets) ? lib.presets : []).find((entry) => entry && String(entry.name) === String(name));
  if (!preset) return;
  const stages = cleanChain(preset.chain);
  if (!stages.length) {
    setStatus('That preset has no effect stages.', true);
    return;
  }
  await saveFx(stages);
}

// ---- loudness measurement --------------------------------------------------

function measureKey() {
  return renderKey();
}

async function ensureMeasure(force) {
  if (!state.song || !state.render || !state.tag) return;
  const key = measureKey();
  if (force) {
    measure.key = '';
    measure.data = null;
    measure.error = '';
  }
  if (measure.key === key) return;
  if (measure.loading && measure.loadingKey === key) return;
  const seq = ++measure.seq;
  measure.loading = true;
  measure.loadingKey = key;
  try {
    const data = await getJson('/api/measure?id=' + enc(state.songId) + '&tag=' + enc(state.tag) + '&fresh=1');
    if (seq !== measure.seq) return;
    measure.data = data || null;
    measure.error = '';
    measure.key = key;
  } catch (error) {
    if (seq !== measure.seq) return;
    measure.data = null;
    measure.error = 'The render could not be measured: ' + (error && error.message ? error.message : 'unknown error');
    measure.key = key;
  } finally {
    if (seq === measure.seq) measure.loading = false;
  }
  rerenderPane();
}

// ---- reference match -------------------------------------------------------

function syncRefForm() {
  if (!state.song) return;
  if (refForm.songId === state.songId && refForm.dirty) return;
  const master = masterOf();
  const saved = master && master.reference && typeof master.reference === 'object' ? master.reference : null;
  refForm.songId = state.songId;
  refForm.path = saved && typeof saved.path === 'string' ? saved.path : '';
  refForm.match = saved && Array.isArray(saved.match) && saved.match.length ? REF_DIMS.filter((dim) => saved.match.indexOf(dim) >= 0) : REF_DIMS.slice();
  if (!refForm.match.length) refForm.match = REF_DIMS.slice();
  refForm.amount = saved && numOrNull(saved.amount) !== null ? clamp(Number(saved.amount), 0, 1) : 0.5;
  refForm.error = '';
  refForm.dirty = false;
}

async function ensureReference() {
  if (!state.song || !state.songId) return;
  const key = state.songId;
  if (refCache.key === key || (refCache.loading && refCache.loadingKey === key)) return;
  const seq = ++refCache.seq;
  refCache.loading = true;
  refCache.loadingKey = key;
  try {
    const data = await getJson('/api/master/reference?id=' + enc(key));
    if (seq !== refCache.seq) return;
    const value = data && Object.prototype.hasOwnProperty.call(data, 'reference') ? data.reference : null;
    const master = masterOf();
    if (state.songId === key && master && !refForm.dirty) master.reference = value;
    refCache.key = key;
    refCache.error = '';
  } catch (error) {
    if (seq !== refCache.seq) return;
    refCache.error = error && error.message ? error.message : 'The saved reference could not be read.';
    refCache.key = key;
  } finally {
    if (seq === refCache.seq) refCache.loading = false;
  }
  if (state.songId === key) syncRefForm();
  rerenderPane();
}

async function applyReference() {
  if (!state.song || refForm.saving) return;
  const songId = state.songId;
  const path = String(refForm.path || '').trim();
  const match = REF_DIMS.filter((dim) => refForm.match.indexOf(dim) >= 0);
  const amount = clamp(numOr(refForm.amount, 0), 0, 1);
  if (!path) {
    refForm.error = 'Enter the path of a reference audio file (absolute, or relative to the song folder).';
    rerenderPane();
    return;
  }
  if (!match.length) {
    refForm.error = 'Choose at least one dimension to match: rms, spectrum, width or peak.';
    rerenderPane();
    return;
  }
  refForm.error = '';
  refForm.saving = true;
  rerenderPane();
  const entry = queueMasterReferenceWrite(songId, { path, match, amount }, {
    onSuccess: async (res, item) => {
      if (state.songId !== songId || !state.song) return;
      const saved = res && Object.prototype.hasOwnProperty.call(res, 'reference') ? res.reference : null;
      refForm.dirty = false;
      refForm.saving = false;
      refForm.path = saved && typeof saved.path === 'string' ? saved.path : '';
      refForm.match = saved && Array.isArray(saved.match) && saved.match.length ? REF_DIMS.filter((dim) => saved.match.indexOf(dim) >= 0) : match;
      refForm.amount = saved && numOrNull(saved.amount) !== null ? clamp(Number(saved.amount), 0, 1) : amount;
      if (item.isLatestGroup() && !masterGroupBusy(songId, item.id)) setStatus('Reference match saved.', false);
      tickStale(true);
    },
    onError: async (error, item) => {
      if (state.songId !== songId) return;
      refForm.saving = false;
      refForm.error = 'The reference could not be saved: ' + (error && error.message ? error.message : 'unknown error');
      if (item.isLatestKey()) setStatus(refForm.error, true);
    },
    onSettled: async (item, outcome) => {
      if (outcome && outcome.aborted) return;
      if (state.songId === songId) {
        tickStale(true);
        rerenderPane();
      }
    },
  });
  const outcome = await entry.done;
  if (!outcome || !outcome.ok) {
    refForm.saving = false;
    rerenderPane();
  }
}

async function clearReference() {
  if (!state.song || refForm.saving) return;
  const songId = state.songId;
  refForm.error = '';
  refForm.saving = true;
  rerenderPane();
  const entry = queueMasterReferenceWrite(songId, { path: null }, {
    onSuccess: async (res, item) => {
      if (state.songId !== songId || !state.song) return;
      refForm.dirty = false;
      refForm.saving = false;
      refForm.songId = '';
      syncRefForm();
      if (item.isLatestGroup() && !masterGroupBusy(songId, item.id)) setStatus('Reference match removed.', false);
      tickStale(true);
    },
    onError: async (error, item) => {
      if (state.songId !== songId) return;
      refForm.saving = false;
      refForm.error = 'The reference could not be removed: ' + (error && error.message ? error.message : 'unknown error');
      if (item.isLatestKey()) setStatus(refForm.error, true);
    },
    onSettled: async (item, outcome) => {
      if (outcome && outcome.aborted) return;
      if (state.songId === songId) {
        tickStale(true);
        rerenderPane();
      }
    },
  });
  const outcome = await entry.done;
  if (!outcome || !outcome.ok) {
    refForm.saving = false;
    rerenderPane();
  }
}

// ---- range render and audition ---------------------------------------------

function fmtBar(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value);
  return Number.isInteger(number) ? String(number) : String(Number(number.toFixed(2)));
}

function syncRangeForm() {
  if (!state.song) return;
  if (range.songId === state.songId) return;
  range.songId = state.songId;
  const bars = Math.max(1, Number(state.song.song && state.song.song.bars) || 1);
  range.startBar = 1;
  range.endBar = Math.min(4, bars);
  range.preroll = 2;
  range.jobId = '';
  range.running = false;
  range.error = '';
  range.receipt = null;
  range.url = '';
  range.label = '';
  range.prevTag = '';
}

function labelForRange(rangeInfo) {
  if (!rangeInfo || typeof rangeInfo !== 'object') return 'part of the song';
  const start = numOrNull(rangeInfo.start_bar);
  const end = numOrNull(rangeInfo.end_bar);
  if (start === null) return 'part of the song';
  return 'bars ' + fmtBar(start + 1) + '–' + fmtBar(end === null ? start + 1 : end);
}

async function startRangeRender() {
  if (!state.song || range.running) return;
  const songId = state.songId;
  const bars = Math.max(1, Number(state.song.song && state.song.song.bars) || 1);
  const startUi = Number(range.startBar);
  const endUi = Number(range.endBar);
  const preroll = Number(range.preroll);
  range.error = '';
  if (!Number.isFinite(startUi) || !Number.isFinite(endUi) || startUi < 1 || endUi < startUi || endUi > bars + 1e-9) {
    range.error = 'Use bars between 1 and ' + bars + ' with the end bar not before the start bar.';
    rerenderPane();
    return;
  }
  if (!Number.isFinite(preroll) || preroll < 0 || preroll > 60) {
    range.error = 'Pre-roll must be between 0 and 60 seconds.';
    rerenderPane();
    return;
  }
  const busy = (state.rendering && state.renderingSong === songId) || (Array.isArray(state.jobs) && state.jobs.some((job) => job && job.kind === 'render_song' && job.songId === songId && job.status === 'running'));
  if (busy) {
    range.error = 'A render is already running; wait for it to finish before rendering a range.';
    rerenderPane();
    return;
  }
  const body = { id: songId, tag: AUDITION_TAG, final: false, start_bar: startUi - 1, end_bar: endUi, preroll_s: preroll, loudness: true };
  range.running = true;
  range.jobId = '';
  range.receipt = null;
  range.url = '';
  range.prevTag = state.tag;
  range.label = 'Bars ' + fmtBar(startUi) + '–' + fmtBar(endUi);
  rerenderPane();
  try {
    const res = await postJson('/api/render', body);
    if (state.songId !== songId) return;
    range.jobId = res && res.job && res.job.id ? String(res.job.id) : '';
    setStatus('Range render started for ' + range.label + '.', false);
    pollJobs();
  } catch (error) {
    range.running = false;
    range.error = 'The range render could not start: ' + (error && error.message ? error.message : 'unknown error');
    setStatus(range.error, true);
  }
  rerenderPane();
}

function observeRange() {
  if (!range.running || !range.jobId) return;
  const jobs = Array.isArray(state.jobs) ? state.jobs : [];
  const job = jobs.find((entry) => entry && entry.id === range.jobId);
  if (!job || job.status === 'running') return;
  range.running = false;
  const sameSong = state.songId === range.songId;
  if (job.status === 'done') {
    const receipt = job.result && job.result.receipt ? job.result.receipt : null;
    range.receipt = receipt;
    const tag = (job.result && job.result.tag) || AUDITION_TAG;
    range.url = '/api/audio?id=' + enc(range.songId) + '&tag=' + enc(tag) + '&kind=master&name=master&v=' + (job.finishedAt || Date.now());
    range.error = '';
    if (sameSong) setStatus('Range audition ready: ' + (range.label || 'range') + '.', false);
  } else {
    range.error = (job.error && job.error.message) || 'The range render failed.';
    if (sameSong) setStatus('The range render failed: ' + range.error, true);
  }
  if (sameSong && state.tag === AUDITION_TAG && range.prevTag && range.prevTag !== AUDITION_TAG && hooks.loadRender) {
    // A render of any tag is loaded as the newest render by jobs.js; put the full render back.
    Promise.resolve(hooks.loadRender(range.prevTag, true)).catch(() => {});
  }
  if (sameSong && state.pane === 'master') renderMaster();
  tickStale(true);
}

function ensureAuditionEl() {
  if (auditionEl) return auditionEl;
  const el = document.createElement('audio');
  el.preload = 'auto';
  el.hidden = true;
  el.addEventListener('ended', () => rerenderPane());
  el.addEventListener('pause', () => rerenderPane());
  if (document.body && typeof document.body.appendChild === 'function') document.body.appendChild(el);
  auditionEl = el;
  return el;
}

async function playAudition() {
  if (!range.url) return;
  const el = ensureAuditionEl();
  if (el.dataset.url !== range.url) {
    el.dataset.url = range.url;
    el.src = range.url;
  }
  const stopButton = $('stop');
  if (stopButton && typeof stopButton.click === 'function') stopButton.click();
  try {
    await el.play();
  } catch (error) {
    setStatus('The range audition could not play: ' + (error && error.message ? error.message : 'unknown error'), true);
  }
  rerenderPane();
}

function stopAudition() {
  if (auditionEl) {
    try {
      auditionEl.pause();
      auditionEl.currentTime = 0;
    } catch (error) {
      console.debug('Could not reset the audition.', error.name);
    }
  }
  rerenderPane();
}

// ---- candidates ------------------------------------------------------------

function candidateTagOf(candidate) {
  if (!candidate || typeof candidate !== 'object') return '';
  const tag = candidate.tag || candidate.render_tag || candidate.audition_tag || candidate.renderTag || (candidate.render && candidate.render.tag) || '';
  return typeof tag === 'string' ? tag.trim() : '';
}

function candidateId(candidate) {
  if (!candidate || typeof candidate !== 'object') return '';
  const id = candidate.id !== undefined ? candidate.id : candidate.key;
  return id === undefined || id === null ? '' : String(id);
}

function candidateLabel(candidate, index) {
  const label = candidate && (candidate.label || candidate.name || candidate.id);
  return label ? String(label) : 'Candidate ' + (index + 1);
}

function extractCandidates(payload) {
  if (!payload) return null;
  if (Array.isArray(payload)) return { list: payload, meta: {} };
  const pools = [
    payload.candidates,
    payload.ranked,
    payload.result && payload.result.candidates,
    payload.result && payload.result.ranked,
    payload.set && payload.set.candidates,
    payload.data && payload.data.candidates,
  ];
  for (const pool of pools) {
    if (Array.isArray(pool)) return { list: pool, meta: payload };
  }
  return null;
}

function mergeCandidateTags(list) {
  if (!Array.isArray(state.tags)) state.tags = [];
  for (const candidate of Array.isArray(list) ? list : []) {
    const tag = candidateTagOf(candidate);
    if (!tag) continue;
    if (!state.tags.some((item) => item && item.tag === tag)) {
      state.tags.push({ tag, mtime: 0, seconds: null, git_commit: null, git_branch: null });
    }
  }
  playbackModule().then((playback) => {
    if (playback && typeof playback.renderCompare === 'function') playback.renderCompare();
  });
}

async function refreshTagsAfterCandidates(songId, tag) {
  try {
    const res = await getJson('/api/tags?id=' + enc(songId) + '&fresh=1');
    if (state.songId === songId && state.tag === tag && res && Array.isArray(res.tags)) state.tags = res.tags;
  } catch (error) {
    console.debug('Using the current candidate tags.', error.message);
  }
  if (state.songId === songId && state.tag === tag) mergeCandidateTags(cand.list || []);
}

function candidateTagsFor(tag) {
  const text = String(tag || '');
  if (!text) return [];
  const pattern = new RegExp('^' + text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-c\\d+$');
  return (Array.isArray(state.tags) ? state.tags : []).filter((item) => item && typeof item.tag === 'string' && pattern.test(item.tag));
}

function hasRankingFor(tag) {
  return candidateTagsFor(tag).length > 0;
}

function candidateKey() {
  const tag = state.tag || '';
  return state.songId + '|' + tag + '|' + (hasRankingFor(tag) ? '1' : '0');
}

function isMissingRankingError(error) {
  return Boolean(error && (error.code === 'render_missing' || /status 404|not been ranked|No master candidates/i.test(String(error.message || ''))));
}

async function ensureCandidatesLast(force) {
  if (!state.song || !state.songId) return;
  const key = candidateKey();
  if (!force && (cand.loadKey === key || (cand.loading && cand.loadingKey === key))) return;
  if (cand.loadKey !== key) {
    cand.loadKey = '';
    cand.list = null;
    cand.meta = null;
    cand.pendingJob = '';
    cand.error = '';
  }
  const songId = state.songId;
  const tag = state.tag || '';
  cand.songId = songId;
  cand.tag = tag;
  // A ranking for a render tag exists only once its `<tag>-c<N>` candidate renders exist.
  // Without them, show the not-generated state rather than asking an API that would answer 404.
  if (!force && !hasRankingFor(tag)) {
    cand.seq += 1;
    cand.list = null;
    cand.meta = null;
    cand.error = '';
    cand.loading = false;
    cand.loadingKey = '';
    cand.loadKey = key;
    rerenderPane();
    return;
  }
  const seq = ++cand.seq;
  cand.loading = true;
  cand.loadingKey = key;
  try {
    const data = await getJson('/api/master/candidates?id=' + enc(songId) + '&tag=' + enc(tag) + '&fresh=1');
    if (seq !== cand.seq || key !== candidateKey()) return;
    const found = extractCandidates(data);
    cand.list = found ? found.list : null;
    cand.meta = found ? found.meta : null;
    cand.error = '';
    if (found) mergeCandidateTags(found.list);
    cand.loadKey = key;
  } catch (error) {
    if (seq !== cand.seq || key !== candidateKey()) return;
    cand.list = null;
    cand.meta = null;
    cand.error = isMissingRankingError(error) ? '' : error && error.message ? error.message : 'The last candidate ranking could not be read.';
    cand.loadKey = key;
  } finally {
    if (seq === cand.seq) {
      cand.loading = false;
      cand.loadingKey = '';
    }
  }
  rerenderPane();
}

async function generateCandidates() {
  if (!state.song || cand.loading) return;
  const songId = state.songId;
  const tag = state.tag || '';
  const seq = ++cand.seq;
  const current = () => seq === cand.seq && state.songId === songId && state.tag === tag;
  cand.loadingKey = candidateKey();
  cand.loading = true;
  cand.error = '';
  cand.pendingJob = '';
  rerenderPane();
  if (!tag) {
    cand.loading = false;
    cand.error = 'Load a render tag before generating master candidates.';
    rerenderPane();
    return;
  }
  try {
    const res = await postJson('/api/master/candidates', { id: songId, tag });
    if (!current()) return;
    const found = extractCandidates(res);
    if (found) {
      cand.songId = songId;
      cand.tag = tag;
      cand.list = found.list;
      cand.meta = found.meta;
      mergeCandidateTags(found.list);
      cand.loadingKey = candidateKey();
      await refreshTagsAfterCandidates(songId, tag);
      if (!current()) return;
      cand.loadKey = candidateKey();
      setStatus('Ranked ' + found.list.length + ' master candidate' + (found.list.length === 1 ? '' : 's') + '.', false);
    } else if (res && res.job && res.job.id) {
      cand.songId = songId;
      cand.tag = tag;
      cand.pendingJob = String(res.job.id);
      setStatus('Rendering master candidates…', false);
      pollJobs();
    } else {
      cand.error = 'The engine returned no candidates.';
    }
  } catch (error) {
    if (!current()) return;
    cand.error = 'The candidates could not be generated: ' + (error && error.message ? error.message : 'unknown error');
    setStatus(cand.error, true);
  } finally {
    if (seq === cand.seq) {
      cand.loading = false;
      cand.loadingKey = '';
      rerenderPane();
    }
  }
}

function observeCandidateJob() {
  if (!cand.pendingJob) return;
  const jobs = Array.isArray(state.jobs) ? state.jobs : [];
  const job = jobs.find((entry) => entry && entry.id === cand.pendingJob);
  if (!job || job.status === 'running') return;
  const songId = cand.songId || state.songId;
  const tag = cand.tag || state.tag || '';
  cand.pendingJob = '';
  if (job.status === 'done') {
    const found = extractCandidates(job.result);
    if (!found) {
      cand.error = 'The engine returned no candidates.';
    } else if (state.songId === songId && (state.tag || '') === tag) {
      cand.list = found.list;
      cand.meta = found.meta;
      cand.error = '';
      mergeCandidateTags(found.list);
      cand.loadKey = candidateKey();
      void refreshTagsAfterCandidates(songId, tag);
      setStatus('Ranked ' + found.list.length + ' master candidate' + (found.list.length === 1 ? '' : 's') + '.', false);
    } else {
      cand.loadKey = '';
    }
  } else {
    cand.error = (job.error && job.error.message) || 'Generating candidates failed.';
    setStatus(cand.error, true);
  }
  rerenderPane();
}

function isCandidateApplied(candidate) {
  const master = masterOf();
  if (!master || !candidate || !candidate.master || typeof candidate.master !== 'object') return false;
  const keys = Object.keys(candidate.master);
  if (!keys.length) return false;
  return keys.every((key) => stableStringify(master[key] === undefined ? null : master[key]) === stableStringify(candidate.master[key] === undefined ? null : candidate.master[key]));
}

function scoreTotal(score) {
  if (score === null || score === undefined) return null;
  if (typeof score === 'number' && Number.isFinite(score)) return score;
  if (typeof score !== 'object' || Array.isArray(score)) return null;
  for (const key of ['total', 'overall', 'combined', 'final', 'score']) {
    if (typeof score[key] === 'number' && Number.isFinite(score[key])) return score[key];
  }
  return null;
}

function flattenScore(score, prefix) {
  const rows = [];
  if (score === null || score === undefined) return rows;
  if (typeof score !== 'object') {
    rows.push([prefix || 'score', score]);
    return rows;
  }
  if (Array.isArray(score)) return rows;
  for (const key of Object.keys(score)) {
    const value = score[key];
    const label = prefix ? prefix + '.' + key : key;
    if (value === null || value === undefined) continue;
    if (typeof value === 'object') rows.push(...flattenScore(value, label));
    else rows.push([label, value]);
  }
  return rows;
}

const SCORE_COMPONENT_LABELS = {
  target_lufs: 'Target loudness',
  target_error_lu: 'Target error',
  target_error_cost: 'Target error cost',
  tp_ceiling_dbtp: 'True-peak ceiling',
  tp_overshoot_db: 'True-peak overshoot',
  tp_overshoot_cost: 'True-peak overshoot cost',
  lra_baseline_lu: 'Baseline loudness range',
  lra_loss_lu: 'Loudness-range loss',
  lra_loss_cost: 'Loudness-range loss cost',
  spectral_distance_db: 'Spectral distance to reference',
  spectral_distance_cost: 'Spectral distance cost',
};
const SCORE_META_KEYS = ['total', 'overall', 'combined', 'final', 'score', 'lower_is_better', 'mode', 'components', 'weights', 'tie_break'];

function scoreComponentLabel(key) {
  return SCORE_COMPONENT_LABELS[key] || humanize(key);
}

function formatScoreComponent(key, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value);
  const lower = String(key).toLowerCase();
  if (lower.slice(-5) === '_cost' || lower === 'score') return formatScore(value);
  const unit = unitFor(key);
  return unit ? formatMeasurement(value, unit) : formatScore(value);
}

function scoreComponentRows(score) {
  const rows = [];
  if (score === null || score === undefined || typeof score !== 'object' || Array.isArray(score)) return rows;
  const components = score.components && typeof score.components === 'object' && !Array.isArray(score.components) ? score.components : null;
  if (!components) {
    return flattenScore(score, '').filter((row) => SCORE_META_KEYS.indexOf(String(row[0]).toLowerCase()) < 0);
  }
  for (const key of Object.keys(components)) {
    const value = components[key];
    if (value === null || value === undefined || typeof value === 'object') continue;
    rows.push([scoreComponentLabel(key), formatScoreComponent(key, value)]);
  }
  return rows;
}

function unitFor(key) {
  const lower = String(key).toLowerCase();
  if (lower.indexOf('lufs') >= 0) return 'LUFS';
  if (lower.indexOf('dbtp') >= 0 || lower.indexOf('true_peak') >= 0) return 'dBTP';
  if (lower.indexOf('dbfs') >= 0) return 'dBFS';
  if (lower.indexOf('db') >= 0) return 'dB';
  if (lower.indexOf('lu') === lower.length - 2) return 'LU';
  return '';
}

function candidateMeasurements(measurements) {
  const rows = [];
  const used = new Set();
  const data = measurements && typeof measurements === 'object' ? measurements : {};
  for (const field of MEASURE_ROWS) {
    let hit = null;
    for (const alias of field.aliases) {
      if (data[alias] !== undefined && data[alias] !== null && typeof data[alias] !== 'object') {
        hit = { key: alias, value: data[alias] };
        break;
      }
    }
    if (!hit) continue;
    rows.push([field.label, typeof hit.value === 'number' ? formatMeasurement(hit.value, field.unit) : String(hit.value) + (field.unit ? ' ' + field.unit : '')]);
    used.add(hit.key);
  }
  for (const nestedKey of Object.keys(data)) {
    const nested = data[nestedKey];
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue;
    for (const key of Object.keys(nested)) {
      const value = nested[key];
      if (value === null || value === undefined || typeof value === 'object') continue;
      const label = humanize(nestedKey) + ' · ' + humanize(key);
      rows.push([label, typeof value === 'number' ? formatMeasurement(value, unitFor(key)) : String(value)]);
    }
    used.add(nestedKey);
  }
  for (const key of Object.keys(data)) {
    if (used.has(key)) continue;
    const value = data[key];
    if (value === null || value === undefined || typeof value === 'object') continue;
    rows.push([humanize(key), typeof value === 'number' ? formatMeasurement(value, unitFor(key)) : String(value)]);
  }
  return rows;
}

const LIMITER_MODES = [
  { value: 'true_peak', label: 'True peak (no boost)', note: 'Leaves everything below the ceiling untouched and only turns down peaks, including peaks between samples.' },
  { value: 'maximizer', label: 'Maximizer' },
  { value: 'fixed_gain', label: 'Turn the whole song down', note: 'Touches no peak. The export is lowered by the one amount that fits its highest peak under the ceiling. While playing, you hear the song untouched.' },
];

function limiterMode(master) {
  return master && (master.limiter === 'true_peak' || master.limiter === 'fixed_gain') ? master.limiter : 'maximizer';
}

// Only the maximizer limits sample peaks; the other two hold true peaks.
const inTruePeak = (mode) => mode !== 'maximizer';

function ceilingText(mode, value) {
  return inTruePeak(mode) ? value.toFixed(1) + ' dBTP' : value.toFixed(1) + ' dBFS';
}

function describeValue(key, value) {
  if (key === 'limiter') return value === 'true_peak' ? 'true-peak limiter' : value === 'fixed_gain' ? 'turn the whole song down' : 'maximizer';
  if (value === null || value === undefined) return 'off';
  if (key === 'fx' && Array.isArray(value)) return value.length ? value.map((stage) => stageName('master', stage)).join(' → ') : 'none';
  if (key === 'reference' && typeof value === 'object') return value.path ? String(value.path) + ' at ' + Number(value.amount || 0).toFixed(2) : 'none';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
  if (typeof value === 'object') return stableStringify(value);
  return String(value);
}

function describeMasterChanges(current, next) {
  const parts = [];
  for (const key of MASTER_ORDER) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) continue;
    const before = current ? current[key] : undefined;
    if (stableStringify(before === undefined ? null : before) === stableStringify(next[key] === undefined ? null : next[key])) continue;
    parts.push(key + ': ' + describeValue(key, before) + ' → ' + describeValue(key, next[key]));
  }
  return parts.join('; ');
}

function describeCandidateMaster(master) {
  if (!master || typeof master !== 'object') return 'No master settings were returned with this candidate.';
  const fx = Array.isArray(master.fx) ? master.fx.map((stage) => stageName('master', stage)) : [];
  const parts = [];
  parts.push('gain ' + fmtDb(numOr(master.gain_db, 0)));
  const mode = limiterMode(master);
  if (master.ceiling_db === null || master.ceiling_db === undefined) parts.push('peak limiter off');
  else if (mode === 'true_peak') parts.push('true-peak limiter at ' + ceilingText(mode, numOr(master.ceiling_db, 0)) + ', no gain boost');
  else if (mode === 'fixed_gain') parts.push('whole song turned down to fit ' + ceilingText(mode, numOr(master.ceiling_db, 0)) + ', peaks untouched');
  else parts.push('maximizer, sample peak ≤ ' + ceilingText(mode, numOr(master.ceiling_db, 0)));
  parts.push('effects: ' + (fx.length ? fx.join(' → ') : 'none'));
  const target = numOrNull(master.loudness_target_lufs);
  parts.push('normalize ' + (master.normalize ? 'on' : 'off') + (target !== null ? ' to ' + target.toFixed(1) + ' LUFS' : ''));
  if (master.true_peak_ceiling_dbtp !== null && master.true_peak_ceiling_dbtp !== undefined) parts.push('true peak ≤ ' + numOr(master.true_peak_ceiling_dbtp, 0).toFixed(1) + ' dBTP');
  if (master.reference && typeof master.reference === 'object' && master.reference.path) {
    const dims = Array.isArray(master.reference.match) && master.reference.match.length ? master.reference.match.join(', ') : REF_DIMS.join(', ');
    parts.push('reference ' + master.reference.path + ' (' + dims + ' at ' + numOr(master.reference.amount, 0).toFixed(2) + ')');
  }
  return 'Master settings: ' + parts.join(' · ') + '.';
}

async function applyCandidate(candidate, index) {
  if (!state.song || !candidate || !candidate.master || typeof candidate.master !== 'object') {
    setStatus('This candidate has no master settings to apply.', true);
    return;
  }
  const label = candidateLabel(candidate, index);
  const changes = describeMasterChanges(masterOf(), candidate.master);
  const ok = await askDialog({
    title: 'Apply candidate "' + label + '"?',
    text: 'This replaces the master settings of the song' + (changes ? ': ' + changes : ' with the values the engine measured') + '. It can be undone with Undo.',
    confirmLabel: 'Apply candidate',
  });
  if (!ok) return;
  const songId = state.songId;
  const entry = queueMasterWrite(songId, candidate.master, {
    key: 'master:candidate',
    onSuccess: async (res, item) => {
      if (state.songId !== songId || !state.song) return;
      if (item.isLatestKey() && !masterGroupBusy(songId, item.id)) setStatus('Applied candidate "' + label + '" to the master.', false);
      tickStale(true);
    },
    onError: async (error, item) => {
      if (state.songId !== songId) return;
      if (item.isLatestKey()) setStatus('The candidate could not be applied: ' + (error && error.message ? error.message : 'unknown error'), true);
    },
  });
  await entry.done;
  rerenderPane();
}

async function auditionAsA(candidate) {
  const tag = candidateTagOf(candidate);
  if (!tag) {
    setStatus('This candidate has no audition render to load.', true);
    return;
  }
  if (state.tag === tag) return;
  if (auditionEl && !auditionEl.paused) stopAudition();
  const playback = await playbackModule();
  if (playback && state.compareOn && typeof playback.setCompare === 'function') playback.setCompare(false);
  if (typeof hooks.loadRender !== 'function') {
    setStatus('The render loader is not available.', true);
    return;
  }
  await Promise.resolve(hooks.loadRender(tag, true)).catch(() => {});
  const again = await playbackModule();
  if (again && typeof again.renderCompare === 'function') again.renderCompare();
  setStatus('Candidate "' + candidateLabel(candidate, 0) + '" is the A side. Use A/B or pick another candidate as B.', false);
  rerenderPane();
}

async function compareCandidateAsB(candidate, index) {
  const tag = candidateTagOf(candidate);
  if (!tag) {
    setStatus('This candidate has no render to compare.', true);
    return;
  }
  if (state.tag === tag) {
    setStatus('This candidate is already the A side (the current render).', false);
    return;
  }
  if (!Array.isArray(state.tags)) state.tags = [];
  if (!state.tags.some((item) => item && item.tag === tag)) state.tags.push({ tag, mtime: 0, seconds: null, git_commit: null, git_branch: null });
  const playback = await playbackModule();
  if (!playback || typeof playback.setCompare !== 'function' || typeof playback.renderCompare !== 'function') {
    setStatus('The compare control is not available.', true);
    return;
  }
  if (state.compareOn) playback.setCompare(false);
  state.compareTag = tag;
  playback.renderCompare();
  if (state.compareTag !== tag) {
    setStatus('The compare list did not accept the candidate render.', true);
    return;
  }
  playback.setCompare(true);
  setStatus('A/B: ' + state.tag + ' versus candidate "' + candidateLabel(candidate, index) + '".', false);
  rerenderPane();
}

// ---- stale render guard ----------------------------------------------------

function latestRenderJob(songId, tag, wantRunning) {
  const jobs = Array.isArray(state.jobs) ? state.jobs : [];
  let best = null;
  for (const job of jobs) {
    if (!job || job.kind !== 'render_song' || job.songId !== songId) continue;
    if (wantRunning) {
      if (job.status !== 'running') continue;
      if (range.jobId && job.id === range.jobId) continue;
    } else {
      if (job.status !== 'done') continue;
      const result = job.result || {};
      const resultTag = result.tag || (result.receipt && result.receipt.tag) || '';
      if (resultTag !== tag) continue;
      const rangeInfo = result.receipt && result.receipt.range;
      if (rangeInfo && rangeInfo.trimmed) continue;
    }
    const started = Number(job.startedAt) || 0;
    if (!best || started > (Number(best.startedAt) || 0)) best = job;
  }
  return best;
}

function isFullRenderRunning() {
  const jobs = Array.isArray(state.jobs) ? state.jobs : [];
  if (jobs.some((job) => job && job.kind === 'render_song' && job.songId === state.songId && job.status === 'running' && job.id !== range.jobId)) return true;
  if (range.running && range.jobId) return false;
  return Boolean(state.rendering && state.renderingSong === state.songId);
}

function resolveBaseline(songId, tag) {
  const key = songId + '|' + tag;
  const stored = staleBaselines.get(key) || null;
  const running = tag === FULL_TAG ? latestRenderJob(songId, tag, true) : null;
  const done = latestRenderJob(songId, tag, false);
  const songFp = state.song && state.song.song ? mixFingerprint(state.song.song) : '';
  if (running) {
    if (stored && stored.jobId === running.id) return stored;
    const baseline = { jobId: running.id, startedAt: Number(running.startedAt) || 0, fingerprint: songFp };
    staleBaselines.set(key, baseline);
    return baseline;
  }
  if (stored) {
    if (stored.jobId) {
      if (done && done.id !== stored.jobId && (Number(done.startedAt) || 0) >= (stored.startedAt || 0)) {
        const baseline = { jobId: done.id, startedAt: Number(done.startedAt) || 0, fingerprint: '' };
        staleBaselines.set(key, baseline);
        return baseline;
      }
      return stored;
    }
    if (done && (Number(done.startedAt) || 0) >= (stored.startedAt || 0) - 2000) {
      const baseline = { jobId: done.id, startedAt: Math.min(stored.startedAt || 0, Number(done.startedAt) || stored.startedAt || 0), fingerprint: stored.fingerprint || '' };
      staleBaselines.set(key, baseline);
      return baseline;
    }
    return stored;
  }
  if (done) {
    const baseline = { jobId: done.id, startedAt: Number(done.startedAt) || 0, fingerprint: '' };
    staleBaselines.set(key, baseline);
    return baseline;
  }
  return null;
}

function masterMismatch(receiptMaster, master) {
  if (!receiptMaster || typeof receiptMaster !== 'object' || !master || typeof master !== 'object') return false;
  const rg = numOrNull(receiptMaster.gain_db);
  const mg = numOrNull(master.gain_db);
  if (rg !== null && mg !== null && Math.abs(rg - mg) > 1e-6) return true;
  if (receiptMaster.fx !== undefined && stableStringify(receiptMaster.fx || []) !== stableStringify(master.fx || [])) return true;
  const rn = receiptMaster.normalize !== undefined ? Boolean(receiptMaster.normalize) : receiptMaster.normalized !== undefined ? Boolean(receiptMaster.normalized) : undefined;
  if (rn !== undefined && rn !== Boolean(master.normalize)) return true;
  if (receiptMaster.target !== undefined) {
    const rt = numOrNull(receiptMaster.target);
    const mt = numOrNull(master.loudness_target_lufs);
    if ((rt === null) !== (mt === null)) return true;
    if (rt !== null && mt !== null && Math.abs(rt - mt) > 1e-6) return true;
  }
  if (receiptMaster.true_peak_ceiling_dbtp !== undefined) {
    const rt = numOrNull(receiptMaster.true_peak_ceiling_dbtp);
    const mt = numOrNull(master.true_peak_ceiling_dbtp);
    if ((rt === null) !== (mt === null)) return true;
    if (rt !== null && mt !== null && Math.abs(rt - mt) > 1e-6) return true;
  }
  return false;
}

export function staleInfo() {
  const rendering = isFullRenderRunning();
  const base = {
    stale: false,
    partial: false,
    candidate: false,
    noRender: false,
    changes: [],
    reasons: [],
    fingerprintChanged: false,
    commitChanged: false,
    masterChanged: false,
    rendering,
    baseline: null,
    songId: state.songId,
    tag: state.tag,
    range: Boolean(range.running && range.songId === state.songId),
    rangeLabel: '',
  };
  if (!state.song || !state.song.song) return { ...base, noRender: true };
  if (!state.render || !state.tag) return { ...base, noRender: true };
  const receipt = state.render.receipt || {};
  const rangeInfo = receipt.range;
  if (rangeInfo && rangeInfo.trimmed) return { ...base, partial: true, rangeLabel: labelForRange(rangeInfo) };
  const candidateTags = (Array.isArray(cand.list) ? cand.list : []).map(candidateTagOf).filter(Boolean);
  if (candidateTags.indexOf(state.tag) >= 0 && state.tag !== FULL_TAG) return { ...base, candidate: true };
  const songId = state.songId;
  const tag = state.tag;
  const baseline = resolveBaseline(songId, tag);
  const currentFp = mixFingerprint(state.song.song);
  const fingerprintChanged = Boolean(baseline && baseline.fingerprint && baseline.fingerprint !== currentFp);
  let changes = [];
  if (baseline && baseline.startedAt > 0) {
    const journal = Array.isArray(state.journal) ? state.journal : [];
    changes = journal.filter((entry) => {
      if (!entry || !MIX_KINDS.has(entry.kind)) return false;
      const at = Date.parse(entry.at);
      return Number.isFinite(at) && at > baseline.startedAt;
    });
  }
  const masterChanged = masterMismatch(receipt.master, masterOf());
  const commitChanged = Boolean(receipt.git_commit && state.song.status && state.song.status.commit && receipt.git_commit !== state.song.status.commit);
  const stale = Boolean(changes.length || fingerprintChanged || masterChanged || (commitChanged && !(baseline && baseline.fingerprint)));
  const reasons = [];
  for (const entry of changes) reasons.push(entry.text || entry.kind);
  if (fingerprintChanged && !changes.length) reasons.push('Song settings changed after this render started');
  if (masterChanged && !changes.length && !fingerprintChanged) reasons.push('Master settings changed since this render');
  if (commitChanged && !reasons.length) reasons.push('The song snapshot (' + state.song.status.commit + ') differs from the render snapshot (' + receipt.git_commit + ')');
  return { ...base, stale, changes, reasons, fingerprintChanged, commitChanged, masterChanged, baseline, currentFp };
}

function requestReRender() {
  if (!state.songId || !state.song) return;
  const key = state.songId + '|' + FULL_TAG;
  staleBaselines.set(key, { jobId: '', startedAt: Date.now(), fingerprint: mixFingerprint(state.song.song) });
  void startRender(false);
  tickStale(true);
}

function onMainPlay() {
  if (auditionEl && auditionEl.paused === false) {
    try {
      auditionEl.pause();
    } catch (error) {
      console.debug('Could not reset the audition.', error.name);
    }
  }
  const info = staleInfo();
  if (info.stale && state.mode === 'master' && !state.compareOn && !(state.liveOk && state.raw && !older() && !held().length)) {
    setStatus('This render is out of date: the song changed after it was made' + (info.reasons.length ? ' (' + info.reasons[0] + ')' : '') + '. Re-render to hear the current mix.', true);
    tickStale(true);
  }
}

function ensureBanner() {
  if (banner) return;
  const transport = document.querySelector('.transport');
  banner = h('div', { id: 'render-stale', class: 'stale-banner', role: 'status', hidden: true });
  bannerText = h('span', { class: 'stale-text' });
  bannerButton = h('button', { type: 'button', id: 'render-stale-rerender', class: 'btn small', text: 'Re-render now', onclick: () => requestReRender() });
  banner.append(bannerText, bannerButton);
  document.addEventListener('pointerdown', (event) => { lastPress = { x: event.clientX, y: event.clientY }; }, { capture: true, passive: true });
  if (transport) transport.append(banner);
  else if (document.body) document.body.append(banner);
  olderMark = h('button', { type: 'button', id: 'render-older', class: 'render-older', hidden: true, onclick: () => setStatus(olderMark.title, false) });
  const renderPick = document.getElementById('tag')?.closest?.('label');
  renderPick?.after?.(olderMark);
  if (audio && typeof audio.addEventListener === 'function') audio.addEventListener('play', onMainPlay);
}

let statusGroup = null;
let paneStale = false;

// The ticker must not tear the pane down under the cursor: replace only the
// render-status group and leave every control the user is touching in place.
function updateMasterStatus() {
  const pane = $('pane-master');
  if (!pane || !statusGroup || statusGroup.parentNode !== pane) return false;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (active && typeof statusGroup.contains === 'function' && statusGroup.contains(active)) return true;
  const next = renderStaleNotice();
  pane.insertBefore(next, statusGroup);
  pane.removeChild(statusGroup);
  statusGroup = next;
  return true;
}

// The banner sits in the transport, above the arrangement and the Mixer. When it appears, changes height or goes,
// the control the musician is using keeps its place on screen, so the next tap lands on the same control. That is the
// focused control, or, where a tap gives a button no focus (Safari), whatever sits under the last press.
let lastPress = null;

export function heldControl() {
  const inContent = (el) => Boolean(el && typeof el.closest === 'function' && el.closest('#workspace, #mixer-view'));
  const active = document.activeElement;
  if (inContent(active)) return active;
  const pressed = lastPress ? document.elementFromPoint(lastPress.x, lastPress.y) : null;
  return inContent(pressed) ? pressed : null;
}

// Live plays the song as it is now, and so does the engine master once the song has moved on from its
// render, so there an older render is normal and only marked by its name. The warning is for what still plays
// or exports that render: the Engine tab's export, and the engine master where the live mix cannot stand in.
const rendersHeard = () => (state.mode !== 'live' && !(state.liveOk && state.raw && !older() && !held().length)) || (state.view !== 'mixer' && state.pane === 'engine');

function markOlder(info) {
  if (!olderMark) return;
  olderMark.hidden = !info;
  if (!info) return;
  const said = 'The song has changed since render ‘' + info.tag + '’. Render again before you export it.';
  olderMark.title = said;
  olderMark.setAttribute('aria-label', said);
}

function updateBanner(info) {
  if (!banner) return;
  const quiet = Boolean(info?.stale) && !rendersHeard();
  markOlder(quiet ? info : null);
  const held = heldControl();
  const before = held ? held.getBoundingClientRect().top : 0;
  fillBanner(quiet ? null : info);
  if (!held || !held.isConnected || before < 0 || before >= window.innerHeight) return;
  const shift = held.getBoundingClientRect().top - before;
  if (shift) window.scrollBy(0, shift);
}

function fillBanner(info) {
  const show = Boolean(info && (info.stale || info.partial || info.candidate));
  banner.hidden = !show;
  if (!show) {
    bannerText.textContent = '';
    bannerButton.hidden = true;
    banner.removeAttribute('title');
    return;
  }
  bannerButton.hidden = info.stale !== true;
  if (info.stale) {
    const reasons = info.reasons || [];
    let summary = '';
    if (reasons.length) summary = ' — ' + reasons[0] + (reasons.length > 1 ? ' (+' + (reasons.length - 1) + ' more)' : '');
    bannerText.textContent = 'Out of date: render \'' + info.tag + '\' was made before the song changed' + summary + '.' + (info.rendering ? ' Saving a new render…' : '');
    banner.setAttribute('title', reasons.join('; '));
    bannerButton.disabled = Boolean(info.rendering);
    bannerButton.textContent = info.rendering ? 'Rendering…' : 'Re-render now';
  } else if (info.partial) {
    bannerText.textContent = 'Range render: showing ' + (info.rangeLabel || 'part of the song') + ' instead of a full master.';
    banner.removeAttribute('title');
  } else if (info.candidate) {
    bannerText.textContent = 'Candidate audition: playing candidate render \'' + info.tag + '\' instead of the main render.';
    banner.removeAttribute('title');
  }
}

function tickStale(force) {
  observeRange();
  observeCandidateJob();
  const info = staleInfo();
  const sig = JSON.stringify({
    song: info.songId,
    tag: info.tag,
    stale: info.stale,
    partial: info.partial,
    candidate: info.candidate,
    noRender: info.noRender,
    rendering: info.rendering,
    reasons: info.reasons,
    seqs: info.changes.map((entry) => entry.seq),
    heard: rendersHeard(),
    range: info.range,
    rangeLabel: info.rangeLabel,
    list: Array.isArray(cand.list) ? cand.list.length : -1,
    pending: cand.pendingJob,
    rangeRunning: range.running,
    rangeJob: range.jobId,
    rangeUrl: range.url,
  });
  if (!force && sig === lastTickSig) return;
  lastTickSig = sig;
  updateBanner(info);
  if (state.pane !== 'master') return;
  // While a render is in flight the pane is left exactly as it is: a job event
  // must never tear down the control the user is dragging. It is rebuilt once
  // the render finishes.
  if (isFullRenderRunning()) {
    paneStale = true;
    return;
  }
  if (force || paneStale || !updateMasterStatus()) renderMaster();
}

export function refreshMaster() {
  tickStale(true);
  if (state.pane === 'master') renderMaster();
}

// ---- pane rendering --------------------------------------------------------

function checkbox(id, checked, labelText, onchange, disabled) {
  const input = h('input', { type: 'checkbox', id, onchange: (event) => onchange(Boolean(event.target.checked)) });
  input.checked = Boolean(checked);
  input.disabled = Boolean(disabled);
  return h('label', { class: 'check master-check', for: id }, input, h('span', { text: labelText }));
}

function renderStaleNotice() {
  const info = staleInfo();
  const group = h('div', { class: 'group master-status-group' }, h('h3', { text: 'Render status' }));
  if (info.noRender) {
    group.append(h('p', { class: 'muted', text: 'No render is loaded for this song yet. Render the song to hear its master.' }));
    return group;
  }
  if (info.stale) {
    const box = h('div', { class: 'master-stale', id: 'master-stale', role: 'alert' });
    box.append(h('strong', { text: 'Out of date: the song changed after render \'' + info.tag + '\' was made.' }));
    if (info.reasons.length) {
      const list = h('ul', { class: 'stale-reasons' });
      for (const reason of info.reasons.slice(0, 6)) list.append(h('li', { text: reason }));
      if (info.reasons.length > 6) list.append(h('li', { text: '+' + (info.reasons.length - 6) + ' more changes' }));
      box.append(list);
    }
    box.append(h('p', { class: 'muted', text: 'Engine master playback keeps playing the old render until a new one finishes. The render is not updated automatically when the song changes.' }));
    box.append(h('div', { class: 'row' }, h('button', { type: 'button', id: 'master-stale-rerender', class: 'btn small primary', text: info.rendering ? 'Rendering…' : 'Re-render now', disabled: info.rendering, onclick: () => requestReRender() })));
    group.append(box);
  } else if (info.partial) {
    group.append(h('p', { class: 'master-stale partial', text: 'Render \'' + info.tag + '\' is a range render (' + (info.rangeLabel || 'part of the song') + '), not the full master.' }));
  } else if (info.candidate) {
    group.append(h('p', { class: 'muted', text: 'Auditioning candidate render \'' + info.tag + '\'. This is not the song\'s main render and is not checked against later song changes.' }));
  } else {
    group.append(h('p', { class: 'muted', text: 'Render \'' + info.tag + '\' is current: nothing in the song has changed since it started.' }));
  }
  group.append(facts([['Render tag', state.tag || '–'], ['Snapshot', (state.song.status && state.song.status.commit) || '–'], ['Loop', state.song.song.loop && state.song.song.loop.enabled ? 'enabled' : 'off']]));
  return group;
}

// What the song's true-peak ceiling does with low notes: the same choice, names and lines as the Limiter's.
function masterLowEnd(master) {
  const spec = toolDef('paw:limit')?.controls.find((c) => c.name === 'low_end');
  if (!spec) {
    void loadTable().then((ready) => { if (ready) rerenderPane(); });
    return [];
  }
  const now = master.low_end || ((state.song.song.sound ?? 1) < toolDef('paw:limit').since ? 'earlier' : spec.values[spec.default]);
  const select = h('select', { id: 'master-low-end', onchange: (event) => { void saveMaster({ low_end: event.target.value }); } });
  for (const value of spec.values) select.append(h('option', { value, text: word(value) }));
  select.value = now;
  return [
    h('div', { class: 'master-row master-row-select' }, h('label', { class: 'master-label', for: 'master-low-end', text: spec.label }), select),
    h('p', { class: 'muted', text: spec.lines[spec.values.indexOf(now)] }),
  ];
}

function renderMasterTone(master) {
  const group = h('div', { class: 'group master-tone' }, h('h3', { text: 'Master' }));
  const gainValue = numOr(master.gain_db, 0);
  const gainOut = h('output', { text: fmtDb(gainValue) });
  const gain = h('input', {
    type: 'range', id: 'master-gain', min: '-60', max: '12', step: '0.5', value: String(gainValue), 'aria-label': 'Master gain in decibels',
    oninput: (event) => { gainOut.textContent = fmtDb(Number(event.target.value)); },
    onchange: (event) => { void saveMaster({ gain_db: Number(event.target.value) }); },
  });
  group.append(h('div', { class: 'master-row' }, h('label', { class: 'master-label', for: 'master-gain', text: 'Gain' }), gain, gainOut));

  const mode = limiterMode(master);
  const modeSelect = h('select', { id: 'master-limiter', onchange: (event) => { void saveMaster({ limiter: event.target.value }); } });
  for (const option of LIMITER_MODES) modeSelect.append(h('option', { value: option.value, text: option.label }));
  modeSelect.value = mode;
  group.append(h('div', { class: 'master-row master-row-select' }, h('label', { class: 'master-label', for: 'master-limiter', text: 'Peak limiter' }), modeSelect));

  const ceilingOn = master.ceiling_db !== null && master.ceiling_db !== undefined && numOrNull(master.ceiling_db) !== null;
  const ceilingValue = ceilingOn ? Number(master.ceiling_db) : -1;
  const ceilingOut = h('output', { id: 'master-ceiling-value', text: ceilingOn ? ceilingText(mode, ceilingValue) : 'off' });
  const ceilingUnit = inTruePeak(mode) ? 'Limiter ceiling in dBTP, true peak' : 'Limiter ceiling in dBFS, sample peak';
  const ceiling = h('input', {
    type: 'range', id: 'master-ceiling', min: '-30', max: '0', step: '0.1', value: String(ceilingValue), 'aria-label': ceilingUnit, disabled: !ceilingOn,
    oninput: (event) => { ceilingOut.textContent = ceilingText(mode, Number(event.target.value)); },
    onchange: (event) => { void saveMaster({ ceiling_db: Number(event.target.value) }); },
  });
  const ceilingToggle = checkbox('master-ceiling-on', ceilingOn, 'Limiter', (checked) => {
    if (checked) void saveMaster({ ceiling_db: numOr(ceiling.value, -1) });
    else void saveMaster({ ceiling_db: null });
  });
  group.append(h('div', { class: 'master-row' }, h('label', { class: 'master-label', for: 'master-ceiling', text: inTruePeak(mode) ? 'Ceiling (true peak)' : 'Ceiling (sample peak)' }), ceiling, ceilingOut));
  group.append(ceilingToggle);
  group.append(h('p', { class: 'muted', id: 'master-limiter-note', text: LIMITER_MODES.find((option) => option.value === mode).note
    || 'Louder, with the loud parts squeezed: the sound of older songs. It adds gain (' + (3.75 - ceilingValue).toFixed(2) + ' dB at this ceiling), compresses above −10 dBFS and limits only sample peaks, so peaks between samples can pass the ceiling.' }));
  if (mode === 'true_peak' && ceilingOn) group.append(...masterLowEnd(master));

  const targetOn = master.loudness_target_lufs !== null && master.loudness_target_lufs !== undefined && numOrNull(master.loudness_target_lufs) !== null;
  const targetValue = targetOn ? Number(master.loudness_target_lufs) : -14;
  const targetOut = h('output', { text: targetOn ? fmtLufs(targetValue) : 'off' });
  const target = h('input', {
    type: 'range', id: 'master-target', min: '-60', max: '0', step: '0.5', value: String(targetValue), 'aria-label': 'Loudness target in LUFS', disabled: !targetOn,
    oninput: (event) => { targetOut.textContent = fmtLufs(Number(event.target.value)); },
    onchange: (event) => { void saveMaster({ loudness_target_lufs: Number(event.target.value) }); },
  });
  group.append(h('div', { class: 'master-row' }, h('label', { class: 'master-label', for: 'master-target', text: 'Loudness target' }), target, targetOut));
  const targetToggle = checkbox('master-target-on', targetOn, 'Target loudness', (checked) => {
    if (checked) void saveMaster({ loudness_target_lufs: numOr(target.value, -14) });
    else void saveMaster({ loudness_target_lufs: null });
  });
  group.append(targetToggle);

  const tpOn = master.true_peak_ceiling_dbtp !== null && master.true_peak_ceiling_dbtp !== undefined && numOrNull(master.true_peak_ceiling_dbtp) !== null;
  const tpValue = tpOn ? Number(master.true_peak_ceiling_dbtp) : -1;
  const tpOut = h('output', { text: tpOn ? tpValue.toFixed(1) + ' dBTP' : 'off' });
  const tp = h('input', {
    type: 'range', id: 'master-tp', min: '-30', max: '0', step: '0.1', value: String(tpValue), 'aria-label': 'True-peak ceiling in dBTP', disabled: !tpOn,
    oninput: (event) => { tpOut.textContent = Number(event.target.value).toFixed(1) + ' dBTP'; },
    onchange: (event) => { void saveMaster({ true_peak_ceiling_dbtp: Number(event.target.value) }); },
  });
  group.append(h('div', { class: 'master-row' }, h('label', { class: 'master-label', for: 'master-tp', text: 'True-peak ceiling' }), tp, tpOut));
  const tpToggle = checkbox('master-tp-on', tpOn, 'Enforce true-peak ceiling', (checked) => {
    if (checked) void saveMaster({ true_peak_ceiling_dbtp: numOr(tp.value, -1) });
    else void saveMaster({ true_peak_ceiling_dbtp: null });
  });
  group.append(tpToggle);

  const normalize = checkbox('master-normalize', Boolean(master.normalize), 'Normalise to target', (checked) => { void saveMaster({ normalize: checked }); }, !targetOn);
  group.append(normalize);
  group.append(h('p', { class: 'muted', text: 'Normalise scales the master to the loudness target and then limits it to the true-peak ceiling. It needs a loudness target; without one it does nothing.' }));
  return group;
}

function renderParam(stage, stageIndex, param) {
  const name = String(param.name);
  const current = stage[name] !== undefined ? stage[name] : param.default;
  const id = 'master-fx-p-' + stageIndex + '-' + name;
  const set = (value) => { void setParam(stageIndex, name, value); };
  if (param.type === 'boolean') return checkbox(id, Boolean(current), name, (checked) => set(checked));
  if (param.type === 'enum') {
    const options = Array.isArray(param.options) ? param.options : [];
    const select = h('select', { id, 'aria-label': name, onchange: (event) => set(event.target.value) });
    for (const option of options) select.append(h('option', { value: String(option), text: String(option) }));
    const text = current === undefined || current === null ? '' : String(current);
    if (text && options.indexOf(text) < 0 && options.indexOf(current) < 0) select.append(h('option', { value: text, text }));
    select.value = text;
    return h('label', { class: 'fx-param fx-param-select', for: id }, h('span', { text: name }), select);
  }
  if (param.type === 'string') {
    const input = h('input', { type: 'text', id, value: current === undefined || current === null ? '' : String(current), 'aria-label': name, onchange: (event) => set(event.target.value) });
    return h('label', { class: 'fx-param fx-param-select', for: id }, h('span', { text: name }), input);
  }
  const min = numOr(param.min, 0);
  const max = numOr(param.max, 1);
  const step = numOr(param.step, 0.01) > 0 ? numOr(param.step, 0.01) : 0.01;
  const value = numOr(current, numOr(param.default, 0));
  const out = h('output', { text: formatParam(value) });
  const input = h('input', {
    type: 'range', id, min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': name,
    oninput: (event) => { out.textContent = formatParam(Number(event.target.value)); },
    onchange: (event) => set(Number(event.target.value)),
  });
  return h('label', { class: 'fx-param', for: id }, h('span', { text: name }), input, out);
}

function renderStage(stage, index, total) {
  const name = String(stage.fx || 'Effect');
  const bypass = stage.bypass === true;
  const spec = fxSpec(name);
  const card = h('div', { class: 'fx-stage' + (bypass ? ' bypassed' : ''), id: 'master-fx-' + index, 'data-fx': name, 'aria-disabled': bypass ? 'true' : null });
  const tools = h('span', { class: 'chips fx-stage-tools' });
  tools.append(
    h('button', { type: 'button', id: 'master-fx-bypass-' + index, class: 'chip', 'aria-pressed': String(bypass), title: bypass ? 'Enable: the engine processes this stage again' : 'Bypass: keep the stage in the chain at this position; the engine skips it', text: bypass ? 'Enable' : 'Bypass', onclick: () => void toggleBypass(index) }),
    h('button', { type: 'button', id: 'master-fx-up-' + index, class: 'chip', text: 'Up', disabled: index === 0, onclick: () => void moveStage(index, -1) }),
    h('button', { type: 'button', id: 'master-fx-down-' + index, class: 'chip', text: 'Down', disabled: index === total - 1, onclick: () => void moveStage(index, 1) }),
    h('button', { type: 'button', id: 'master-fx-remove-' + index, class: 'chip', text: 'Remove', onclick: () => void removeStage(index) }),
  );
  card.append(h('div', { class: 'fx-stage-head' }, h('strong', { class: 'fx-stage-name', text: index + 1 + ' · ' + (bypass ? 'Bypassed · ' : '') + name }), tools));
  if (bypass) {
    card.append(h('p', { class: 'muted', text: 'Kept in the chain at this position; the engine skips it until enabled.' }));
    return card;
  }
  if (!spec) {
    const note = lib.schema === undefined ? 'Loading parameters…' : lib.schema === null ? 'The parameter list could not be loaded.' : 'No parameter list is available for ' + name + '.';
    card.append(h('p', { class: 'muted', text: note }));
    return card;
  }
  const params = h('div', { class: 'fx-params' });
  const list = Array.isArray(spec.params) ? spec.params : [];
  for (const param of list) params.append(renderParam(stage, index, param));
  if (!list.length) params.append(h('p', { class: 'muted', text: 'This effect has no adjustable parameters.' }));
  card.append(params);
  return card;
}

function renderMasterChain(master) {
  const chain = Array.isArray(master.fx) ? master.fx : [];
  const group = h('div', { class: 'group master-chain-group' }, h('h3', { text: 'Master effects chain' }), h('p', { class: 'muted', text: 'Stages run in order from top to bottom. A bypassed stage stays in the chain at its position and the engine skips it.' }));
  if (lib.schema === null || lib.presets === null) {
    const message = lib.schemaError || lib.presetsError || 'The effects library is unavailable.';
    group.append(h('p', { class: 'master-error', id: 'master-fx-error', text: message }));
    group.append(h('div', { class: 'row' }, h('button', {
      type: 'button', id: 'master-fx-retry', class: 'btn small', text: 'Retry loading effects',
      onclick: () => {
        if (lib.schema === null) { lib.schema = undefined; lib.schemaError = ''; }
        if (lib.presets === null) { lib.presets = undefined; lib.presetsError = ''; }
        rerenderPane();
      },
    })));
  }
  if (lib.schema === undefined || lib.presets === undefined) group.append(h('p', { class: 'muted', text: 'Loading effect parameters and presets…' }));
  // The tools are on the Channel above; this list keeps the older effects, at their places in the chain.
  const older = (stage) => !String(stage.fx).startsWith('paw:');
  if (!chain.some(older)) group.append(h('p', { class: 'muted', text: 'No master effects yet. The limiter ceiling above is separate and still applies when it is on.' }));
  const list = h('div', { class: 'fx-chain' });
  chain.forEach((stage, index) => { if (older(stage)) list.append(renderStage(stage, index, chain.length)); });
  if (chain.some(older)) group.append(list);
  const schema = Array.isArray(lib.schema) ? lib.schema : [];
  const addSelect = h('select', { id: 'master-fx-add-select', 'aria-label': 'Effect to add to the master chain' });
  if (!schema.length) addSelect.append(h('option', { value: '', text: 'No effects available' }));
  for (const entry of schema) addSelect.append(h('option', { value: entry.fx, text: entry.fx }));
  addSelect.disabled = !schema.length;
  const addButton = h('button', { type: 'button', id: 'master-fx-add', class: 'btn small', text: 'Add stage', disabled: !schema.length, onclick: () => void addStage(addSelect.value) });
  group.append(h('div', { class: 'row master-fx-add' }, addSelect, addButton));
  const presets = Array.isArray(lib.presets) ? lib.presets : [];
  const presetSelect = h('select', { id: 'master-fx-preset-select', 'aria-label': 'Effect chain preset' });
  if (!presets.length) presetSelect.append(h('option', { value: '', text: 'No presets available' }));
  for (const preset of presets) presetSelect.append(h('option', { value: String(preset.name), text: String(preset.name) }));
  presetSelect.disabled = !presets.length;
  const presetApply = h('button', { type: 'button', id: 'master-fx-preset-apply', class: 'btn small', text: 'Apply preset', disabled: !presets.length, onclick: () => void applyPreset(presetSelect.value) });
  group.append(h('div', { class: 'row master-fx-preset' }, presetSelect, presetApply));
  if (chain.length) group.append(h('div', { class: 'row' }, h('button', { type: 'button', id: 'master-fx-clear', class: 'btn small', text: 'Clear chain', onclick: () => void saveFx([]) })));
  return group;
}

function renderLufsMeter(lufs, target, shortTerm) {
  const LOW = -36;
  const HIGH = -6;
  const pos = (value) => clamp(((value - LOW) / (HIGH - LOW)) * 100, 0, 100);
  const meter = h('div', { class: 'lufs-meter', role: 'img', 'aria-label': 'Integrated loudness ' + fmtLufs(lufs) + (target === null ? '' : ' against a target of ' + target.toFixed(1) + ' LUFS') });
  const track = h('div', { class: 'lufs-track' });
  const fill = h('div', { class: 'lufs-fill' });
  fill.style.left = pos(LOW) + '%';
  fill.style.width = Math.max(0, pos(lufs) - pos(LOW)) + '%';
  track.append(fill);
  if (shortTerm !== null && Number.isFinite(shortTerm)) {
    const st = h('div', { class: 'lufs-short', title: 'Max short-term ' + fmtLufs(shortTerm) });
    st.style.left = pos(shortTerm) + '%';
    track.append(st);
  }
  const marker = h('div', { class: 'lufs-marker', title: 'Integrated ' + fmtLufs(lufs) });
  marker.style.left = pos(lufs) + '%';
  track.append(marker);
  if (target !== null) {
    const line = h('div', { class: 'lufs-target', title: 'Target ' + target.toFixed(1) + ' LUFS' });
    line.style.left = pos(target) + '%';
    track.append(line);
  }
  meter.append(track);
  meter.append(h('div', { class: 'lufs-scale' }, h('span', { text: LOW + ' LUFS' }), h('span', { text: '−24' }), h('span', { text: '−12' }), h('span', { text: HIGH + ' LUFS' })));
  return meter;
}

function renderLoudness(master) {
  const group = h('div', { class: 'group master-loudness' }, h('h3', { text: 'Loudness' }));
  if (!state.render) {
    group.append(h('p', { class: 'muted', text: 'No render to measure yet.' }));
    return group;
  }
  if (measure.error) {
    group.append(h('p', { class: 'master-error', id: 'master-loudness-error', text: measure.error }));
    group.append(h('div', { class: 'row' }, h('button', { type: 'button', id: 'master-loudness-refresh', class: 'btn small', text: 'Retry measurement', onclick: () => void ensureMeasure(true) })));
    return group;
  }
  if (!measure.data) {
    group.append(h('p', { class: 'muted', text: 'Measuring render \'' + state.tag + '\'…' }));
    return group;
  }
  const loud = measure.data.loudness && typeof measure.data.loudness === 'object' ? measure.data.loudness : null;
  const target = master && numOrNull(master.loudness_target_lufs) !== null ? Number(master.loudness_target_lufs) : null;
  const ceiling = master && numOrNull(master.true_peak_ceiling_dbtp) !== null ? Number(master.true_peak_ceiling_dbtp) : null;
  const lufs = loud && numOrNull(loud.lufs) !== null ? Number(loud.lufs) : null;
  const tpRaw = loud ? (loud.true_peak_dbtp !== undefined ? loud.true_peak_dbtp : loud.true_peak_dbfs) : null;
  const tp = numOrNull(tpRaw);
  const shortTerm = loud && numOrNull(loud.max_short_term) !== null ? Number(loud.max_short_term) : null;
  if (lufs === null) {
    group.append(h('p', { class: 'muted', text: 'Render \'' + state.tag + '\' has no loudness measurement. Re-render with loudness on to see LUFS and true peak.' }));
  } else {
    group.append(facts([
      ['Integrated', fmtLufs(lufs)],
      ['Loudness range', loud && numOrNull(loud.lra) !== null ? Number(loud.lra).toFixed(1) + ' LU' : '–'],
      ['Max momentary', loud && numOrNull(loud.max_momentary) !== null ? fmtLufs(loud.max_momentary) : '–'],
      ['Max short-term', shortTerm !== null ? fmtLufs(shortTerm) : '–'],
      ['True peak', tp !== null ? tp.toFixed(1) + ' dBTP' : '–'],
    ]));
    group.append(renderLufsMeter(lufs, target, shortTerm));
    const verdict = h('div', { class: 'loudness-verdict', id: 'master-loudness-verdict' });
    if (target === null) {
      verdict.append(h('p', { id: 'master-loudness-target-verdict' }, h('span', { class: 'tag', text: 'No target' }), ' No loudness target is set; choose one above or use a standard button below.'));
    } else {
      const diff = lufs - target;
      const pass = Math.abs(diff) <= TARGET_TOLERANCE + 1e-9;
      const text = pass
        ? ' Integrated ' + fmtLufs(lufs) + ' is within ±' + TARGET_TOLERANCE.toFixed(1) + ' LU of the ' + target.toFixed(1) + ' LUFS target.'
        : ' Integrated ' + fmtLufs(lufs) + ' is ' + Math.abs(diff).toFixed(1) + ' LU ' + (diff > 0 ? 'above' : 'below') + ' the ' + target.toFixed(1) + ' LUFS target (allowed ±' + TARGET_TOLERANCE.toFixed(1) + ' LU).';
      verdict.append(h('p', { id: 'master-loudness-target-verdict' }, h('span', { class: 'tag ' + (pass ? 'good' : 'bad'), text: pass ? 'Pass' : 'Fail' }), text));
    }
    if (ceiling === null) {
      verdict.append(h('p', { id: 'master-loudness-peak-verdict' }, h('span', { class: 'tag', text: 'No ceiling' }), ' No true-peak ceiling is set.'));
    } else if (tp !== null) {
      const passTp = tp <= ceiling + 1e-9;
      const text = passTp ? ' True peak ' + tp.toFixed(1) + ' dBTP is at or below the ' + ceiling.toFixed(1) + ' dBTP ceiling.' : ' True peak ' + tp.toFixed(1) + ' dBTP is ' + Math.abs(tp - ceiling).toFixed(1) + ' dB above the ' + ceiling.toFixed(1) + ' dBTP ceiling.';
      verdict.append(h('p', { id: 'master-loudness-peak-verdict' }, h('span', { class: 'tag ' + (passTp ? 'good' : 'bad'), text: passTp ? 'Pass' : 'Fail' }), text));
    }
    group.append(verdict);
  }
  group.append(h('div', { class: 'loudness-standards' },
    h('h4', { class: 'master-subhead', text: 'Standards' }),
    facts(STANDARDS.map((standard) => [standard.name, standard.detail])),
    h('p', { class: 'muted', text: 'Pass means integrated loudness within ±' + TARGET_TOLERANCE.toFixed(1) + ' LU of the target and true peak at or below the ceiling.' }),
    h('div', { class: 'row' },
      h('button', { type: 'button', id: 'master-target-ebu', class: 'btn small', text: 'Use EBU R 128 target (−23.0 LUFS, −1 dBTP)', onclick: () => void saveMaster({ loudness_target_lufs: -23.0, true_peak_ceiling_dbtp: -1.0 }) }),
      h('button', { type: 'button', id: 'master-target-spotify', class: 'btn small', text: 'Use Spotify Normal target (−14.0 LUFS)', onclick: () => void saveMaster({ loudness_target_lufs: -14.0 }) }),
    ),
  ));
  const tracks = measure.data.tracks && typeof measure.data.tracks === 'object' ? measure.data.tracks : {};
  const ids = Object.keys(tracks);
  if (ids.length) {
    const body = h('tbody');
    for (const id of ids) {
      const stat = tracks[id] || {};
      body.append(h('tr', null, h('td', { text: id }), h('td', { text: fmtDb(Number(stat.peak_dbfs)) }), h('td', { text: fmtDb(Number(stat.rms_dbfs)) })));
    }
    if (measure.data.master && typeof measure.data.master === 'object') {
      body.append(h('tr', { class: 'master-stat-row' }, h('td', { text: 'Master' }), h('td', { text: fmtDb(Number(measure.data.master.peak_dbfs)) }), h('td', { text: fmtDb(Number(measure.data.master.rms_dbfs)) })));
    }
    group.append(h('h4', { class: 'master-subhead', text: 'Track levels' }), h('div', { class: 'table-wrap' }, h('table', { id: 'master-track-levels' }, h('thead', null, h('tr', null, h('th', { text: 'Track' }), h('th', { text: 'Peak' }), h('th', { text: 'RMS' }))), body)));
  }
  group.append(h('div', { class: 'row' }, h('button', { type: 'button', id: 'master-loudness-refresh', class: 'btn small', text: 'Measure again', onclick: () => void ensureMeasure(true) })));
  return group;
}

function renderReferenceGroup(master) {
  const group = h('div', { class: 'group master-reference' }, h('h3', { text: 'Reference match' }),
    h('p', { class: 'muted', text: 'Matches this master toward a reference recording on the dimensions you tick, by the chosen amount: RMS level, spectrum balance, stereo width and peak level are corrected toward the reference. This is a corrective match of measurable properties, not a judgement of quality — it does not say the reference is better, only that the master is moved toward it.' }));
  const saved = master && master.reference && typeof master.reference === 'object' ? master.reference : null;
  if (saved) {
    group.append(facts([
      ['Saved reference', saved.path || '–'],
      ['Match', Array.isArray(saved.match) && saved.match.length ? saved.match.join(', ') : 'all'],
      ['Amount', numOrNull(saved.amount) !== null ? Number(saved.amount).toFixed(2) : '–'],
    ]));
  } else {
    group.append(h('p', { class: 'muted', text: 'No reference is set for this song.' }));
  }
  if (refCache.error) group.append(h('p', { class: 'master-error', text: refCache.error }));
  const pathInput = h('input', {
    type: 'text', id: 'master-ref-path', value: refForm.path || '', 'data-saved': saved?.path || '', placeholder: 'Absolute path, or a path inside the song folder', spellcheck: 'false',
    oninput: (event) => { refForm.path = event.target.value; refForm.dirty = true; refForm.error = ''; },
  });
  group.append(h('label', { class: 'field', for: 'master-ref-path' }, 'Reference audio file', pathInput));
  const matchRow = h('div', { class: 'row master-ref-dims', role: 'group', 'aria-label': 'Dimensions to match' });
  for (const dim of REF_DIMS) {
    const box = h('input', {
      type: 'checkbox', id: 'master-ref-match-' + dim,
      onchange: (event) => {
        const on = Boolean(event.target.checked);
        refForm.dirty = true;
        refForm.error = '';
        refForm.match = REF_DIMS.filter((item) => (item === dim ? on : refForm.match.indexOf(item) >= 0));
      },
    });
    box.checked = refForm.match.indexOf(dim) >= 0;
    matchRow.append(h('label', { class: 'check master-check', for: 'master-ref-match-' + dim }, box, h('span', { text: dim })));
  }
  group.append(matchRow);
  const amountOut = h('output', { text: Number(refForm.amount).toFixed(2) });
  const amount = h('input', {
    type: 'range', id: 'master-ref-amount', min: '0', max: '1', step: '0.01', value: String(refForm.amount), 'aria-label': 'Reference match amount from 0 to 1',
    oninput: (event) => { refForm.amount = Number(event.target.value); refForm.dirty = true; amountOut.textContent = Number(refForm.amount).toFixed(2); },
  });
  group.append(h('div', { class: 'master-row' }, h('label', { class: 'master-label', for: 'master-ref-amount', text: 'Amount' }), amount, amountOut));
  group.append(h('p', { class: 'muted', text: '0 leaves the master untouched; 1 matches the chosen dimensions fully.' }));
  if (refForm.error) group.append(h('p', { class: 'master-error', id: 'master-ref-error', text: refForm.error }));
  group.append(h('div', { class: 'row' },
    h('button', { type: 'button', id: 'master-ref-apply', class: 'btn small primary', text: refForm.saving ? 'Saving…' : 'Save reference match', disabled: Boolean(refForm.saving), onclick: () => void applyReference() }),
    saved ? h('button', { type: 'button', id: 'master-ref-clear', class: 'btn small', text: 'Remove reference', disabled: Boolean(refForm.saving), onclick: () => void clearReference() }) : null,
  ));
  return group;
}

function renderRangeGroup() {
  const bars = state.song && state.song.song ? Math.max(1, Number(state.song.song.bars) || 1) : 1;
  const group = h('div', { class: 'group master-range' }, h('h3', { text: 'Range render' }),
    h('p', { class: 'muted', text: 'Render only a bar range with pre-roll so a change can be heard without waiting for a full render. Bars here are 1-based and the end bar is included. Pre-roll seconds are rendered before the range so reverb and sidechain state is warm, then trimmed off.' }));
  const startInput = h('input', {
    type: 'number', id: 'master-range-start', min: '1', max: String(bars), step: '1', value: String(range.startBar), 'aria-label': 'First bar of the range',
    oninput: (event) => { range.startBar = event.target.value; range.error = ''; },
  });
  const endInput = h('input', {
    type: 'number', id: 'master-range-end', min: '1', max: String(bars), step: '1', value: String(range.endBar), 'aria-label': 'Last bar of the range',
    oninput: (event) => { range.endBar = event.target.value; range.error = ''; },
  });
  const prerollInput = h('input', {
    type: 'number', id: 'master-range-preroll', min: '0', max: '60', step: '0.5', value: String(range.preroll), 'aria-label': 'Pre-roll in seconds',
    oninput: (event) => { range.preroll = event.target.value; range.error = ''; },
  });
  group.append(h('div', { class: 'range-fields' },
    h('label', { class: 'field', for: 'master-range-start' }, 'From bar', startInput),
    h('label', { class: 'field', for: 'master-range-end' }, 'To bar', endInput),
    h('label', { class: 'field', for: 'master-range-preroll' }, 'Pre-roll (s)', prerollInput),
  ));
  if (range.error) group.append(h('p', { class: 'master-error', id: 'master-range-error', text: range.error }));
  group.append(h('div', { class: 'row' }, h('button', { type: 'button', id: 'master-range-run', class: 'btn small primary', text: range.running ? 'Rendering range…' : 'Render range', disabled: range.running, onclick: () => void startRangeRender() })));
  if (range.running) {
    group.append(h('p', { class: 'muted', id: 'master-range-status', text: 'Rendering ' + (range.label || 'the range') + ' with pre-roll…' }));
  } else if (range.url) {
    const receipt = range.receipt || {};
    const rangeInfo = receipt.range || {};
    const loud = receipt.loudness && typeof receipt.loudness === 'object' ? receipt.loudness : null;
    const rows = [
      ['Audition', range.label || 'range'],
      ['Length', numOrNull(receipt.seconds) !== null ? Number(receipt.seconds).toFixed(2) + ' s' : '–'],
    ];
    if (numOrNull(rangeInfo.start_s) !== null) rows.push(['Range starts at', Number(rangeInfo.start_s).toFixed(2) + ' s']);
    if (loud && numOrNull(loud.lufs) !== null) rows.push(['Integrated', fmtLufs(loud.lufs)]);
    if (loud && numOrNull(loud.true_peak_dbtp) !== null) rows.push(['True peak', Number(loud.true_peak_dbtp).toFixed(1) + ' dBTP']);
    const playing = Boolean(auditionEl && auditionEl.paused === false);
    group.append(
      h('p', { class: 'muted', id: 'master-range-status', text: 'The range render is ready. It is the range only, not the full song.' }),
      facts(rows),
      h('div', { class: 'row audition-row' },
        h('button', { type: 'button', id: 'master-range-play', class: 'btn small primary', text: playing ? 'Restart audition' : 'Play audition', onclick: () => void playAudition() }),
        h('button', { type: 'button', id: 'master-range-stop', class: 'btn small', text: 'Stop', disabled: !playing, onclick: () => stopAudition() }),
        h('span', { class: 'muted', text: 'Plays render tag \'' + AUDITION_TAG + '\'; the main render is unchanged.' }),
      ),
    );
  } else {
    group.append(h('p', { class: 'muted', id: 'master-range-status', text: 'No range render yet.' }));
  }
  return group;
}

function renderCandidate(candidate, index) {
  const label = candidateLabel(candidate, index);
  const id = candidateId(candidate);
  const card = h('article', { class: 'cand', id: 'master-cand-' + index });
  const applied = isCandidateApplied(candidate);
  const rank = numOrNull(candidate.rank) !== null ? numOrNull(candidate.rank) : index + 1;
  const best = rank === 1 || Boolean(cand.meta && ((cand.meta.best !== undefined && String(cand.meta.best) === id) || (cand.meta.winner !== undefined && String(cand.meta.winner) === id) || (cand.meta.best_id !== undefined && String(cand.meta.best_id) === id)));
  const badges = h('span', { class: 'chips cand-badges' });
  if (applied) badges.append(h('span', { class: 'tag good', text: 'Applied' }));
  if (best) badges.append(h('span', { class: 'tag busy', text: 'Best score' }));
  const total = scoreTotal(candidate.score);
  const scoreLower = candidate.score && typeof candidate.score === 'object' && candidate.score.lower_is_better !== undefined
    ? Boolean(candidate.score.lower_is_better)
    : Boolean(cand.meta && cand.meta.ranking && cand.meta.ranking.lower_is_better);
  if (total !== null) badges.append(h('span', { class: 'tag', text: 'score ' + formatScore(total) + (scoreLower ? ' (lower is better)' : '') }));
  card.append(h('div', { class: 'cand-head' }, h('strong', { class: 'cand-label', text: '#' + rank + ' · ' + label }), badges));
  const tag = candidateTagOf(candidate);
  if (tag) card.append(h('p', { class: 'muted cand-tag', text: 'Audition render tag: ' + tag }));
  card.append(h('p', { class: 'muted cand-master', text: describeCandidateMaster(candidate.master) }));
  const measurements = candidateMeasurements(candidate.measurements || {});
  if (measurements.length) {
    const dl = h('dl', { class: 'facts cand-measure' });
    for (const row of measurements) dl.append(h('dt', { text: row[0] }), h('dd', { text: row[1] }));
    card.append(dl);
  }
  const shown = [];
  if (total !== null) shown.push(['Total score' + (scoreLower ? ' (lower is better)' : ''), formatScore(total)]);
  for (const row of scoreComponentRows(candidate.score)) shown.push(row);
  if (shown.length) {
    const dl = h('dl', { class: 'facts cand-score' });
    for (const row of shown) dl.append(h('dt', { text: row[0] }), h('dd', { text: row[1] }));
    card.append(h('h4', { class: 'master-subhead', text: 'Score components' }), dl);
  }
  const isA = Boolean(tag && state.tag === tag);
  const isB = Boolean(state.compareOn && state.compareTag === tag);
  const noTagTitle = 'This candidate has no audition render tag.';
  card.append(h('div', { class: 'row cand-actions' },
    h('button', {
      type: 'button', id: 'master-cand-a-' + index, class: 'btn small', text: isA ? 'Current A side' : 'Audition as A', disabled: !tag || isA,
      title: tag ? 'Load this candidate render as the current render (A side)' : noTagTitle,
      onclick: () => void auditionAsA(candidate),
    }),
    h('button', {
      type: 'button', id: 'master-cand-b-' + index, class: 'btn small', text: isB ? 'Stop A/B' : 'A/B as B', disabled: !tag || isA,
      title: tag ? 'Compare the current render (A) with this candidate (B) using the transport A/B button' : noTagTitle,
      onclick: () => void (isB ? playbackModule().then((playback) => { if (playback && typeof playback.setCompare === 'function') { playback.setCompare(false); rerenderPane(); } }) : compareCandidateAsB(candidate, index)),
    }),
    h('button', {
      type: 'button', id: 'master-cand-apply-' + index, class: 'btn small primary', text: applied ? 'Applied' : 'Apply this master…', disabled: applied || !candidate.master,
      onclick: () => void applyCandidate(candidate, index),
    }),
  ));
  return card;
}

function renderCandidatesGroup() {
  const group = h('div', { class: 'group master-candidates' }, h('h3', { text: 'Candidates' }),
    h('p', { class: 'muted', text: 'The engine renders several master variants of this song, measures each (integrated loudness, loudness range, true peak, peak and RMS level, stereo correlation, and spectral distance to the reference when one is set) and ranks them by the measured score shown on each card. Ranking is by measurement, not by a listening model. It does not judge tone, taste or how the mix translates to small speakers — listen before choosing.' }));
  const list = Array.isArray(cand.list) ? cand.list : [];
  const canLoadLast = hasRankingFor(state.tag) || list.length > 0;
  group.append(h('div', { class: 'row' },
    h('button', { type: 'button', id: 'master-candidates-run', class: 'btn small primary', text: cand.loading ? 'Rendering candidates…' : 'Generate candidates', disabled: Boolean(cand.loading) || !state.tag, onclick: () => void generateCandidates() }),
    canLoadLast ? h('button', {
      type: 'button', id: 'master-candidates-refresh', class: 'btn small', text: 'Load last ranking', disabled: Boolean(cand.loading),
      onclick: () => { cand.loadKey = ''; cand.loading = false; cand.error = ''; void ensureCandidatesLast(true); },
    }) : null,
  ));
  if (cand.error) group.append(h('p', { class: 'master-error', id: 'master-candidates-error', text: cand.error }));
  if (cand.pendingJob) group.append(h('p', { class: 'muted', text: 'Rendering master candidates in the background…' }));
  const ranking = cand.meta && cand.meta.ranking && typeof cand.meta.ranking === 'object' ? cand.meta.ranking : null;
  if (ranking) {
    const block = h('div', { class: 'cand-ranking', id: 'master-candidates-ranking' });
    if (ranking.message) block.append(h('p', { class: 'muted', text: String(ranking.message) }));
    if (ranking.formula) block.append(h('p', { class: 'muted cand-formula', text: 'Formula: ' + String(ranking.formula) }));
    group.append(block);
  }
  if (!list.length) {
    if (!cand.loading && !cand.error && !cand.pendingJob) {
      const tagLabel = state.tag || 'the active render';
      group.append(
        h('div', { class: 'cand-empty', id: 'master-candidates-empty' },
          h('p', { class: 'muted', text: 'Master candidates have not been generated for render tag \'' + tagLabel + '\' yet. Generate them to compare measured master variants.' }),
          h('button', { type: 'button', id: 'master-candidates-empty-run', class: 'btn small primary', text: 'Generate candidates', disabled: !state.tag, onclick: () => void generateCandidates() }),
        ),
      );
    }
    return group;
  }
  let appliedIndex = -1;
  for (let index = 0; index < list.length; index += 1) {
    if (isCandidateApplied(list[index])) { appliedIndex = index; break; }
  }
  group.append(h('p', { class: 'muted', id: 'master-candidates-applied', text: appliedIndex >= 0 ? 'Applied candidate: ' + candidateLabel(list[appliedIndex], appliedIndex) + '.' : 'No candidate is applied: the song\'s master settings match none of these candidates.' }));
  const wrap = h('div', { class: 'cand-list' });
  list.forEach((candidate, index) => wrap.append(renderCandidate(candidate, index)));
  group.append(wrap);
  return group;
}

// ---- optional AI remaster layer (SonicMaster) ------------------------------

function storeAiResult(key, data) {
  ai.songId = state.songId;
  ai.tag = state.tag;
  ai.data = data && typeof data === 'object' ? data : null;
  ai.error = '';
  ai.loadKey = key;
  state.aiComparison = data?.exists && !data.stale
    ? { key, version: data.result?.output_sha256 || state.renderVersion } : null;
  void playbackModule().then((playback) => playback?.renderCompare());
}

async function ensureMasterAi(force) {
  if (!state.song || !state.songId) return;
  const key = renderKey();
  if (ai.running && ai.runKey === key) return;
  if (!force && (ai.loadKey === key || (ai.loading && ai.loadingKey === key))) return;
  const songId = state.songId;
  const tag = state.tag || '';
  if (ai.loadKey !== key) {
    ai.loadKey = '';
    ai.data = null;
    ai.error = '';
    if (ai.songId !== songId) ai.prompt = '';
  }
  if (!tag) {
    storeAiResult(key, null);
    return;
  }
  const seq = ++ai.seq;
  ai.loading = true;
  ai.loadingKey = key;
  try {
    const data = await getJson('/api/master/ai?id=' + enc(songId) + '&tag=' + enc(tag));
    if (seq !== ai.seq || key !== renderKey()) return;
    storeAiResult(key, data);
  } catch (error) {
    if (seq !== ai.seq || key !== renderKey()) return;
    // Reading the last result is best-effort: an older host without the route must keep working.
    storeAiResult(key, null);
  } finally {
    if (seq === ai.seq) {
      ai.loading = false;
      ai.loadingKey = '';
    }
  }
  if (state.songId === songId && state.pane === 'master') renderMaster();
}

async function runMasterAi() {
  if (!state.song || ai.running) return;
  const key = renderKey();
  const songId = state.songId;
  const tag = state.tag || '';
  if (!tag) {
    setStatus('Load a render tag before running the AI remaster.', true);
    return;
  }
  const confirm = await askDialog({
    word: 'AI',
    title: 'Run the AI remaster?',
    text: 'This runs the configured SonicMaster command on renders/' + tag + '/master.wav and regenerates the audio with a generative model. It writes renders/' + tag + '/master.ai.wav; master.wav and the deterministic master are left unchanged. Nothing is scored or ranked, and the studio does not download weights or accept licences.',
    confirmLabel: 'Run AI remaster',
  });
  if (!confirm || key !== renderKey() || ai.running) return;
  const prompt = String(ai.prompt || '').trim();
  ai.seq += 1;
  ai.loading = false;
  ai.loadingKey = '';
  ai.runKey = key;
  ai.running = true;
  ai.error = '';
  rerenderPane();
  try {
    const res = await postJson('/api/master/ai', { id: songId, tag, prompt, confirm });
    if (key !== renderKey()) {
      if (ai.loadKey === key) ai.loadKey = '';
      return;
    }
    storeAiResult(key, res);
    setStatus('AI remaster written to renders/' + tag + '/master.ai.wav; renders/' + tag + '/master.wav is unchanged.', false);
  } catch (error) {
    if (key !== renderKey()) return;
    ai.error = 'The AI remaster did not run: ' + (error && error.message ? error.message : 'unknown error');
    setStatus(ai.error, true);
  } finally {
    ai.running = false;
    ai.runKey = '';
    rerenderPane();
  }
}

async function setAiCompare(on) {
  const tag = state.tag || '';
  if (!tag) return;
  const key = renderKey();
  const playback = await playbackModule();
  if (key !== renderKey() || (on && state.aiComparison?.key !== key)) return;
  if (!playback || typeof playback.setCompare !== 'function' || typeof playback.renderCompare !== 'function') {
    setStatus('The compare control is not available.', true);
    return;
  }
  if (!on) {
    if (state.compareOn) playback.setCompare(false);
    setStatus('Playing the deterministic master (renders/' + tag + '/master.wav).', false);
    rerenderPane();
    return;
  }
  if (state.compareOn) playback.setCompare(false);
  state.compareTag = AI_COMPARE;
  playback.renderCompare();
  if (state.compareTag !== AI_COMPARE) {
    setStatus('The compare list did not accept the AI remaster.', true);
    return;
  }
  playback.setCompare(true);
  setStatus('A/B: playing the AI remaster (renders/' + tag + '/master.ai.wav) instead of the deterministic master.', false);
  rerenderPane();
}

function renderAiGroup() {
  const tag = state.tag || '';
  const group = h('div', { class: 'group master-ai', id: 'master-ai' },
    h('h3', { text: 'AI remaster (experimental)' }),
    h('p', {
      class: 'muted',
      text: 'An optional second mastering layer. It uses SonicMaster to regenerate the audio from renders/' + (tag || '<tag>') + '/master.wav with a generative model rather than applying a measured chain. The result is written to renders/' + (tag || '<tag>') + '/master.ai.wav; master.wav and every other render file are left untouched. It is not scored, ranked or called better — listen and keep whichever you prefer.',
    }),
  );
  const data = ai.loadKey === renderKey() ? ai.data : null;
  const configured = Boolean(data && data.configured);
  if (data && !configured) {
    const install = data.install && typeof data.install === 'object' ? data.install : null;
    group.append(h('p', {
      class: 'muted',
      id: 'master-ai-config',
      text: 'SonicMaster is not configured' + (install && install.env ? ' (' + install.env + ' is not set)' : '') + '. The studio never downloads weights, installs packages or accepts licences. Install SonicMaster, the gated stabilityai/stable-audio-open-1.0 VAE and google/flan-t5-large yourself, then set ' + ((install && install.env) || 'PAWMUSIC_SONICMASTER_CMD') + ' to a command that reads {input} and writes {output}:',
    }));
    if (install && Array.isArray(install.steps) && install.steps.length) {
      const steps = h('ul', { class: 'list', id: 'master-ai-install' });
      for (const step of install.steps) steps.append(h('li', null, h('span', { class: 'muted', text: String(step) })));
      group.append(steps);
    }
  }
  const promptInput = h('textarea', {
    id: 'master-ai-prompt', rows: '2', placeholder: 'Optional text control, for example: warm, gentle glue on the bus.', spellcheck: 'false',
    oninput: (event) => { ai.prompt = event.target.value; },
  });
  promptInput.value = ai.prompt;
  group.append(h('label', { class: 'field', for: 'master-ai-prompt' }, 'Prompt (optional)', promptInput));
  if (ai.error) group.append(h('p', { class: 'master-error', id: 'master-ai-error', text: ai.error }));
  group.append(h('div', { class: 'row' },
    h('button', {
      type: 'button', id: 'master-ai-run', class: 'btn small primary',
      text: ai.running ? 'Running SonicMaster…' : 'Run AI remaster…',
      disabled: Boolean(ai.running || data?.partial) || !tag || !state.song,
      onclick: () => void runMasterAi(),
    }),
  ));
  const result = data && data.result && typeof data.result === 'object' ? data.result : null;
  const exists = Boolean(data && data.exists);
  const active = Boolean(state.compareOn && state.compareTag === AI_COMPARE);
  if (data?.partial) group.append(h('p', { class: 'master-error', text: 'Resolve track errors and render again before mastering.' }));
  if (data?.stale) {
    group.append(h('p', { class: 'muted', text: 'The saved AI remaster is stale. Run it again for this render to enable comparison.' }));
    return group;
  }
  if (exists) {
    const rows = [
      ['AI remaster', ((data && data.output_path) || 'renders/' + tag + '/master.ai.wav')],
      ['Deterministic master', 'renders/' + tag + '/master.wav (unchanged)'],
      ['Prompt', result && result.prompt ? String(result.prompt) : 'none'],
    ];
    if (result && numOrNull(result.seconds) !== null) rows.push(['Length', Number(result.seconds).toFixed(2) + ' s']);
    if (result && numOrNull(result.sample_rate) !== null) rows.push(['Format', String(result.sample_rate) + ' Hz, ' + String(numOr(result.channels, 2)) + ' channel' + (Number(result.channels) === 1 ? '' : 's')]);
    group.append(facts(rows));
    group.append(h('div', { class: 'row master-ai-actions' },
      h('button', {
        type: 'button', id: 'master-ai-ab', class: 'btn small',
        text: active ? 'A/B off (deterministic master)' : 'A/B with deterministic master',
        'aria-pressed': String(active),
        onclick: () => void setAiCompare(!active),
      }),
      h('button', {
        type: 'button', id: 'master-ai-keep-a', class: 'btn small',
        text: 'Keep deterministic master', disabled: !active && state.compareOn,
        onclick: () => void setAiCompare(false),
      }),
      h('button', {
        type: 'button', id: 'master-ai-keep-b', class: 'btn small',
        text: active ? 'Keeping AI remaster' : 'Keep AI remaster', disabled: active,
        onclick: () => void setAiCompare(true),
      }),
    ));
    group.append(h('p', {
      class: 'muted',
      text: 'Both files stay in the render folder: master.wav is never replaced and master.ai.wav remains until you run the layer again. A/B plays the AI remaster through the same player and compare control in the transport.',
    }));
  } else {
    group.append(h('p', { class: 'muted', id: 'master-ai-empty', text: 'No AI remaster has been made for render tag \'' + (tag || '—') + '\' yet.' }));
  }
  return group;
}

export function renderMaster() {
  const pane = $('pane-master');
  if (!pane) return;
  if (edits.deferPaint('master', renderMaster)) {
    paneStale = true;
    return;
  }
  // Same guarantee for every caller (job events, panel switches, error paths):
  // a built pane is never rebuilt while a render is in flight.
  if (isFullRenderRunning() && statusGroup && statusGroup.parentNode === pane) {
    paneStale = true;
    return;
  }
  if (holdForMenu(pane, renderMaster)) return;
  paneStale = false;
  const restoreFocus = keepFocus(pane);
  clear(pane);
  if (!state.song || !state.song.song) {
    pane.append(h('p', { class: 'muted', text: 'Load a song to edit its master.' }));
    return;
  }
  syncRefForm();
  syncRangeForm();
  const master = masterOf() || {};
  ensureFxLib();
  void ensureMeasure(false);
  void ensureReference();
  void ensureCandidatesLast();
  void ensureMasterAi(false);
  statusGroup = renderStaleNotice();
  pane.append(statusGroup);
  pane.append(channelPanel('master'));
  restoreFocus();
  pane.append(renderMasterTone(master));
  pane.append(renderMasterChain(master));
  pane.append(renderLoudness(master));
  pane.append(renderReferenceGroup(master));
  pane.append(renderRangeGroup());
  pane.append(renderCandidatesGroup());
  pane.append(renderAiGroup());
}

export function mount() {
  hooks.renderMaster = renderMaster;
  ensureBanner();
  if (!mounted) {
    mounted = true;
    tickTimer = setInterval(() => tickStale(false), 1000);
    if (tickTimer && typeof tickTimer.unref === 'function') tickTimer.unref();
    tickStale(true);
  }
}
