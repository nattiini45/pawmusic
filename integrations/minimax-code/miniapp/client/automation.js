// Automation envelopes, loop region editing and named sections for the arrangement.
// The module is loaded on demand by studio.js, which calls mount(). It also exports
// the drawing helpers arrangement.js calls while it builds the timeline.

import { $, audio, state, enc, h, clear, timing, clamp, trackIds, track, songEnd, setStatus } from '/state.js';
import { followBounds, position } from '/playback.js';
import { getJson, postJson } from '/api.js';
import { hooks } from '/hooks.js';
import { everyFrame, sizeOf, setText, setNumber, slide } from '/frame.js';
import { table, stageName } from '/tools/store.js';
import { closeSheet } from '/tools/sheet.js';
import * as liveModule from '/live.js';
import * as edits from '/edits.js';
import { queueLoopWrite, queueTrackAutomationWrite, queueSectionsWrite } from '/songEdits.js';

const live = liveModule.live;

const SNAP_MODES = ['beat', 'bar', 'off'];

let mounted = false;
let activeSongId = '';

const automation = new Map();
const loadedTracks = new Set();
const loadingTracks = new Set();
const trackVersions = new Map();
const saveChains = new Map();
const overrides = new Map();
const shownLanes = new Map();

let sections = [];
let savedSections = [];
let sectionsLoaded = false;
let sectionsLoading = false;
let sectionsDirty = false;
let sectionsError = '';
let selectedSectionId = '';
let sectionsOpen = false;

let fxSchema = new Map();
let fxSchemaLoading = false;
let fxSchemaLoaded = false;

let snapMode = 'beat';
let laneViews = [];
const panelViews = [];
let panelResize = null;
const panelMounts = new Map();
const panelParams = new Map();
const readDisabled = new Set();
let currentAxis = { t: null, duration: 1, maxBar: 1, bars: 0 };
let refreshQueued = false;
let stopTicker = null;
let tickerUntil = 0;

let overrideBarEl = null;
let sectionsRulerEl = null;
let sectionsListEl = null;
let sectionsSummaryEl = null;
let sectionsMsgEl = null;
let sectionsRevertBtn = null;
let loopMsgEl = null;
let loopInputs = { start: null, end: null };
let syncTrackMenus = null;

// ---------------------------------------------------------------- pure helpers

export function interpolatePoints(points, bar) {
  if (!Array.isArray(points) || !points.length) return null;
  if (bar <= points[0][0]) return points[0][1];
  const last = points[points.length - 1];
  if (bar >= last[0]) return last[1];
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] <= bar) lo = mid;
    else hi = mid;
  }
  const x0 = points[lo][0];
  const y0 = points[lo][1];
  const x1 = points[hi][0];
  const y1 = points[hi][1];
  if (x1 === x0) return y1;
  return y0 + (y1 - y0) * ((bar - x0) / (x1 - x0));
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

const roundTo = (value, digits) => {
  const factor = Math.pow(10, digits);
  return Math.round(value * factor) / factor;
};

function cssVar(name, fallback) {
  try {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback || '';
  } catch {
    return fallback || '';
  }
}

function normalizePoints(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const point of raw) {
    if (!Array.isArray(point) || point.length !== 2) continue;
    const bar = Number(point[0]);
    const value = Number(point[1]);
    if (!Number.isFinite(bar) || !Number.isFinite(value)) continue;
    out.push([bar, value]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return out;
}

// `chain` is the track's effects, to place a lane that names its tool only.
function normalizeAutomation(raw, chain) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  if (Array.isArray(raw.gain_db)) {
    const points = normalizePoints(raw.gain_db);
    if (points.length) out.gain_db = points;
  }
  if (Array.isArray(raw.pan)) {
    const points = normalizePoints(raw.pan).map((p) => [p[0], clamp(p[1], -1, 1)]);
    if (points.length) out.pan = points;
  }
  if (raw.sends && typeof raw.sends === 'object' && !Array.isArray(raw.sends)) {
    const sends = {};
    for (const [bus, points] of Object.entries(raw.sends)) {
      const clean = normalizePoints(points);
      if (clean.length) sends[String(bus)] = clean;
    }
    if (Object.keys(sends).length) out.sends = sends;
  }
  if (Array.isArray(raw.fx)) {
    const lanes = [];
    for (const entry of raw.fx) {
      if (!entry || typeof entry !== 'object') continue;
      const tool = typeof entry.tool === 'string' && entry.tool ? entry.tool : '';
      const stage = tool && entry.stage === undefined && Array.isArray(chain) ? chain.findIndex((s) => s && s.id === tool) : Number(entry.stage);
      const placed = Number.isInteger(stage) && stage >= 0;
      // A tool's lane is kept even where it cannot be placed: the core finds it by the tool.
      if (!placed && !tool) continue;
      const param = String(entry.param || '').trim();
      if (!param) continue;
      const points = normalizePoints(entry.points);
      if (!points.length) continue;
      lanes.push({ ...(placed ? { stage } : {}), param, points, ...(tool ? { tool } : {}) });
    }
    if (lanes.length) out.fx = lanes;
  }
  return out;
}

function cleanForPost(auto) {
  const clean = normalizeAutomation(auto);
  if (clean.pan) clean.pan = clean.pan.map((p) => [p[0], clamp(p[1], -1, 1)]);
  return clean;
}

function defaultSectionColor() {
  return cssVar('--mcode-accent', '#6b8cff');
}

function normalizeSections(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  raw.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const id = String(item.id != null ? item.id : 'section-' + (index + 1)).trim() || 'section-' + (index + 1);
    out.push({
      id,
      name: String(item.name != null ? item.name : id),
      start_bar: Number(item.start_bar),
      end_bar: Number(item.end_bar),
      color: typeof item.color === 'string' && item.color ? item.color : defaultSectionColor(),
    });
  });
  return out.sort(sectionCompare);
}

function sectionCompare(a, b) {
  return Number(a.start_bar) - Number(b.start_bar) || Number(a.end_bar) - Number(b.end_bar);
}

// ------------------------------------------------------------------- geometry

function computeAxis() {
  if (!state.song || !state.song.song) {
    currentAxis = { t: null, duration: 1, maxBar: 1, bars: 0 };
    return;
  }
  const song = state.song.song;
  const t = timing(song);
  const bars = Number(song.bars) || 0;
  const seconds = Number(songEnd()) > 0 ? Number(songEnd()) : 0;
  const duration = seconds > 0 ? seconds : Math.max(t.bar * bars, 1e-6);
  const maxBar = t.bar > 0 ? Math.max(bars, duration / t.bar) : Math.max(bars, 1);
  currentAxis = { t, duration, maxBar: maxBar > 0 ? maxBar : 1, bars };
}

const barFraction = (bar) => clamp(bar / currentAxis.maxBar, 0, 1);

function barFromFraction(frac) {
  return clamp(frac, 0, 1) * currentAxis.maxBar;
}

// ------------------------------------------------------------------- data sync

// The saved sections as read now, with the musician's unsaved changes (mine against base) laid over them: a
// value they changed stays theirs, and a section either side removed stays removed.
function keepDraft(mine, base, saved) {
  const was = new Map(base.map((section) => [section.id, section]));
  const own = new Map(mine.map((section) => [section.id, section]));
  const merged = saved.filter((section) => own.has(section.id) || !was.has(section.id)).map((section) => {
    const before = was.get(section.id);
    const changed = before ? Object.entries(own.get(section.id) || {}).filter(([key, value]) => value !== before[key]) : [];
    return { ...section, ...Object.fromEntries(changed) };
  });
  const added = mine.filter((section) => !was.has(section.id) && !saved.some((item) => item.id === section.id));
  sections = merged.concat(added).sort(sectionCompare);
  savedSections = clone(saved);
  sectionsDirty = JSON.stringify(sections) !== JSON.stringify(savedSections);
}

// The open song was read again after an agent change: what is held for it is read afresh. An unsaved section
// draft stays, so text typed into it is neither lost nor saved.
function rereadSong() {
  const draft = sectionsDirty ? { mine: sections, base: savedSections } : null;
  resetForSong(state.songId);
  if (draft) keepDraft(draft.mine, draft.base, savedSections);
}

function resetForSong(id) {
  activeSongId = id;
  automation.clear();
  loadedTracks.clear();
  loadingTracks.clear();
  trackVersions.clear();
  saveChains.clear();
  overrides.clear();
  shownLanes.clear();
  readDisabled.clear();
  panelParams.clear();
  const song = state.song && state.song.song ? state.song.song : null;
  sections = normalizeSections(song ? song.sections : []);
  savedSections = clone(sections);
  sectionsLoaded = false;
  sectionsLoading = false;
  sectionsDirty = false;
  sectionsError = '';
  selectedSectionId = '';
  if (song && song.tracks) {
    for (const [id, info] of Object.entries(song.tracks)) {
      if (info && info.automation) automation.set(id, normalizeAutomation(info.automation, info.fx));
    }
  }
}

function queueRefresh() {
  if (refreshQueued) return;
  refreshQueued = true;
  Promise.resolve().then(() => {
    if (!refreshQueued) return;
    refreshQueued = false;
    if (edits.deferPaint('automation-refresh', queueRefresh)) return;
    if (typeof hooks.renderTimeline === 'function') hooks.renderTimeline();
    refreshPanels();
  });
}

function syncData() {
  if (!state.song || !state.song.song || !state.songId) {
    if (activeSongId) resetForSong('');
    return;
  }
  const id = state.songId;
  if (id !== activeSongId) resetForSong(id);
  if (!fxSchemaLoaded && !fxSchemaLoading) void loadFxSchema();
  if (!sectionsLoaded && !sectionsLoading) void loadSections(id);
  for (const trackId of trackIds()) {
    if (!loadedTracks.has(trackId) && !loadingTracks.has(trackId)) void loadAutomation(trackId, id);
  }
  syncLoopCheckbox();
}

export async function loadFxSchema() {
  fxSchemaLoading = true;
  try {
    const res = await getJson('/api/fx/schema');
    const list = Array.isArray(res) ? res : res && Array.isArray(res.schema) ? res.schema : [];
    const map = new Map();
    for (const entry of list) {
      if (entry && typeof entry.fx === 'string' && Array.isArray(entry.params)) map.set(entry.fx, entry.params);
    }
    fxSchema = map;
    fxSchemaLoaded = true;
  } catch {
    fxSchema = new Map();
  } finally {
    fxSchemaLoading = false;
    queueRefresh();
  }
}

async function loadSections(songId) {
  sectionsLoading = true;
  try {
    const res = await getJson('/api/song/sections?id=' + enc(songId));
    if (state.songId !== songId || !state.song || !state.song.song) return;
    const next = normalizeSections(res && res.sections);
    state.song.song.sections = clone(next);
    keepDraft(sectionsDirty ? sections : next, savedSections, next);
    sectionsError = '';
    if (selectedSectionId && !sections.some((s) => s.id === selectedSectionId)) selectedSectionId = '';
  } catch {
    if (state.songId !== songId || !state.song || !state.song.song) return;
    sections = normalizeSections(state.song.song.sections);
    savedSections = clone(sections);
  } finally {
    sectionsLoading = false;
    sectionsLoaded = true;
    queueRefresh();
  }
}

async function loadAutomation(trackId, songId) {
  loadingTracks.add(trackId);
  const version = trackVersions.get(trackId);
  try {
    const res = await getJson('/api/track/automation?id=' + enc(songId) + '&track=' + enc(trackId));
    if (state.songId !== songId || trackVersions.get(trackId) !== version) return;
    const clean = normalizeAutomation(res && res.automation, track(trackId) && track(trackId).fx);
    automation.set(trackId, clean);
    const info = state.song && state.song.song && state.song.song.tracks ? state.song.song.tracks[trackId] : null;
    if (info) info.automation = clone(clean);
    loadedTracks.add(trackId);
  } catch {
    if (state.songId !== songId || trackVersions.get(trackId) !== version) return;
    const info = state.song && state.song.song && state.song.song.tracks ? state.song.song.tracks[trackId] : null;
    automation.set(trackId, normalizeAutomation(info && info.automation, info && info.fx));
    loadedTracks.add(trackId);
  } finally {
    loadingTracks.delete(trackId);
    queueRefresh();
  }
}

function getAutomation(trackId) {
  if (!automation.has(trackId)) {
    const info = track(trackId);
    automation.set(trackId, normalizeAutomation(info && info.automation, info && info.fx));
  }
  return automation.get(trackId);
}

export function trackHasAutomation(trackId) {
  const auto = automation.get(trackId) || normalizeAutomation(track(trackId) && track(trackId).automation, track(trackId) && track(trackId).fx);
  if (auto.gain_db && auto.gain_db.length) return true;
  if (auto.pan && auto.pan.length) return true;
  if (auto.sends && Object.values(auto.sends).some((points) => points && points.length)) return true;
  if (auto.fx && auto.fx.some((lane) => lane && lane.points && lane.points.length)) return true;
  return false;
}

// ----------------------------------------------------------- lane descriptors

function fxStageName(trackId, stage) {
  const info = track(trackId);
  const stages = info && Array.isArray(info.fx) ? info.fx : [];
  const entry = stages[stage];
  return entry && typeof entry.fx === 'string' ? stageName('track:' + trackId, entry) : 'Fx ' + (stage + 1);
}

// A built-in tool's numeric controls, as the tool table describes them; anything else from the effect list.
const paramsOf = (fx) => (String(fx).startsWith('paw:')
  ? (table.defs.get(fx)?.controls || []).filter((c) => c.automatable && !c.structural && (c.scale === 'linear' || c.scale === 'log')).map((c) => ({ name: c.name, type: 'number', min: c.min, max: c.max, step: c.step }))
  : fxSchema.get(fx) || []);

// A lane on a tool may also name a control every tool has, or one item's control as group.item.control.
function otherParam(fx, param) {
  if (!String(fx).startsWith('paw:')) return null;
  const [group, , name] = param.split('.');
  const controls = name ? table.defs.get(fx)?.groups?.find((g) => g.name === group)?.controls : table.standard;
  return controls?.find((c) => c.name === (name || param)) || null;
}

function fxRange(trackId, stage, param) {
  const fx = track(trackId)?.fx?.[stage]?.fx;
  const hit = paramsOf(fx).find((p) => p && p.name === param) || otherParam(fx, param);
  let min = hit && Number.isFinite(Number(hit.min)) ? Number(hit.min) : null;
  let max = hit && Number.isFinite(Number(hit.max)) ? Number(hit.max) : null;
  let step = hit && Number.isFinite(Number(hit.step)) && Number(hit.step) > 0 ? Number(hit.step) : null;
  const type = hit ? String(hit.type || '').toLowerCase() : '';
  const info = track(trackId);
  const stageEntry = info && Array.isArray(info.fx) ? info.fx[stage] : null;
  const current = stageEntry && Number.isFinite(Number(stageEntry[param])) ? Number(stageEntry[param]) : null;
  if (type === 'boolean' || type === 'bool') {
    min = 0;
    max = 1;
    step = 1;
  }
  if (min === null || max === null || max <= min) {
    if (current !== null && (current < 0 || current > 1)) {
      min = Math.min(0, current);
      max = Math.max(1, Math.abs(current) * 2);
    } else {
      min = 0;
      max = 1;
    }
  }
  if (!step && type === 'int') step = 1;
  return { min, max, step };
}

function descriptorFor(trackId, kind, options) {
  const opts = options || {};
  const info = track(trackId) || {};
  if (kind === 'gain_db') {
    return { kind: 'gain_db', key: 'gain_db', label: 'Gain', unit: 'db', min: -48, max: 12, step: null };
  }
  if (kind === 'pan') {
    return { kind: 'pan', key: 'pan', label: 'Pan', unit: 'pan', min: -1, max: 1, step: null };
  }
  if (kind === 'send') {
    const bus = String(opts.bus || '');
    if (!bus) return null;
    return { kind: 'send', key: 'send:' + bus, label: 'Send ' + bus, unit: 'db', min: -60, max: 12, step: null, bus };
  }
  if (kind === 'fx') {
    const stage = Number(opts.stage);
    const param = String(opts.param || '');
    if (!Number.isInteger(stage) || stage < 0 || !param) return null;
    const range = fxRange(trackId, stage, param);
    const name = fxStageName(trackId, stage);
    return {
      kind: 'fx',
      key: 'fx:' + stage + ':' + param,
      label: (stage + 1) + '. ' + name + ' ' + param,
      unit: 'fx',
      min: range.min,
      max: range.max,
      step: range.step,
      stage,
      param,
    };
  }
  return null;
}

function descriptorFromKey(trackId, key) {
  if (key === 'gain_db' || key === 'pan') return descriptorFor(trackId, key);
  if (key.startsWith('send:')) return descriptorFor(trackId, 'send', { bus: key.slice(5) });
  if (key.startsWith('fx:')) {
    const rest = key.slice(3);
    const split = rest.indexOf(':');
    if (split < 0) return null;
    return descriptorFor(trackId, 'fx', { stage: Number(rest.slice(0, split)), param: rest.slice(split + 1) });
  }
  return null;
}

function sendBuses(trackId, auto) {
  const info = track(trackId) || {};
  const song = state.song && state.song.song ? state.song.song : {};
  const names = new Set();
  for (const key of Object.keys(song.returns || {})) names.add(key);
  for (const key of Object.keys(info.sends || {})) names.add(key);
  if (auto && auto.sends) for (const key of Object.keys(auto.sends)) names.add(key);
  return [...names].sort();
}

function fxParamOptions(trackId) {
  const info = track(trackId) || {};
  const stages = Array.isArray(info.fx) ? info.fx : [];
  const out = [];
  stages.forEach((stage, index) => {
    if (!stage) return;
    const name = typeof stage.fx === 'string' ? stage.fx : 'Fx ' + (index + 1);
    const schema = paramsOf(name);
    const params = [];
    for (const param of schema) {
      if (param && param.type === 'number' && param.automatable !== false && typeof param.name === 'string' && !params.some((p) => p.name === param.name)) params.push({ name: param.name });
    }
    if (!params.length && !fxSchema.has(name) && (fxSchemaLoaded || typeof stage.fx !== 'string')) {
      for (const [key, value] of Object.entries(stage)) {
        if (key === 'fx' || typeof value !== 'number') continue;
        params.push({ name: key });
      }
    }
    for (const param of params) out.push({ stage: index, param: param.name, label: stageName('track:' + trackId, stage) + ' ' + param.name });
  });
  return out;
}

function getLanePoints(auto, desc) {
  if (!auto || !desc) return [];
  if (desc.kind === 'gain_db') return auto.gain_db || [];
  if (desc.kind === 'pan') return auto.pan || [];
  if (desc.kind === 'send') return (auto.sends && auto.sends[desc.bus]) || [];
  if (desc.kind === 'fx') {
    const entry = (auto.fx || []).find((item) => item.stage === desc.stage && item.param === desc.param);
    return entry ? entry.points || [] : [];
  }
  return [];
}

function setLanePoints(trackId, auto, desc, points) {
  const next = clone(auto || {});
  const clean = normalizePoints(points);
  if (desc.kind === 'gain_db' || desc.kind === 'pan') {
    if (clean.length) next[desc.kind] = clean;
    else delete next[desc.kind];
    return next;
  }
  if (desc.kind === 'send') {
    const sends = Object.assign({}, next.sends || {});
    if (clean.length) sends[desc.bus] = clean;
    else delete sends[desc.bus];
    if (Object.keys(sends).length) next.sends = sends;
    else delete next.sends;
    return next;
  }
  if (desc.kind === 'fx') {
    const list = (next.fx || []).filter((item) => !(item.stage === desc.stage && item.param === desc.param));
    const tool = track(trackId)?.fx?.[desc.stage]?.id;
    if (clean.length) list.push({ stage: desc.stage, ...(tool ? { tool } : {}), param: desc.param, points: clean });
    list.sort((a, b) => a.stage - b.stage || String(a.param).localeCompare(String(b.param)));
    if (list.length) next.fx = list;
    else delete next.fx;
    return next;
  }
  return next;
}

const LANE_ORDER = { gain_db: 0, pan: 1, send: 2, fx: 3 };

function compareLanes(a, b) {
  const order = (LANE_ORDER[a.kind] ?? 9) - (LANE_ORDER[b.kind] ?? 9);
  return order || a.key.localeCompare(b.key);
}

function lanesForTrack(trackId) {
  const info = track(trackId);
  if (!info) return [];
  const auto = getAutomation(trackId);
  const wanted = new Map();
  const addIfPoints = (desc) => {
    if (!desc) return;
    if (getLanePoints(auto, desc).length) wanted.set(desc.key, desc);
  };
  addIfPoints(descriptorFor(trackId, 'gain_db'));
  addIfPoints(descriptorFor(trackId, 'pan'));
  for (const bus of sendBuses(trackId, auto)) addIfPoints(descriptorFor(trackId, 'send', { bus }));
  for (const entry of auto.fx || []) {
    if (entry && Number.isInteger(entry.stage) && entry.param) addIfPoints(descriptorFor(trackId, 'fx', { stage: entry.stage, param: entry.param }));
  }
  if (trackId === state.selected) {
    wanted.set('gain_db', descriptorFor(trackId, 'gain_db'));
    wanted.set('pan', descriptorFor(trackId, 'pan'));
  }
  const shown = shownLanes.get(trackId);
  if (shown) {
    for (const key of shown) {
      const desc = descriptorFromKey(trackId, key);
      if (desc) wanted.set(desc.key, desc);
    }
  }
  return [...wanted.values()]
    .map((desc) => Object.assign({}, desc, { points: getLanePoints(auto, desc) }))
    .sort(compareLanes);
}

function availableLaneOptions(trackId) {
  if (!trackId || !track(trackId)) return [];
  const shown = new Set(lanesForTrack(trackId).map((lane) => lane.key));
  const list = [];
  const push = (desc) => {
    if (desc && !shown.has(desc.key)) list.push({ key: desc.key, label: desc.label });
  };
  push(descriptorFor(trackId, 'gain_db'));
  push(descriptorFor(trackId, 'pan'));
  const auto = getAutomation(trackId);
  for (const bus of sendBuses(trackId, auto)) push(descriptorFor(trackId, 'send', { bus }));
  for (const entry of fxParamOptions(trackId)) push(descriptorFor(trackId, 'fx', { stage: entry.stage, param: entry.param }));
  return list;
}

function addShownLane(trackId, key) {
  if (!trackId || !key) return;
  if (!shownLanes.has(trackId)) shownLanes.set(trackId, new Set());
  shownLanes.get(trackId).add(key);
  panelParams.set(trackId, key);
  refreshPanels();
  if (typeof hooks.renderTimeline === 'function') hooks.renderTimeline();
}

// ------------------------------------------------------------- live automation

function isOverridden(trackId, param) {
  const ov = overrides.get(trackId);
  return Boolean(ov && ov[param]);
}

function isReadEnabled(trackId) {
  return !readDisabled.has(trackId);
}

function toggleRead(trackId) {
  if (readDisabled.has(trackId)) readDisabled.delete(trackId);
  else {
    readDisabled.add(trackId);
    overrides.delete(trackId);
  }
  if (live && typeof live.apply === 'function') live.apply();
  syncOverrideUi();
}

function clearOverride(trackId, param) {
  const ov = overrides.get(trackId);
  if (!ov || !ov[param]) return;
  ov[param] = false;
  if (!ov.gain_db && !ov.pan) overrides.delete(trackId);
  if (live && typeof live.apply === 'function') live.apply();
  syncOverrideUi();
}

function markOverride(trackId, param) {
  if (!state.song || !state.song.song) return;
  if (!track(trackId)) return;
  const auto = getAutomation(trackId);
  const points = param === 'gain_db' ? auto.gain_db : auto.pan;
  if (!points || !points.length) return;
  const ov = overrides.get(trackId) || { gain_db: false, pan: false };
  if (ov[param]) return;
  ov[param] = true;
  overrides.set(trackId, ov);
  if (live && typeof live.apply === 'function') live.apply();
  syncOverrideUi();
}

function pruneOverrides(trackId) {
  const ov = overrides.get(trackId);
  if (!ov) return;
  const auto = getAutomation(trackId);
  let changed = false;
  if (ov.gain_db && !(auto.gain_db && auto.gain_db.length)) {
    ov.gain_db = false;
    changed = true;
  }
  if (ov.pan && !(auto.pan && auto.pan.length)) {
    ov.pan = false;
    changed = true;
  }
  if (!ov.gain_db && !ov.pan) overrides.delete(trackId);
  if (changed && live && typeof live.apply === 'function') live.apply();
}

export function automationSource(trackId, timeSeconds) {
  if (!state.song || !state.song.song) return null;
  if (readDisabled.has(trackId)) return null;
  const auto = automation.get(trackId);
  if (!auto) return null;
  const t = timing(state.song.song);
  const seconds = Number.isFinite(timeSeconds) ? timeSeconds : 0;
  const bar = t.bar > 0 ? Math.max(0, seconds / t.bar) : 0;
  const ov = overrides.get(trackId) || {};
  const out = {};
  if (!ov.gain_db && auto.gain_db && auto.gain_db.length) {
    const value = interpolatePoints(auto.gain_db, bar);
    if (value !== null && Number.isFinite(value)) out.gain_db = value;
  }
  if (!ov.pan && auto.pan && auto.pan.length) {
    const value = interpolatePoints(auto.pan, bar);
    if (value !== null && Number.isFinite(value)) out.pan = clamp(value, -1, 1);
  }
  return Object.keys(out).length ? out : null;
}

// Which of the song's automation the engine core follows for a track: 1 volume, 2 pan.
automationSource.read = (trackId) => {
  if (readDisabled.has(trackId)) return 0;
  const ov = overrides.get(trackId) || {};
  return (ov.gain_db ? 0 : 1) | (ov.pan ? 0 : 2);
};

function installLiveSource() {
  if (typeof liveModule.setAutomationSource === 'function') {
    liveModule.setAutomationSource(automationSource);
  }
}

function classifyControl(target) {
  if (!target || !state.song || !state.song.song) return null;
  const tag = String(target.tagName || '').toUpperCase();
  const type = target.type || (target.getAttribute && target.getAttribute('type')) || '';
  if (tag !== 'INPUT' || (type && type !== 'range')) return null;
  const dataset = target.dataset || {};
  if (dataset.track && dataset.param) {
    const param = dataset.param === 'gain' || dataset.param === 'gain_db' ? 'gain_db' : dataset.param === 'pan' ? 'pan' : null;
    if (param) return { trackId: dataset.track, param };
  }
  const label = String((target.getAttribute && target.getAttribute('aria-label')) || target.ariaLabel || '').trim();
  if (!label) return null;
  for (const id of trackIds()) {
    if (label === id + ' gain in decibels' || label === id + ' gain' || label === id + ' gain_db') return { trackId: id, param: 'gain_db' };
    if (label === id + ' pan' || label === id + ' panning') return { trackId: id, param: 'pan' };
  }
  const gain = /^(.+) gain(?: in decibels)?$/.exec(label);
  if (gain && track(gain[1])) return { trackId: gain[1], param: 'gain_db' };
  const pan = /^(.+) pan(?:ning)?$/.exec(label);
  if (pan && track(pan[1])) return { trackId: pan[1], param: 'pan' };
  return null;
}

function onDocumentInput(event) {
  const hit = classifyControl(event.target);
  if (!hit) return;
  markOverride(hit.trackId, hit.param);
}

function onDocumentChange(event) {
  const target = event.target;
  if (target && target.id === 'loop' && state.song && state.song.song) {
    const checked = Boolean(target.checked);
    const current = Boolean((state.song.song.loop || {}).enabled);
    if (checked !== current) void saveLoop({ enabled: checked });
    return;
  }
  const hit = classifyControl(target);
  if (hit) markOverride(hit.trackId, hit.param);
}

function startTicker(ms) {
  tickerUntil = Math.max(tickerUntil, Date.now() + (ms || 0));
  if (stopTicker) return;
  stopTicker = everyFrame(() => {
    updatePlayheads();
    if (state.playing || Date.now() < tickerUntil) return;
    stopTicker();
    stopTicker = null;
  });
}

function onDocumentClick(event) {
  updatePlayheads();
  const target = event.target;
  if (target && target.id === 'play') startTicker(4000);
}

function onDocumentKeydown(event) {
  if (event && (event.code === 'Space' || event.key === ' ')) startTicker(4000);
}

// ------------------------------------------------------------- commit helpers

function commitAutomation(trackId, autoObj) {
  if (!state.song || !state.song.song || !state.songId) return Promise.resolve();
  const songId = state.songId;
  const info = track(trackId);
  if (!info) return Promise.resolve();
  const clean = cleanForPost(autoObj);
  automation.set(trackId, clone(clean));
  if (live && typeof live.apply === 'function') live.apply();
  pruneOverrides(trackId);
  queueRefresh();
  const version = (trackVersions.get(trackId) || 0) + 1;
  trackVersions.set(trackId, version);
  const entry = queueTrackAutomationWrite(songId, trackId, clean, {
    onSuccess: async (res, item) => {
      if (state.songId !== songId || !state.song || !state.song.song) return;
      if (trackVersions.get(trackId) !== version) return;
      if (res && res.track) {
        const confirmed = normalizeAutomation(res.track.automation, res.track.fx);
        automation.set(trackId, confirmed);
        if (state.song.song.tracks[trackId]) state.song.song.tracks[trackId].automation = clone(confirmed);
      }
      if (live && typeof live.apply === 'function') live.apply();
      pruneOverrides(trackId);
      syncOverrideUi();
      queueRefresh();
    },
    onError: async (error, item) => {
      if (state.songId !== songId || !state.song || !state.song.song) return;
      if (trackVersions.get(trackId) !== version) return;
      setStatus('Automation was not saved: ' + (error && error.message ? error.message : 'unknown error'), true);
      loadedTracks.delete(trackId);
      void loadAutomation(trackId, songId);
    },
  });
  saveChains.set(trackId, entry.done);
  return entry.done;
}

async function saveLoop(patch) {
  const songId = state.songId;
  const song = state.song && state.song.song;
  if (!song) return;
  const entry = queueLoopWrite(songId, patch, {
    onSuccess: async () => {
      if (state.songId !== songId || !state.song || !state.song.song) return;
      syncLoopCheckbox();
      followBounds();
      queueRefresh();
    },
    onError: async (error) => {
      if (state.songId !== songId || !state.song || !state.song.song) return;
      syncLoopCheckbox();
      setStatus('Loop was not saved: ' + (error && error.message ? error.message : 'unknown error'), true);
      followBounds();
      queueRefresh();
    },
  });
  syncLoopCheckbox();
  followBounds();
  await entry.done;
}

function syncLoopCheckbox() {
  const box = $('loop');
  if (!box || !state.song || !state.song.song) return;
  const enabled = Boolean((state.song.song.loop || {}).enabled);
  if (box.checked !== enabled) box.checked = enabled;
}

function loopValues() {
  const song = state.song && state.song.song;
  const bars = song ? Number(song.bars) || 1 : 1;
  const loop = (song && song.loop) || {};
  let start = Number.isFinite(Number(loop.start_bar)) ? Math.round(Number(loop.start_bar)) : 0;
  let end = loop.end_bar === null || loop.end_bar === undefined ? bars : Math.round(Number(loop.end_bar));
  start = clamp(start, 0, Math.max(0, bars - 1));
  end = clamp(end, start + 1, Math.max(start + 1, bars));
  return { enabled: Boolean(loop.enabled), start_bar: start, end_bar: end, bars, past_end: loop.past_end === 'cut' ? 'cut' : 'ring' };
}

// ------------------------------------------------------------- lane rendering

function formatLaneValue(lane, value) {
  if (!Number.isFinite(value)) return '–';
  if (lane.unit === 'pan') return (value > 0 ? '+' : '') + value.toFixed(2);
  if (lane.unit === 'db') return value.toFixed(1) + ' dB';
  const rounded = roundTo(value, 3);
  return String(rounded);
}

function snapBar(bar) {
  const t = currentAxis.t;
  let snapped;
  if (!t || snapMode === 'off') snapped = roundTo(bar, 3);
  else if (snapMode === 'bar') snapped = Math.round(bar);
  else {
    const beatBars = 1 / Math.max(1, t.beatsPerBar);
    snapped = Math.round(bar / beatBars) * beatBars;
  }
  return clamp(roundTo(snapped, 4), 0, currentAxis.maxBar);
}

function snapValue(lane, value) {
  let out = clamp(value, Math.min(lane.min, lane.max), Math.max(lane.min, lane.max));
  if (lane.step) out = Math.round(out / lane.step) * lane.step;
  return roundTo(out, 3);
}

function constPad() {
  return 7;
}

function valueToY(lane, value, height) {
  const pad = constPad();
  const span = height - pad * 2;
  const range = lane.max - lane.min || 1;
  const frac = clamp((value - lane.min) / range, 0, 1);
  return pad + (1 - frac) * Math.max(1, span);
}

function yToValue(lane, y, height) {
  const pad = constPad();
  const span = Math.max(1, height - pad * 2);
  const range = lane.max - lane.min || 1;
  const frac = 1 - clamp((y - pad) / span, 0, 1);
  return snapValue(lane, lane.min + frac * range);
}

function canvasBarX(bar, width) {
  return barFraction(bar) * width;
}

function pointGeometry(view) {
  const canvas = view.canvas;
  let rect = null;
  if (typeof canvas.getBoundingClientRect === 'function') rect = canvas.getBoundingClientRect();
  const fallbackWidth = canvas.clientWidth || 600;
  const fallbackHeight = canvas.clientHeight || 64;
  const left = rect && Number.isFinite(rect.left) ? rect.left : 0;
  const top = rect && Number.isFinite(rect.top) ? rect.top : 0;
  const width = rect && Number(rect.width) > 0 ? Number(rect.width) : fallbackWidth;
  const height = rect && Number(rect.height) > 0 ? Number(rect.height) : fallbackHeight;
  return { left, top, width, height };
}

function drawAutomationLane(view) {
  const canvas = view.canvas;
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const ratio = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const width = canvas.clientWidth || 600;
  const height = canvas.clientHeight || 64;
  const targetW = Math.max(1, Math.floor(width * ratio));
  const targetH = Math.max(1, Math.floor(height * ratio));
  if (canvas.width !== targetW) canvas.width = targetW;
  if (canvas.height !== targetH) canvas.height = targetH;
  if (typeof ctx.setTransform === 'function') ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  if (typeof ctx.clearRect === 'function') ctx.clearRect(0, 0, width, height);
  const grid = cssVar('--mcode-grid', '#8883');
  const accent = cssVar('--mcode-accent', '#09f');
  const surface = cssVar('--mcode-surface', '#fff');
  const lane = view.lane;
  if (!ctx.beginPath) return;
  // Bar and beat guides.
  const t = currentAxis.t;
  if (t && currentAxis.bars > 0) {
    const barWidth = width / currentAxis.maxBar;
    const step = barWidth < 5 ? Math.ceil(5 / Math.max(barWidth, 0.0001)) : 1;
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    for (let bar = 0; bar <= currentAxis.maxBar + 1e-6; bar += step) {
      const x = Math.round(canvasBarX(bar, width)) + 0.5;
      ctx.beginPath();
      if (typeof ctx.moveTo === 'function') ctx.moveTo(x, 0);
      if (typeof ctx.lineTo === 'function') ctx.lineTo(x, height);
      if (typeof ctx.stroke === 'function') ctx.stroke();
    }
  }
  // Horizontal guides at a quarter, half and three quarters of the scale.
  if (typeof ctx.moveTo === 'function') {
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    for (const frac of [0.25, 0.5, 0.75]) {
      const value = lane.max - (lane.max - lane.min) * frac;
      const y = Math.round(valueToY(lane, value, height)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      if (typeof ctx.stroke === 'function') ctx.stroke();
    }
  }
  const points = (lane.points || []).slice().sort((a, b) => a[0] - b[0]);
  if (points.length) {
    if (typeof ctx.beginPath === 'function') {
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      const firstY = valueToY(lane, points[0][1], height);
      ctx.moveTo(0, firstY);
      for (const point of points) ctx.lineTo(canvasBarX(point[0], width), valueToY(lane, point[1], height));
      const lastY = valueToY(lane, points[points.length - 1][1], height);
      ctx.lineTo(width, lastY);
      if (typeof ctx.stroke === 'function') ctx.stroke();
    }
    for (const point of points) {
      const x = canvasBarX(point[0], width);
      const y = valueToY(lane, point[1], height);
      if (typeof ctx.beginPath === 'function') {
        ctx.beginPath();
        ctx.fillStyle = accent;
        ctx.strokeStyle = surface;
        ctx.lineWidth = 1.5;
        if (typeof ctx.arc === 'function') ctx.arc(x, y, 3.5, 0, Math.PI * 2);
        if (typeof ctx.fill === 'function') ctx.fill();
        if (typeof ctx.stroke === 'function') ctx.stroke();
      }
    }
  }
}

function updateViewReadout(view) {
  const t = currentAxis.t;
  const prefix = view.readoutPrefix || '';
  if (!t || t.bar <= 0) {
    if (view.readout) setText(view.readout, prefix + '–');
    if (view.dot && !view.dot.hidden) view.dot.hidden = true;
    if (view.playheadEl && !view.playheadEl.hidden) view.playheadEl.hidden = true;
    return;
  }
  const seconds = position();
  const bar = Math.max(0, seconds / t.bar);
  if (view.playheadEl) {
    if (view.playheadEl.hidden) view.playheadEl.hidden = false;
    slide(view.playheadEl, sizeOf(view.playheadEl.parentElement, updatePlayheads).width * barFraction(bar));
  }
  const value = interpolatePoints(view.lane.points, bar);
  if (value === null) {
    if (view.readout) setText(view.readout, prefix + '–');
    if (view.dot && !view.dot.hidden) view.dot.hidden = true;
    return;
  }
  if (view.readout) setNumber(view.readout, prefix + formatLaneValue(view.lane, value));
  if (view.dot) {
    if (view.dot.hidden) view.dot.hidden = false;
    const range = view.lane.max - view.lane.min || 1;
    const size = sizeOf(view.body, updatePlayheads);
    slide(view.dot, size.width * barFraction(bar), size.height * clamp((view.lane.max - value) / range, 0, 1));
  }
}

function updatePlayheads() {
  for (const view of laneViews) updateViewReadout(view);
  for (const view of panelViews) updateViewReadout(view);
}

function syncOverrideUi() {
  if (overrideBarEl) {
    clear(overrideBarEl);
    for (const [trackId, ov] of overrides) {
      for (const param of ['gain_db', 'pan']) {
        if (!ov[param]) continue;
        const label = param === 'gain_db' ? 'gain' : 'pan';
        const button = h('button', {
          type: 'button',
          class: 'auto-reenable',
          text: 'Re-Enable',
          'aria-label': 'Re-Enable ' + trackId + ' ' + label + ' automation',
          onclick: (event) => {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            clearOverride(trackId, param);
          },
        });
        overrideBarEl.append(h('span', { class: 'auto-chip' }, h('span', { text: trackId + ' ' + label + ' manual' }), button));
      }
    }
  }
  for (const view of laneViews) {
    if (!view.reBtn) continue;
    if (view.lane.kind !== 'gain_db' && view.lane.kind !== 'pan') continue;
    view.reBtn.hidden = !isOverridden(view.trackId, view.lane.kind);
  }
}

function sortPoints(points) {
  points.sort((a, b) => a[0] - b[0]);
}

function attachCanvasEvents(view) {
  const canvas = view.canvas;
  let moveHandler = null;
  let upHandler = null;
  let cancelHandler = null;
  const detach = () => {
    if (moveHandler) window.removeEventListener('pointermove', moveHandler);
    if (upHandler) {
      window.removeEventListener('pointerup', upHandler);
      window.removeEventListener('pointercancel', cancelHandler || upHandler);
    }
    moveHandler = null;
    upHandler = null;
    cancelHandler = null;
  };

  const onDown = (event) => {
    if (event && event.button !== undefined && event.button !== 0) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (upHandler) return;
    const draftToken = edits.beginDraft(null, state.songId);
    const geo = pointGeometry(view);
    const px = (event && Number.isFinite(event.clientX) ? event.clientX : 0) - geo.left;
    const py = (event && Number.isFinite(event.clientY) ? event.clientY : 0) - geo.top;
    const points = view.lane.points;
    let hit = -1;
    let best = 9;
    for (let i = 0; i < points.length; i += 1) {
      const dx = canvasBarX(points[i][0], geo.width) - px;
      const dy = valueToY(view.lane, points[i][1], geo.height) - py;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= best) {
        best = dist;
        hit = i;
      }
    }
    let drag;
    if (hit >= 0) {
      drag = { point: points[hit], index: hit, added: false, moved: false, startX: px, startY: py, startXBar: points[hit][0], startYBar: points[hit][1] };
    } else {
      const bar = snapBar(barFromFraction(px / geo.width));
      const value = yToValue(view.lane, py, geo.height);
      const point = [bar, value];
      points.push(point);
      sortPoints(points);
      drag = { point, index: points.indexOf(point), added: true, moved: false, startX: px, startY: py, startXBar: bar, startYBar: value };
    }
    view.drag = drag;
    drawAutomationLane(view);
    updateViewReadout(view);
    if (typeof view.onChange === 'function') view.onChange();

    moveHandler = (moveEvent) => {
      if (view.drag !== drag) return;
      const g = pointGeometry(view);
      const mx = (moveEvent && Number.isFinite(moveEvent.clientX) ? moveEvent.clientX : 0) - g.left;
      const my = (moveEvent && Number.isFinite(moveEvent.clientY) ? moveEvent.clientY : 0) - g.top;
      if (!drag.moved && Math.abs(mx - drag.startX) + Math.abs(my - drag.startY) > 3) drag.moved = true;
      if (!drag.moved) return;
      drag.point[0] = snapBar(barFromFraction(mx / g.width));
      drag.point[1] = yToValue(view.lane, my, g.height);
      drawAutomationLane(view);
      updateViewReadout(view);
      if (typeof view.onChange === 'function') view.onChange();
    };
    upHandler = () => {
      detach();
      try {
        if (view.drag !== drag) return;
        view.drag = null;
        if (!drag.moved && !drag.added) {
          const index = points.indexOf(drag.point);
          if (index >= 0) points.splice(index, 1);
        }
        sortPoints(points);
        if (typeof view.onChange === 'function') view.onChange();
        const current = getAutomation(view.trackId);
        const next = setLanePoints(view.trackId, current, view.lane, points);
        void commitAutomation(view.trackId, next);
      } finally {
        edits.endDraft(draftToken);
      }
    };
    cancelHandler = () => {
      detach();
      if (view.drag !== drag) {
        edits.endDraft(draftToken);
        return;
      }
      view.drag = null;
      if (drag.added) {
        const index = points.indexOf(drag.point);
        if (index >= 0) points.splice(index, 1);
      } else {
        drag.point[0] = drag.startXBar;
        drag.point[1] = drag.startYBar;
      }
      drawAutomationLane(view);
      updateViewReadout(view);
      if (typeof view.onChange === 'function') view.onChange();
      edits.endDraft(draftToken);
    };
    window.addEventListener('pointermove', moveHandler);
    window.addEventListener('pointerup', upHandler);
    window.addEventListener('pointercancel', cancelHandler);
  };

  canvas.addEventListener('pointerdown', onDown);
}

function renderLane(root, trackId, lane) {
  const canvas = h('canvas', { class: 'auto-canvas', role: 'img', 'aria-label': trackId + ' ' + lane.label + ' automation' });
  const dot = h('div', { class: 'auto-dot', hidden: true });
  const playhead = h('div', { class: 'playhead', hidden: true });
  const body = h('div', { class: 'lane-body auto-body' }, canvas, dot, playhead);
  const readout = h('output', { class: 'auto-value', text: '–' });
  const clearBtn = h('button', {
    type: 'button',
    class: 'auto-clear',
    title: 'Clear ' + lane.label + ' automation',
    'aria-label': 'Clear ' + trackId + ' ' + lane.label + ' automation',
    text: '×',
  });
  const reBtn =
    lane.kind === 'gain_db' || lane.kind === 'pan'
      ? h('button', {
          type: 'button',
          class: 'auto-reenable',
          text: 'Re-Enable',
          title: 'Hand this control back to the envelope',
          hidden: !isOverridden(trackId, lane.kind),
        })
      : null;
  const head = h(
    'div',
    { class: 'auto-head' },
    h('span', { class: 'auto-name', text: lane.label, title: lane.label }),
    readout,
    reBtn,
    clearBtn,
  );
  const row = h('div', { class: 'lane auto-lane', 'data-track': trackId, 'data-lane': lane.key }, head, body);
  root.append(row);
  const view = { trackId, lane, canvas, body, dot, readout, reBtn, drag: null };
  laneViews.push(view);
  attachCanvasEvents(view);
  clearBtn.addEventListener('click', (event) => {
    if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
    const current = getAutomation(trackId);
    const next = setLanePoints(trackId, current, lane, []);
    void commitAutomation(trackId, next);
  });
  if (reBtn) {
    reBtn.addEventListener('click', (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
      clearOverride(trackId, lane.kind);
    });
  }
  drawAutomationLane(view);
  updateViewReadout(view);
  return row;
}

export function appendTrackAutomation(root, trackId, after = null) {
  if (!state.song || !state.song.song) return;
  let at = after;
  for (const lane of lanesForTrack(trackId)) {
    const row = renderLane(root, trackId, lane);
    if (at) {
      at.after(row);
      at = row;
    }
  }
}

// The selected track shows its Gain dB and Pan lanes; when the pick changes, those rows alone move to the new track,
// so a field, a lane or a section in the arrangement keeps its focus and what it holds.
function refreshAutoLanes(trackId) {
  const root = $('timeline');
  if (!trackId || !root) return;
  for (let i = laneViews.length - 1; i >= 0; i -= 1) if (laneViews[i].trackId === trackId) laneViews.splice(i, 1);
  for (const row of root.querySelectorAll('.lane.auto-lane[data-track="' + CSS.escape(trackId) + '"]')) row.remove();
  const anchor = root.querySelector('.lane[data-key="track:' + CSS.escape(trackId) + '"]');
  if (anchor) appendTrackAutomation(root, trackId, anchor);
}

// -------------------------------------------------------------- sections view

function sectionsSummaryText() {
  return 'Sections (' + sections.length + ')' + (sectionsDirty ? ' · unsaved' : '');
}

function updateSectionsChrome() {
  if (sectionsSummaryEl) sectionsSummaryEl.textContent = sectionsSummaryText();
  if (sectionsMsgEl) {
    sectionsMsgEl.textContent = sectionsError || '';
    sectionsMsgEl.className = 'auto-msg' + (sectionsError ? ' error' : '');
  }
  if (sectionsRevertBtn) sectionsRevertBtn.disabled = !sectionsDirty;
  if (sectionsListEl) {
    const rows = sectionsListEl.children || [];
    for (const row of rows) {
      const id = row && row.getAttribute ? row.getAttribute('data-section') : '';
      if (!id) continue;
      row.className = 'auto-section-row' + (id === selectedSectionId ? ' selected' : '');
    }
  }
}

function renderRulerBlocks() {
  if (!sectionsRulerEl) return;
  clear(sectionsRulerEl);
  for (const section of sections.slice().sort(sectionCompare)) {
    const left = barFraction(Number(section.start_bar)) * 100;
    const right = barFraction(Number(section.end_bar)) * 100;
    const block = h('button', {
      type: 'button',
      class: 'section-block',
      'aria-pressed': String(section.id === selectedSectionId),
      'aria-label': section.name + ', bars ' + section.start_bar + ' to ' + section.end_bar,
      title: section.name + ' · bars ' + section.start_bar + '–' + section.end_bar,
      text: section.name || section.id,
      onclick: () => {
        selectedSectionId = section.id;
        sectionsOpen = true;
        renderRulerBlocks();
        updateSectionsChrome();
      },
    });
    block.style.left = left.toFixed(3) + '%';
    block.style.width = Math.max(0.4, right - left).toFixed(3) + '%';
    block.style.setProperty('--section-color', section.color || defaultSectionColor());
    sectionsRulerEl.append(block);
  }
}

function colorInputValue(color) {
  const value = String(color || '');
  return /^#[0-9a-fA-F]{6}$/.test(value) ? value : '#6b8cff';
}

function parseBarInput(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (text === '') return NaN;
  return Number(text);
}

function formatBarInput(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  return String(roundTo(number, 4));
}

function nextSectionColor() {
  const palette = [
    cssVar('--mcode-accent', '#6b8cff'),
    cssVar('--mcode-success', '#04b54b'),
    cssVar('--mcode-warning', '#f56811'),
    cssVar('--mcode-lane', '#0094fc'),
  ].filter(Boolean);
  if (!palette.length) return defaultSectionColor();
  return palette[sections.length % palette.length];
}

function renderSectionsList() {
  if (!sectionsListEl) return;
  // A repaint around a field being typed in keeps the list that was on screen.
  sectionsListEl = sectionsListEl.keptAs || sectionsListEl;
  clear(sectionsListEl);
  sections
    .slice()
    .sort(sectionCompare)
    .forEach((section, index, list) => {
      const row = h('div', { class: 'auto-section-row' + (section.id === selectedSectionId ? ' selected' : ''), 'data-section': section.id });
      const color = h('input', {
        type: 'color',
        value: colorInputValue(section.color),
        'aria-label': 'Colour for section ' + section.id,
        oninput: (event) => {
          section.color = event.target.value;
          sectionsDirty = true;
          sectionsError = '';
          renderRulerBlocks();
          updateSectionsChrome();
        },
      });
      const saved = savedSections.find((item) => item.id === section.id);
      const name = h('input', {
        type: 'text',
        value: section.name,
        'data-saved': saved?.name,
        'aria-label': 'Name for section ' + section.id,
        oninput: (event) => {
          section.name = event.target.value;
          sectionsDirty = true;
          sectionsError = '';
          renderRulerBlocks();
          updateSectionsChrome();
        },
      });
      const start = h('input', {
        type: 'number',
        step: 'any',
        value: formatBarInput(section.start_bar),
        'data-saved': saved && formatBarInput(saved.start_bar),
        'aria-label': 'Start bar for section ' + section.id,
        title: 'Start bar (zero-based, inclusive)',
        onchange: (event) => {
          const value = parseBarInput(event.target.value);
          if (!Number.isFinite(value)) {
            event.target.value = formatBarInput(section.start_bar);
            return;
          }
          section.start_bar = value;
          sectionsDirty = true;
          sectionsError = '';
          sections.sort(sectionCompare);
          renderSectionsList();
          renderRulerBlocks();
          updateSectionsChrome();
        },
      });
      const end = h('input', {
        type: 'number',
        step: 'any',
        value: formatBarInput(section.end_bar),
        'data-saved': saved && formatBarInput(saved.end_bar),
        'aria-label': 'End bar for section ' + section.id,
        title: 'End bar (exclusive)',
        onchange: (event) => {
          const value = parseBarInput(event.target.value);
          if (!Number.isFinite(value)) {
            event.target.value = formatBarInput(section.end_bar);
            return;
          }
          section.end_bar = value;
          sectionsDirty = true;
          sectionsError = '';
          sections.sort(sectionCompare);
          renderSectionsList();
          renderRulerBlocks();
          updateSectionsChrome();
        },
      });
      const up = h('button', {
        type: 'button',
        class: 'btn small',
        text: '↑',
        title: 'Move earlier',
        'aria-label': 'Move ' + section.id + ' earlier',
        disabled: index === 0,
        onclick: () => moveSection(section.id, -1),
      });
      const down = h('button', {
        type: 'button',
        class: 'btn small',
        text: '↓',
        title: 'Move later',
        'aria-label': 'Move ' + section.id + ' later',
        disabled: index === list.length - 1,
        onclick: () => moveSection(section.id, 1),
      });
      const remove = h('button', {
        type: 'button',
        class: 'btn small danger',
        text: 'Remove',
        'aria-label': 'Remove section ' + section.id,
        onclick: () => removeSection(section.id),
      });
      row.append(color, name, start, end, up, down, remove);
      sectionsListEl.append(row);
    });
  if (!sections.length) sectionsListEl.append(h('p', { class: 'muted', text: 'No sections yet. Add one to label the arrangement.' }));
}

function moveSection(id, delta) {
  const sorted = sections.slice().sort(sectionCompare);
  const from = sorted.findIndex((section) => section.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= sorted.length) return;
  const a = sorted[from];
  const b = sorted[to];
  const span = [a.start_bar, a.end_bar];
  a.start_bar = b.start_bar;
  a.end_bar = b.end_bar;
  b.start_bar = span[0];
  b.end_bar = span[1];
  sections = sorted.sort(sectionCompare);
  sectionsDirty = true;
  sectionsError = '';
  renderSectionsList();
  renderRulerBlocks();
  updateSectionsChrome();
}

function addSection() {
  const song = state.song && state.song.song;
  if (!song) return;
  const bars = Number(song.bars) || 1;
  const sorted = sections.slice().sort(sectionCompare);
  const lastEnd = sorted.length ? Math.max(...sorted.map((s) => Number(s.end_bar) || 0)) : 0;
  const start = clamp(lastEnd, 0, bars);
  const end = Math.min(bars, start + 4);
  if (end <= start) {
    sectionsError = 'No room left inside the song bars. Shrink an existing section first.';
    updateSectionsChrome();
    return;
  }
  const ids = new Set(sections.map((s) => s.id));
  let n = sections.length + 1;
  let id = 'section-' + n;
  while (ids.has(id)) {
    n += 1;
    id = 'section-' + n;
  }
  const section = { id, name: 'Section ' + (sections.length + 1), start_bar: start, end_bar: end, color: nextSectionColor() };
  sections.push(section);
  sections.sort(sectionCompare);
  selectedSectionId = id;
  sectionsDirty = true;
  sectionsError = '';
  renderSectionsList();
  renderRulerBlocks();
  updateSectionsChrome();
}

function removeSection(id) {
  sections = sections.filter((section) => section.id !== id);
  if (selectedSectionId === id) selectedSectionId = '';
  sectionsDirty = true;
  sectionsError = '';
  renderSectionsList();
  renderRulerBlocks();
  updateSectionsChrome();
}

function revertSections() {
  sections = normalizeSections(savedSections);
  sectionsDirty = false;
  sectionsError = '';
  if (selectedSectionId && !sections.some((s) => s.id === selectedSectionId)) selectedSectionId = '';
  renderSectionsList();
  renderRulerBlocks();
  updateSectionsChrome();
}

function validateSections(list) {
  const ids = new Set();
  for (const section of list) {
    const id = String(section.id || '').trim();
    if (!id) return 'Every section needs an id.';
    if (ids.has(id)) return 'Section ids must be unique.';
    ids.add(id);
    if (!Number.isFinite(Number(section.start_bar)) || !Number.isFinite(Number(section.end_bar))) return 'Section ' + id + ' needs numeric start and end bars.';
    if (Number(section.start_bar) < 0) return 'Section ' + id + ' starts before bar 0.';
    if (Number(section.end_bar) <= Number(section.start_bar)) return 'Section ' + id + ' ends at or before its start.';
  }
  const sorted = list.slice().sort(sectionCompare);
  for (let i = 1; i < sorted.length; i += 1) {
    if (Number(sorted[i].start_bar) < Number(sorted[i - 1].end_bar)) {
      return 'Sections ' + sorted[i - 1].id + ' and ' + sorted[i].id + ' overlap.';
    }
  }
  return '';
}

async function saveSections() {
  const songId = state.songId;
  if (!state.song || !state.song.song) return;
  const draft = sections
    .slice()
    .sort(sectionCompare)
    .map((section) => ({
      id: String(section.id || '').trim(),
      name: String(section.name || ''),
      start_bar: Number(section.start_bar),
      end_bar: Number(section.end_bar),
      color: String(section.color || defaultSectionColor()),
    }));
  const problem = validateSections(draft);
  if (problem) {
    sectionsError = problem;
    updateSectionsChrome();
    return;
  }
  const draftSnapshot = JSON.stringify(normalizeSections(draft));
  const entry = queueSectionsWrite(songId, draft, {
    onSuccess: async (res, item) => {
      if (state.songId !== songId || !state.song || !state.song.song) return;
      const saved = normalizeSections(res && res.sections ? res.sections : draft);
      savedSections = clone(saved);
      sectionsError = '';
      if (JSON.stringify(normalizeSections(sections)) === draftSnapshot) {
        sections = clone(saved);
        sectionsDirty = false;
        if (selectedSectionId && !sections.some((section) => section.id === selectedSectionId)) selectedSectionId = '';
        state.song.song.sections = clone(sections);
      } else {
        sectionsDirty = true;
      }
      if (item.isLatestKey()) queueRefresh();
    },
    onError: async (error, item) => {
      if (state.songId !== songId) return;
      sectionsError = error && error.message ? error.message : 'unknown error';
      if (item.isLatestKey()) {
        setStatus('Sections were not saved: ' + sectionsError, true);
        updateSectionsChrome();
      }
    },
  });
  await entry.done;
}

function buildSectionsEditor() {
  const details = h('details', { class: 'auto-sections' });
  details.open = sectionsOpen;
  sectionsSummaryEl = h('summary', { text: sectionsSummaryText() });
  details.addEventListener('toggle', () => {
    sectionsOpen = Boolean(details.open);
  });
  sectionsListEl = h('div', { class: 'auto-sections-list' });
  sectionsMsgEl = h('span', { class: 'auto-msg' + (sectionsError ? ' error' : ''), text: sectionsError || '' });
  sectionsRevertBtn = h('button', { type: 'button', class: 'btn small', text: 'Revert', disabled: !sectionsDirty, onclick: () => revertSections() });
  const addBtn = h('button', { type: 'button', class: 'btn small', text: 'Add section', onclick: () => addSection() });
  const saveBtn = h('button', { type: 'button', class: 'btn small primary', text: 'Save sections', onclick: () => void saveSections() });
  const body = h('div', { class: 'auto-sections-body' }, sectionsListEl, h('div', { class: 'row' }, addBtn, saveBtn, sectionsRevertBtn), sectionsMsgEl);
  details.append(sectionsSummaryEl, body);
  renderSectionsList();
  return details;
}

// ------------------------------------------------------------- ruler and loop

function paintLoopBand(refs, start, end, enabled) {
  const maxBar = currentAxis.maxBar || 1;
  const left = clamp(start / maxBar, 0, 1) * 100;
  const right = clamp(end / maxBar, 0, 1) * 100;
  refs.band.className = 'loop-band' + (enabled ? '' : ' off');
  refs.band.style.left = left.toFixed(3) + '%';
  refs.band.style.width = Math.max(0.3, right - left).toFixed(3) + '%';
  refs.start.style.left = left.toFixed(3) + '%';
  refs.end.style.left = right.toFixed(3) + '%';
}

function beginLoopDrag(event, edge, trackEl, refs, paint) {
  if (event && event.button !== undefined && event.button !== 0) return;
  if (event && typeof event.preventDefault === 'function') event.preventDefault();
  if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
  const rect = typeof trackEl.getBoundingClientRect === 'function' ? trackEl.getBoundingClientRect() : { left: 0, width: 1 };
  const base = loopValues();
  const draftToken = edits.beginDraft(null, state.songId);
  const drag = { edge, start: base.start_bar, end: base.end_bar, enabled: base.enabled, rect, moved: false };
  const onMove = (moveEvent) => {
    const width = rect && Number(rect.width) > 0 ? Number(rect.width) : 1;
    const left = rect && Number.isFinite(rect.left) ? Number(rect.left) : 0;
    const frac = clamp(((Number.isFinite(moveEvent.clientX) ? moveEvent.clientX : 0) - left) / width, 0, 1);
    const bar = clamp(Math.round(frac * (currentAxis.maxBar || 1)), 0, base.bars);
    if (edge === 'start') drag.start = clamp(bar, 0, drag.end - 1);
    else drag.end = clamp(bar, drag.start + 1, base.bars);
    drag.moved = true;
    paint(drag.start, drag.end, drag.enabled);
    if (loopInputs.start) loopInputs.start.value = String(drag.start);
    if (loopInputs.end) loopInputs.end.value = String(drag.end);
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    try {
      if (!drag.moved) return;
      if (drag.start === base.start_bar && drag.end === base.end_bar) return;
      void saveLoop({ start_bar: drag.start, end_bar: drag.end });
    } finally {
      edits.endDraft(draftToken);
    }
  };
  const onCancel = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    paint(base.start_bar, base.end_bar, base.enabled);
    if (loopInputs.start) loopInputs.start.value = String(base.start_bar);
    if (loopInputs.end) loopInputs.end.value = String(base.end_bar);
    edits.endDraft(draftToken);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  void refs;
}

function buildRuler() {
  const values = loopValues();
  sectionsRulerEl = h('div', { class: 'ruler-sections' });
  const band = h('div', { class: 'loop-band' });
  const startHandle = h('button', {
    type: 'button',
    class: 'loop-handle',
    'data-edge': 'start',
    'aria-label': 'Loop start bar',
    title: 'Drag to move the loop start',
  });
  const endHandle = h('button', {
    type: 'button',
    class: 'loop-handle',
    'data-edge': 'end',
    'aria-label': 'Loop end bar',
    title: 'Drag to move the loop end',
  });
  const loopTrack = h('div', { class: 'ruler-loop' }, band, startHandle, endHandle);
  const refs = { band, start: startHandle, end: endHandle };
  const paint = (start, end, enabled) => paintLoopBand(refs, start, end, enabled);
  paint(values.start_bar, values.end_bar, values.enabled);
  startHandle.addEventListener('pointerdown', (event) => beginLoopDrag(event, 'start', loopTrack, refs, paint));
  endHandle.addEventListener('pointerdown', (event) => beginLoopDrag(event, 'end', loopTrack, refs, paint));
  const playhead = h('div', { class: 'playhead', hidden: true });
  const body = h('div', { class: 'ruler-body' }, sectionsRulerEl, loopTrack, playhead);
  const head = h('div', { class: 'ruler-head' }, h('span', { class: 'ruler-title', text: 'Sections' }), h('span', { class: 'ruler-sub', text: values.bars + ' bars' }));
  renderRulerBlocks();
  return h('div', { class: 'lane ruler-lane' }, head, body);
}

// -------------------------------------------------------------------- toolbar

function buildToolbar() {
  const ids = trackIds();
  let chosen = ids.includes(state.selected) ? state.selected : ids[0] || '';
  const trackSelect = h(
    'select',
    {
      'aria-label': 'Automation track',
      onchange: (event) => {
        const id = event.target.value;
        if (!id) return;
        if (typeof hooks.selectTrack === 'function') hooks.selectTrack(id);
        else state.selected = id;
        if (typeof hooks.renderTimeline === 'function') hooks.renderTimeline();
      },
    },
    ids.map((id) => h('option', { value: id, text: id })),
  );
  trackSelect.value = chosen;

  const laneSelect = h('select', {
    'aria-label': 'Add automation lane',
    onchange: (event) => {
      const key = event.target.value;
      if (!key) return;
      addShownLane(chosen, key);
      event.target.value = '';
    },
  });
  const fillLanes = () => {
    const options = availableLaneOptions(chosen);
    laneSelect.disabled = !options.length || !chosen;
    clear(laneSelect);
    laneSelect.append(
      h('option', { value: '', text: options.length ? 'Add a lane…' : 'No more lanes' }),
      ...options.map((option) => h('option', { value: option.key, text: option.label })),
    );
  };
  fillLanes();
  // tracks.js announces a pick so the two menus follow the song's selected track without a redraw of the arrangement.
  syncTrackMenus = () => {
    const was = chosen;
    chosen = ids.includes(state.selected) ? state.selected : ids[0] || '';
    trackSelect.value = chosen;
    fillLanes();
    return { was, now: chosen };
  };

  const snapSelect = h(
    'select',
    {
      'aria-label': 'Automation snap',
      onchange: (event) => {
        snapMode = SNAP_MODES.includes(event.target.value) ? event.target.value : 'beat';
      },
    },
    [
      h('option', { value: 'beat', text: 'Beat' }),
      h('option', { value: 'bar', text: 'Bar' }),
      h('option', { value: 'off', text: 'Off' }),
    ],
  );
  snapSelect.value = snapMode;

  const lv = loopValues();
  const startInput = h('input', {
    type: 'number',
    min: '0',
    max: String(Math.max(0, lv.bars - 1)),
    step: '1',
    value: String(lv.start_bar),
    'aria-label': 'Loop start bar',
    onchange: () => applyLoopInputs(),
  });
  const endInput = h('input', {
    type: 'number',
    min: '1',
    max: String(lv.bars),
    step: '1',
    value: String(lv.end_bar),
    'aria-label': 'Loop end bar',
    onchange: () => applyLoopInputs(),
  });
  loopInputs = { start: startInput, end: endInput };
  const pastEnd = h('select', { onchange: () => void saveLoop({ past_end: pastEnd.value }) }, [
    h('option', { value: 'cut', text: 'Stop there' }),
    h('option', { value: 'ring', text: 'Ring over into the start' }),
  ]);
  pastEnd.setAttribute('aria-label', 'At the loop end');
  pastEnd.value = lv.past_end;
  const resetLoopInputs = () => {
    const fresh = loopValues();
    startInput.value = String(fresh.start_bar);
    endInput.value = String(fresh.end_bar);
  };
  const applyLoopInputs = () => {
    const fresh = loopValues();
    const rawStart = String(startInput.value == null ? '' : startInput.value).trim();
    const rawEnd = String(endInput.value == null ? '' : endInput.value).trim();
    const s = Number(rawStart);
    const e = Number(rawEnd);
    if (rawStart === '' || rawEnd === '' || !Number.isInteger(s) || !Number.isInteger(e)) {
      if (loopMsgEl) loopMsgEl.textContent = 'Loop bars must be whole numbers.';
      resetLoopInputs();
      return;
    }
    if (s < 0 || s > fresh.bars - 1) {
      if (loopMsgEl) loopMsgEl.textContent = 'Loop start must be between 0 and ' + (fresh.bars - 1) + '.';
      resetLoopInputs();
      return;
    }
    if (e < 1 || e > fresh.bars) {
      if (loopMsgEl) loopMsgEl.textContent = 'Loop end must be between 1 and ' + fresh.bars + '.';
      resetLoopInputs();
      return;
    }
    if (e <= s) {
      if (loopMsgEl) loopMsgEl.textContent = 'Loop end must be after loop start.';
      resetLoopInputs();
      return;
    }
    if (loopMsgEl) loopMsgEl.textContent = '';
    if (s === fresh.start_bar && e === fresh.end_bar) return;
    void saveLoop({ start_bar: s, end_bar: e });
  };

  overrideBarEl = h('div', { class: 'auto-overrides', 'data-role': 'overrides' });
  loopMsgEl = h('span', { class: 'auto-msg', text: '' });
  const hint = h(
    'details',
    { class: 'auto-help' },
    h('summary', { class: 'info-summary', title: 'How lanes work', text: 'How lanes work' }),
    h('p', {
      class: 'muted auto-hint',
      text: 'Click a lane to add a breakpoint, drag a point to move it, click a point to delete it. Moving a track fader or pan while automation drives it overrides that control until you press Re-Enable.',
    }),
  );
  const toolbar = h(
    'div',
    { class: 'auto-toolbar' },
    h('label', { class: 'auto-field' }, 'Track', trackSelect),
    h('label', { class: 'auto-field' }, 'Lane', laneSelect),
    h('label', { class: 'auto-field' }, 'Snap', snapSelect),
    h('label', { class: 'auto-field loop-field' }, h('span', { class: 'auto-field-name', text: 'Loop start' }), startInput),
    h('label', { class: 'auto-field loop-field' }, h('span', { class: 'auto-field-name', text: 'Loop end' }), endInput),
    h('label', { class: 'auto-field loop-past-end' }, 'At the loop end', pastEnd),
    loopMsgEl,
    overrideBarEl,
    hint,
  );
  syncOverrideUi();
  return toolbar;
}

// --------------------------------------------------------------- public hooks

export function beginArrangement(root) {
  laneViews = [];
  overrideBarEl = null;
  sectionsRulerEl = null;
  sectionsListEl = null;
  sectionsSummaryEl = null;
  sectionsMsgEl = null;
  sectionsRevertBtn = null;
  loopMsgEl = null;
  loopInputs = { start: null, end: null };
  computeAxis();
  if (!state.song || !state.song.song) return;
  const toolbar = buildToolbar();
  toolbar.append(buildSectionsEditor());
  root.append(toolbar);
  root.append(buildRuler());
  syncOverrideUi();
  updatePlayheads();
}

export function syncTrackSelection() {
  const picked = syncTrackMenus?.();
  if (!picked || picked.was === picked.now) return;
  refreshAutoLanes(picked.was);
  refreshAutoLanes(picked.now);
}

hooks.trackSelected = syncTrackSelection;

export function renderAutomationInto(root) {
  beginArrangement(root);
  if (state.song && state.song.song) {
    for (const id of trackIds()) appendTrackAutomation(root, id);
  }
  updatePlayheads();
}

// ------------------------------------------------------- mixer detail panel

function formatAxisValue(lane, value) {
  if (!Number.isFinite(value)) return '–';
  if (lane.unit === 'pan') return (value > 0 ? '+' : '') + roundTo(value, 1);
  if (lane.unit === 'db') return (value > 0 ? '+' : '') + roundTo(value, 0);
  return String(roundTo(value, 2));
}

function panelTabs(trackId) {
  const info = track(trackId) || {};
  const auto = getAutomation(trackId);
  const tabs = [
    { key: 'gain_db', label: 'Gain dB' },
    { key: 'pan', label: 'Pan' },
  ];
  const seen = new Set(tabs.map((tab) => tab.key));
  const add = (key, label) => {
    if (!key || seen.has(key)) return;
    seen.add(key);
    tabs.push({ key, label });
  };
  const shown = shownLanes.get(trackId) || new Set();
  for (const bus of sendBuses(trackId, auto)) {
    const automated = auto.sends && auto.sends[bus] && auto.sends[bus].length;
    const configured = info.sends && Object.prototype.hasOwnProperty.call(info.sends, bus);
    if (automated || configured || shown.has('send:' + bus)) add('send:' + bus, 'Send ' + bus);
  }
  for (const entry of auto.fx || []) {
    if (!entry || !entry.points || !entry.points.length) continue;
    const desc = descriptorFor(trackId, 'fx', { stage: entry.stage, param: entry.param });
    if (desc) add(desc.key, desc.label);
  }
  for (const key of shown) {
    const desc = descriptorFromKey(trackId, key);
    if (desc) add(desc.key, desc.label);
  }
  return tabs;
}

function panelLegendText(view) {
  const count = view.lane.points.length;
  const bars = currentAxis.bars;
  return count + ' key point' + (count === 1 ? '' : 's') + ' · ' + bars + ' bars · linear';
}

function updatePanelView(view) {
  if (view.legendEl) view.legendEl.textContent = panelLegendText(view);
  if (view.emptyHint) view.emptyHint.hidden = view.lane.points.length > 0;
  updateViewReadout(view);
}

function refreshPanels() {
  for (const [container, entry] of [...panelMounts]) {
    renderAutomationPanel(container, entry.trackId);
  }
}

export function renderAutomationPanel(container, trackId) {
  if (!container) return;
  computeAxis();
  // A panel of a Mixer that has been rebuilt since would keep the whole old Mixer in memory, and be drawn
  // again at every automation change.
  const gone = (node) => node.isConnected === false;
  for (const old of [...panelMounts.keys()]) if (gone(old)) panelMounts.delete(old);
  panelMounts.set(container, { trackId });
  for (let i = panelViews.length - 1; i >= 0; i -= 1) {
    if (panelViews[i].container === container || gone(panelViews[i].container)) panelViews.splice(i, 1);
  }
  clear(container);
  const showId = String(trackId || state.selected || '');
  const info = showId && state.song && state.song.song ? track(showId) : null;
  if (!info) {
    container.append(h('p', { class: 'muted', text: 'No track is selected for automation.' }));
    return;
  }
  const tabs = panelTabs(showId);
  let selectedKey = panelParams.get(showId);
  if (!selectedKey || !tabs.some((tab) => tab.key === selectedKey)) selectedKey = 'gain_db';
  panelParams.set(showId, selectedKey);
  const auto = getAutomation(showId);
  const desc = descriptorFromKey(showId, selectedKey) || descriptorFor(showId, 'gain_db');
  const lane = Object.assign({}, desc, { points: getLanePoints(auto, desc) });
  const tabButtons = tabs.map((tab) =>
    h('button', {
      type: 'button',
      class: 'auto-tab',
      text: tab.label,
      'aria-pressed': String(tab.key === selectedKey),
      onclick: () => {
        panelParams.set(showId, tab.key);
        renderAutomationPanel(container, showId);
      },
    }),
  );
  const readBtn = h('button', {
    type: 'button',
    class: 'auto-read',
    text: 'Read',
    'aria-pressed': String(isReadEnabled(showId)),
    title: 'Read this track\'s envelopes during live playback',
    onclick: () => {
      toggleRead(showId);
      readBtn.setAttribute('aria-pressed', String(isReadEnabled(showId)));
    },
  });
  const available = availableLaneOptions(showId).filter((option) => !tabs.some((tab) => tab.key === option.key));
  const addLane = available.length && !info.locked ? h(
    'select',
    {
      'aria-label': 'Add automation lane',
      onchange: (event) => addShownLane(showId, event.target.value),
    },
    h('option', { value: '', text: 'Add a lane…' }),
    available.map((option) => h('option', { value: option.key, text: option.label })),
  ) : null;
  const head = h(
    'div',
    { class: 'auto-panel-head' },
    h('div', { class: 'auto-panel-head-left' }, h('h3', { text: 'Automation' }), h('div', { class: 'auto-tabs', role: 'group', 'aria-label': 'Automation parameter' }, tabButtons)),
    addLane,
    readBtn,
  );
  const canvas = h('canvas', {
    class: 'auto-canvas',
    role: 'img',
    'aria-label': showId + ' ' + lane.label + ' automation envelope across ' + currentAxis.bars + ' bars',
  });
  const plotPlayhead = h('span', { class: 'auto-playhead', hidden: true });
  const emptyHint = h('div', {
    class: 'auto-empty',
    hidden: lane.points.length > 0,
    text: 'No ' + lane.label + ' automation yet. Click the envelope to add a breakpoint.',
  });
  const plot = h('div', { class: 'auto-plot' }, canvas, plotPlayhead, emptyHint);
  const ylabels = h(
    'div',
    { class: 'auto-ylabels', 'aria-hidden': 'true' },
    [0, 1, 2, 3].map((step) => h('span', { text: formatAxisValue(lane, lane.max - ((lane.max - lane.min) * step) / 3) })),
  );
  const xlabels = h(
    'div',
    { class: 'auto-xlabels', 'aria-hidden': 'true' },
    [0, 0.25, 0.5, 0.75, 1].map((frac) => h('span', { text: String(roundTo(currentAxis.bars * frac, 1)) })),
  );
  const envelope = h('div', { class: 'auto-envelope' }, ylabels, plot, xlabels);
  const legendEl = h('span', { text: '' });
  const readValue = h('strong', { text: 'Read value –' });
  const legend = h('div', { class: 'auto-legend' }, legendEl, readValue);
  container.append(h('div', { class: 'auto-panel-inner' }, head, envelope, legend));
  const view = {
    container,
    trackId: showId,
    lane,
    canvas,
    dot: null,
    readout: readValue,
    readoutPrefix: 'Read value ',
    reBtn: null,
    drag: null,
    playheadEl: plotPlayhead,
    legendEl,
    emptyHint,
  };
  view.onChange = () => updatePanelView(view);
  panelViews.push(view);
  attachCanvasEvents(view);
  drawAutomationLane(view);
  updatePanelView(view);
  // The envelope fills the height the mixer gives it, which can settle after this first draw; redraw at the size it ends up.
  if (panelResize) panelResize.disconnect();
  panelResize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (canvas.isConnected) drawAutomationLane(view); }) : null;
  if (panelResize) panelResize.observe(canvas);
}

export function mount() {
  if (mounted) {
    syncData();
    return;
  }
  mounted = true;
  installLiveSource();
  hooks.renderAutomationPanel = renderAutomationPanel;
  // A tool's automation button opens the track's lanes in the Mixer at that tool's first control.
  hooks.showAutomation = (target, toolId, param) => {
    const id = target.slice(target.indexOf(':') + 1);
    const stage = (track(id)?.fx || []).findIndex((entry) => entry && entry.id === toolId);
    const wanted = param || fxParamOptions(id).find((option) => option.stage === stage)?.param;
    state.selected = id;
    state.returnShown = '';
    closeSheet();
    hooks.showChannels?.();
    hooks.showView?.('mixer');
    if (stage < 0 || !wanted) return;
    const key = 'fx:' + stage + ':' + wanted;
    addShownLane(id, key);
    // A narrow window and two of the Mixer's layouts have no detail panel: there the lane is opened in the Arrangement.
    const detail = document.querySelector('.mixer-detail');
    if (detail && getComputedStyle(detail).display !== 'none') return;
    hooks.showView?.('arrangement');
    document.querySelector('.auto-lane[data-track="' + CSS.escape(id) + '"][data-lane="' + CSS.escape(key) + '"]')?.scrollIntoView({ block: 'center' });
  };
  hooks.songReread = rereadSong;
  hooks.pendingAutomation = (id) => saveChains.get(id);
  hooks.syncFxAutomation = (id, changedOrder) => {
    trackVersions.set(id, (trackVersions.get(id) || 0) + 1);
    automation.set(id, normalizeAutomation(track(id).automation, track(id).fx));
    loadedTracks.add(id);
    if (changedOrder) {
      const shown = shownLanes.get(id);
      if (shown) for (const key of shown) if (key.startsWith('fx:')) shown.delete(key);
      if (panelParams.get(id)?.startsWith('fx:')) panelParams.delete(id);
    }
    queueRefresh();
  };
  const previousRenderAll = hooks.renderAll;
  hooks.renderAll = function renderAllWithAutomation(...args) {
    const result = typeof previousRenderAll === 'function' ? previousRenderAll.apply(this, args) : undefined;
    syncData();
    return result;
  };
  document.addEventListener('input', onDocumentInput, true);
  document.addEventListener('change', onDocumentChange);
  document.addEventListener('click', onDocumentClick, true);
  document.addEventListener('keydown', onDocumentKeydown, true);
  syncData();
  updatePlayheads();
  if (state.playing) startTicker(4000);
}

export { SNAP_MODES };
