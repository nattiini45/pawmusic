// The parts every effect panel is made of: the controls it holds while a hand moves them, the picture
// with its points, and the two or three main controls under it.
import { h, state } from '/state.js';
import { live } from '/live.js';
import { paint } from './meters.js';
import { sizeOf, slide as move } from '/frame.js';
import { fader, seg, menu, sw } from './controls.js';
import { icon } from './icons.js';
import { formatFor, valueOf, word, toNumber, round } from './format.js';
import { setParams, liveSet, edit, toolTitle, channelName } from './store.js';
import { genericSection } from './generic.js';
import { autoLevel } from './auto-level.js';
import { keyPicker } from './keys.js';
import { renderReady } from './fx-render.js';
import { clamp } from './fx-math.js';

export const bpm = () => Number(state.song?.song?.bpm) || 120;
export const songTime = () => Math.max(0, live.time() || 0);

/** The stage's settings as they are being moved: heard at once, saved when the hand lets go. */
export function draft(ctx) {
  const { target, stage, def } = ctx;
  const spec = Object.fromEntries(def.controls.map((c) => [c.name, c]));
  const params = { ...(stage.params || {}) };
  const watchers = new Set();
  const d = {
    spec,
    params,
    name: channelName(target) + ' › ' + toolTitle(target, stage),
    get: (n) => valueOf(spec[n], params),
    stage: () => ({ ...stage, params: { ...params } }),
    set(n, v) {
      params[n] = v;
      liveSet(target, stage.id, n, toNumber(spec[n], v));
      for (const watcher of watchers) watcher();
    },
    commit: (changes) => void setParams(target, stage.id, changes),
    watch: (fn) => watchers.add(fn),
    /** `value` held to the control's own limits and steps. */
    fit(n, value) {
      const c = spec[n];
      const step = c.scale === 'log' && c.step >= 1 && value < 100 ? 0.1 : c.step;
      return clamp(round(value, step), c.min, c.max);
    },
  };
  return d;
}

/** A choice as a row of keys, or a menu when there are too many to sit side by side. */
export function choice(ctx, d, name, { words = {}, menuAt = 6, label = d.spec[name].label } = {}) {
  const spec = d.spec[name];
  const value = d.get(name);
  const say = (v) => words[v] || word(v);
  const full = d.name + ' › ' + label;
  if (spec.values.length < menuAt) return seg(full, spec.values.map((v) => [v, say(v)]), value, { cls: 'small fx-choice', locked: ctx.locked, pick: (v) => d.commit({ [name]: v }) });
  return menu(full + ': ' + say(value), [h('span', { text: say(value) }), icon('chev')], spec.values.map((v) => [v, say(v)]), (v) => d.commit({ [name]: v }), { cls: 'types fx-choice', locked: ctx.locked });
}

export function follow(ctx, d) {
  return h('label', { class: 'sw-label', title: d.spec.sync.help }, h('span', { text: 'In time' }),
    sw(d.name + ' › ' + d.spec.sync.label, d.get('sync'), { locked: ctx.locked, change: (v) => d.commit({ sync: v }) }));
}

/** The row above a picture: what kind, what goes with it, and the automatic level. */
export function topRow(ctx, d, left) {
  return h('div', { class: 'fx-top' }, h('div', { class: 'fx-kinds' }, left), autoLevel({ target: ctx.target, stage: ctx.stage, locked: ctx.locked, label: d.name }));
}

/** The main controls as faders with their value. A control may bring its own name or picker. */
export function mains(ctx, d, list) {
  return h('div', { class: 'quick-row fx-mains', style: '--n:' + list.length }, list.map((item) => {
    const { name, label = d.spec[name].label, format = formatFor(d.spec[name]), pick } = typeof item === 'string' ? { name: item } : item;
    const spec = d.spec[name];
    if (pick) return h('div', { class: 'dyn-ctl' }, h('span', { class: 'ctl-label', title: spec.help, text: label }), pick);
    const out = h('b', { text: format(d.get(name)) });
    const slider = fader(spec, d.get(name), {
      label: d.name + ' › ' + spec.label, locked: ctx.locked, format,
      live: (v) => { out.textContent = format(v); d.set(name, v); },
      commit: (v) => d.commit({ [name]: v }),
    });
    // A point dragged in the picture moves its fader along.
    d.watch(() => {
      if (slider.contains(document.activeElement)) return;
      out.textContent = format(d.get(name));
      slider.setValue(d.get(name));
    });
    return h('div', { class: 'dyn-ctl' }, h('span', { class: 'ctl-label', title: spec.help, text: label }), out, slider);
  }));
}

/** Whom the tool listens to, where it can listen, and every other control under All controls. */
export function rest(ctx, d, { listens = false } = {}) {
  const { target, stage, def, locked, all } = ctx;
  const key = def.key && (listens || stage.key || all)
    ? keyPicker({ target, stage, locked, label: d.name + ' › Listens to', current: stage.key, set: (k) => void edit([{ op: 'set', target, tool: stage.id, key: k }]) }) : null;
  const rows = all ? genericSection({ ...ctx, all: true }).find((node) => node.classList?.contains('all-block')) : null;
  return [key, rows];
}

const NEAR = 14;

// What pictures were last worked out from. A save draws the Channel again, often more than once, and
// an unrelated change must not run the sound engine for a picture that cannot have changed.
const worked = new Map();
function once(of, make) {
  let found = worked.get(of);
  if (found === undefined) {
    found = make();
    if (!found) return found;
    worked.set(of, found);
    if (worked.size > 24) worked.delete(worked.keys().next().value);
  }
  return found;
}

/**
 * A picture with points on it.
 *   data()  works out what to draw; asked again only when key() changes.
 *   draw(g, { w, h, colour, data })
 *   handles: { id, label, tone, at(data) -> [u, v] with v upwards, move(du, dv, from) -> changes, text() }
 *   playhead() -> where the song is, 0 to 1, or null; tick() runs while the song plays.
 */
export function picture(ctx, d, { label, tall = false, cls = '', handles = [], data, key = () => '', draw, playhead, tick, caption, marks = [] }) {
  const { locked, stage } = ctx;
  const canvas = h('canvas', { class: 'graph-canvas', 'aria-hidden': 'true' });
  const spoken = h('p', { class: 'vh', 'aria-live': 'polite' });
  const line = playhead ? h('i', { class: 'fx-playhead', 'aria-hidden': 'true', hidden: true }) : null;
  const readout = h('div', { class: 'readout', 'aria-hidden': 'true' });
  const points = handles.map((handle) => h('button', {
    type: 'button', class: 'pt' + (handle.small ? ' small' : ''), style: '--pt:var(--pm-tone-' + (handle.tone || 1) + ')', 'data-handle': handle.id,
    'aria-roledescription': 'picture point', 'aria-disabled': locked ? 'true' : null, 'data-tool-control': true,
  }));
  const graph = h('div', {
    class: 'graph stage fx-stage' + (cls ? ' ' + cls : '') + (tall ? ' tall' : '') + (stage.bypass ? ' bypass' : '') + (locked ? ' locked' : ''), role: 'group', 'aria-label': d.name + ' › ' + label,
  }, canvas, marks, line, points, readout, spoken);
  const node = h('figure', { class: 'fx-figure' }, graph, caption ? h('figcaption', { class: 'hintline' }, caption) : null);

  let held = null;
  let drawnAs = '';
  let spot = [];
  let values = null;
  // Working a picture out runs the sound engine on the page, beside the sound thread.
  let restUntil = 0;
  let waiting = 0;
  const theme = () => (document.documentElement.getAttribute('data-theme') || '') + (document.documentElement.getAttribute('data-accent') || '');
  const paintNow = () => {
    const { width: w, height: hh } = sizeOf(canvas);
    if (!w || !hh) return;
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    const stamp = JSON.stringify([d.params, key(), w, hh, ratio, theme()]);
    if (stamp === drawnAs) return;
    // While something is being moved the points follow at once, and the picture takes at most a fifth of the time.
    const began = performance.now();
    if (began < restUntil) {
      place(w, hh);
      if (!waiting) waiting = setTimeout(() => { waiting = 0; refresh(); }, restUntil - began);
      return;
    }
    const next = data ? once(JSON.stringify([stage.fx, label, d.params, key(), stage.ranges, stage.mix, stage.scope, stage.file, stage.notes]), data) : null;
    if (data && !next) return;
    values = next;
    drawnAs = stamp;
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(hh * ratio)) {
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(hh * ratio);
    }
    const g = canvas.getContext('2d');
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, w, hh);
    const style = getComputedStyle(graph);
    const colour = (name) => style.getPropertyValue(name).trim();
    g.font = '500 10.5px ' + style.fontFamily;
    g.save();
    if (stage.bypass) g.globalAlpha = 0.45;
    draw(g, { w, h: hh, colour, data: values });
    g.restore();
    restUntil = performance.now() + 4 * (performance.now() - began);
    place(w, hh);
  };
  function place(w, hh) {
    spot = handles.map((handle, i) => {
      const [u, v] = handle.at(values);
      const x = clamp(u * w, NEAR, w - NEAR);
      const y = clamp((1 - v) * hh, NEAR, hh - NEAR);
      points[i].style.left = x + 'px';
      points[i].style.top = y + 'px';
      points[i].setAttribute('aria-label', d.name + ' › ' + handle.label + ', ' + handle.text() + (locked ? ', locked' : ''));
      return { x, y };
    });
    if (held) show(held.index);
  }
  // One drawing for a frame's worth of pointer moves.
  let due = false;
  const refresh = () => {
    if (due) return;
    due = true;
    requestAnimationFrame(() => { due = false; if (graph.isConnected) paintNow(); });
  };
  d.watch(refresh);

  function show(index) {
    const at = spot[index];
    if (!at) return;
    readout.textContent = handles[index].text();
    readout.style.setProperty('--pt', 'var(--pm-tone-' + (handles[index].tone || 1) + ')');
    const { width: w } = sizeOf(canvas);
    const half = readout.offsetWidth / 2;
    readout.style.left = clamp(at.x, half + 6, Math.max(half + 6, w - half - 6)) + 'px';
    readout.style.top = (at.y > 52 ? at.y - 42 : at.y + 20) + 'px';
  }

  const grab = (index) => {
    return { index, from: { ...Object.fromEntries(Object.keys(d.spec).map((n) => [n, d.get(n)])), at: handles[index].at(values) }, was: { ...d.params }, changed: {} };
  };
  const apply = (du, dv) => {
    const changes = handles[held.index].move(du, dv, held.from);
    for (const [n, v] of Object.entries(changes)) {
      if (v === d.get(n)) continue;
      held.changed[n] = v;
      d.set(n, v);
    }
    refresh();
    requestAnimationFrame(() => { if (held) show(held.index); });
  };
  const release = () => {
    if (!held) return;
    const { changed, was } = held;
    held = null;
    readout.textContent = '';
    graph.classList.remove('dragging');
    const real = Object.fromEntries(Object.entries(changed).filter(([n, v]) => v !== valueOf(d.spec[n], was)));
    if (Object.keys(real).length) {
      spoken.textContent = Object.entries(real).map(([n, v]) => d.spec[n].label + ' ' + (d.spec[n].scale === 'choice' ? v : formatFor(d.spec[n])(v))).join(', ');
      d.commit(real);
    }
  };

  let start = null;
  graph.addEventListener('pointerdown', (event) => {
    if (locked || !handles.length) return;
    let index = points.indexOf(event.target.closest('[data-handle]'));
    // A finger moves the nearest point from anywhere in the picture.
    if (index < 0 && event.pointerType === 'touch') {
      const box = canvas.getBoundingClientRect();
      const far = spot.map((p) => Math.hypot(p.x - (event.clientX - box.x), p.y - (event.clientY - box.y)));
      index = far.indexOf(Math.min(...far));
    }
    if (index < 0) return;
    event.preventDefault();
    graph.setPointerCapture?.(event.pointerId);
    held = grab(index);
    start = { x: event.clientX, y: event.clientY, id: event.pointerId };
    points[index].focus({ preventScroll: true, focusVisible: false });
    graph.classList.add('dragging');
    show(index);
  });
  graph.addEventListener('pointermove', (event) => {
    if (!held || !start || event.pointerId !== start.id) return;
    const { width: w, height: hh } = sizeOf(canvas);
    const fine = event.shiftKey ? 0.25 : 1;
    apply(((event.clientX - start.x) / w) * fine, (-(event.clientY - start.y) / hh) * fine);
  });
  const up = (event) => { if (start && event.pointerId === start.id) { start = null; release(); } };
  graph.addEventListener('pointerup', up);
  graph.addEventListener('pointercancel', up);
  // Held keys move as long as they are down; the release saves once.
  let keyed = [0, 0];
  graph.addEventListener('keydown', (event) => {
    const index = points.indexOf(event.target.closest('[data-handle]'));
    const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key];
    if (index < 0 || !by || locked) return;
    event.preventDefault();
    if (!held) { held = grab(index); keyed = [0, 0]; }
    const size = event.shiftKey ? 0.005 : 0.03;
    keyed = [keyed[0] + by[0] * size, keyed[1] + by[1] * size];
    apply(...keyed);
    spoken.textContent = handles[index].text();
  });
  graph.addEventListener('keyup', release);
  graph.addEventListener('focusout', () => { if (!start) release(); });

  let playing = false;
  const frame = () => {
    paintNow();
    if (state.playing) tick?.();
    else if (playing) tick?.();
    playing = Boolean(state.playing);
    if (line) {
      const u = stage.bypass || (!state.playing && songTime() === 0) ? null : playhead();
      line.hidden = u === null;
      if (u !== null) move(line, u * sizeOf(canvas).width, 0);
    }
  };
  renderReady().then((ready) => {
    if (ready && graph.isConnected) paintNow();
    else if (!ready) node.append(h('p', { class: 'hintline', role: 'status', text: 'The picture needs the sound engine, which could not be loaded. The controls still work.' }));
  });
  if (typeof ResizeObserver === 'function') new ResizeObserver(refresh).observe(graph);
  renderReady().then(() => paint(graph, frame));
  // For what arrives after the picture was drawn, like a recording it needs.
  node.again = () => { drawnAs = ''; refresh(); };
  return node;
}

/** Vertical lines with their names along the bottom. */
export function grid(g, { h: hh, colour }, ticks) {
  g.lineWidth = 1;
  g.strokeStyle = colour('--ch-grid');
  g.fillStyle = colour('--ch-axis');
  g.textAlign = 'center';
  for (const [x, text] of ticks) {
    g.beginPath(); g.moveTo(Math.round(x) + 0.5, 0); g.lineTo(Math.round(x) + 0.5, hh - 16); g.stroke();
    if (text) g.fillText(text, x, hh - 5);
  }
}

/** The bright line the pictures share. */
export function glow(g, colour, path, tint) {
  g.save();
  g.beginPath();
  path();
  g.lineJoin = 'round';
  g.strokeStyle = colour('--ch-glow');
  const alpha = g.globalAlpha;
  for (const [width, share] of [[11, 0.08], [6, 0.14]]) { g.lineWidth = width; g.globalAlpha = alpha * share; g.stroke(); }
  g.globalAlpha = alpha;
  g.strokeStyle = tint || colour('--ch-curve');
  g.lineWidth = 2.25;
  g.stroke();
  g.restore();
}
