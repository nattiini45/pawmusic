// Finds the working Studio control for each Learn Mode target by its accessible name or data attribute,
// never by a selector or markup supplied with the event. A target that cannot be found stays unfound.
import { state, timing, songEnd } from '/state.js';
import { roll, loadMidi } from '/midi.js';
import { selectTrack } from '/tracks.js';
import { showPane, showView } from '/panels.js';
import { fmtDb, fmtPan } from '/learn-steps.mjs';

const q = (value) => CSS.escape(String(value));
const all = (selector, root = document) => [...root.querySelectorAll(selector)];
const labelled = (label) => all('[aria-label="' + q(label) + '"]');
const titled = (title) => all('[title="' + q(title) + '"]');
const shown = (el) => Boolean(el) && el.isConnected && el.getClientRects().length > 0 && !el.closest('[hidden], [inert]');

let insets = () => ({ top: 0, right: 0, bottom: 0, left: 0 });
let markProgrammatic = () => {};

export function setSafeArea(fn) {
  insets = fn;
}

// Tells Learn when Learn itself scrolls or pans, so its own movement is never noted as the musician's.
export function setProgrammaticScroll(fn) {
  markProgrammatic = typeof fn === 'function' ? fn : () => {};
}

export function safeBox() {
  const safe = insets();
  return { top: safe.top, bottom: innerHeight - safe.bottom, left: safe.left, right: innerWidth - safe.right };
}

export function bringIntoSafe(rects) {
  if (!state.song) return false;
  const list = rects.filter(Boolean);
  if (!list.length) return false;
  const area = safeBox();
  const top = Math.min(...list.map((r) => r.top));
  const bottom = Math.max(...list.map((r) => r.top + r.height));
  if (top >= area.top + 4 && bottom <= area.bottom - 4) return false;
  const room = area.bottom - area.top;
  const delta = bottom - top > room - 24 ? top - area.top - 12 : (top + bottom) / 2 - (area.top + area.bottom) / 2;
  const before = scrollY;
  markProgrammatic();
  scrollBy({ top: Math.round(delta), behavior: 'instant' });
  return scrollY !== before;
}

function option(el, where, plan = null) {
  return el ? { el, where, plan } : null;
}

function strip(track) {
  return labelled(track + ' channel strip')[0] || null;
}

function trackRow(track) {
  const name = all('.track-name').find((button) => button.title === track || button.textContent.trim() === track);
  return name ? name.closest('li') : null;
}

// The Channel names each tool "<channel> › <tool>" and each control "<channel> › <tool> › <control>".
function toolAnchors(channel, target) {
  if (!target.stage) return [];
  return all('section.tool[data-tool="' + q(target.stage) + '"]')
    .filter((section) => section.getAttribute('aria-label')?.startsWith(channel + ' › '))
    .flatMap((section) => {
      const name = section.getAttribute('aria-label');
      const control = target.control ? labelled(name + ' › ' + target.control)[0] : null;
      const plan = target.track ? { track: channel } : null;
      return [option(control, name + ' › ' + target.control, plan), option(section, name, plan)];
    });
}

function candidates(target) {
  const t = target.track;
  switch (target.kind) {
    case 'fader':
      return [
        ...labelled(t + ' fader in decibels').map((el) => option(el, 'Mixer › ' + t + ' strip › fader', { view: 'mixer' })),
        ...labelled(t + ' gain in decibels').map((el) => option(el, 'Tracks › ' + t + ' › level', { view: 'arrangement' })),
      ];
    case 'pan':
      return [
        ...labelled(t + ' pan').map((el) => option(el, (el.closest('.strip') ? 'Mixer › ' + t + ' strip' : 'Tracks › ' + t) + ' › pan', { view: el.closest('.strip') ? 'mixer' : 'arrangement' })),
        ...labelled(t + ' pan in the detail panel').map((el) => option(el, 'Mixer › selected track › pan', { view: 'mixer', track: t })),
      ];
    case 'mute':
    case 'solo': {
      const name = (target.kind === 'mute' ? 'Mute ' : 'Solo ') + t;
      return [...labelled(name), ...titled(name)].map((el) => option(el, (el.closest('.strip') ? 'Mixer › ' + t + ' strip › ' : 'Tracks › ' + t + ' › ') + target.kind, { view: el.closest('.strip') || el.closest('.mixer-view') ? 'mixer' : 'arrangement' }));
    }
    case 'send':
      return labelled(t + ' send to ' + target.bus + ' in decibels').map((el) => option(el, 'Mixer › ' + t + ' strip › send to ' + target.bus, { view: 'mixer' }));
    case 'sends':
      return [option(labelled(t + ' sends')[0], 'Mixer › ' + t + ' › sends', { view: 'mixer', track: t }), option(strip(t), 'Mixer › ' + t + ' strip', { view: 'mixer' })];
    case 'return':
      return [
        ...toolAnchors(target.bus + ' return', target),
        option(labelled(target.bus + ' return gain in decibels')[0], 'Mixer › ' + target.bus + ' return › level', { view: 'mixer' }),
        option(labelled(target.bus + ' return strip')[0], 'Mixer › ' + target.bus + ' return', { view: 'mixer' }),
      ];
    case 'inserts':
      return [
        ...toolAnchors(t, target),
        option(labelled(t + ' inserts')[0], 'Mixer › ' + t + ' › inserts', { view: 'mixer', track: t }),
        option(strip(t)?.querySelector('.inserts'), 'Mixer › ' + t + ' strip › inserts', { view: 'mixer' }),
        option(document.querySelector('.fxedit-group[data-track="' + q(t) + '"]'), 'Inspector › ' + t + ' › effects', { view: 'arrangement', pane: 'inspector', track: t }),
      ];
    case 'instrument':
      return [option(labelled('Instrument for ' + t)[0], 'Inspector › ' + t + ' › instrument', { pane: 'inspector', track: t })];
    case 'automation': {
      const lane = document.querySelector('.auto-lane[data-track="' + q(t) + '"][data-lane="' + q(target.lane) + '"]');
      return [
        option(lane?.querySelector('canvas'), 'Arrangement › ' + t + ' › ' + (target.lane === 'gain_db' ? 'gain' : target.lane) + ' automation', { view: 'arrangement' }),
        option(document.querySelector('.lane[data-key="track:' + q(t) + '"] canvas'), 'Arrangement › ' + t + ' lane', { view: 'arrangement' }),
      ];
    }
    case 'notes':
      return [
        option(document.getElementById('roll'), 'Piano roll › ' + t, { view: 'arrangement', track: t, roll: t }),
        option(document.querySelector('.lane[data-key="track:' + q(t) + '"] canvas'), 'Arrangement › ' + t + ' lane', { view: 'arrangement' }),
      ];
    case 'track':
    case 'lock':
    case 'clips':
      return [option(trackRow(t), 'Tracks › ' + t, { view: 'arrangement' }), option(strip(t), 'Mixer › ' + t + ' strip', { view: 'mixer' }), option(document.querySelector('.lane[data-key="track:' + q(t) + '"]'), 'Arrangement › ' + t + ' lane', { view: 'arrangement' })];
    case 'master': {
      const map = { gain_db: ['Master fader in decibels', 'Master gain in decibels'], ceiling_db: ['Limiter ceiling in decibels'], loudness_target_lufs: ['Loudness target in LUFS'], true_peak_ceiling_dbtp: ['True-peak ceiling in dBTP'], fx: ['Effect to add to the master chain'] };
      const out = target.field === 'fx' ? toolAnchors('Master', target) : [];
      for (const label of map[target.field] || []) for (const el of labelled(label)) out.push(option(el, (el.closest('.mixer-view') ? 'Mixer › Master' : 'Master pane') + ' › ' + label.replace(/ in .*$/, '').toLowerCase(), el.closest('.mixer-view') ? { view: 'mixer' } : { pane: 'master' }));
      out.push(option(labelled('Master strip')[0], 'Mixer › Master', { view: 'mixer' }));
      out.push(option(document.getElementById('tab-master'), 'Details › Master', null));
      return out;
    }
    case 'sections':
      return [option(document.querySelector('.section-block')?.parentElement, 'Arrangement › sections', { view: 'arrangement' })];
    case 'loop':
      return [option(document.querySelector('.loop-handle')?.parentElement, 'Arrangement › loop', { view: 'arrangement' }), option(document.getElementById('loop'), 'Transport › loop', null)];
    case 'song':
      return [option(document.getElementById('song-line'), 'Header › song settings', null)];
    case 'transport': {
      const map = { play: 'play', stop: 'stop', position: 'position', loop: 'loop', compare: 'compare' };
      if (target.control === 'mode') return [option(labelled('Listening mode')[0], 'Transport › listening mode', null)];
      return [option(document.getElementById(map[target.control] || 'play'), 'Transport › ' + (target.control || 'play'), null)];
    }
    case 'render':
      return [option(document.getElementById('tag'), 'Header › render', null)];
    case 'compare':
      return [option(document.querySelector('#snapshot-dialog[open]'), 'Compare versions', null), option(document.getElementById('snapshot-open'), 'Header › compare versions', null)];
    case 'view':
      return [option(document.getElementById('view-' + target.view), 'Workspace view › ' + target.view, null)];
    case 'pane':
      return [option(document.getElementById('tab-' + target.pane), 'Details › ' + target.pane, null)];
    default:
      return [];
  }
}

function regionFor(target, el) {
  const box = el.getBoundingClientRect();
  if (!state.song?.song) return null;
  const song = state.song.song;
  const t = timing(song);
  if (target.kind === 'notes' && el.id === 'roll' && Array.isArray(target.beats)) {
    if (state.midiTrack !== target.track || document.getElementById('midi-track')?.value !== target.track) return null;
    const notes = roll.getNotes();
    const zoom = roll.getZoom();
    if (target.beats[1] <= zoom.scrollBeat + 1e-6 || target.beats[0] >= zoom.scrollBeat + zoom.visibleBeats - 1e-6) return null;
    const pitches = notes.map((note) => note.pitch);
    let low = pitches.length ? Math.min(...pitches) - 3 : 48;
    let high = pitches.length ? Math.max(...pitches) + 3 : 72;
    if (high - low < 23) {
      const pad = Math.ceil((24 - (high - low)) / 2);
      low -= pad;
      high += pad;
    }
    low = Math.max(0, low);
    high = Math.min(127, high);
    const rowHeight = el.clientHeight / Math.max(1, high - low + 1);
    const left = box.left + (target.beats[0] - zoom.scrollBeat) * zoom.pxPerBeat;
    const right = box.left + (target.beats[1] - zoom.scrollBeat) * zoom.pxPerBeat;
    const top = box.top + (high - target.pitches[1]) * rowHeight;
    const bottom = box.top + (high - target.pitches[0] + 1) * rowHeight;
    return clip({ left, top, right, bottom }, box);
  }
  const bars = target.kind === 'notes' && Array.isArray(target.beats) ? [target.beats[0] / t.beatsPerBar, target.beats[1] / t.beatsPerBar] : target.kind === 'automation' && Array.isArray(target.bars) ? [target.bars[0], target.bars[1]] : null;
  if (!bars || el.tagName !== 'CANVAS') return null;
  const seconds = songEnd() || t.bar * (Number(song.bars) || 1);
  const span = el.classList.contains('auto-canvas') ? Math.max(Number(song.bars) || 0, seconds / t.bar) : seconds / t.bar;
  const left = box.left + (bars[0] / span) * box.width;
  const right = box.left + (Math.max(bars[1], bars[0] + 0.25) / span) * box.width;
  return clip({ left, top: box.top, right, bottom: box.bottom }, box);
}

function clip(r, box) {
  const left = Math.max(box.left, Math.min(r.left, box.right));
  const right = Math.max(left + 2, Math.min(Math.max(r.right, r.left + 3), box.right));
  const top = Math.max(box.top, Math.min(r.top, box.bottom));
  const bottom = Math.max(top + 2, Math.min(r.bottom, box.bottom));
  return { left, top, width: right - left, height: bottom - top, right, bottom };
}

function currentValue(target, el) {
  if (!(el instanceof HTMLInputElement) || el.type !== 'range') return null;
  const value = Number(el.value);
  if (!Number.isFinite(value)) return null;
  if (target.kind === 'pan') return fmtPan(value);
  if (['fader', 'send', 'return'].includes(target.kind) || target.kind === 'master') {
    if (target.kind === 'send' && Number(el.min) === value) return 'off';
    return fmtDb(value);
  }
  return null;
}

function contained(el, track) {
  const label = el.getAttribute('aria-label') || el.getAttribute('title') || el.closest('[aria-label]')?.getAttribute('aria-label') || '';
  return !track || label.split(/\s+/).includes(track) || label.startsWith(track + ' › ') || el.closest('[data-track]')?.dataset.track === track || el.id === 'roll' || label === track;
}

const BOTH_VIEWS = new Set(['fader', 'pan', 'mute', 'solo', 'track', 'lock']);

export function resolve(target) {
  const list = candidates(target).filter(Boolean).filter((item) => contained(item.el, target.kind === 'notes' || target.kind === 'instrument' ? null : target.track));
  const visible = list.find((item) => shown(item.el));
  // Track rows and channel strips both carry these controls. While Studio rebuilds the open view
  // they are briefly missing; that is no reason to switch the musician to the other view.
  if (!visible && BOTH_VIEWS.has(target.kind) && ['arrangement', 'mixer'].includes(state.view)) {
    const here = list.find((item) => item.plan?.view === state.view);
    return { target, status: 'hidden', where: here?.where || null, el: here?.el || null, plan: null };
  }
  const pick = visible || list[0];
  if (!pick) return { target, status: 'missing', where: null, el: null, plan: defaultPlan(target) };
  const out = { target, el: pick.el, where: pick.where, plan: pick.plan };
  if (!visible) {
    out.status = 'hidden';
    return out;
  }
  const notesOnRoll = target.kind === 'notes' && pick.el.id === 'roll';
  if (notesOnRoll) {
    // The roll is chosen separately from the selected strip. A note is only ever resolved on the roll
    // track it belongs to; a roll showing another track is not evidence for it.
    if (state.midiTrack !== target.track || document.getElementById('midi-track')?.value !== target.track) {
      out.status = 'needs-track';
      return out;
    }
    if (Array.isArray(target.beats)) {
      const zoom = roll.getZoom();
      if (target.beats[1] <= zoom.scrollBeat + 1e-6 || target.beats[0] >= zoom.scrollBeat + zoom.visibleBeats - 1e-6) {
        out.status = 'offscreen';
        out.horizontal = true;
        return out;
      }
    }
  }
  const region = regionFor(target, pick.el);
  const box = region || pick.el.getBoundingClientRect();
  out.canvas = Boolean(region) || pick.el.tagName === 'CANVAS';
  out.rect = { left: box.left, top: box.top, width: box.width, height: box.height };
  if (notesOnRoll && !region) out.status = 'needs-track';
  else {
    const safe = insets();
    const top = safe.top;
    const bottom = innerHeight - safe.bottom;
    const across = box.width > innerWidth - safe.left - safe.right ? box.right > safe.left && box.left < innerWidth - safe.right : box.left >= safe.left - 2 && box.right <= innerWidth - safe.right + 2;
    const inside = box.top >= top - 2 && box.bottom <= bottom + 2;
    const tall = box.height > bottom - top && Math.min(box.bottom, bottom) - Math.max(box.top, top) >= (bottom - top) * 0.6;
    const inView = box.width > 0 && across && (inside || tall);
    out.status = inView ? 'visible' : 'offscreen';
  }
  const now = currentValue(target, pick.el);
  if (now !== null) {
    out.now = now;
    out.raw = { value: Number(pick.el.value), step: Number(pick.el.step) || 0, min: Number(pick.el.min) };
  }
  return out;
}

function defaultPlan(target) {
  if (['send', 'sends', 'return', 'inserts'].includes(target.kind)) return { view: 'mixer', track: target.kind === 'inserts' || target.kind === 'sends' ? target.track : undefined };
  if (['automation', 'notes', 'sections', 'loop', 'clips'].includes(target.kind)) return { view: 'arrangement', track: target.kind === 'notes' ? target.track : undefined };
  if (target.kind === 'instrument') return { view: 'arrangement', pane: 'inspector', track: target.track };
  if (target.kind === 'master') return { pane: 'master' };
  return null;
}

// The evidence around a target that must stay readable together: the control, its identifying
// label and value (the track row or channel strip that holds it), or for notes the whole bars of
// the phrase around the edited notes.
export function evidenceOf(found) {
  if (!found?.rect || !found.el) return null;
  const r = found.rect;
  if (found.target.kind === 'notes' && found.el.id === 'roll' && Array.isArray(found.target.beats) && state.song?.song) {
    const box = found.el.getBoundingClientRect();
    const zoom = roll.getZoom();
    const perBar = timing(state.song.song).beatsPerBar;
    const from = Math.max(0, Math.floor(found.target.beats[0] / perBar) * perBar - perBar);
    const to = Math.max(from + perBar, Math.ceil(found.target.beats[1] / perBar) * perBar) + perBar;
    return clip({ left: box.left + (from - zoom.scrollBeat) * zoom.pxPerBeat, right: box.left + (to - zoom.scrollBeat) * zoom.pxPerBeat, top: box.top, bottom: box.bottom }, box);
  }
  const unit = found.el.closest('.track, .strip, .auto-lane, .section-block');
  if (unit) {
    const u = unit.getBoundingClientRect();
    if (u.width * u.height < innerWidth * innerHeight * 0.3) {
      const left = Math.min(u.left, r.left);
      const top = Math.min(u.top, r.top);
      const right = Math.max(u.right, r.left + r.width);
      const bottom = Math.max(u.bottom, r.top + r.height);
      return { left, top, width: right - left, height: bottom - top, right, bottom };
    }
  }
  return { left: r.left - 12, top: r.top - 12, width: r.width + 24, height: r.height + 24, right: r.left + r.width + 12, bottom: r.top + r.height + 12 };
}

export function rectOf(found) {
  if (!found?.el || !found.el.isConnected) return null;
  const again = resolve(found.target);
  return again.el === found.el ? again.rect || null : null;
}

// Scroll boxes are kept by their place in the page, not as elements: Studio rebuilds them on reload.
const SCROLLERS = '.mixer-rail, .timeline, .panel, .track-list, .pane';

function focusDescriptor(el) {
  if (!el || el === document.body || el === document.documentElement) return null;
  const label = el.getAttribute('aria-label') || el.getAttribute('title') || '';
  const text = (el.textContent || '').trim().slice(0, 60);
  return { id: el.id || null, tag: String(el.tagName || '').toLowerCase(), label: label || null, text: text || null, cls: typeof el.className === 'string' ? el.className : null };
}

function findFocus(desc) {
  if (!desc || !state.song) return null;
  const tag = (el) => !desc.tag || String(el.tagName || '').toLowerCase() === desc.tag;
  let el = desc.id ? document.getElementById(desc.id) : null;
  if (!el && desc.label) {
    const matches = [...labelled(desc.label), ...titled(desc.label)];
    el = matches.find(tag) || matches[0] || null;
  }
  if (!el && desc.tag === 'button' && desc.text) el = all('button').find((button) => (button.textContent || '').trim().slice(0, 60) === desc.text) || null;
  if (!el && desc.cls) {
    const first = desc.cls.split(/\s+/).filter(Boolean)[0];
    if (first) el = all('.' + q(first)).find(tag) || null;
  }
  return el && shown(el) ? el : null;
}

export function snapshotView() {
  const scrollers = [];
  all(SCROLLERS).forEach((el, index) => {
    if (el.scrollLeft || el.scrollTop) scrollers.push({ index, name: String(el.className), left: el.scrollLeft, top: el.scrollTop });
  });
  const zoom = roll.getZoom();
  return {
    songId: state.songId, view: state.view === 'mixer' ? 'mixer' : 'arrangement', pane: state.pane, selected: state.selected, midiTrack: state.midiTrack,
    x: scrollX, y: scrollY, scrollers, roll: zoom.scrollBeat, zoom: zoom.zoom,
    selectedTrack: state.midiTrack, selectedNotes: roll.getSelected(), focus: focusDescriptor(document.activeElement),
  };
}

let restoring = 0;
const nextFrame = () => new Promise((done) => requestAnimationFrame(() => done()));

// Puts the view back: view, pane, track, the roll's track, zoom and pan, scroll boxes and the page.
// The roll's notes and the lanes arrive after the track switch and change the page's height, so the
// page scroll is applied once they are in and again while the page settles, unless wanted() says the
// musician has moved since. A scroll past the page's end stays clamped to the end.
export async function restoreView(saved, { wanted = () => true } = {}) {
  if (!saved || !state.song) return;
  const ticket = ++restoring;
  if (saved.view && (state.view === 'mixer' ? 'mixer' : 'arrangement') !== saved.view) { showView(saved.view); roll.draw(); }
  if (saved.pane && state.pane !== saved.pane) showPane(saved.pane);
  if (saved.selected && state.selected !== saved.selected && Object.hasOwn(state.song.song.tracks || {}, saved.selected)) selectTrack(saved.selected);
  // The roll (and the automation lanes under it) has its own track; selecting a track moves it, so put it back.
  // Selecting the roll's track starts its load: the notes are waited for, or the highlight lands on an empty roll.
  if (saved.midiTrack && (state.midiTrack !== saved.midiTrack || !state.midi) && state.song.song.tracks?.[saved.midiTrack]?.kind === 'midi') await loadMidi(saved.midiTrack);
  if (ticket !== restoring || !wanted()) return;
  let selectedOnce = false;
  const place = () => {
    if (Number.isFinite(saved.zoom) && roll.getZoom().zoom !== saved.zoom) { markProgrammatic(); roll.setZoom(saved.zoom); }
    if (Number.isFinite(saved.roll) && Math.abs(roll.getZoom().scrollBeat - saved.roll) > 1e-6) { markProgrammatic(); roll.setScroll(saved.roll); }
    const boxes = all(SCROLLERS);
    for (const item of saved.scrollers || []) {
      const el = boxes[item.index];
      if (el && String(el.className) === item.name && (el.scrollLeft !== item.left || el.scrollTop !== item.top)) { markProgrammatic(); el.scrollTo({ left: item.left, top: item.top, behavior: 'instant' }); }
    }
    if (Math.round(scrollX) !== Math.round(saved.x) || Math.round(scrollY) !== Math.round(saved.y)) { markProgrammatic(); scrollTo({ left: saved.x, top: saved.y, behavior: 'instant' }); }
    if (!selectedOnce && Array.isArray(saved.selectedNotes) && saved.midiTrack && state.midiTrack === saved.midiTrack && (!saved.selectedTrack || saved.selectedTrack === saved.midiTrack)) {
      selectedOnce = true;
      if (saved.selectedNotes.length) {
        if (typeof roll.selectExactly === 'function') roll.selectExactly(saved.selectedNotes);
        else if (typeof roll.selectNotes === 'function') roll.selectNotes(saved.selectedNotes);
      } else if (roll.getSelected().length && typeof roll.clearSelection === 'function') roll.clearSelection();
    }
    if (saved.focus) {
      const target = findFocus(saved.focus);
      if (target && document.activeElement !== target) target.focus({ preventScroll: true });
    }
  };
  place();
  let steady = 0;
  for (let i = 0; i < 90 && steady < 10; i++) {
    const height = document.scrollingElement.scrollHeight;
    await nextFrame();
    if (ticket !== restoring || !wanted()) return;
    steady = document.scrollingElement.scrollHeight === height ? steady + 1 : 0;
    place();
  }
}

// Follow mode points Studio's selected-track panels at the track the step changed, so they never
// show an unrelated track (Studio reselects the first track whenever the song reloads).
export function focusTrack(id) {
  if (!id || !state.song || state.selected === id || !Object.hasOwn(state.song.song.tracks || {}, id)) return false;
  selectTrack(id);
  return true;
}

// In a scroll-snapping rail, scrolling a small control into view snaps back to where it was;
// scroll the snap item that holds it (the whole channel strip) instead.
function snapItem(el) {
  for (let e = el; e && e !== document.body; e = e.parentElement) if (getComputedStyle(e).scrollSnapAlign !== 'none') return e;
  return el;
}

export function reveal(found, { scroll = true } = {}) {
  if (!state.song) return found;
  const plan = found?.plan || {};
  let changed = false;
  const away = found.status === 'hidden' || found.status === 'missing';
  if (plan.view && state.view !== plan.view && away) {
    showView(plan.view);
    changed = true;
  }
  if (plan.pane && state.pane !== plan.pane && away) {
    showPane(plan.pane);
    changed = true;
  }
  if (plan.track && state.selected !== plan.track && (away || found.status === 'needs-track')) {
    selectTrack(plan.track);
    changed = true;
  }
  // Studio redraws the roll only on resize; one drawn while its view was hidden keeps a 1 px canvas.
  if (changed) roll.draw();
  const again = changed ? resolve(found.target) : found;
  const notesRoll = (item) => item?.target?.kind === 'notes' && item.el?.id === 'roll';
  const onOwnRoll = (item) => state.midiTrack === item.target.track && document.getElementById('midi-track')?.value === item.target.track;
  if (notesRoll(again)) {
    // Never pan the musician's roll on another track, and never call an off-window note visible.
    if (!onOwnRoll(again)) return again;
    if (Array.isArray(again.target.beats)) {
      const zoom = roll.getZoom();
      if (again.target.beats[0] < zoom.scrollBeat - 1e-6 || again.target.beats[1] > zoom.scrollBeat + zoom.visibleBeats + 1e-6) {
        markProgrammatic();
        roll.setScroll(Math.max(0, again.target.beats[0] - 1));
        const panned = resolve(found.target);
        if (scroll && panned.status === 'offscreen' && panned.rect) {
          bringIntoSafe([evidenceOf(panned) || panned.rect]);
          return resolve(found.target);
        }
        return panned;
      }
    }
  }
  if (scroll && again.el && again.status === 'offscreen') {
    if (notesRoll(again) && !onOwnRoll(again)) return again;
    bringIntoSafe([evidenceOf(again) || again.rect]);
    let moved = resolve(found.target);
    if (moved.status === 'offscreen') {
      markProgrammatic();
      snapItem(again.el).scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      moved = resolve(found.target);
      if (moved.rect) bringIntoSafe([evidenceOf(moved) || moved.rect]);
    }
    return moved;
  }
  return again;
}
