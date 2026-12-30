// On a phone the Channel comes up as a sheet over the arrangement, so a tap on a track shows its
// tools where the thumb already is. Who lowers whom and Balance come up the same way over the Mixer.
import '../vendor/ui-sdk/browser/web/drawer.js';
import { h, state } from '/state.js';
import { icon } from './icons.js';
import { channelPanel } from './channel.js';
import { effectPanel, stagesOf, slotNumber } from './inserts.js';
import { machineOf } from './machine.js';
import { keepFocus, holdForMenu } from './focus.js';
import { channelName, holder } from './store.js';

let sheet = null;
let mixerSheet = null;

export const onPhone = () => Boolean(globalThis.window?.matchMedia?.('(max-width: 700px)').matches);

// The transport's own play key says whether the song runs; the sheet's copy follows it.
function playButton() {
  const main = document.getElementById('play');
  const button = h('button', { type: 'button', class: 'mini sheet-play', onclick: () => main?.click() });
  const follow = () => {
    const playing = /pause/i.test(main?.textContent || '');
    button.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    button.textContent = '';
    button.append(icon(playing ? 'pause' : 'play'));
  };
  follow();
  if (main && typeof MutationObserver === 'function') new MutationObserver(follow).observe(main, { childList: true, characterData: true, subtree: true });
  return button;
}

function build({ closes, heading = false }) {
  const title = h('ui-drawer-title', { class: heading ? 'sheet-title' : 'vh' });
  const body = h('div', { class: 'sheet-scroll' });
  const content = h('ui-drawer-content', { class: 'paw paw-sheet' + (heading ? ' headed' : ''), hidden: true, 'initial-focus': 'content' },
    h('div', { class: 'sheet-grip', 'aria-hidden': 'true' }), title,
    // The sheet covers the transport, so it carries its own way to start and stop the song.
    playButton(),
    h('ui-drawer-close', { class: 'sheet-close' }, h('button', { type: 'button', class: 'mini', 'aria-label': closes }, icon('x'))),
    body);
  const drawer = h('ui-drawer', null, h('ui-drawer-backdrop', { class: 'paw-backdrop', hidden: true }), content);
  document.body.append(drawer);
  const made = { drawer, body, title, target: '', songId: '' };
  drawer.addEventListener('openchangecomplete', (event) => {
    if (event.target === drawer && !drawer.open) body.textContent = '';
  });
  return made;
}

function channelSheet() {
  if (sheet) return sheet;
  sheet = build({ closes: 'Close the Channel' });
  sheet.drawer.addEventListener('openchangecomplete', (event) => {
    if (event.target !== sheet.drawer || sheet.drawer.open || !sheet.from) return;
    const from = [...document.querySelectorAll('#mixer-view [aria-label]')].find((el) => el.getAttribute('aria-label') === sheet.from);
    sheet.from = '';
    from?.focus({ preventScroll: true });
  });
  return sheet;
}

function show(target, part, from) {
  channelSheet();
  Object.assign(sheet, { target, part, from, stage: null, machine: null, songId: state.songId });
  sheet.drawer.querySelector('.paw-sheet').classList.toggle('one', part !== null);
  sheet.title.textContent = channelName(target) + (part === null ? ' › Channel' : ' › Effect');
  sheet.body.textContent = '';
  sheet.body.append(content());
  sheet.drawer.open = true;
}

// Where the open effect is now. A tool is followed by its id when it moves; an older effect has none, so
// its place has to hold the same kind. Either way -1 once it is gone.
function place() {
  const stages = stagesOf(sheet.target);
  if (!stages) return sheet.part;
  sheet.stage ||= stages[sheet.part] || null;
  if (!sheet.stage) return sheet.part;
  const { id, fx } = sheet.stage;
  sheet.machine ||= machineOf(sheet.target, id)?.id;
  let at = id ? stages.findIndex((stage) => stage.id === id) : stages[sheet.part]?.fx === fx ? sheet.part : -1;
  // A machine stays open when one of its tools is taken out: it is followed by any of the others.
  if (at < 0 && sheet.machine) at = stages.findIndex((stage) => machineOf(sheet.target, stage.id)?.id === sheet.machine);
  if (at >= 0 && at !== sheet.part) sheet.from = sheet.from.replace(/ (effect|insert) \d+/, (_, word) => ' ' + word + ' ' + (word === 'effect' ? slotNumber(sheet.target, at) : at + 1));
  if (at >= 0) sheet.stage = stages[at];
  sheet.part = at;
  return at;
}

const content = () => (sheet.part === null ? channelPanel(sheet.target) : effectPanel(sheet.target, place(), refreshSheet));

export function openSheet(target) {
  show(target, null, sheet?.from || '');
}

/** One effect alone with its controls. `from` names the Mixer key that gets the focus back. */
export function openEffectSheet(target, index, from) {
  show(target, index, from);
}

// Puts new content in an open sheet without losing the place or the focused control.
function refill(made, nodes) {
  const top = made.body.scrollTop;
  const restore = keepFocus(made.body);
  made.body.textContent = '';
  made.body.append(...nodes);
  made.body.scrollTop = top;
  restore();
}

/** Draws the open sheet again after the song changed. */
export function refreshSheet() {
  if (mixerSheet?.drawer.open && state.view !== 'mixer') mixerSheet.drawer.open = false;
  if (!sheet?.drawer.open) return;
  if (sheet.songId !== state.songId || !holder(sheet.target)) {
    sheet.drawer.open = false;
    return;
  }
  if (holdForMenu(sheet.body, refreshSheet)) return;
  const next = content();
  if (next) refill(sheet, [next]);
  else sheet.drawer.open = false;
}

/** A sheet for another view, with the same grip, play key and close key. Make it once and keep it. */
export function makeSheet({ title, closes }) {
  const made = build({ closes, heading: true });
  made.title.textContent = title;
  return made;
}

/** Shows a whole-mix view as a sheet, or draws it again. `closed` runs when the person puts it away. */
export function showMixerSheet(nodes, closed) {
  if (!mixerSheet) {
    mixerSheet = build({ closes: 'Close the Mixer sheet', heading: true });
    mixerSheet.title.textContent = 'Mixer';
    mixerSheet.drawer.addEventListener('openchange', (event) => {
      if (event.target === mixerSheet.drawer && event.detail.value === false) mixerSheet.closed?.();
    });
  }
  mixerSheet.closed = closed;
  refill(mixerSheet, nodes);
  mixerSheet.drawer.open = true;
}

export function closeMixerSheet() {
  if (mixerSheet?.drawer.open) mixerSheet.drawer.open = false;
}

export function closeSheet() {
  if (sheet) sheet.drawer.open = false;
}
