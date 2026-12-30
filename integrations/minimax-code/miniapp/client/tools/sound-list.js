// The one list of sounds behind a machine or a tool: grouped, a line each, heard on a click while it
// stays open. What is tried while it is open is one Undo step. His own are in it under "Yours".
import '../vendor/ui-sdk/browser/web/listbox.js';
import { h } from '/state.js';
import { icon } from './icons.js';
import { view } from './view.js';

const opened = () => (globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2)).slice(0, 36);

/**
 * `items` are { value, name, line, group, starts }. `pick(value, browse)` puts one on; `foot` is shown under
 * the open list. `current` is the value that is on now, or '' when it is none of them.
 */
export function soundList({ key, label, current, items, locked, pick, redraw, foot, otherwise }) {
  const browse = view.sounds[key];
  const on = items.find((item) => item.value === current);
  const head = h('button', {
    type: 'button', class: 'sounds-now', 'aria-expanded': String(Boolean(browse)), 'aria-label': label + ': ' + (on?.name || otherwise || 'choose'), disabled: locked,
    onclick: () => {
      if (browse) delete view.sounds[key];
      else view.sounds[key] = opened();
      redraw();
    },
  }, h('span', { class: 'sounds-text' }, h('b', { text: on?.name || otherwise || 'Choose a sound' }), h('small', { text: on?.line || '' })), icon('chev'));
  if (!browse) return h('div', { class: 'sounds' }, head);
  const groups = [...new Set(items.map((item) => item.group || ''))];
  const list = h('ui-listbox', { 'aria-label': label, class: 'sounds-list', 'default-value': current || null, deselectable: 'false', loop: 'false', 'read-only': locked ? true : null },
    groups.map((group) => h('ui-listbox-group', null, group ? h('ui-listbox-group-label', { text: group }) : null,
      items.filter((item) => (item.group || '') === group).map((item) => h('ui-listbox-item', { value: item.value, class: 'sounds-item', disabled: item.disabled ? true : null, 'aria-label': item.name + (item.line ? '. ' + item.line : '') + (item.starts ? '. New ones start with this.' : '') },
        h('span', { class: 'sounds-text' }, h('b', { text: item.name }), item.line ? h('small', { text: item.line }) : null),
        item.starts ? h('span', { class: 'sounds-star', title: 'New ones start with this' }, icon('star')) : null)))));
  list.addEventListener('valuechange', (event) => {
    const value = event.detail.value;
    if (value && value !== current) pick(value, browse);
  });
  return h('div', { class: 'sounds is-open' }, head, list, foot);
}
