// Who lowers whom, read out of the song: every tool that listens to another channel is a connection.
import { channels, chainOf, stageOf, def as toolDef } from './store.js';
import { sourcesOf, sourceTarget } from './keys.js';
import { valueOf } from './format.js';

const controlsOf = (kind, group) => {
  const found = toolDef(kind);
  const list = group ? found?.groups?.find((g) => g.name === group)?.controls : found?.controls;
  return Object.fromEntries((list || []).map((c) => [c.name, c]));
};

const amountOf = (stage, band) => {
  if (stage.fx === 'paw:multiband') {
    const spec = controlsOf(stage.fx, 'bands').range_db;
    return spec ? valueOf(spec, band || {}) : 0;
  }
  if (stage.fx === 'paw:eq') return Math.abs(band?.range_db || 0);
  if (stage.fx === 'paw:room') {
    const spec = controlsOf(stage.fx);
    return spec.max_cut_db ? valueOf(spec.max_cut_db, stage.params) : 0;
  }
  const spec = controlsOf(stage.fx);
  const name = spec.range_db ? 'range_db' : spec.duck_db ? 'duck_db' : null;
  return name ? valueOf(spec[name], stage.params) : 0;
};

/** The frequencies a band of a tool works on, or null for all of them. */
export function rangeOf(stage, band) {
  // Make room works between two frequencies of its own.
  if (stage.fx === 'paw:room') {
    const spec = controlsOf(stage.fx);
    return spec.lo_hz && spec.hi_hz ? [valueOf(spec.lo_hz, stage.params), valueOf(spec.hi_hz, stage.params)] : null;
  }
  if (!band) return null;
  if (stage.fx === 'paw:multiband') {
    const bands = stage.params?.bands || [];
    const at = bands.findIndex((b) => b.id === band.id);
    const spec = controlsOf(stage.fx);
    const edges = [20, ...bands.slice(1).map((_, i) => valueOf(spec['split' + (i + 1) + '_hz'], stage.params)), 20000];
    return [edges[at], edges[at + 1]];
  }
  const hz = band.hz ?? 1000;
  const q = band.q ?? 0.707;
  const half = 2 ** (1 / Math.max(0.2, q) / 2);
  return [Math.max(20, hz / half), Math.min(20000, hz * half)];
}

/** Every connection in the song: { id, from, to, tool, band, stage, amount, tap, weight, range }. */
export function connections() {
  const out = [];
  for (const to of channels()) {
    for (const stage of chainOf(to)) {
      if (!String(stage.fx).startsWith('paw:')) continue;
      const add = (key, band) => {
        for (const source of sourcesOf(key)) {
          const from = sourceTarget(source);
          out.push({
            id: from + '>' + to + '>' + stage.id + (band ? '.' + band.id : ''), from, to, tool: stage.id, band: band?.id || null, stage,
            amount: amountOf(stage, band), tap: source.tap || 'post', weight: source.gain_db || 0, range: rangeOf(stage, band), shared: sourcesOf(key).length > 1,
          });
        }
      };
      add(stage.key, null);
      for (const group of Object.values(stage.params || {})) {
        if (!Array.isArray(group)) continue;
        for (const item of group) if (item?.key) add(item.key, item);
      }
    }
  }
  return out;
}

export const connectionsOf = (target) => connections().filter((link) => link.from === target || link.to === target);
export const stageFor = (link) => stageOf(link.to, link.tool);

// What a track already pushes, directly or through others. A connection that listens before the
// tools closes no circle.
export function reaches(from, to, links) {
  const seen = new Set();
  const walk = (at) => {
    if (at === to) return true;
    if (seen.has(at)) return false;
    seen.add(at);
    return links.some((link) => link.from === at && link.tap !== 'pre' && walk(link.to));
  };
  return walk(from);
}

/** How far down the line a channel sits: 0 for a source that nothing lowers. */
export function depths(links) {
  const memo = new Map();
  const depth = (node, path) => {
    if (memo.has(node)) return memo.get(node);
    if (path.has(node)) return 0;
    path.add(node);
    const value = links.filter((link) => link.to === node).reduce((most, link) => Math.max(most, depth(link.from, path) + 1), 0);
    path.delete(node);
    memo.set(node, value);
    return value;
  };
  for (const link of links) { depth(link.from, new Set()); depth(link.to, new Set()); }
  return memo;
}

/** The longest lines of who lowers whom, for the strip above the picture. */
export function chains(links) {
  const out = [];
  const sources = [...new Set(links.map((l) => l.from))].filter((node) => !links.some((l) => l.to === node));
  const walk = (node, path) => {
    const next = [...new Set(links.filter((l) => l.from === node).map((l) => l.to))].filter((n) => !path.includes(n));
    if (!next.length) { if (path.length > 2) out.push(path); return; }
    for (const n of next) walk(n, [...path, n]);
  };
  for (const source of sources) walk(source, [source]);
  return out.sort((a, b) => b.length - a.length);
}
