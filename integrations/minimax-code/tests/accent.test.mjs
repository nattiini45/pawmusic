import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ACCENT_PRESETS, DEFAULT_ACCENT, accentPreset } from '../miniapp/client/accent-presets.js';
import { normalizeConfig } from '../miniapp/node/lib.mjs';
import { ACCENT_TOKENS, contrast, deltaE, parseThemeBlocks, presetBlock, readStudioCss, resolveTokens } from './_accent-css.mjs';
import { browserPost, cleanup, get, makeStubEngine, makeStubSong, post, startStudio, tempDir } from './_harness.mjs';

const THEMES = ['light', 'dark'];
const BACKGROUNDS = ['--mcode-bg', '--mcode-bg-secondary', '--mcode-surface', '--mcode-surface-muted'];
const SEMANTIC = ['--mcode-success', '--mcode-warning', '--mcode-danger', '--mcode-meter-ok', '--mcode-success-text', '--mcode-warning-text', '--mcode-danger-text', '--mcode-primary-action-bg', '--mcode-primary-action-text', '--mcode-lane-master'];
// A just-noticeable CIE76 difference is about 2.3; a lane or note must stay far from the meter colour.
const MIN_SEPARATION = 25;
// Data drawn in the accent must not read as chrome: labels use --mcode-text-muted and the master lane is neutral.
const MIN_NEUTRAL_SEPARATION = 25;
const MIN_CONTRAST = 4.5;

let blocks;

before(async () => {
  blocks = parseThemeBlocks(await readStudioCss());
});

test('the stylesheet and the preset list name the same accents', () => {
  const declared = new Set();
  for (const key of blocks.keys()) declared.add(key.split('|')[1]);
  assert.deepEqual([...declared].sort(), ACCENT_PRESETS.map((preset) => preset.id).sort());
  assert.ok(ACCENT_PRESETS.length >= 5, 'at least five presets');
});

test('the default preset is still the original blue', () => {
  const light = resolveTokens(blocks, DEFAULT_ACCENT, 'light');
  const dark = resolveTokens(blocks, DEFAULT_ACCENT, 'dark');
  assert.deepEqual(
    ACCENT_TOKENS.map((name) => light[name]),
    ['#0094fc', '#0066b8', '#0066b8', '#ffffff', '#0094fc', '#0094fc', '#0094fc1f'],
  );
  assert.deepEqual(
    ACCENT_TOKENS.map((name) => dark[name]),
    ['#0077d9', '#7cc0ff', '#0b5cab', '#ffffff', '#3aa0ff', '#3aa0ff', '#3aa0ff26'],
  );
});

test('every preset defines the whole accent family in both themes', () => {
  for (const preset of ACCENT_PRESETS) {
    for (const theme of THEMES) {
      const tokens = resolveTokens(blocks, preset.id, theme);
      for (const name of ACCENT_TOKENS) {
        assert.match(tokens[name] ?? '', /^#[0-9a-f]{6}([0-9a-f]{2})?$/, preset.id + ' ' + theme + ' ' + name);
      }
      if (preset.id === DEFAULT_ACCENT) continue;
      const own = presetBlock(blocks, preset.id, theme);
      assert.ok(own, preset.id + ' has no ' + theme + ' block');
      for (const name of ACCENT_TOKENS) {
        assert.ok(own[name], preset.id + ' ' + theme + ' does not define ' + name);
      }
    }
  }
});

test('accent text on the page and text on an accent fill reach 4.5:1', () => {
  for (const preset of ACCENT_PRESETS) {
    for (const theme of THEMES) {
      const tokens = resolveTokens(blocks, preset.id, theme);
      for (const background of BACKGROUNDS) {
        const ratio = contrast(tokens['--mcode-accent-text'], tokens[background]);
        assert.ok(ratio >= MIN_CONTRAST, preset.id + ' ' + theme + ' accent text on ' + background + ' is ' + ratio.toFixed(2));
      }
      const onFill = contrast(tokens['--mcode-accent-on'], tokens['--mcode-accent-strong']);
      assert.ok(onFill >= MIN_CONTRAST, preset.id + ' ' + theme + ' text on an accent fill is ' + onFill.toFixed(2));
    }
  }
});

test('a preset never makes a lane or a note look like a meter', () => {
  for (const preset of ACCENT_PRESETS) {
    for (const theme of THEMES) {
      const tokens = resolveTokens(blocks, preset.id, theme);
      for (const name of ['--mcode-lane', '--mcode-note']) {
        const distance = deltaE(tokens[name], tokens['--mcode-meter-ok']);
        assert.ok(distance >= MIN_SEPARATION, preset.id + ' ' + theme + ' ' + name + ' is ' + distance.toFixed(1) + ' from the meter colour');
      }
    }
  }
});

test('a lane or a note stays distinguishable from the neutral text and the master lane', () => {
  for (const preset of ACCENT_PRESETS) {
    for (const theme of THEMES) {
      const tokens = resolveTokens(blocks, preset.id, theme);
      for (const name of ['--mcode-lane', '--mcode-note']) {
        for (const other of ['--mcode-text-muted', '--mcode-text', '--mcode-lane-master']) {
          const distance = deltaE(tokens[name], tokens[other]);
          assert.ok(distance >= MIN_NEUTRAL_SEPARATION, preset.id + ' ' + theme + ' ' + name + ' is ' + distance.toFixed(1) + ' from ' + other);
        }
      }
    }
  }
});

test('a preset leaves the semantic and primary action colours alone', () => {
  for (const preset of ACCENT_PRESETS) {
    for (const theme of THEMES) {
      const tokens = resolveTokens(blocks, preset.id, theme);
      const base = resolveTokens(blocks, DEFAULT_ACCENT, theme);
      for (const name of SEMANTIC) assert.equal(tokens[name], base[name], preset.id + ' ' + theme + ' moved ' + name);
    }
  }
});

test('an unknown or missing accent falls back to the default', () => {
  assert.equal(accentPreset('chartreuse'), DEFAULT_ACCENT);
  assert.equal(accentPreset(undefined), DEFAULT_ACCENT);
  assert.equal(accentPreset('rose'), 'rose');
  const base = { engine: 'E', songs: [] };
  assert.equal(normalizeConfig(base).accent, DEFAULT_ACCENT);
  assert.equal(normalizeConfig({ ...base, accent: 'chartreuse' }).accent, DEFAULT_ACCENT);
});

let studio;
let temp;
let engine;
let song;

before(async () => {
  temp = await tempDir('pawmusic-accent-');
  engine = await makeStubEngine(join(temp, 'engine'));
  song = await makeStubSong(join(temp, 'song'));
  studio = await startStudio({ dataDir: join(temp, 'data'), engine, songs: [{ id: 'demo', dir: song }], python: process.execPath });
});

after(async () => {
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

const saveConfig = (extra) => browserPost(studio.port, '/api/config', { engine, songs: [song], plugins: [], ...extra });

test('the saved accent round-trips through /api/config and reaches the page before first paint', async () => {
  const initial = await get(studio.base, '/api/config');
  assert.equal(initial.status, 200);
  assert.equal(initial.data.accent, DEFAULT_ACCENT);

  const saved = await saveConfig({ accent: 'rose' });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.accent, 'rose');
  assert.equal((await get(studio.base, '/api/config')).data.accent, 'rose');

  const page = await studio.fetch(studio.base + '/dashboard');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<html lang="en" data-accent="rose">/);
});

test('saving settings without an accent keeps the saved choice', async () => {
  assert.equal((await saveConfig({})).data.accent, 'rose');
});

test('an unknown accent is stored and served as the default', async () => {
  assert.equal((await saveConfig({ accent: 'chartreuse' })).data.accent, DEFAULT_ACCENT);
  assert.equal((await get(studio.base, '/api/config')).data.accent, DEFAULT_ACCENT);
});
