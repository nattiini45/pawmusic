// Search over the table of names: whatever a producer calls it, choosing it adds it or opens its place.
import './vendor/ui-sdk/browser/web/dialog.js';
import './vendor/ui-sdk/browser/web/command.js';
import { $, h } from '/state.js';
import { search } from './names.mjs';
import { channelName } from '/tools/store.js';
import { loadShelfData, shelfData, entryById } from '/shelf-data.js';
import { currentTarget, runEntry } from '/place.js';

const GROUPS = { machine: 'Machines', effect: 'Effects', instrument: 'Instruments', action: 'Actions' };
let made = null;

const does = (entry) => {
  if (entry.kind === 'action') return entry.where;
  if (entry.kind === 'instrument') return entry.installed ? 'New track' : 'Not installed';
  return 'Add to ' + channelName(currentTarget(entry));
};

function item(entry) {
  return h('ui-command-item', { value: entry.id }, h('span', { class: 'find-name', text: entry.name }), h('span', { class: 'find-does', text: does(entry) }));
}

function fill(query) {
  const hits = query.trim() ? search(shelfData.all, query, 30) : shelfData.entries;
  const kinds = query.trim() ? [...new Set(hits.map((entry) => entry.kind))] : Object.keys(GROUPS);
  made.list.textContent = '';
  for (const kind of kinds) {
    const of = hits.filter((entry) => entry.kind === kind);
    if (of.length) made.list.append(h('ui-command-group', null, h('ui-command-group-label', { text: GROUPS[kind] }), of.map(item)));
  }
}

function build() {
  const input = h('input', { 'aria-label': 'Find a machine, effect, instrument or action', placeholder: 'phaser, piano, sidechain, bounce…', autocomplete: 'off', spellcheck: 'false' });
  const list = h('ui-command-list');
  const command = h('ui-command', { filter: 'false' }, h('ui-command-input', null, input), h('ui-command-empty', { text: 'Nothing is called that.' }), list);
  const dialog = h('ui-dialog', null,
    h('ui-dialog-backdrop', { class: 'paw-backdrop', hidden: true }),
    h('ui-dialog-content', { class: 'find-dialog', hidden: true },
      h('ui-dialog-title', { class: 'vh', text: 'Find' }), command,
      h('ui-dialog-close', { class: 'find-close' }, h('button', { type: 'button', class: 'btn small', text: 'Close' }))));
  command.addEventListener('querychange', (event) => fill(event.detail.value));
  command.addEventListener('action', (event) => {
    const entry = entryById(event.detail.value);
    dialog.open = false;
    // The dialog hands focus back to its opener first, so what the choice opens can then take it.
    if (entry) setTimeout(() => void runEntry(entry), 0);
  });
  document.body.append(dialog);
  return { dialog, input, list, command };
}

export function openFind() {
  made ||= build();
  if (!shelfData.ready) void loadShelfData().then(() => fill(made.input.value));
  made.command.query = '';
  made.input.value = '';
  fill('');
  made.dialog.open = true;
  requestAnimationFrame(() => made.input.focus());
}

const typing = (node) => node?.closest?.('input, textarea, select, [contenteditable], ui-dialog-content, dialog[open]');

export function mount() {
  $('find-open')?.addEventListener('click', openFind);
  $('export-audio')?.addEventListener('click', () => { const entry = entryById('export-audio'); if (entry) void runEntry(entry); });
  document.addEventListener('keydown', (event) => {
    if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || typing(event.target)) return;
    event.preventDefault();
    openFind();
  });
}
