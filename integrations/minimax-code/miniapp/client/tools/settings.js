// Saved settings for one tool or a whole Channel, with folders and notes, and the lettered states. Both are
// kept by the engine, so the agent sees the same names and letters.
import '../vendor/ui-sdk/browser/web/dialog.js';
import { state, h, enc, setStatus } from '/state.js';
import { getJson, postJson } from '/api.js';
import { icon } from './icons.js';
import { seg, menu, pill } from './controls.js';
import { edit, holder, songData, channelName, kindOf, nameOf, redraw, toolTitle } from './store.js';
import { loadShelfData } from '/shelf-data.js';

const library = { songId: '', list: [], folders: [], starts: {}, at: 0, busy: false };

async function reload() {
  const songId = state.songId;
  if (!songId) return;
  library.busy = true;
  try {
    const data = await getJson('/api/tools/settings?id=' + enc(songId));
    if (state.songId !== songId) return;
    const starts = data.new_machines_start_with || {};
    const changed = library.songId !== songId || JSON.stringify([data.settings, starts]) !== JSON.stringify([library.list, library.starts]);
    Object.assign(library, { songId, list: data.settings || [], folders: data.folders || [], starts });
    if (changed) redraw();
  } catch (error) {
    console.debug('Saved settings could not be read.', error.message);
  } finally {
    library.busy = false;
    library.at = Date.now();
  }
}

// A draw reads again, at most every few seconds, so what the agent saved shows up too.
function read() {
  if (!library.busy && (library.songId !== state.songId || Date.now() - library.at > 3000)) void reload();
  return library.songId === state.songId ? library.list : [];
}

// What fits a place: the settings of that kind of tool, or of a whole Channel.
function fitting(stage) {
  return read().filter((item) => (stage ? item.what === 'tool' && item.tools[0]?.fx === stage.fx : item.what === 'channel'));
}

/** His own settings of one kind of machine, and what new ones of the kind begin with. */
export function machineSettings(machine) {
  const list = read().filter((item) => item.what === 'machine' && item.machine === machine);
  return { list, start: library.starts[machine] || '' };
}

/** His own strings setups. */
export const instrumentSettings = () => read().filter((item) => item.what === 'instrument');

/** Choose what a new machine of a kind begins with: a starting point, one of his own, or '' for pawmusic's. */
export async function startWith(machine, value) {
  try {
    await postJson('/api/tools/settings/rename', { id: state.songId, machine, start: value });
    await reload();
    redraw();
    return true;
  } catch (failure) {
    setStatus(failure.message);
    return false;
  }
}

const keptIn = (item) => item.folder || (item.scope === 'song' ? 'Saved in this song' : 'Saved by you');

/** The part of a settings menu that offers what is saved. `stage` is null for the whole Channel. */
export function settingItems(stage) {
  const found = fitting(stage);
  const rows = found.slice(0, 8).map((item) => ['use:' + item.id, item.name, stage ? 'sliders' : 'link', keptIn(item)]);
  return [
    ...rows, rows.length ? '-' : null,
    ['save', stage ? 'Save these settings…' : 'Save the Channel…', 'plus'],
    found.length ? ['browse', 'Saved settings…', 'sliders', found.length > rows.length ? found.length + ' of them' : 'Folders and notes'] : null,
  ].filter(Boolean);
}

/** Handles a choice from those items; false when it is not one of them. */
export function settingChosen(action, target, stage) {
  if (action === 'save') saveDialog(target, stage);
  else if (action === 'browse') browseDialog(target, stage);
  else if (action.startsWith('use:')) {
    const item = library.list.find((entry) => entry.id === action.slice(4));
    if (item) void apply(target, item, stage);
  } else return false;
  return true;
}

// ---- applying ---------------------------------------------------------------

// What a setting listens to that this channel can't: a track or return the song lacks, or the channel itself.
function unmet(target, item) {
  const song = songData() || {};
  const own = kindOf(target) + ':' + nameOf(target);
  return [...item.listens_to.tracks.map((name) => ['track', name]), ...item.listens_to.returns.map((name) => ['return', name])]
    .filter(([kind, name]) => !(song[kind + 's'] || {})[name] || own === kind + ':' + name);
}

async function apply(target, item, stage) {
  const use = async (keys) => {
    const done = await edit([{ op: 'use', target, setting: item.id, ...(stage ? { tool: stage.id } : {}), ...(keys ? { keys } : {}) }]);
    if (done) setStatus('“' + item.name + '” is on ' + channelName(target) + '.');
  };
  const missing = unmet(target, item);
  if (!missing.length) return use();
  return chooseSources(target, item, missing, use);
}

function chooseSources(target, item, missing, use) {
  const song = songData() || {};
  const keys = {};
  const rows = missing.map(([kind, name]) => {
    keys[name] = null;
    const choices = Object.keys(song[kind + 's'] || {}).filter((other) => kind + ':' + other !== kindOf(target) + ':' + nameOf(target));
    const label = h('span', { class: 'dlg-label', text: 'Instead of ' + name });
    const picker = h('select', { 'aria-label': 'Instead of ' + name, onchange: (event) => { keys[name] = event.target.value || null; } },
      h('option', { value: '', text: 'Nothing' }), choices.map((other) => h('option', { value: other, text: other })));
    return h('label', { class: 'dlg-field' }, label, picker);
  });
  const dialog = openDialog('“' + item.name + '” listens to ' + missing.map(([, name]) => name).join(' and '), [
    h('p', { class: 'dlg-note', text: 'This channel can’t listen to that here. Choose what it should listen to instead.' }),
    ...rows,
    h('div', { class: 'dlg-actions' }, pill('Cancel', () => { dialog.open = false; }), pill('Apply', () => { dialog.open = false; void use(keys); }, { cls: 'strong' })),
  ]);
}

// ---- dialogs ----------------------------------------------------------------

function openDialog(title, body) {
  const content = h('ui-dialog-content', { class: 'paw paw-dialog', hidden: true },
    h('ui-dialog-title', { class: 'dlg-title' }, title), body,
    h('ui-dialog-close', { class: 'dlg-x' }, h('button', { type: 'button', class: 'mini', 'aria-label': 'Close' }, icon('x'))));
  const dialog = h('ui-dialog', null, h('ui-dialog-backdrop', { class: 'paw-backdrop', hidden: true }), content);
  // Over an open sheet the dialog belongs to the sheet, or the sheet takes a press on it for one outside.
  (document.querySelector('.paw-sheet[data-open]') || document.body).append(dialog);
  dialog.addEventListener('openchangecomplete', (event) => { if (event.target === dialog && !dialog.open) dialog.remove(); });
  dialog.open = true;
  return dialog;
}

const field = (label, control) => h('label', { class: 'dlg-field' }, h('span', { class: 'dlg-label', text: label }), control);

// Name, folder and notes, as they are saved and as they are changed later.
function words(item = {}) {
  const name = h('input', { type: 'text', maxlength: '80', autocomplete: 'off', value: item.name || '' });
  const folder = h('input', { type: 'text', maxlength: '120', autocomplete: 'off', list: 'paw-folders', value: item.folder || '', placeholder: 'None' });
  const notes = h('textarea', { rows: '3', maxlength: '2000' });
  notes.value = item.notes || '';
  return {
    name, folder, notes,
    nodes: [field('Name', name), field('Folder', folder), field('Notes', notes),
      h('datalist', { id: 'paw-folders' }, library.folders.map((entry) => h('option', { value: entry })))],
    values: () => ({ name: name.value.trim(), folder: folder.value, notes: notes.value }),
  };
}

const problem = () => h('p', { class: 'dlg-error', role: 'alert', hidden: true });
const say = (node, text) => { node.textContent = text; node.hidden = !text; };

// The shelf's search finds his own machine settings by their names, so it reads again when they change.
const reshelve = () => void loadShelfData(true);

export function saveDialog(target, stage, machine, instrument) {
  const what = instrument ? 'the instrument of ' + channelName(target) : machine ? 'this ' + machine.name : stage ? toolTitle(target, stage) : 'the ' + channelName(target) + ' Channel';
  const form = words();
  const error = problem();
  let scope = 'user';
  let replace = false;
  const save = h('button', { type: 'submit', class: 'pill strong', text: 'Save' });
  form.name.addEventListener('input', () => { replace = false; save.textContent = 'Save'; say(error, ''); });
  const submit = async (event) => {
    event.preventDefault();
    const values = form.values();
    if (!values.name) { say(error, 'Give it a name.'); form.name.focus(); return; }
    save.disabled = true;
    try {
      const result = await postJson('/api/tools/settings/save', { id: state.songId, target, ...(stage ? { tool: stage.id } : {}), ...(machine ? { machine: machine.id } : {}), ...(instrument ? { instrument: true } : {}), ...values, scope, ...(replace ? { replace: true } : {}) });
      dialog.open = false;
      setStatus('Saved “' + values.name + '”.' + (result.note ? ' ' + result.note : ''));
      await reload();
      redraw();
      if (machine || instrument) reshelve();
    } catch (failure) {
      say(error, failure.message);
      if (failure.code === 'name_taken') { replace = true; save.textContent = 'Replace it'; say(error, 'There is already a setting with that name in that folder.'); }
    } finally {
      save.disabled = false;
    }
  };
  const dialog = openDialog('Save ' + what, h('form', { class: 'dlg-form', onsubmit: submit, novalidate: true },
    form.nodes,
    field('Keep it', seg('Keep it', [['user', 'For every song'], ['song', 'In this song']], scope, { pick: (v) => { scope = v; } })),
    error,
    h('div', { class: 'dlg-actions' }, pill('Cancel', () => { dialog.open = false; }), save)));
}

export function browseDialog(target, stage, machine, instrument) {
  const kept = () => (instrument ? instrumentSettings() : machine ? machineSettings(machine.kind).list : fitting(stage));
  const list = h('div', { class: 'dlg-list' });
  const search = h('input', { type: 'search', 'aria-label': 'Find a saved setting', placeholder: 'Find by name, folder, notes', autocomplete: 'off' });
  const error = problem();
  const send = async (path, body) => {
    say(error, '');
    try {
      await postJson(path, { id: state.songId, ...body });
      await reload();
      draw();
      redraw();
      if (machine || instrument) reshelve();
      return true;
    } catch (failure) {
      say(error, failure.message);
      return false;
    }
  };
  const editRow = (row, item) => {
    const form = words(item);
    row.replaceChildren(h('form', { class: 'dlg-form', onsubmit: async (event) => {
      event.preventDefault();
      if (await send('/api/tools/settings/rename', { setting: item.id, ...form.values() })) search.focus();
    } }, form.nodes, h('div', { class: 'dlg-actions' }, pill('Cancel', () => draw()), h('button', { type: 'submit', class: 'pill strong', text: 'Save changes' }))));
    form.name.focus();
  };
  const entry = (item) => {
    const remove = pill('Delete', () => {
      if (remove.classList.contains('sure')) return void send('/api/tools/settings/delete', { setting: item.id });
      remove.classList.add('sure');
      remove.textContent = 'Really delete?';
    }, { cls: 'dlg-delete', label: 'Delete ' + item.name });
    const row = h('li', { class: 'dlg-row', 'data-setting': item.id },
      h('div', { class: 'dlg-what' }, h('b', { text: item.name }),
        h('small', { text: [instrument ? item.instrument.name + ' strings' : item.tools.map((tool) => tool.label).join(', '), item.scope === 'song' ? 'in this song' : 'for every song'].join(' · ') }),
        item.notes ? h('p', { text: item.notes }) : null),
      h('div', { class: 'dlg-row-actions' }, pill('Use', () => { dialog.open = false; void apply(target, item, stage); }, { label: 'Use ' + item.name }),
        pill('Edit', () => editRow(row, item), { label: 'Edit ' + item.name }), remove));
    return row;
  };
  function draw() {
    const query = search.value.trim().toLowerCase();
    const found = kept().filter((item) => !query || [item.name, item.folder, item.notes, ...(item.tags || [])].join(' ').toLowerCase().includes(query));
    const folders = [...new Set(found.map((item) => item.folder || ''))];
    list.replaceChildren(...(found.length ? folders.map((folder) => h('section', null,
      h('h4', { class: 'ctl-label', text: folder || 'No folder' }),
      h('ul', null, found.filter((item) => (item.folder || '') === folder).map(entry))))
      : [h('p', { class: 'dlg-note', text: query ? 'Nothing matches.' : 'Nothing is saved yet.' })]));
  }
  search.addEventListener('input', draw);
  const dialog = openDialog(instrument ? 'Your strings sounds' : machine ? 'Your ' + machine.name + ' sounds' : stage ? 'Saved settings for ' + toolTitle(target, stage) : 'Saved Channels', [search, error, list]);
  draw();
}

// ---- lettered states --------------------------------------------------------

/** A to D for one tool, or A and B for the whole Channel. Switching is one Undo step. */
export function states(target, toolId, letters, label, { locked, cls }) {
  const now = holder(target)?.quick_states?.[toolId || 'channel']?.now || 'A';
  return seg(label, letters.map((letter) => [letter, letter]), now, {
    cls, locked,
    pick: (next) => void edit([{ op: 'state', target, ...(toolId ? { tool: toolId } : {}), state: next }]),
  });
}

export function channelMenu(target, locked) {
  return menu(channelName(target) + ' › Channel › Saved settings', [icon('more')], settingItems(null), (action) => settingChosen(action, target, null), { locked });
}
