// What a tool listens to: nothing (itself), or other tracks and returns, each with its weight.
import { h } from '/state.js';
import { menu, seg, fader, iconButton } from './controls.js';
import { icon } from './icons.js';
import { channels, channelName, nameOf, kindOf } from './store.js';
import { signed } from './format.js';

export const sourcesOf = (key) => (!key ? [] : key.from ? key.from : [key]);
export const sourceTarget = (source) => (source.track !== undefined ? 'track:' + source.track : 'return:' + source.return);
const sourceFor = (target, extra = {}) => ({ ...(kindOf(target) === 'return' ? { return: nameOf(target) } : { track: nameOf(target) }), ...extra });

/** A key as the song keeps it: one source alone, or a list with how to combine them. */
export function keyFrom(sources, key) {
  if (!sources.length) return null;
  const rest = {};
  for (const name of ['lo_hz', 'hi_hz']) if (key?.[name] !== undefined) rest[name] = key[name];
  if (sources.length === 1) return { ...sources[0], ...rest };
  return { from: sources, combine: key?.combine || 'max', ...rest };
}

export const TAPS = [['pre', 'Before tools'], ['post', 'After tools'], ['fader', 'After fader']];
const WEIGHT = { name: 'gain_db', label: 'Weight', unit: 'dB', scale: 'linear', min: -60, max: 24, step: 0.5, default: 0 };

export function keyPicker({ target, stage, current, set, locked, label }) {
  const sources = sourcesOf(current);
  const own = sourceTarget.bind(null);
  const used = new Set(sources.map(own));
  const rest = channels().filter((other) => other !== 'master' && other !== target && !used.has(other));
  const update = (list) => set(keyFrom(list, current));
  const add = menu(label + ': add a source', [icon('plus'), h('span', { text: sources.length ? 'Add a source' : 'Itself' })],
    rest.map((other) => [other, channelName(other), 'link']), (other) => update([...sources, sourceFor(other)]), { cls: 'keyadd', locked: locked || !rest.length });
  const rows = sources.map((source, i) => {
    const other = sourceTarget(source);
    const who = label + ' ' + channelName(other);
    const out = h('b', { text: signed(source.gain_db || 0) + ' dB' });
    const change = (fields) => update(sources.map((s, n) => (n === i ? { ...s, ...fields } : s)));
    return h('div', { class: 'key-row' },
      h('span', { class: 'key-name', text: channelName(other) }),
      sources.length > 1 ? h('span', { class: 'key-weight' }, fader(WEIGHT, source.gain_db || 0, { label: who + ' › Weight', locked, live: (v) => { out.textContent = signed(v) + ' dB'; }, commit: (v) => change({ gain_db: v }) }), out) : null,
      seg(who + ' › Listens', TAPS, source.tap || 'post', { cls: 'small', locked, pick: (v) => change({ tap: v }) }),
      iconButton('x', who + ' › Remove', () => update(sources.filter((_, n) => n !== i)), { locked }));
  });
  return h('div', { class: 'keys', role: 'group', 'aria-label': label },
    h('div', { class: 'key-top' }, h('span', { class: 'ctl-label', text: 'Listens to' }), add),
    rows,
    sources.length > 1 ? seg(label + ' › Combine', [['max', 'Loudest wins'], ['sum', 'Sum']], current.combine || 'max', { cls: 'small', locked, pick: (v) => set({ ...current, combine: v }) }) : null);
}
