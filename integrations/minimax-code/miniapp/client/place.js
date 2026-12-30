// Doing what a name in the shelf or the search stands for: put it on the song, or go to where it lives.
import { $, state, track, trackIds, setStatus } from '/state.js';
import { postJson } from '/api.js';
import { hooks } from '/hooks.js';
import { opsFor } from './names.mjs';
import { channelName, edit, holder } from '/tools/store.js';
import { onPhone, openSheet } from '/tools/sheet.js';
import { view } from '/tools/view.js';
import { selectTrack, setEngine } from '/tracks.js';
import { refreshJournal } from '/journal.js';
import { startRender } from '/jobs.js';

/** The channel the person is working on. */
export function currentTarget(entry) {
  if (entry?.only === 'master') return 'master';
  if (state.view === 'mixer' && state.returnShown) return 'return:' + state.returnShown;
  if (state.pane === 'master') return 'master';
  const id = state.selected && track(state.selected) ? state.selected : trackIds()[0];
  return id ? 'track:' + id : 'master';
}

export const midiTarget = (target) => (target.startsWith('track:') && track(target.slice(6))?.kind === 'midi' ? target.slice(6) : '');

export function showChannel(target) {
  if (target === 'master') {
    hooks.showPane?.('master');
  } else if (target.startsWith('return:')) {
    state.returnShown = target.slice(7);
    hooks.showView?.('mixer');
  } else {
    selectTrack(target.slice(6));
    hooks.showPane?.('inspector');
    if (onPhone()) openSheet(target);
  }
}

export async function addToChannel(entry, asked) {
  const target = entry.only === 'master' ? 'master' : asked;
  if (entry.face) {
    view.face[target] = entry.face;
    showChannel(target);
    hooks.renderAll?.();
    return;
  }
  // One of a machine's sounds is put on the machine that is already there.
  if (entry.kind === 'machine' && !entry.of && (holder(target)?.machines || []).some((record) => record.machine === entry.machine)) {
    showChannel(target);
    setStatus(entry.name + ' is already on ' + channelName(target) + '.', false);
    return;
  }
  if (!await edit(opsFor(entry, target, midiTarget(target)))) return;
  showChannel(target);
  setStatus('Added ' + entry.name + ' to ' + channelName(target) + '.', false);
}

const engineOf = ({ engine, name }) => (engine.type === 'strings' ? structuredClone(engine) : { type: engine.type, ...(engine.name ? { name: engine.name } : {}), ...(engine.bank ? { bank: engine.bank, name } : {}), ...(engine.path ? { path: engine.path } : {}), ...(engine.preset ? { preset: engine.preset } : {}) });

const missing = (entry) => {
  if (entry.installed) return false;
  setStatus(entry.name + ' is not installed. ' + entry.how, true);
  return true;
};

export async function useInstrument(entry, id, { browse } = {}) {
  if (missing(entry)) return;
  // A setup of his own states everything, so nothing of what the track played before stays.
  if (await setEngine(id, engineOf(entry), entry.own ? 'preset' : undefined, { browse })) setStatus(id + ' now plays ' + entry.name + '.', false);
}

export async function newTrackWith(entry) {
  if (missing(entry)) return;
  try {
    const result = await postJson('/api/shelf/add', { id: state.songId, entry: entry.id });
    await refreshJournal();
    await hooks.loadSong(state.songId, { keepTag: true });
    const id = result.target.slice(6);
    selectTrack(id);
    document.querySelector('.lane[data-key="' + CSS.escape('track:' + id) + '"]')?.scrollIntoView({ block: 'nearest' });
    setStatus('Added the track ' + id + ', playing ' + entry.name + '.', false);
  } catch (error) {
    setStatus(error.message, true);
  }
}

/** Double-click, Enter or a tap: the usual thing for that kind of entry. */
export function addEntry(entry, target = currentTarget(entry)) {
  if (entry.kind === 'instrument') return newTrackWith(entry);
  return addToChannel(entry, target);
}

const press = (id) => $(id)?.click();

function reveal(selector) {
  const node = document.querySelector(selector);
  node?.scrollIntoView({ block: 'center' });
  node?.focus?.({ preventScroll: true });
  return node;
}

const recording = () => {
  if (track(state.selected)?.kind === 'stem') return state.selected;
  return trackIds().find((id) => track(id)?.kind === 'stem') || '';
};

function openClips(entry) {
  const id = recording();
  if (!id) {
    setStatus(entry.name + ' works on a recording, and this song has none. Split one into stems or render a track first.', true);
    return;
  }
  hooks.showView?.('arrangement');
  selectTrack(id);
  press('open-clips');
}

const PLACES = {
  'export-audio': () => { hooks.showPane('engine'); void startRender(true); },
  'export-project': () => { hooks.showPane('engine'); reveal('#pane-engine select[aria-label="Project format"]'); },
  'render-preview': () => { hooks.showPane('engine'); void startRender(false); },
  'recover-stems': () => press('recover-open'),
  generate: () => { hooks.showPane('generate'); reveal('#tab-generate'); },
  'new-track': () => press('add-track'),
  versions: () => press('snapshot-open'),
  snapshot: () => press('snapshot'),
  undo: () => press('session-undo'),
  duck: () => { hooks.showView('mixer'); hooks.showWhoLowers?.(currentTarget()); },
  balance: () => { hooks.showView('mixer'); [...document.querySelectorAll('#mixer-view button.seg')].find((button) => button.textContent === 'Balance')?.click(); },
  noise: openClips,
  hum: openClips,
  clicks: openClips,
  declip: openClips,
  tune: openClips,
  automate: () => { hooks.showView('arrangement'); reveal('[aria-label="Add automation lane"]'); },
  master: () => { hooks.showPane('master'); reveal('#tab-master'); },
  reference: () => { hooks.showPane('master'); reveal('#pane-master .master-reference'); },
  'check-notes': () => { hooks.showPane('check'); reveal('#tab-check'); },
  quantize: () => { hooks.showView('arrangement'); reveal('#op-quantize'); },
  learn: () => document.querySelector('.learn-switch-btn')?.click(),
  follow: () => document.querySelector('.fv-switch button[data-view="follow"]')?.click(),
  'many-files': () => press('batch-open'),
  'song-folder': () => press('storage-open'),
  'plugin-folders': () => { press('settings-open'); requestAnimationFrame(() => reveal('#plugin-dirs')); },
  settings: () => press('settings-open'),
};

export function openPlace(entry) {
  const go = PLACES[entry.id] || PLACES[entry.of];
  if (go) go(entry);
  else setStatus(entry.name + ': ' + entry.where, false);
}

export function runEntry(entry) {
  return entry.kind === 'action' ? openPlace(entry) : addEntry(entry);
}
