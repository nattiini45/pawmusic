// The controls of the tool interface, built on UI SDK from the control's own table entry.
// A drag is heard at once through `live` and saved once, as one Undo step, through `commit`.
import '../vendor/ui-sdk/browser/web/slider.js';
import '../vendor/ui-sdk/browser/web/number-input.js';
import '../vendor/ui-sdk/browser/web/segmented-control.js';
import '../vendor/ui-sdk/browser/web/menu.js';
import '../vendor/ui-sdk/browser/web/toggle.js';
import '../vendor/ui-sdk/browser/web/switch.js';
import '../vendor/ui-sdk/browser/web/checkbox.js';
import { h } from '/state.js';
import { formatFor, nameOf, round, valueOf } from './format.js';
import { icon } from './icons.js';

const SPAN = 1000;
const logOf = (spec) => spec.scale === 'log' && spec.min > 0;
const toPosition = (spec, v) => (logOf(spec) ? Math.round(SPAN * Math.log(v / spec.min) / Math.log(spec.max / spec.min)) : v);
function fromPosition(spec, x) {
  if (!logOf(spec)) return x;
  const v = spec.min * (spec.max / spec.min) ** (x / SPAN);
  const step = spec.step || 0.01;
  // A log scale needs finer steps low down than the control's own step would give there.
  return Math.min(spec.max, Math.max(spec.min, v >= 100 ? Math.round(v) : round(v, Math.min(step, v < 10 ? 0.01 : 0.1))));
}

export function fader(spec, value, { label, live, commit, locked, cls = '', format } = {}) {
  const fmt = format || formatFor(spec);
  const log = logOf(spec);
  const thumb = h('ui-slider-thumb', { 'aria-label': label });
  const el = h('ui-slider', {
    class: 'fader ' + cls, min: log ? 0 : spec.min, max: log ? SPAN : spec.max,
    step: log ? 1 : spec.step || 0.01, 'large-step': log ? 50 : null,
    'default-value': toPosition(spec, value), 'thumb-alignment': 'edge', 'read-only': locked ? true : null,
    'data-tool-control': true,
  }, h('ui-slider-control', null, h('ui-slider-track', null, thumb)));
  el.format = (x) => fmt(fromPosition(spec, x));
  el.addEventListener('valuechange', (event) => live?.(fromPosition(spec, event.detail.value)));
  el.addEventListener('valuecommit', (event) => commit?.(fromPosition(spec, event.detail.value)));
  el.setValue = (v) => { el.value = toPosition(spec, v); };
  return el;
}

const digitsOf = (spec) => (spec.unit === 'samples' || (spec.unit === 'Hz' && spec.min >= 1) ? 0 : spec.unit === 'Hz' || spec.name === 'q' ? 2 : (spec.step || 0.1) < 1 ? (spec.step < 0.1 ? 2 : 1) : 0);

export function numbox(spec, value, { label, commit, locked } = {}) {
  const digits = digitsOf(spec);
  const unit = spec.unit === ':1' ? ': 1' : spec.unit || '';
  const input = h('input', { 'aria-label': label + (spec.unit ? ' (' + spec.unit + ')' : ''), inputmode: 'decimal' });
  const el = h('ui-number-input', {
    class: 'numbox', min: spec.min, max: spec.max, step: spec.step || 0.01, 'default-value': Number(value.toFixed(digits)),
    'read-only': locked ? true : null,
  }, h('ui-number-input-group', null, h('ui-number-input-control', null, input)));
  el.format = { maximumFractionDigits: digits, minimumFractionDigits: digits, useGrouping: false };
  el.addEventListener('valuecommit', (event) => { if (event.detail.value !== null && event.detail.value !== undefined) commit?.(event.detail.value); });
  return h('span', { class: 'ctl-num' }, el, h('span', { class: 'unit', 'aria-hidden': 'true', text: unit }));
}

export function seg(label, items, value, { pick, locked, cls = '' } = {}) {
  const el = h('ui-segmented-control', { class: 'sg ' + cls, 'aria-label': label, 'default-value': value, 'read-only': locked ? true : null },
    h('ui-segmented-control-indicator'),
    items.map(([v, content]) => h('ui-segmented-control-item', { value: v }, content)));
  el.addEventListener('valuechange', (event) => {
    if (event.detail.value === null || event.detail.value === undefined) { event.preventDefault(); return; }
    pick?.(event.detail.value);
  });
  return el;
}

const menuItem = (item) => (item === '-' ? h('ui-menu-separator') : h('ui-menu-item', { value: item[0] },
  item[2] ? icon(item[2]) : h('span', { class: 'ic' }),
  h('span', { class: 'mi-text' }, h('b', { text: item[1] }), item[3] ? h('small', { text: item[3] }) : null)));

/** items: [value, text, icon, note] or '-' for a line. A function is asked when the menu first opens. */
export function menu(label, trigger, items, action, { cls = '', locked } = {}) {
  const button = h('button', { type: 'button', class: 'mn-trigger', 'aria-label': label, title: label, disabled: locked }, trigger);
  const lazy = typeof items === 'function';
  const content = h('ui-menu-content', { class: 'paw-menu', hidden: true }, lazy ? null : items.map(menuItem));
  const el = h('ui-menu', { class: 'mn ' + cls }, h('ui-menu-trigger', null, button), content);
  if (lazy) el.addEventListener('openchange', (event) => { if (event.target === el && event.detail.value && !content.firstChild) content.append(...items().map(menuItem)); });
  el.addEventListener('action', (event) => action(event.detail.value));
  return el;
}

export function toggle(label, content, pressed, { change, cls = '', title, locked } = {}) {
  const button = h('button', { type: 'button', 'aria-label': label, title: title || label, disabled: locked }, content);
  const el = h('ui-toggle', { class: 'tg ' + cls, 'default-pressed': pressed ? true : null }, button);
  el.addEventListener('pressedchange', (event) => change?.(event.detail.value));
  return el;
}

export function sw(label, checked, { change, locked } = {}) {
  const el = h('ui-switch', { 'aria-label': label, 'default-checked': checked ? true : null, 'read-only': locked ? true : null }, h('ui-switch-thumb'));
  el.addEventListener('checkedchange', (event) => change?.(event.detail.value));
  return el;
}

export function check(label, checked, { change, locked } = {}) {
  const el = h('ui-checkbox', { 'aria-label': label, 'default-checked': checked ? true : null, 'read-only': locked ? true : null }, h('ui-checkbox-indicator', { 'aria-hidden': 'true' }, icon('check')));
  el.addEventListener('checkedchange', (event) => change?.(event.detail.value));
  return el;
}

export function iconButton(name, label, onclick, { cls = 'mini', locked, title } = {}) {
  return h('button', { type: 'button', class: cls, 'aria-label': label, title: title || label, disabled: locked, onclick }, icon(name));
}

export const pill = (text, onclick, { cls = '', locked, label, glyph } = {}) =>
  h('button', { type: 'button', class: 'pill ' + cls, disabled: locked, 'aria-label': label, onclick }, glyph ? icon(glyph) : null, h('span', { text }));

/** One control with its name, value, number entry, reset and automation, as the all-controls list shows it. */
export function row(spec, holder, { label, live, commit, locked, automate, automated } = {}) {
  const value = valueOf(spec, holder);
  const short = spec.label;
  const top = h('div', { class: 'ctl-top' },
    h('span', { class: 'ctl-label', title: spec.help, text: short }),
    automated ? h('em', { class: 'moves', text: 'automated' }) : null);
  const reset = iconButton('reset', 'Reset ' + label, () => commit(null), { cls: 'mini reset', locked: locked || holder?.[spec.name] === undefined, title: 'Reset to default' });
  const auto = automate && !spec.fixed ? iconButton('auto', 'Automate ' + label, () => automate(), { cls: 'mini auto-btn' + (automated ? ' on' : ''), locked, title: 'Automation' }) : null;
  if (spec.scale === 'switch') {
    return h('div', { class: 'ctl sw', 'data-control': spec.name }, top, h('span', { class: 'ctl-line' }, sw(label, value, { change: (v) => commit(v), locked }), reset));
  }
  if (spec.scale === 'choice') {
    const picker = spec.values.length <= 5
      ? seg(label, spec.values.map((v) => [v, nameOf(spec, v)]), value, { pick: (v) => commit(v), locked })
      : menu(label + ': ' + nameOf(spec, value), [h('span', { text: nameOf(spec, value) }), icon('chev')], spec.values.map((v) => [v, nameOf(spec, v)]), (v) => commit(v), { cls: 'types', locked });
    return h('div', { class: 'ctl', 'data-control': spec.name }, top, h('div', { class: 'ctl-line' }, picker, reset, auto));
  }
  const readout = h('b', { class: 'ctl-value', text: formatFor(spec)(value) });
  top.append(readout);
  const slide = fader(spec, value, {
    label, locked,
    live: (v) => { readout.textContent = formatFor(spec)(v); live?.(v); },
    commit,
  });
  return h('div', { class: 'ctl', 'data-control': spec.name }, top, h('div', { class: 'ctl-line' }, slide, // Where the lowest value means "let the part decide", there is no number to show.
    spec.unit === 'fret' && value < 0 ? null : numbox(spec, value, { label, commit, locked }), reset, auto));
}
