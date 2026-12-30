import { $, state, enc, h, clear, clamp, setStatus, syncMix, trackIds, track, engineLabel } from '/state.js';
import { getJson, postJson } from '/api.js';
import { hooks } from '/hooks.js';
import { live, trackMeters, measureSamples } from '/live.js';
import { refreshJournal } from '/journal.js';
import { returnBuses, renderReturnStrip, renderRoutingView, ensureReturnPresets } from '/returns.js';
import { faderScale, fmtLevel, infoButton, panDial, rail as fillRail, trackTone } from '/controls.js';
import { heldControl } from '/master.js';
import * as edits from '/edits.js';
import { queueTrackWrite, queueMasterWrite } from '/songEdits.js';
import { channelPanel } from '/tools/channel.js';
import { keepFocus, holdForMenu } from '/tools/focus.js';
import { whoLowers, duckView } from '/tools/connect.js';
import { balanceView } from '/tools/balance.js';
import { closeSheet, closeMixerSheet, openSheet, openEffectSheet, showMixerSheet, onPhone } from '/tools/sheet.js';
import { stripSlots, slotRows, slotsOf, loadInserts } from '/tools/inserts.js';
import { seg } from '/tools/controls.js';
import { connectionsOf } from '/tools/graph.js';
import { stageName } from '/tools/store.js';
import { machineName, machineOn } from '/tools/machine.js';
import { everyFrame, setNumber, setAttr } from '/frame.js';

const LAYOUTS = ['strips-detail', 'console', 'compact'];
const LAYOUT_LABELS = { 'strips-detail': 'Strips + detail', console: 'Console', compact: 'Compact' };
const HOLD_MS = 1400;
const HOLD_FALL_DB = 24;

const view = {
  layout: 'strips-detail',
  section: 'mixer',
  autoLanes: new Set(),
  read: true,
  measure: null,
  measureKey: '',
  measureLoading: false,
  measureError: '',
  fxSchema: null,
  fxSchemaLoading: false,
  fxSchemaFailed: false,
  lastSongId: '',
  songRefreshFor: '',
  songSeq: 0,
  detailSub: null,
};

const masterMeterHold = { peak_db: -120, hold_db: -120, hold_at: 0, last_at: 0, clip: false };

let meterRefs = { tracks: new Map(), master: null, detail: null };
let masterSamples = null;
let stopMeters = null;

const pad2 = (value) => (value < 10 ? '0' + value : String(value));

const meterPct = (db) => (Number.isFinite(db) ? clamp((db + 60) / 60, 0, 1) * 100 : 0);

const formatPeak = (db) => (Number.isFinite(db) ? (db > 0 ? '+' : '') + db.toFixed(1) : '\u2013');

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function panLabel(pan) {
  const value = Number(pan) || 0;
  if (Math.abs(value) < 0.005) return 'C';
  const amount = Math.round(Math.abs(value) * 100);
  return (value < 0 ? 'L' : 'R') + amount;
}

function isMixerVisible() {
  const host = $('mixer-view');
  return Boolean(host) && !host.hidden && state.view === 'mixer';
}

function isEditing() {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const host = $('mixer-view');
  if (!active || !host || typeof host.contains !== 'function') return false;
  const tag = String(active.tagName || '').toUpperCase();
  return host.contains(active) && (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA');
}

function selectInMixer(id) {
  if (state.selected === id && !state.returnShown) return;
  state.selected = id;
  state.returnShown = '';
  if (typeof hooks.renderAll === 'function' && state.view === 'mixer') hooks.renderAll();
  else renderMixer();
}

// A return has no track to select: the detail panel shows its Channel instead. Where that panel is
// hidden for width, the Channel comes up as the sheet, since a return has no lane to open it from.
function selectReturn(bus) {
  if (state.returnShown !== bus) {
    state.returnShown = bus;
    rerender();
  }
  if (window.matchMedia?.('(max-width: 1100px)').matches) openSheet('return:' + bus);
}

function rerender() {
  if (typeof hooks.renderAll === 'function' && state.view === 'mixer') hooks.renderAll();
  else renderMixer();
}

async function refreshSong(force, silent) {
  const songId = state.songId;
  if (!songId) return;
  view.songSeq += 1;
  const seq = view.songSeq;
  try {
    const fresh = await getJson('/api/song?id=' + enc(songId) + (force ? '&fresh=1' : ''));
    if (state.songId !== songId || view.songSeq !== seq) return;
    if (!fresh || !fresh.song || typeof fresh.song !== 'object') return;
    if (edits.isDrafting(songId) || edits.pendingEntries(songId).some((entry) => !entry.settled)) return;
    state.song = fresh;
    syncMix();
    live.apply();
    if (!silent) rerender();
  } catch (error) {
    setStatus('Mixer refresh failed. ' + error.message, true);
  }
}

async function ensureFxSchema() {
  if (view.fxSchema || view.fxSchemaLoading) return;
  view.fxSchemaLoading = true;
  try {
    const data = await getJson('/api/fx/schema');
    if (Array.isArray(data)) view.fxSchema = data;
    else if (data && Array.isArray(data.schema)) view.fxSchema = data.schema;
    else view.fxSchema = [];
  } catch {
    view.fxSchema = [];
    view.fxSchemaFailed = true;
  } finally {
    view.fxSchemaLoading = false;
    if (isMixerVisible() && !isEditing()) renderMixer();
  }
}

async function ensureMeasure(force) {
  if (!state.song || !state.songId) return;
  const tag = state.tag || '';
  const key = state.songId + '|' + tag;
  if (!tag) {
    view.measureKey = key;
    view.measure = null;
    view.measureError = '';
    return;
  }
  if (!force && view.measureKey === key && (view.measure || view.measureLoading)) return;
  if (!force && view.measureKey === key && view.measureError) return;
  view.measureKey = key;
  view.measureLoading = true;
  view.measureError = '';
  try {
    const res = await getJson('/api/measure?id=' + enc(state.songId) + '&tag=' + enc(tag) + (force ? '&fresh=1' : ''));
    if (view.measureKey !== key) return;
    view.measure = res && typeof res === 'object' ? res : null;
    view.measureError = '';
  } catch (error) {
    if (view.measureKey === key) {
      view.measure = null;
      view.measureError = error && error.message ? error.message : 'Measurement failed.';
    }
  } finally {
    if (view.measureKey === key) {
      view.measureLoading = false;
      if (isMixerVisible() && !isEditing()) renderMixer();
    }
  }
}

// A failed save shows the error line above the workspace, which pushes every strip down. The panel the musician is
// in is a fixed node that moves with that line, so the page scrolls by how far the panel moved: the control the
// musician used keeps its place on screen, whether or not a rebuild gave it focus back.
async function failWrite(songId, error) {
  const control = heldControl();
  const panel = control ? control.closest('#workspace, #mixer-view') : null;
  const before = panel ? panel.getBoundingClientRect().top : 0;
  const top = control ? control.getBoundingClientRect().top : 0;
  const otherPending = edits.pendingEntries(songId).some((entry) => !entry.settled) || edits.isDrafting(songId);
  if (!otherPending) await refreshSong(false, true);
  else {
    syncMix();
    live.apply();
  }
  if (state.songId === songId) setStatus(error && error.message ? error.message : 'The change could not be saved.', true);
  rerender();
  if (!panel || top < 0 || top >= window.innerHeight) return;
  requestAnimationFrame(() => {
    const shift = panel.getBoundingClientRect().top - before;
    if (shift) window.scrollBy(0, shift);
  });
}

async function writeTrackUpdate(id, patch) {
  const songId = state.songId;
  const before = state.song && state.song.song && state.song.song.tracks && state.song.song.tracks[id] ? JSON.parse(JSON.stringify(state.song.song.tracks[id])) : null;
  const entry = queueTrackWrite(songId, id, patch, {
    onSuccess: async (res) => {
      if (state.songId !== songId || !state.song || !state.song.song.tracks[id]) return;
      const onlyGain = isOnlyGainChange(before, res.track, patch);
      live.apply();
      if (onlyGain && stripShowsGain(id)) rerenderAroundStrips(id);
      else rerender();
    },
    onError: async (error) => {
      if (state.songId !== songId) return;
      await failWrite(songId, error);
    },
  });
  const outcome = await entry.done;
  return outcome && outcome.ok && outcome.value ? outcome.value.track : undefined;
}

// A committed fader move the strip already shows: rebuilding every strip would repaint the whole mixer for nothing,
// so the rest of the Studio renders as usual and only the detail panel's fader line is brought up to date.
function isOnlyGainChange(before, after, patch) {
  if (!after || Object.keys(patch).join() !== 'gain_db' || Number(after.gain_db) !== Number(patch.gain_db)) return false;
  return JSON.stringify({ ...before, gain_db: 0 }) === JSON.stringify({ ...after, gain_db: 0 });
}

function stripShowsGain(id) {
  const host = $('mixer-view');
  if (!isMixerVisible() || view.section !== 'mixer' || !host.querySelector(':scope > .mixer')) return false;
  const fader = Array.from(host.querySelectorAll('.mixer-rail > .strip.track .strip-fader')).find((input) => input.getAttribute('aria-label') === id + ' fader in decibels');
  const mix = state.mix.get(id);
  return Boolean(fader && mix && Number(fader.value) === Number(mix.gain_db));
}

let keepStrips = false;
function rerenderAroundStrips(id) {
  keepStrips = true;
  try {
    rerender();
  } finally {
    keepStrips = false;
  }
  if (view.detailSub && view.detailSub.id === id && view.detailSub.el.isConnected) view.detailSub.el.textContent = detailSubText(id);
}

async function writeSend(id, bus, value) {
  const item = track(id);
  if (!item) return;
  const next = { ...(item.sends || {}) };
  if (!Number.isFinite(value) || value <= -60) delete next[bus];
  else next[bus] = value;
  const songId = state.songId;
  const entry = queueTrackWrite(songId, id, { sends: next }, {
    endpoint: '/api/track/sends',
    body: { id: songId, track: id, sends: next },
    key: 'track:' + id + ':sends',
    onSuccess: async () => {
      if (state.songId !== songId || !state.song || !state.song.song.tracks[id]) return;
      live.apply();
      rerender();
    },
    onError: async (error) => {
      if (state.songId !== songId) return;
      await failWrite(songId, error);
    },
  });
  live.apply();
  const outcome = await entry.done;
  return outcome && outcome.ok && outcome.value ? outcome.value.track : undefined;
}

async function writeMaster(patch) {
  const songId = state.songId;
  const entry = queueMasterWrite(songId, patch, {
    onSuccess: async () => {
      if (state.songId !== songId || !state.song) return;
      rerender();
    },
    onError: async (error) => {
      if (state.songId !== songId) return;
      await failWrite(songId, error);
    },
  });
  const outcome = await entry.done;
  return outcome && outcome.ok && outcome.value ? outcome.value.master : undefined;
}

async function commitFx(id, nextFx, after) {
  const songId = state.songId;
  const entry = queueTrackWrite(songId, id, { fx: nextFx }, {
    endpoint: '/api/track/fx',
    body: { id: songId, track: id, fx: nextFx },
    key: 'track:' + id + ':fx',
    onSuccess: async (res) => {
      if (state.songId !== songId || !state.song || !state.song.song.tracks[id]) return;
      if (typeof after === 'function') after(res);
      rerender();
    },
    onError: async (error) => {
      if (state.songId !== songId) return;
      await failWrite(songId, error);
    },
  });
  const outcome = await entry.done;
  return outcome && outcome.ok && outcome.value ? outcome.value.track : undefined;
}

function insertEntries(id, item) {
  const chain = Array.isArray(item.fx) ? item.fx : [];
  return chain.map((stage, index) => ({ stage, index, on: !(stage && stage.bypass === true) }));
}

function formatParam(key, value) {
  if (typeof value === 'boolean') return key.replace(/_/g, ' ') + (value ? ' on' : ' off');
  if (typeof value !== 'number' || !Number.isFinite(value)) return key.replace(/_/g, ' ') + ' ' + String(value);
  const num = Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  if (/_db$/.test(key)) return key.slice(0, -3).replace(/_/g, ' ') + ' ' + num + ' dB';
  if (/_ms$/.test(key)) return key.slice(0, -3).replace(/_/g, ' ') + ' ' + num + ' ms';
  if (/_hz$/.test(key)) return key.slice(0, -3).replace(/_/g, ' ') + ' ' + num + ' Hz';
  if (/_seconds$/.test(key)) return key.slice(0, -8).replace(/_/g, ' ') + ' ' + num + ' s';
  if (/_s$/.test(key)) return key.slice(0, -2).replace(/_/g, ' ') + ' ' + num + ' s';
  if (/(_pct|wet_level|dry_level|mix)$/.test(key) && value >= 0 && value <= 1) return key.replace(/_/g, ' ') + ' ' + Math.round(value * 100) + '%';
  if (key === 'ratio') return 'ratio ' + num + ':1';
  return key.replace(/_/g, ' ') + ' ' + num;
}

function formatStage(stage, schema) {
  if (!stage || typeof stage !== 'object') return '';
  const keys = Object.keys(stage).filter((key) => key !== 'fx' && key !== 'bypass');
  if (!keys.length) return 'no parameters';
  const spec = Array.isArray(schema) ? schema.find((item) => item && item.fx === stage.fx) : null;
  const params = spec && Array.isArray(spec.params) ? spec.params : [];
  const ordered = [];
  for (const param of params) {
    if (param && typeof param.name === 'string' && keys.includes(param.name) && !ordered.includes(param.name)) ordered.push(param.name);
  }
  for (const key of keys) if (!ordered.includes(key)) ordered.push(key);
  return ordered.map((key) => formatParam(key, stage[key])).join(' ' + '\u00b7' + ' ');
}

function defaultStage(name) {
  const schema = Array.isArray(view.fxSchema) ? view.fxSchema : [];
  const spec = schema.find((item) => item && item.fx === name);
  const stage = { fx: name };
  if (spec && Array.isArray(spec.params)) {
    for (const param of spec.params) {
      if (!param || typeof param.name !== 'string') continue;
      if (param.default === undefined || param.default === null) continue;
      stage[param.name] = param.default;
    }
  }
  return stage;
}

function addInsert(id, name) {
  const item = track(id);
  if (!item) return;
  const chain = Array.isArray(item.fx) ? item.fx.slice() : [];
  chain.push(defaultStage(name));
  void commitFx(id, chain);
}

function setInsertBypass(id, entry, bypass) {
  const item = track(id);
  if (!item) return;
  const chain = Array.isArray(item.fx) ? item.fx.slice() : [];
  const stage = chain[entry.index];
  if (!stage) return;
  const next = { ...stage };
  if (bypass) next.bypass = true;
  else delete next.bypass;
  chain[entry.index] = next;
  void commitFx(id, chain);
}

function disableInsert(id, entry) {
  setInsertBypass(id, entry, true);
}

function enableInsert(id, entry) {
  setInsertBypass(id, entry, false);
}

function removeInsert(id, entry) {
  const item = track(id);
  if (!item) return;
  const chain = Array.isArray(item.fx) ? item.fx.slice() : [];
  if (entry.index < 0 || entry.index >= chain.length) return;
  chain.splice(entry.index, 1);
  void commitFx(id, chain);
}

function toggleMix(id, field) {
  const current = state.mix.get(id);
  if (!current) return;
  current[field] = !current[field];
  live.apply();
  if (typeof hooks.renderTimeline === 'function') hooks.renderTimeline();
  void writeTrackUpdate(id, { [field]: current[field] });
}

function toggleAutoLane(id) {
  if (view.autoLanes.has(id)) view.autoLanes.delete(id);
  else view.autoLanes.add(id);
  renderMixer();
}

function toggleRead() {
  view.read = !view.read;
  renderMixer();
}

function automationSummary(item) {
  const auto = item && item.automation && typeof item.automation === 'object' ? item.automation : {};
  const parts = [];
  if (Array.isArray(auto.gain_db)) parts.push('Gain ' + auto.gain_db.length + ' pts');
  if (Array.isArray(auto.pan)) parts.push('Pan ' + auto.pan.length + ' pts');
  if (auto.sends && typeof auto.sends === 'object') {
    for (const bus of Object.keys(auto.sends)) parts.push(bus + ' ' + (Array.isArray(auto.sends[bus]) ? auto.sends[bus].length : 0) + ' pts');
  }
  if (Array.isArray(auto.fx)) parts.push('FX ' + auto.fx.length + ' lanes');
  return parts.length ? parts.join(' ' + '\u00b7' + ' ') : 'No automation points yet';
}

function loudnessInfo() {
  const measured = view.measure && view.measure.loudness && typeof view.measure.loudness === 'object' ? view.measure.loudness : null;
  const receiptLoud = state.render && state.render.receipt && state.render.receipt.loudness && typeof state.render.receipt.loudness === 'object' ? state.render.receipt.loudness : null;
  const source = measured || receiptLoud;
  if (!source) return null;
  const integrated = firstNumber(source.integrated_lufs, source.lufs);
  const lra = firstNumber(source.lra);
  const truePeak = firstNumber(source.true_peak_dbtp, source.true_peak_dbfs, source.true_peak);
  if (integrated === null && lra === null && truePeak === null) return null;
  return { integrated, lra, truePeak };
}

function applyMeterRefs(refs, peakDb, holdDb, clip, display, label) {
  if (!refs) return;
  // The cover and the peak line only move, so a running meter is composed and never drawn again.
  // Colour comes from the ladder in controls.css: green to -9 dBFS, amber to -1 dBFS, red above, by position.
  if (refs.cover) refs.cover.style.transform = 'scaleY(' + (1 - meterPct(peakDb) / 100).toFixed(3) + ')';
  if (refs.tick) refs.tick.style.translate = '0 -' + meterPct(holdDb).toFixed(1) + 'cqh';
  const peakText = display !== null && display !== undefined && display > -119.5 ? formatPeak(display) : '\u2013';
  if (refs.peakVal) {
    setNumber(refs.peakVal, peakText);
    refs.peakVal.classList.toggle('clip-text', Boolean(clip));
  }
  if (refs.clip) {
    refs.clip.classList.toggle('on', Boolean(clip));
    setAttr(refs.clip, 'aria-pressed', String(Boolean(clip)));
    setAttr(refs.clip, 'title', clip ? 'Clip latched - click to clear' : 'Clip clear');
  }
  if (refs.meterEl) setAttr(refs.meterEl, 'aria-label', label + ' output meter, peak ' + (refs.peakVal ? refs.peakVal.textContent : peakText) + ' dBFS, ' + (clip ? 'clip latched' : 'clip clear'));
}

function advanceMasterMeter(sample, now) {
  const prev = masterMeterHold;
  const dt = Math.max(0, (now - prev.last_at) / 1000);
  if (sample.peak_db >= prev.hold_db) {
    prev.hold_db = sample.peak_db;
    prev.hold_at = now;
  } else if (now - prev.hold_at > HOLD_MS) {
    prev.hold_db = Math.max(sample.peak_db, prev.hold_db - HOLD_FALL_DB * dt);
    prev.hold_at = now - HOLD_MS;
  }
  prev.peak_db = sample.peak_db;
  prev.last_at = now;
  prev.clip = prev.clip || sample.peak >= 0.999;
}

function updateMeters() {
  if (view.section !== 'mixer') return;
  const now = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
  const meters = trackMeters.all(now);
  const measureTracks = view.measure && view.measure.tracks && typeof view.measure.tracks === 'object' ? view.measure.tracks : {};
  const playing = Boolean(state.playing);
  const readings = {};
  for (const [id, refs] of meterRefs.tracks) {
    const meter = meters[id];
    let peakDb = meter ? meter.peak_db : -120;
    let holdDb = meter ? meter.hold_db : -120;
    let clip = meter ? Boolean(meter.clip) : false;
    let display = peakDb;
    if (peakDb <= -119.5 && !playing) {
      const stat = measureTracks[id];
      const statDb = stat && Number.isFinite(stat.peak_dbfs) ? stat.peak_dbfs : null;
      if (statDb !== null) {
        peakDb = statDb;
        holdDb = statDb;
        clip = statDb >= 0;
        display = statDb;
      }
    }
    readings[id] = { peakDb, holdDb, clip, display };
    applyMeterRefs(refs, peakDb, holdDb, clip, display, id);
  }
  if (meterRefs.master) {
    let sample = { peak: 0, rms: 0, peak_db: -120, rms_db: -120 };
    if (playing && live.analyser && typeof live.analyser.getFloatTimeDomainData === 'function') {
      const size = live.analyser.fftSize || 2048;
      if (!masterSamples || masterSamples.length !== size) masterSamples = new Float32Array(size);
      live.analyser.getFloatTimeDomainData(masterSamples);
      sample = measureSamples(masterSamples);
      advanceMasterMeter(sample, now);
    } else if (!playing && view.measure && view.measure.master && Number.isFinite(view.measure.master.peak_dbfs)) {
      const statDb = view.measure.master.peak_dbfs;
      advanceMasterMeter({ peak: Math.max(0, statDb), rms: 0, peak_db: statDb, rms_db: statDb }, now);
      masterMeterHold.clip = statDb >= 0;
    } else {
      advanceMasterMeter(sample, now);
    }
    applyMeterRefs(meterRefs.master, masterMeterHold.peak_db, masterMeterHold.hold_db, masterMeterHold.clip, masterMeterHold.peak_db, 'Master');
  }
  const detail = meterRefs.detail;
  if (detail) {
    let reading = readings[detail.id];
    if (!reading) {
      const meter = meters[detail.id];
      reading = {
        peakDb: meter ? meter.peak_db : -120,
        holdDb: meter ? meter.hold_db : -120,
        clip: meter ? Boolean(meter.clip) : false,
        display: meter ? meter.peak_db : -120,
      };
    }
    const peakText = reading.display !== null && reading.display !== undefined && reading.display > -119.5 ? formatPeak(reading.display) : '\u2013';
    setNumber(detail.peakEl, 'Peak ' + peakText);
    detail.clipEl.classList.toggle('on', Boolean(reading.clip));
    setAttr(detail.clipEl, 'title', reading.clip ? 'Clip latched' : 'Clip clear');
  }
}

function stopMeterLoop() {
  stopMeters?.();
  stopMeters = null;
}

function startMeterLoop() {
  stopMeterLoop();
  stopMeters = everyFrame(() => {
    if (!isMixerVisible() || view.section !== 'mixer') { stopMeterLoop(); return; }
    updateMeters();
  });
}

function renderHead() {
  const sectionTabs = h(
    'div',
    { class: 'segmented', role: 'group', 'aria-label': 'Mixer section' },
    h('button', { type: 'button', class: 'seg', 'aria-pressed': String(view.section === 'mixer'), text: 'Channels', onclick: () => { view.section = 'mixer'; renderMixer(); } }),
    h('button', { type: 'button', class: 'seg', 'aria-pressed': String(view.section === 'routing'), text: 'Routing', onclick: () => { view.section = 'routing'; renderMixer(); } }),
    h('button', { type: 'button', class: 'seg', 'aria-pressed': String(view.section === 'lowers'), text: 'Who lowers whom', onclick: () => { view.section = 'lowers'; renderMixer(); } }),
    h('button', { type: 'button', class: 'seg', 'aria-pressed': String(view.section === 'balance'), text: 'Balance', onclick: () => { view.section = 'balance'; renderMixer(); } }),
  );
  const whole = view.section === 'lowers' || view.section === 'balance';
  const layoutTabs = h(
    'div',
    { class: 'segmented', role: 'group', 'aria-label': 'Mixer layout' },
    LAYOUTS.map((name) =>
      h('button', {
        type: 'button',
        class: 'seg',
        'aria-pressed': String(view.layout === name),
        title: 'Mixer layout: ' + LAYOUT_LABELS[name],
        text: LAYOUT_LABELS[name],
        onclick: () => {
          view.layout = name;
          renderMixer();
        },
      }),
    ),
  );
  // The arrangement's view switch is hidden with the arrangement, so the mixer carries its own way back.
  const viewTabs = h(
    'div',
    { class: 'segmented view-switch', role: 'group', 'aria-label': 'Workspace view' },
    h('button', { type: 'button', class: 'seg', 'aria-pressed': 'false', text: 'Arrangement', onclick: () => { hooks.showView?.('arrangement'); $('view-arrangement')?.focus(); } }),
    h('button', { type: 'button', class: 'seg', 'aria-pressed': 'true', text: 'Mixer' }),
  );
  const note = infoButton(
    'About the mixer meters',
    h('p', { class: 'mixer-note', text: 'Live track meters are post-insert and pre-fader: they do not show sends, returns, sidechain or the master chain. Return levels come from the last render.' }),
  );
  return h(
    'div',
    { class: 'mixer-head' },
    h('h2', { class: 'vh', text: 'Mixer' }),
    h('div', { class: 'mixer-nav' }, viewTabs, h('div', { class: 'mixer-sec' }, h('span', { class: 'tool-sep', 'aria-hidden': 'true' }), sectionTabs)),
    whole ? null : layoutTabs,
    whole ? null : note,
    whole ? null : h('button', { type: 'button', class: 'btn small', text: 'Refresh song', title: 'Re-read the song from /api/song', onclick: () => { void refreshSong(true, false); } }),
    whole ? null : h('button', { type: 'button', class: 'btn small', text: view.measureLoading ? 'Measuring\u2026' : 'Measure', title: 'Read loudness and render levels from /api/measure', onclick: () => { void ensureMeasure(true); } }),
  );
}

function renderTrackStrip(id) {
  const item = track(id);
  if (!item) return h('div');
  const mix = state.mix.get(id) || { gain_db: Number(item.gain_db) || 0, pan: Number(item.pan) || 0, mute: Boolean(item.mute), solo: Boolean(item.solo) };
  const locked = Boolean(item.locked);
  const entries = insertEntries(id, item);
  const buses = returnBuses();
  const autoOn = view.autoLanes.has(id);
  const sends = item.sends && typeof item.sends === 'object' ? item.sends : {};

  const head = h(
    'div',
    { class: 'strip-head' },
    h('div', { class: 'strip-meta' }, h('span', { text: pad2(trackIds().indexOf(id) + 1) }), h('span', { text: String(item.kind || 'track').toUpperCase() })),
    h('button', { type: 'button', class: 'strip-name', title: 'Select ' + id, text: id, onclick: () => selectInMixer(id) }),
  );

  const inserts = h('div', { class: 'inserts' }, h('div', { class: 'sec-label' }, h('span', { text: 'Inserts' }), h('span', { class: 'micro', text: String(slotsOf('track:' + id).length) })), stripSlots('track:' + id));

  const sendRows = [];
  if (buses.length) {
    for (const bus of buses) {
      const hasSend = Object.prototype.hasOwnProperty.call(sends, bus) && Number.isFinite(Number(sends[bus]));
      const current = hasSend ? Number(sends[bus]) : -60;
      const off = !hasSend || current <= -60;
      const val = h('span', { class: 'val' + (off ? ' off' : ''), text: off ? 'off' : current.toFixed(1) });
      sendRows.push(
        h(
          'div',
          { class: 'send-row' },
          h('div', { class: 'send-head' }, h('span', { text: bus }), val),
          h('input', {
            type: 'range',
            class: 'mixer-range',
            min: '-60',
            max: '12',
            step: '0.5',
            value: String(current),
            disabled: locked,
            'aria-label': id + ' send to ' + bus + ' in decibels',
            oninput: (event) => {
              const value = Number(event.target.value);
              val.textContent = value <= -60 ? 'off' : value.toFixed(1);
              val.classList.toggle('off', value <= -60);
              live.rack.preview('send', value, id, bus);
            },
            onchange: (event) => {
              void writeSend(id, bus, Number(event.target.value));
              live.rack.preview('send', undefined, id, bus);
            },
          }),
        ),
      );
    }
  } else {
    sendRows.push(h('p', { class: 'muted strip-empty', text: 'No returns' }));
  }
  const sendsBlock = h('div', { class: 'sends' }, h('div', { class: 'sec-label' }, h('span', { text: 'Sends' }), h('span', { class: 'micro', text: 'post' })), sendRows);

  const panVal = h('span', { class: 'val', text: panLabel(mix.pan) });
  const panBlock = h(
    'div',
    { class: 'pan-block' },
    h('div', { class: 'pan-head' }, h('span', { text: 'Pan' }), panVal),
    panDial(h('input', {
      type: 'range',
      class: 'mixer-range',
      min: '-1',
      max: '1',
      step: '0.05',
      value: String(mix.pan),
      disabled: locked,
      'aria-label': id + ' pan',
      oninput: (event) => {
        const current = state.mix.get(id);
        if (!current) return;
        current.pan = Number(event.target.value);
        panVal.textContent = panLabel(current.pan);
        live.apply();
      },
      onchange: (event) => {
        void writeTrackUpdate(id, { pan: Number(event.target.value) });
      },
    })),
  );

  const toggles = h(
    'div',
    { class: 'toggles' },
    h('button', { type: 'button', class: 'tog mute', title: 'Mute ' + id, 'aria-pressed': String(Boolean(mix.mute)), text: 'M', disabled: locked, onclick: () => toggleMix(id, 'mute') }),
    h('button', { type: 'button', class: 'tog solo', title: 'Solo ' + id, 'aria-pressed': String(Boolean(mix.solo)), text: 'S', disabled: locked, onclick: () => toggleMix(id, 'solo') }),
    h('button', { type: 'button', class: 'tog auto', title: (autoOn ? 'Hide' : 'Show') + ' automation lane for ' + id, 'aria-pressed': String(autoOn), text: 'A', onclick: () => toggleAutoLane(id) }),
  );

  const readVal = h('span', { text: fmtLevel(mix.gain_db) });
  const fader = h('input', {
    type: 'range',
    class: 'strip-fader',
    min: '-48',
    max: '12',
    step: '0.5',
    value: String(mix.gain_db),
    disabled: locked,
    'aria-label': id + ' fader in decibels',
    oninput: (event) => {
      const current = state.mix.get(id);
      if (!current) return;
      current.gain_db = Number(event.target.value);
      readVal.textContent = fmtLevel(current.gain_db);
      live.apply();
    },
    onchange: (event) => {
      void writeTrackUpdate(id, { gain_db: Number(event.target.value) });
    },
  });
  const clip = h('button', {
    type: 'button',
    class: 'clip',
    title: 'Clip clear',
    'aria-label': id + ' clip indicator, click to clear',
    'aria-pressed': 'false',
    onclick: () => {
      trackMeters.resetClip(id);
      updateMeters();
    },
  });
  const fill = h('div', { class: 'meter-fill' });
  const cover = h('div', { class: 'meter-cover' });
  const tick = h('div', { class: 'peak-tick' });
  const peakVal = h('span', { class: 'peak-val', text: '\u2013' });
  const meterEl = h('div', { class: 'meter' }, fill, cover, tick);
  const meterCol = h('div', { class: 'meter-col', role: 'img', 'aria-label': id + ' output meter' }, clip, meterEl, peakVal);
  meterRefs.tracks.set(id, { id, cover, tick, clip, peakVal, meterEl, meterCol });

  const autoBlock = h('div', { class: 'strip-auto', hidden: !autoOn }, h('span', { class: 'muted', text: automationSummary(item) }));

  return h(
    'section',
    { class: 'strip track narrow' + (state.selected === id && !shownReturn() ? ' selected' : ''), 'aria-label': id + ' channel strip', 'data-tone': trackTone(id) },
    head,
    inserts,
    sendsBlock,
    panBlock,
    toggles,
    h('div', { class: 'fader-zone' }, faderScale(-48, 12), fader, meterCol),
    h('div', { class: 'strip-foot' }, h('div', { class: 'fader-read' }, readVal, ' ', h('small', { text: 'dB' }))),
    autoBlock,
  );
}

function detailSubText(id) {
  const item = track(id);
  const mix = state.mix.get(id) || { gain_db: Number(item.gain_db) || 0 };
  const index = trackIds().indexOf(id) + 1;
  return 'Track ' + pad2(index) + ' ' + '\u00b7' + ' ' + String(item.kind || 'track') + ' ' + '\u00b7' + ' ' + engineLabel(item.engine) + ' ' + '\u00b7' + ' Fader ' + Number(mix.gain_db).toFixed(1) + ' dB';
}

function shownReturn() {
  return state.returnShown && returnBuses().includes(state.returnShown) ? state.returnShown : '';
}

function renderReturnDetail(bus) {
  const head = h(
    'div',
    { class: 'detail-head' },
    h('div', { class: 'detail-title-wrap' }, h('div', { class: 'eyebrow', text: 'Selected return' }), h('div', { class: 'detail-title' }, h('h2', { text: bus }))),
  );
  return h('aside', { class: 'detail mixer-detail', 'aria-label': 'Selected return detail' }, head, channelPanel('return:' + bus, { compact: true, sends: false }));
}

function renderDetail() {
  if (shownReturn()) return renderReturnDetail(shownReturn());
  const id = state.selected && track(state.selected) ? state.selected : trackIds()[0] || '';
  const wrap = h('aside', { class: 'detail mixer-detail', 'aria-label': 'Selected track detail' });
  if (id && track(id)) {
    wrap.dataset.tone = trackTone(id);
    wrap.dataset.track = id;
  }
  if (!id || !track(id)) {
    wrap.append(h('p', { class: 'muted', text: 'Select a track to open its detail panel.' }));
    return wrap;
  }
  const item = track(id);
  const mix = state.mix.get(id) || { gain_db: Number(item.gain_db) || 0, pan: Number(item.pan) || 0, mute: Boolean(item.mute), solo: Boolean(item.solo) };
  const locked = Boolean(item.locked);
  const entries = insertEntries(id, item);
  const buses = returnBuses();
  const sends = item.sends && typeof item.sends === 'object' ? item.sends : {};
  const autoOn = view.autoLanes.has(id);
  const detailSub = h('div', { class: 'detail-sub', text: detailSubText(id) });
  view.detailSub = { id, el: detailSub };

  const autoChip = h('button', {
    type: 'button',
    class: 'mix-chip' + (autoOn ? ' accent' : ''),
    'aria-pressed': String(autoOn),
    text: autoOn ? 'Auto lane on' : 'Auto lane off',
    title: 'Toggle the automation lane for ' + id,
    onclick: () => toggleAutoLane(id),
  });
  const head = h(
    'div',
    { class: 'detail-head' },
    h(
      'div',
      { class: 'detail-title-wrap' },
      h('div', { class: 'eyebrow', text: 'Selected track' }),
      h('div', { class: 'detail-title' }, h('h2', { text: id }), autoChip),
      detailSub,
    ),
    h('button', { type: 'button', class: 'mix-chip accent read-chip', 'aria-pressed': String(view.read), text: 'Read', title: 'Automation read mode', onclick: () => toggleRead() }),
  );

  const panVal = h('span', { class: 'val', text: panLabel(mix.pan) });
  const quickPan = h(
    'div',
    { class: 'quick-pan' },
    h('div', { class: 'send-head' }, h('span', { text: 'Pan' }), panVal),
    panDial(h('input', {
      type: 'range',
      class: 'mixer-range',
      min: '-1',
      max: '1',
      step: '0.05',
      value: String(mix.pan),
      disabled: locked,
      'aria-label': id + ' pan in the detail panel',
      oninput: (event) => {
        const current = state.mix.get(id);
        if (!current) return;
        current.pan = Number(event.target.value);
        panVal.textContent = panLabel(current.pan);
        live.apply();
      },
      onchange: (event) => {
        void writeTrackUpdate(id, { pan: Number(event.target.value) });
      },
    })),
  );
  const quickMs = h(
    'div',
    { class: 'quick-ms' },
    h('button', { type: 'button', class: 'tog mute', title: 'Mute ' + id, 'aria-pressed': String(Boolean(mix.mute)), text: 'M', disabled: locked, onclick: () => toggleMix(id, 'mute') }),
    h('button', { type: 'button', class: 'tog solo', title: 'Solo ' + id, 'aria-pressed': String(Boolean(mix.solo)), text: 'S', disabled: locked, onclick: () => toggleMix(id, 'solo') }),
    h('button', { type: 'button', class: 'tog auto', title: (autoOn ? 'Hide' : 'Show') + ' automation lane for ' + id, 'aria-pressed': String(autoOn), text: 'A', onclick: () => toggleAutoLane(id) }),
  );
  const quickClip = h('span', { class: 'clip', title: 'Clip clear' });
  const quickPeak = h('span', { text: 'Peak \u2013' });
  meterRefs.detail = { id, clipEl: quickClip, peakEl: quickPeak };
  const quickRow = h('div', { class: 'detail-quick' }, quickPan, quickMs, h('div', { class: 'quick-meter' }, quickClip, quickPeak));

  const insRows = [];
  // The tools are on the Channel above; this list keeps the older effects.
  const older = entries.filter((entry) => !String(entry.stage.fx).startsWith('paw:'));
  older.forEach((entry) => {
    const position = entries.indexOf(entry);
    const full = formatStage(entry.stage, view.fxSchema);
    const stateButton = h('button', {
      type: 'button',
      class: 'tog ins-state',
      'aria-pressed': String(entry.on),
      text: entry.on ? 'ON' : 'OFF',
      title: entry.on ? 'Bypass this insert (kept in the chain at this position; the engine skips it)' : 'Enable this insert (the engine processes it again)',
      disabled: locked,
      onclick: () => {
        if (entry.on) disableInsert(id, entry);
        else enableInsert(id, entry);
      },
    });
    insRows.push(
      h(
        'div',
        { class: 'ins-row' + (entry.on ? '' : ' off') },
        h('span', { class: 'ins-num', text: pad2(position + 1) }),
        h('button', { type: 'button', class: 'ins-name', 'aria-label': 'Open ' + id + ' insert ' + (position + 1) + ': ' + entry.stage.fx, title: 'Open ' + entry.stage.fx, text: entry.stage.fx, onclick: () => openEffectSheet('track:' + id, position, 'Open ' + id + ' insert ' + (position + 1) + ': ' + entry.stage.fx) }),
        h('span', { class: 'ins-params', title: full, text: full }),
        stateButton,
        h('button', { type: 'button', class: 'ins-remove', text: 'x', title: 'Remove insert ' + entry.stage.fx, 'aria-label': 'Remove insert ' + entry.stage.fx, disabled: locked, onclick: () => removeInsert(id, entry) }),
      ),
    );
  });
  const schemaList = Array.isArray(view.fxSchema) ? view.fxSchema : [];
  const addLabel = view.fxSchemaLoading ? 'Loading inserts\u2026' : schemaList.length ? '+ Add insert' : view.fxSchemaFailed ? 'Insert list unavailable' : '+ Add insert';
  const addSelect = h(
    'select',
    {
      class: 'ins-add',
      disabled: locked || !schemaList.length,
      'aria-label': 'Add insert to ' + id,
      onchange: (event) => {
        const value = event.target.value;
        if (value) addInsert(id, value);
      },
    },
    h('option', { value: '', text: addLabel }),
    schemaList.map((entry) => h('option', { value: entry.fx, text: entry.fx })),
  );
  addSelect.value = '';
  insRows.push(h('div', { class: 'ins-row empty' }, h('span', { class: 'ins-num', text: pad2(entries.length + 1) }), addSelect));
  const channel = channelPanel('track:' + id, { compact: true, sends: false });
  const insertsSection = h(
    'section',
    { class: 'detail-sec', 'aria-label': id + ' inserts' },
    h('div', { class: 'sec-head' }, h('h3', { text: 'Inserts' }), h('span', { class: 'hint', text: older.length + ' slot' + (older.length === 1 ? '' : 's') })),
    h('div', { class: 'ins-list' }, insRows),
  );

  const sendRows = [];
  if (buses.length) {
    for (const bus of buses) {
      const hasSend = Object.prototype.hasOwnProperty.call(sends, bus) && Number.isFinite(Number(sends[bus]));
      const current = hasSend ? Number(sends[bus]) : -60;
      const off = !hasSend || current <= -60;
      const val = h('span', { class: 'dsend-val', text: off ? 'off' : current.toFixed(1) + ' dB' });
      sendRows.push(
        h(
          'div',
          { class: 'dsend-row' },
          h('span', { class: 'dsend-name', text: bus }),
          h('span', { class: 'send-fader' }, h('input', {
            type: 'range',
            class: 'mixer-range',
            min: '-60',
            max: '12',
            step: '0.5',
            value: String(current),
            disabled: locked,
            'aria-label': id + ' send to ' + bus + ' in decibels',
            oninput: (event) => {
              const value = Number(event.target.value);
              val.textContent = value <= -60 ? 'off' : value.toFixed(1) + ' dB';
              live.rack.preview('send', value, id, bus);
            },
            onchange: (event) => {
              void writeSend(id, bus, Number(event.target.value));
              live.rack.preview('send', undefined, id, bus);
            },
          }), faderScale(-60, 12, [12, 0, -12, -24, -60], 'off')),
          val,
        ),
      );
    }
  } else {
    sendRows.push(h('p', { class: 'muted', text: 'No return buses yet.' }));
  }
  const sendsSection = h(
    'section',
    { class: 'detail-sec', 'aria-label': id + ' sends' },
    h('div', { class: 'sec-head' }, h('h3', { text: 'Sends' }), h('span', { class: 'hint', text: 'Post-fader ' + '\u00b7' + ' ' + (buses.join(' / ') || 'no returns') })),
    h('div', { class: 'dsend-list' }, sendRows),
  );

  const autoPanel = h('div', { class: 'auto-panel', 'data-track': id });
  const autoSection = h(
    'section',
    { class: 'detail-sec auto-sec', 'aria-label': id + ' automation' },
    autoPanel,
  );
  if (typeof hooks.renderAutomationPanel === 'function') {
    try {
      hooks.renderAutomationPanel(autoPanel, id);
    } catch (error) {
      autoPanel.append(h('p', { class: 'muted auto-empty', text: 'Automation panel unavailable.' }));
      if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn('Automation panel failed:', error);
    }
  } else {
    autoPanel.append(h('p', { class: 'muted auto-empty', text: 'Automation panel unavailable.' }));
  }

  const pathNames = slotsOf('track:' + id).filter((slot) => (slot.record ? machineOn('track:' + id, slot.record) : !slot.stage.bypass))
    .map((slot) => (slot.record ? machineName(slot.record) : stageName('track:' + id, slot.stage)));
  pathNames.push('Fader', 'Master');
  const footer = h('div', { class: 'detail-foot' }, h('span', { text: 'Signal path' }), h('span', { class: 'mono', text: pathNames.join(' ' + '\u2192' + ' ') }));

  wrap.append(head, quickRow, channel, insertsSection, sendsSection, autoSection, footer);
  return wrap;
}

function renderMaster() {
  const song = state.song.song;
  const master = song.master && typeof song.master === 'object' ? song.master : {};
  const gain = Number.isFinite(Number(master.gain_db)) ? Number(master.gain_db) : 0;
  const ceilingValue = master.ceiling_db === null || master.ceiling_db === undefined ? null : Number(master.ceiling_db);
  const ceiling = ceilingValue !== null && Number.isFinite(ceilingValue) ? ceilingValue : null;
  const fx = Array.isArray(master.fx) ? master.fx : [];
  const limiter = fx.find((stage) => stage && (stage.fx === 'Limiter' || stage.fx === 'BrickwallLimiter'));
  const release = limiter && Number.isFinite(Number(limiter.release_ms)) ? Number(limiter.release_ms) : null;
  const loud = loudnessInfo();
  const targetValue = master.loudness_target_lufs;
  const target = typeof targetValue === 'number' && Number.isFinite(targetValue) ? targetValue : null;
  const integrated = loud ? loud.integrated : null;
  const lra = loud ? loud.lra : null;
  const truePeak = loud ? loud.truePeak : null;

  const chainOn = fx.some((stage) => !stage.bypass);
  const chainBlock = h('div', { class: 'master-chain' }, h('div', { class: 'sec-label' }, h('span', { text: 'Master chain' }), h('span', { class: 'micro', text: chainOn ? 'on' : 'off' })), stripSlots('master'));

  const ceilingVal = h('span', { class: 'val', text: ceiling === null ? 'off' : ceiling.toFixed(1) + ' dB' });
  const ceilingBlock = h(
    'div',
    { class: 'ceiling' },
    h('div', { class: 'send-head' }, h('span', { text: 'Limiter ceiling' }), ceilingVal),
    h('input', {
      type: 'range',
      class: 'mixer-range',
      min: '-30',
      max: '0',
      step: '0.1',
      value: String(ceiling === null ? -1 : ceiling),
      'aria-label': 'Limiter ceiling in decibels',
      oninput: (event) => {
        ceilingVal.textContent = Number(event.target.value).toFixed(1) + ' dB';
      },
      onchange: (event) => {
        void writeMaster({ ceiling_db: Number(event.target.value) });
      },
    }),
    h('div', { class: 'ceiling-sub' }, h('span', { text: release !== null ? 'Release ' + release + ' ms' : 'Release default' }), h('span', { text: limiter ? 'Limiter on' : 'No limiter' })),
  );

  const scalePct = (lufs) => clamp((lufs + 24) / 16, 0, 1) * 100;
  const nowPct = integrated !== null ? scalePct(integrated) : 0;
  const targetPct = target !== null ? scalePct(target) : 0;
  const loudBar = h(
    'div',
    {
      class: 'loud-bar',
      role: 'img',
      'aria-label':
        integrated !== null
          ? 'Integrated loudness ' + integrated.toFixed(1) + ' LUFS' + (target !== null ? ' against target ' + target.toFixed(1) + ' LUFS' : ', no target')
          : 'Loudness not measured yet',
    },
    h('div', { class: 'loud-fill', style: 'width:' + nowPct.toFixed(1) + '%' }),
    h('div', { class: 'loud-target-line', style: target !== null ? 'left:' + targetPct.toFixed(1) + '%' : 'display:none', title: target !== null ? 'Target ' + target.toFixed(1) + ' LUFS' : 'Target off' }),
    h('div', { class: 'loud-now', style: integrated !== null ? 'left:' + nowPct.toFixed(1) + '%' : 'display:none', title: integrated !== null ? 'Integrated ' + integrated.toFixed(1) + ' LUFS' : 'Not measured' }),
  );
  const loudnessBlock = h(
    'div',
    { class: 'loudness', 'aria-label': 'Loudness readout' },
    h('div', { class: 'sec-label' }, h('span', { text: 'Loudness' }), h('span', { class: 'micro', text: 'EBU R128' })),
    h('div', { class: 'loud-big' }, integrated !== null ? integrated.toFixed(1) : '\u2013', ' ', h('small', { text: 'LUFS' })),
    h('div', { class: 'loud-int', text: view.measureLoading ? 'Measuring this render\u2026' : 'Integrated loudness' }),
    h('div', { class: 'loud-tp' }, h('span', { text: 'True peak' }), h('strong', { text: truePeak !== null ? truePeak.toFixed(1) + ' dBTP' : '\u2013' })),
    h('div', { class: 'loud-tp' }, h('span', { text: 'Range (LRA)' }), h('strong', { text: lra !== null ? lra.toFixed(1) + ' LU' : '\u2013' })),
    h('div', { class: 'loud-tp' }, h('span', { text: 'Target' }), h('strong', { class: 'tgt-val', text: target !== null ? target.toFixed(1) + ' LUFS' : 'off' })),
    loudBar,
    h('div', { class: 'loud-scale', 'aria-hidden': 'true' }, h('span', { class: 'lo', text: '-24' }), h('span', { class: 'tgt', text: 'target' }), h('span', { class: 'hi', text: '-8' })),
    view.measureError ? h('p', { class: 'muted loud-note', text: 'Measure failed: ' + view.measureError }) : null,
  );

  const readVal = h('span', { text: gain.toFixed(1) });
  const fader = h('input', {
    type: 'range',
    class: 'strip-fader',
    min: '-60',
    max: '12',
    step: '0.5',
    value: String(gain),
    'aria-label': 'Master fader in decibels',
    oninput: (event) => {
      readVal.textContent = Number(event.target.value).toFixed(1);
    },
    onchange: (event) => {
      void writeMaster({ gain_db: Number(event.target.value) });
    },
  });
  const clip = h('button', {
    type: 'button',
    class: 'clip',
    title: 'Clip clear',
    'aria-label': 'Master clip indicator, click to clear',
    'aria-pressed': 'false',
    onclick: () => {
      masterMeterHold.clip = false;
      updateMeters();
    },
  });
  const fill = h('div', { class: 'meter-fill' });
  const cover = h('div', { class: 'meter-cover' });
  const tick = h('div', { class: 'peak-tick' });
  const peakVal = h('span', { class: 'peak-val', text: '\u2013' });
  const meterEl = h('div', { class: 'meter' }, fill, cover, tick);
  const meterCol = h('div', { class: 'meter-col', role: 'img', 'aria-label': 'Master output meter' }, clip, meterEl, peakVal);
  meterRefs.master = { id: 'master', cover, tick, clip, peakVal, meterEl, meterCol };


  return h(
    'section',
    { class: 'strip master', 'aria-label': 'Master strip' },
    h('div', { class: 'strip-head' }, h('div', { class: 'strip-meta' }, h('span', { text: 'OUT' }), h('span', { text: 'STEREO' })), h('div', { class: 'strip-name', text: 'Master' })),
    chainBlock,
    ceilingBlock,
    loudnessBlock,
    h('div', { class: 'fader-zone' }, faderScale(-60, 12, [12, 6, 0, -6, -12, -24, -48, -60]), fader, meterCol),
    h('div', { class: 'strip-foot' }, h('div', { class: 'fader-read' }, readVal, ' ', h('small', { text: 'dB' }))),
  );
}

export function mount() {
  hooks.renderMixer = renderMixer;
  // Automation lanes sit in the Channels section.
  hooks.showChannels = () => { view.section = 'mixer'; };
  hooks.showBalance = () => {
    closeSheet();
    view.section = 'balance';
    hooks.showView?.('mixer');
    renderMixer();
  };
  hooks.showWhoLowers = (target) => {
    closeSheet();
    view.section = 'lowers';
    duckView.sel = connectionsOf(target).slice(0, 1).map((link) => link.id);
    hooks.showView?.('mixer');
  };
  if (state.song && state.view === 'mixer') renderMixer();
}

/** Below 600 px the rail shows three whole channels; this line says which ones and that more are a swipe away. */
let pagerObserver = null;
function railPager(rail) {
  if (pagerObserver) pagerObserver.disconnect();
  pagerObserver = null;
  const pager = h('p', { class: 'mixer-pager', 'aria-hidden': 'true' });
  const update = () => {
    const strips = Array.from(rail.children).filter((el) => el.classList.contains('strip'));
    const width = strips.length ? strips[0].getBoundingClientRect().width : 0;
    if (!width) return;
    const first = Math.round(rail.scrollLeft / width);
    const shown = Math.max(1, Math.round(rail.clientWidth / width));
    const last = Math.min(strips.length, first + shown);
    pager.textContent = 'Channels ' + (first + 1) + '–' + last + ' of ' + strips.length + (last < strips.length ? ' · swipe for more' : '');
  };
  rail.addEventListener('scroll', update, { passive: true });
  if (typeof ResizeObserver === 'function') {
    pagerObserver = new ResizeObserver(update);
    pagerObserver.observe(rail);
  }
  return pager;
}

// In Strips + detail the channel faders take the height the strips leave free. Each strip leaves a different
// amount, so every track and return fader is set to the shortest one: one length, one scale, across the row.
let evenObserver = null;
function evenFaders(root) {
  if (evenObserver) evenObserver.disconnect();
  evenObserver = null;
  if (typeof ResizeObserver !== 'function' || root.dataset.layout !== 'strips-detail') return;
  const body = root.querySelector('.mixer-body');
  if (!body) return;
  const measure = () => root.isConnected && holdHeight(root.parentElement, () => {
    root.style.removeProperty('--mixer-fader-h');
    if (!window.matchMedia('(min-width: 1101px)').matches) return;
    const zones = Array.from(root.querySelectorAll('.mixer-rail > .strip:is(.track, .ret) > .fader-zone'));
    const heights = zones.map((zone) => zone.getBoundingClientRect().height).filter((height) => height > 0);
    if (heights.length) root.style.setProperty('--mixer-fader-h', Math.floor(Math.min(...heights)) + 'px');
  });
  // The observer's first callback measures before the first paint, then again only when the width or the window height
  // changes; the faders' own new length never retriggers it.
  let key = '';
  evenObserver = new ResizeObserver(() => {
    const next = body.clientWidth + 'x' + window.innerHeight;
    if (next === key) return;
    key = next;
    measure();
  });
  evenObserver.observe(body);
}

// A rebuild replaces every control. The one that had focus gets it back by name: its strip or panel and its own label,
// which carry the track. Only a name that exactly one control has, before and after, is restored, so the next tap,
// Space or Tab carries on from the same control and focus never passes to another track's control.
// A toggle whose label flips with its state (A, an insert's ON/OFF) is found by its class in the same strip or panel.
function controlNames(el) {
  const region = el.parentElement && el.parentElement.closest('section[aria-label], aside[aria-label]');
  const base = (region ? (region.dataset.track || '') + '|' + region.getAttribute('aria-label') : '') + '|' + el.tagName + '|';
  return [base + (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent.trim()), base + el.className];
}

function onlyControl(host, index, name) {
  const found = Array.from(host.querySelectorAll('button, input, select')).filter((el) => controlNames(el)[index] === name);
  return found.length === 1 ? found[0] : null;
}

function focusedNames(host) {
  const el = document.activeElement;
  if (!el || el === host || typeof host.contains !== 'function' || !host.contains(el) || el.closest('.paw')) return [];
  return controlNames(el).map((name, index) => [index, name]).filter(([index, name]) => onlyControl(host, index, name) === el);
}

export function renderMixer() {
  const host = $('mixer-view');
  if (!host) return;
  if (edits.deferPaint('mixer', renderMixer)) return;
  if (keepStrips) return;
  if (holdForMenu(host, renderMixer)) return;
  holdHeight(host, () => fillMixer(host));
}

// The rebuild empties the Mixer and the fader measure lets the strips fall back to their own height; anything that
// lays the page out in between would find it shorter and scroll it up to fit. The Mixer keeps its height meanwhile.
function holdHeight(host, run) {
  host.style.minHeight = host.offsetHeight + 'px';
  try {
    run();
  } finally {
    host.style.minHeight = '';
  }
}

function fillMixer(host) {
  stopMeterLoop();
  const refocus = focusedNames(host);
  // The Channel's own controls find their place again by themselves.
  const restoreFocus = document.activeElement?.closest?.('.paw') ? keepFocus(host) : null;
  const swiped = view.lastSongId === state.songId ? host.querySelector('.mixer-rail')?.scrollLeft : 0;
  clear(host);
  meterRefs = { tracks: new Map(), master: null, detail: null };
  if (!state.song || !state.song.song) {
    host.append(h('p', { class: 'muted mixer-empty', text: 'No song is loaded.' }));
    return;
  }
  if (view.lastSongId !== state.songId) {
    view.lastSongId = state.songId;
    state.returnShown = '';
    view.measure = null;
    view.measureKey = '';
    view.measureError = '';
    view.measureLoading = false;
    view.autoLanes.clear();
    view.songRefreshFor = '';
    trackMeters.reset();
    masterMeterHold.peak_db = -120;
    masterMeterHold.hold_db = -120;
    masterMeterHold.hold_at = 0;
    masterMeterHold.last_at = 0;
    masterMeterHold.clip = false;
  }
  const root = h('div', { class: 'mixer layout-' + view.layout, 'data-layout': view.layout, 'data-section': view.section });
  root.append(renderHead());
  const whole = view.section === 'lowers' || view.section === 'balance';
  if (!whole || !onPhone()) closeMixerSheet();
  if (view.section === 'routing') {
    root.append(renderRoutingView({ refresh: rerender }));
  } else if (whole) {
    const shown = view.section === 'lowers' ? whoLowers(rerender) : balanceView(rerender);
    if (onPhone()) {
      // On a phone the whole-mix views come up as a sheet, under their own two keys.
      showMixerSheet([seg('Mixer › View', [['lowers', 'Who lowers whom'], ['balance', 'Balance']], view.section, { cls: 'mixtab', pick: (section) => { view.section = section; renderMixer(); } }), shown],
        () => { view.section = 'mixer'; renderMixer(); });
    } else {
      root.append(shown);
    }
  } else {
    const rail = h('div', { class: 'mixer-rail', role: 'group', 'aria-label': 'Channel strips' });
    const ids = trackIds();
    for (const id of ids) rail.append(renderTrackStrip(id));
    if (!ids.length) rail.append(h('p', { class: 'muted', text: 'No tracks in this song.' }));
    const returns = state.song.song.returns && typeof state.song.song.returns === 'object' ? state.song.song.returns : {};
    for (const bus of Object.keys(returns)) rail.append(renderReturnStrip(bus, returns[bus], { refresh: rerender, selected: state.returnShown === bus, select: selectReturn }));
    const rows = slotRows([...ids.map((id) => 'track:' + id), ...Object.keys(returns).map((bus) => 'return:' + bus)]);
    // On each strip, not the rail: Learn's close-up copies a strip and has to lay it out the same.
    for (const strip of rail.querySelectorAll(':scope > .strip')) strip.style.setProperty('--fx-rows', rows);
    root.append(h('div', { class: 'mixer-body' }, h('div', { class: 'mixer-channels' }, rail, railPager(rail)), renderDetail(), renderMaster()));
  }
  host.append(root);
  const rail = root.querySelector('.mixer-rail');
  if (rail && swiped) rail.scrollLeft = swiped;
  for (const [index, name] of refocus) {
    const same = onlyControl(host, index, name);
    if (same) {
      same.focus({ preventScroll: true });
      break;
    }
  }
  restoreFocus?.();
  if (view.section === 'mixer') evenFaders(root);
  // Every mixer range shows its value as a filled rail; the inputs themselves are unchanged.
  for (const input of host.querySelectorAll("input[type='range']")) fillRail(input);
  if (view.songRefreshFor !== state.songId) {
    view.songRefreshFor = state.songId;
    void refreshSong(false, false);
  }
  if (view.section === 'lowers' || view.section === 'balance') return;
  if (view.section === 'mixer') {
    ensureFxSchema();
    loadInserts(rerender);
    startMeterLoop();
    updateMeters();
  } else {
    ensureReturnPresets(rerender);
  }
  ensureMeasure(false);
}
