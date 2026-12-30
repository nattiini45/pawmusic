// The compressor, in one band or in up to six, with what it is taking away drawn as it plays.
import { h } from '/state.js';
import { fader, seg, sw, iconButton, row } from './controls.js';
import { icon } from './icons.js';
import { formatFor, fHz, fDb, num, MINUS, valueOf, word, round } from './format.js';
import { metersOf, paint, spectra } from './meters.js';
import { sizeOf, setAttr, setNumber, setText } from '/frame.js';
import { setParams, setItem, liveSet, edit, toolTitle, channelName, chainOf, automationOf, def as toolDef } from './store.js';
import { autoLevel } from './auto-level.js';
import { keyPicker } from './keys.js';
import { soundRow } from './sounds.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const FLOOR = -12;

export function reductionBar(label, read, cls = '') {
  const canvas = h('canvas', { class: 'gr-bar ' + cls, role: 'meter', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '24' });
  const value = h('b', { class: 'gr-num', text: '–' });
  let held = 0;
  let drawn = '';
  const draw = () => {
    const { width: w, height: hh } = sizeOf(canvas);
    if (!w || !hh) return;
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * ratio)) { canvas.width = Math.round(w * ratio); canvas.height = Math.round(hh * ratio); }
    const g = canvas.getContext('2d');
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    const now = read();
    held = now === null ? 0 : Math.max(Math.abs(now), held * 0.85);
    setNumber(value, now === null ? '–' : (now > 0.05 ? MINUS : '') + Math.abs(now).toFixed(1) + ' dB');
    setAttr(canvas, 'aria-valuenow', now === null ? '0' : Math.abs(now).toFixed(1));
    const colours = getComputedStyle(canvas);
    const base = cls ? 0 : 12;
    const bars = Math.max(16, Math.floor(w / 6));
    const lit = clamp(Math.floor((held / -FLOOR) * bars + 0.5), 0, bars);
    const stamp = [lit, w, hh, ratio, colours.getPropertyValue('--pm-tone-1'), colours.getPropertyValue('--ch-before')].join();
    if (stamp === drawn) return;
    drawn = stamp;
    g.clearRect(0, 0, w, hh);
    for (let i = 0; i < bars; i += 1) {
      const x = w - (i + 1) * (w / bars) + 1;
      const db = ((i + 0.5) / bars) * -FLOOR;
      g.fillStyle = db <= held ? colours.getPropertyValue('--pm-tone-1') : colours.getPropertyValue('--ch-before');
      g.fillRect(x, 2, w / bars - 2, hh - 2 - base);
    }
    if (base) {
      g.fillStyle = colours.getPropertyValue('--ch-axis');
      g.font = '500 10.5px ' + colours.fontFamily;
      g.textAlign = 'center';
      for (const d of [0, 3, 6, 9, 12]) g.fillText(d ? MINUS + d : '0', clamp(w - (d / -FLOOR) * w, 8, w - 6), hh - 1);
    }
  };
  paint(canvas, draw);
  requestAnimationFrame?.(draw);
  return { canvas, value };
}

// How much comes out for how much goes in, from the settings.
function transferCurve(stage, spec) {
  const get = (name) => valueOf(spec[name], stage.params);
  const canvas = h('canvas', { role: 'img', 'aria-label': 'What comes out for what goes in' });
  const draw = () => {
    const w = canvas.clientWidth;
    const hh = canvas.clientHeight;
    if (!w || !hh) return;
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(hh * ratio);
    const g = canvas.getContext('2d');
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    const colours = getComputedStyle(canvas);
    const t = get('threshold_db');
    const r = get('ratio');
    const knee = get('knee_db');
    const range = get('range_db');
    const up = get('mode') === 'up';
    const makeup = get('makeup_db');
    const amount = get('amount') / 100;
    const out = (x) => {
      const over = x - t;
      const slope = 1 / r - 1;
      let change;
      if (2 * over <= -knee) change = 0;
      else if (2 * over >= knee) change = slope * over;
      else change = (slope * (over + knee / 2) ** 2) / (2 * knee || 1);
      if (up) change = -change;
      return x + clamp(change, -range, up ? get('up_range_db') : range) * amount + makeup;
    };
    const px = (x) => ((x + 60) / 60) * w;
    const py = (y) => hh - ((y + 60) / 60) * hh;
    g.strokeStyle = colours.getPropertyValue('--ch-grid');
    for (let d = -48; d < 0; d += 12) { g.beginPath(); g.moveTo(px(d), 0); g.lineTo(px(d), hh); g.moveTo(0, py(d)); g.lineTo(w, py(d)); g.stroke(); }
    g.setLineDash([3, 4]); g.strokeStyle = colours.getPropertyValue('--ch-zero'); g.beginPath(); g.moveTo(px(-60), py(-60)); g.lineTo(px(0), py(0)); g.stroke(); g.setLineDash([]);
    g.strokeStyle = colours.getPropertyValue('--ch-curve'); g.lineWidth = 2; g.beginPath();
    for (let x = -60; x <= 0; x += 0.5) (x === -60 ? g.moveTo : g.lineTo).call(g, px(x), py(clamp(out(x), -60, 6)));
    g.stroke();
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(draw).observe(canvas);
  return { el: h('figure', { class: 'transfer' }, canvas, h('figcaption', { text: 'In and out' })), draw };
}

function liveParam(target, stage, spec, path) {
  return (v) => liveSet(target, stage.id, path, typeof v === 'string' ? spec.values.indexOf(v) : Number(v));
}

const dynFader = (target, stage, spec, holder, { label, caption, path, locked, commit, after }) => {
  const format = formatFor(spec);
  const out = h('b', { text: format(valueOf(spec, holder)) });
  return h('div', { class: 'dyn-ctl' }, h('span', { class: 'ctl-label', title: spec.help, text: caption || spec.label }), out,
    fader(spec, valueOf(spec, holder), {
      label, locked,
      live: (v) => { out.textContent = format(v); liveParam(target, stage, spec, path)(v); after?.(v); },
      commit,
    }));
};

// Changing between one band and several swaps the tool, in one step, keeping what both have.
function swapMode(target, stage, to) {
  const at = chainOf(target).findIndex((s) => s.id === stage.id);
  const from = stage.params || {};
  const shared = ['threshold_db', 'ratio', 'knee_db', 'attack_ms', 'release_ms', 'makeup_db', 'character'];
  const keep = (source) => Object.fromEntries(shared.filter((k) => source[k] !== undefined).map((k) => [k, source[k]]));
  const extra = {};
  if (stage.key) extra.key = stage.key;
  if (stage.link) extra.link = stage.link;
  if (to === 'paw:multiband') {
    const settings = keep(from);
    extra.params = { split1_hz: 150, split2_hz: 1200, split3_hz: 6000, bands: ['b1', 'b2', 'b3', 'b4'].map((id) => ({ id, ...settings })) };
  } else {
    extra.params = keep((from.bands || [])[0] || {});
  }
  return edit([{ op: 'remove', target, tool: stage.id }, { op: 'add', target, tool: to, at, ...extra }]);
}

export const bandNames = (n) => ([['All'], ['All'], ['Low', 'High'], ['Low', 'Mid', 'High'], ['Low', 'Low mid', 'High mid', 'High'], ['Low', 'Low mid', 'Mid', 'High mid', 'High'], ['Sub', 'Low', 'Low mid', 'High mid', 'Presence', 'Air']][n] || []);

function modeRow(target, stage, locked, label, extra) {
  const multi = stage.fx === 'paw:multiband';
  const items = [['paw:comp', 'One band'], ['paw:multiband', 'Bands']].filter(([kind]) => toolDef(kind));
  return h('div', { class: 'mode-row' },
    items.length > 1 ? seg(label + ' › Bands or one', items, stage.fx, { locked, pick: (kind) => { if (kind !== stage.fx) void swapMode(target, stage, kind); } }) : h('span'),
    extra || (multi ? null : autoLevel({ target, stage, locked, label })));
}

export function compSection({ target, stage, def, locked, all, redraw }) {
  const spec = Object.fromEntries(def.controls.map((c) => [c.name, c]));
  const name = channelName(target) + ' › ' + toolTitle(target, stage);
  const params = stage.params || {};
  const commit = (field) => (v) => void setParams(target, stage.id, { [field]: v });
  const bar = reductionBar(name + ' › Gain reduction', () => { const m = metersOf(target, stage.id); return m ? m.reduction_db ?? null : null; });
  const amountOut = h('b', { class: 'am-value', text: String(Math.round(valueOf(spec.amount, params))) });
  const transfer = all ? transferCurve(stage, spec) : null;
  const main = h('div', { class: 'dyn-main' },
    h('div', { class: 'amount' },
      h('span', { class: 'am-label', title: spec.amount.help, text: 'Amount' }), amountOut,
      fader(spec.amount, valueOf(spec.amount, params), {
        label: name + ' › Amount', locked, cls: 'big',
        live: (v) => { amountOut.textContent = String(Math.round(v)); liveParam(target, stage, spec.amount, 'amount')(v); },
        commit: commit('amount'),
      })),
    h('div', { class: 'gr' }, h('div', { class: 'gr-top' }, h('span', { text: 'Lowering' }), bar.value), bar.canvas));
  const sub = h('div', { class: 'dyn-sub' },
    soundRow({ target, stage, def, locked }, spec.character));
  const quick = h('div', { class: 'quick-row' },
    ['threshold_db', 'ratio', 'attack_ms', 'release_ms'].map((field) => dynFader(target, stage, spec[field], params, {
      label: name + ' › ' + spec[field].label, path: field, locked, commit: commit(field),
    })));
  let follow = null;
  if (valueOf(spec.follow_input, params)) {
    const now = h('b', { text: formatFor(spec.threshold_db)(valueOf(spec.threshold_db, params)) });
    follow = h('p', { class: 'follow' }, 'Threshold follows the level, now ', now);
    paint(now, () => { const m = metersOf(target, stage.id); if (m && Number.isFinite(m.threshold_db)) setNumber(now, num(m.threshold_db) + ' dB'); });
  }
  const listens = stage.key || all ? keyPicker({ target, stage, locked, label: name + ' › Listens to', current: stage.key, set: (key) => void edit([{ op: 'set', target, tool: stage.id, key }]) }) : null;
  const rows = all ? h('div', { class: 'all-block' }, transfer.el,
    h('div', { class: 'all-grid two' }, def.controls.map((c) => row(c, params, {
      label: name + ' › ' + c.label, locked, live: liveParam(target, stage, c, c.name), commit: commit(c.name), ...automationOf(target, stage, c),
    })))) : null;
  return [modeRow(target, stage, locked, name), main, sub, follow, quick, listens, rows].filter(Boolean);
}

export function multibandSection({ target, stage, def, locked, ui, all, redraw, phone }) {
  const group = def.groups.find((g) => g.name === 'bands');
  const spec = Object.fromEntries(def.controls.map((c) => [c.name, c]));
  const item = Object.fromEntries(group.controls.map((c) => [c.name, c]));
  const name = channelName(target) + ' › ' + toolTitle(target, stage);
  const params = stage.params || {};
  const bands = params.bands || [];
  const count = bands.length;
  const names = bandNames(count);
  const key = target + '/' + stage.id;
  if (!(ui.band[key] < count)) ui.band[key] = 0;
  const selected = ui.band[key] || 0;
  const splits = () => Array.from({ length: Math.max(0, count - 1) }, (_, i) => valueOf(spec['split' + (i + 1) + '_hz'], params));
  const auto = spec.auto_split && valueOf(spec.auto_split, params);
  const shownSplits = () => {
    const meters = auto ? metersOf(target, stage.id) : null;
    return splits().map((hz, i) => (meters && meters['split' + (i + 1) + '_hz'] > 0 ? meters['split' + (i + 1) + '_hz'] : hz));
  };

  // ---- the map --------------------------------------------------------------
  const canvas = h('canvas', { class: 'bandmap', role: 'img', 'aria-label': name + ': what each band lowers' });
  const logPos = (f) => Math.log(f / 20) / Math.log(1000);
  const draw = () => {
    const { width: w, height: hh } = sizeOf(canvas);
    if (!w || !hh) return;
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * ratio)) { canvas.width = Math.round(w * ratio); canvas.height = Math.round(hh * ratio); }
    const g = canvas.getContext('2d');
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, w, hh);
    const colours = getComputedStyle(canvas);
    const edges = [20, ...shownSplits(), 20000];
    const meters = metersOf(target, stage.id);
    const tones = [3, 1, 4, 2, 5, 6];
    g.strokeStyle = colours.getPropertyValue('--ch-grid');
    for (const f of [100, 1000, 10000]) { g.beginPath(); g.moveTo(logPos(f) * w, 0); g.lineTo(logPos(f) * w, hh); g.stroke(); }
    // What the track sounds like now, in each band's own colour.
    const points = Math.max(80, Math.round(w / 3));
    const freqs = Array.from({ length: points }, (_, i) => 20 * 1000 ** (i / (points - 1)));
    const heard = spectra(target, freqs).after;
    const level = (v) => hh - Math.max(0, Math.min(1, (v + 80) / 68)) * hh * 0.85;
    for (let i = 0; i < count; i += 1) {
      const x = logPos(edges[i]) * w;
      const x2 = logPos(edges[i + 1]) * w;
      const colour = colours.getPropertyValue('--pm-tone-' + tones[i]);
      g.fillStyle = colour;
      g.globalAlpha = i === selected ? 0.18 : 0.07;
      g.fillRect(x, 0, x2 - x, hh);
      if (heard) {
        g.save();
        g.beginPath(); g.rect(x, 0, x2 - x, hh); g.clip();
        g.beginPath(); g.moveTo(0, hh);
        freqs.forEach((f, k) => g.lineTo(logPos(f) * w, level(heard[k])));
        g.lineTo(w, hh); g.closePath();
        g.globalAlpha = 0.45; g.fill();
        g.restore();
        g.fillStyle = colour;
      }
      const reduction = meters ? Math.abs(meters['reduction_db_' + (i + 1)] || 0) : 0;
      g.globalAlpha = 0.75;
      g.fillRect(x + 1, 0, x2 - x - 2, Math.min(1, reduction / 18) * hh * 0.85);
      g.globalAlpha = 1;
      g.fillStyle = colours.getPropertyValue('--ch-axis');
      g.font = '600 11px ' + colours.fontFamily;
      g.textAlign = 'center';
      if (x2 - x > 46) g.fillText(names[i], (x + x2) / 2, 14);
      if (auto) { g.fillStyle = colours.getPropertyValue('--ch-curve'); g.fillRect(x2 - 1, 0, i + 1 < count ? 2 : 0, hh); }
    }
  };
  paint(canvas, draw);
  if (typeof ResizeObserver === 'function') new ResizeObserver(draw).observe(canvas);

  const pos = (f) => Math.round(1000 * logPos(f));
  const hzAt = (x) => Math.round(20 * 1000 ** (x / 1000));
  let slider = null;
  if (count > 1 && !auto) {
    const tags = [];
    const thumbs = splits().map((hz, i) => {
      const tag = h('span', { class: 'split-tag', text: fHz(hz) });
      tags.push(tag);
      return h('ui-slider-thumb', { 'aria-label': name + ' › Split ' + (i + 1) }, tag);
    });
    slider = h('ui-slider', { class: 'splits', min: 0, max: 1000, step: 1, 'large-step': 50, 'min-steps-between-thumbs': 30, 'default-value': splits().map(pos).join('/'), 'thumb-alignment': 'center', 'read-only': locked ? true : null, 'data-tool-control': true },
      h('ui-slider-control', null, h('ui-slider-track', null, thumbs)));
    slider.format = (x) => fHz(hzAt(x));
    const values = (event) => (Array.isArray(event.detail.value) ? event.detail.value : [event.detail.value]);
    slider.addEventListener('valuechange', (event) => values(event).forEach((x, i) => {
      const hz = hzAt(x);
      tags[i].textContent = fHz(hz);
      liveSet(target, stage.id, 'split' + (i + 1) + '_hz', hz);
      params['split' + (i + 1) + '_hz'] = hz;
      draw();
    }));
    slider.addEventListener('valuecommit', (event) => void setParams(target, stage.id, Object.fromEntries(values(event).map((x, i) => ['split' + (i + 1) + '_hz', hzAt(x)]))));
  }
  const map = h('div', { class: 'mbmap' }, canvas, slider);

  // ---- bands -------------------------------------------------------------------
  const edges = () => [20, ...shownSplits(), 20000];
  const card = (band, i) => {
    const lowering = h('em', { text: '–' });
    const level = h('i', { title: 'Automatic level of this band', text: 'auto' });
    paint(lowering, () => {
      const m = metersOf(target, stage.id);
      setNumber(lowering, m ? (Math.abs(m['reduction_db_' + (i + 1)] || 0) > 0.05 ? MINUS : '') + Math.abs(m['reduction_db_' + (i + 1)] || 0).toFixed(1) + ' dB' : '–');
      if (m && Number.isFinite(m['auto_db_' + (i + 1)])) setNumber(level, 'auto ' + fDb(m['auto_db_' + (i + 1)]));
    });
    const [lo, hi] = [edges()[i], edges()[i + 1]];
    return h('span', { class: 'mbt' }, h('b', { text: names[i] }), h('small', { text: fHz(lo) + ' to ' + fHz(hi) }), lowering, level);
  };
  const tabs = seg(name + ' › Selected band', bands.map((band, i) => [String(i), card(band, i)]), String(selected), { cls: 'mbtabs', pick: (v) => { ui.band[key] = Number(v); redraw(); } });
  tabs.style.setProperty('--count', String(Math.min(count, phone ? 3 : 6)));

  const band = bands[selected];
  const pathOf = (field) => 'bands.' + band.id + '.' + field;
  const commitBand = (field) => (v) => void setItem(target, stage.id, 'bands', { id: band.id, [field]: v });
  const bandLabel = name + ' › ' + names[selected];
  const controls = band ? h('div', { class: 'mbctl' }, ['amount', 'threshold_db', 'ratio', 'attack_ms', 'release_ms', 'knee_db'].map((field) => dynFader(target, stage, item[field], band, {
    label: bandLabel + ' › ' + item[field].label, path: pathOf(field), locked, commit: commitBand(field), caption: item[field].label,
  }))) : null;

  const addBand = () => {
    if (count >= group.max) return;
    let n = 1;
    while (bands.some((b) => b.id === 'b' + n)) n += 1;
    // The widest band is split in two; the new one takes its settings.
    const all = [20, ...splits(), 20000];
    let widest = 0;
    for (let i = 1; i < all.length - 1; i += 1) if (all[i + 1] / all[i] > all[widest + 1] / all[widest]) widest = i;
    const at = Math.round(Math.sqrt(all[widest] * all[widest + 1]));
    const next = [...splits()];
    next.splice(widest, 0, at);
    const copy = { ...(bands[widest] || {}), id: 'b' + n };
    // The song keeps bands in order and appends what is new, so those above the new one move with it.
    const above = bands.slice(widest + 1);
    void setParams(target, stage.id, {
      ...Object.fromEntries(next.map((hz, i) => ['split' + (i + 1) + '_hz', hz])),
      bands: [...above.map((b) => ({ id: b.id, remove: true })), copy, ...above],
    });
  };
  const removeBand = () => {
    if (count <= 1) return;
    const next = [...splits()];
    next.splice(Math.min(selected, next.length - 1), 1);
    void setParams(target, stage.id, {
      ...Object.fromEntries(next.map((hz, i) => ['split' + (i + 1) + '_hz', hz])),
      bands: [{ id: band.id, remove: true }],
    });
  };
  const switches = band ? h('div', { class: 'mbsw' },
    h('label', { class: 'sw-label' }, h('span', { text: 'On' }), sw(bandLabel + ' › On', !valueOf(item.bypass, band), { locked, change: (v) => commitBand('bypass')(!v) })),
    h('label', { class: 'sw-label' }, h('span', { text: 'Solo' }), sw(bandLabel + ' › Solo', valueOf(item.solo, band), { locked, change: commitBand('solo') })),
    iconButton('plus', name + ' › Add a band', addBand, { locked: locked || count >= group.max }),
    iconButton('minus', name + ' › Remove band ' + names[selected], removeBand, { locked: locked || count <= 1 }),
    h('span', { class: 'ch-grow' }),
    ['auto_split', 'suggest'].filter((n) => spec[n]).map((n) => h('label', { class: 'sw-label', title: spec[n].help }, h('span', { text: spec[n].label }), sw(name + ' › ' + spec[n].label, valueOf(spec[n], params), { locked, change: (v) => void setParams(target, stage.id, { [n]: v }) })))) : null;

  let proposal = null;
  if (spec.suggest && valueOf(spec.suggest, params) && count > 1) {
    const text = h('span', { text: 'Listening for quiet places between busy ranges. Play the song.' });
    const use = h('button', { type: 'button', class: 'pill strong', disabled: true, text: 'Use these splits' });
    let found = [];
    use.addEventListener('click', () => void setParams(target, stage.id, { suggest: false, ...Object.fromEntries(found.map((hz, i) => ['split' + (i + 1) + '_hz', Math.round(hz)])) }));
    proposal = h('p', { class: 'split-proposal' }, text, use);
    paint(text, () => {
      const m = metersOf(target, stage.id);
      found = m ? Array.from({ length: count - 1 }, (_, i) => m['suggest' + (i + 1) + '_hz']).filter((hz) => hz > 0) : found;
      if (found.length === count - 1) { setText(text, 'Quiet places at ' + found.map(fHz).join(', ')); use.disabled = locked; }
    });
  }

  const listens = stage.key || all ? keyPicker({ target, stage, locked, label: name + ' › Listens to', current: stage.key, set: (k) => void edit([{ op: 'set', target, tool: stage.id, key: k }]) }) : null;
  const rows = all && band ? h('div', { class: 'all-block' },
    h('h4', { class: 'ctl-label', text: names[selected] + ' band' }),
    h('div', { class: 'all-grid two', 'data-group': group.name }, group.controls.map((c) => row(c, band, { label: bandLabel + ' › ' + c.label, locked, live: liveParam(target, stage, c, pathOf(c.name)), commit: commitBand(c.name), ...automationOf(target, stage, c, pathOf(c.name)) }))),
    keyPicker({ target, stage, locked, label: bandLabel + ' › Listens to', current: band.key, set: (k) => commitBand('key')(k) }),
    h('h4', { class: 'ctl-label', text: 'All bands' }),
    h('div', { class: 'all-grid two' }, def.controls.filter((c) => !/^split\d/.test(c.name)).map((c) => row(c, params, { label: name + ' › ' + c.label, locked, live: liveParam(target, stage, c, c.name), commit: (v) => void setParams(target, stage.id, { [c.name]: v }), ...automationOf(target, stage, c) })))) : null;

  return [modeRow(target, stage, locked, name, h('span', { class: 'hintline', text: auto ? 'Splits follow the whole song' : count > 1 ? (phone ? 'Drag a split' : 'Drag a split line to move it') : '' })), map, tabs, controls, switches, proposal, listens, rows].filter(Boolean);
}
