// Who lowers whom: the same connections as cables or as a grid. Every change here is one tool edit,
// so the agent sees it and one Undo takes it back.
import { h, state } from '/state.js';
import { hooks } from '/hooks.js';
import { trackTone } from '/controls.js';
import { fader, numbox, seg, menu, sw, iconButton, pill } from './controls.js';
import { icon } from './icons.js';
import { fHz, fMs, num, MINUS, valueOf } from './format.js';
import { metersOf, paint, spectra } from './meters.js';
import { edit, redraw, channels, channelName, nameOf, kindOf, chainOf, isLocked, table, loadTable, liveSet, def as toolDef } from './store.js';
import { connections, depths, chains, reaches, stageFor } from './graph.js';
import { sourcesOf, sourceTarget, keyFrom, keyPicker, TAPS } from './keys.js';
import { view, keep } from './view.js';
import { sizeOf, setNumber } from '/frame.js';

const DUCK = { amount: 6, threshold: -40, attack: 5, release: 120 };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export const duckView = { mode: 'cables', sel: [], from: null, added: [], saving: [], message: null };

// A connection on its way into the song is drawn at once where it will be, so its save moves nothing.
function drawnLinks() {
  const links = connections();
  return [...links, ...duckView.saving.filter((s) => s.song === state.songId && !links.some((l) => l.from === s.from && l.to === s.to))];
}

// In the grid a return is named as a track is, with its kind beside it.
const gridName = (target) => (kindOf(target) === 'return'
  ? [nameOf(target).charAt(0).toUpperCase() + nameOf(target).slice(1), h('small', { text: ' return' })]
  : [channelName(target)]);
const tone = (target) => (kindOf(target) === 'track' ? 'var(--pm-tone-' + trackTone(nameOf(target)) + ')' : 'var(--pm-tone-6)');
const slug = (target) => nameOf(target).replace(/[^A-Za-z0-9_-]+/g, '-') || 'key';
const isDuck = (link) => link.tool.startsWith('duck-');
const sourceRef = (from, extra = {}) => ({ ...(kindOf(from) === 'return' ? { return: nameOf(from) } : { track: nameOf(from) }), ...extra });

/** Why from may not lower to, or ''. */
export function refusal(from, to, links) {
  if (from === to) return 'A channel can’t lower itself.';
  if (isLocked(to)) return nameOf(to) + ' is locked. Unlock it to lower it.';
  if (reaches(to, from, links)) return 'A circle can’t be played: ' + channelName(to) + ' already lowers ' + channelName(from) + ', directly or through others.';
  if (to === 'master' || from === 'master') return 'The master can’t be connected here.';
  return '';
}

// The operation that makes one connection.
function connectOp(from, to) {
  if (kindOf(from) === 'track' && kindOf(to) === 'track') {
    return { op: 'duck', from: nameOf(from), targets: [nameOf(to)], amount_db: DUCK.amount, threshold_db: DUCK.threshold, attack_ms: DUCK.attack, release_ms: DUCK.release };
  }
  return { op: 'add', target: to, tool: 'paw:comp', id: 'duck-' + slug(from), auto_level: false, params: { threshold_db: DUCK.threshold, ratio: 20, range_db: DUCK.amount, attack_ms: DUCK.attack, release_ms: DUCK.release }, key: sourceRef(from) };
}

export function connect(from, targets, refused) {
  const links = drawnLinks();
  const ops = [];
  const why = [];
  const made = [];
  for (const to of targets) {
    const reason = refusal(from, to, links);
    if (reason) { why.push(reason); continue; }
    if (links.some((l) => l.from === from && l.to === to)) continue;
    ops.push(connectOp(from, to));
    made.push({ id: 'saving:' + from + '>' + to, from, to, song: state.songId, saving: true, tap: 'post', amount: DUCK.amount });
  }
  if (!ops.length) { refused?.(why[0] || 'Already connected.'); return Promise.resolve(null); }
  // What a save was refused for stays until it has been read, also when the next connection is already made.
  if (!duckView.message?.late) duckView.message = null;
  // A slow save must not take back a choice the person has made since.
  const chosen = duckView.sel.join();
  duckView.saving.push(...made);
  const late = (error) => { refused?.(error.message); if (duckView.message) duckView.message.late = true; };
  const done = edit(ops, { why: channelName(from) + ' lowers ' + targets.map(channelName).join(', '), onError: late })
    .then((result) => {
      duckView.saving = duckView.saving.filter((s) => !made.includes(s));
      if (result && duckView.sel.join() === chosen) duckView.sel = connections().filter((l) => l.from === from && targets.includes(l.to)).map((l) => l.id);
      // The save drew the view before this was known; the side panel must not go on naming another connection.
      redraw();
      hooks.renderAll?.();
      return result;
    });
  redraw();
  hooks.renderAll?.();
  return done;
}

function disconnectOps(link) {
  const stage = stageFor(link);
  if (!stage) return [];
  if (isDuck(link)) {
    const all = [...sourcesOf(stage.key), ...(stage.params?.bands || []).flatMap((b) => sourcesOf(b.key))];
    if (all.filter((s) => sourceTarget(s) !== link.from).length === 0) return [{ op: 'remove', target: link.to, tool: link.tool }];
  }
  if (link.band) {
    const group = Object.keys(stage.params || {}).find((g) => Array.isArray(stage.params[g]) && stage.params[g].some((i) => i.id === link.band));
    const item = stage.params[group].find((i) => i.id === link.band);
    return [{ op: 'set', target: link.to, tool: link.tool, params: { [group]: [{ id: link.band, key: keyFrom(sourcesOf(item.key).filter((s) => sourceTarget(s) !== link.from), item.key) }] } }];
  }
  return [{ op: 'set', target: link.to, tool: link.tool, key: keyFrom(sourcesOf(stage.key).filter((s) => sourceTarget(s) !== link.from), stage.key) }];
}

export const disconnect = (links) => edit(links.flatMap(disconnectOps)).then((r) => { if (r) duckView.sel = []; return r; });

// The settings of one connection, wherever its tool keeps them.
function fieldsOf(link) {
  const stage = stageFor(link);
  const found = toolDef(stage.fx);
  const group = link.band ? found.groups.find((g) => (stage.params?.[g.name] || []).some((i) => i.id === link.band)) : null;
  const controls = group ? group.controls : found.controls;
  const holder = group ? stage.params[group.name].find((i) => i.id === link.band) : stage.params || {};
  const amount = ['range_db', 'duck_db', 'max_cut_db'].map((name) => controls.find((c) => c.name === name)).find(Boolean);
  return { stage, group, holder, amount, spec: Object.fromEntries(controls.map((c) => [c.name, c])) };
}

function setOp(link, values) {
  const { group } = fieldsOf(link);
  return { op: 'set', target: link.to, tool: link.tool, params: group ? { [group.name]: [{ id: link.band, ...values }] } : values };
}

const liveParam = (link, field, value) => {
  const { group } = fieldsOf(link);
  liveSet(link.to, link.tool, group ? group.name + '.' + link.band + '.' + field : field, value);
};

// A duck of everything is a compressor; a duck of one range is the multiband compressor with only that
// band listening. Changing between them keeps the settings and the place in the chain.
export function setRange(link, lo, hi) {
  const { stage, holder, amount, spec } = fieldsOf(link);
  if (stage.fx === 'paw:room') return edit([setOp(link, { lo_hz: Math.round(lo), hi_hz: Math.round(hi) })]);
  const at = chainOf(link.to).findIndex((s) => s.id === stage.id);
  const keyed = sourcesOf(link.band ? holder.key : stage.key);
  const key = keyFrom(keyed, link.band ? holder.key : stage.key);
  const settings = {
    threshold_db: valueOf(spec.threshold_db, holder), attack_ms: valueOf(spec.attack_ms, holder), release_ms: valueOf(spec.release_ms, holder),
    ratio: 20, range_db: amount ? valueOf(amount, holder) : DUCK.amount,
  };
  const full = lo <= 25 && hi >= 19000;
  let added;
  if (full) added = { op: 'add', target: link.to, tool: 'paw:comp', id: stage.id, at, auto_level: false, params: settings, key };
  else {
    const low = lo <= 25;
    const high = hi >= 19000;
    const bands = [];
    const params = {};
    if (!low) bands.push({ id: 'below', bypass: true });
    bands.push({ id: 'range', ...settings, level: 'off', key });
    if (!high) bands.push({ id: 'above', bypass: true });
    const splits = [low ? null : Math.round(lo), high ? null : Math.round(hi)].filter((v) => v !== null);
    splits.forEach((v, i) => { params['split' + (i + 1) + '_hz'] = v; });
    params.bands = bands;
    added = { op: 'add', target: link.to, tool: 'paw:multiband', id: stage.id, at, auto_level: false, params };
  }
  return edit([{ op: 'remove', target: link.to, tool: stage.id }, added]);
}

// The whole level goes down with the source, or only the frequencies where the two clash.
function setStyle(link, style) {
  const { stage, holder, amount, spec } = fieldsOf(link);
  const at = chainOf(link.to).findIndex((s) => s.id === stage.id);
  const most = amount ? valueOf(amount, holder) : DUCK.amount;
  const times = { attack_ms: valueOf(spec.attack_ms, holder), release_ms: valueOf(spec.release_ms, holder) };
  const room = toolDef('paw:room').controls.find((c) => c.name === 'max_cut_db');
  const added = style === 'room'
    ? { op: 'add', target: link.to, tool: 'paw:room', id: stage.id, at, params: { max_cut_db: Math.min(room.max, most), ...times }, key: stage.key }
    : { op: 'add', target: link.to, tool: 'paw:comp', id: stage.id, at, auto_level: false, params: { threshold_db: DUCK.threshold, ratio: 20, range_db: most, ...times }, key: stage.key };
  return edit([{ op: 'remove', target: link.to, tool: stage.id }, added]);
}

const liveDown = (link) => () => {
  const m = metersOf(link.to, link.tool);
  if (!m) return null;
  const stage = stageFor(link);
  if (stage.fx === 'paw:multiband' && link.band) return m['reduction_db_' + ((stage.params.bands || []).findIndex((b) => b.id === link.band) + 1)] ?? null;
  return m.reduction_db ?? m.cut_db ?? null;
};

const downText = (value) => (value === null ? '–' : (Math.abs(value) > 0.05 ? MINUS : '') + Math.abs(value).toFixed(1) + ' dB');

function livePart(node, links) {
  paint(node, () => {
    let total = null;
    for (const link of links) {
      if (link.saving) continue;
      const value = liveDown(link)();
      if (value !== null) total = (total || 0) + Math.abs(value);
    }
    setNumber(node, downText(total));
  });
}

// ---- cables ------------------------------------------------------------------

function flow(links, redraw, say) {
  const all = channels().filter((c) => c !== 'master');
  const used = new Set(links.flatMap((l) => [l.from, l.to]));
  for (const extra of [duckView.from, ...duckView.added]) if (extra && all.includes(extra)) used.add(extra);
  const depth = depths(links);
  const columns = [];
  for (const node of all) if (used.has(node)) (columns[depth.get(node) || 0] ||= []).push(node);
  const pick = (ids) => { duckView.sel = ids; redraw(); };
  const choose = (to) => {
    if (duckView.from) {
      const from = duckView.from;
      duckView.from = null;
      if (from !== to) void connect(from, [to], say);
      redraw();
      return;
    }
    const into = links.filter((l) => l.to === to && !l.saving);
    pick((into.length ? into : links.filter((l) => l.from === to && !l.saving)).map((l) => l.id));
  };
  const nodes = new Map();
  const node = (target) => {
    const into = links.filter((l) => l.to === target);
    const sel = into.some((l) => duckView.sel.includes(l.id));
    const sub = h('span', { class: into.length ? '' : 'role', text: into.length ? '–' : 'Source' });
    if (into.length) livePart(sub, into);
    const body = h('button', {
      type: 'button', class: 'node-body', 'data-node': target,
      'aria-label': channelName(target) + (into.length ? ', lowered by ' + into.map((l) => channelName(l.from)).join(' and ') : ', source') + (isLocked(target) ? ', locked' : ''),
      onclick: () => choose(target),
    }, h('b', { text: channelName(target) }), sub, isLocked(target) ? icon('lock') : null);
    const port = h('button', { type: 'button', class: 'port' + (duckView.from === target ? ' on' : ''), 'data-port': target, 'aria-pressed': String(duckView.from === target), 'aria-label': 'Choose what ' + channelName(target) + ' lowers', title: 'Drag to a track to lower it' }, icon('plus'));
    const el = h('div', { class: 'node' + (sel ? ' sel' : '') + (links.some((l) => l.from === target) ? ' src' : ''), style: '--pt:' + tone(target) }, body, port);
    nodes.set(target, el);
    return el;
  };
  const free = all.filter((c) => !used.has(c));
  const titles = ['Pushes', 'Gives way', 'Then gives way'];
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'wires');
  const down = columns.length > 3 && window.matchMedia?.('(max-width: 700px)').matches;
  const box = h('div', { class: 'wirebox flow' + (used.size > 8 ? ' dense' : '') + (down ? ' down' : columns.length > 4 ? ' long' : '') }, svg,
    down ? h('p', { class: 'flow-hint', text: 'Sound pushes downward. Each row is lowered by a row above it.' }) : null,
    h('div', { class: 'flow-cols' }, columns.map((list, i) => h('div', { class: 'flow-col' }, h('span', { class: 'col-name', text: titles[Math.min(i, 2)] }), (list || []).map(node)))),
    !links.length ? h('p', { class: 'flow-empty', text: 'Nothing lowers anything yet. Press the track that should push, then the one that should give way.' }) : null,
    free.length ? h('div', { class: 'tray' }, h('span', { class: 'col-name', text: 'Not connected' }), h('div', { class: 'tray-row' }, free.map((target) => h('button', {
      type: 'button', class: 'chip-t', style: '--pt:' + tone(target), 'data-node': target, 'data-port': target,
      'aria-label': channelName(target) + (isLocked(target) ? ', locked' : ''), title: isLocked(target) ? 'Locked. Nothing can lower it.' : 'Press to lower with it, or choose it as the track that gives way',
      onclick: () => {
        if (duckView.from) return choose(target);
        duckView.added = [...new Set([...duckView.added, target])];
        duckView.from = target;
        redraw();
      },
    }, h('span', { text: channelName(target) }), isLocked(target) ? icon('lock') : null)))) : null);

  // Cables, drawn once the nodes have their places.
  const curve = (ax, ay, bx, by) => {
    const bend = Math.max(12, Math.abs(bx - ax) * 0.45);
    return 'C' + (ax + bend) + ' ' + ay + ' ' + (bx - bend) + ' ' + by + ' ' + bx + ' ' + by;
  };
  // A cable that passes a column runs through a gap between that column's tracks, never behind one, so it can
  // be followed from end to end.
  const passing = (link, want, origin) => {
    const between = columns.slice((depth.get(link.from) || 0) + 1, depth.get(link.to) || 0).flatMap((list) => list || []);
    if (!between.length) return null;
    const boxes = between.map((id) => nodes.get(id).getBoundingClientRect());
    const taken = [];
    for (const r of [...boxes].sort((a, b) => a.top - b.top)) {
      const last = taken.at(-1);
      if (last && r.top <= last[1] + 6) last[1] = Math.max(last[1], r.bottom);
      else taken.push([r.top, r.bottom]);
    }
    const gaps = [...taken.slice(1).map((span, i) => (taken[i][1] + span[0]) / 2), taken.at(-1)[1] + 12].map((y) => y - origin.top);
    return {
      y: gaps.reduce((best, y) => (Math.abs(y - want) < Math.abs(best - want) ? y : best)),
      left: Math.min(...boxes.map((r) => r.left)) - origin.left,
      right: Math.max(...boxes.map((r) => r.right)) - origin.left,
    };
  };
  // Downward, a cable that skips a row runs down the free edge at the right.
  const fall = (link, a, b, origin) => {
    const x1 = a.left + a.width / 2 - origin.left;
    const y1 = a.bottom - origin.top - 4;
    const x2 = b.left + b.width / 2 - origin.left;
    const y2 = b.top - origin.top;
    const step = (ax, ay, bx, by) => 'C' + ax + ' ' + (ay + Math.max(10, (by - ay) / 2)) + ' ' + bx + ' ' + (by - Math.max(10, (by - ay) / 2)) + ' ' + bx + ' ' + by;
    const between = columns.slice((depth.get(link.from) || 0) + 1, depth.get(link.to) || 0).flatMap((list) => list || []);
    if (!between.length) return 'M' + x1 + ' ' + y1 + step(x1, y1, x2, y2);
    const boxes = between.map((id) => nodes.get(id).getBoundingClientRect());
    const lane = origin.width - 8 - (all.indexOf(link.from) % 3) * 5;
    const top = Math.min(...boxes.map((r) => r.top)) - origin.top;
    const bottom = Math.max(...boxes.map((r) => r.bottom)) - origin.top;
    return 'M' + x1 + ' ' + y1 + step(x1, y1, lane, top) + 'L' + lane + ' ' + bottom + step(lane, bottom, x2, y2);
  };
  const wire = (link, from, to) => {
    const origin = box.getBoundingClientRect();
    const a = from.getBoundingClientRect();
    const b = to.getBoundingClientRect();
    if (down) return fall(link, a, b, origin);
    const x1 = a.right - origin.left - 6;
    const y1 = a.top + a.height / 2 - origin.top;
    const x2 = b.left - origin.left;
    const y2 = b.top + b.height / 2 - origin.top;
    const lane = passing(link, (y1 + y2) / 2, origin);
    if (!lane) return 'M' + x1 + ' ' + y1 + curve(x1, y1, x2, y2);
    return 'M' + x1 + ' ' + y1 + curve(x1, y1, lane.left, lane.y) + 'L' + lane.right + ' ' + lane.y + curve(lane.right, lane.y, x2, y2);
  };
  const draw = () => {
    if (!box.isConnected) return;
    svg.replaceChildren();
    svg.setAttribute('width', String(box.scrollWidth));
    svg.setAttribute('height', String(box.scrollHeight));
    for (const link of links) {
      const from = nodes.get(link.from);
      const to = nodes.get(link.to);
      if (!from || !to) continue;
      const d = wire(link, from, to);
      const sel = duckView.sel.includes(link.id);
      const cable = ['cable' + (link.saving ? ' saving' : sel ? ' sel' : ''), 2 + Math.min(12, link.amount) / 1.6];
      for (const [cls, width] of link.saving ? [cable] : [cable, ['hit', 18]]) {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        path.setAttribute('class', cls);
        path.setAttribute('stroke-width', String(width));
        if (cls !== 'hit') path.style.stroke = tone(link.from);
        else {
          path.setAttribute('role', 'button');
          path.setAttribute('tabindex', '0');
          path.setAttribute('aria-label', channelName(link.from) + ' lowers ' + channelName(link.to));
          path.setAttribute('aria-pressed', String(sel));
          const choosePath = (event) => {
            event.preventDefault();
            const add = event.shiftKey || event.ctrlKey || event.metaKey;
            pick(add ? (sel ? duckView.sel.filter((id) => id !== link.id) : [...duckView.sel, link.id]) : [link.id]);
          };
          path.addEventListener('click', choosePath);
          path.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') choosePath(event); });
        }
        svg.append(path);
      }
    }
  };
  requestAnimationFrame(draw);
  if (typeof ResizeObserver === 'function') new ResizeObserver(draw).observe(box);

  // Dragging from a + draws the cable being made. What it would connect is said on top of the picture:
  // a line that pushed the tracks down would take the target from under the pointer.
  const aim = h('p', { class: 'banner draw aim', role: 'status', hidden: true });
  box.append(aim);
  const hint = (text) => { aim.hidden = !text; aim.replaceChildren(icon('link'), h('span', { text: text || '' })); };
  let drag = null;
  box.addEventListener('pointerdown', (event) => {
    const port = event.target.closest('.port');
    if (!port || event.button !== 0) return;
    drag = { from: port.dataset.port, x: event.clientX, y: event.clientY, moved: false, port };
    box.setPointerCapture?.(event.pointerId);
  });
  box.addEventListener('pointermove', (event) => {
    if (!drag) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
    drag.moved = true;
    let ghost = svg.querySelector('.ghost');
    if (!ghost) {
      ghost = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      ghost.setAttribute('class', 'ghost');
      svg.append(ghost);
    }
    const origin = box.getBoundingClientRect();
    const a = drag.port.getBoundingClientRect();
    ghost.setAttribute('d', 'M' + (a.left + a.width / 2 - origin.left) + ' ' + (a.top + a.height / 2 - origin.top) + 'L' + (event.clientX - origin.left) + ' ' + (event.clientY - origin.top));
    const to = under(event, drag.from);
    mark(to);
    hint(channelName(drag.from) + ' lowers… ' + (to ? 'Release to connect ' + channelName(to.dataset.node) + '.' : 'Release on the track that should give way.'));
  });
  const under = (event, from) => {
    const found = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-node]');
    return found && box.contains(found) && found.dataset.node !== from ? found : null;
  };
  const mark = (node) => {
    for (const old of box.querySelectorAll('.drop')) old.classList.remove('drop');
    (node?.closest('.node') || node)?.classList.add('drop');
  };
  const ended = () => { svg.querySelector('.ghost')?.remove(); mark(null); hint(null); };
  const drop = (event) => {
    if (!drag) return;
    const { from, moved } = drag;
    drag = null;
    ended();
    if (!moved) {
      duckView.from = duckView.from === from ? null : from;
      redraw();
      return;
    }
    const to = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-node]')?.dataset.node;
    if (to && to !== from) void connect(from, [to], say);
  };
  box.addEventListener('pointerup', drop);
  box.addEventListener('pointercancel', () => { drag = null; ended(); });
  // A keyboard press on + arrives as a click with no pointer behind it.
  box.addEventListener('click', (event) => {
    const port = event.target.closest('.port');
    if (!port || event.detail !== 0) return;
    duckView.from = duckView.from === port.dataset.port ? null : port.dataset.port;
    redraw();
  });
  return box;
}

// ---- grid ----------------------------------------------------------------------

function grid(links, redraw, say) {
  const all = channels().filter((c) => c !== 'master');
  // In the channels' own order, so that a save never puts the rows in another one.
  const sources = all.filter((c) => links.some((l) => l.from === c) || duckView.added.includes(c) || duckView.from === c);
  const cells = [];
  const rows = sources.map((from, r) => {
    const count = new Set(links.filter((l) => l.from === from).map((l) => l.to)).size;
    cells[r] = [];
    return h('tr', null,
      h('th', { scope: 'row', style: '--pt:' + tone(from) }, h('span', { class: 'row-name' }, h('b', null, gridName(from)), h('small', { text: count === 1 ? '1 track' : count + ' tracks' }))),
      all.map((to, c) => {
        const found = links.filter((l) => l.from === from && l.to === to);
        const label = channelName(from) + ' lowers ' + channelName(to);
        let button;
        if (found.length) {
          const sel = found.some((l) => duckView.sel.includes(l.id));
          const saving = found.every((l) => l.saving);
          button = h('button', { type: 'button', class: 'cell on' + (saving ? ' saving' : sel ? ' sel' : ''), 'aria-pressed': String(sel), 'aria-label': label + ', by up to ' + num(found[0].amount) + ' dB' + (found[0].band ? ', in one range' : '') + (saving ? ', saving' : '') },
            h('b', { text: num(found[0].amount) }), h('i', { style: '--fill:' + clamp(found[0].amount / 18, 0.06, 1) }));
          button.addEventListener('click', (event) => {
            if (saving) return;
            const ids = found.map((l) => l.id);
            if (event.shiftKey || event.ctrlKey || event.metaKey) duckView.sel = sel ? duckView.sel.filter((id) => !ids.includes(id)) : [...duckView.sel, ...ids];
            else duckView.sel = ids;
            redraw();
          });
        } else {
          const why = from === to ? 'self' : refusal(from, to, links);
          button = h('button', { type: 'button', class: 'cell' + (why ? ' no' : ''), 'aria-disabled': why ? 'true' : null, 'aria-label': label + (why && why !== 'self' ? ': ' + why : ''), title: why === 'self' ? '' : why || label },
            why && why !== 'self' && isLocked(to) ? icon('lock') : why ? null : h('span', { class: 'o' }));
          button.addEventListener('click', () => { if (why) { if (why !== 'self') say(why); return; } void connect(from, [to], say); });
          if (why === 'self') button.disabled = true;
        }
        cells[r][c] = button;
        return h('td', null, button);
      }));
  });
  // One cell is in the Tab order; arrows move from it.
  let at = [0, cells[0]?.findIndex((b) => b && !b.disabled) ?? 0];
  const flat = () => cells.flat().filter(Boolean);
  flat().forEach((b) => { b.tabIndex = -1; });
  const first = cells[at[0]]?.[at[1]] || flat()[0];
  if (first) first.tabIndex = 0;
  const lowered = h('tr', { class: 'lowered' }, h('th', { scope: 'row', text: 'Lowered now' }), all.map((to) => {
    const into = links.filter((l) => l.to === to);
    const text = h('span', { text: '–' });
    if (into.length) livePart(text, into);
    return h('td', null, text);
  }));
  const addSource = menu('Add a source to the grid', [icon('plus'), h('span', { text: 'Source' })], all.filter((c) => !sources.includes(c)).map((c) => [c, channelName(c), 'link']), (c) => { duckView.added = [...duckView.added, c]; redraw(); }, { cls: 'keyadd' });
  const table2 = h('table', { class: 'duck-grid', role: 'grid', 'aria-label': 'Who lowers whom. Rows push, columns give way.' },
    h('thead', null, h('tr', null, h('th', { class: 'corner' }, h('span', { text: 'Pushes ↓' }), h('span', { text: 'Gives way →' })),
      all.map((to) => h('th', { scope: 'col', style: '--pt:' + tone(to) }, h('span', null, gridName(to)), isLocked(to) ? icon('lock') : null)))),
    h('tbody', null, rows, lowered));
  table2.addEventListener('keydown', (event) => {
    const move = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[event.key];
    if (!move) return;
    let r = cells.findIndex((row) => row.includes(document.activeElement));
    if (r < 0) return;
    let c = cells[r].indexOf(document.activeElement);
    event.preventDefault();
    do { r += move[0]; c += move[1]; } while (cells[r]?.[c]?.disabled);
    const next = cells[r]?.[c];
    if (!next) return;
    flat().forEach((b) => { b.tabIndex = -1; });
    next.tabIndex = 0;
    next.focus();
  });
  return h('div', { class: 'grid-box' }, h('div', { class: 'grid-scroll' }, table2), h('div', { class: 'grid-add' }, addSource));
}

// ---- the selected connections ----------------------------------------------------

function rangeControl(link, locked) {
  const [lo, hi] = link.range || [20, 20000];
  const pos = (f) => Math.round((1000 * Math.log(f / 20)) / Math.log(1000));
  const hz = (x) => Math.round(20 * 1000 ** (x / 1000));
  const words = (a, b) => (a <= 25 && b >= 19000 ? 'Everything' : fHz(a) + ' to ' + fHz(b));
  const out = h('b', { text: words(lo, hi) });
  const canvas = h('canvas', { class: 'rc-canvas', 'aria-hidden': 'true' });
  const thumbs = [h('ui-slider-thumb', { 'aria-label': 'Connection › Range from' }), h('ui-slider-thumb', { 'aria-label': 'Connection › Range to' })];
  const slider = h('ui-slider', { class: 'rc-slider', min: 0, max: 1000, step: 1, 'large-step': 50, 'min-steps-between-thumbs': 40, 'default-value': pos(lo) + '/' + pos(hi), 'read-only': locked ? true : null, 'data-tool-control': true },
    h('ui-slider-control', null, h('ui-slider-track', null, thumbs)));
  slider.format = (x) => fHz(hz(x));
  let now = [lo, hi];
  slider.addEventListener('valuechange', (event) => { now = event.detail.value.map(hz); out.textContent = words(...now); draw(); });
  slider.addEventListener('valuecommit', (event) => void setRange(link, ...event.detail.value.map(hz)));
  const freqs = Array.from({ length: 121 }, (_, i) => 20 * 1000 ** (i / 120));
  const draw = () => {
    const { width: w, height: hh } = sizeOf(canvas);
    if (!w || !hh) return;
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * ratio)) { canvas.width = Math.round(w * ratio); canvas.height = Math.round(hh * ratio); }
    const g = canvas.getContext('2d');
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, w, hh);
    const colours = getComputedStyle(canvas);
    const x = (f) => (Math.log(f / 20) / Math.log(1000)) * w;
    g.globalAlpha = 0.1; g.fillStyle = colours.getPropertyValue('--ch-curve'); g.fillRect(x(now[0]), 0, x(now[1]) - x(now[0]), hh); g.globalAlpha = 1;
    const line = (target, colour) => {
      const data = spectra(target, freqs).before;
      if (!data) return;
      g.beginPath();
      data.forEach((v, i) => { const y = hh - clamp((v + 80) / 68, 0, 1) * hh * 0.92; if (i) g.lineTo(x(freqs[i]), y); else g.moveTo(x(freqs[i]), y); });
      g.strokeStyle = colour; g.stroke();
    };
    line(link.from, tone(link.from).startsWith('var') ? colours.getPropertyValue(tone(link.from).slice(4, -1)) : tone(link.from));
    line(link.to, colours.getPropertyValue(tone(link.to).slice(4, -1)));
  };
  paint(canvas, draw);
  requestAnimationFrame(draw);
  return h('div', { class: 'rangectl' }, h('div', { class: 'rc-top' }, h('span', { class: 'ctl-label', text: 'Gives way in' }), out),
    h('div', { class: 'rc-stage' }, canvas, slider), h('div', { class: 'rc-scale', 'aria-hidden': 'true' }, ['20', '200', '2k', '20k'].map((t) => h('span', { text: t }))));
}

const RANGES = { amount: { name: 'amount_db', label: 'Lower by up to', unit: 'dB', scale: 'linear', min: 0, max: 48, step: 0.1, default: DUCK.amount } };

function inspector(links, redraw, say) {
  const chosen = links.filter((l) => duckView.sel.includes(l.id));
  if (!chosen.length) {
    return h('aside', { class: 'flow-insp empty' }, h('h3', { text: duckView.from ? 'New connection from ' + channelName(duckView.from) : 'No connection selected' }),
      h('p', { class: 'hintline', text: duckView.from ? 'Now choose the track that should give way. Escape cancels.'
        : links.length ? 'Drag from the + on a track to the track that should give way. Or press the +, then choose a track.'
          : duckView.mode === 'grid' ? 'Choose a square to make a connection.' : 'Press the track that should push, then the one that should give way.' }));
  }
  const first = chosen[0];
  const many = chosen.length > 1;
  const locked = chosen.some((l) => isLocked(l.to));
  const oneSource = chosen.every((l) => l.from === first.from);
  const title = many ? chosen.length + ' connections' + (oneSource ? ' from ' + channelName(first.from) : '') : channelName(first.from) + ' lowers ' + channelName(first.to);
  const live = h('b', { class: 'live', text: '–' });
  if (!many) livePart(live, chosen);
  const fields = chosen.map(fieldsOf);
  const ducks = chosen.every((l) => isDuck(l) && !l.shared);

  const control = (field, caption) => {
    const spec = field === 'amount' ? { ...RANGES.amount, max: Math.min(...fields.map((f) => f.amount?.max ?? 48)) } : fields[0].spec[field];
    if (!spec) return null;
    const values = chosen.map((l, i) => (field === 'amount' ? l.amount : valueOf(spec, fields[i].holder)));
    const lo = Math.min(...values);
    const hi = Math.max(...values);
    const fmt = (v) => (field.endsWith('_ms') ? fMs(v) : num(v) + ' dB');
    const out = h('b', { text: lo === hi ? fmt(lo) : fmt(lo) + ' to ' + fmt(hi) });
    // With several, the slider moves their average and keeps their differences.
    const start = field === 'amount' ? Math.round((values.reduce((n, v) => n + v, 0) / values.length) * 10) / 10 : values[0];
    const next = (v) => chosen.map((l, i) => (field === 'amount' ? clamp(Math.round((values[i] + v - start) * 10) / 10, 0, fields[i].amount?.max ?? 48) : v));
    const name = field === 'amount' ? fields[0].amount?.name : field;
    if (!name) return null;
    const label = (many ? 'Connections' : title) + ' › ' + caption;
    const commit = (v) => void edit(next(v).map((value, i) => setOp(chosen[i], { [name]: value })));
    const slide = fader(spec, start, {
      label, locked,
      live: (v) => { out.textContent = many && field === 'amount' ? fmt(Math.min(...next(v))) + ' to ' + fmt(Math.max(...next(v))) : fmt(v); next(v).forEach((value, i) => liveParam(chosen[i], name, value)); },
      commit,
    });
    // One connection also takes a typed number and a way back to the starting value.
    const usual = DUCK[field.replace(/_(db|ms)$/, '')] ?? spec.default;
    const exact = many ? null : [numbox(spec, start, { label, commit, locked }),
      iconButton('reset', 'Reset ' + label, () => commit(usual), { cls: 'mini reset', locked: locked || start === usual, title: 'Back to the starting value' })];
    return h('div', { class: 'ctl' }, h('div', { class: 'ctl-top' }, h('span', { class: 'ctl-label', title: spec.help, text: caption }), many ? out : null), h('div', { class: 'ctl-line' }, slide, exact));
  };

  const tapNow = chosen.every((l) => l.tap === first.tap) ? first.tap : '';
  const tapOps = (tap) => chosen.map((link) => {
    const { stage, group, holder } = fieldsOf(link);
    const key = group ? holder.key : stage.key;
    const next = keyFrom(sourcesOf(key).map((s) => (sourceTarget(s) === link.from ? { ...s, tap } : s)), key);
    return group ? { op: 'set', target: link.to, tool: link.tool, params: { [group.name]: [{ id: link.band, key: next }] } } : { op: 'set', target: link.to, tool: link.tool, key: next };
  });

  const only = !many && ducks && !first.band ? stageFor(first) : null;
  const style = only && toolDef('paw:room')?.status === 'ready' && ['paw:comp', 'paw:room'].includes(only.fx) && kindOf(first.to) === 'track'
    ? seg(title + ' › What gives way', [['level', 'Whole level'], ['room', 'Only where they clash']], only.fx === 'paw:room' ? 'room' : 'level', { locked, cls: 'small', pick: (v) => void setStyle(first, v) })
    : null;

  const behind = channels().filter((c) => kindOf(c) === 'track' && !refusal(first.from, c, links) && !links.some((l) => l.from === first.from && l.to === c));
  const grouped = many && chosen.every((l) => stageFor(l).link && stageFor(l).link === stageFor(first).link);
  const listBox = many ? h('ul', { class: 'picklist', 'aria-label': 'Connections to change together' }, chosen.map((l) => {
    const down = h('em', { text: '–' });
    livePart(down, [l]);
    return h('li', { style: '--pt:' + tone(l.to) }, h('span', { class: 'dotx' }), h('span', { class: 'pl-name', text: (oneSource ? '' : channelName(l.from) + ' → ') + channelName(l.to) }), h('b', { text: num(l.amount) + ' dB' }), down,
      iconButton('x', 'Leave ' + channelName(l.from) + ' lowers ' + channelName(l.to) + ' out of the selection', () => { duckView.sel = duckView.sel.filter((id) => id !== l.id); redraw(); }));
  })) : null;

  const sources = !many ? (() => {
    const { stage, group, holder } = fields[0];
    const current = group ? holder.key : stage.key;
    return keyPicker({
      target: first.to, stage, current, locked, label: title + ' › Sources',
      set: (key) => {
        const added = sourcesOf(key).map(sourceTarget).find((from) => !sourcesOf(current).map(sourceTarget).includes(from));
        const reason = added && refusal(added, first.to, links);
        if (reason) return say(reason);
        void edit([group ? { op: 'set', target: first.to, tool: first.tool, params: { [group.name]: [{ id: first.band, key }] } } : { op: 'set', target: first.to, tool: first.tool, key }]);
      },
    });
  })() : null;

  return h('aside', { class: 'flow-insp', 'aria-label': title },
    h('div', { class: 'insp-head' }, h('h3', { text: title }), many ? null : live),
    listBox,
    style,
    !many && ducks ? rangeControl(first, locked) : null,
    control('amount', 'Lower by up to'),
    h('div', { class: 'insp-grid' }, control('threshold_db', 'Starts at'), control('attack_ms', 'Attack'), control('release_ms', 'Release')),
    many ? h('div', { class: 'ctl tapctl' }, h('span', { class: 'ctl-label', text: 'Listens to the source' }), seg('Connections › Listens to the source', TAPS, tapNow, { locked, pick: (tap) => void edit(tapOps(tap)) })) : sources,
    h('div', { class: 'insp-acts' },
      !many && links.filter((l) => l.from === first.from).length > 1 ? pill('Select all from ' + channelName(first.from), () => { duckView.sel = links.filter((l) => l.from === first.from).map((l) => l.id); redraw(); }) : null,
      !many && behind.length > 1 ? pill('Lower everything behind ' + channelName(first.from), () => void connect(first.from, behind, say), { locked }) : null,
      many ? pill('Make all the same', () => void edit(chosen.map((l, i) => setOp(l, { ...(fields[i].amount ? { [fields[i].amount.name]: first.amount } : {}) }))), { locked }) : null,
      many && oneSource ? pill(grouped ? 'Ungroup' : 'Move as one group', () => void edit([...new Map(chosen.map((l) => [l.to + l.tool, { op: 'set', target: l.to, tool: l.tool, link: grouped ? null : 'duck-' + slug(first.from) }])).values()]), { locked }) : null,
      pill(many ? 'Remove ' + chosen.length + ' connections' : 'Remove connection', () => void disconnect(chosen), { locked })),
    many && oneSource ? h('p', { class: 'hintline', text: grouped ? 'One detector moves them all, by the same amount at the same moment.' : 'A group shares one detector, so the tracks move together.' }) : null);
}

// ---- the whole view ---------------------------------------------------------------

export function whoLowers(redraw) {
  if (!table.ready) {
    void loadTable();
    return h('p', { class: 'muted', role: 'status', text: 'Reading the connections…' });
  }
  const links = connections();
  const drawn = drawnLinks();
  duckView.sel = duckView.sel.filter((id) => links.some((l) => l.id === id));
  // Laid over the picture: a line that pushed the tracks down could take one from under the pointer.
  const note = h('p', { class: 'banner draw said', role: 'status', hidden: true });
  const show = (el, text) => { el.hidden = false; el.replaceChildren(icon('link'), h('span', { text })); };
  // A save can be refused after the view has been drawn again, so the reason goes to the one on screen.
  duckView.note = note;
  const say = (text) => { duckView.message = { text, until: Date.now() + 8000 }; show(duckView.note, text); };
  // A redraw from a save or a playing song must not take the reason away before it is read.
  if (duckView.message?.until > Date.now()) show(note, duckView.message.text);
  else duckView.message = null;
  const lines = chains(drawn).slice(0, 3);
  const root = h('div', { class: 'paw mx' },
    h('div', { class: 'stage-head' },
      seg('Who lowers whom › View', [['cables', 'Cables'], ['grid', 'Grid']], duckView.mode, { cls: 'mixtab', pick: (mode) => { duckView.mode = mode; keep(); redraw(); } }),
      h('span', { class: 'ch-grow' }),
      h('span', { class: 'chains' }, lines.map((line) => h('button', { type: 'button', class: 'chain', 'aria-label': 'Select the line ' + line.map(channelName).join(', then '), onclick: () => {
        duckView.sel = links.filter((l) => line.some((n, i) => n === l.from && line[i + 1] === l.to)).map((l) => l.id);
        redraw();
      } }, line.flatMap((n, i) => [i ? icon('chevR') : null, h('b', { style: '--pt:' + tone(n), text: channelName(n) })]))))),
    h('div', { class: 'flow-layout' }, note, duckView.mode === 'grid' ? grid(drawn, redraw, say) : flow(drawn, redraw, say), inspector(links, redraw, say)));
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && duckView.from) { duckView.from = null; redraw(); }
    if ((event.key === 'Delete' || event.key === 'Backspace') && duckView.sel.length && !event.target.closest('input')) {
      event.preventDefault();
      void disconnect(links.filter((l) => duckView.sel.includes(l.id)));
    }
  });
  return root;
}
