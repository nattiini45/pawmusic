// The Channel: one panel for a track, a return or the master, with every tool on it. The Inspector,
// the Mixer detail and the Master pane all show this same panel.
import { state, h, clear } from '/state.js';
import { hooks } from '/hooks.js';
import { postJson } from '/api.js';
import { trackTone } from '/controls.js';
import { liveStart } from '/core-live.js';
import { menu, toggle, iconButton, seg, fader, pill, row } from './controls.js';
import { icon } from './icons.js';
import { fDb, num, fHz, word, valueOf } from './format.js';
import {
  table, loadTable, tableError, onRedraw, chainOf, holder, isLocked, kindOf, nameOf, channelName, toolTitle,
  setTool, addTool, removeTool, edit, def as toolDef, liveSet, automationOf,
} from './store.js';
import { view, keep } from './view.js';
import { eqSection } from './eq.js';
import { compSection, multibandSection } from './dyn.js';
import { genericSection } from './generic.js';
import { soundRows, playedDef, delayOf } from './sounds.js';
import { panels, arrange, menuItems, onMenu, below, orderLine as splitLine } from './panels.js';
import { suggestPanel, suggestMenu } from './suggest.js';
import { faceBlock } from './faces.js';
import { keepFocus } from './focus.js';
import { states, settingItems, settingChosen, channelMenu } from './settings.js';
import { connectionsOf } from './graph.js';
import { listening, isListening, toggleListening, stopListening, canDiffer } from './listen.js';
import { throughRow, levelsCard } from './finish.js';
import { inMachine, listed, machineBlocks, machineName } from './machine.js';
import { soundList } from './sound-list.js';
import { shelfData } from '/shelf-data.js';
import { soundOp, soundsOf } from '../names.mjs';
import { instrumentCard } from '/strings.js';

// Which section a tool sits in, in the order the signal usually passes them. A tool this list doesn't
// know goes under More, so it still shows.
export const SECTIONS = [
  ['clean', 'Clean-up', ['paw:gate', 'paw:strip', 'paw:deess', 'paw:breath', 'paw:align']],
  ['tone', 'Tone', ['paw:eq', 'paw:room', 'paw:low', 'paw:smooth', 'paw:filter']],
  ['dyn', 'Dynamics', ['paw:comp', 'paw:multiband', 'paw:rider', 'paw:transient']],
  ['colour', 'Colour', ['paw:string_detail', 'paw:amp', 'paw:bassamp', 'paw:drive', 'paw:tape', 'paw:clip', 'paw:cabinet', 'paw:media', 'paw:vocoder', 'paw:ringmod', 'paw:chop', 'paw:chorus', 'paw:width']],
  ['space', 'Space', ['paw:reverb', 'paw:delay']],
  ['finish', 'Finish', ['paw:limit', 'paw:dither']],
  ['more', 'More', []],
];
export const sectionOf = (kind) => (SECTIONS.find(([, , kinds]) => kinds.includes(kind)) || SECTIONS[SECTIONS.length - 1])[0];
const sectionName = (id) => SECTIONS.find(([key]) => key === id)[1];
const TOOL_ICON = { 'paw:eq': 'eq', 'paw:comp': 'comp', 'paw:multiband': 'comp', 'paw:gate': 'gate', 'paw:strip': 'strip' };

onRedraw(() => hooks.renderAll?.());

const phoneWidth = () => typeof window !== 'undefined' && window.matchMedia?.('(max-width: 700px)').matches;

export function firstSettings(kind, target) {
  if (kind === 'paw:string_detail' && holder(target)?.kind === 'midi') return { notes_from: nameOf(target) };
  // Each tool starts with a setting that can be heard and does no harm, at the same loudness.
  if (kind === 'paw:eq') return { params: { bands: [{ id: 'b1', type: 'highpass', hz: 50, q: 0.71, slope: '12' }] } };
  if (kind === 'paw:multiband') return { params: { split1_hz: 150, split2_hz: 2500, bands: [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }] } };
  return {};
}

// Tools outside the sections that can be added. A machine's own helpers are not among them.
const moreKinds = () => [...table.defs.values()].filter((def) => def.status === 'ready' && sectionOf(def.kind) === 'more').map((def) => def.kind);

function addMenu(target, section, locked) {
  const present = new Set(chainOf(target).map((stage) => stage.fx));
  const kinds = SECTIONS.find(([id]) => id === section)[2].filter((kind) => toolDef(kind));
  const extra = section === 'more' ? moreKinds() : [];
  const items = [...kinds, ...extra].map((kind) => [kind, toolDef(kind).label, TOOL_ICON[kind] || 'sliders', present.has(kind) ? 'Another one' : null]);
  if (!items.length) return null;
  const label = channelName(target) + ' › Add a ' + sectionName(section).toLowerCase() + ' tool';
  return menu(label, [icon('plus')], items, (kind) => void addTool(target, kind, firstSettings(kind, target)), { cls: 'mini-add', locked });
}

const quickStates = (target, stage, locked, label) => states(target, stage.id, ['A', 'B', 'C', 'D'], label + ' › Quick states', { locked, cls: 'quick' });

// ---- who last changed a tool -------------------------------------------------

const ago = (at) => {
  const minutes = Math.round((Date.now() - Date.parse(at)) / 60000);
  return !Number.isFinite(minutes) || minutes < 1 ? 'just now' : minutes < 60 ? minutes + ' min ago' : minutes < 1440 ? Math.round(minutes / 60) + ' h ago' : Math.round(minutes / 1440) + ' d ago';
};
export function lastChange(target, toolId) {
  const entries = state.journal || [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!String(entry.kind).startsWith('tools_') || !String(entry.target).split(', ').includes(target)) continue;
    if (!String(entry.text).includes(toolId)) continue;
    return entry;
  }
  return null;
}
const whoChip = (target, stage) => {
  const entry = lastChange(target, stage.id);
  if (!entry) return h('span', { class: 'who' });
  const agent = entry.actor === 'agent';
  return h('span', { class: 'who' + (agent ? ' agent' : ''), title: entry.text }, agent ? icon('agent') : null, (agent ? 'Agent, ' : 'You, ') + ago(entry.at));
};

// ---- one tool --------------------------------------------------------------

const listenButton = (target, tool, mode, label, title) => {
  const on = isListening(target, tool, mode);
  return toggle(label, icon(mode === 'diff' ? 'diff' : 'solo'), on, { cls: 'listen', title, change: () => { toggleListening(target, tool, mode); hooks.renderAll?.(); } });
};

// What is being heard instead of the mix, on every Channel, with the way back.
function listenBanner() {
  if (!listening.mode || listening.songId !== state.songId) return null;
  const stage = chainOf(listening.target).find((s) => s.id === listening.tool);
  const what = stage ? toolTitle(listening.target, stage) : 'whole Channel';
  const text = listening.mode === 'diff' ? ' You hear only what the ' + what + ' on ' + channelName(listening.target) + ' changes.' : ' You hear the ' + what + ' on ' + channelName(listening.target) + ' without its neighbours.';
  return h('div', { class: 'banner draw', role: 'status' }, icon(listening.mode === 'diff' ? 'diff' : 'solo'),
    h('p', null, h('b', { text: listening.mode === 'diff' ? 'Difference.' : 'Solo.' }), text),
    pill('Back to normal', () => { stopListening(); hooks.renderAll?.(); }));
}

function toolHead({ target, stage, found, locked, phone, folded, toggleFold }) {
  const title = toolTitle(target, stage);
  const name = channelName(target) + ' › ' + title;
  const on = !stage.bypass;
  const power = toggle(name + ' › On', icon('power'), on, { cls: 'power', locked, title: on ? 'On. Click to turn off' : 'Off. Click to turn on', change: (v) => void setTool(target, stage.id, { bypass: v ? null : true }) });
  const chain = chainOf(target);
  const at = chain.findIndex((s) => s.id === stage.id);
  const delay = delayOf(stage, found);
  const printed = at < liveStart(chain);
  const marks = [
    printed ? h('span', { class: 'mark printed', title: 'This tool sits before a plug-in, so it is printed' }, icon('wait'), 'Printed') : null,
    delay ? h('span', { class: 'mark', title: 'Adds ' + (delay / 48).toFixed(delay % 48 ? 1 : 0) + ' ms. Playing along uses the path without it.' }, '+' + (delay / 48).toFixed(delay % 48 ? 1 : 0) + ' ms') : null,
  ];
  const tools = [
    canDiffer(target) ? listenButton(target, stage.id, 'diff', name + ' › Difference', 'Difference: hear only what it changes') : null,
    listenButton(target, stage.id, 'solo', name + ' › Solo', 'Solo this tool: hear it with the others passed by'),
    iconButton('auto', name + ' › Automation', () => hooks.showAutomation?.(target, stage.id), { cls: 'mini tool-auto', locked: !found.controls.some((c) => automationOf(target, stage, c).automate) }),
  ];
  const place = { target, stage, chain, at, locked };
  const items = [
    ...settingItems(stage), '-',
    ...(menuItems(place) || []),
    ['reset', 'Reset ' + title, 'reset'],
    ['up', 'Move earlier', 'chevR'],
    ['down', 'Move later', 'chevR'],
    '-',
    ['remove', 'Remove ' + title, 'minus'],
  ];
  const more = menu(name + ' › Settings and more', [icon('more')], items, (action) => {
    if (settingChosen(action, target, stage) || onMenu(action, place)) return;
    if (action === 'remove') void removeTool(target, stage.id);
    else if (action === 'reset') {
      const params = {};
      for (const control of found.controls) params[control.name] = null;
      for (const group of found.groups || []) {
        const items2 = stage.params?.[group.name] || [];
        if (items2.length) params[group.name] = items2.map((item) => ({ id: item.id, remove: true }));
      }
      void setTool(target, stage.id, { params, bypass: null, mix: null, scope: null, auto_level: null, out_db: null });
    } else {
      const to = action === 'up' ? at - 1 : at + 1;
      if (to >= 0 && to < chain.length) void edit([{ op: 'move', target, tool: stage.id, at: to }]);
    }
  }, { locked });
  const head = h('div', { class: 'tool-head' }, power,
    h('div', { class: 'th-title' },
      h('h3', null, h('button', { type: 'button', class: 'fold', 'aria-expanded': String(!folded), onclick: toggleFold }, title), h('span', { text: ' ' + sectionName(sectionOf(stage.fx)) })),
      h('div', { class: 'th-meta' }, whoChip(target, stage), marks)),
    h('span', { class: 'ch-grow' }),
    phone ? null : quickStates(target, stage, locked, name), phone ? null : tools, more);
  return phone ? [head, h('div', { class: 'tool-sub' }, quickStates(target, stage, locked, name), tools)] : [head];
}

function toolBody(ctx) {
  const { stage } = ctx;
  if (stage.fx === 'paw:eq') return eqSection(ctx);
  if (stage.fx === 'paw:comp') return compSection(ctx);
  if (stage.fx === 'paw:multiband') return multibandSection(ctx);
  return (panels[stage.fx] || genericSection)(ctx);
}

const summary = (target, stage, found) => {
  if (stage.bypass) return 'Off';
  if (stage.fx === 'paw:eq') {
    const bands = stage.params?.bands || [];
    return bands.length + (bands.length === 1 ? ' point' : ' points') + (bands[0] ? ' · from ' + fHz(bands[0].hz ?? 1000) : '');
  }
  const first = found.controls.find((c) => c.scale === 'linear' || c.scale === 'log');
  if (!first) return 'On';
  const value = valueOf(first, stage.params);
  return first.label + ' ' + (first.unit === 'Hz' ? fHz(value) : first.unit === 'dB' ? num(value) + ' dB' : Math.round(value * 100) / 100 + ' ' + first.unit);
};

// The controls every tool has, under All controls. On and off is the power key; automatic level has its own key.
function standardRows(target, stage, found, locked) {
  const name = channelName(target) + ' › ' + toolTitle(target, stage);
  const shown = table.standard.filter((c) => c.name === 'mix' || c.name === 'scope' || (c.name === 'out_db' && found.auto_level));
  return h('div', { class: 'all-block standard' }, h('div', { class: 'all-grid two' }, shown.map((c) => row(c, stage, {
    label: name + ' › ' + c.label, locked,
    live: (v) => liveSet(target, stage.id, c.name, typeof v === 'string' ? c.values.indexOf(v) : Number(v)),
    commit: (v) => void setTool(target, stage.id, { [c.name]: v }),
    ...automationOf(target, stage, c),
  }))));
}

export function toolCard(target, stage, context) {
  const found = toolDef(stage.fx);
  const locked = isLocked(target);
  const title = toolTitle(target, stage);
  if (!found) {
    return h('section', { class: 'tool', 'aria-label': String(stage.fx) }, h('div', { class: 'tool-head' }, h('div', { class: 'th-title' }, h('h3', { text: String(stage.fx) }), h('div', { class: 'th-meta' }, h('span', { class: 'mark', text: 'Not built here' })))));
  }
  const id = target + '/' + stage.id;
  const folded = view.fold[id] ?? context.foldByDefault(stage);
  const toggleFold = () => { view.fold[id] = !folded; context.redraw(); };
  const head = toolHead({ target, stage, found, locked, phone: context.phone, folded, toggleFold });
  const shared = { target, stage, def: playedDef(stage, found), locked, ui: view, phone: context.phone, all: Boolean(view.all[target]), redraw: context.redraw };
  const body = folded ? [h('p', { class: 'fold-summary', text: summary(target, stage, found) })] : [soundRows({ ...shared, def: found }), toolBody(shared)].flat();
  const under = folded ? null : below(shared);
  const offNote = stage.bypass && !folded ? h('p', { class: 'off-note', text: 'Off. The sound passes through unchanged. Your settings are kept.' }) : null;
  const sounds = folded ? null : toolSounds(target, stage, locked, title, context.redraw, playedDef(stage, found).controls);
  const standard = !folded && view.all[target] ? standardRows(target, stage, found, locked) : null;
  return h('section', { class: 'tool ' + sectionOf(stage.fx) + (stage.bypass ? ' is-off' : ''), 'aria-label': channelName(target) + ' › ' + title, 'data-tool': stage.id }, head, sounds, body, under, standard, offNote);
}

// A tool with several sounds offers them in the same list the machines have.
// The compressor's card already places its character picker inside its own layout to stay above the footer.
function toolSounds(target, stage, locked, title, redraw, controls) {
  if (stage.fx === 'paw:comp') return null;
  const found = soundsOf(shelfData.all, stage, controls);
  if (!found) return null;
  return soundList({
    key: 'tool:' + target + '/' + stage.id, label: channelName(target) + ' › ' + title + ' › Sound', current: found.current, locked, redraw,
    items: found.items.map((entry) => ({ value: entry.id, name: entry.name, line: entry.line || '', group: entry.under || '' })),
    pick: (chosen, browse) => void edit([soundOp(found.items.find((entry) => entry.id === chosen), target, stage)], { browse }),
  });
}

// ---- the parts around the tools ---------------------------------------------

export function banner(target) {
  const chain = chainOf(target);
  const items = [];
  if (isLocked(target)) {
    items.push(h('div', { class: 'banner locked', role: 'status' }, icon('lock'), h('p', null, h('b', { text: nameOf(target) + ' is locked.' }), ' Everything can be read. Nothing moves.'),
      pill('Unlock', () => void hooks.setLock?.(nameOf(target), false))));
  }
  if (chain.length && liveStart(chain) > 0 && chain.slice(0, liveStart(chain)).some((stage) => String(stage.fx).startsWith('paw:'))) {
    items.push(h('div', { class: 'banner plugin', role: 'status' }, icon('wait'), h('p', null, h('b', { text: 'You hear changes after the next render.' }), ' A plug-in follows these tools.'),
      pill('Render now', () => void hooks.startRender?.(false), { cls: 'strong' })));
  }
  if (!state.render && kindOf(target) === 'track') {
    items.push(h('div', { class: 'banner plugin', role: 'status' }, icon('wait'), h('p', { text: 'Render once to hear recordings, strings and plug-in instruments. Built-in synths play now.' })));
  }
  return items;
}

// The agent's latest change on this channel, with what it said why and a way back.
function agentCard(target, redraw) {
  const entries = state.journal || [];
  const entry = entries[entries.length - 1];
  if (!entry || entry.actor !== 'agent' || !String(entry.kind).startsWith('tools_') || !String(entry.target).split(', ').includes(target)) return null;
  if (Date.now() - Date.parse(entry.at) > 15 * 60000) return null;
  return h('div', { class: 'agent-card', role: 'status' }, h('span', { class: 'agent-glyph' }, icon('agent')),
    h('div', { class: 'agent-text' }, h('p', { class: 'why', text: entry.text })),
    h('div', { class: 'agent-acts' },
      pill('Show me', () => { view.all[target] = true; keep(); redraw(); }, { cls: 'agent' }),
      pill('Undo', () => document.getElementById('session-undo')?.click())));
}

function orderLine(target) {
  const items = listed(target, chainOf(target));
  const order = items.map(({ stage }) => SECTIONS.findIndex(([id]) => id === sectionOf(stage.fx)));
  // A machine alone is one block, which needs no line about its order.
  if (items.length === 1 && items[0].record) return null;
  if (items.every(({ stage }) => String(stage.fx).startsWith('paw:')) && order.every((v, i) => !i || v >= order[i - 1])) return null;
  return h('p', { class: 'chain-line', 'aria-label': 'Order of the tools' }, items.flatMap(({ stage, record }, i) => [
    i ? h('i', { 'aria-hidden': 'true', text: '→' }) : null,
    h('span', { class: String(stage.fx).startsWith('paw:') ? '' : 'plug', text: record ? machineName(record) : String(stage.fx).startsWith('paw:') ? toolTitle(target, stage) : 'Plug-in · ' + stage.fx }),
  ]));
}

function sendRows(target) {
  const song = state.song.song;
  const buses = Object.keys(song.returns || {});
  if (kindOf(target) !== 'track' || !buses.length) return [];
  const sends = holder(target)?.sends || {};
  const locked = isLocked(target);
  const spec = { name: 'db', label: 'Send', unit: 'dB', scale: 'linear', min: -60, max: 12, step: 0.5, default: -60 };
  return buses.map((bus) => {
    const value = Number.isFinite(Number(sends[bus])) ? Number(sends[bus]) : -60;
    const text = h('span', { class: 'slim-text', text: value <= -60 ? bus + ' off' : bus + ' at ' + num(value) + ' dB' });
    return h('li', { class: 'slim' }, h('span', { class: 'slim-name', text: 'Send' }), text,
      h('span', { class: 'slim-fader' }, fader(spec, value, {
        label: channelName(target) + ' › Send › ' + bus, locked,
        format: (v) => (v <= -60 ? 'off' : num(v) + ' dB'),
        live: (v) => { text.textContent = v <= -60 ? bus + ' off' : bus + ' at ' + num(v) + ' dB'; },
        commit: (v) => void edit([{ op: 'send', target, bus, db: v <= -60 ? null : v }]),
      })));
  });
}

// Every section keeps its add menu: a section with a tool names what is on and takes another.
function slims(target, paw, locked, sends) {
  const rows = SECTIONS.filter(([id]) => (id !== 'finish' || target === 'master') && (id !== 'more' || moreKinds().length))
    .map(([id, label]) => {
      const add = addMenu(target, id, locked);
      const on = paw.filter((stage) => sectionOf(stage.fx) === id).map((stage) => toolTitle(target, stage));
      return h('li', { class: 'slim' }, h('span', { class: 'slim-name', text: label }), h('span', { class: 'slim-text', text: on.join(' · ') || (add ? 'Off' : 'Arrives in a later release') }), add || h('span'));
    });
  return h('ul', { class: 'slims', 'aria-label': 'Add tools' }, rows, sends ? sendRows(target) : null);
}

function linkLine(target) {
  const links = connectionsOf(target);
  if (!links.length) return null;
  const text = links.map((link) => (link.from === target ? 'pushes ' + channelName(link.to) : 'listens to ' + channelName(link.from)));
  return h('button', { type: 'button', class: 'linkline', onclick: () => hooks.showWhoLowers?.(target) }, icon('link'), h('span', { text: [...new Set(text)].join(' · ') }), icon('chevR'));
}

function empty(target, locked) {
  const cards = ['paw:eq', 'paw:comp'].filter((kind) => toolDef(kind)).map((kind, i) => h('button', {
    type: 'button', class: 'add-card' + (i ? '' : ' first'), disabled: locked, onclick: () => void addTool(target, kind, firstSettings(kind, target)),
  }, icon(TOOL_ICON[kind]), h('b', { text: 'Add ' + toolDef(kind).label }), h('small', { text: kind === 'paw:eq' ? 'Shape the tone' : 'Even out loud and soft' })));
  const name = target === 'master' ? 'the mix' : channelName(target);
  // A return may name a preset chain instead of listing its stages; it changes the sound all the same.
  const preset = target.startsWith('return:') && typeof holder(target)?.chain === 'string' ? holder(target).chain.replace('builtin:', '') : '';
  const older = preset ? [{ fx: 'The ' + preset + ' preset' }] : chainOf(target).filter((stage) => !String(stage.fx).startsWith('paw:'));
  // Beside older effects the offer is small, so that their own controls below stay on the screen.
  return h('div', { class: 'empty-stage' + (older.length ? ' printed' : '') }, h('h3', { text: older.length ? (older.length === 1 ? 'An older effect is changing ' : 'Older effects are changing ') + name : 'Nothing is changing ' + name + ' yet' }),
    older.length ? h('p', { class: 'older', text: older.map((stage) => stage.fx).join(', ') + ', printed. It stays as it is' + (target.startsWith('return:') ? '.' : ': change it under ' + (target === 'master' ? 'Master chain' : 'Effects') + ' below.') + ' A new tool plays live after it.' }) : h('p', { text: 'Add a tool. It starts gentle, at the same loudness.' }),
    h('div', { class: 'adds' }, cards));
}

/** The Channel for one target, as a node to place in a pane. */
export function channelPanel(target, { compact = false, sends = true } = {}) {
  const root = h('div', { class: 'paw ch a', 'data-channel': target });
  const fill = () => {
    const restore = keepFocus(root);
    clear(root);
    root.append(...build(target, { compact, sends, redraw: fill }).flat().filter(Boolean));
    restore();
  };
  fill();
  return root;
}

function build(target, { compact, sends, redraw }) {
  if (!state.song || !holder(target)) return [h('p', { class: 'muted', text: 'Nothing to show here.' })];
  if (!table.ready) {
    void loadTable();
    const failed = tableError();
    return [h('p', { class: 'muted', role: 'status', text: failed ? 'The tools could not be read: ' + failed + ' Older effects and faders still work.' : 'Reading the tools…' }),
      failed ? pill('Try again', () => void loadTable(true)) : null];
  }
  const phone = phoneWidth();
  const locked = isLocked(target);
  const chain = chainOf(target);
  const paw = chain.filter((stage) => String(stage.fx).startsWith('paw:'));
  const title = channelName(target);
  const head = h('header', { class: 'ch-head' },
    h('span', { class: 'ch-dot', style: kindOf(target) === 'track' ? '--dot:var(--pm-tone-' + trackTone(nameOf(target)) + ')' : null }),
    h('h2', { text: target === 'master' ? 'Master' : nameOf(target), title: target === 'master' ? 'Master' : nameOf(target) }),
    h('span', { class: 'ch-grow' }),
    paw.length ? states(target, null, ['A', 'B'], title + ' › Channel › A and B', { locked, cls: 'ab' }) : null,
    paw.length && canDiffer(target) ? toggle(title + ' › Channel › Difference', [icon('diff'), phone ? null : h('span', { text: 'Difference' })], isListening(target, null, 'diff'), { cls: 'listen ch-diff', title: 'Hear only what the whole Channel changes', change: () => { toggleListening(target, null, 'diff'); hooks.renderAll?.(); } }) : null,
    iconButton('link', title + ' › Who lowers whom', () => hooks.showWhoLowers?.(target), { cls: 'mini who-lowers', title: 'Who lowers whom' }),
    channelMenu(target, locked));
  const instrument = kindOf(target) === 'track' ? instrumentCard(nameOf(target)) : null;
  const suggesting = view.suggest[target];
  if (suggesting) return [head, ...banner(target), suggestPanel(target, redraw), foot(target, locked, redraw)];

  const multiOpen = paw.some((stage) => stage.fx === 'paw:multiband');
  const foldByDefault = (stage) => {
    if (compact || inMachine(target, stage.id)) return true;
    if (phone) return view.section !== sectionOf(stage.fx) && !view.all[target];
    // With a multiband open the EQ folds, so the first view fits the screen.
    return multiOpen && stage.fx === 'paw:eq' && !view.all[target];
  };
  const context = { phone, redraw, foldByDefault };
  const plain = paw.map((stage) => toolCard(target, stage, context));
  const cards = machineBlocks(target, arrange(plain, paw, { target }) || plain, context);
  const levels = target === 'master' ? levelsCard() : null;
  const body = [...(paw.length ? cards : [empty(target, locked)]), levels, slims(target, paw, locked, sends), linkLine(target)];
  const phoneTabs = phone && paw.length ? seg(title + ' › Section', [['tone', 'Tone'], ['dyn', 'Dynamics'], ['more', 'More']], view.section, {
    cls: 'sections', pick: (id) => { view.section = id; view.fold = {}; keep(); redraw(); },
  }) : null;
  return [head, instrument, faceBlock(target, redraw), listenBanner(), ...banner(target), target === 'master' ? throughRow(redraw) : null, splitLine(target, chain) || orderLine(target), agentCard(target, redraw), ...body, phoneTabs, foot(target, locked, redraw)];
}

function foot(target, locked, redraw) {
  const all = Boolean(view.all[target]);
  return h('footer', { class: 'ch-foot' }, suggestMenu(target, locked, redraw),
    phoneWidth() && hooks.openShelf && !locked ? h('button', { type: 'button', class: 'pill', 'aria-label': channelName(target) + ' › Add from the shelf', onclick: () => hooks.openShelf(target) }, h('span', { text: '+ Add' })) : null,
    h('button', { type: 'button', class: 'pill', 'aria-pressed': String(all), 'aria-label': channelName(target) + ' › All controls', onclick: () => { view.all[target] = !all; if (!all) view.fold = {}; keep(); redraw(); } }, icon('sliders'), h('span', { text: all ? 'Fewer controls' : 'All controls' })));
}
