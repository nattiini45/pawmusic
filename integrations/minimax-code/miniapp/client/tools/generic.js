// Every other tool, drawn from its table entry: a few main controls, a lowering meter where the tool
// reports one, and all controls on demand. A tool that arrives later needs no code here.
import { h } from '/state.js';
import { fader, row, iconButton, seg } from './controls.js';
import { following, formatFor, valueOf, word } from './format.js';
import { metersOf } from './meters.js';
import { setParams, setItem, liveSet, edit, toolTitle, channelName, automationOf } from './store.js';
import { autoLevel } from './auto-level.js';
import { reductionBar } from './dyn.js';
import { keyPicker } from './keys.js';
import { soundOf } from './sounds.js';

export function genericSection({ target, stage, def, locked, all }) {
  const name = channelName(target) + ' › ' + toolTitle(target, stage);
  const params = stage.params || {};
  const live = (control, path) => (v) => liveSet(target, stage.id, path, typeof v === 'string' ? control.values.indexOf(v) : Number(v));
  const commit = (field) => (v) => void setParams(target, stage.id, { [field]: v });
  // What can be moved while the song plays comes first; the table's own order settles the rest.
  const continuous = def.controls.filter((c) => c.scale === 'linear' || c.scale === 'log');
  // A choice between sounds has its own row on the card, so it is not the quick pick as well. All controls lists it.
  const listed = def.controls.filter((c) => !c.lines);
  const playable = (c) => c.automatable && !c.structural;
  const main = [...continuous.filter(playable), ...continuous.filter((c) => !playable(c))].slice(0, 4);
  const kind = listed.find((c) => c.scale === 'choice' && c.values?.length > 1 && c.values.length <= 5);
  const choice = kind ? seg(name + ' › ' + kind.label, kind.values.map((v) => [v, word(v)]), valueOf(kind, params), { cls: 'small', locked, pick: commit(kind.name) }) : null;
  // A tool's voice is what it is, so it is picked up top however many there are.
  const lead = def.controls[0];
  const voice = !all && !choice && lead?.name === 'voice'
    ? row(lead, params, { label: name + ' › ' + lead.label, locked, commit: commit(lead.name), ...automationOf(target, stage, lead) }) : null;
  const quick = h('div', { class: 'quick-row' }, main.map((c) => {
    const format = formatFor(c);
    const out = h('b', { text: format(valueOf(c, params)) });
    return h('div', { class: 'dyn-ctl' }, h('span', { class: 'ctl-label', title: c.help, text: c.label }), out,
      fader(c, valueOf(c, params), { label: name + ' › ' + c.label, locked, live: (v) => { out.textContent = format(v); live(c, c.name)(v); }, commit: commit(c.name) }));
  }));
  const meter = (def.meters || []).includes('reduction_db')
    ? reductionBar(name + ' › Gain reduction', () => { const m = metersOf(target, stage.id); return m ? m.reduction_db ?? null : null; }, 'slimbar') : null;
  const bar = meter ? h('div', { class: 'gr compact' }, h('div', { class: 'gr-top' }, h('span', { text: 'Lowering' }), meter.value), meter.canvas) : null;
  const listens = def.key && (stage.key || all) ? keyPicker({ target, stage, locked, label: name + ' › Listens to', current: stage.key, set: (key) => void edit([{ op: 'set', target, tool: stage.id, key }]) }) : null;
  let rows = null;
  if (all) {
    const groups = (def.groups || []).flatMap((group) => (params[group.name] || []).map((item, i) => h('div', { class: 'band-card' },
      h('div', { class: 'bc-head' }, h('b', { text: word(group.name) + ' ' + (i + 1) }), iconButton('minus', name + ' › ' + word(group.name) + ' ' + (i + 1) + ' › Remove', () => void setItem(target, stage.id, group.name, { id: item.id, remove: true }), { locked })),
      group.controls.map((c) => row(c, item, { label: name + ' › ' + word(group.name) + ' ' + (i + 1) + ' › ' + c.label, locked, live: live(c, group.name + '.' + item.id + '.' + c.name), commit: (v) => void setItem(target, stage.id, group.name, { id: item.id, [c.name]: v }), ...automationOf(target, stage, c, group.name + '.' + item.id + '.' + c.name) })))));
    rows = h('div', { class: 'all-block' }, groups.length ? h('div', { class: 'all-grid bands' }, groups) : null,
      h('div', { class: 'all-grid two' }, def.controls.map((c) => row(following(c, def, params), c.lines ? { [c.name]: soundOf(stage, def, c) } : params, { label: name + ' › ' + c.label, locked, live: live(c, c.name), commit: commit(c.name), ...automationOf(target, stage, c) }))));
  }
  const top = def.auto_level ? h('div', { class: 'mode-row' }, choice || h('span'), autoLevel({ target, stage, locked, label: name })) : choice;
  return [top, voice, bar, quick, listens, rows].filter(Boolean);
}
