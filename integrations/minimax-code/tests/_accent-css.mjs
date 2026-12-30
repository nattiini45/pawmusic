// Reads the accent tokens out of studio.css so a test can check what the interface really paints.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const studioCssPath = join(here, '..', 'miniapp', 'client', 'studio.css');

export const ACCENT_TOKENS = [
  '--mcode-accent',
  '--mcode-accent-text',
  '--mcode-accent-strong',
  '--mcode-accent-on',
  '--mcode-lane',
  '--mcode-note',
  '--mcode-loop',
];

export const readStudioCss = () => readFile(studioCssPath, 'utf8');

/** Custom properties per "theme|accent", merged in stylesheet order like the cascade does. */
export function parseThemeBlocks(css) {
  const blocks = new Map();
  // Comments are dropped first: prose that merely mentions data-accent is not a selector.
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = rule.exec(css.replace(/\/\*[\s\S]*?\*\//g, '')))) {
    for (const selector of match[1].split(',').map((part) => part.trim())) {
      if (!/^(:root|\[data-(theme|accent)=)/.test(selector)) continue;
      const theme = selector.includes("data-theme='dark'") ? 'dark' : 'light';
      const accent = /\[data-accent='([a-z-]+)'\]/.exec(selector)?.[1] ?? 'blue';
      const tokens = blocks.get(theme + '|' + accent) ?? {};
      for (const declaration of match[2].split(';')) {
        const colon = declaration.indexOf(':');
        if (colon < 0) continue;
        const name = declaration.slice(0, colon).trim();
        if (name.startsWith('--')) tokens[name] = declaration.slice(colon + 1).trim();
      }
      blocks.set(theme + '|' + accent, tokens);
    }
  }
  return blocks;
}

/** What the page resolves for one accent in one theme: the base tokens plus the preset block. */
export function resolveTokens(blocks, accent, theme) {
  return { ...(blocks.get(theme + '|blue') ?? {}), ...(blocks.get(theme + '|' + accent) ?? {}) };
}

export const presetBlock = (blocks, accent, theme) => blocks.get(theme + '|' + accent) ?? null;

const channels = (value) => {
  const hex = value.replace('#', '');
  return [0, 2, 4].map((index) => parseInt(hex.slice(index, index + 2), 16));
};
const linear = (channel) => {
  const ratio = channel / 255;
  return ratio <= 0.04045 ? ratio / 12.92 : Math.pow((ratio + 0.055) / 1.055, 2.4);
};
const luminance = (value) => {
  const [r, g, b] = channels(value).map(linear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** WCAG 2.x contrast ratio between two #rrggbb colours. */
export function contrast(first, second) {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** CIE76 colour difference in CIELAB; 2.3 is a just-noticeable difference. */
export function deltaE(first, second) {
  const lab = (value) => {
    const [r, g, b] = channels(value).map(linear);
    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
    const y = f(0.2126 * r + 0.7152 * g + 0.0722 * b);
    const z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
  };
  const p = lab(first);
  const q = lab(second);
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}
