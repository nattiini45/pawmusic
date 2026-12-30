// The EQ: the curve with its points, the bands, and the controls of the selected band.
import { h } from '/state.js';
import { eqCurve, curveReady } from './curve.js';
import { fader, seg, menu, sw, iconButton, row } from './controls.js';
import { icon } from './icons.js';
import { fHz, fDb, signed, word, valueOf, round, MINUS } from './format.js';
import { metersOf, paint, spectra } from './meters.js';
import { sizeOf, setAttr, setNumber } from '/frame.js';
import { setItem, setParams, liveSet, toolTitle, channelName, automationOf } from './store.js';
import { autoLevel } from './auto-level.js';
import { keyPicker } from './keys.js';

export const BAND_TONES = [3, 1, 4, 2, 5, 6, 7, 8];
const LO = 20;
const HI = 20000;
const GAIN = new Set(['bell', 'prop_bell', 'low_shelf', 'high_shelf', 'tilt', 'band_shelf', 'low_pair', 'high_pair']);
const SLOPED = new Set(['highpass', 'lowpass', 'low_pair', 'high_pair']);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const tone = (i) => 'var(--pm-tone-' + BAND_TONES[i % 8] + ')';

export function eqSection({ target, stage, def, locked, ui, phone, redraw, all }) {
  const group = def.groups.find((g) => g.name === 'bands');
  const spec = Object.fromEntries(group.controls.map((c) => [c.name, c]));
  const top = Object.fromEntries(def.controls.map((c) => [c.name, c]));
  const name = channelName(target) + ' › ' + toolTitle(target, stage);
  // The bands as the song has them; a drag changes these copies, and the save sends what changed.
  const bands = (stage.params?.bands || []).map((band) => ({ ...band }));
  const amount = () => valueOf(top.amount_pct, stage.params) / 100;
  const get = (band, key) => valueOf(spec[key], band);
  const key = target + '/' + stage.id;
  if (!bands.some((band) => band.id === ui.band[key])) ui.band[key] = bands[0]?.id;
  const selected = () => bands.find((band) => band.id === ui.band[key]) || bands[0];
  const pointName = (i) => name + ' › Band ' + (i + 1);

  const commit = (id, fields) => setItem(target, stage.id, 'bands', { id, ...fields });
  const live = (id, field, value) => liveSet(target, stage.id, 'bands.' + id + '.' + field, typeof value === 'string' ? spec[field].values.indexOf(value) : Number(value));

  function addBand(hz, db = 0, type = 'bell') {
    if (locked || bands.length >= group.max) return;
    let n = 1;
    while (bands.some((band) => band.id === 'b' + n)) n += 1;
    const item = { id: 'b' + n, type, hz: Math.round(clamp(hz, spec.hz.min, spec.hz.max)), db: round(clamp(db, -24, 24), 0.1), q: type === 'bell' ? 1 : 0.71 };
    ui.band[key] = item.id;
    void commit(item.id, item);
  }
  const removeBand = (id) => { if (!locked) void commit(id, { remove: true }); };

  // ---- the graph -----------------------------------------------------------

  const canvas = h('canvas', { class: 'graph-canvas', 'aria-hidden': 'true' });
  const readout = h('div', { class: 'readout', 'aria-hidden': 'true' });
  const spoken = h('p', { class: 'vh', 'aria-live': 'polite' });
  const points = bands.map((band, i) => h('button', {
    type: 'button', class: 'pt' + (band.id === selected()?.id ? ' sel' : '') + (get(band, 'on') ? '' : ' off'),
    style: '--pt:' + tone(i), 'data-pt': band.id, 'aria-roledescription': 'EQ point', 'aria-disabled': locked ? 'true' : null, 'data-tool-control': true,
  }, h('span', { text: String(i + 1) })));
  const graph = h('div', {
    class: 'graph stage' + (stage.bypass ? ' bypass' : '') + (locked ? ' locked' : ''), role: 'group',
    'aria-label': name + ' › Curve. Arrow keys move the focused point, page up and down change its width.',
  }, canvas, points, readout, spoken);
  const wrap = h('div', { class: 'graph-wrap' }, graph, autoLevel({ target, stage, locked, label: name, cls: 'on-graph' }));

  let range = 12;
  const freqs = [];
  const stageFor = (list, moves) => ({ fx: stage.fx, id: stage.id, params: { ...(stage.params || {}), bands: list }, ...(moves ? { moves } : {}) });
  const shapes = new Map();
  let shapesKey = '';
  const colour = (nameOfVar) => getComputedStyle(graph).getPropertyValue(nameOfVar).trim();

  const geometry = () => {
    const { width: w, height: hh } = sizeOf(canvas);
    const pad = { t: 14, b: 20 };
    const ph = hh - pad.t - pad.b;
    return {
      w, h: hh, ph, pad,
      x: (f) => (Math.log(f / LO) / Math.log(HI / LO)) * w,
      f: (x) => LO * (HI / LO) ** clamp(x / w, 0, 1),
      y: (db) => pad.t + ph / 2 - (db / range) * (ph / 2),
      db: (y) => clamp(((pad.t + ph / 2 - y) / (ph / 2)) * range, -30, 30),
    };
  };

  const pointDb = (band) => (GAIN.has(get(band, 'type')) ? get(band, 'db') * amount() : 0);

  // Band shapes and curves are slow to draw again 30 times a second, so each is drawn once to a canvas
  // of its own and copied until what it shows changes.
  const layers = {};
  function layer(g, name, key, ratio, render) {
    const kept = layers[name] || (layers[name] = { canvas: h('canvas'), key: null });
    const full = key + '|' + canvas.width + 'x' + canvas.height;
    if (kept.key !== full) {
      kept.key = full;
      kept.canvas.width = canvas.width;
      kept.canvas.height = canvas.height;
      const c = kept.canvas.getContext('2d');
      c.setTransform(ratio, 0, 0, ratio, 0, 0);
      render(c);
    }
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(kept.canvas, 0, 0);
    g.restore();
  }

  function draw() {
    const { width: w, height: hh } = sizeOf(canvas);
    if (!w || !hh) return;
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(hh * ratio)) {
      canvas.width = Math.round(w * ratio);
      canvas.height = Math.round(hh * ratio);
    }
    const g = canvas.getContext('2d');
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, w, hh);
    const peak = bands.reduce((most, band) => Math.max(most, Math.abs(pointDb(band)), get(band, 'moves') ? Math.abs((get(band, 'db') + get(band, 'range_db')) * amount()) : 0), 0);
    range = peak > 22 ? 30 : peak > 11 ? 24 : 12;
    const m = geometry();
    const count = Math.max(120, Math.round(w / 2));
    if (freqs.length !== count + 1) {
      freqs.length = 0;
      for (let i = 0; i <= count; i += 1) freqs.push(LO * (HI / LO) ** (i / count));
    }
    const grid = colour('--ch-grid');
    g.lineWidth = 1;
    g.strokeStyle = grid;
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
      g.beginPath(); g.moveTo(Math.round(m.x(f)) + 0.5, 0); g.lineTo(Math.round(m.x(f)) + 0.5, hh - 18); g.stroke();
    }
    for (let d = -range / 2; d <= range / 2; d += range / 2) {
      g.strokeStyle = d === 0 ? colour('--ch-zero') : grid;
      g.beginPath(); g.moveTo(0, Math.round(m.y(d)) + 0.5); g.lineTo(w, Math.round(m.y(d)) + 0.5); g.stroke();
    }

    // The spectrum, after the tools as a filled shape and before them as a line.
    const heard = spectra(target, freqs);
    const sy = (v) => hh - 18 - clamp((v + 80) / 68, 0, 1) * m.ph * 0.92;
    const tint = colour('--pm-tone-1') || '#f0a03c';
    if (heard.after) {
      g.beginPath(); g.moveTo(0, hh);
      heard.after.forEach((v, i) => g.lineTo(m.x(freqs[i]), sy(v)));
      g.lineTo(w, hh); g.closePath();
      g.globalAlpha = 0.24; g.fillStyle = tint; g.fill();
      g.globalAlpha = 0.6; g.strokeStyle = tint; g.stroke(); g.globalAlpha = 1;
    }
    if (heard.before) {
      g.beginPath();
      heard.before.forEach((v, i) => (i ? g.lineTo(m.x(freqs[i]), sy(v)) : g.moveTo(m.x(freqs[i]), sy(v))));
      g.strokeStyle = colour('--ch-before'); g.stroke();
    }

    const stamp = JSON.stringify([bands, stage.params?.amount_pct, stage.params?.phase, stage.params?.resolution, count]);
    if (stamp !== shapesKey) {
      shapesKey = stamp;
      shapes.clear();
    }
    const column = (data, c) => freqs.map((f, i) => data[4 * i + c]);
    const trace = (c, values, from = 0) => values.forEach((v, i) => {
      const x = m.x(freqs[i]);
      const y = m.y(Math.max(-range * 1.3, v));
      if (i || from) c.lineTo(x, y); else c.moveTo(x, y);
    });
    const alone = (band, moved) => {
      const id = band.id + '|' + moved;
      if (!shapes.has(id)) {
        const data = eqCurve(stageFor([{ ...band, on: true }], moved ? [moved] : null), freqs);
        shapes.set(id, data ? column(data, 2) : null);
      }
      return shapes.get(id);
    };
    const look = [shapesKey, range, stage.bypass ? 1 : 0, colour('--ch-curve'), colour('--pm-tone-1')].join('|');
    const moving = (band) => get(band, 'moves') && !stage.bypass;
    layer(g, 'bands', look + '|' + selected()?.id, ratio, (c) => bands.forEach((band, i) => {
      if (!get(band, 'on')) return;
      const base = alone(band, 0);
      if (!base) return;
      const col = colour('--pm-tone-' + BAND_TONES[i % 8]);
      c.beginPath(); c.moveTo(0, m.y(0)); trace(c, base, 1); c.lineTo(w, m.y(0)); c.closePath();
      c.globalAlpha = band.id === selected()?.id ? 0.24 : 0.1; c.fillStyle = col; c.fill(); c.globalAlpha = 1;
      if (!moving(band)) return;
      const full = alone(band, get(band, 'range_db'));
      if (!full) return;
      c.beginPath(); trace(c, base);
      for (let n = full.length - 1; n >= 0; n -= 1) c.lineTo(m.x(freqs[n]), m.y(Math.max(-range * 1.3, full[n])));
      c.closePath(); c.globalAlpha = 0.2; c.fillStyle = col; c.fill(); c.globalAlpha = 1;
      c.beginPath(); trace(c, full); c.setLineDash([3, 4]); c.strokeStyle = col; c.lineWidth = 1.25; c.stroke(); c.setLineDash([]);
      const x = m.x(get(band, 'hz'));
      const y0 = m.y(get(band, 'db') * amount());
      const y1 = m.y((get(band, 'db') + get(band, 'range_db')) * amount());
      c.strokeStyle = col; c.lineWidth = 2; c.beginPath(); c.moveTo(x, y0); c.lineTo(x, y1); c.moveTo(x - 6, y1); c.lineTo(x + 6, y1); c.stroke();
    }));

    // A moving band is drawn where it is to the nearest screen pixel, so a smaller move redraws nothing.
    const step = range / (m.ph / 2) / ratio;
    const meters = metersOf(target, stage.id);
    const moves = meters ? bands.map((_, i) => Math.round((meters['move_' + (i + 1)] || 0) / step) * step) : null;
    bands.forEach((band, i) => {
      if (!get(band, 'on') || !moving(band)) return;
      g.fillStyle = colour('--pm-tone-' + BAND_TONES[i % 8]);
      g.beginPath(); g.arc(m.x(get(band, 'hz')), m.y((get(band, 'db') + (moves ? moves[i] : 0)) * amount()), 4, 0, 7); g.fill();
    });

    layer(g, 'curve', look + '|' + (moves ? moves.map((v) => v.toFixed(3)).join() : ''), ratio, (c) => {
      const data = eqCurve(stageFor(bands, moves), freqs);
      if (data) {
        const main = column(data, 2);
        const side = column(data, 3);
        if (side.some((v, i) => Math.abs(v - main[i]) > 0.05)) {
          c.beginPath(); trace(c, side); c.setLineDash([6, 4]); c.strokeStyle = colour('--ch-axis'); c.lineWidth = 1.5; c.stroke(); c.setLineDash([]);
        }
        c.beginPath(); trace(c, main); c.lineJoin = 'round';
        if (stage.bypass) c.setLineDash([5, 5]);
        else {
          // The glow as wide faint strokes: a canvas shadow is blurred again on every redraw.
          c.strokeStyle = colour('--ch-glow');
          for (const [width, alpha] of [[15, 0.07], [9, 0.1], [5, 0.16]]) { c.lineWidth = width; c.globalAlpha = alpha; c.stroke(); }
          c.globalAlpha = 1;
        }
        c.strokeStyle = stage.bypass ? colour('--ch-axis') : colour('--ch-curve'); c.lineWidth = 2.25; c.stroke();
        c.setLineDash([]);
      }
      c.fillStyle = colour('--ch-axis');
      c.font = '500 11px ' + getComputedStyle(document.body).fontFamily;
      c.textAlign = 'center';
      for (const [f, text] of [[50, '50'], [100, '100'], [200, '200'], [500, '500'], [1000, '1k'], [2000, '2k'], [5000, '5k'], [10000, '10k']]) c.fillText(text, m.x(f), hh - 5);
      c.textAlign = 'left';
      c.fillText('+' + range / 2 + ' dB', 8, m.y(range / 2) - 4);
      c.fillText(MINUS + range / 2, 8, m.y(-range / 2) - 4);
    });
    place(meters);
  }

  // The automatic level's chip keeps its corner unless a point is there: it then slides left of it, or down a
  // line, so that neither covers the other.
  function placeChip(m) {
    const chip = wrap.querySelector('.autolv');
    const wide = chip?.offsetWidth;
    const tall = chip?.offsetHeight;
    if (!wide) return;
    const spots = bands.map((band) => ({ x: m.x(get(band, 'hz')), y: clamp(m.y(pointDb(band)), 16, m.h - 16) }));
    const free = (right, top) => right - wide >= 6 && !spots.some((s) => s.x > right - wide - 18 && s.x < right + 18 && s.y > top - 18 && s.y < top + tall + 18);
    const edges = [m.w - 10, ...spots.map((s) => s.x - 18).filter((edge) => edge < m.w - 10).sort((a, b) => b - a)];
    let at = null;
    for (const top of [8, 8 + tall + 24]) {
      const right = edges.find((edge) => free(edge, top));
      if (right !== undefined) { at = { right, top }; break; }
    }
    chip.style.right = at ? m.w - at.right + 'px' : '';
    chip.style.top = at ? at.top + 'px' : '';
  }

  // The points and the readout are built when a band or the size changes, never for a new frame:
  // a readout rebuilt 30 times a second is layout work and its switches can't be clicked.
  let placed = '';
  let running = null;
  function place(meters) {
    const m = geometry();
    const now = selected();
    const line = () => {
      const moved = meters ? meters['move_' + (bands.indexOf(now) + 1)] || 0 : 0;
      return (GAIN.has(get(now, 'type')) ? fDb(get(now, 'db')) : get(now, 'slope') + ' dB/oct') + (get(now, 'moves') && meters ? ', now ' + signed(get(now, 'db') + moved) : '');
    };
    const stamp = JSON.stringify([bands, now?.id, m.w, m.h, range, Boolean(meters), graph.classList.contains('dragging')]);
    if (stamp === placed) {
      if (running) setNumber(running, line());
      return;
    }
    placed = stamp;
    placeChip(m);
    bands.forEach((band, i) => {
      const point = points[i];
      if (!point) return;
      const x = m.x(get(band, 'hz'));
      const y = clamp(m.y(pointDb(band)), 16, m.h - 16);
      point.style.left = x + 'px';
      point.style.top = y + 'px';
      const type = get(band, 'type');
      setAttr(point, 'aria-label', 'Band ' + (i + 1) + ', ' + word(type) + ', ' + fHz(get(band, 'hz'))
        + (GAIN.has(type) ? ', ' + fDb(get(band, 'db')) : ', ' + get(band, 'slope') + ' dB per octave')
        + (get(band, 'moves') ? ', moves with level by up to ' + fDb(get(band, 'range_db')) : '') + ', Q ' + get(band, 'q').toFixed(2) + (locked ? ', locked' : ''));
      if (band.id !== selected()?.id) return;
      running = h('span', { text: line() });
      readout.replaceChildren(h('b', { text: fHz(get(band, 'hz')) }), running, h('span', { text: 'Q ' + get(band, 'q').toFixed(2) }));
      readout.style.setProperty('--pt', tone(i));
      const half = readout.offsetWidth / 2;
      const left = clamp(x, half + 6, Math.max(half + 6, m.w - half - 6));
      const tall = readout.offsetHeight || 28;
      const others = bands.filter((o) => o.id !== band.id).map((o) => ({ x: m.x(get(o, 'hz')), y: clamp(m.y(pointDb(o)), 16, m.h - 16) }));
      // The automatic level's switch lies over the graph too; the readout never covers it.
      const chip = wrap.querySelector('.autolv')?.getBoundingClientRect();
      const frame = graph.getBoundingClientRect();
      const covers = (at) => Boolean(chip?.width) && left + half > chip.left - frame.left - 4 && left - half < chip.right - frame.left + 4
        && at + tall > chip.top - frame.top - 4 && at < chip.bottom - frame.top + 4;
      const inside = (at) => at >= 2 && at + tall <= m.h - 2 && !covers(at);
      const clear = (at) => inside(at) && !others.some((o) => o.x > left - half - 18 && o.x < left + half + 18 && o.y > at - 18 && o.y < at + tall + 18);
      const tops = [y + 22, y - 48, y + 48, y - 74];
      const near = y - 56 > 2 ? y - 48 : y + 24;
      const wanted = graph.classList.contains('dragging') ? Math.max(2, y - 56) : tops.find(clear) ?? near;
      readout.style.left = left + 'px';
      readout.style.top = (covers(wanted) ? [y + 22, y + 48, chip.bottom - frame.top + 6].find(inside) ?? wanted : wanted) + 'px';
    });
  }

  // ---- pointer and keys -----------------------------------------------------

  const touches = new Map();
  let drag = null;
  let pinch = null;
  const move = (band, hz, db, q) => {
    band.hz = Math.round(clamp(hz, spec.hz.min, spec.hz.max));
    live(band.id, 'hz', band.hz);
    if (GAIN.has(get(band, 'type'))) {
      band.db = round(clamp(db, spec.db.min, spec.db.max), 0.1);
      live(band.id, 'db', band.db);
    }
    if (q !== undefined) {
      band.q = round(clamp(q, spec.q.min, spec.q.max), 0.01);
      live(band.id, 'q', band.q);
    }
    draw();
  };
  const changes = (band, before) => Object.fromEntries(['hz', 'db', 'q'].filter((f) => get(band, f) !== before[f]).map((f) => [f, get(band, f)]));
  const snapshot = (band) => ({ hz: get(band, 'hz'), db: get(band, 'db'), q: get(band, 'q') });
  const select = (id) => {
    if (ui.band[key] === id) return false;
    ui.band[key] = id;
    points.forEach((point) => point.classList.toggle('sel', point.dataset.pt === id));
    return true;
  };

  // A tap's click comes after the finger has left. A graph replaced before then makes it a press outside the
  // sheet, which closes it.
  const afterTap = (fn) => {
    let done = false;
    const run = () => { if (!done) { done = true; fn(); } };
    graph.addEventListener('click', () => setTimeout(run, 0), { once: true });
    setTimeout(run, 400);
  };

  graph.addEventListener('pointerdown', (event) => {
    const point = event.target.closest('[data-pt]');
    touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (locked) { if (point) { select(point.dataset.pt); afterTap(redraw); } return; }
    if (touches.size === 2 && drag) {
      const [a, b] = [...touches.values()];
      pinch = { d: Math.abs(a.x - b.x) + 20, q: get(drag.band, 'q') };
      return;
    }
    // A finger moves the selected point from anywhere; a mouse takes the point it presses.
    if (!point && event.pointerType !== 'touch') return;
    const band = bands.find((b) => b.id === (point ? point.dataset.pt : selected()?.id));
    if (!band) return;
    event.preventDefault();
    const changed = select(band.id);
    graph.setPointerCapture?.(event.pointerId);
    drag = { band, x: event.clientX, y: event.clientY, start: snapshot(band), changed };
    point?.focus({ preventScroll: true, focusVisible: false });
    graph.classList.add('dragging');
    draw();
  });
  graph.addEventListener('pointermove', (event) => {
    if (!touches.has(event.pointerId) || !drag) return;
    touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pinch && touches.size >= 2) {
      const [a, b] = [...touches.values()];
      move(drag.band, get(drag.band, 'hz'), get(drag.band, 'db'), pinch.q * (pinch.d / (Math.abs(a.x - b.x) + 20)));
      return;
    }
    const m = geometry();
    const fine = event.shiftKey ? 0.25 : 1;
    move(drag.band, m.f(m.x(drag.start.hz) + (event.clientX - drag.x) * fine), drag.start.db + m.db(m.y(0) + (event.clientY - drag.y) * fine));
  });
  const up = (event) => {
    touches.delete(event.pointerId);
    pinch = null;
    if (touches.size || !drag) return;
    const { band, start, changed } = drag;
    drag = null;
    graph.classList.remove('dragging');
    const fields = changes(band, start);
    spoken.textContent = fHz(get(band, 'hz')) + ', ' + fDb(get(band, 'db'));
    if (Object.keys(fields).length) void commit(band.id, fields);
    else if (changed) afterTap(redraw);
  };
  graph.addEventListener('pointerup', up);
  graph.addEventListener('pointercancel', up);
  graph.addEventListener('dblclick', (event) => {
    const point = event.target.closest('[data-pt]');
    if (point) {
      const band = bands.find((b) => b.id === point.dataset.pt);
      if (band && GAIN.has(get(band, 'type')) && !locked) void commit(band.id, { db: 0 });
      return;
    }
    const box = canvas.getBoundingClientRect();
    const m = geometry();
    addBand(m.f(event.clientX - box.left), m.db(event.clientY - box.top));
  });
  graph.addEventListener('wheel', (event) => {
    const point = event.target.closest('[data-pt]');
    if (!point || locked) return;
    event.preventDefault();
    const band = bands.find((b) => b.id === point.dataset.pt);
    const start = snapshot(band);
    move(band, get(band, 'hz'), get(band, 'db'), get(band, 'q') * 1.1 ** -Math.sign(event.deltaY));
    clearTimeout(band.wheel);
    band.first ||= start;
    band.wheel = setTimeout(() => { const fields = changes(band, band.first); band.first = null; if (Object.keys(fields).length) void commit(band.id, fields); }, 250);
  }, { passive: false });
  graph.addEventListener('focusin', (event) => {
    const point = event.target.closest('[data-pt]');
    if (point && point.matches(':focus-visible') && select(point.dataset.pt)) draw();
  });
  // Held keys move as long as they are down; the release saves once.
  let held = null;
  const release = () => {
    if (!held) return;
    const { band, start } = held;
    held = null;
    const fields = changes(band, start);
    if (Object.keys(fields).length) void commit(band.id, fields);
  };
  graph.addEventListener('keydown', (event) => {
    const point = event.target.closest('[data-pt]');
    if (!point || locked) return;
    const band = bands.find((b) => b.id === point.dataset.pt);
    select(band.id);
    if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); removeBand(band.id); return; }
    const fine = event.shiftKey;
    const step = 2 ** (fine ? 1 / 96 : 1 / 12);
    const hz = get(band, 'hz');
    const db = get(band, 'db');
    const q = get(band, 'q');
    const next = {
      ArrowLeft: [hz / step, db], ArrowRight: [hz * step, db], ArrowUp: [hz, db + (fine ? 0.1 : 0.5)], ArrowDown: [hz, db - (fine ? 0.1 : 0.5)],
      PageUp: [hz, db, q * 1.15], PageDown: [hz, db, q / 1.15], Home: [hz, 0],
    }[event.key];
    if (!next) return;
    event.preventDefault();
    held ||= { band, start: snapshot(band) };
    move(band, ...next);
    spoken.textContent = fHz(get(band, 'hz')) + ', ' + fDb(get(band, 'db')) + ', Q ' + get(band, 'q').toFixed(2);
  });
  graph.addEventListener('keyup', release);
  graph.addEventListener('focusout', release);

  // ---- bands -----------------------------------------------------------------

  const tab = (band, i) => h('span', { class: 'bp', style: '--pt:' + tone(i) },
    h('span', { class: 'dot', text: String(i + 1) }),
    h('span', { class: 'bp-text' }, h('b', { text: fHz(get(band, 'hz')) }),
      phone ? null : h('small', { class: get(band, 'moves') ? 'dynmark' : '', text: SLOPED.has(get(band, 'type')) ? word(get(band, 'type')) : get(band, 'moves') ? 'moves' : fDb(get(band, 'db')) })));
  const strip = h('div', { class: 'band-strip' },
    bands.length ? seg(name + ' › Selected point', bands.map((band, i) => [band.id, tab(band, i)]), selected().id, { cls: 'bands', pick: (id) => { if (ui.band[key] !== id) { ui.band[key] = id; redraw(); } } }) : h('p', { class: 'hintline', text: 'Flat. Add a point, or double-click the curve.' }),
    iconButton('plus', name + ' › Add a point', () => addBand(1000), { cls: 'mini add', locked: locked || bands.length >= group.max }));

  function bandControls() {
    const band = selected();
    if (!band) return null;
    const i = bands.indexOf(band);
    const type = get(band, 'type');
    const label = pointName(i) + ' › ';
    const cell = (caption, value, control) => h('div', { class: 'bc-cell' }, h('span', { class: 'ctl-label', text: caption }), value, control);
    const slide = (field, caption) => {
      const out = h('b', { text: field === 'hz' ? fHz(get(band, field)) : field === 'db' ? fDb(get(band, field)) : get(band, field).toFixed(2) });
      return cell(caption, out, fader(spec[field], get(band, field), {
        label: label + spec[field].label, locked,
        live: (v) => { band[field] = v; out.textContent = field === 'hz' ? fHz(v) : field === 'db' ? fDb(v) : v.toFixed(2); live(band.id, field, v); draw(); },
        commit: (v) => void commit(band.id, { [field]: v }),
      }));
    };
    const shape = cell('Shape', null, menu(label + 'Type: ' + word(type), [icon(type), h('span', { text: word(type) }), icon('chev')],
      spec.type.values.map((v) => [v, word(v), v]), (v) => void commit(band.id, { type: v }), { cls: 'types', locked }));
    // Seven slopes are too many to sit side by side in this cell or beside the channel choice.
    const slopeMenu = () => menu(label + 'Slope (dB per octave): ' + get(band, 'slope'), [h('span', { text: get(band, 'slope') + ' dB/oct' }), icon('chev')], spec.slope.values.map((v) => [v, v + ' dB/oct']), (v) => void commit(band.id, { slope: v }), { cls: 'types', locked });
    const slope = () => cell('Slope', null, slopeMenu());
    return h('div', { class: 'bandctl', style: '--pt:' + tone(i) }, shape, slide('hz', 'Frequency'), SLOPED.has(type) && !GAIN.has(type) ? slope() : slide('db', 'Gain'), slide('q', 'Width (Q)'),
      h('div', { class: 'bc-extra' },
        menu(label + 'Channels: ' + word(get(band, 'channel')), [h('span', { text: word(get(band, 'channel')) }), icon('chev')], spec.channel.values.map((v) => [v, word(v)]), (v) => void commit(band.id, { channel: v }), { cls: 'types', locked }),
        SLOPED.has(type) && GAIN.has(type) ? slopeMenu() : null,
        h('label', { class: 'sw-label', title: spec.moves.help }, h('span', { text: 'Moves with level' }),
          sw(label + 'Moves with level', get(band, 'moves'), { locked, change: (v) => void commit(band.id, v ? { moves: true, range_db: get(band, 'range_db') || -3 } : { moves: false }) })),
        h('span', { class: 'ch-grow' }),
        h('label', { class: 'sw-label' }, h('span', { text: 'On' }), sw(label + 'On', get(band, 'on'), { locked, change: (v) => void commit(band.id, { on: v }) })),
        h('label', { class: 'sw-label' }, h('span', { text: 'Solo' }), sw(label + 'Solo', get(band, 'solo'), { locked, change: (v) => void commit(band.id, { solo: v }) })),
        iconButton('minus', label + 'Remove', () => removeBand(band.id), { locked })));
  }

  // Only a band that moves has a row of its own; the switch sits with the band's other switches.
  function dynamics() {
    const band = selected();
    if (!band || !get(band, 'moves')) return null;
    const i = bands.indexOf(band);
    const label = pointName(i) + ' › Moves with level';
    const now = h('b', { text: '–' });
    const ctl = (field, caption) => {
      const out = h('b', { text: fDb(get(band, field)) });
      return h('div', { class: 'dyn-ctl' }, h('span', { class: 'ctl-label', title: spec[field].help, text: caption }), out,
        fader(spec[field], get(band, field), {
          label: label + ' › ' + caption, locked,
          live: (v) => { band[field] = v; out.textContent = fDb(v); live(band.id, field, v); draw(); },
          commit: (v) => void commit(band.id, { [field]: v }),
        }));
    };
    paint(now, () => {
      const meters = metersOf(target, stage.id);
      setNumber(now, meters ? fDb(get(band, 'db') + (meters['move_' + (i + 1)] || 0)) : '–');
    });
    return h('div', { class: 'dynbox', style: '--pt:' + tone(i) },
      h('div', { class: 'dyn-top' }, h('span', { class: 'ctl-label', text: 'With level' }), h('span', { class: 'dyn-now' }, 'now ', now)),
      ctl('range_db', 'Moves up to'), ctl('threshold_db', 'Starts at'));
  }

  function allControls() {
    const cards = bands.map((band, i) => {
      const label = pointName(i) + ' › ';
      const rows = group.controls.filter((c) => !['on', 'solo'].includes(c.name)).map((c) => row(c, band, {
        label: label + c.label, locked,
        live: (v) => { band[c.name] = v; live(band.id, c.name, v); draw(); },
        commit: (v) => void commit(band.id, { [c.name]: v }),
        ...automationOf(target, stage, c, 'bands.' + band.id + '.' + c.name),
      }));
      return h('div', { class: 'band-card', style: '--pt:' + tone(i) },
        h('div', { class: 'bc-head' }, h('span', { class: 'dot', text: String(i + 1) }), h('b', { text: fHz(get(band, 'hz')) + ' ' + word(get(band, 'type')) }),
          iconButton('minus', label + 'Remove', () => removeBand(band.id), { locked })),
        rows,
        get(band, 'moves') ? keyPicker({ target, stage, locked, label: label + 'Listens to', current: band.key, set: (k) => void commit(band.id, { key: k }) }) : null);
    });
    const globals = def.controls.map((c) => row(c, stage.params, {
      label: name + ' › ' + c.label, locked,
      live: (v) => liveSet(target, stage.id, c.name, typeof v === 'string' ? c.values.indexOf(v) : Number(v)),
      commit: (v) => void setParams(target, stage.id, { [c.name]: v }),
      ...automationOf(target, stage, c),
    }));
    return h('div', { class: 'all-block' }, h('div', { class: 'all-grid bands' }, cards),
      h('div', { class: 'all-foot' }, h('button', { type: 'button', class: 'pill', disabled: locked || bands.length >= group.max, onclick: () => addBand(1000) }, icon('plus'), h('span', { text: 'Add a point' }))),
      h('div', { class: 'all-grid two' }, globals));
  }

  const nodes = [wrap, strip, bandControls(), dynamics(), all ? allControls() : null].filter(Boolean);
  curveReady().then(() => { if (graph.isConnected) draw(); });
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => draw()).observe(graph);
  paint(graph, () => draw());
  return nodes;
}
