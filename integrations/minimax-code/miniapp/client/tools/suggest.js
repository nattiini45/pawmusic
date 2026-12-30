// Suggest on a Channel: proposals worked out from measurements by fixed rules, heard at equal
// loudness next to Untouched, each move with its reason before anything is kept.
import { state, h } from '/state.js';
import { postJson } from '/api.js';
import { hooks } from '/hooks.js';
import { seg, menu, pill } from './controls.js';
import { icon } from './icons.js';
import { channelName, edit, loadTable, kindOf, chainOf, stageDef, def } from './store.js';
import { eqCurve, curveReady } from './curve.js';
import { fHz, fDb, following, formatFor, nameOf, valueOf, word } from './format.js';
import { view } from './view.js';
import { passage, tryOut, hear, stop, heard, barsText } from './audition.js';

const KINDS = [['tone', 'Tone', 'eq'], ['comp', 'Even out the level', 'comp'], ['rider', 'Ride the level', 'auto']];
// The master's own suggestion, as three whole masters that move as far as the strength says.
const MASTERS = [['light', 'Light master', 'suggest', 'Finishing moves at half strength'], ['standard', 'Standard master', 'suggest', 'Balance, glue and loudness at normal strength'], ['strong', 'Strong master', 'suggest', 'Tone, glue and width pushed further']];

export function suggestMenu(target, locked, redraw) {
  // Suggestions work on a track or on the master; a return has none to offer.
  if (kindOf(target) === 'return') return null;
  const master = kindOf(target) === 'master';
  const items = master ? MASTERS : KINDS.map(([kind, text, glyph]) => [kind, text, glyph]);
  if (!master) items.push(['all', 'Every way at once', 'suggest', 'Up to three, side by side']);
  return menu(channelName(target) + ' › Suggest', [icon('suggest'), h('span', { text: 'Suggest' })], items, (kind) => {
    view.suggest[target] = { phase: 'reading', kind };
    redraw();
    void work(target, kind, redraw);
  }, { cls: 'suggest', locked });
}

/** "Listen and set" from a machine: ducking and the finished masters, in the same panel as Suggest. */
export function startSuggest(target, kind, redraw, asked = {}) {
  view.suggest[target] = { phase: 'reading', kind, asked };
  redraw();
  void work(target, kind, redraw);
}

async function work(target, kind, redraw) {
  const session = view.suggest[target];
  const kinds = kind === 'all' ? KINDS.map(([k]) => k) : [kind];
  const still = () => view.suggest[target] === session;
  try {
    const window = passage();
    if (kindOf(target) === 'master') {
      const answer = await postJson('/api/tools/suggest', { id: state.songId, kind: 'master', strength: kind });
      if (!still()) return;
      const tried = await tryOut(answer.proposals.map(({ name, why, ops }) => ({ name, why, ops })), window);
      if (still()) Object.assign(session, { phase: 'ready', window, versions: tried.versions, found: answer.proposals, at: tried.versions[1]?.proposal });
      if (still()) redraw();
      return;
    }
    const answers = [];
    for (const each of kinds) {
      const answer = await postJson('/api/tools/suggest', { id: state.songId, kind: each, target, ...session.asked });
      if (!still()) return;
      // The masters come back several at once, each with its own name.
      answers.push(...(answer.proposals || [answer]));
    }
    const found = answers.filter((answer) => answer.proposal);
    if (!found.length) {
      Object.assign(session, { phase: 'none', note: answers.map((a) => a.note).filter(Boolean).join(' ') || 'Nothing to change was found.' });
    } else {
      const names = Object.fromEntries([...KINDS.map(([k, text]) => [k, text]), ['duck', 'Make room']]);
      const proposals = found.slice(0, 3).map((answer) => {
        const name = answer.name || names[answer.kind];
        return { name, why: reasonsOf(answer)[0] || answer.why || name, ops: answer.ops };
      });
      const tried = await tryOut(proposals, window);
      if (!still()) return;
      Object.assign(session, { phase: 'ready', window, versions: tried.versions, found, at: tried.versions[1]?.proposal });
    }
  } catch (error) {
    if (!still()) return;
    Object.assign(session, { phase: 'none', note: error.message });
  }
  redraw();
}

const bandsAfter = (before, changes) => {
  const list = before.map((band) => ({ ...band }));
  for (const change of changes) {
    const at = list.findIndex((band) => band.id === change.id);
    if (change.remove) { if (at >= 0) list.splice(at, 1); }
    else if (at >= 0) Object.assign(list[at], change);
    else list.push({ ...change });
  }
  return list;
};

const stageFor = (target, op) => (op.op === 'add' ? { fx: op.tool, params: {} } : chainOf(op.target || target).find((s) => s.id === op.tool || s.fx === op.tool) || null);

// Each change a proposal would make, in the words on the controls: what it was, struck through, and what it becomes.
function changesOf(target, ops) {
  const lines = [];
  const was = (text) => h('s', { text });
  const now = (text) => h('b', { text });
  for (const op of ops) {
    const where = op.target && op.target !== target ? channelName(op.target) + ': ' : '';
    if (op.op !== 'set' && op.op !== 'add') return [];
    const stage = stageFor(target, op);
    const tool = stage && (op.op === 'add' ? def(stage.fx) : stageDef(stage));
    if (!tool) return [];
    if (op.op === 'add') lines.push([where + 'Adds ', now(tool.label)]);
    for (const [key, value] of Object.entries(op.params || {})) {
      const group = (tool.groups || []).find((g) => g.name === key);
      if (group) {
        const spec = Object.fromEntries(group.controls.map((c) => [c.name, c]));
        for (const item of value) {
          const old = (stage.params?.[key] || []).find((x) => x.id === item.id);
          const at = item.hz ?? old?.hz;
          const label = where + (at ? fHz(at) : tool.label) + ' ';
          if (item.remove) lines.push([label, now('removed')]);
          else if (!old) lines.push([label, now([spec.type && item.type ? word(item.type).toLowerCase() : 'new', item.db !== undefined ? fDb(item.db) : ''].filter(Boolean).join(' '))]);
          else for (const [field, next] of Object.entries(item)) {
            if (field === 'id' || !spec[field] || old[field] === next) continue;
            const show = (v) => (spec[field].scale === 'choice' ? nameOf(spec[field], v) : spec[field].scale === 'switch' ? word(v) : formatFor(spec[field])(v));
            lines.push([label + (field === 'db' ? '' : spec[field].label.toLowerCase() + ' '), was(show(valueOf(spec[field], old))), ' ', now(show(next))]);
          }
        }
        continue;
      }
      const spec = tool.controls.find((c) => c.name === key);
      if (!spec) return [];
      const called = following(spec, tool, { ...stage.params, ...op.params });
      const show = (v) => (spec.scale === 'choice' ? nameOf(called, v) : spec.scale === 'switch' ? word(v) : formatFor(spec)(v));
      const before = valueOf(spec, stage.params);
      lines.push(op.op === 'add' ? [where + spec.label + ' ', now(show(value))] : [where + tool.label + ' ' + spec.label.toLowerCase() + ' ', was(show(before)), ' ', now(show(value))]);
    }
  }
  return lines;
}

// The tone now, and dashed the tone the chosen proposal would give, drawn by the sound core.
function curvePreview(target, ops, untouched) {
  const op = ops.find((o) => (o.op === 'set' || o.op === 'add') && o.params?.bands && stageFor(target, o)?.fx === 'paw:eq');
  if (!op) return null;
  const stage = op.op === 'add' ? chainOf(target).find((s) => s.fx === 'paw:eq') : stageFor(target, op);
  const before = { fx: 'paw:eq', params: stage?.params || { bands: [] } };
  const after = { fx: 'paw:eq', params: { ...before.params, bands: bandsAfter(before.params.bands || [], op.params.bands) } };
  const canvas = h('canvas', { class: 'pr-curve', role: 'img', 'aria-label': 'The tone now and with the proposal' });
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
    const freqs = Array.from({ length: 160 }, (_, i) => 20 * 1000 ** (i / 159));
    const x = (f) => (Math.log(f / 20) / Math.log(1000)) * w;
    const y = (db) => hh / 2 - (Math.max(-15, Math.min(15, db)) / 15) * (hh / 2);
    g.strokeStyle = colours.getPropertyValue('--ch-grid');
    for (const f of [100, 1000, 10000]) { g.beginPath(); g.moveTo(x(f), 0); g.lineTo(x(f), hh); g.stroke(); }
    g.strokeStyle = colours.getPropertyValue('--ch-zero');
    g.beginPath(); g.moveTo(0, y(0)); g.lineTo(w, y(0)); g.stroke();
    const trace = (what, dash, width, ink) => {
      const data = eqCurve(what, freqs);
      if (!data) return;
      g.setLineDash(dash);
      g.lineWidth = width;
      g.strokeStyle = colours.getPropertyValue(ink);
      g.beginPath();
      freqs.forEach((f, i) => (i ? g.lineTo(x(f), y(data[4 * i + 2])) : g.moveTo(x(f), y(data[4 * i + 2]))));
      g.stroke();
      g.setLineDash([]);
    };
    trace(before, [], 2.25, '--ch-curve');
    if (!untouched) trace(after, [6, 4], 2, '--mcode-accent-text');
  };
  void curveReady().then(() => requestAnimationFrame(draw));
  return h('div', { class: 'graph pr-graph' }, canvas);
}

export const reasonsOf = (answer) => [...(answer.moves || []), ...(answer.findings || [])].map((move) => move.reason).filter(Boolean);

export function suggestPanel(target, redraw) {
  const session = view.suggest[target];
  const close = () => { stop(); delete view.suggest[target]; redraw(); };
  const name = session.kind === 'master' ? 'Three finished masters' : session.kind === 'duck' ? 'Make room for ' + channelName(target) : 'Suggest for ' + channelName(target);
  const top = (extra) => h('div', { class: 'pr-top' }, h('h3', { text: name }), extra, pill('Close', close));
  if (session.phase === 'reading') {
    return h('section', { class: 'proposals', 'aria-label': name }, top(), h('p', { class: 'pr-note', role: 'status', text: 'Listening to the song and rendering the passage. Nothing is changed.' }));
  }
  if (session.phase === 'none') {
    return h('section', { class: 'proposals', 'aria-label': name }, top(), h('p', { class: 'pr-note', role: 'status', text: session.note }));
  }
  const versions = session.versions;
  const listen = (version) => {
    session.at = version ? version.proposal : versions[0].proposal;
    hear(version || versions[0], session.window);
    redraw();
  };
  const picker = seg('Suggest › Hear', versions.map((v, i) => [v.proposal, i ? String(i) : 'Untouched']), session.at, { cls: 'hear', pick: (id) => listen(versions.find((v) => v.proposal === id)) });
  const cards = versions.slice(1).map((version, i) => {
    const on = session.at === version.proposal;
    const answer = session.found[i];
    // A finished master replaces the whole chain, so it is told by the tools it uses.
    const added = session.kind === 'master' ? (answer.ops || []).filter((op) => op.op === 'add').map((op) => def(op.tool)?.label).filter(Boolean) : [];
    const described = added.length ? [['Uses ' + added.join(', ')]] : changesOf(target, answer.ops || []);
    const moves = described.length ? described.map((parts) => h('li', null, parts))
      : (version.summary || answer.summary || []).map((line) => h('li', { text: line }));
    const why = reasonsOf(answer).slice(0, 4).map((reason) => h('p', { class: 'pr-why', text: reason.replace(/^./, (c) => c.toUpperCase()) }));
    return h('article', { class: 'prop' + (on ? ' on' : '') },
      h('button', { type: 'button', class: 'prop-main', 'aria-pressed': String(on), onclick: () => listen(version) },
        h('span', { class: 'prop-n', text: String(i + 1) }),
        h('span', { class: 'prop-text' }, h('b', { text: version.name }), why.length ? why : h('span', { text: version.why }))),
      h('div', { class: 'prop-foot' }, h('ul', null, moves),
        on ? pill('Keep', async () => {
          stop();
          try {
            await postJson('/api/tools/keep', { id: state.songId, proposal: version.proposal });
            delete view.suggest[target];
            await hooks.loadSong?.(state.songId, { keepTag: true, inPlace: true });
            await hooks.refreshJournal?.();
            await loadTable(true);
          } catch (error) {
            session.phase = 'none';
            session.note = error.message;
          }
          redraw();
        }, { cls: 'strong' }) : null));
  });
  const shown = session.found[Math.max(0, versions.findIndex((v) => v.proposal === session.at) - 1)];
  const untouched = session.at === versions[0].proposal;
  const curve = curvePreview(target, shown?.ops || [], untouched);
  return h('section', { class: 'proposals', 'aria-label': name },
    top(picker), curve, h('p', { class: 'pr-note', text: barsText(session.window) + '. All versions play equally loud.' + (curve && !untouched ? ' The dashed line is the tone you hear.' : '') }), cards,
    h('div', { class: 'pr-acts' }, pill(heard() ? 'Stop' : 'Play', () => { if (heard()) stop(); else hear(versions.find((v) => v.proposal === session.at), session.window); redraw(); })),
    h('p', { class: 'pr-note', text: 'Worked out by fixed rules on measurements. Nothing is saved until you keep it.' }));
}
