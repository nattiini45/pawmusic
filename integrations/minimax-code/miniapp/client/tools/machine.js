// A machine in the Channel: the channel's own tools shown as one block, with one big control over them,
// its starting points and its parts. The tools inside are the same cards as anywhere else.
import { h, state, track } from '/state.js';
import { hooks } from '/hooks.js';
import { rampValues, plays, knobRange, knobPositions, knobValues, partOf } from '../machine-values.mjs';
import { machineArt } from '/machine-art.js';
import { entryById, shelfData } from '/shelf-data.js';
import { fader, pill, toggle } from './controls.js';
import { soundList } from './sound-list.js';
import { browseDialog, machineSettings, saveDialog, startWith } from './settings.js';
import { icon } from './icons.js';
import { toNumber } from './format.js';
import { chainOf, channelName, def, edit, holder, isLocked, liveSet } from './store.js';
import { view } from './view.js';
import { startSuggest } from './suggest.js';

export const machinesOf = (target) => (holder(target)?.machines || []).filter((record) => shelfData.machines[record.machine]);

export const machineOf = (target, id) => machinesOf(target).find((record) => Object.values(record.tools || {}).includes(id)) || null;
export const inMachine = (target, id) => Boolean(machineOf(target, id));
export const machineName = (record) => shelfData.machines[record.machine].name;

const toolsOf = (target, record) => chainOf(target).filter((stage) => Object.values(record.tools || {}).includes(stage.id));
export const machineOn = (target, record) => toolsOf(target, record).some((stage) => !stage.bypass);

// What asking for the machine again needs so that something plays: at 0% the big control has nothing to
// put back, and with every part switched off the starting point says which ones to take.
function wake(record) {
  const definition = shelfData.machines[record.machine];
  if (!definition.knobs) return record.amount > 0 ? {} : { amount: definition.default_amount };
  if (Object.values(record.on || {}).some(Boolean)) return {};
  return { parts: Object.fromEntries((definition.characters[record.character]?.on || []).map((part) => [part, true])) };
}

export function switchMachine(target, record, on) {
  void edit(on ? [{ op: 'machine', target, machine: record.machine, id: record.id, ...wake(record) }]
    : toolsOf(target, record).map((stage) => ({ op: 'set', target, tool: stage.id, bypass: true })));
}

/** A channel's effects as they are listed: each one, and each machine once where its first tool stands. */
export function listed(target, stages) {
  const seen = new Set();
  return stages.flatMap((stage, index) => {
    const record = machineOf(target, stage.id);
    if (!record) return [{ stage, index }];
    if (seen.has(record.id)) return [];
    seen.add(record.id);
    return [{ stage, index, record }];
  });
}

const percent = (name, label, max) => ({ name, label, unit: '%', scale: 'linear', min: 0, max, step: 1, default: 100 });

// The knob is heard while it turns: the same values the server will save, sent to the tools that are playing.
function hear(target, record, definition, amount, shares) {
  const character = definition.characters[record.character];
  if (!character) return;
  for (const part of definition.parts) {
    const id = record.tools?.[part.id];
    const found = def(part.tool);
    if (!id || !found) continue;
    const share = shares[part.id] ?? 100;
    for (const [path, value] of Object.entries(rampValues(character[part.id], amount, share))) liveSet(target, id, path, toNumber({}, value));
    liveSet(target, id, 'bypass', plays(amount, share) ? 0 : 1);
  }
}

/** A machine's knobs heard while one turns. Parts the machine has off stay off. */
function hearKnobs(target, record, definition, positions, turned) {
  const bus = target.startsWith('return:');
  for (const part of definition.parts) {
    const id = record.tools?.[part.id];
    if (!id || !record.on?.[part.id] || !chainOf(target).some((stage) => stage.id === id)) continue;
    const moves = partOf(definition, record.character, part).knobs;
    if (!moves[turned]) continue;
    const fixed = bus ? part.return?.set || {} : {};
    for (const [path, value] of Object.entries(knobValues(definition, { [turned]: moves[turned] }, positions))) {
      if (!(path in fixed)) liveSet(target, id, path.replace(/^@/, ''), toNumber({}, value));
    }
    liveSet(target, id, 'bypass', 0);
  }
  if (definition.knobs.find((knob) => knob.id === turned)?.trim) {
    const last = definition.parts.filter((part) => record.on?.[part.id] && part.auto_level !== false)
      .map((part) => chainOf(target).find((stage) => stage.id === record.tools?.[part.id])).findLast(Boolean);
    if (last) liveSet(target, last.id, 'out_db', positions[turned]);
  }
}

// The parts a knob moves, as the machine's starting point has them.
const movedBy = (definition, record, knob) => definition.parts.filter((part) => partOf(definition, record.character, part).knobs[knob]);
const playing = (target, record, part) => chainOf(target).some((stage) => stage.id === record.tools?.[part] && !stage.bypass);

function knobFaces(target, record, definition, { locked, title, change }) {
  const positions = knobPositions(definition, record);
  // A knob this starting point has nothing for is not shown (Clean lows without a drive).
  return definition.knobs.filter((knob) => knob.trim || movedBy(definition, record, knob.id).length).map((knob) => {
    const [min, max] = knobRange(knob);
    const spec = { name: knob.id, label: knob.name, unit: knob.unit || '', scale: 'linear', min, max, step: knob.unit === 'dB' ? 0.5 : 1, default: knob.default ?? 50 };
    const format = (value) => (knob.unit === 'dB' ? (value > 0 ? '+' : '') + Math.round(value * 10) / 10 + ' dB' : String(Math.round(value)));
    const text = h('b', { class: 'ctl-value', text: format(positions[knob.id]) });
    const moved = movedBy(definition, record, knob.id);
    const idle = !knob.trim && moved.length && !moved.some((part) => playing(target, record, part.id));
    const slide = fader(spec, positions[knob.id], {
      label: title + ' › ' + knob.name, locked, format,
      live: (value) => { text.textContent = format(value); hearKnobs(target, record, definition, { ...positions, [knob.id]: value }, knob.id); },
      commit: (value) => change({ knobs: { [knob.id]: value } }),
    });
    return h('div', { class: 'ctl machine-part', 'data-control': knob.id, title: knob.help },
      h('div', { class: 'ctl-top' }, h('span', { class: 'ctl-label', text: knob.name }), text), h('div', { class: 'ctl-line' }, slide),
      idle ? h('small', { class: 'muted', text: 'Turning it switches ' + moved[0].name + ' on' }) : null);
  });
}

function partSwitches(target, record, definition, { locked, title, change }) {
  return h('div', { class: 'machine-switches', role: 'group', 'aria-label': title + ' › Parts' }, definition.parts.filter((part) => !part.with).map((part) =>
    toggle(title + ' › ' + part.name, h('span', { text: part.name }), playing(target, record, part.id),
      { cls: 'machine-switch', locked, title: part.help, change: (next) => change({ parts: { [part.id]: next } }) })));
}

// What this machine is for, said where the channel is something else.
function suited(target, definition, locked) {
  if (!target.startsWith('track:')) return null;
  const id = target.slice(6);
  const held = track(id);
  if (held?.kind === 'stem') return definition.on_recording ? h('p', { class: 'muted machine-note', text: definition.on_recording }) : null;
  const wanted = definition.instrument && entryById(definition.instrument);
  if (!wanted || held?.engine?.bank === wanted.engine.bank) return null;
  return h('div', { class: 'machine-note' }, pill('Use the ' + wanted.name.toLowerCase(), () => void hooks.useInstrument?.(wanted, id), { locked, label: channelName(target) + ' › Use the ' + wanted.name.toLowerCase() }));
}

// pawmusic's starting points and his own saved ones, as one list.
function starts(target, record, definition, { locked, title, id, redraw }) {
  const mine = machineSettings(record.machine);
  const items = [
    ...mine.list.map((item) => ({ value: 's:' + item.id, name: item.name, line: item.notes || (definition.characters[item.character]?.name ? 'From ' + definition.characters[item.character].name : ''), group: 'Yours', starts: mine.start === item.id })),
    ...Object.entries(definition.characters).map(([key, character]) => ({ value: 'c:' + key, name: character.name, line: character.line, group: character.group, starts: mine.start === key })),
  ];
  const own = record.setting && mine.list.some((item) => item.id === record.setting) ? 's:' + record.setting : '';
  const current = own || 'c:' + record.character;
  const value = current.slice(2);
  const isStart = mine.start === value;
  const foot = h('div', { class: 'sounds-acts' },
    pill('Save as yours…', () => saveDialog(target, null, { id: record.id, kind: record.machine, name: definition.name }), { locked, label: title + ' › Save as yours' }),
    mine.list.length ? pill('Rename or delete…', () => browseDialog(target, null, { kind: record.machine, name: definition.name }), { label: title + ' › Rename or delete yours' }) : null,
    h('button', { type: 'button', class: 'pill sounds-start', 'aria-pressed': String(isStart), 'aria-label': title + ' › New ones start with this', disabled: locked,
      title: isStart ? 'New ' + definition.name + ' machines start with this sound' : 'Start new ' + definition.name + ' machines with this sound', onclick: () => void startWith(record.machine, isStart ? '' : value) },
      icon('star'), h('span', { text: 'New ones start with this' })));
  return soundList({
    key: id, label: title + ' › Starting points', current, items, locked, redraw, foot,
    pick: (chosen, browse) => void edit([chosen.startsWith('s:')
      ? { op: 'use', target, setting: chosen.slice(2) }
      : { op: 'machine', target, machine: record.machine, id: record.id, character: chosen.slice(2) }], { browse }),
  });
}

// The one big control and a share for each part.
function oneControl(target, record, definition, { locked, title, id, change }) {
  const shares = { ...record.parts };
  const readout = h('b', { class: 'machine-value', text: Math.round(record.amount) + '%' });
  const big = fader(percent('amount', definition.name, 100), record.amount, {
    label: title, locked, cls: 'machine-big',
    live: (value) => { readout.textContent = Math.round(value) + '%'; hear(target, record, definition, value, shares); },
    commit: (value) => change({ amount: value }),
  });
  const present = new Set(chainOf(target).map((stage) => stage.id));
  const parts = definition.parts.filter((part) => part.id in (record.tools || {})).map((part) => {
    // A tool taken out by hand stays out; moving its part asks for it back.
    const gone = !present.has(record.tools[part.id]);
    const value = gone ? 0 : record.parts?.[part.id] ?? 100;
    const text = h('b', { class: 'ctl-value', text: gone ? 'Taken out' : Math.round(value) + '%' });
    const slide = fader(percent(part.id, part.name, 200), value, {
      label: title + ' › ' + part.name, locked,
      live: (next) => { text.textContent = Math.round(next) + '%'; shares[part.id] = next; hear(target, record, definition, record.amount, shares); },
      commit: (next) => change({ parts: { [part.id]: next } }),
    });
    return h('div', { class: 'ctl machine-part', 'data-control': part.id, title: part.help }, h('div', { class: 'ctl-top' }, h('span', { class: 'ctl-label', text: part.name }), text), h('div', { class: 'ctl-line' }, slide));
  });
  return [h('div', { class: 'machine-main' }, h('div', { class: 'ctl-top' }, h('span', { class: 'ctl-label', text: definition.name }), readout), big),
    h('div', { class: 'machine-parts' }, parts)];
}

function face(target, record, definition, cards, redraw) {
  const locked = isLocked(target);
  const title = channelName(target) + ' › ' + definition.name;
  const id = target + '/' + record.id;
  const change = (fields) => void edit([{ op: 'machine', target, machine: record.machine, id: record.id, ...fields }]);
  const open = Boolean(view.fold['open:' + id]);
  const on = machineOn(target, record);
  const context = { locked, title, id, change };
  const listen = definition.listen ? h('div', { class: 'machine-listen' },
    pill('Listen and set', () => startSuggest(target, definition.listen, redraw), { locked, label: title + ' › Listen and set' }),
    h('small', { class: 'muted', text: definition.listen_note })) : null;
  const body = definition.knobs
    ? [listen, h('div', { class: 'machine-parts' }, knobFaces(target, record, definition, context)), partSwitches(target, record, definition, context)]
    : oneControl(target, record, definition, context);
  return h('section', { class: 'machine' + (on ? '' : ' is-off'), 'aria-label': title, 'data-machine': record.id, 'data-tool': record.id },
    h('header', { class: 'machine-head' }, h('span', { class: 'machine-art' }, machineArt(record.machine, record.amount)),
      h('div', { class: 'machine-title' }, h('h3', { text: definition.name }),
        h('p', { class: on ? 'muted' : 'muted off-note', text: on ? 'on ' + channelName(target) : 'Off on ' + channelName(target) + '. Settings kept.' })),
      toggle(title + ' › On', icon('power'), on, { cls: 'power', locked, title: on ? 'On. Click to turn off' : 'Off. Click to turn on', change: (next) => switchMachine(target, record, next) })),
    suited(target, definition, locked),
    h('div', { class: 'machine-starts' }, h('span', { class: 'ctl-label', text: 'Starting points' }), starts(target, record, definition, { locked, title, id, redraw })),
    body,
    h('div', { class: 'machine-acts' },
      h('button', { type: 'button', class: 'pill', 'aria-expanded': String(open), 'aria-label': title + ' › Its tools', onclick: () => { view.fold['open:' + id] = !open; redraw(); } }, h('span', { text: open ? 'Hide its tools' : cards.length === 1 ? 'Its tool' : 'Its ' + cards.length + ' tools' })),
      pill('Remove ' + definition.name, () => change({ remove: true }), { locked, label: title + ' › Remove' })),
    open ? h('div', { class: 'machine-tools' }, cards) : null);
}

/** The Channel's cards with each machine's tools gathered into its block, where the first of them stood. */
export function machineBlocks(target, cards, { redraw }) {
  if (!state.song) return cards;
  let list = cards;
  for (const record of machinesOf(target)) {
    const ids = new Set(Object.values(record.tools || {}));
    const own = list.filter((card) => ids.has(card.dataset?.tool));
    if (!own.length) continue;
    const block = face(target, record, shelfData.machines[record.machine], own, redraw);
    const at = list.indexOf(own[0]);
    list = list.flatMap((card, index) => (index === at ? [block] : own.includes(card) ? [] : [card]));
  }
  return list;
}
