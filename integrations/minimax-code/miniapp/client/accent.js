import { ACCENT_PRESETS, accentPreset } from '/accent-presets.js';
import { $, h, state, setStatus } from '/state.js';
import { postJson } from '/api.js';

function paint(value) {
  const accent = accentPreset(value);
  document.documentElement.dataset.accent = accent;
  for (const swatch of document.querySelectorAll('.accent-swatch')) {
    swatch.setAttribute('aria-pressed', String(swatch.dataset.accent === accent));
  }
}

/** Re-apply the saved choice, for example after the configuration was reloaded. */
export function applyAccent(value) {
  paint(value);
}

// One save at a time, and only the newest choice may repaint: a slower answer to an older
// click must never put the previous colour back on screen.
let latest = 0;
let queue = Promise.resolve();

function choose(value, onChange) {
  const accent = accentPreset(value);
  const previous = document.documentElement.dataset.accent;
  const ticket = ++latest;
  paint(accent);
  onChange?.();
  queue = queue.then(async () => {
    if (ticket !== latest) return;
    try {
      // Only the accent is sent: the server merges it into the saved configuration, so an engine
      // or song change made in another tab is not overwritten by a colour pick.
      const saved = await postJson('/api/config', { accent });
      if (state.config) state.config.accent = saved.accent;
      if (ticket === latest) paint(saved.accent);
    } catch (error) {
      if (ticket !== latest) return;
      paint(previous);
      onChange?.();
      setStatus('The accent colour could not be saved: ' + error.message, true);
    }
  });
  return queue;
}

/**
 * The swatch dots carry the preset and theme attributes themselves, so they are painted by the
 * same custom properties the interface uses and cannot drift from what the app renders.
 */
export function mountAccent(onChange) {
  const picker = $('accent-picker');
  for (const preset of ACCENT_PRESETS) {
    picker?.append(
      h('button', {
        type: 'button',
        class: 'accent-swatch',
        'data-accent': preset.id,
        'aria-pressed': 'false',
        onclick: () => void choose(preset.id, onChange),
      },
        h('span', { class: 'accent-dot', 'data-accent': preset.id, 'data-theme': 'light', 'aria-hidden': 'true' }),
        h('span', { class: 'accent-dot', 'data-accent': preset.id, 'data-theme': 'dark', 'aria-hidden': 'true' }),
        h('span', { text: preset.label })),
    );
  }
  paint(document.documentElement.dataset.accent);
}
