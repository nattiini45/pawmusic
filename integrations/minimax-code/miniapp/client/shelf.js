// The shelf beside the song: every machine, effect, instrument and recording in one list.
// Drag an entry onto a track, double-click it, press Enter on it, or tap it on a phone. A recording of the
// song is dragged or added the same way, and a sound file can be dropped where an entry can.
import './vendor/ui-sdk/browser/web/tabs.js';
import './vendor/ui-sdk/browser/web/drawer.js';
import { $, h, state, track, setStatus } from '/state.js';
import { hooks } from '/hooks.js';
import { search } from './names.mjs';
import { icon } from '/tools/icons.js';
import { keepFocus } from '/tools/focus.js';
import { channelName } from '/tools/store.js';
import { selectTrack } from '/tracks.js';
import { machineArt } from '/machine-art.js';
import { entryById, loadShelfData, shelfData } from '/shelf-data.js';
import { addEntry, currentTarget, midiTarget, newTrackWith, runEntry, useInstrument } from '/place.js';
import { RECORDING_TYPE, addFiles, dropBar, pickFile, placeRecording, playheadBar, recordingName, songRecordings, takesRecordings } from '/recordings.js';

export const ENTRY_TYPE = 'application/x-pawmusic-entry';
const FOLD_KEY = 'paw.shelf.folded';
const TABS = [['machines', 'Machines'], ['effects', 'Effects'], ['instruments', 'Instruments'], ['recordings', 'Recordings']];
const stored = () => { try { return localStorage.getItem(FOLD_KEY) === '1'; } catch { return false; } };

const ui = { query: '', picked: '', folded: stored() };
let desk = null;
let sheet = null;
// The entry the first click of a double-click landed on. That click opens the entry's panel, which can move the
// list under the pointer, so the second click is not asked what it is over.
let armed = null;

const onPhone = () => Boolean(window.matchMedia?.('(max-width: 768px)').matches);

function fold(folded) {
  ui.folded = folded;
  try { localStorage.setItem(FOLD_KEY, folded ? '1' : '0'); } catch { /* the choice then lasts until the page closes */ }
  renderShelf();
  document.querySelector(folded ? '#shelf .shelf-unfold' : '#shelf .shelf-fold')?.focus();
}

function dragged(node, entry) {
  node.setAttribute('draggable', 'true');
  node.addEventListener('dragstart', (event) => {
    event.dataTransfer.setData(ENTRY_TYPE, entry.id);
    event.dataTransfer.setData('text/plain', entry.name);
    event.dataTransfer.effectAllowed = 'copy';
  });
}

function add(entry) {
  ui.picked = '';
  if (sheet) sheet.drawer.open = false;
  void addEntry(entry);
}

const sub = (entry) => {
  if (entry.kind === 'action') return entry.where;
  if (entry.kind === 'instrument') return entry.installed ? entry.line : 'Not installed';
  return entry.line || (entry.kind === 'effect' ? entry.group + ' effect' : '');
};

function entryButton(entry, { tile = false, key = '', target = '' } = {}) {
  const label = entry.name + (entry.kind === 'machine' ? ' machine' : entry.kind === 'instrument' ? ' instrument' : '') + '. ' + (sub(entry) || '');
  const button = h('button', {
    type: 'button',
    class: (tile ? 'shelf-tile' : 'shelf-row') + (entry.kind === 'instrument' && !entry.installed ? ' missing' : ''),
    'data-entry': entry.id,
    'data-key': key + entry.id,
    'aria-label': label.trim(),
    ...(entry.kind === 'action' || onPhone() ? {} : { 'aria-expanded': String(ui.picked === key + entry.id) }),
  });
  if (tile) button.append(h('span', { class: 'shelf-art' }, machineArt(entry.face || entry.machine)), h('span', { class: 'shelf-cap' }, h('b', { text: entry.name }), h('small', { text: sub(entry) })));
  else button.append(h('b', { text: entry.name }), h('small', { text: sub(entry) }));
  button.addEventListener('click', () => {
    // On a phone a tap does the usual thing, except that an instrument over a MIDI track asks: new track, or on it.
    if (entry.kind === 'action' || (onPhone() && !(entry.kind === 'instrument' && entry.installed && midiTarget(target || currentTarget(entry))))) {
      if (sheet) sheet.drawer.open = false;
      return void (entry.kind === 'action' ? runEntry(entry) : addEntry(entry, target || undefined));
    }
    armed = onPhone() ? null : entry;
    ui.picked = ui.picked === key + entry.id ? '' : key + entry.id;
    renderShelf();
  });
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.repeat || entry.kind === 'action') return;
    event.preventDefault();
    add(entry);
  });
  if (entry.kind !== 'action') dragged(button, entry);
  return button;
}

function picked(entry, asked) {
  const target = asked || currentTarget(entry);
  const midi = midiTarget(target);
  const act = (text, run, primary) => h('button', { type: 'button', class: 'btn small' + (primary ? ' primary' : ''), text, onclick: () => { ui.picked = ''; if (onPhone() && sheet) sheet.drawer.open = false; void run(); renderShelf(); } });
  const buttons = entry.kind !== 'instrument'
    ? [act('Add to ' + channelName(target), () => addEntry(entry, target), true)]
    : entry.installed
      ? [act('New track', () => newTrackWith(entry), true), midi ? act('Use on ' + midi, () => useInstrument(entry, midi)) : null]
      : [];
  return h('div', { class: 'shelf-picked', role: 'group', 'aria-label': entry.name },
    h('p', { class: 'muted', text: entry.kind === 'instrument' && !entry.installed ? entry.how : entry.line || entry.where }),
    h('div', { class: 'row' }, buttons));
}

function listed(entries, options = {}) {
  const nodes = [];
  for (const entry of entries) {
    nodes.push(entryButton(entry, options));
    if (ui.picked === (options.key || '') + entry.id) nodes.push(picked(entry, options.target));
  }
  return h('div', { class: options.tile ? 'shelf-tiles' : 'shelf-list' }, nodes);
}

const grouped = (entries, target) => [...new Set(entries.map((entry) => entry.group))].map((group) =>
  h('section', { class: 'shelf-group', 'aria-label': group }, h('h3', { text: group }), listed(entries.filter((entry) => entry.group === group), { target })));

// The machines made for this track's job first, then those that suit anything, and the rest below.
function sortedByFit(machines, target) {
  const job = target === 'master' ? 'master' : target.startsWith('track:') ? state.song.jobs?.[target.slice(6)] : null;
  const recorded = target.startsWith('track:') && track(target.slice(6))?.kind === 'stem';
  const made = machines.filter((entry) => job && entry.fits?.includes(job));
  const any = machines.filter((entry) => !entry.fits && (entry.needs !== 'recording' || recorded));
  return { fits: [...made, ...any], others: machines.filter((entry) => !made.includes(entry) && !any.includes(entry)) };
}

function panelFor(tab, asked) {
  const of = (kind) => shelfData.entries.filter((entry) => entry.kind === kind);
  if (!shelfData.ready) {
    return [h('p', { class: 'muted', role: 'status', text: shelfData.error ? 'The shelf could not be read: ' + shelfData.error : 'Reading the shelf…' }),
      shelfData.error ? h('button', { type: 'button', class: 'btn small', text: 'Try again', onclick: () => void loadShelfData(true) }) : null];
  }
  if (tab === 'machines') {
    const target = asked || currentTarget();
    const group = (name, entries) => (entries.length ? h('section', { class: 'shelf-group', 'aria-label': name }, h('h3', { text: name }), listed(entries, { tile: true, target: asked })) : null);
    const { fits, others } = sortedByFit(of('machine'), target);
    return [group('Fits ' + channelName(target), fits), group('Other machines', others)];
  }
  if (tab === 'effects') return grouped(of('effect'), asked);
  if (tab === 'instruments') {
    // His own sounds are their own group at the top; an instrument's sounds are found by search and listed on its card, not as instruments of their own.
    const instruments = of('instrument').filter((entry) => !entry.choice);
    return [...grouped([...instruments.filter((entry) => entry.own), ...instruments.filter((entry) => !entry.own)]), h('button', { type: 'button', class: 'btn small', text: 'Add a plug-in folder…', onclick: () => { $('settings-open')?.click(); requestAnimationFrame(() => $('plugin-dirs')?.focus()); } })];
  }
  return recordingsPanel(asked || currentTarget());
}

// The recording track a target names, or none.
const recordingTrack = (target) => (target.startsWith('track:') && takesRecordings(target.slice(6)) ? target.slice(6) : '');

function recordingsPanel(target) {
  const recordings = songRecordings();
  const onto = recordingTrack(target);
  const close = () => { ui.picked = ''; if (sheet) sheet.drawer.open = false; };
  const rows = [];
  for (const { source, owner, name } of recordings) {
    const key = 'recording:' + source;
    const row = h('button', { type: 'button', class: 'shelf-row', 'data-key': key, 'aria-label': 'Recording ' + name + ', on ' + owner, 'aria-expanded': String(ui.picked === key), onclick: () => { ui.picked = ui.picked === key ? '' : key; renderShelf(); } },
      h('b', { text: name }), h('small', { text: 'on ' + owner }));
    row.setAttribute('draggable', 'true');
    row.addEventListener('dragstart', (event) => {
      event.dataTransfer.setData(RECORDING_TYPE, source);
      event.dataTransfer.setData('text/plain', name);
      event.dataTransfer.effectAllowed = 'copy';
    });
    rows.push(row);
    if (ui.picked !== key) continue;
    rows.push(h('div', { class: 'shelf-picked', role: 'group', 'aria-label': name },
      h('p', { class: 'muted', text: onto ? 'Becomes a clip of ' + onto + ' at bar ' + (playheadBar() + 1) + ', where the playhead is.' : 'Choose a recording track to add it there.' }),
      h('div', { class: 'row' },
        onto ? h('button', { type: 'button', class: 'btn small primary', text: 'Add to ' + onto, onclick: () => { close(); void placeRecording(source, onto); renderShelf(); } }) : null,
        h('button', { type: 'button', class: 'btn small', text: 'Show ' + owner, onclick: () => { close(); selectTrack(owner); renderShelf(); } }))));
  }
  return [
    recordings.length ? h('div', { class: 'shelf-list' }, rows) : h('p', { class: 'muted', text: 'This song has no recordings yet.' }),
    h('button', { type: 'button', class: 'btn small', text: onto ? 'Add a sound file to ' + onto + '…' : 'Add a sound file as a new track…', onclick: () => { close(); pickFile(onto); } }),
    h('button', { type: 'button', class: 'btn small', text: 'Split a recording into stems…', onclick: () => $('recover-open')?.click() }),
  ];
}

function build() {
  const input = h('input', { type: 'search', class: 'shelf-search', placeholder: 'Search the shelf', 'aria-label': 'Search the shelf', autocomplete: 'off', oninput: () => { ui.query = input.value; ui.picked = ''; renderShelf(); } });
  const results = h('div', { class: 'shelf-results', hidden: true });
  const panels = Object.fromEntries(TABS.map(([id]) => [id, h('ui-tabs-panel', { value: id })]));
  const tabs = h('ui-tabs', { 'default-value': 'machines' },
    h('ui-tabs-list', { 'aria-label': 'Shelf sections' }, TABS.map(([id, name]) => h('ui-tabs-tab', { value: id }, h('button', { type: 'button', text: name })))),
    Object.values(panels));
  const body = h('div', { class: 'shelf-body' }, input, results, tabs);
  body.addEventListener('click', (event) => {
    if (event.detail < 2) return void (armed = null);
    if (!armed) return;
    event.stopPropagation();
    const entry = armed;
    armed = null;
    add(entry);
    renderShelf();
  }, true);
  return { input, results, panels, tabs, body };
}

function fill(made) {
  const restore = keepFocus(made.body);
  if (made.input.value !== ui.query) made.input.value = ui.query;
  const query = ui.query.trim();
  made.tabs.hidden = Boolean(query);
  made.results.hidden = !query;
  made.results.textContent = '';
  if (query) {
    const hits = search(shelfData.all, query, 40);
    made.results.append(hits.length ? listed(hits, { key: 'found:', target: made.target }) : h('p', { class: 'muted', role: 'status', text: 'Nothing is called that.' }));
  }
  for (const [id] of TABS) {
    made.panels[id].textContent = '';
    made.panels[id].append(...panelFor(id, made.target).filter(Boolean));
  }
  restore();
}

function renderDesk() {
  const host = $('shelf');
  if (!host) return;
  host.classList.toggle('folded', ui.folded);
  $('deck')?.classList.toggle('shelf-folded', ui.folded);
  if (!desk) {
    desk = build();
    desk.unfold = h('button', { type: 'button', class: 'btn small shelf-unfold', 'aria-label': 'Show the shelf', onclick: () => fold(false) }, h('span', { text: 'Shelf' }));
    desk.head = h('div', { class: 'shelf-head' }, h('h2', { text: 'Shelf' }), h('button', { type: 'button', class: 'mini shelf-fold', 'aria-label': 'Hide the shelf', title: 'Hide the shelf', onclick: () => fold(true) }, icon('chev')));
    host.append(desk.unfold, desk.head, desk.body);
  }
  desk.unfold.hidden = !ui.folded;
  desk.head.hidden = ui.folded;
  desk.body.hidden = ui.folded;
  if (!ui.folded) fill(desk);
}

function openShelfSheet(target = '') {
  if (!sheet) {
    const made = build();
    const title = h('ui-drawer-title', { class: 'sheet-title', text: 'Shelf' });
    const scroll = h('div', { class: 'sheet-scroll' }, made.body);
    const drawer = h('ui-drawer', null, h('ui-drawer-backdrop', { class: 'paw-backdrop', hidden: true }),
      h('ui-drawer-content', { class: 'paw paw-sheet headed shelf-sheet', hidden: true, 'initial-focus': 'content' },
        h('div', { class: 'sheet-grip', 'aria-hidden': 'true' }), title,
        h('ui-drawer-close', { class: 'sheet-close' }, h('button', { type: 'button', class: 'mini', 'aria-label': 'Close the shelf' }, icon('x'))), scroll));
    document.body.append(drawer);
    sheet = { ...made, drawer };
  }
  sheet.target = target;
  fill(sheet);
  sheet.drawer.open = true;
}

export function renderShelf() {
  if (!state.song) return;
  renderDesk();
  if (sheet?.drawer.open) fill(sheet);
  const phoneAdd = $('shelf-phone-add');
  if (phoneAdd) {
    phoneAdd.textContent = '+ Add to ' + channelName(currentTarget());
    // On the Mixer it would lie over M and S; a strip's Channel sheet has its own way to the shelf.
    phoneAdd.hidden = state.view === 'mixer';
  }
}

function dropSpot(event) {
  const node = event.target.closest?.('.lane[data-key^="track:"], #drop-new, #timeline, #pane-inspector, #pane-master');
  if (!node) return null;
  if (node.id === 'pane-master') return { node, target: 'master' };
  if (node.id === 'pane-inspector') return state.selected && track(state.selected) ? { node, target: 'track:' + state.selected } : null;
  if (node.id === 'drop-new' || node.id === 'timeline') return { node, target: '' };
  return { node, target: node.dataset.key };
}

let lit = null;
const light = (node) => {
  if (lit === node) return;
  lit?.classList.remove('drop-over');
  lit = node;
  lit?.classList.add('drop-over');
};

function dropped(entry, target) {
  if (entry.kind === 'instrument') {
    if (!target) return void newTrackWith(entry);
    const midi = midiTarget(target);
    if (midi) return void useInstrument(entry, midi);
    return void setStatus(channelName(target) + ' is a recording. Drop the instrument on empty space for a new track.', true);
  }
  if (target) return void addEntry(entry, target);
  setStatus('Drop ' + entry.name + ' on a track.', false);
}

// A recording of the song or a sound file, dropped on `spot`.
function droppedSound(event, spot, source) {
  const { target } = spot;
  const onto = recordingTrack(target);
  const files = source ? [] : [...event.dataTransfer.files];
  if (!source && !files.length) return;
  const what = source ? recordingName(source) : files.length > 1 ? 'those files' : files[0].name;
  if (onto) {
    const bar = dropBar(event);
    return void (source ? placeRecording(source, onto, bar) : addFiles(files, onto, bar));
  }
  if (!target && !source) return void addFiles(files);
  const midi = midiTarget(target);
  setStatus(midi ? midi + ' plays notes. Drop ' + what + ' on a recording track.' : 'Drop ' + what + ' on a recording track.', true);
}

const carried = (types) => (types?.includes(ENTRY_TYPE) ? 'entry' : types?.includes(RECORDING_TYPE) ? 'recording' : types?.includes('Files') ? 'files' : '');

export function mount() {
  hooks.renderShelf = renderShelf;
  hooks.openShelf = openShelfSheet;
  hooks.reloadShelf = () => void loadShelfData(true);
  document.addEventListener('dragover', (event) => {
    const kind = carried(event.dataTransfer?.types);
    // A file field of the page takes its own files.
    if (!kind || (kind === 'files' && event.target.closest?.('input[type="file"]'))) return;
    const spot = dropSpot(event);
    light(spot?.node || null);
    // A file let go anywhere else would take the browser away from Studio.
    if (!spot && kind !== 'files') return;
    event.preventDefault();
    event.dataTransfer.dropEffect = spot ? 'copy' : 'none';
  });
  document.addEventListener('drop', (event) => {
    const kind = carried(event.dataTransfer?.types);
    if (!kind || (kind === 'files' && event.target.closest?.('input[type="file"]'))) return;
    const entry = kind === 'entry' ? entryById(event.dataTransfer.getData(ENTRY_TYPE)) : null;
    const source = kind === 'recording' ? event.dataTransfer.getData(RECORDING_TYPE) : '';
    if (kind === 'entry' && !entry) return;
    event.preventDefault();
    const spot = dropSpot(event);
    light(null);
    if (!spot) return;
    if (entry) dropped(entry, spot.target);
    else droppedSound(event, spot, source);
  });
  document.addEventListener('dragend', () => light(null));
  // A file dragged out of the window again leaves no spot lit.
  document.addEventListener('dragleave', (event) => { if (!event.relatedTarget) light(null); });
  $('shelf-phone-add')?.addEventListener('click', () => openShelfSheet());
  void loadShelfData();
  renderShelf();
}
