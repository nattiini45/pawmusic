// Learn Mode: follow and replay what the agent did to the open song, on the real controls.
import './vendor/ui-sdk/browser/web/toggle.js';
import './vendor/ui-sdk/browser/web/toolbar.js';
import './vendor/ui-sdk/browser/web/listbox.js';
import './vendor/ui-sdk/browser/web/collapsible.js';
import { state, h, timing, lanes } from '/state.js';
import { getJson, postJson } from '/api.js';
import { buildSteps, GAPS } from '/learn-steps.mjs';
import { choose, measure } from '/learn-policy.mjs';
import { initial, reduce } from '/learn-follow.mjs';
import { resolve, reveal, focusTrack, snapshotView, restoreView, setSafeArea, bringIntoSafe, safeBox, evidenceOf, setProgrammaticScroll } from '/learn-anchors.js';
import { createEmphasis } from '/learn-emphasis.js';
import { expectations, judgeControl, judgeModel, judgeNotes, newestFor, RELOAD_MS, studioSettled } from '/learn-ready.mjs';
import { roll, loadMidi } from '/midi.js';
import { rollBusy, rollNeedsLoad, rollLoadFailed } from '/learn-roll.mjs';

const POLL_MS = 900;
const OUTCOME = {
  applied: ['Applied', '✓'], 'no-change': ['No change', '='], failed: ['Failed', '✕'], partial: ['Partly done', '◐'],
  running: ['Running', '…'], read: ['Read only', '○'], undone: ['Undone', '↺'],
};
const SURFACE = { mcp: 'via MCP', cli: 'via CLI', connector: 'via the agent connection', journal: 'from the journal', job: 'background job' };

const learn = {
  enabled: false, session: null, seq: 0, dropped: 0, events: [], steps: [], follow: { ...initial },
  arrived: new Map(), songRef: null, songAt: 0, auto: true, overrides: { frame: true, tint: false, zoom: 'none' }, zoomStyle: 'auto', saved: null, mineView: null, gestures: 0, gestureAt: 0, restoring: false, timer: 0, ui: null, emphasis: null, shownKey: null, song: null, busyTimer: 0,
  selfAt: 0, rollSync: null, rollFail: null,
};

setProgrammaticScroll(() => { learn.selfAt = performance.now(); });

function blockingDialog() {
  return [...document.querySelectorAll('dialog[open], [role="dialog"]')].some((el) => !el.closest('[hidden], [inert]') && el.getClientRects().length > 0);
}

function rollBusyForLearn() {
  const editing = typeof roll.editing === 'function' ? roll.editing() : typeof roll.isBusy === 'function' && roll.isBusy();
  return rollBusy(state.midiReview, editing);
}

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const narrow = () => innerWidth <= 600;

function dispatch(action) {
  learn.follow = reduce(learn.follow, action);
}

function settledNow() {
  return studioSettled({ song: state.song, midiTrack: state.midiTrack, midiLoaded: Boolean(state.midi), tag: state.tag, renderLoaded: Boolean(state.render), lanesLoaded: lanes().every((lane) => state.peaks.has(lane.key)) });
}

// The newest step that changed a target is still on its way while Studio does not show its after-value.
// An older step's value was replaced by a later one, so it is shown as changed since.
function fresh(step, target) {
  return newestFor(learn.steps, target)?.key === step.key;
}

function rollNow(track) {
  return { loaded: state.midiTrack === track && Boolean(state.midi), notes: state.midiTrack === track ? roll.getNotes() : [] };
}

// Before Learn moves anything: Studio has finished loading and the loaded song holds each target's
// after-value, or a later change replaced it. A step that is still on its way is waited for.
function modelGate(step, targets) {
  const settled = settledNow();
  if (!settled.settled) return { wait: settled.reason };
  const expects = expectations(step);
  const changed = new Set();
  for (const target of targets) {
    const key = JSON.stringify(target);
    const expect = expects.get(key);
    if (!expect) continue;
    if (expect.path) {
      const verdict = judgeModel({ expect, song: state.song.song, fresh: fresh(step, target) });
      if (verdict.state === 'wait') return { wait: verdict.reason };
      if (verdict.state === 'changed') changed.add(key);
      continue;
    }
    const showing = rollNow(target.track);
    if (showing.loaded) {
      const verdict = judgeNotes({ expect, roll: showing, fresh: fresh(step, target) });
      if (verdict.state === 'wait') return { wait: verdict.reason };
      if (verdict.state === 'changed') changed.add(key);
    } else if (fresh(step, target) && !(learn.songAt > (learn.arrived.get(step.key) || Infinity))) return { wait: 'reload' };
  }
  return { wait: null, expects, changed };
}

// After Learn found the controls: each one shows the loaded value, and a roll shows the step's notes.
function controlGate(step, found, gate) {
  for (const item of found) {
    if (!['visible', 'offscreen'].includes(item.status)) continue;
    const key = JSON.stringify(item.target);
    const expect = gate.expects.get(key);
    if (expect?.path && item.raw) {
      const verdict = judgeControl({ shown: item.raw.value, model: expect.path.reduce((value, part) => (value && typeof value === 'object' ? value[part] : undefined), state.song.song), step: item.raw.step, min: item.raw.min, kind: item.target.kind });
      if (verdict.state === 'wait') return verdict.reason;
    }
    if (expect?.notes && (item.el?.id === 'roll' || state.midiTrack === item.target.track)) {
      const verdict = judgeNotes({ expect, roll: rollNow(item.target.track), fresh: fresh(step, item.target) });
      if (verdict.state === 'wait') return verdict.reason;
      if (verdict.state === 'changed') gate.changed.add(key);
    }
  }
  return null;
}

function tagText(step, target, index) {
  const change = step.changes.find((item) => JSON.stringify(item.target) === JSON.stringify(target) || JSON.stringify(item.link) === JSON.stringify(target));
  if (change && JSON.stringify(change.link) === JSON.stringify(target)) return target.bus + ' return';
  if (change?.said) return change.label;
  if (change?.summary) return change.label + ' · ' + change.summary;
  if (change) return change.label + '  ' + change.before + ' → ' + change.after;
  return step.title;
}

function emphasize(step, { allowReveal }) {
  const em = learn.emphasis;
  learn.waiting = null;
  if (!learn.enabled || !step || !learn.follow.shown) {
    em.clear();
    return [];
  }
  if (blockingDialog()) {
    em.clear();
    learn.waiting = 'dialog';
    return [];
  }
  const found = [];
  const linkedIndex = new Map();
  step.links.forEach(([a, b], i) => {
    linkedIndex.set(a, i);
    linkedIndex.set(b, i);
  });
  // A step still running has no after-value yet: nothing to point at.
  if (step.outcome === 'running') {
    em.clear();
    learn.waiting = 'running';
    return [];
  }
  const targets = step.targets.slice(0, 6);
  const gate = modelGate(step, targets);
  const owner = targets[0]?.kind !== 'return' ? targets[0]?.track : null;
  const notesTarget = targets.find((target) => target.kind === 'notes' && target.track && state.song?.song?.tracks?.[target.track]?.kind === 'midi');
  const notesLoad = rollNeedsLoad(state.midiTrack, Boolean(state.midi), notesTarget?.track);
  if (gate.wait && !(notesLoad && state.song && ['roll', 'reload'].includes(gate.wait))) {
    em.clear();
    learn.waiting = gate.wait;
    return [];
  }
  // After the musician's own tap, scroll or key, only an explicit request or a new agent step moves the
  // view again: a retry, a reload or the end of the tap itself must not take their pick back.
  const auto = allowReveal || (learn.follow.following && !learn.userMoved);
  const blocked = rollBusyForLearn();
  const beforeMove = snapshotView();
  if (notesLoad) {
    const key = state.songId + '|' + step.key + '|' + notesTarget.track;
    const failed = learn.rollFail && learn.rollFail.key === key && learn.rollFail.songId === state.songId && learn.rollFail.stepKey === step.key;
    if (failed) {
      em.clear();
      learn.waiting = 'roll';
      return [];
    }
    if (auto && !learn.follow.busy && !blocked) {
      learn.saved ??= beforeMove;
      learn.selfAt = performance.now();
      if (!learn.rollSync || learn.rollSync.songId !== state.songId || learn.rollSync.track !== notesTarget.track) {
        const token = { songId: state.songId, track: notesTarget.track };
        learn.rollSync = token;
        void loadMidi(notesTarget.track).then((ok) => {
          const current = learn.rollSync === token;
          if (current) learn.rollSync = null;
          learn.selfAt = performance.now();
          if (!current) return;
          if (rollLoadFailed(ok)) learn.rollFail = { key, songId: token.songId, stepKey: step.key, track: token.track };
          if (learn.enabled && learn.follow.shown && learn.follow.cursor === step.key) show({ allowReveal: allowReveal && !learn.userMoved });
        }).catch(() => {
          const current = learn.rollSync === token;
          if (current) learn.rollSync = null;
          learn.selfAt = performance.now();
          if (!current) return;
          learn.rollFail = { key, songId: token.songId, stepKey: step.key, track: token.track };
          if (learn.enabled && learn.follow.shown && learn.follow.cursor === step.key) show({ allowReveal: allowReveal && !learn.userMoved });
        });
      }
      em.clear();
      learn.waiting = 'roll';
      return [];
    }
    em.clear();
    learn.waiting = 'roll';
    return [];
  }
  if (gate.wait) {
    em.clear();
    learn.waiting = gate.wait;
    return [];
  }
  if (auto && !learn.follow.busy && !blocked && owner && state.selected !== owner) {
    learn.saved ??= beforeMove;
    learn.selfAt = performance.now();
    focusTrack(owner);
  }
  let pending = false;
  const mark = (item) => {
    if (!gate.changed.has(JSON.stringify(item.target))) return item;
    if (item.now !== undefined) item.stale = true;
    else item.changedSince = true;
    return item;
  };
  targets.forEach((target, i) => {
    let item = resolve(target);
    // After an edit Studio reloads the song and rebuilds its views, so a control can be missing for a
    // moment. Switch views only when the control is still away on a later look, not on the first one.
    const away = ['hidden', 'missing'].includes(item.status);
    if (i === 0) {
      if (!away || learn.awayKey !== step.key) learn.awaySince = away ? Date.now() : 0;
      learn.awayKey = away ? step.key : null;
    }
    const longAway = away && Date.now() - learn.awaySince >= 400;
    if (i === 0) pending = allowReveal && away && !longAway && item.plan !== null && !learn.follow.busy && !blocked;
    if (allowReveal && i === 0 && ['hidden', 'offscreen', 'needs-track', 'missing'].includes(item.status) && item.plan !== null && !learn.follow.busy && !blocked && (!away || longAway)) {
      learn.saved ??= beforeMove;
      learn.selfAt = performance.now();
      item = reveal(item);
    }
    found.push(mark(item));
  });
  // Learn is about to open the view that holds the control: the card waits for it instead of
  // appearing on the wrong view first.
  if (pending) {
    em.clear();
    learn.waiting = 'reveal';
    return [];
  }
  if (allowReveal && !learn.follow.busy && !blocked && found.length) {
    const shown = found.filter((item) => ['visible', 'offscreen'].includes(item.status) && item.rect);
    const whole = shown.map((item) => evidenceOf(item) || item.rect);
    // When the whole rows or strips do not fit between the transport and the panel, keep each
    // edited control together with the name at the top of its row or strip.
    const area = safeBox();
    const span = whole.length ? Math.max(...whole.map((r) => r.top + r.height)) - Math.min(...whole.map((r) => r.top)) : 0;
    const rects = span <= area.bottom - area.top - 24 ? whole : shown.flatMap((item, i) => [item.rect, { left: whole[i].left, top: whole[i].top, width: whole[i].width, height: Math.min(36, whole[i].height) }]);
    if (rects.length && bringIntoSafe(rects)) {
      learn.saved ??= beforeMove;
      learn.selfAt = performance.now();
      found.forEach((item, i) => { found[i] = mark(resolve(item.target)); });
    }
  }
  // Selecting a track or switching a view can start Studio loading again (the roll's notes).
  const still = settledNow();
  if (!still.settled) {
    em.clear();
    learn.waiting = still.reason;
    return [];
  }
  const late = controlGate(step, found, gate);
  if (late) {
    em.clear();
    learn.waiting = late;
    return [];
  }
  found.forEach((item, i) => { found[i] = mark(item); });
  const list = [];
  found.forEach((item, i) => {
    if (!['visible', 'offscreen'].includes(item.status) || !item.rect) return;
    const metrics = measure(item.rect, { width: innerWidth, height: innerHeight });
    const methods = choose(metrics, {
      canvas: item.canvas, linked: linkedIndex.has(i), narrow: narrow(), busy: learn.follow.busy, reducedMotion: reducedMotion(), count: targets.length, revealed: Boolean(learn.saved),
      overrides: learn.auto ? {} : { frame: learn.overrides.frame, tint: learn.overrides.tint, zoom: learn.overrides.zoom === 'none' ? 'none' : learn.zoomStyle === 'auto' ? true : learn.zoomStyle },
    });
    const color = linkedIndex.has(i) ? linkedIndex.get(i) % 4 : i % 4;
    const letter = linkedIndex.has(i) ? String.fromCharCode(65 + step.links[linkedIndex.get(i)].indexOf(i)) : targets.length > 1 ? String(i + 1) : '';
    list.push({
      found: item, methods, color, linked: linkedIndex.has(i), stale: item.stale,
      tag: methods.frame || methods.tint || methods.zoom !== 'none' ? { index: stepNumber(step) + letter, text: tagText(step, item.target, i) + (item.stale ? '  · now ' + item.now : item.changedSince ? '  · changed since' : '') } : null,
      measure: () => {
        const again = resolve(item.target);
        return ['visible', 'offscreen'].includes(again.status) ? again.rect : null;
      },
      evidence: () => {
        const again = resolve(item.target);
        return ['visible', 'offscreen'].includes(again.status) ? evidenceOf(again) : null;
      },
      locate: () => {
        const again = resolve(item.target);
        return ['visible', 'offscreen'].includes(again.status) ? again.el : null;
      },
    });
  });
  em.show(list, { motion: reducedMotion() ? 'instant' : 'smooth', bottom: safeBox().bottom });
  return found;
}

function stepNumber(step) {
  return String(learn.steps.indexOf(step) + 1);
}

function current() {
  return learn.steps.find((step) => step.key === learn.follow.cursor) || null;
}

function songSteps() {
  return learn.steps;
}

async function poll() {
  learn.timer = 0;
  if (!learn.enabled) return;
  let more = false;
  try {
    if (document.visibilityState === 'visible') {
      const song = state.songId;
      if (song !== learn.song) {
        learn.song = song;
        learn.events = [];
        learn.seq = 0;
        learn.saved = null;
        learn.mineView = null;
        learn.chosen = null;
        learn.chosenRoll = null;
        learn.rollSync = null;
        learn.rollFail = null;
        learn.selfAt = 0;
        learn.emphasis.clear();
        rebuild();
      }
      const res = await getJson('/api/learn/events?since=' + learn.seq + '&song=' + encodeURIComponent(song || ''));
      if (!res.enabled) {
        setEnabled(false, { remote: true });
        return;
      }
      if (res.session !== learn.session) {
        learn.session = res.session;
        learn.events = [];
      }
      if (state.songId === song) {
        const known = new Set(learn.events.map((event) => event.seq));
        const fresh = res.events.filter((event) => !known.has(event.seq) && (!event.songId || event.songId === song));
        learn.dropped = res.dropped;
        if (fresh.length || res.seq < learn.seq) {
          learn.events = learn.events.concat(fresh).filter((event) => event.seq <= res.seq);
          rebuild({ live: true });
        }
        learn.seq = Math.max(learn.seq, res.seq);
        more = Boolean(res.more);
        if (state.song !== learn.songRef) {
          learn.songRef = state.song;
          learn.songAt = Date.now();
          if (learn.follow.shown && !learn.waiting) show({ allowReveal: learn.follow.following && !learn.userMoved });
        }
      }
    }
  } catch (error) {
    console.debug('Learn Mode update delayed.', error.message);
  }
  if (learn.enabled) learn.timer = setTimeout(poll, more ? 0 : POLL_MS);
}

function rebuild({ live = false } = {}) {
  const beatsPerBar = state.song?.song ? timing(state.song.song).beatsPerBar : 4;
  const previous = learn.steps.length;
  const tracks = state.song?.song?.tracks;
  const faders = tracks && typeof tracks === 'object' ? Object.fromEntries(Object.entries(tracks).map(([id, track]) => [id, track?.gain_db])) : null;
  learn.steps = buildSteps(learn.events.filter((event) => !event.songId || event.songId === learn.song), { beatsPerBar, faders });
  const keys = learn.steps.map((step) => step.key);
  for (const step of learn.steps) if (!learn.arrived.has(step.key) || step.outcome === 'running') learn.arrived.set(step.key, Date.now());
  const before = learn.follow.cursor;
  dispatch({ type: 'steps', song: learn.song, keys, live });
  render();
  const step = current();
  if (learn.steps.length > previous && learn.follow.following && step) announce(step);
  if (learn.follow.cursor !== before || (step && step.key === learn.shownKey && step.outcome !== learn.shownOutcome)) show({ allowReveal: learn.follow.following });
}

function show({ allowReveal = true, settled = false } = {}) {
  if (!learn.enabled) return;
  const step = current();
  learn.shownKey = step?.key || null;
  learn.shownOutcome = step?.outcome || null;
  const found = emphasize(step, { allowReveal });
  waitFor(step, allowReveal);
  renderExplain(step, found);
  learn.lastFound = found;
  placeCard(found);
  requestAnimationFrame(() => requestAnimationFrame(() => learn.shownKey === (step?.key || null) && placeCard(found)));
  clearTimeout(learn.cameraTimer);
  if (!settled && learn.emphasis.camera) learn.cameraTimer = setTimeout(() => learn.shownKey === (step?.key || null) && show({ allowReveal: false, settled: true }), reducedMotion() ? 50 : 640);
  clearTimeout(learn.settleTimer);
  if (allowReveal && step) {
    learn.userMoved = false;
    let tries = 0;
    const settle = () => {
      if (learn.userMoved || learn.follow.busy || !learn.follow.shown || learn.follow.cursor !== step.key) return;
      const again = emphasize(step, { allowReveal: true });
      waitFor(step, true);
      renderExplain(step, again);
      placeCard(again);
      if (++tries < 3) learn.settleTimer = setTimeout(settle, 450);
    };
    learn.settleTimer = setTimeout(settle, 450);
  }
}

// While Studio is still loading the song after a step, Learn shows nothing on the controls and looks
// again shortly. RELOAD_MS bounds the wait for a value that never arrives (judgeModel then calls it changed).
function waitFor(step, allowReveal) {
  const ui = learn.ui;
  clearTimeout(learn.waitTimer);
  ui?.panel.toggleAttribute('data-waiting', Boolean(learn.waiting && step));
  // Past RELOAD_MS the explanation shows in the strip, still pointing at nothing.
  ui?.panel.toggleAttribute('data-unshown', Boolean(learn.waiting && step && Date.now() - (learn.arrived.get(step.key) || 0) >= RELOAD_MS));
  if (ui) render();
  if (!learn.waiting || !step) return;
  if (learn.waiting === 'roll' && learn.rollFail && learn.rollFail.songId === state.songId && learn.rollFail.stepKey === step.key) return;
  learn.waitTimer = setTimeout(() => {
    if (learn.enabled && learn.follow.shown && learn.follow.cursor === step.key) show({ allowReveal: allowReveal && !learn.userMoved });
  }, 120);
}

// Studio can start loading again while Learn points (another edit, Undo, a reload). Checked on every
// frame, so the marks and the card are gone before Studio paints its empty song, roll or lanes.
function guard() {
  learn.guardFrame = requestAnimationFrame(guard);
  if (!learn.follow.shown || learn.waiting || !learn.emphasis) return;
  const pointing = learn.emphasis.layer.querySelector(':scope > :not([hidden])') || learn.emphasis.camera || learn.ui?.explain.hasAttribute('data-anchored');
  if (!pointing) return;
  const settled = settledNow();
  if (!settled.settled) {
    learn.emphasis.clear();
    learn.waiting = settled.reason;
    waitFor(current(), learn.follow.following);
    return;
  }
  // An in-place refresh can change the song before the next Learn poll carries the new step. The old
  // step's after-value or roll notes no longer match, so its marks must go now, not wait for the poll.
  const step = current();
  if (!step) return;
  const gate = modelGate(step, step.targets.slice(0, 6));
  const late = gate.wait ? gate.wait : controlGate(step, learn.lastFound || [], gate);
  if (!late) return;
  learn.emphasis.clear();
  learn.waiting = late;
  waitFor(step, learn.follow.following);
}

function announce(step) {
  const status = learn.ui?.live;
  if (!status) return;
  status.textContent = 'Agent: ' + step.title + (step.outcome === 'failed' ? ' (failed)' : step.outcome === 'no-change' ? ' (no change)' : '');
}

function button(label, onclick, extra = {}) {
  return h('ui-toolbar-button', null, h('button', { type: 'button', class: 'learn-btn', onclick, ...extra }, label));
}

function toggle(label, pressed, onchange, extra = {}) {
  const el = h('ui-toggle', { value: extra.value || null }, h('button', { type: 'button', class: 'learn-btn', 'aria-label': extra.aria || null }, label));
  if (pressed && !extra.value) el.setAttribute('default-pressed', '');
  if (onchange) el.addEventListener('pressedchange', (event) => onchange(Boolean(event.detail.value)));
  return el;
}

function buildPanel() {
  const live = h('p', { class: 'learn-live', role: 'status', 'aria-live': 'polite' });
  const status = h('p', { class: 'learn-state' });
  const follow = toggle('Follow agent', true, (on) => {
    dispatch({ type: on ? 'follow' : 'pause' });
    render();
    if (on) {
      learn.rollFail = null;
      show({ allowReveal: true });
    }
  });
  const methods = h('ui-toggle-group', { multiple: '', 'aria-label': 'Highlight with', class: 'learn-methods' },
    toggle('Frame', false, null, { value: 'frame' }), toggle('Tint', false, null, { value: 'tint' }), toggle('Zoom', false, null, { value: 'zoom' }));
  methods.addEventListener('valuechange', (event) => {
    const value = event.detail.value || [];
    learn.auto = false;
    learn.overrides = { frame: value.includes('frame'), tint: value.includes('tint'), zoom: value.includes('zoom') ? 'on' : 'none' };
    setPressed(learn.ui.auto, false);
    render();
    show({ allowReveal: false });
  });
  const zoomStyle = h('ui-toggle-group', { 'aria-label': 'Zoom style', deselectable: 'false', 'default-value': 'auto', class: 'learn-zoomstyle' },
    toggle('Auto zoom', false, null, { value: 'auto' }), toggle('Close-up', false, null, { value: 'lens' }), toggle('Camera', false, null, { value: 'camera' }));
  zoomStyle.addEventListener('valuechange', (event) => {
    learn.zoomStyle = (event.detail.value || [])[0] || 'auto';
    show({ allowReveal: false });
  });
  const auto = toggle('Auto', true, (on) => {
    learn.auto = on;
    render();
    show({ allowReveal: false });
  });
  const tools = h('ui-toolbar', { 'aria-label': 'Learn Mode controls', class: 'learn-tools' },
    button('Previous', () => move('prev'), { 'aria-keyshortcuts': 'Alt+ArrowLeft' }),
    button('Next', () => move('next'), { 'aria-keyshortcuts': 'Alt+ArrowRight' }),
    follow,
    button('Back to my view', () => backToMyView(), { 'aria-keyshortcuts': 'Escape' }),
    h('ui-toolbar-separator'),
    auto, methods, zoomStyle,
  );
  const list = h('ui-listbox', { 'aria-label': 'Agent steps', class: 'learn-steps', orientation: 'horizontal', loop: 'false', deselectable: 'false' });
  list.addEventListener('valuechange', (event) => {
    const key = event.detail.value;
    if (!key || learn.rendering) return;
    learn.rollFail = null;
    if (key === learn.follow.cursor) {
      show({ allowReveal: true });
      return;
    }
    dispatch({ type: 'inspect', key });
    render();
    show({ allowReveal: true });
  });
  const explain = h('article', { class: 'learn-explain', 'aria-label': 'Step explanation' });
  // In the phone sheet the explanation scrolls on its own; data-more fades its edge while text is below.
  const more = () => explain.toggleAttribute('data-more', explain.scrollHeight - explain.scrollTop - explain.clientHeight > 2);
  explain.addEventListener('scroll', more, { passive: true });
  new ResizeObserver(more).observe(explain);
  new MutationObserver(more).observe(explain, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'aria-expanded'] });
  const coverage = h('ui-collapsible', { class: 'learn-about' },
    h('ui-collapsible-trigger', null, h('button', { type: 'button', 'aria-expanded': 'false', class: 'learn-link' }, 'What Learn Mode can and cannot see')),
    h('ui-collapsible-panel', { hidden: '' }, h('ul', null, GAPS.map((gap) => h('li', { text: gap })))));
  const panel = h('section', { class: 'learn', 'aria-label': 'Learn Mode', 'data-layout': 'hybrid' },
    h('header', { class: 'learn-head' }, h('span', { class: 'learn-title', text: 'Learn' }), status, live),
    h('div', { class: 'learn-body' }, list, explain),
    h('footer', { class: 'learn-foot' }, tools, coverage));
  document.body.append(panel);
  setSafeArea(() => {
    const docked = !panel.hidden;
    return { top: stickyTop(), right: 0, left: 0, bottom: docked ? innerHeight - panel.getBoundingClientRect().top + 8 : 0 };
  });
  new ResizeObserver(() => {
    const docked = !panel.hidden;
    document.documentElement.style.setProperty('--learn-dock-h', docked ? Math.ceil(panel.offsetHeight + 28) + 'px' : '0px');
  }).observe(panel);
  return { panel, status, live, list, explain, follow, methods, auto, zoomStyle };
}

// Studio's own top clearance: its declared scroll padding, or a pinned transport's lower edge.
function stickyTop() {
  const padding = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
  const bar = document.querySelector('.transport');
  const pinned = bar && /sticky|fixed/.test(getComputedStyle(bar).position) ? Math.max(0, bar.getBoundingClientRect().bottom) : 0;
  return Math.max(padding, pinned);
}

function setPressed(el, value) {
  if (el && el.pressed !== value) el.pressed = value;
}

function move(direction) {
  learn.rollFail = null;
  dispatch({ type: direction });
  render();
  show({ allowReveal: true });
}

// The view to go back to: the one the musician last set up themselves. Learn's own snapshot is only a
// fallback, as it is taken when Learn first moves, after an agent edit may already have reloaded Studio.
function goBack() {
  const from = learn.gestures;
  learn.restoring = true;
  const own = learn.mineView?.songId === state.songId ? learn.mineView : null;
  void restoreView(mine(own || learn.saved), { wanted: () => learn.gestures === from }).finally(() => { learn.restoring = false; });
}

function backToMyView() {
  dispatch({ type: 'return' });
  learn.emphasis.clear();
  learn.rollFail = null;
  goBack();
  learn.saved = null;
  renderExplain(current(), []);
  placeCard([]);
  render();
}

function render() {
  const ui = learn.ui;
  if (!ui) return;
  const f = learn.follow;
  const count = learn.steps.length;
  ui.status.textContent = !count ? 'Waiting for the agent. Steps appear here as it works.' : learn.waiting && f.shown ? 'Step ' + (learn.steps.findIndex((step) => step.key === f.cursor) + 1) + (learn.waiting === 'running' ? ' · still running, marked once it is done' : ui.panel.hasAttribute('data-unshown') ? ' · Studio does not show this change yet, so nothing is marked' : ' · showing it once Studio has loaded the change') : f.busy && f.following ? 'Waiting until you finish ' + (f.busy === 'drag' ? 'dragging' : 'typing') : f.following ? 'Following the agent' : 'Paused' + (f.unseen ? ' · ' + f.unseen + ' new step' + (f.unseen === 1 ? '' : 's') : '');
  setPressed(ui.follow, f.following);
  setPressed(ui.auto, learn.auto);
  ui.panel.toggleAttribute('data-manual', !learn.auto);
  ui.panel.toggleAttribute('data-has-steps', count > 0);
  learn.rendering = true;
  const keys = learn.steps.map((step) => step.key).join('|');
  if (ui.list.dataset.keys !== keys || ui.list.dataset.outcomes !== learn.steps.map((step) => step.outcome + (step.undoneBy ? 'u' : '')).join('|')) {
    ui.list.dataset.keys = keys;
    ui.list.dataset.outcomes = learn.steps.map((step) => step.outcome + (step.undoneBy ? 'u' : '')).join('|');
    const items = [];
    let group = null;
    learn.steps.forEach((step, index) => {
      const [label, glyph] = OUTCOME[step.undoneBy ? 'undone' : step.outcome] || OUTCOME.applied;
      const item = h('ui-listbox-item', { value: step.key, class: 'learn-step', 'data-outcome': step.undoneBy ? 'undone' : step.outcome, 'data-read': step.readOnly ? '' : null, 'data-group': step.group ? (step.group === group ? 'cont' : 'start') : null, 'aria-label': (index + 1) + '. ' + step.title + ', ' + label + (step.groupSize ? ', part of ' + step.groupSize + ' quick edits' : '') },
        h('span', { class: 'learn-step-n', text: String(index + 1) }), h('span', { class: 'learn-step-glyph', 'aria-hidden': 'true', text: glyph }), h('span', { class: 'learn-step-title', title: step.title, text: chipTitle(step.title) }));
      group = step.group || null;
      items.push(item);
    });
    ui.list.replaceChildren(...items);
  }
  if (f.cursor && ui.list.value !== f.cursor) ui.list.value = f.cursor;
  const chip = [...ui.list.children].find((item) => item.getAttribute('value') === f.cursor);
  if (chip) {
    const left = chip.getBoundingClientRect().left - ui.list.getBoundingClientRect().left + ui.list.scrollLeft;
    if (left < ui.list.scrollLeft || left + chip.offsetWidth > ui.list.scrollLeft + ui.list.clientWidth) ui.list.scrollLeft = Math.max(0, left - 8);
  }
  learn.rendering = false;
}

// Step chips are short: a long title ends at a word, never inside one. The card shows it whole.
function chipTitle(title, max = 28) {
  if (title.length <= max) return title;
  const cut = title.slice(0, max + 1).replace(/\s+\S*$/, '');
  return (cut || title.slice(0, max)).replace(/[\s,;:·–-]+$/, '') + '…';
}

function row(label, ...content) {
  return h('div', { class: 'learn-row' }, h('dt', { text: label }), h('dd', null, ...content));
}

function renderExplain(step, found) {
  const ui = learn.ui;
  if (!ui) return;
  if (!step) {
    ui.explain.replaceChildren(h('p', { class: 'learn-empty', text: learn.steps.length ? 'Choose a step to see what the agent did.' : 'When the agent changes this song, each step appears here with what changed, where, and what to listen for.' }));
    return;
  }
  const index = learn.steps.indexOf(step);
  const [label, glyph] = OUTCOME[step.undoneBy ? 'undone' : step.outcome] || OUTCOME.applied;
  const time = step.at ? new Date(step.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
  const kicker = ['Step ' + (index + 1) + ' of ' + learn.steps.length, time, SURFACE[step.surface] || '', step.groupSize ? 'one of ' + step.groupSize + ' quick edits' : '', step.backfill ? 'before Learn Mode was on' : ''].filter(Boolean).join(' · ');
  const changes = step.changes.slice(0, 8).map((change) => h('li', { class: 'learn-change' },
    h('span', { class: 'learn-change-label', text: change.label }),
    change.said ? null : change.summary ? h('span', { class: 'learn-change-values', text: change.summary }) : h('span', { class: 'learn-change-values' }, h('span', { class: 'learn-before', text: change.before }), h('span', { class: 'learn-arrow', 'aria-label': 'to', text: '→' }), h('span', { class: 'learn-after', text: change.after })),
    change.delta ? h('span', { class: 'learn-delta', text: change.delta }) : null,
    change.bars ? h('span', { class: 'learn-bars', text: change.bars }) : null,
    change.detail?.length ? h('span', { class: 'learn-detail', text: change.detail.join(' · ') }) : null));
  const where = found.map((item, i) => {
    if (item.status === 'missing') return item.plan ? 'In ' + (item.plan.view || item.plan.pane) + ' (use Show it)' : 'Not on screen: this control no longer exists here';
    const role = step.links.some(([, b]) => b === i) ? ' (receives it, unchanged)' : '';
    return item.where + role + (item.status === 'hidden' ? ' (hidden — use Show it)' : '') + (item.status === 'needs-track' ? ' (not marked: the roll is showing another track — use Show it)' : '') + (item.status === 'offscreen' ? ' (not in view — use Show it)' : '') + (item.stale ? ' · changed since, now ' + item.now : item.changedSince ? ' · changed since' : '');
  }).filter(Boolean);
  const hidden = found.find((item) => ['hidden', 'offscreen', 'needs-track'].includes(item.status) || (item.status === 'missing' && item.plan));
  const details = h('ui-collapsible', { class: 'learn-more' },
    h('ui-collapsible-trigger', null, h('button', { type: 'button', 'aria-expanded': 'false', class: 'learn-link' }, 'More about this step')),
    h('ui-collapsible-panel', { hidden: '' }, h('dl', { class: 'learn-facts' },
      row('Where', step.visual ? (where.length ? where.join(' · ') : 'Not shown: Learn Mode is showing your view') : 'Nothing to point at: this action has no control on screen'),
      step.why && step.why.kind !== 'agent' ? row('In general', h('span', { text: step.why.text })) : null,
      row('When', kicker))));
  const body = [
    h('h3', { class: 'learn-heading' }, h('span', { class: 'learn-outcome', 'data-outcome': step.undoneBy ? 'undone' : step.outcome }, h('span', { 'aria-hidden': 'true', text: glyph }), ' ' + label), h('span', { text: step.title })),
    changes.length ? h('ul', { class: 'learn-changes' }, changes) : h('p', { class: 'learn-what', text: step.what }),
    step.related ? h('p', { class: 'learn-related', text: step.related }) : null,
    h('dl', { class: 'learn-facts learn-essentials' },
      step.why?.kind === 'agent' ? row('Agent’s reason', h('span', { class: 'learn-quote', text: step.why.text })) : null,
      step.listen ? row('Hear it', h('span', { text: step.listen.text.replace(/^Listen (for|to) /, (m) => '').replace(/^./, (c) => c.toUpperCase()) })) : null,
      step.concurrent ? row('Note', 'You edited this song at the same moment, so part of this change may be yours.') : null,
      step.undoneBy ? row('Undone', 'A later undo reverted exactly this change.') : null),
  ].filter(Boolean);
  // A settling step redraws the card several times. Its two buttons keep their element for the same step,
  // or a redraw loses a tap on them and closes the details just opened.
  const kept = (selector) => ui.cardStep === step.key ? ui.explain.querySelector(':scope > ' + selector) : null;
  ui.hidden = hidden;
  const showIt = hidden && !learn.follow.busy ? kept('.learn-reveal') || h('button', { type: 'button', class: 'learn-btn learn-reveal', text: 'Show it', onclick: () => { learn.rollFail = null; learn.saved ??= snapshotView(); const again = reveal(ui.hidden); void again; show({ allowReveal: true }); } }) : null;
  const more = kept('.learn-more');
  more?.querySelector('dl').replaceWith(details.querySelector('dl'));
  ui.cardStep = step.key;
  const next = [...body, showIt, more || details].filter(Boolean);
  for (const node of [...ui.explain.children]) if (!next.includes(node)) node.remove();
  // Insert around the kept nodes: moving one would drop a press that is on it.
  next.forEach((node, index) => { if (ui.explain.children[index] !== node) ui.explain.insertBefore(node, ui.explain.children[index] || null); });
}

const overlapArea = (a, b) => Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
const boxOf = (el) => {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
};

// The explanation card sits beside the evidence (control, label, value, phrase) and never on it.
// When no clear space exists it docks into the strip, which reserves its own room.
function placeCard(found) {
  const ui = learn.ui;
  if (!ui) return;
  const card = narrow() ? null : ui.explain;
  const clearCard = (el) => {
    el.style.removeProperty('--learn-card-x');
    el.style.removeProperty('--learn-card-y');
    el.removeAttribute('data-anchored');
  };
  for (const el of [ui.panel, ui.explain]) if (el !== card) clearCard(el);
  const marks = [...learn.emphasis.layer.querySelectorAll('.learn-mark:not([hidden])')].map(boxOf);
  const visible = found.some((item) => item.status === 'visible' && item.rect);
  if (!card || !visible || !marks.length || !learn.follow.shown) {
    if (card) clearCard(card);
    ui.panel.removeAttribute('data-card-docked');
    return;
  }
  // The card stays put until the close-up it has to keep clear of is there: not while the view zooms back,
  // and not before the close-up's first frame.
  if (!learn.emphasis.camera && card.hasAttribute('data-anchored') && (learn.emphasis.moving || learn.emphasis.layer.querySelector('.learn-lens:not([hidden], [data-spot]), .learn-lens[data-pending]'))) return;
  const wasDocked = ui.panel.hasAttribute('data-card-docked');
  if (wasDocked) ui.panel.removeAttribute('data-card-docked');
  const area = safeBox();
  const w = card.offsetWidth || 340;
  const hgt = card.offsetHeight || 300;
  const gap = 20;
  const evidence = learn.emphasis.evidence.length ? learn.emphasis.evidence : marks;
  const extras = [...learn.emphasis.layer.querySelectorAll('.learn-tag:not([hidden]), .learn-lens:not([hidden])')].map(boxOf);
  const all = evidence.concat(marks);
  const union = all.reduce((u, r) => ({ left: Math.min(u.left, r.left), top: Math.min(u.top, r.top), right: Math.max(u.right, r.left + r.width), bottom: Math.max(u.bottom, r.top + r.height) }), { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
  const lead = marks[0];
  const midY = lead.top + lead.height / 2 - hgt / 2;
  const midX = lead.left + lead.width / 2 - w / 2;
  const spots = [
    { x: union.right + gap, y: midY },
    { x: union.left - w - gap, y: midY },
    { x: midX, y: union.bottom + gap },
    { x: midX, y: union.top - hgt - gap },
    { x: union.right + gap, y: union.top },
    { x: union.left - w - gap, y: union.top },
    { x: innerWidth - w - 16, y: midY },
    { x: 16, y: midY },
  ];
  let best = null;
  spots.forEach((raw, i) => {
    const x = Math.min(Math.max(12, raw.x), innerWidth - w - 12);
    const y = Math.min(Math.max(area.top + 12, raw.y), area.bottom - hgt - 12);
    const box = { left: x, top: y, width: w, height: hgt };
    const hides = evidence.concat(marks).reduce((sum, r) => sum + overlapArea(box, r), 0);
    const crowd = extras.reduce((sum, r) => sum + overlapArea(box, r), 0);
    const score = hides * 50 + crowd * 5 + Math.hypot(x + w / 2 - (lead.left + lead.width / 2), y + hgt / 2 - (lead.top + lead.height / 2)) + i * 10;
    if (!best || score < best.score) best = { x, y, score, hides };
  });
  if (best.hides > 0) {
    clearCard(card);
    ui.panel.setAttribute('data-card-docked', '');
    return;
  }
  card.style.setProperty('--learn-card-x', Math.round(best.x) + 'px');
  card.style.setProperty('--learn-card-y', Math.round(best.y) + 'px');
  card.setAttribute('data-anchored', '');
}

function watchPerson() {
  const set = (kind) => {
    if (learn.follow.busy === kind) return;
    dispatch(kind ? { type: 'busy', kind } : { type: 'idle' });
    if (kind && learn.emphasis.camera) learn.emphasis.clearCamera();
    render();
    if (!kind && learn.follow.shown) show({ allowReveal: learn.follow.following && !learn.userMoved });
  };
  document.addEventListener('click', (event) => {
    if (!learn.enabled || !event.isTrusted || !event.target.closest?.('#retry-save')) return;
    learn.rollFail = null;
    setTimeout(() => {
      if (learn.enabled && learn.follow.shown) show({ allowReveal: learn.follow.following });
    }, 0);
  }, true);
  document.addEventListener('pointerdown', (event) => {
    if (!learn.enabled || event.target.closest?.('.learn')) return;
    set('drag');
  }, true);
  const up = () => {
    if (learn.follow.busy !== 'drag') return;
    clearTimeout(learn.busyTimer);
    learn.busyTimer = setTimeout(() => set(null), 250);
  };
  document.addEventListener('pointerup', up, true);
  document.addEventListener('pointercancel', up, true);
  document.addEventListener('focusin', (event) => {
    if (!learn.enabled || event.target.closest?.('.learn')) return;
    if (event.target.matches?.('textarea, [contenteditable], input:not([type=range]):not([type=checkbox]):not([type=radio]):not([type=button])')) set('typing');
  });
  document.addEventListener('focusout', () => {
    if (learn.follow.busy === 'typing') set(null);
  });
  document.addEventListener('keydown', (event) => {
    if (!learn.enabled || event.defaultPrevented || event.key !== 'Escape') return;
    if (event.target.closest?.('dialog, [role=dialog], select, textarea, input:not([type=range])')) return;
    if (learn.follow.shown || learn.saved) {
      event.preventDefault();
      backToMyView();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (!learn.enabled || event.defaultPrevented || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    if (!learn.steps.length || event.target.closest?.('input, select, textarea, [contenteditable], dialog, [role=dialog]')) return;
    // Capture before Studio's roll scrollbar sees the arrow: Alt+Left/Right is Learn's promised step
    // shortcut, and plain arrows on the roll keep panning it.
    event.preventDefault();
    event.stopPropagation();
    move(event.key === 'ArrowLeft' ? 'prev' : 'next');
  }, true);
  // The musician's own view: page scrolling, a roll pan or zoom, a note selection and the track, view or
  // pane they pick. Learn's own moves (and a control scrolled into view to be tapped) are never noted.
  let ownTimer = 0;
  let ownBase = null;
  let lastOwn = null;
  let gestureAt = 0;
  let gestureSong = null;
  let pointerBase = null;
  let keyBase = null;
  const rollPart = (view) => JSON.stringify([
    view.midiTrack, Math.round(view.zoom * 1e6), Math.round(view.roll * 1e6),
    (view.selectedNotes || []).map((note) => [Math.round(note.beat * 1e4), Math.round(note.dur * 1e4), note.pitch, note.vel ?? 0, note.ch ?? 0, note.track ?? 0]),
  ]);
  const newestMine = (songId) => learn.mineView?.songId === songId ? { ...learn.mineView } : null;
  const pageScroll = (event) => {
    const target = event?.target;
    return !target || target === document || target === document.documentElement || target === document.body || target === window;
  };
  const ownScroll = () => !learn.restoring && performance.now() - gestureAt < 2000 && performance.now() - (learn.selfAt || 0) > 180 && Boolean(state.song) && state.song === gestureSong;
  const flushOwnScroll = () => {
    ownTimer = 0;
    const base = ownBase;
    ownBase = null;
    if (!learn.enabled || !base || state.songId !== base.songId) return;
    const same = state.song === base.song;
    const captured = lastOwn?.song === base.song ? lastOwn.view : null;
    const view = same ? snapshotView() : captured || base.view;
    const mine = newestMine(base.songId) || { ...base.view };
    const autoSince = (learn.selfAt || 0) > (base.startAt || base.at);
    // If Learn moved the page while the scroll timer ran, keep the page position captured from the
    // musician's own scroll frames, not the position Learn or a restored view left behind.
    const page = autoSince ? captured || base.view : view;
    mine.x = page.x;
    mine.y = page.y;
    mine.scrollers = page.scrollers;
    if (!autoSince && rollPart(view) !== rollPart(base.view)) {
      mine.midiTrack = view.midiTrack;
      mine.zoom = view.zoom;
      mine.roll = view.roll;
      mine.selectedNotes = view.selectedNotes;
      mine.selectedTrack = view.selectedTrack;
      if (view.midiTrack) learn.chosenRoll = view.midiTrack;
    }
    learn.mineView = mine;
  };
  const queueScrollNote = () => {
    if (!learn.enabled || !state.song) return;
    learn.gestures += 1;
    const at = performance.now();
    if (!ownBase || ownBase.song !== state.song) ownBase = { song: state.song, songId: state.songId, at, startAt: at, view: snapshotView() };
    else ownBase.at = at;
    clearTimeout(ownTimer);
    ownTimer = setTimeout(flushOwnScroll, 420);
  };
  let scrollQueued = false;
  addEventListener('scroll', (event) => {
    if (!learn.enabled || scrollQueued || !pageScroll(event) || !ownScroll()) return;
    scrollQueued = true;
    requestAnimationFrame(() => {
      scrollQueued = false;
      if (learn.enabled && ownScroll() && state.song === gestureSong) lastOwn = { song: state.song, at: performance.now(), view: snapshotView() };
    });
  }, { passive: true, capture: true });
  addEventListener('scrollend', (event) => {
    if (!learn.enabled || !pageScroll(event) || !ownScroll()) return;
    if (state.song) lastOwn = { song: state.song, at: performance.now(), view: snapshotView() };
    if (ownBase) {
      clearTimeout(ownTimer);
      ownTimer = setTimeout(flushOwnScroll, 180);
    }
  }, { passive: true, capture: true });
  const scrollKeys = ['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '];
  for (const type of ['wheel', 'touchmove', 'keydown']) {
    addEventListener(type, (event) => {
      if (event.target?.closest?.('.learn')) return;
      if (type === 'keydown') {
        if (!scrollKeys.includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.target?.closest?.('input, select, textarea, [contenteditable]')) return;
      }
      learn.userMoved = true;
      gestureAt = performance.now();
      gestureSong = state.song;
      queueScrollNote();
    }, { passive: true, capture: true });
  }
  // A track pick is noted from what the musician's own action changed as it ran, on the same song: a
  // reload resets the tracks on its own, and a click that changes neither track says nothing about it.
  let pickFrom = null;
  const notePick = (event) => {
    pickFrom = state.song && !event?.target?.closest?.('.learn') ? { song: state.song, selected: state.selected, roll: state.midiTrack } : null;
  };
  const recordPick = (event) => {
    const from = pickFrom;
    pickFrom = null;
    if (!learn.enabled || !event || event.target?.closest?.('.learn') || !from || !state.song || state.song !== from.song) return;
    // Tapping a track Learn had already selected changes nothing, and is still the musician's pick.
    const named = Boolean(event.target.closest?.('.track-name, .lane-label, .strip-name'));
    if (named || state.selected !== from.selected) learn.chosen = state.selected;
    if (state.midiTrack !== from.roll || (named && state.midiTrack === state.selected)) learn.chosenRoll = state.midiTrack || learn.chosenRoll;
  };
  const finishPointer = () => {
    const base = pointerBase;
    pointerBase = null;
    if (!learn.enabled || !base || !state.song || state.song !== base.song || state.songId !== base.songId) return;
    const view = snapshotView();
    const autoSince = (learn.selfAt || 0) > base.at;
    const rollChanged = !autoSince && rollPart(view) !== rollPart(base.view);
    const frameChanged = base.view.view !== view.view || base.view.pane !== view.pane || base.view.selected !== view.selected || (!autoSince && base.view.midiTrack !== view.midiTrack);
    if (!rollChanged && !frameChanged) return;
    const mine = newestMine(state.songId) || { ...base.view };
    mine.view = view.view;
    mine.pane = view.pane;
    mine.selected = view.selected;
    mine.x = view.x;
    mine.y = view.y;
    mine.scrollers = view.scrollers;
    mine.focus = view.focus;
    if (!autoSince) {
      mine.midiTrack = view.midiTrack;
      mine.zoom = view.zoom;
      mine.roll = view.roll;
      mine.selectedNotes = view.selectedNotes;
      mine.selectedTrack = view.selectedTrack;
      if (view.midiTrack && (rollChanged || base.view.midiTrack !== view.midiTrack)) learn.chosenRoll = view.midiTrack;
      // A roll gesture picks no track: only a selection the gesture itself changed is the musician's.
      if (rollChanged && view.selected !== base.view.selected) learn.chosen = view.selected;
    }
    learn.mineView = mine;
  };
  document.addEventListener('pointerdown', (event) => {
    if (event.target.closest?.('.learn')) { pointerBase = null; notePick(event); return; }
    if (!learn.enabled) { pointerBase = null; return; }
    learn.gestures += 1;
    learn.userMoved = true;
    pointerBase = { song: state.song, songId: state.songId, at: performance.now(), view: snapshotView() };
    notePick(event);
  }, true);
  const releasePointer = () => {
    if (pointerBase) setTimeout(finishPointer, 0);
  };
  document.addEventListener('pointerup', releasePointer, true);
  document.addEventListener('pointercancel', () => { pointerBase = null; }, true);
  document.addEventListener('click', recordPick, false);
  document.addEventListener('change', recordPick, false);
  document.addEventListener('change', (event) => {
    if (!learn.enabled || !event.isTrusted || event.target?.closest?.('.learn') || event.target.id !== 'midi-track' || !state.song) return;
    const view = snapshotView();
    const mine = newestMine(state.songId) || { ...view };
    mine.midiTrack = view.midiTrack;
    mine.zoom = view.zoom;
    mine.roll = view.roll;
    mine.selectedNotes = view.selectedNotes;
    mine.selectedTrack = view.selectedTrack;
    mine.focus = view.focus;
    if (view.midiTrack) learn.chosenRoll = view.midiTrack;
    learn.mineView = mine;
  }, false);
  document.addEventListener('keydown', (event) => {
    if (!learn.enabled || event.target.closest?.('.learn') || event.key === 'Escape' || event.altKey) return;
    if (!['Alt', 'Control', 'Meta', 'Shift'].includes(event.key)) {
      if (!keyBase || keyBase.song !== state.song || performance.now() - keyBase.at > 4000) keyBase = { song: state.song, songId: state.songId, at: performance.now(), view: snapshotView() };
      learn.userMoved = true;
      notePick(event);
    }
  }, true);
  document.addEventListener('keyup', () => {
    if (!keyBase) return;
    const base = keyBase;
    keyBase = null;
    if (!learn.enabled || !state.song || state.song !== base.song || state.songId !== base.songId) return;
    const view = snapshotView();
    const autoSince = (learn.selfAt || 0) > base.at;
    if (autoSince) return;
    if (base.view.view === view.view && base.view.pane === view.pane && base.view.selected === view.selected && base.view.midiTrack === view.midiTrack && rollPart(view) === rollPart(base.view)) return;
    const mine = newestMine(state.songId) || { ...base.view };
    mine.view = view.view;
    mine.pane = view.pane;
    mine.selected = view.selected;
    mine.midiTrack = view.midiTrack;
    mine.zoom = view.zoom;
    mine.roll = view.roll;
    mine.selectedNotes = view.selectedNotes;
    mine.selectedTrack = view.selectedTrack;
    mine.focus = view.focus;
    if (view.midiTrack && (base.view.midiTrack !== view.midiTrack || rollPart(view) !== rollPart(base.view))) learn.chosenRoll = view.midiTrack;
    if (rollPart(view) !== rollPart(base.view) && view.selected !== base.view.selected) learn.chosen = view.selected;
    learn.mineView = mine;
  }, true);
  document.getElementById('midi-track')?.addEventListener('change', (event) => {
    if (event.isTrusted) learn.chosenRoll = event.target.value || null;
  });
  let scrollFrame = 0;
  addEventListener('scroll', () => {
    if (!learn.follow.shown) return;
    cancelAnimationFrame(scrollFrame);
    scrollFrame = requestAnimationFrame(() => requestAnimationFrame(() => placeCard(learn.lastFound || [])));
  }, { passive: true, capture: true });
  let resizeFrame = 0;
  addEventListener('resize', () => {
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => learn.follow.shown && show({ allowReveal: false }));
  });
}

// Back to my view returns to the track and roll track the musician chose themselves, when they did.
function mine(saved) {
  if (!saved) return saved;
  const next = { ...saved, ...(learn.chosen ? { selected: learn.chosen } : {}) };
  if (learn.chosenRoll) {
    if (learn.chosenRoll !== saved.midiTrack) {
      next.selectedNotes = [];
      next.selectedTrack = null;
    }
    next.midiTrack = learn.chosenRoll;
  }
  return next;
}

async function setEnabled(on, { remote = false } = {}) {
  if (!remote) {
    try {
      const res = await postJson('/api/learn/enable', { enabled: on });
      on = res.enabled;
    } catch (error) {
      console.debug('Learn Mode could not change.', error.message);
      return;
    }
  }
  learn.enabled = on;
  setPressed(learn.switchEl, on);
  document.documentElement.toggleAttribute('data-learn', on);
  clearTimeout(learn.timer);
  if (on) {
    learn.chosen = state.selected || null;
    learn.chosenRoll = state.midiTrack || null;
    learn.rollSync = null;
    learn.rollFail = null;
    learn.selfAt = 0;
    learn.mineView = state.song ? snapshotView() : null;
    learn.emphasis ??= createEmphasis({ viewStopped: () => placeCard(learn.lastFound || []) });
    learn.ui ??= buildPanel();
    learn.ui.panel.hidden = false;
    learn.events = [];
    learn.seq = 0;
    // Same song as when enabled: the first poll must not clear the musician's own view or picks.
    learn.song = state.songId || null;
    learn.follow = { ...initial };
    render();
    renderExplain(null, []);
    cancelAnimationFrame(learn.guardFrame);
    learn.guardFrame = requestAnimationFrame(guard);
    void poll();
  } else {
    cancelAnimationFrame(learn.guardFrame);
    clearTimeout(learn.waitTimer);
    learn.waiting = null;
    learn.emphasis?.clear();
    goBack();
    learn.saved = null;
    learn.mineView = null;
    learn.rollSync = null;
    learn.rollFail = null;
    if (learn.ui) learn.ui.panel.hidden = true;
    learn.events = [];
    learn.steps = [];
  }
}

export function mountLearn() {
  const anchor = document.getElementById('settings-open');
  if (!anchor) return;
  const sw = h('ui-toggle', { class: 'learn-switch' }, h('button', { type: 'button', class: 'btn learn-switch-btn', title: 'Show and explain what the agent does' }, 'Learn'));
  sw.addEventListener('pressedchange', (event) => {
    event.preventDefault();
    void setEnabled(Boolean(event.detail.value));
  });
  anchor.before(sw);
  learn.switchEl = sw;
  watchPerson();
  getJson('/api/learn/state').then((res) => {
    if (res.enabled) void setEnabled(true, { remote: true });
  }).catch(() => {});
}

export const learnForTests = learn;
