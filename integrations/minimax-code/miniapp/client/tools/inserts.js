// Every effect of one channel, reached from its Mixer strip: the strip's slots, the add menu, and one effect alone
// with its controls. Built-in tools are edited as on the Channel; older effects by their own settings.
import { state, h, setStatus } from '/state.js';
import { hooks } from '/hooks.js';
import { fxData, ensureFxData, writeTrackFx, schemaEntry } from '/fx.js';
import { move, moveMaster, prepare } from '/classic-live.js';
import { queueMasterWrite } from '/songEdits.js';
import { writeReturns } from '/returns.js';
import { trackTone } from '/controls.js';
import { menu, toggle, iconButton, pill, row } from './controls.js';
import { icon } from './icons.js';
import {
  table, loadTable, holder, isLocked, kindOf, nameOf, channelName, stageName, setTool, addTool, removeTool,
} from './store.js';
import { view, keep } from './view.js';
import { SECTIONS, toolCard, banner, firstSettings } from './channel.js';
import { listed, machineOf, machineName, machineOn, switchMachine, machineBlocks } from './machine.js';
import { openSheet, openEffectSheet, onPhone, closeSheet } from './sheet.js';

const isPaw = (stage) => String(stage?.fx).startsWith('paw:');
const chainKey = (target) => (target.startsWith('return:') ? 'chain' : 'fx');

/** The preset a return names instead of listing its effects, or ''. */
export const presetName = (target) => {
  const chain = holder(target)?.[chainKey(target)];
  return typeof chain === 'string' ? chain : '';
};

/** The effects of a channel in the order they play; null while a preset's effects are still being read. */
export function stagesOf(target) {
  const preset = presetName(target);
  if (preset) return (fxData.presets || []).find((item) => item?.name === preset)?.chain || null;
  const chain = holder(target)?.[chainKey(target)];
  return Array.isArray(chain) ? chain : [];
}

/** Reads what the strips and the add menu need, once. */
export function loadInserts(redraw) {
  if (!table.ready) void loadTable();
  if (!fxData.attempted) void ensureFxData().then(redraw);
}

const repaint = () => hooks.renderAll?.();
const said = (what) => (error) => setStatus(what + ': ' + (error?.message || 'unknown error'), true);

// Older effects are saved as a whole chain, the way the Inspector and the Master pane save them.
function writeChain(target, chain, options = {}) {
  const songId = state.songId;
  if (kindOf(target) === 'track') void writeTrackFx(nameOf(target), chain, options).then(repaint);
  else if (target === 'master') {
    queueMasterWrite(songId, { fx: chain }, { onSuccess: repaint, onError: (error) => { said('The master effects were not changed')(error); repaint(); } });
  } else {
    // The strip's own save also tells Live, which plays built-in returns from a measurement of their chain.
    void writeReturns({ [nameOf(target)]: { chain, gain_db: Number(holder(target)?.gain_db) || 0 } }, { refresh: repaint });
  }
  repaint();
}

const copy = (target) => JSON.parse(JSON.stringify(stagesOf(target) || []));

function setStage(target, index, change) {
  const chain = copy(target);
  if (!chain[index] || isLocked(target)) return;
  change(chain[index]);
  writeChain(target, chain);
}

function setOn(target, index, on) {
  const stage = stagesOf(target)?.[index];
  if (!stage || isLocked(target)) return;
  if (isPaw(stage) && stage.id && !presetName(target)) void setTool(target, stage.id, { bypass: on ? null : true });
  else setStage(target, index, (next) => { if (on) delete next.bypass; else next.bypass = true; });
}

function removeStage(target, index) {
  const stage = stagesOf(target)?.[index];
  if (!stage || isLocked(target)) return;
  closeSheet();
  if (isPaw(stage) && stage.id && !presetName(target)) {
    void removeTool(target, stage.id);
    return;
  }
  const chain = copy(target);
  const stageOrder = chain.map((_, i) => i);
  chain.splice(index, 1);
  stageOrder.splice(index, 1);
  writeChain(target, chain, { stageOrder });
}

async function addEffect(target, kind) {
  if (isLocked(target)) return;
  if (kind.startsWith('paw:')) {
    const result = await addTool(target, kind, firstSettings(kind, target));
    const chain = stagesOf(target) || [];
    const index = chain.findLastIndex((stage) => stage.fx === kind);
    if (result && index >= 0) openEffectSheet(target, index, addLabel(target));
    return;
  }
  const chain = copy(target);
  chain.push({ fx: kind });
  writeChain(target, chain);
  openEffectSheet(target, chain.length - 1, addLabel(target));
}

// ---- the strip ------------------------------------------------------------

/** What a channel's strip lists, with each machine as one; a preset still being read lists nothing. */
export const slotsOf = (target) => listed(target, stagesOf(target) || []);

/** The place on the strip of the effect at this index of the chain, counted from 1. */
export function slotNumber(target, index) {
  const stage = stagesOf(target)?.[index];
  const record = stage && machineOf(target, stage.id);
  return slotsOf(target).findIndex((slot) => (record ? slot.record === record : slot.index === index)) + 1;
}

const addLabel = (target) => 'Add effect to ' + channelName(target);

function addItems(target) {
  const items = [];
  for (const [section, sectionLabel, kinds] of SECTIONS) {
    if (section === 'finish' && target !== 'master') continue;
    const listed = section === 'more' ? [...table.defs.keys()].filter((kind) => !SECTIONS.some(([, , known]) => known.includes(kind))) : kinds;
    for (const kind of listed) {
      const def = table.defs.get(kind);
      if (def && def.status === 'ready') items.push([kind, def.label, null, sectionLabel]);
    }
  }
  const older = (fxData.schema || []).map((entry) => [entry.fx, entry.fx, null, 'Older effect']);
  return items.length && older.length ? [...items, '-', ...older] : [...items, ...older];
}

/** The slots of one strip: each effect with its on/off dot and its name, then the add key. */
export function stripSlots(target) {
  const stages = stagesOf(target);
  const locked = isLocked(target);
  const short = nameOf(target);
  if (!stages) return [h('div', { class: 'slot on' }, h('span', { class: 'slot-name', text: presetName(target).replace('builtin:', '') }))];
  const slots = slotsOf(target).map(({ stage, index, record }, position) => {
    const on = record ? machineOn(target, record) : !stage.bypass;
    const name = record ? machineName(record) : stageName(target, stage);
    const slot = h('div', { class: 'slot fx ' + (on ? 'on' : 'off') });
    const power = h('button', {
      type: 'button', class: 'fx-power', disabled: locked, 'aria-pressed': String(on), 'aria-label': short + ' effect ' + (position + 1) + ' ' + name + ' on',
      title: (on ? 'On. Turn off ' : 'Off. Turn on ') + name,
      onclick: () => {
        const next = power.getAttribute('aria-pressed') !== 'true';
        power.setAttribute('aria-pressed', String(next));
        slot.classList.toggle('on', next);
        slot.classList.toggle('off', !next);
        if (record) switchMachine(target, record, next);
        else setOn(target, index, next);
      },
    }, h('span', { class: 'slot-dot' }));
    const label = 'Open ' + short + ' effect ' + (position + 1) + ': ' + name;
    slot.append(power, h('button', { type: 'button', class: 'fx-open', 'aria-label': label, title: 'Open ' + name, onclick: () => openEffectSheet(target, index, label) },
      h('span', { class: 'slot-name', text: name })));
    return slot;
  });
  slots.push(menu(addLabel(target), [h('span', { 'aria-hidden': 'true', text: '+' })], () => addItems(target), (kind) => void addEffect(target, kind), { cls: 'slot-add', locked }));
  return slots;
}

/** How many rows the tallest strip needs, so pan, mute and solo line up across the strips. */
export const slotRows = (targets) => 1 + Math.max(0, ...targets.map((target) => (stagesOf(target) ? slotsOf(target).length : 1)));

// ---- one effect alone -----------------------------------------------------

const UNITS = { db: 'dB', ms: 'ms', hz: 'Hz', seconds: 's', s: 's' };

function specOf(param, value) {
  const suffix = /_(db|ms|hz|seconds|s)$/.exec(param.name);
  const words = (suffix ? param.name.slice(0, suffix.index) : param.name).replace(/_/g, ' ');
  const base = { name: param.name, label: words.charAt(0).toUpperCase() + words.slice(1), unit: suffix ? UNITS[suffix[1]] : '', help: '' };
  if (param.type === 'boolean') return { ...base, scale: 'switch', default: param.default };
  if (param.type === 'enum') return { ...base, scale: 'choice', values: param.options, default: Math.max(0, param.options.indexOf(param.default)) };
  const given = Number.isFinite(Number(value)) ? Number(value) : Number(param.default);
  const min = Math.min(Number(param.min), given);
  const max = Math.max(Number(param.max), given);
  return { ...base, scale: base.unit === 'Hz' && min > 0 ? 'log' : 'linear', min, max, step: Number(param.step) || 0.1, default: Number(param.default) };
}

function olderCard(target, stage, index) {
  const locked = isLocked(target);
  const name = channelName(target) + ' › ' + stage.fx;
  const schema = schemaEntry(stage.fx);
  const on = !stage.bypass;
  const head = h('div', { class: 'tool-head' },
    toggle(name + ' › On', icon('power'), on, { cls: 'power', locked, title: on ? 'On. Click to turn off' : 'Off. Click to turn on', change: (v) => setOn(target, index, v) }),
    h('div', { class: 'th-title' }, h('h3', { text: stage.fx }), h('div', { class: 'th-meta' }, h('span', { class: 'mark', text: 'Older effect' }))),
    h('span', { class: 'ch-grow' }));
  const params = (schema?.params || []).filter((param) => param.type !== 'string');
  if (kindOf(target) === 'track' && !locked) prepare(nameOf(target), index);
  const body = !fxData.schema ? h('p', { class: 'muted', role: 'status', text: fxData.error || 'Reading the effect settings…' })
    : !params.length ? h('p', { class: 'muted', text: stage.fx + ' has no settings.' })
      : h('div', { class: 'all-block' }, h('div', { class: 'all-grid two' }, params.map((param) => {
        const spec = specOf(param, stage[param.name]);
        const track = kindOf(target) === 'track' ? nameOf(target) : null;
        return row(spec, stage, {
          label: name + ' › ' + spec.label, locked,
          live: track ? (v) => move(track, index, param.name, v) : kindOf(target) === 'master' ? (v) => moveMaster(index, param.name, v) : undefined,
          commit: (v) => setStage(target, index, (next) => { if (v === null) delete next[param.name]; else next[param.name] = v; }),
        });
      })));
  const note = stage.bypass ? h('p', { class: 'off-note', text: 'Off. The sound passes through unchanged. Your settings are kept.' }) : null;
  return h('section', { class: 'tool older' + (stage.bypass ? ' is-off' : ''), 'aria-label': name }, head, body, note);
}

/** One effect of a channel with all it can be set to; null once it is gone. */
export function effectPanel(target, index, redraw) {
  if (!state.song || !holder(target)) return null;
  const stages = stagesOf(target);
  if (stages && !stages[index]) return null;
  if (!table.ready) void loadTable();
  if (!fxData.attempted) void ensureFxData().then(redraw);
  const stage = stages?.[index];
  const record = stage && machineOf(target, stage.id);
  const root = h('div', { class: 'paw ch a fx-one', 'data-channel': target, 'data-effect-panel': target + '/' + index });
  const head = h('header', { class: 'ch-head' },
    h('span', { class: 'ch-dot', style: kindOf(target) === 'track' ? '--dot:var(--pm-tone-' + trackTone(nameOf(target)) + ')' : null }),
    h('h2', { text: channelName(target) + (stage ? ' › ' + (record ? machineName(record) : stageName(target, stage)) : '') }));
  const whole = pill('Whole Channel', () => openSheet(target), { label: channelName(target) + ' › Whole Channel' });
  if (record) {
    const context = { phone: onPhone(), redraw, foldByDefault: () => true };
    const cards = table.ready ? stages.filter((item) => machineOf(target, item.id) === record).map((item) => toolCard(target, item, context)) : [];
    root.append(head, ...banner(target), ...machineBlocks(target, cards, context), h('footer', { class: 'ch-foot' }, whole));
    return root;
  }
  const paw = stage && isPaw(stage);
  const card = !stage || (paw && !table.ready) ? h('p', { class: 'muted', role: 'status', text: 'Reading the effect…' })
    : paw ? toolCard(target, stage, { phone: onPhone(), redraw, foldByDefault: () => false })
      : olderCard(target, stage, index);
  const all = Boolean(view.all[target]);
  const foot = h('footer', { class: 'ch-foot' },
    whole,
    h('span', { class: 'ch-grow' }),
    paw ? h('button', { type: 'button', class: 'pill', 'aria-pressed': String(all), 'aria-label': channelName(target) + ' › All controls', onclick: () => { view.all[target] = !all; keep(); redraw(); } }, icon('sliders'), h('span', { text: all ? 'Fewer controls' : 'All controls' })) : null,
    iconButton('minus', channelName(target) + ' › Remove ' + (stage ? stageName(target, stage) : 'effect'), () => removeStage(target, index), { locked: isLocked(target) || !stage }));
  root.append(head, ...banner(target), card, foot);
  return root;
}
