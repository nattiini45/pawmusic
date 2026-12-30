// The machines that hold no tools of their own. Each shows, in one place in the Channel, what Studio
// already does: who lowers whom, the balance of the mix, and the repair of a recording.
import { h, state, track, trackIds } from '/state.js';
import { hooks } from '/hooks.js';
import { machineArt } from '/machine-art.js';
import { shelfData } from '/shelf-data.js';
import { check, fader, iconButton, pill, seg } from './controls.js';
import { chainOf, channelName, edit, isLocked, kindOf, nameOf } from './store.js';
import { startSuggest } from './suggest.js';
import { startBalance } from './balance.js';
import { view } from './view.js';

const STYLES = { gentle: { name: 'Gentle', amount_db: 4, attack_ms: 10, release_ms: 180 }, pumping: { name: 'Pumping', amount_db: 10, attack_ms: 1, release_ms: 260 } };
const chosen = new Map();

// The ids the server gives the two kinds of ducking made from one track.
const wideId = (from) => 'duck-' + (from.replace(/[^A-Za-z0-9_-]+/g, '-') || 'key');
const narrowId = (from) => 'duck-eq-' + from.replace(/[^\p{L}\p{N}]/gu, '-').slice(0, 24);

function ducking(target, redraw) {
  if (kindOf(target) !== 'track') return [h('p', { class: 'muted', text: 'Ducking works from one track: open it on the track that should push the others down.' })];
  const from = nameOf(target);
  const others = trackIds().filter((id) => id !== from);
  if (!others.length) return [h('p', { class: 'muted', text: 'Ducking needs a second track.' })];
  const stageOn = (id, tool) => chainOf('track:' + id).find((stage) => stage.id === tool);
  const linked = others.filter((id) => stageOn(id, wideId(from)));
  const first = linked.length ? stageOn(linked[0], wideId(from)) : null;
  const held = chosen.get(state.songId + ' ' + from) || STYLES.gentle;
  const settings = first
    ? { amount_db: first.params?.range_db ?? first.params?.duck_db ?? held.amount_db, attack_ms: first.params?.attack_ms ?? held.attack_ms, release_ms: first.params?.release_ms ?? held.release_ms }
    : held;
  const op = (targets, next) => ({ op: 'duck', from, targets, amount_db: next.amount_db, attack_ms: next.attack_ms, release_ms: next.release_ms });
  const set = (next) => {
    chosen.set(state.songId + ' ' + from, next);
    if (linked.length) void edit([op(linked, next)]);
    else redraw();
  };
  const style = Object.entries(STYLES).find(([, s]) => s.amount_db === settings.amount_db && s.release_ms === settings.release_ms)?.[0] || '';
  const knob = (key, label, spec, unit) => {
    const text = h('b', { class: 'ctl-value', text: Math.round(settings[key]) + ' ' + unit });
    return h('div', { class: 'ctl machine-part', 'data-control': key }, h('div', { class: 'ctl-top' }, h('span', { class: 'ctl-label', text: label }), text),
      h('div', { class: 'ctl-line' }, fader({ name: key, label, unit, scale: 'linear', step: 1, ...spec }, settings[key], {
        label: channelName(target) + ' › Ducking › ' + label,
        live: (value) => { text.textContent = Math.round(value) + ' ' + unit; },
        commit: (value) => set({ ...settings, [key]: value }),
      })));
  };
  const rows = others.map((id) => {
    const narrow = stageOn(id, narrowId(from));
    const locked = isLocked('track:' + id);
    return h('li', { class: 'face-row' },
      check(channelName(target) + ' lowers ' + id, linked.includes(id), {
        locked,
        change: (on) => void edit([on ? op([id], settings) : { op: 'remove', target: 'track:' + id, tool: wideId(from) }]),
      }),
      h('span', { class: 'face-name', text: id }),
      narrow ? h('small', { class: 'muted', text: 'also lowered where ' + from + ' covers it' }) : locked ? h('small', { class: 'muted', text: 'locked' }) : null,
      narrow && !locked ? iconButton('x', 'Stop lowering ' + id + ' where ' + from + ' covers it', () => void edit([{ op: 'remove', target: 'track:' + id, tool: narrowId(from) }])) : null);
  });
  return [
    h('p', { class: 'muted', text: 'Tick the tracks that should make room while ' + from + ' plays.' }),
    h('ul', { class: 'face-rows', 'aria-label': from + ' lowers' }, rows),
    h('div', { class: 'machine-starts' }, h('span', { class: 'ctl-label', text: 'Starting points' }),
      seg(channelName(target) + ' › Ducking › Starting points', Object.entries(STYLES).map(([key, s]) => [key, s.name]), style, { pick: (key) => set({ ...STYLES[key] }) })),
    h('div', { class: 'machine-parts' }, knob('amount_db', 'Amount', { min: 1, max: 24, default: 4 }, 'dB'), knob('release_ms', 'Release', { min: 20, max: 600, default: 180 }, 'ms')),
    h('div', { class: 'machine-acts' },
      pill('Listen and set', () => startSuggest(target, 'duck', redraw, { from, ...(linked.length ? { targets: linked } : {}) }), { label: channelName(target) + ' › Ducking › Listen and set' }),
      pill('Who lowers whom', () => hooks.showWhoLowers?.(target))),
  ];
}

function balance(target) {
  const tracks = trackIds();
  if (tracks.length < 2) return [h('p', { class: 'muted', text: 'Balance needs at least two tracks.' })];
  const named = (...jobs) => tracks.find((id) => jobs.includes(state.song.jobs?.[id]));
  const starts = [['Even', null], ['Vocal up front', named('lead_vocal')], ['Drums up front', named('drums', 'kick')]];
  return [
    h('p', { class: 'muted', text: 'Balance moves faders only, for the whole song. Your levels stay until you keep a move. With fewer than 13 sounding tracks it asks questions and suggests no values unless you ask for a first balance.' }),
    h('div', { class: 'face-starts', role: 'group', 'aria-label': channelName(target) + ' › Balance › Starting points' }, starts.map(([name, lead]) =>
      pill(name, () => { startBalance(lead); hooks.showBalance?.(); }, { locked: lead === undefined, label: 'Balance › ' + name }))),
    starts.some(([, lead]) => lead === undefined) ? h('small', { class: 'muted', text: 'A greyed one needs a track of that name.' }) : null,
  ];
}

function repair(target) {
  const id = kindOf(target) === 'track' ? nameOf(target) : '';
  const find = (name) => { hooks.selectTrack?.(name); hooks.showView?.('arrangement'); hooks.openRepair?.(name); };
  if (id && track(id)?.kind === 'stem') {
    return [h('p', { class: 'muted', text: 'Noise, hum, clicks, clipped peaks, guitar noises and bleed, found in the recording and fixed one step at a time. The recording itself is never changed.' }),
      h('div', { class: 'machine-acts' }, pill('Find problems', () => find(id), { cls: 'strong', label: channelName(target) + ' › Repair › Find problems' }))];
  }
  const recordings = trackIds().filter((name) => track(name)?.kind === 'stem');
  return [h('p', { class: 'muted', text: (id ? id + ' is a MIDI track: there is nothing recorded to repair. ' : 'Repair works on a recording. ') + (recordings.length ? 'Your recordings:' : 'This song has no recordings yet.') }),
    h('div', { class: 'face-starts' }, recordings.map((name) => pill(name, () => find(name), { label: 'Repair › ' + name })))];
}

const FACES = { ducking, balance, repair };

export function faceBlock(target, redraw) {
  const kind = view.face[target];
  if (!FACES[kind]) return null;
  const name = shelfData.entries.find((entry) => entry.face === kind)?.name || kind;
  return h('section', { class: 'machine', 'aria-label': channelName(target) + ' › ' + name, 'data-face': kind },
    h('header', { class: 'machine-head' }, h('span', { class: 'machine-art' }, machineArt(kind)),
      h('div', { class: 'machine-title' }, h('h3', { text: name }), h('p', { class: 'muted', text: kind === 'balance' ? 'on the whole song' : 'on ' + channelName(target) })),
      iconButton('x', channelName(target) + ' › Close ' + name, () => { delete view.face[target]; redraw(); })),
    FACES[kind](target, redraw));
}
