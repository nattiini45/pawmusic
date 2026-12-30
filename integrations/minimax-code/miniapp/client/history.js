// Session-wide history: undo and redo of every song change, keyboard shortcuts,
// and the snapshot list used to restore an earlier commit of the song folder.
import { $, state, enc, h, clear, setStatus } from '/state.js';
import { getJson, postJson } from '/api.js';
import { hooks } from '/hooks.js';
import { askDialog } from '/dialogs.js';

import { flushSave } from '/midi.js';
import { flushEdits, editStopNotice } from '/edits.js';
import { comparison } from '/versions.js';

let player;
export let historyBusy = false;

let mounted = false;
let snapshotDialog = null;
let snapshotSeq = 0;
let undoButton = null;
let redoButton = null;
let snapshotButton = null;

const TRACK_LABELS = {
  gain_db: 'gain',
  pan: 'pan',
  mute: 'mute',
  solo: 'solo',
  locked: 'lock',
  lock_sha256: 'lock',
  engine: 'instrument',
  fx: 'effects',
  sends: 'sends',
  automation: 'automation',
  source: 'source',
  kind: 'kind',
  provenance: 'take',
};
const SONG_LABELS = { master: 'master', sections: 'sections', loop: 'loop', returns: 'returns', bpm: 'tempo', key: 'key', bars: 'bars', name: 'name', time_signature: 'time signature' };

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
}

export function canonical(value) {
  return JSON.stringify(sortKeys(value));
}

// Names what changed between two song.json objects, so the status line can say
// what an undo or redo actually touched instead of a bare "done".
export function describeSongDiff(before, after, verb) {
  if (!before || !after) return 'the last change';
  const parts = [];
  const bTracks = before.tracks || {};
  const aTracks = after.tracks || {};
  const ids = Array.from(new Set([...Object.keys(bTracks), ...Object.keys(aTracks)]));
  for (const id of ids) {
    const b = bTracks[id];
    const a = aTracks[id];
    if (!b && a) {
      parts.push((verb === 'redo' ? 'added track ' : 'restored track ') + id);
      continue;
    }
    if (b && !a) {
      parts.push('removed track ' + id);
      continue;
    }
    if (!b || !a) continue;
    const keys = Array.from(new Set([...Object.keys(b), ...Object.keys(a)]));
    const changed = keys.filter((key) => canonical(b[key]) !== canonical(a[key])).map((key) => TRACK_LABELS[key] || key);
    if (changed.length) parts.push(id + ' (' + changed.join(', ') + ')');
  }
  const topKeys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).filter((key) => key !== 'tracks' && canonical(before[key]) !== canonical(after[key]));
  for (const key of topKeys) parts.push(SONG_LABELS[key] || key);
  if (!parts.length) return 'the last change';
  const text = parts.join('; ');
  return text.length > 160 ? text.slice(0, 157) + '…' : text;
}

function stepText(info) {
  if (!info) return '';
  const index = Number(info.index);
  const total = Number(info.total);
  if (!Number.isFinite(index) || !Number.isFinite(total) || total < 1) return '';
  return ' · step ' + (index + 1) + ' of ' + total;
}

function undoError(kind, error) {
  const message = (error && error.message) || (kind === 'undo' ? 'Nothing to undo.' : 'Nothing to redo.');
  if (/nothing to undo/i.test(message)) return 'Nothing to undo.';
  if (/nothing to redo/i.test(message)) return 'Nothing to redo.';
  return message;
}

export function sessionUndo() {
  return sessionStep('undo');
}

export function sessionRedo() {
  return sessionStep('redo');
}

function reportEditStop(action, id, dialog = null) {
  if (state.songId !== id) return;
  const notice = editStopNotice(action, id);
  const status = dialog && dialog.open ? dialog.querySelector('[role=status]') : null;
  if (status) status.textContent = notice.message;
  setStatus(notice.message, notice.failed);
}

function sessionStep(kind) {
  return historyChange(kind, '/api/' + kind, {}, (res, info, before) => (kind === 'undo' ? 'Undid: ' : 'Redid: ') + describeSongDiff(before, info.song || null, kind) + stepText(info) + '.');
}

// Takes back the chosen steps of the history, or everything one agent did since a time.
export function takeBack(choice) {
  return historyChange('take back', '/api/history/take-back', choice, (res) => 'Took back: ' + res.took.join('; ') + '.');
}

// Undo, Redo and Take back: pending edits are saved first, then the song is read again.
async function historyChange(action, path, body, tell) {
  if (historyBusy) return;
  if (!state.songId || !state.song) {
    setStatus('No song is loaded.', false);
    return;
  }
  const id = state.songId;
  const before = state.song.song ? JSON.parse(JSON.stringify(state.song.song)) : null;
  historyBusy = true;
  syncHistoryButtons();
  try {
    if (!(await flushSave()) || state.songId !== id) return;
    if (!(await flushEdits(id))) {
      reportEditStop(action, id);
      return;
    }
    if (state.songId !== id) return;
    const res = await postJson(path, { id, ...body });
    if (state.songId !== id) return;
    const message = tell(res, (res && res.state) || {}, before);
    player?.dispose();
    if (typeof hooks.clearFxProposals === 'function') hooks.clearFxProposals();
    // Tools, levels and sends go into the song that is playing, as the agent's changes do; changed notes
    // still read the song and its render again.
    const step = res && res.journal;
    const swap = Boolean(step && step.seq && step.after && step.after.notes === false);
    if (typeof hooks.loadSong === 'function') await hooks.loadSong(id, swap ? { keepTag: true, inPlace: true, own: step.seq } : { keepTag: true });
    if (state.songId === id && state.song) {
      if (typeof hooks.refreshJournal === 'function') await hooks.refreshJournal();
      setStatus(message, false);
    }
  } catch (error) {
    if (state.songId === id) setStatus(undoError(action, error), true);
  } finally {
    historyBusy = false;
    syncHistoryButtons();
  }
}

export function syncHistoryButtons() {
  if (!undoButton) undoButton = $('session-undo');
  if (!redoButton) redoButton = $('session-redo');
  if (!snapshotButton) snapshotButton = $('snapshot-open');
  const ready = Boolean(state.songId && state.song) && !historyBusy;
  if (undoButton) {
    undoButton.disabled = !ready;
    undoButton.title = 'Undo your last change (Ctrl+Z)';
  }
  if (redoButton) {
    redoButton.disabled = !ready;
    redoButton.title = 'Redo the last change you undid (Ctrl+Shift+Z)';
  }
  if (snapshotButton) snapshotButton.disabled = !(state.songId && state.song);
}

function normalizeSnapshot(raw) {
  if (typeof raw === 'string') {
    const cut = raw.indexOf(' ');
    const commit = cut < 0 ? raw : raw.slice(0, cut);
    return { ref: commit, commit, subject: cut < 0 ? '' : raw.slice(cut + 1).trim(), at: null, source: '' };
  }
  if (!raw || typeof raw !== 'object') return null;
  const ref = raw.ref || raw.commit || raw.hash || raw.id || '';
  if (!ref) return null;
  return {
    ref: String(ref),
    commit: String(raw.commit || raw.short || raw.hash || ref),
    subject: String(raw.subject || raw.message || raw.title || ''),
    at: raw.at || raw.date || raw.when || null,
    source: String(raw.source || raw.actor || raw.branch || ''),
  };
}

function snapshotsFromJournal() {
  const items = [];
  const seen = new Set();
  for (const entry of state.journal || []) {
    if (!entry) continue;
    let snapshot = null;
    if (entry.kind === 'snapshot') {
      const commit = (entry.after && entry.after.commit) || '';
      if (!commit) continue;
      snapshot = { ref: commit, commit, subject: (entry.after && entry.after.message) || '', at: entry.at || null, source: entry.actor === 'agent' ? 'agent' : 'you' };
    } else if (entry.kind === 'snapshot_restore') {
      const commit = entry.target || (entry.after && entry.after.commit) || '';
      if (!commit) continue;
      snapshot = { ref: commit, commit, subject: 'Restored to this snapshot', at: entry.at || null, source: entry.actor === 'agent' ? 'agent' : 'you' };
    } else continue;
    const key = snapshot.commit + '|' + snapshot.ref;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(snapshot);
  }
  return items.reverse();
}

// Prefers a server list of commits; falls back to the snapshots recorded in the journal.
export async function listSnapshots() {
  const id = state.songId;
  if (!id) return { items: [], source: 'journal' };
  try {
    const res = await getJson('/api/snapshots?id=' + enc(id));
    if (res && Array.isArray(res.snapshots)) return { items: res.snapshots.map(normalizeSnapshot).filter(Boolean), source: 'git' };
  } catch (error) {
    console.warn('Snapshot list unavailable. Showing the journal.', error.message);
  }
  return { items: snapshotsFromJournal(), source: 'journal' };
}

function ensureSnapshotDialog() {
  if (snapshotDialog) return snapshotDialog;
  if (typeof document === 'undefined' || !document.body) return null;
  snapshotDialog = document.createElement('dialog');
  snapshotDialog.id = 'snapshot-dialog';
  snapshotDialog.className = 'dialog snapshot-dialog cmp-dialog';
  snapshotDialog.setAttribute('aria-labelledby', 'snapshot-title');
  document.body.appendChild(snapshotDialog);
  return snapshotDialog;
}

function snapshotRow(snapshot) {
  const metaParts = [snapshot.commit];
  if (snapshot.at) {
    const when = new Date(snapshot.at);
    if (!Number.isNaN(when.getTime())) metaParts.push(when.toLocaleString());
  }
  if (snapshot.source) metaParts.push(snapshot.source);
  return h(
    'li',
    null,
    h('div', { class: 'snapshot-item' }, h('span', { class: 'snapshot-subject', text: snapshot.subject || 'Snapshot ' + snapshot.commit }), h('span', { class: 'snapshot-meta', text: metaParts.join(' · ') })),
    h('button', { type: 'button', class: 'btn small', text: 'Compare', 'aria-label': 'Compare snapshot ' + snapshot.commit, onclick: () => void player?.control({ action: 'pin', ref: snapshot.ref }) }),
    h('button', { type: 'button', class: 'btn small', text: 'Branch', 'aria-label': 'Branch from snapshot ' + snapshot.commit, onclick: () => void restoreSnapshot(snapshot) }),
  );
}

export async function openSnapshots() {
  if (!state.songId || !state.song) return;
  const id = state.songId;
  if (!(await flushSave()) || state.songId !== id) return;
  if (!(await flushEdits(id))) {
    reportEditStop('open snapshots', id);
    return;
  }
  if (state.songId !== id) return;
  const dialog = ensureSnapshotDialog();
  if (!dialog) return;
  if (typeof dialog.showModal === 'function' && !dialog.open) {
    if (!dialog.open) dialog.showModal();
  }
  await refreshSnapshots();
}

async function listTrackSnapshots(id) {
  try {
    const res = await getJson('/api/versions/list?id=' + enc(id));
    return (res?.snapshots || []).filter((item) => item.scope === 'tracks');
  } catch (error) {
    console.warn('Track snapshots unavailable.', error.message);
    return [];
  }
}

async function refreshSnapshots(assign) {
  const dialog = ensureSnapshotDialog();
  if (!dialog) return;
  const seq = ++snapshotSeq;
  player?.dispose();
  player = null;
  clear(dialog);
  const controls = h('div', { class: 'cmp-root' });
  const status = h('p', { class: 'muted', role: 'status', text: 'Reading snapshots…' });
  const list = h('ul', { class: 'list snapshot-list' });
  dialog.append(controls, h('details', { class: 'cmp-all' }, h('summary', { text: 'All song snapshots' }), status, list));
  const songId = state.songId;
  const [result, tracks] = await Promise.all([listSnapshots(), listTrackSnapshots(songId)]);
  if (seq !== snapshotSeq || state.songId !== songId || !dialog.open) return;
  const songs = result.items.map((item) => ({ ...item, scope: 'song' }));
  player = comparison(dialog, controls, [...tracks, ...songs], {
    assign,
    ask: askDialog,
    branch: (item) => restoreSnapshot(item),
    refresh: ({ assign: ref } = {}) => refreshSnapshots(ref),
    restored: async () => {
      if (state.songId !== songId) return;
      if (typeof hooks.loadSong === 'function') await hooks.loadSong(songId, { skipRender: true });
      if (state.songId === songId && hooks.startRender) await hooks.startRender(false);
      if (typeof hooks.refreshJournal === 'function') await hooks.refreshJournal();
    },
  });
  if (!songs.length) {
    status.textContent = 'No song snapshots yet. Use Snapshot in the top bar to make one.';
    return;
  }
  status.textContent = result.source === 'git' ? 'Snapshots across all branches · newest first' : 'Snapshots recorded in the studio journal, newest first.';
  for (const snapshot of songs) list.append(snapshotRow(snapshot));
}

async function chooseReplacement(item) {
  const suggested = item.suggested;
  const choices = [
    { label: 'Suggested · ' + suggested.name, spec: suggested },
    ...['pluck', 'pad', 'sub_bass', 'kit', 'saw', 'triangle', 'square', 'sine']
      .filter((name) => name !== suggested.name).map((name) => ({ label: name, spec: { type: 'synth', name } })),
    ...(state.instruments || []).filter((entry) => entry.playable).map(({ name }) => ({ label: name, spec: { type: 'paw', name } })),
    ...(state.plugins || []).filter((entry) => entry.kind !== 'effect').map(({ name, path }) => ({ label: name, spec: { type: 'vst3', path } })),
  ];
  const select = h('select', { 'aria-label': 'Replacement instrument' },
    choices.map((choice, index) => h('option', { value: index, text: choice.label })));
  const dialog = h('dialog', { class: 'dialog', 'aria-label': 'Missing instrument' },
    h('h2', { text: item.name + ' is unavailable' }),
    h('p', { text: item.locked ? 'Unlock ' + item.track + ' before replacing its instrument.' :
      'Choose a sound for ' + item.track + ' on the new branch. The MIDI notes stay intact.' }),
    !item.locked && select,
    h('form', { method: 'dialog', class: 'dialog-actions' },
      h('button', { class: 'btn', value: 'silent', text: 'Leave silent' }),
      !item.locked && h('button', { class: 'btn primary', value: 'replace', text: 'Use instrument' })));
  document.body.append(dialog);
  dialog.showModal();
  await new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }));
  dialog.remove();
  return dialog.returnValue === 'replace' ? choices[select.selectedIndex].spec : null;
}

export async function restoreSnapshot(snapshot) {
  const id = state.songId;
  if (!id || !state.song || !snapshot || !snapshot.ref) return;
  const ok = await askDialog({
    title: 'Branch from ' + snapshot.commit + '?',
    text: 'Start editing a new branch at “' + (snapshot.subject || snapshot.commit) +
      '”. Your current branch and newer versions will stay available. Save any edits in a snapshot first.',
    confirmLabel: 'Create branch',
  });
  if (!ok || !(await flushSave()) || state.songId !== id) return;
  if (!(await flushEdits(id))) {
    reportEditStop('branch', id, snapshotDialog);
    return;
  }
  if (state.songId !== id) return;
  try {
    const res = await postJson('/api/snapshot/restore', { id, ref: snapshot.ref });
    player?.dispose();
    if (snapshotDialog?.open) snapshotDialog.close();
    for (const item of res.missing || []) {
      const replacement = await chooseReplacement(item);
      if (state.songId !== id) return;
      if (replacement) await postJson('/api/track/engine', { id, track: item.track, ...replacement, branch: res.branch });
    }
    if (state.songId !== id) return;
    if (typeof hooks.clearFxProposals === 'function') hooks.clearFxProposals();
    if (typeof hooks.loadSong === 'function') await hooks.loadSong(id, { skipRender: true });
    if (state.songId === id && hooks.startRender) await hooks.startRender(false);
    if (typeof hooks.refreshJournal === 'function') await hooks.refreshJournal();
    if (state.songId === id && state.song) setStatus('Editing ' + (res.branch || 'a new branch') + ' from ' + snapshot.commit + '.', false);
    if (snapshotDialog && snapshotDialog.open && typeof snapshotDialog.close === 'function') snapshotDialog.close();
  } catch (error) {
    if (state.songId === id) {
      const status = snapshotDialog.querySelector('[role=status]');
      if (status) status.textContent = 'Could not branch. ' + error.message;
      setStatus('Could not branch. ' + error.message, true);
    }
  }
}

// True for targets where Ctrl+Z belongs to the field or to the piano roll's own note history.
function ownerOfShortcut(target) {
  if (!target) return false;
  const el = target.nodeType === 1 ? target : target.parentElement || null;
  if (!el) return false;
  if (el.id === 'roll' || el.id === 'velocity') return true;
  if (typeof el.closest === 'function') {
    if (el.closest('#roll, #velocity')) return true;
    if (el.closest('dialog[open]')) return true;
  }
  const tag = el.tagName ? String(el.tagName).toUpperCase() : '';
  if (tag === 'TEXTAREA' || el.isContentEditable) return true;
  if (tag === 'INPUT') {
    const type = String((typeof el.getAttribute === 'function' && el.getAttribute('type')) || el.type || 'text').toLowerCase();
    if (!['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file'].includes(type)) return true;
  }
  if (tag === 'SELECT') return true;
  return false;
}

export async function controlVersions(command) {
  if (command.action === 'close') {
    snapshotDialog?.close();
    return { open: false };
  }
  if (!snapshotDialog?.open) {
    if (command.action === 'pause') return { open: false };
    await openSnapshots();
  }
  if (!player) {
    if (command.action === 'pause') return { open: false };
    throw new Error('No song is open.');
  }
  return player.control(command);
}

export function onHistoryKey(event) {
  if (!event || event.defaultPrevented) return;
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
  const key = String(event.key || '').toLowerCase();
  const redo = key === 'y' || (key === 'z' && event.shiftKey);
  const undo = key === 'z' && !event.shiftKey;
  if (!undo && !redo) return;
  if (ownerOfShortcut(event.target)) return;
  if (typeof document.querySelector === 'function' && document.querySelector('dialog[open]')) return;
  if (typeof event.preventDefault === 'function') event.preventDefault();
  void (undo ? sessionUndo() : sessionRedo());
}

export function mountHistory() {
  if (mounted) return;
  mounted = true;
  hooks.sessionUndo = sessionUndo;
  hooks.sessionRedo = sessionRedo;
  hooks.takeBack = takeBack;
  document.addEventListener('keydown', onHistoryKey);
  const anchor = $('snapshot');
  if (anchor && anchor.parentNode && typeof anchor.parentNode.insertBefore === 'function') {
    snapshotButton = h('button', {
      id: 'snapshot-open',
      type: 'button',
      class: 'btn',
      text: 'Compare versions',
      title: 'Listen to saved mixes or start a branch',
      onclick: () => void openSnapshots(),
    });
    anchor.parentNode.insertBefore(snapshotButton, anchor.nextSibling || null);
  }
  ensureSnapshotDialog();
  syncHistoryButtons();
}
