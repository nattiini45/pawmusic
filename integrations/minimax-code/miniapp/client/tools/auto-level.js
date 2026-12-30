// The automatic level of a tool: what it is doing now, and Hold to keep that value.
import { h } from '/state.js';
import { signed } from './format.js';
import { metersOf, paint } from './meters.js';
import { setNumber } from '/frame.js';
import { setTool } from './store.js';

export function autoLevel({ target, stage, locked, label, cls = '' }) {
  // A tool that listens to another track starts with it off, as the engine does.
  const listens = Boolean(stage.key || stage.link || Object.values(stage.params || {}).some((v) => Array.isArray(v) && v.some((item) => item.key)));
  const on = stage.auto_level ?? !listens;
  const held = !on && stage.out_db !== undefined && stage.out_db !== null;
  const out = Number(stage.out_db) || 0;
  const value = h('b', { text: on ? 'on' : signed(out) + ' dB' });
  let current = null;
  const button = h('button', {
    type: 'button', class: 'al-hold', disabled: locked,
    'aria-label': label + ' › Automatic level › ' + (on ? 'Hold' : 'Automatic'), 'aria-pressed': String(!on),
    title: on ? 'Keep the level it has now' : 'Let the level follow again',
    text: on ? 'Hold' : held ? 'Held' : 'Off',
    onclick: () => {
      if (on) void setTool(target, stage.id, { auto_level: false, out_db: Math.round(Math.max(-24, Math.min(24, (current || 0) + out)) * 10) / 10 });
      else void setTool(target, stage.id, { auto_level: true, out_db: null });
    },
  });
  const el = h('div', { class: 'autolv ' + (on ? '' : 'frozen ') + cls, role: 'group', 'aria-label': label + ' › Automatic level' },
    h('span', { class: 'al-name', text: 'Auto level' }), value, button);
  if (on) {
    paint(value, () => {
      const meters = metersOf(target, stage.id);
      if (meters && Number.isFinite(meters.auto_db)) {
        current = meters.auto_db;
        setNumber(value, signed(meters.auto_db + out) + ' dB');
      }
    });
  }
  return el;
}
