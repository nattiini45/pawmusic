// Shared presentation for Studio controls: track identity tones, filled rails, the pan dial and printed fader scales.
// The native range input stays the control everywhere, so keyboard, assistive technology and form events are unchanged.
import { engineLabel, h, trackIds } from '/state.js';

export const TONES = 8;

/** The identity tone (1-8) a track carries through its row, its lane and its mixer strip. */
export function trackTone(id) {
  const index = trackIds().indexOf(id);
  return String(((index < 0 ? 0 : index) % TONES) + 1);
}

const share = (input) => {
  const min = Number(input.min);
  const max = Number(input.max);
  const value = (Number(input.value) - min) / (max - min || 1);
  return Math.min(1, Math.max(0, value));
};

/** Publishes the value as --v (0-100 %) and --t (0-1) so the rail fill and the dial follow the input without layout reads. */
export function syncRail(input) {
  if (input && input.style && typeof input.style.setProperty === 'function') {
    const value = share(input);
    input.style.setProperty('--v', (value * 100).toFixed(2) + '%');
    input.style.setProperty('--t', value.toFixed(4));
    if (input.parentElement && input.parentElement.classList && input.parentElement.classList.contains('pan-dial')) input.parentElement.style.setProperty('--t', value.toFixed(4));
  }
}

export function rail(input) {
  syncRail(input);
  input.addEventListener('input', () => syncRail(input));
  return input;
}

export function fmtPan(pan) {
  const value = Math.round(Number(pan) * 100);
  if (!Number.isFinite(value) || value === 0) return 'C';
  return (value < 0 ? 'L' : 'R') + Math.abs(value);
}

/** Text for a level in dB with a typographic minus. */
export function fmtLevel(db) {
  const value = Number(db);
  return (value > 0 ? '+' : '') + value.toFixed(1).replace('-', '\u2212');
}

/**
 * A rotary dial over the pan range input. Vertical drag moves it (Shift for fine steps), a double click centres it,
 * and the input underneath keeps focus, arrow keys and the input/change events the rest of Studio listens to.
 */
export function panDial(input) {
  rail(input);
  const face = h('span', { class: 'pan-dial-face', 'aria-hidden': 'true' });
  const dial = h('span', { class: 'pan-dial' }, input, face);
  syncRail(input);
  let drag = null;
  const set = (value, type) => {
    const min = Number(input.min);
    const max = Number(input.max);
    const step = Number(input.step) || 0.01;
    const next = Math.min(max, Math.max(min, Math.round(value / step) * step));
    if (Number(input.value) === next && type === 'input') return;
    input.value = String(Number(next.toFixed(4)));
    input.dispatchEvent(new Event(type, { bubbles: true }));
  };
  dial.addEventListener('pointerdown', (event) => {
    if (input.disabled || event.button !== 0) return;
    event.preventDefault();
    input.focus({ preventScroll: true });
    dial.setPointerCapture(event.pointerId);
    drag = { y: event.clientY, value: Number(input.value), moved: false };
  });
  dial.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const range = Number(input.max) - Number(input.min);
    const perPixel = range / (event.shiftKey ? 600 : 150);
    drag.value = Math.min(Number(input.max), Math.max(Number(input.min), drag.value + (drag.y - event.clientY) * perPixel));
    drag.y = event.clientY;
    drag.moved = true;
    set(drag.value, 'input');
  });
  const end = () => {
    if (drag && drag.moved) input.dispatchEvent(new Event('change', { bubbles: true }));
    drag = null;
  };
  dial.addEventListener('pointerup', end);
  dial.addEventListener('pointercancel', end);
  dial.addEventListener('dblclick', () => {
    if (input.disabled) return;
    set(0, 'input');
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  return dial;
}

const MARKS = [12, 6, 0, -6, -12, -24, -48];

/** The printed dB scale beside a fader; unity is drawn heavier. Decorative: the input carries the value. */
export function faderScale(min, max, marks = MARKS, floor = null) {
  return h(
    'span',
    { class: 'fader-scale', 'aria-hidden': 'true' },
    marks
      .filter((db) => db >= min && db <= max)
      .map((db) =>
        h('span', {
          class: db === 0 ? 'unity' : null,
          style: '--p: ' + ((db - min) / (max - min || 1)).toFixed(4),
          text: db === min && floor ? floor : db > 0 ? '+' + db : String(db).replace('-', '\u2212'),
        }),
      ),
  );
}

/** A track's engine tag. Stock synths show only their name; the kind stays in the text for assistive technology and in the title. */
export function engineTag(engine) {
  const label = engineLabel(engine);
  if (engine?.type !== 'synth' || !engine.name) return h('span', { class: 'tag', title: label, text: label });
  return h('span', { class: 'tag', title: label }, h('span', { class: 'tag-kind', text: 'synth ' }), h('span', { text: engine.name }));
}

/**
 * An (i) key and the note it opens, as a UI SDK popover (studio.js loads its entry). The popover places the note
 * under the key inside the viewport and handles focus, Escape, outside presses and focus return.
 */
export function infoButton(label, ...content) {
  return h(
    'ui-popover',
    null,
    h('ui-popover-trigger', null, h('button', { type: 'button', class: 'info-btn', 'aria-label': label, title: label })),
    h('ui-popover-content', { class: 'info-pop', side: 'bottom', hidden: true }, ...content),
  );
}

export function keepClearOf(bar, root = document.documentElement) {
  if (!bar || typeof ResizeObserver !== 'function') return null;
  const observer = new ResizeObserver((entries) => {
    const box = entries[entries.length - 1].borderBoxSize?.[0];
    const height = box ? box.blockSize : bar.getBoundingClientRect().height;
    root.style.setProperty('--pm-transport-h', Math.ceil(height) + 'px');
  });
  observer.observe(bar);
  return observer;
}
