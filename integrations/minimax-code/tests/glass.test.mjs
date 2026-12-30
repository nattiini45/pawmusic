// Composites the glass tokens in studio.css the way the page stacks them and checks what stays readable.
// axe cannot see through translucent layers, so each text token is measured on each tier over the canvas
// and over every atmosphere pool, at the strongest point of the sheen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACCENT_PRESETS } from '../miniapp/client/accent-presets.js';
import { parseThemeBlocks, readStudioCss, resolveTokens } from './_accent-css.mjs';

const css = await readStudioCss();
const blocks = parseThemeBlocks(css.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, ''));

function rgba(value) {
  const text = String(value).trim();
  let match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(text);
  if (match) {
    const n = parseInt(match[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, match[2] ? parseInt(match[2], 16) / 255 : 1];
  }
  match = /^rgb\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+)(%?))?\s*\)$/.exec(text);
  assert.ok(match, 'unreadable colour ' + text);
  const alpha = match[4] === undefined ? 1 : Number(match[4]) / (match[5] ? 100 : 1);
  return [Number(match[1]), Number(match[2]), Number(match[3]), alpha];
}
const over = (top, under) => {
  const [r, g, b, a] = rgba(top);
  const base = Array.isArray(under) ? under : rgba(under);
  return [0, 1, 2].map((i) => [r, g, b][i] * a + base[i] * (1 - a));
};
const lum = (rgb) => {
  const [r, g, b] = rgb.map((c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const sheenPeak = (gradient) => /rgb\([^)]*\)/.exec(gradient)[0];

for (const theme of ['light', 'dark']) {
  const t = resolveTokens(blocks, 'blue', theme);
  const atmosphere = ['--pm-canvas', '--pm-pool-1', '--pm-pool-2', '--pm-pool-3'].map((name) => rgba(t[name]));
  const surfaces = [];
  for (const backdrop of atmosphere) {
    for (const tier of ['--pm-glass', '--pm-glass-high']) {
      const pane = over(t[tier], backdrop);
      const lit = over(sheenPeak(t['--pm-sheen']), pane);
      surfaces.push([tier, pane], [tier + ' + sheen', lit]);
      surfaces.push([tier + ' > --pm-glass-low', over(t['--pm-glass-low'], pane)]);
      surfaces.push([tier + ' > --pm-select', over(t['--pm-select'], pane)]);
    }
  }
  surfaces.push(['--pm-bed', rgba(t['--pm-bed'])]);
  surfaces.push(['dialog', rgba(t['--pm-glass-high-solid'])]);
  for (const tier of ['--pm-glass-low-solid', '--pm-glass-solid', '--pm-glass-high-solid', '--pm-glass-bright-solid']) surfaces.push([tier, rgba(t[tier])]);

  test(theme + ': text and inactive labels keep 4.5:1 on every glass tier, pool and fallback', () => {
    for (const token of ['--mcode-text', '--mcode-text-muted', '--mcode-text-subtle']) {
      for (const [name, surface] of surfaces) {
        const value = ratio(rgba(t[token]), surface);
        assert.ok(value >= 4.5, theme + ' ' + token + ' on ' + name + ' is ' + value.toFixed(2));
      }
    }
  });

  test(theme + ': waves, notes and the master lane keep 3:1 on the lane bed for every accent', () => {
    for (const preset of ACCENT_PRESETS) {
      const tokens = resolveTokens(blocks, preset.id, theme);
      for (const token of ['--mcode-lane', '--mcode-note', '--mcode-lane-master']) {
        const value = ratio(rgba(tokens[token]), rgba(t['--pm-bed']));
        assert.ok(value >= 3, theme + ' ' + preset.id + ' ' + token + ' on the bed is ' + value.toFixed(2));
      }
    }
  });

  test(theme + ': every track tone and the return tone keep 3:1 on the lane bed and on the pane, drawn at the lane opacity', () => {
    for (const index of [1, 2, 3, 4, 5, 6, 7, 8, 'ret']) {
      const tone = t['--pm-tone-' + index];
      assert.ok(tone, 'tone ' + index + ' is missing in ' + theme);
      const [r, g, b] = rgba(tone);
      const drawn = over('rgb(' + r + ' ' + g + ' ' + b + ' / 0.9)', rgba(t['--pm-bed']));
      const onBed = ratio(drawn, rgba(t['--pm-bed']));
      assert.ok(onBed >= 3, theme + ' tone ' + index + ' on the bed is ' + onBed.toFixed(2));
      for (const [name, surface] of surfaces.slice(0, 8)) {
        const value = ratio(rgba(tone), surface);
        assert.ok(value >= 3, theme + ' tone ' + index + ' on ' + name + ' is ' + value.toFixed(2));
      }
    }
  });

  test(theme + ': the grid stays visible on the bed and the focus ring reaches 3:1 on panes', () => {
    const grid = ratio(over(t['--mcode-grid'], rgba(t['--pm-bed'])), rgba(t['--pm-bed']));
    assert.ok(grid >= 1.25, theme + ' grid on the bed is ' + grid.toFixed(2));
    for (const [name, surface] of surfaces) {
      const value = ratio(rgba(t['--pm-focus']), surface);
      assert.ok(value >= 3, theme + ' focus ring on ' + name + ' is ' + value.toFixed(2));
    }
  });
}

test('reduced transparency and more contrast turn every glass tier into its opaque twin', () => {
  const block = /@media \(prefers-reduced-transparency: reduce\), \(prefers-contrast: more\) \{\s*:root \{([^}]*)\}/.exec(css);
  assert.ok(block, 'the glass-off block is missing');
  for (const tier of ['--pm-glass-low', '--pm-glass', '--pm-glass-high', '--pm-glass-bright']) {
    assert.match(block[1], new RegExp(tier + ':\\s*var\\(' + tier + '-solid\\)'), tier + ' keeps its translucency');
  }
  assert.match(block[1], /--pm-blur:\s*0px/);
  assert.match(block[1], /--pm-grain:\s*none/);
});

test('only floating chrome blurs: no lane, roll or panel asks for a backdrop filter', () => {
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*backdrop-filter:\s*blur[^{}]*)\}/g)].map((m) => m[1].trim());
  assert.deepEqual(rules, ['.transport']);
});
