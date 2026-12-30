// How loud Studio plays on this computer. It sits after everything Studio measures or renders, so it
// never changes the song, a render or an export. The choice is kept in a cookie, which outlives the port
// Studio happens to get.
import './vendor/ui-sdk/browser/web/popover.js';
import './vendor/ui-sdk/browser/web/slider.js';
import { h } from '/state.js';
import { live } from '/live.js';
import { readChoice, keepChoice } from '/follow-choice.js';

const sliders = new Set();
const saved = Number(readChoice('pawmusic_volume') ?? 100);
let level = Number.isFinite(saved) ? Math.max(0, Math.min(100, saved)) : 100;

// Squared, so the slider's travel matches how loudness is heard.
const gain = () => (level / 100) ** 2;

export function setListening(percent) {
  level = Math.max(0, Math.min(100, Math.round(percent)));
  live.setVolume(gain());
  keepChoice('pawmusic_volume', String(level));
  for (const slider of sliders) if (Number(slider.value) !== level) slider.value = level;
}

live.setVolume(gain());

const SPEAKER = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10v4h4l5 4V6l-5 4H3zm12.5 2a3.5 3.5 0 0 0-2-3.15v6.3a3.5 3.5 0 0 0 2-3.15z"/></svg>';

const speaker = () => {
  const icon = h('span', { class: 'vol-icon', 'aria-hidden': 'true' });
  icon.innerHTML = SPEAKER;
  return icon;
};

/** The editor has no room for a slider, so its volume opens from a key. */
export function volumeButton() {
  return h('ui-popover', { class: 'vol-key' },
    h('ui-popover-trigger', null, h('button', { type: 'button', class: 'btn', 'aria-label': 'Listening volume', title: 'Listening volume' }, speaker())),
    h('ui-popover-content', { class: 'vol-pop', side: 'bottom' }, volumeControl('edit-volume')));
}

export function volumeControl(className) {
  const slider = h('ui-slider', { class: 'vol-slider', min: 0, max: 100, step: 1, 'default-value': String(level), 'aria-label': 'Listening volume' },
    h('ui-slider-control', null, h('ui-slider-track', null, h('ui-slider-indicator'), h('ui-slider-thumb', { 'aria-label': 'Listening volume' }))));
  slider.addEventListener('valuechange', (event) => setListening(Number(event.detail.value)));
  sliders.add(slider);
  return h('span', { class: 'volume ' + className, title: 'Listening volume. It does not change the song or an export.' }, speaker(), slider);
}
