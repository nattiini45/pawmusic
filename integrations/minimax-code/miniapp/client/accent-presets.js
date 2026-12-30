// Accent presets. The token values live in studio.css, keyed by data-accent and data-theme, so
// the picker, the canvas surfaces and the server all agree on these ids without repeating a colour.
export const DEFAULT_ACCENT = 'blue';

export const ACCENT_PRESETS = [
  { id: 'blue', label: 'Blue' },
  { id: 'rose', label: 'Warm rose' },
  { id: 'gold', label: 'Warm gold' },
  { id: 'teal', label: 'Teal' },
  { id: 'violet', label: 'Violet' },
];

/** A known preset id, or the default for anything unknown, missing or malformed. */
export function accentPreset(value) {
  return ACCENT_PRESETS.some((preset) => preset.id === value) ? value : DEFAULT_ACCENT;
}
