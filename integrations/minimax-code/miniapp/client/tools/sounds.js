// The choices between a tool's sounds, on the face of its card: a plain name for each, and one line on what
// is heard under the one that plays.
import { h, state } from '/state.js';
import { menu, seg } from './controls.js';
import { following, nameOf, valueOf } from './format.js';
import { icon } from './icons.js';
import { setParams, toolTitle, channelName } from './store.js';

const EARLIER = 'earlier';

/** The choice between this version of a tool and the one before it, if the tool has one. */
const versionChoice = (def) => def.controls.find((c) => c.lines && c.values?.includes(EARLIER));

/** Whether the stage plays a version from before the one the table describes. */
export function playsEarlier(stage, def) {
  if (stage.v) return stage.v < def.version;
  return (stage.sound ?? state.song?.song?.sound ?? 1) < def.since;
}

/** The value of a sound choice that is heard now. */
export const soundOf = (stage, def, control) => (control.values.includes(EARLIER) && playsEarlier(stage, def) ? EARLIER : valueOf(control, stage.params));

/** The definition as this stage plays it: under `earlier` some controls start from other values. */
export function playedDef(stage, def) {
  const control = versionChoice(def);
  if (!control || soundOf(stage, def, control) !== EARLIER) return def;
  const from = def.earlier_defaults || {};
  return { ...def, controls: def.controls.map((c) => (c.name in from ? { ...c, default: from[c.name] } : c)), delay_samples: def.delays?.[EARLIER] ?? def.delay_samples };
}

/** How many samples of delay the stage adds with the sound it plays. */
export function delayOf(stage, def) {
  const control = versionChoice(def);
  return (control && def.delays?.[soundOf(stage, def, control)]) ?? def.delay_samples ?? 0;
}

/** One choice between sounds: its label, the picker, and the line of the one that plays. */
export function soundRow({ target, stage, def, locked }, listed) {
  const control = following(listed, def, stage.params);
  const now = soundOf(stage, def, control);
  const name = channelName(target) + ' › ' + toolTitle(target, stage) + ' › ' + control.label;
  const items = control.values.map((v) => [v, nameOf(control, v)]);
  const pick = (v) => { if (v !== now) void setParams(target, stage.id, { [control.name]: v }); };
  // More than a handful don't sit side by side.
  const picker = items.length <= 4 ? seg(name, items, now, { cls: 'small', locked, pick })
    : menu(name + ': ' + nameOf(control, now), [h('span', { text: nameOf(control, now) }), icon('chev')], items.map(([v, text], i) => [v, text, null, control.lines[i]]), pick, { cls: 'types', locked });
  return h('div', { class: 'sound-choice' },
    h('span', { class: 'ctl-label', title: control.help, text: control.label }),
    picker,
    h('p', { class: 'muted', text: control.lines[control.values.indexOf(now)] }));
}

// The compressor's card has its own place for its character, where the picture still fits above the footer.
const placedByTheCard = (stage, control) => stage.fx === 'paw:comp' && control.name === 'character';

export function soundRows(shared) {
  const { stage, def } = shared;
  const rows = def.controls.filter((c) => c.lines && !placedByTheCard(stage, c));
  // The choice between a tool's versions first, then its tunings.
  return [...rows].sort((a, b) => b.values.includes(EARLIER) - a.values.includes(EARLIER)).map((c) => soundRow(shared, c));
}
