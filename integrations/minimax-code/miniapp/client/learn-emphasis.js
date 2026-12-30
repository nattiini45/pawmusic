// Draws Learn Mode emphasis over the real controls: frames, tints, close-ups and a camera zoom.
// The layer never takes pointer input or focus, and nothing here writes to the song.
import { cameraFor } from '/learn-policy.mjs';

const make = (tag, className) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  return el;
};

const UNITS = '.strip, .track, .lane, .auto-lane, .group, .transport, .header-actions, .pane, .section-block, .panel';

let floor = () => innerHeight;

// Where each label and close-up last sat, by target, so a rebuilt one starts there instead of jumping.
const spots = new Map();
const HOLD = 60;

const INTERACTIVE = 'button, input, select, textarea, canvas, a[href], [role=slider], [role=button], [tabindex]';

function covers(box, rect) {
  let score = 0;
  const points = [[0.1, 0.5], [0.5, 0.5], [0.9, 0.5], [0.3, 0.2], [0.7, 0.8]];
  for (const [fx, fy] of points) {
    const x = box.left + box.width * fx;
    const y = box.top + box.height * fy;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
    for (const el of document.elementsFromPoint(x, y)) {
      if (el.closest('.learn-layer, .learn')) continue;
      if (el.matches(INTERACTIVE)) {
        const r = el.getBoundingClientRect();
        const inside = r.left >= rect.left - 1 && r.top >= rect.top - 1 && r.right <= rect.left + rect.width + 1 && r.bottom <= rect.top + rect.height + 1;
        score += inside ? 0.5 : 2;
        break;
      }
      if (el.matches('h1, h2, h3, label, .track-name, .lane-label, output, .muted, p, span')) score += 0.6;
    }
  }
  return score;
}

const area = (a, b) => Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));

function around(box, w, h, gap) {
  const midY = box.top + box.height / 2 - h / 2;
  const midX = box.left + box.width / 2 - w / 2;
  return [
    { left: box.left + box.width + gap, top: midY },
    { left: box.left - w - gap, top: midY },
    { left: box.left, top: box.top - h - gap },
    { left: box.left, top: box.top + box.height + gap },
    { left: midX, top: box.top - h - gap },
    { left: midX, top: box.top + box.height + gap },
    { left: box.left + box.width + gap, top: box.top },
    { left: box.left - w - gap, top: box.top },
  ];
}

// Places a label or close-up next to its target without covering any evidence: the control, its
// label and value, or the phrase of notes. Overlap with evidence costs far more than distance.
function place(el, rect, taken, evidence, gap) {
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const r4 = (box) => [box.left, box.top, box.width, box.height].map(Math.round).join(',');
  const key = [r4(rect), evidence.map(r4).join(';'), taken.map(r4).join(';'), w, h, innerWidth, innerHeight, Math.round(floor())].join('|');
  if (el.dataset.place === key && el.dataset.spot) {
    const [left, top, hidden, blocks] = el.dataset.spot.split(',').map(Number);
    el.style.translate = Math.round(left) + 'px ' + Math.round(top) + 'px';
    taken.push({ left, top, width: w, height: h });
    return { left, top, hidden, blocks };
  }
  const own = evidence.find((box) => area(box, rect) > 0) || rect;
  const options = [...around(rect, w, h, gap), ...around(own, w, h, gap)];
  const top = 4;
  const bottom = floor() - 4;
  const judge = (raw, i) => {
    const o = { left: Math.min(Math.max(4, raw.left), innerWidth - w - 4), top: Math.min(Math.max(top, raw.top), bottom - h) };
    const box = { ...o, width: w, height: h };
    const hidden = evidence.reduce((sum, ev) => sum + area(box, { left: ev.left - 8, top: ev.top - 8, width: ev.width + 16, height: ev.height + 16 }), 0) + area(box, rect) * 4;
    const crowd = taken.reduce((sum, r) => sum + area(box, r), 0);
    const far = Math.hypot(box.left + w / 2 - (rect.left + rect.width / 2), box.top + h / 2 - (rect.top + rect.height / 2));
    const blocks = covers(box, rect);
    return { ...o, score: hidden * 50 + crowd * 5 + blocks * 40 + far + Math.hypot(o.left - raw.left, o.top - raw.top) * 3 + i, hidden, blocks };
  };
  let best = null;
  options.forEach((raw, i) => {
    const option = judge(raw, i);
    if (!best || option.score < best.score) best = option;
  });
  // Staying put wins unless moving uncovers something or clearly reads better: small shifts in the
  // page would otherwise flip a label or close-up between two nearly equal places.
  const was = el.dataset.spot ? el.dataset.spot.split(',').map(Number) : spots.get(el.dataset.memo);
  if (was) {
    const stay = judge({ left: was[0], top: was[1] }, 0);
    if (stay.hidden <= best.hidden && stay.blocks <= best.blocks && stay.score <= best.score + HOLD) best = stay;
  }
  if (el.dataset.memo) {
    if (spots.size > 64) spots.clear();
    spots.set(el.dataset.memo, [best.left, best.top]);
  }
  el.style.translate = Math.round(best.left) + 'px ' + Math.round(best.top) + 'px';
  el.toggleAttribute('data-covers', best.hidden > 0);
  el.dataset.place = key;
  el.dataset.spot = best.left + ',' + best.top + ',' + best.hidden + ',' + best.blocks;
  taken.push({ left: best.left, top: best.top, width: w, height: h });
  return best;
}

// A number pin sits on a corner of its frame, on the corner that covers the least text or control.
function placePin(tag, rect, taken) {
  const w = tag.offsetWidth;
  const h = tag.offsetHeight;
  const right = rect.left + rect.width;
  const bottom = rect.top + rect.height;
  const corners = [
    { left: rect.left - w / 2, top: rect.top - h / 2 },
    { left: right - w / 2, top: rect.top - h / 2 },
    { left: rect.left - w / 2, top: bottom - h / 2 },
    { left: right - w / 2, top: bottom - h / 2 },
    { left: rect.left - w - 2, top: rect.top - h - 2 },
    { left: right + 2, top: rect.top - h - 2 },
    { left: rect.left - w - 2, top: bottom + 2 },
    { left: right + 2, top: bottom + 2 },
    { left: right + 2, top: rect.top + rect.height / 2 - h / 2 },
    { left: rect.left - w - 2, top: rect.top + rect.height / 2 - h / 2 },
  ];
  const inner = { left: rect.left + 4, top: rect.top + 4, width: Math.max(0, rect.width - 8), height: Math.max(0, rect.height - 8) };
  let best = null;
  corners.forEach((raw, i) => {
    const o = { left: Math.min(Math.max(2, raw.left), innerWidth - w - 2), top: Math.min(Math.max(2, raw.top), floor() - h - 2) };
    const box = { ...o, width: w, height: h };
    const score = area(box, inner) * 2 + covers(box, { left: -1, top: -1, width: 0, height: 0 }) * 40 + taken.reduce((sum, r) => sum + area(box, r), 0) * 1.5 + i * 0.5;
    if (!best || score < best.score) best = { ...o, score };
  });
  tag.style.translate = Math.round(best.left) + 'px ' + Math.round(best.top) + 'px';
  taken.push({ left: best.left, top: best.top, width: w, height: h });
}

function awayFrom(rect, bottom) {
  if (rect.left >= innerWidth - 2) return 'right';
  if (rect.left + rect.width <= 2) return 'left';
  if (rect.top >= bottom - 2) return 'down';
  if (rect.top + rect.height <= 2) return 'up';
  return '';
}

// How many sample points of a box land on visible words: a value, a name or a scale mark.
function wordsUnder(box) {
  let count = 0;
  for (let fx = 0.05; fx < 1; fx += 0.15) {
    for (const fy of [0.25, 0.75]) {
      const hit = document.elementsFromPoint(box.left + box.width * fx, box.top + box.height * fy).find((el) => !el.closest('.learn-layer, .learn'));
      if (hit && [...hit.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim())) count++;
    }
  }
  return count;
}

// An out-of-view control's marker waits at the edge it lies beyond, on the stretch of that edge
// that covers the least of the controls and labels on screen.
function placeAway(tag, rect, away, taken) {
  const w = tag.offsetWidth;
  const h = tag.offsetHeight;
  const r4 = (box) => [box.left, box.top, box.width, box.height].map(Math.round).join(',');
  const key = [away, r4(rect), taken.map(r4).join(';'), w, h, innerWidth, innerHeight, Math.round(floor())].join('|');
  let spot = null;
  if (tag.dataset.place === key && tag.dataset.spot) spot = tag.dataset.spot.split(',').map(Number);
  else {
    const side = away === 'right' || away === 'left';
    const length = side ? floor() - h - 8 : innerWidth - w - 8;
    const want = side ? rect.top + rect.height / 2 - h / 2 : rect.left + rect.width / 2 - w / 2;
    let best = null;
    for (let at = 4; at <= 4 + length; at += Math.max(12, (side ? h : w) / 2)) {
      const box = side
        ? { left: away === 'right' ? innerWidth - w - 4 : 4, top: at, width: w, height: h }
        : { left: at, top: away === 'down' ? floor() - h - 4 : 4, width: w, height: h };
      const score = covers(box, { left: -1, top: -1, width: 0, height: 0 }) * 10 + wordsUnder(box) * 10 + taken.reduce((sum, r) => sum + area(box, r), 0) * 0.05 + Math.abs(at - want) * 0.01;
      if (!best || score < best.score) best = { left: box.left, top: box.top, score };
    }
    spot = [best.left, best.top];
    tag.dataset.place = key;
    tag.dataset.spot = spot.join(',');
  }
  const [left, top] = spot;
  tag.style.translate = Math.round(left) + 'px ' + Math.round(top) + 'px';
  taken.push({ left, top, width: w, height: h });
}

function placeTag(tag, rect, taken, evidence = [], pin = false) {
  if (pin) return placePin(tag, rect, taken);
  return place(tag, rect, taken, evidence, 6);
}

function placeLens(lens, rect, taken, evidence = []) {
  return place(lens, rect, taken, evidence, 16);
}

function copyCanvas(from, to) {
  try {
    // A timeline lane shows a picture drawn off the page; its own canvas stays empty.
    const pixels = from.picture || from;
    to.width = pixels.width;
    to.height = pixels.height;
    to.getContext('2d').drawImage(pixels, 0, 0);
  } catch { /* A canvas that cannot be read stays blank in the close-up. */ }
}

function cloneUnit(el) {
  const unit = el.closest(UNITS) || el.parentElement || el;
  const copy = unit.cloneNode(true);
  const sources = [unit, ...unit.querySelectorAll('*')];
  const copies = [copy, ...copy.querySelectorAll('*')];
  sources.forEach((source, i) => {
    const target = copies[i];
    if (!target) return;
    target.removeAttribute('id');
    target.removeAttribute('for');
    target.removeAttribute('aria-labelledby');
    target.removeAttribute('aria-describedby');
    if (source instanceof HTMLInputElement) target.value = source.value;
    if (source instanceof HTMLSelectElement) target.value = source.value;
    if (source instanceof HTMLCanvasElement) copyCanvas(source, target);
    if (source === el) target.setAttribute('data-learn-focus', '');
  });
  let node = copy;
  for (let parent = unit.parentElement, depth = 0; parent && parent !== document.body && depth < 6; parent = parent.parentElement, depth += 1) {
    const shell = document.createElement(parent.tagName === 'BODY' ? 'div' : parent.tagName);
    shell.className = parent.className;
    for (const attr of parent.attributes) if (attr.name.startsWith('data-') && attr.name !== 'data-learn-focus') shell.setAttribute(attr.name, attr.value);
    shell.setAttribute('data-learn-shell', '');
    shell.append(node);
    node = shell;
  }
  const box = unit.getBoundingClientRect();
  copy.style.width = box.width + 'px';
  copy.style.height = box.height + 'px';
  copy.style.margin = '0';
  return { node, copy, unit };
}

export function createEmphasis({ viewStopped = () => {} } = {}) {
  const layer = make('div', 'learn-layer');
  layer.setAttribute('aria-hidden', 'true');
  document.body.append(layer);
  let items = [];
  let frame = 0;
  let camera = null;
  let refreshTimer = 0;
  let wasMoving = false;
  let evidence = [];

  function clearCamera() {
    if (!camera) return;
    const root = document.documentElement;
    root.removeAttribute('data-learn-camera');
    camera = null;
  }

  function setCamera(found, motion) {
    const workspace = ['workspace', 'mixer-view'].map((id) => document.getElementById(id)).find((el) => el && found?.el && el.contains(found.el));
    if (!workspace || !found.rect) {
      clearCamera();
      return false;
    }
    for (const el of document.querySelectorAll('[data-learn-stage]')) if (el !== workspace) el.removeAttribute('data-learn-stage');
    workspace.setAttribute('data-learn-stage', '');
    const root = document.documentElement;
    if (camera && camera.el === found.el) return true;
    root.removeAttribute('data-learn-camera');
    const ws = workspace.getBoundingClientRect();
    const rect = found.el.getBoundingClientRect();
    const focus = found.evidence || (found.rect.width < rect.width ? found.rect : rect);
    const plan = cameraFor(focus, { width: innerWidth, height: floor() });
    root.style.setProperty('--learn-cam-x', Math.round(plan.originX - ws.left) + 'px');
    root.style.setProperty('--learn-cam-y', Math.round(plan.originY - ws.top) + 'px');
    root.style.setProperty('--learn-cam-s', String(plan.scale));
    const sc = plan.scale;
    const ox = plan.originX - ws.left;
    const oy = plan.originY - ws.top;
    const viewLeft = Math.max(ws.left, 0);
    const viewRight = Math.min(ws.right, innerWidth);
    const viewTop = Math.max(ws.top, 0);
    const viewBottom = Math.min(ws.bottom, floor());
    const clampT = (want, o, size) => Math.min((sc - 1) * o, Math.max(-(sc - 1) * (size - o), want));
    const tx = clampT((viewLeft + viewRight) / 2 - plan.originX, ox, ws.width);
    const ty = clampT((viewTop + viewBottom) / 2 - plan.originY, oy, ws.height);
    root.style.setProperty('--learn-cam-tx', Math.round(tx) + 'px');
    root.style.setProperty('--learn-cam-ty', Math.round(ty) + 'px');
    const inset = [oy - (oy + ty) / sc, ws.width - (ox + (ws.width - tx - ox) / sc), ws.height - (oy + (ws.height - ty - oy) / sc), ox - (ox + tx) / sc];
    root.style.setProperty('--learn-cam-clip', 'inset(' + inset.map((v) => Math.max(0, Math.round(v)) + 'px').join(' ') + ' round ' + Math.round(14 / sc) + 'px)');
    root.setAttribute('data-learn-motion', motion);
    void workspace.offsetWidth;
    root.setAttribute('data-learn-camera', '');
    camera = { el: found.el, scale: plan.scale };
    return true;
  }

  function buildLens(item) {
    const lens = make('div', 'learn-lens learn-c' + item.color);
    const caption = make('span', 'learn-lens-caption');
    caption.textContent = 'Close-up';
    const view = make('div', 'learn-lens-view');
    lens.append(view, caption);
    item.lens = { lens, caption, view };
    if (item.found.canvas && item.found.el.tagName === 'CANVAS') {
      const canvas = make('canvas', 'learn-lens-canvas');
      view.append(canvas);
      item.lens.canvas = canvas;
    } else {
      const holder = make('div', 'learn-lens-clone');
      holder.setAttribute('inert', '');
      view.append(holder);
      item.lens.holder = holder;
      refreshClone(item);
    }
    // Hidden until the first frame has drawn it, so it never exists without its control in view.
    lens.hidden = true;
    lens.dataset.pending = '';
    layer.append(lens);
  }

  function refreshClone(item) {
    if (!item.lens?.holder) return;
    // Studio rebuilds its strips and rows on reload; the close-up copies whichever control is there now.
    const el = item.found.el.isConnected ? item.found.el : item.locate?.();
    if (!el?.isConnected) return;
    item.found.el = el;
    const { node, copy } = cloneUnit(el);
    item.lens.holder.replaceChildren(node);
    item.lens.copy = copy;
  }

  function drawLens(item, rect) {
    const { lens, caption, view } = item.lens;
    const size = { width: view.clientWidth || 240, height: view.clientHeight || 150 };
    const pad = Math.max(14, Math.min(rect.width, rect.height));
    const region = { left: rect.left - pad, top: rect.top - pad, width: rect.width + pad * 2, height: rect.height + pad * 2 };
    const scale = Math.max(1.5, Math.min(6, size.width / region.width, size.height / region.height));
    caption.textContent = 'Close-up ' + scale.toFixed(1).replace(/\.0$/, '') + '×';
    if (item.lens.canvas) {
      const source = item.found.el;
      const box = source.getBoundingClientRect();
      const pixels = source.picture || source;
      const ratioX = pixels.width / Math.max(1, box.width);
      const ratioY = pixels.height / Math.max(1, box.height);
      const canvas = item.lens.canvas;
      const dpr = devicePixelRatio || 1;
      canvas.width = Math.round(size.width * dpr);
      canvas.height = Math.round(size.height * dpr);
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      const w = size.width / scale;
      const h = size.height / scale;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      try {
        ctx.drawImage(pixels, (cx - w / 2 - box.left) * ratioX, (cy - h / 2 - box.top) * ratioY, w * ratioX, h * ratioY, 0, 0, canvas.width, canvas.height);
      } catch { /* unreadable canvas */ }
      ctx.strokeStyle = getComputedStyle(lens).getPropertyValue('--learn-hue').trim() || '#7cc0ff';
      ctx.lineWidth = 2 * dpr;
      ctx.strokeRect((size.width / 2 - (rect.width * scale) / 2) * dpr, (size.height / 2 - (rect.height * scale) / 2) * dpr, rect.width * scale * dpr, rect.height * scale * dpr);
    } else if (item.lens.copy) {
      // A copied control is shown with its own label and value, so the close-up reads as a whole.
      let focus = rect;
      for (let el = item.found.el.parentElement; el && !el.matches(UNITS); el = el.parentElement) {
        const box = el.getBoundingClientRect();
        if (box.width > Math.max(rect.width * 5, 1) || box.height > Math.max(rect.height * 3, 1)) break;
        focus = { left: Math.min(box.left, rect.left), top: Math.min(box.top, rect.top), width: Math.max(box.right, rect.left + rect.width) - Math.min(box.left, rect.left), height: Math.max(box.bottom, rect.top + rect.height) - Math.min(box.top, rect.top) };
      }
      const fit = Math.max(1.5, Math.min(scale, size.width / (focus.width + 12), size.height / (focus.height + 12)));
      caption.textContent = 'Close-up ' + fit.toFixed(1).replace(/\.0$/, '') + '×';
      const unitBox = item.found.el.closest(UNITS)?.getBoundingClientRect() || item.found.el.getBoundingClientRect();
      const cx = focus.left + focus.width / 2 - unitBox.left;
      const cy = focus.top + focus.height / 2 - unitBox.top;
      const holder = item.lens.holder;
      holder.style.transform = 'translate(' + (size.width / 2 - cx * fit) + 'px, ' + (size.height / 2 - cy * fit) + 'px) scale(' + fit + ')';
    }
  }

  // A frame keeps clear of the text beside its control: a side whose pad and ring would run through a
  // neighbouring label or value pulls in, down to sitting on the control's own edge.
  const RING = 3.5;
  function framePads(el, box, pad) {
    const rect = { left: box.left, top: box.top, width: box.width, height: box.height, right: box.left + box.width, bottom: box.top + box.height };
    const out = { top: pad, right: pad, bottom: pad, left: pad };
    const unit = el?.closest?.(UNITS) || el?.parentElement;
    if (!unit) return out;
    const walker = document.createTreeWalker(unit, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const reach = pad + RING;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim() || el.contains(node)) continue;
      const host = node.parentElement;
      if (!host || host.closest('.learn-layer, .learn') || getComputedStyle(host).visibility === 'hidden') continue;
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        if (r.width < 1 || r.height < 1) continue;
        // Text boxes can overlap a control's own box (a label row sits on a slider's top), so a side
        // can pull inside the control, up to 40% of its size, rather than run through the text.
        const besideX = r.right > rect.left && r.left < rect.right;
        const besideY = (r.top + r.bottom) / 2 > rect.top && (r.top + r.bottom) / 2 < rect.bottom;
        const fit = (gap, size) => Math.max(-size * 0.4, Math.min(pad, gap - RING));
        if (besideX && r.top < rect.top && r.bottom < rect.top + rect.height / 2 && rect.top - r.bottom < reach) out.top = Math.min(out.top, fit(rect.top - r.bottom, rect.height));
        if (besideX && r.bottom > rect.bottom && r.top > rect.top + rect.height / 2 && r.top - rect.bottom < reach) out.bottom = Math.min(out.bottom, fit(r.top - rect.bottom, rect.height));
        if (besideY && r.left < rect.left && r.right < rect.left + rect.width / 2 && rect.left - r.right < reach) out.left = Math.min(out.left, fit(rect.left - r.right, rect.width));
        if (besideY && r.right > rect.right && r.left > rect.left + rect.width / 2 && r.left - rect.right < reach) out.right = Math.min(out.right, fit(r.left - rect.right, rect.width));
      }
    }
    return out;
  }

  // The camera takes about half a second to zoom in or out. A close-up placed against a control that is
  // still moving hops from side to side of it, so it waits for the view to stop.
  const viewMoving = () => [...document.querySelectorAll('[data-learn-stage]')].some((el) => el.getAnimations().some((animation) => animation.transitionProperty === 'transform'));

  function tick() {
    frame = 0;
    const taken = [];
    const moving = viewMoving();
    evidence = items.map((item) => (item.evidence ? item.evidence() : null)).filter(Boolean);
    for (const item of items) {
      const rect = item.measure();
      const hide = !rect || rect.width <= 0;
      item.root.hidden = hide;
      if (item.tag) item.tag.hidden = hide;
      // Studio rebuilt the control: copy the new one now. A close-up with no live control to copy
      // stays hidden rather than showing an empty box.
      if (item.lens?.holder && !item.found.el.isConnected) refreshClone(item);
      if (item.lens) {
        delete item.lens.lens.dataset.pending;
        item.lens.lens.hidden = hide || moving || Boolean(item.lens.holder && (!item.lens.copy || !item.found.el.isConnected));
      }
      if (hide) continue;
      const pad = item.methods.inset ? 2 : 4;
      const spot = [rect.left, rect.top, rect.width, rect.height].map(Math.round).join(',');
      if (item.padsAt !== spot) {
        item.padsAt = spot;
        item.pads = item.methods.frame && item.found?.el ? framePads(item.found.el, rect, pad) : { top: pad, right: pad, bottom: pad, left: pad };
      }
      const p = item.pads;
      const box = { left: rect.left - p.left, top: rect.top - p.top, width: rect.width + p.left + p.right, height: rect.height + p.top + p.bottom };
      item.root.style.translate = Math.round(box.left) + 'px ' + Math.round(box.top) + 'px';
      item.root.style.width = Math.round(box.width) + 'px';
      item.root.style.height = Math.round(box.height) + 'px';
      taken.push(box);
    }
    for (const item of items) {
      if (item.root.hidden) continue;
      const rect = item.measure();
      if (item.lens && !item.lens.lens.hidden) {
        placeLens(item.lens.lens, rect, taken, evidence);
        drawLens(item, rect);
      }
    }
    for (const item of items) {
      if (item.root.hidden || !item.tag) continue;
      const rect = item.measure();
      const away = rect ? awayFrom(rect, floor()) : '';
      if (away) item.tag.dataset.away = away;
      else delete item.tag.dataset.away;
      if (!item.tag.classList.contains('is-pin')) item.textHidden = getComputedStyle(item.tag.querySelector('.learn-tag-text')).display === 'none';
      const spotKey = rect ? [rect.left, rect.top, rect.width, rect.height, innerWidth, innerHeight].map(Math.round).join(',') : '';
      let pin = !away && (item.tag.classList.contains('is-compact') || item.textHidden || item.squeezed === spotKey);
      item.tag.classList.toggle('is-pin', pin);
      const box = rect && { left: rect.left - 4, top: rect.top - 4, width: rect.width + 8, height: rect.height + 8 };
      if (rect && away) placeAway(item.tag, rect, away, taken);
      else if (rect && !pin) {
        // A worded tag that would only fit over other labels or controls gives way to a number pin;
        // the explanation panel carries the words.
        const spot = placeTag(item.tag, box, taken, evidence, false);
        if (spot.hidden > 0 || spot.blocks > 0) {
          taken.pop();
          item.squeezed = spotKey;
          item.tag.classList.add('is-pin');
          item.tag.removeAttribute('data-covers');
          placeTag(item.tag, box, taken, evidence, true);
        }
      } else if (rect) placeTag(item.tag, box, taken, evidence, true);
    }
    // Whatever was placed around the close-up while it was away is placed again now that it is there.
    if (wasMoving && !moving) viewStopped();
    wasMoving = moving;
    if (items.length) frame = requestAnimationFrame(tick);
  }

  const signature = (entry) => JSON.stringify([entry.found.target, entry.color, entry.linked, entry.stale, entry.tag, entry.methods.frame, entry.methods.tint, entry.methods.zoom, entry.methods.tag, entry.methods.inset, entry.methods.reasons]);

  function aim(list, motion) {
    const wanted = list.find((entry) => entry.methods.zoom === 'camera' && !entry.methods.deferred);
    document.documentElement.setAttribute('data-learn-motion', motion);
    if (wanted) setCamera({ ...wanted.found, evidence: wanted.evidence ? wanted.evidence() : null }, motion);
    else clearCamera();
  }

  function show(list, { motion = 'smooth', bottom = null } = {}) {
    floor = () => (Number.isFinite(bottom) ? bottom : innerHeight);
    // Learn looks again while Studio settles; the same marks stay where they are instead of being
    // drawn anew, which would blink them and move their labels and close-ups.
    if (list.length && list.length === items.length && list.every((entry, i) => items[i].signature === signature(entry))) {
      list.forEach((entry, i) => Object.assign(items[i], { found: entry.found, measure: () => entry.measure(), evidence: entry.evidence, locate: entry.locate }));
      aim(list, motion);
      if (!frame) frame = requestAnimationFrame(tick);
      return;
    }
    clear({ keepCamera: true });
    items = list.map((entry) => {
      const root = make('div', 'learn-mark learn-c' + entry.color);
      if (entry.methods.frame) root.classList.add('is-framed');
      if (entry.methods.tint) root.classList.add('is-tinted');
      if (entry.linked) root.classList.add('is-linked');
      if (entry.stale) root.classList.add('is-stale');
      root.dataset.kind = entry.found.target.kind;
      root.dataset.zoom = entry.methods.zoom;
      if (entry.methods.reasons?.length) root.dataset.why = entry.methods.reasons.join('; ');
      layer.append(root);
      let tag = null;
      if (entry.tag) {
        tag = make('span', 'learn-tag learn-c' + entry.color + (entry.methods.tag === 'compact' ? ' is-compact' : ''));
        tag.dataset.memo = JSON.stringify(entry.found.target) + ' tag';
        const badge = make('b', 'learn-tag-index');
        badge.textContent = entry.tag.index;
        const text = make('span', 'learn-tag-text');
        text.textContent = entry.tag.text;
        tag.append(badge, text);
        layer.append(tag);
      }
      const item = { ...entry, root, tag, measure: () => entry.measure(), signature: signature(entry) };
      if (entry.methods.zoom === 'lens') {
        buildLens(item);
        item.lens.lens.dataset.memo = JSON.stringify(entry.found.target) + ' lens';
      }
      return item;
    });
    aim(list, motion);
    clearInterval(refreshTimer);
    if (items.some((item) => item.lens?.holder)) refreshTimer = setInterval(() => items.forEach(refreshClone), 400);
    if (!frame) frame = requestAnimationFrame(tick);
  }

  function clear({ keepCamera = false } = {}) {
    cancelAnimationFrame(frame);
    frame = 0;
    clearInterval(refreshTimer);
    for (const item of items) {
      item.root.remove();
      item.tag?.remove();
      item.lens?.lens.remove();
    }
    items = [];
    if (!keepCamera) clearCamera();
  }

  return { show, clear, clearCamera, get camera() { return camera; }, get moving() { const moving = viewMoving(); wasMoving ||= moving; return moving; }, get evidence() { return evidence; }, layer };
}
