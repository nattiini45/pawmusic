// What any tool can do besides its own controls: keep to ranges of frequencies, and stand side by
// side with the tool above it instead of after it.
import { h } from '/state.js';
import { toggle, iconButton, pill, row } from './controls.js';
import { icon } from './icons.js';
import { fHz } from './format.js';
import { setTool, toolTitle, channelName } from './store.js';
import { picture, grid, glow } from './fx-stage.js';
import { clamp, logAt, logFrom } from './fx-math.js';

const MOST = 6;
const LOW = 20;
const HIGH = 20000;
// The two edges of a range stay this far apart, as a ratio.
const APART = 1.12;
const TICKS = [[50, '50'], [100, '100'], [200, '200'], [500, '500'], [1000, '1k'], [2000, '2k'], [5000, '5k'], [10000, '10k']];
const fields = (range) => ({ lo_hz: LOW, hi_hz: HIGH, wet: 1, edge_oct: 0.33, solo: false, ...range });
const span = (r) => fHz(r.lo_hz) + ' to ' + fHz(r.hi_hz);
const hz = (v) => (v < 100 ? Math.round(v * 10) / 10 : Math.round(v));

/** A new range takes the widest stretch no range covers yet. */
function freshRange(ranges) {
  let n = 1;
  while (ranges.some((r) => r.id === 'r' + n)) n += 1;
  const taken = ranges.map(fields).sort((a, b) => a.lo_hz - b.lo_hz);
  let at = LOW;
  let best = [0, 200, 2000];
  for (const r of [...taken, { lo_hz: HIGH, hi_hz: HIGH }]) {
    const wide = Math.log2(Math.max(1, r.lo_hz / at));
    if (wide > best[0]) best = [wide, at, r.lo_hz];
    at = Math.max(at, r.hi_hz);
  }
  const [wide, lo, hi] = best;
  if (ranges.length && wide > 0.5) return { id: 'r' + n, lo_hz: hz(lo), hi_hz: hz(hi) };
  return ranges.length ? { id: 'r' + n, lo_hz: 2000, hi_hz: 8000 } : { id: 'r1', lo_hz: 200, hi_hz: 2000 };
}

// The ranges as the picture moves them: one flat set of numbers, saved together.
function rangeDraft({ target, stage }, name) {
  const ranges = stage.ranges.map(fields);
  const spec = {};
  const params = {};
  ranges.forEach((r, i) => {
    const n = 'Range ' + (i + 1);
    spec['lo' + i] = { name: 'lo' + i, label: n + ' from', unit: 'Hz', scale: 'log', min: LOW, max: HIGH, step: 1, default: LOW };
    spec['hi' + i] = { name: 'hi' + i, label: n + ' to', unit: 'Hz', scale: 'log', min: LOW, max: HIGH, step: 1, default: HIGH };
    spec['wet' + i] = { name: 'wet' + i, label: n + ' amount', unit: '%', scale: 'linear', min: 0, max: 100, step: 1, default: 100 };
    Object.assign(params, { ['lo' + i]: r.lo_hz, ['hi' + i]: r.hi_hz, ['wet' + i]: Math.round(r.wet * 100) });
  });
  const watchers = new Set();
  const save = (list) => void setTool(target, stage.id, { ranges: list.length ? list : null });
  return {
    name, spec, params, save,
    ranges: () => ranges.map((r, i) => ({ ...r, lo_hz: params['lo' + i], hi_hz: params['hi' + i], wet: params['wet' + i] / 100 })),
    get: (n) => params[n],
    set(n, v) {
      params[n] = v;
      for (const watcher of watchers) watcher();
    },
    watch: (fn) => watchers.add(fn),
    commit() { save(this.ranges()); },
  };
}

const height = (wet) => 0.34 + 0.5 * wet;

function rangePicture(ctx, d) {
  const count = ctx.stage.ranges.length;
  const handles = [];
  for (let i = 0; i < count; i += 1) {
    const lo = 'lo' + i;
    const hi = 'hi' + i;
    const wet = 'wet' + i;
    const tone = 1 + (i % 4);
    const say = () => fHz(d.get(lo)) + ' to ' + fHz(d.get(hi));
    const middle = () => (logAt(d.get(lo), LOW, HIGH) + logAt(d.get(hi), LOW, HIGH)) / 2;
    handles.push({
      id: 'amount' + i, label: 'Range ' + (i + 1) + ' amount', tone,
      at: () => [middle(), height(d.get(wet) / 100)],
      // Sideways moves the whole range, keeping its width.
      move: (du, dv, from) => {
        const left = logAt(from[lo], LOW, HIGH);
        const right = logAt(from[hi], LOW, HIGH);
        const by = clamp(du, -left, 1 - right);
        return { [wet]: Math.round(clamp(from[wet] + (dv / 0.5) * 100, 0, 100)), [lo]: du ? hz(logFrom(left + by, LOW, HIGH)) : from[lo], [hi]: du ? hz(logFrom(right + by, LOW, HIGH)) : from[hi] };
      },
      text: () => say() + ' · ' + d.get(wet) + '%',
    });
    for (const [n, label, other] of [[lo, 'low edge', hi], [hi, 'high edge', lo]]) {
      handles.push({
        id: n, label: 'Range ' + (i + 1) + ' ' + label, tone, small: true,
        at: () => [logAt(d.get(n), LOW, HIGH), height(0)],
        move: (du, dv, from) => {
          const next = logFrom(clamp(from.at[0] + du, 0, 1), LOW, HIGH);
          return { [n]: hz(n === lo ? Math.min(next, d.get(other) / APART) : Math.max(next, d.get(other) * APART)) };
        },
        text: () => fHz(d.get(n)),
      });
    }
  }
  return picture(ctx, d, {
    label: 'Ranges it works on',
    cls: 'fx-ranges',
    handles,
    draw: (g, { w, h: hh, colour }) => {
      const x = (f) => logAt(f, LOW, HIGH) * w;
      const y = (wet) => (1 - height(wet)) * hh;
      grid(g, { w, h: hh, colour }, TICKS.map(([f, t]) => [x(f), t]));
      g.strokeStyle = colour('--ch-zero');
      g.setLineDash([3, 4]); g.beginPath(); g.moveTo(0, y(1)); g.lineTo(w, y(1)); g.stroke(); g.setLineDash([]);
      const list = d.ranges();
      const solo = list.some((r) => r.solo);
      list.forEach((r, i) => {
        const edge = 2 ** (r.edge_oct / 2);
        const foot = y(0);
        const shape = () => {
          g.moveTo(x(Math.max(LOW, r.lo_hz / edge)), foot);
          g.lineTo(x(Math.min(HIGH, r.lo_hz * edge)), y(r.wet));
          g.lineTo(x(Math.max(LOW, r.hi_hz / edge)), y(r.wet));
          g.lineTo(x(Math.min(HIGH, r.hi_hz * edge)), foot);
        };
        const tint = colour('--pm-tone-' + (1 + (i % 4)));
        g.save();
        if (solo && !r.solo) g.globalAlpha *= 0.3;
        g.beginPath(); shape(); g.closePath();
        g.save(); g.globalAlpha *= 0.2; g.fillStyle = tint; g.fill(); g.restore();
        glow(g, colour, shape, tint);
        g.restore();
      });
    },
    caption: ['It works inside the ranges. The rest of the sound stays as it is.'],
  });
}

function rangeRow(d, r, i, count, locked) {
  const label = d.name + ' › Range ' + (i + 1);
  const change = (fields_) => d.save(d.ranges().map((other, k) => (k === i ? { ...other, ...fields_ } : other)));
  return h('li', { class: 'fx-range-row' },
    h('i', { class: 'fx-swatch', style: '--pt:var(--pm-tone-' + (1 + (i % 4)) + ')', 'aria-hidden': 'true' }),
    h('span', { class: 'fx-range-text' }, h('b', { text: span(r) }), h('small', { text: Math.round(r.wet * 100) + '% of the change' })),
    toggle(label + ' › Solo', 'Solo', r.solo, { cls: 'listen fx-solo', locked, title: 'Hear only this range', change: (v) => change({ solo: v }) }),
    iconButton('x', label + ' › Remove', () => d.save(d.ranges().filter((_, k) => k !== i)), { locked, title: count > 1 ? 'Remove this range' : 'Back to the whole sound' }));
}

// Every number of every range, under All controls.
function rangeRows(d, locked) {
  const holders = d.ranges().map((r) => ({ ...r, wet: Math.round(r.wet * 100) }));
  const specs = [
    { name: 'lo_hz', label: 'From', unit: 'Hz', scale: 'log', min: LOW, max: HIGH, step: 1, default: LOW },
    { name: 'hi_hz', label: 'To', unit: 'Hz', scale: 'log', min: LOW, max: HIGH, step: 1, default: HIGH },
    { name: 'wet', label: 'Amount', unit: '%', scale: 'linear', min: 0, max: 100, step: 1, default: 100 },
    { name: 'edge_oct', label: 'Edge width', unit: 'oct', scale: 'linear', min: 0.1, max: 2, step: 0.01, default: 0.33 },
  ];
  return h('div', { class: 'all-block fx-range-all' }, h('div', { class: 'all-grid bands' }, holders.map((holder, i) => h('div', { class: 'band-card' },
    h('div', { class: 'bc-head' }, h('b', { text: 'Range ' + (i + 1) })),
    specs.map((spec) => row(spec, holder, {
      label: d.name + ' › Range ' + (i + 1) + ' › ' + spec.label, locked,
      commit: (v) => d.save(d.ranges().map((other, k) => {
        if (k !== i) return other;
        let value = v === null ? spec.default : v;
        if (spec.name === 'lo_hz') value = Math.min(value, other.hi_hz / APART);
        if (spec.name === 'hi_hz') value = Math.max(value, other.lo_hz * APART);
        return { ...other, [spec.name]: spec.name === 'wet' ? value / 100 : value };
      })),
    }))))));
}

/** The ranges of a tool, under its own controls. */
export function below(ctx) {
  const { target, stage, locked, all } = ctx;
  if (!stage.ranges?.length) return undefined;
  const name = channelName(target) + ' › ' + toolTitle(target, stage);
  const d = rangeDraft(ctx, name);
  const list = d.ranges();
  return h('div', { class: 'fx-rangebox', role: 'group', 'aria-label': name + ' › Ranges' },
    h('div', { class: 'fx-top' }, h('span', { class: 'ctl-label', text: list.length > 1 ? 'Works on these ranges' : 'Works on this range' }),
      h('div', { class: 'fx-kinds' },
        pill('Add range', () => d.save([...d.ranges(), freshRange(list)]), { locked: locked || list.length >= MOST, label: name + ' › Add range', glyph: 'plus' }),
        pill('Whole sound', () => d.save([]), { locked, label: name + ' › Whole sound' }))),
    rangePicture(ctx, d),
    h('ul', { class: 'fx-range-list' }, list.map((r, i) => rangeRow(d, r, i, list.length, locked))),
    all ? rangeRows(d, locked) : null);
}

// ---- side by side -------------------------------------------------------------

const builtIn = (stage) => String(stage?.fx).startsWith('paw:');

/** The tools as groups: one that hears the sound, with those set beside it. */
function groups(list) {
  const out = [];
  list.forEach((stage, i) => {
    if (stage.beside && out.length && builtIn(stage)) out[out.length - 1].push(i);
    else out.push([i]);
  });
  return out;
}

const fork = () => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ic fx-fork');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M2 12h4c3 0 2-6 5-6h2c3 0 2 6 5 6h4M6 12c3 0 2 6 5 6h2c3 0 2-6 5-6');
  svg.append(path);
  return svg;
};

/** The tool cards with each side-by-side group held together in one split frame. */
export function arrange(cards, stages, { target }) {
  if (!stages.some((stage, i) => i && stage.beside)) return undefined;
  return groups(stages).map((group) => {
    if (group.length === 1) return cards[group[0]];
    const names = group.map((i) => toolTitle(target, stages[i]));
    return h('div', { class: 'fx-split', role: 'group', 'aria-label': channelName(target) + ' › Side by side: ' + names.join(' and ') },
      h('p', { class: 'fx-split-head' }, fork(), h('b', { text: 'Side by side' }), h('span', { text: (group.length === 2 ? 'Both' : 'All ' + group.length) + ' hear the same sound' })),
      group.flatMap((i, k) => [k ? h('div', { class: 'fx-plus', 'aria-hidden': 'true' }, h('span', { text: '+' })) : null, h('div', { class: 'fx-lane' }, cards[i])]).filter(Boolean),
      h('p', { class: 'fx-split-foot', text: 'What each one changes is added together.' }));
  });
}

/** The order of the tools with side-by-side ones stacked, when there are any. */
export function orderLine(target, chain) {
  if (!chain.some((stage, i) => i && stage.beside)) return undefined;
  const chip = (stage) => h('span', { class: builtIn(stage) ? '' : 'plug', text: builtIn(stage) ? toolTitle(target, stage) : 'Plug-in · ' + stage.fx });
  return h('p', { class: 'chain-line', 'aria-label': 'Order of the tools' }, groups(chain).flatMap((group, i) => [
    i ? h('i', { 'aria-hidden': 'true', text: '→' }) : null,
    group.length === 1 ? chip(chain[group[0]]) : h('span', { class: 'fx-stack', role: 'group', 'aria-label': 'Side by side' }, group.map((k) => chip(chain[k]))),
  ]));
}

// ---- the menu -----------------------------------------------------------------

/** What "Settings and more" adds for one tool. */
export function menuItems({ stage, at, chain }) {
  const above = at > 0 && builtIn(chain[at - 1]);
  return [
    above ? (stage.beside ? ['fx:row', 'Back in a row', 'chevR', 'Hears what the one above makes']
      : ['fx:beside', 'Side by side with the one above', 'link', 'Both hear the same sound']) : null,
    stage.ranges?.length ? ['fx:whole', 'Work on the whole sound', 'reset'] : ['fx:ranges', 'Work on ranges', 'sliders', 'Only some frequencies'],
    '-',
  ].filter(Boolean);
}

export function onMenu(action, { target, stage }) {
  const fields_ = {
    'fx:beside': { beside: true },
    'fx:row': { beside: null },
    'fx:ranges': { ranges: [freshRange([])] },
    'fx:whole': { ranges: null },
  }[action];
  if (!fields_) return false;
  void setTool(target, stage.id, fields_);
  return true;
}
