// Shared edit lifecycle for Studio: drafts (a control being held or typed in),
// ordered per-song edit saves, and render refresh waits.
//
// A render, a save response or a previous edit must never repaint an active
// control, reorder writes or claim the state is saved while a write still
// fails or runs. The MIDI editor keeps its own pending-save store and flush;
// this module tracks the other song edits and reuses that flush where needed.
import { state, setStatus, holdStatus, repaint } from '/state.js';

const drafts = new Map();
const nativeDrafts = new Map();
let draftSeq = 0;
let notifyTimer = null;
const waiters = new Set();
const deferredPaints = new Map();

function songKey(songId) {
  return songId || '';
}

export function beginDraft(target = null, songId = state.songId) {
  const token = ++draftSeq;
  drafts.set(token, { songId: songKey(songId), target: target || null, endTimer: null });
  return token;
}

export function endDraft(token) {
  const rec = drafts.get(token);
  if (!rec) return;
  if (rec.endTimer) clearTimeout(rec.endTimer);
  if (rec.target && nativeDrafts.get(rec.target) === token) nativeDrafts.delete(rec.target);
  drafts.delete(token);
  scheduleNotify();
}

function isRange(target) {
  return Boolean(target) && typeof target.tagName === 'string' && target.tagName.toUpperCase() === 'INPUT' && String(target.type || '').toLowerCase() === 'range';
}

function isEditable(target) {
  if (!target || typeof target.tagName !== 'string') return false;
  const tag = target.tagName.toUpperCase();
  return (tag === 'INPUT' && !target.disabled && !target.readOnly) || tag === 'TEXTAREA' || (tag === 'SELECT' && !target.disabled);
}

const TYPED = new Set(['', 'text', 'number', 'search', 'password', 'email', 'url', 'tel']);

function isTyped(target) {
  if (!target || typeof target.tagName !== 'string') return false;
  const tag = target.tagName.toUpperCase();
  return tag === 'TEXTAREA' || (tag === 'INPUT' && TYPED.has(String(target.type || '').toLowerCase()));
}

// Typing is never a draft: a repaint goes around a field with uncommitted text (see keepWhileTyping).
// Such a field → the song its text belongs to.
const uncommitted = new WeakMap();
// The value behind a field: what it held before the typing, or what the agent changed it to since.
const savedValues = new WeakMap();
// Fields whose value the agent changed while they were typed in.
const overtaken = new WeakSet();

function rangeControl(target) {
  if (isRange(target)) return target;
  if (target && typeof target.closest === 'function') {
    const dial = target.closest('.pan-dial');
    if (dial) {
      const input = dial.querySelector('input[type="range"]');
      if (input) return input;
    }
  }
  return null;
}

function startNative(target) {
  if (!target || !state.songId) return;
  const existing = nativeDrafts.get(target);
  if (existing && drafts.has(existing)) {
    const rec = drafts.get(existing);
    if (rec.endTimer) {
      clearTimeout(rec.endTimer);
      rec.endTimer = null;
    }
    rec.songId = songKey(state.songId);
    return;
  }
  const token = beginDraft(target, state.songId);
  nativeDrafts.set(target, token);
}

function scheduleNativeEnd(target) {
  const token = nativeDrafts.get(target);
  if (!token) return;
  const rec = drafts.get(token);
  if (!rec || rec.endTimer) return;
  rec.endTimer = setTimeout(() => {
    rec.endTimer = null;
    if (nativeDrafts.get(target) === token) nativeDrafts.delete(target);
    if (drafts.get(token) === rec) drafts.delete(token);
    scheduleNotify();
  }, 0);
}

let lastPress = null;

// A press or Space held down delays a repaint until it is released, so the control under it stays for its click.
const pointersDown = new Map();
let spaceDown = false;
// Presses whose release has been seen but not yet ended, so the click it dispatches can end just those.
const released = new Set();
let spaceReleased = false;
const pressing = () => pointersDown.size > 0 || spaceDown;

// Both end after the click the release dispatches.
function endPress(pointerId) {
  const press = pointersDown.get(pointerId);
  if (press !== undefined) released.add(pointerId);
  setTimeout(() => {
    if (pointersDown.get(pointerId) === press) {
      pointersDown.delete(pointerId);
      released.delete(pointerId);
    }
    scheduleNotify();
  }, 0);
}

function endSpace() {
  if (spaceDown) spaceReleased = true;
  setTimeout(() => {
    if (spaceReleased) spaceDown = spaceReleased = false;
    scheduleNotify();
  }, 0);
}

// The click a release dispatches already has its target, so what it repaints shows at once. Status lines held
// during the press are written first, so the click's own line is the later one.
function endPressesAtClick(event) {
  if (event.isTrusted === false || !pressing()) return;
  for (const pointerId of released) pointersDown.delete(pointerId);
  released.clear();
  if (spaceReleased) spaceDown = spaceReleased = false;
  // Another finger, or Space, may still be down.
  if (pressing()) return;
  for (const [key, item] of [...deferredPaints]) {
    if (key !== 'status' && key !== 'alert' && key !== 'saved-status') continue;
    deferredPaints.delete(key);
    if (item.songId === songKey(state.songId)) item.fn();
  }
  scheduleNotify();
}

// A menu or another window can swallow the release: the next sign of one ends every press.
function endPresses() {
  for (const pointerId of pointersDown.keys()) endPress(pointerId);
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('pointerdown', (event) => {
    lastPress = { x: event.clientX, y: event.clientY };
    if (event.button === 0) {
      pointersDown.set(event.pointerId, ++draftSeq);
      released.delete(event.pointerId);
    }
    const range = rangeControl(event.target);
    if (range && !range.disabled) startNative(range);
  }, true);
  document.addEventListener('beforeinput', (event) => {
    const target = event.target;
    if (isTyped(target) && !uncommitted.has(target)) savedValues.set(target, target.value);
  }, true);
  document.addEventListener('input', (event) => {
    const target = event.target;
    if (!isEditable(target)) return;
    if (!isTyped(target)) startNative(target);
    else if (savedValues.has(target) && savedValues.get(target) === target.value && !target.validity?.badInput) uncommitted.delete(target);
    else uncommitted.set(target, state.songId);
  }, true);
  // Escape shows the agent's new value in a field it changed under the typing, so leaving it saves nothing.
  document.addEventListener('keydown', (event) => {
    const target = event.target;
    if (event.key !== 'Escape' || event.isComposing || !overtaken.has(target) || !uncommitted.has(target) || target.tagName !== 'INPUT') return;
    target.value = savedValues.get(target);
    target.dispatchEvent(new Event('input', { bubbles: true }));
  }, true);
  const settleTyping = (field) => {
    uncommitted.delete(field);
    overtaken.delete(field);
  };
  document.addEventListener('change', (event) => {
    settleTyping(event.target);
    if (nativeDrafts.has(event.target)) scheduleNativeEnd(event.target);
    // A choice made from an open menu: its press is over.
    if (event.target?.tagName === 'SELECT') endPresses();
  }, true);
  document.addEventListener('focusout', (event) => {
    // Left with no change fired, a field holds nothing uncommitted. Another window taking focus does not leave it.
    if (document.activeElement !== event.target) settleTyping(event.target);
    if (nativeDrafts.has(event.target)) scheduleNativeEnd(event.target);
  }, true);
  const release = (event) => {
    const range = rangeControl(event.target);
    if (range && nativeDrafts.has(range)) scheduleNativeEnd(range);
    endPress(event.pointerId);
  };
  document.addEventListener('pointerup', release, true);
  document.addEventListener('pointercancel', release, true);
  document.addEventListener('click', endPressesAtClick, true);
  document.addEventListener('pointermove', (event) => { if (!event.buttons) endPresses(); }, true);
  document.addEventListener('keydown', (event) => {
    endPresses();
    if (event.code === 'Space' && !isTyped(event.target)) {
      spaceDown = true;
      spaceReleased = false;
    }
  }, true);
  document.addEventListener('keyup', (event) => { if (event.code === 'Space' && spaceDown) endSpace(); }, true);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('blur', () => {
      endPresses();
      endSpace();
    });
  }
}

export function isDrafting(songId = state.songId) {
  const current = songKey(songId);
  let active = false;
  for (const [token, rec] of [...drafts]) {
    if (rec.target && rec.target.isConnected === false) {
      if (rec.endTimer) clearTimeout(rec.endTimer);
      if (nativeDrafts.get(rec.target) === token) nativeDrafts.delete(rec.target);
      drafts.delete(token);
      continue;
    }
    if (rec.songId === current) active = true;
  }
  return active;
}

export function cancelDrafts(songId = state.songId) {
  const current = songKey(songId);
  for (const [token, rec] of [...drafts]) {
    if (rec.songId !== current) continue;
    if (rec.endTimer) clearTimeout(rec.endTimer);
    if (rec.target && nativeDrafts.get(rec.target) === token) nativeDrafts.delete(rec.target);
    drafts.delete(token);
  }
  scheduleNotify();
}

export function deferPaint(key, fn) {
  if (typeof fn !== 'function') return false;
  const songId = songKey(state.songId);
  if (!isDrafting(songId) && !pressing()) return false;
  deferredPaints.set(key, { songId, fn });
  return true;
}

// ---- the focused field across a repaint -------------------------------------

function caretOf(field) {
  if (typeof field.selectionStart === 'number') return [field.selectionStart, field.selectionEnd];
  // A number field hides its caret from scripts; the page's selection can still measure it.
  const selection = window.getSelection?.();
  if (!selection?.modify) return null;
  const length = selection.toString().length;
  if (length) selection.collapseToEnd();
  selection.modify('extend', 'backward', 'lineboundary');
  const end = selection.toString().length;
  return [end - length, end];
}

function placeCaret(field, caret) {
  if (!caret) return;
  if (typeof field.selectionStart === 'number') {
    field.setSelectionRange(caret[0], caret[1]);
    return;
  }
  const selection = window.getSelection?.();
  if (!selection?.modify) return;
  selection.modify('move', 'backward', 'lineboundary');
  for (let i = 0; i < caret[0]; i += 1) selection.modify('move', 'forward', 'character');
  for (let i = caret[0]; i < caret[1]; i += 1) selection.modify('extend', 'forward', 'character');
}

const fieldName = (el) => {
  const label = el.getAttribute('aria-label');
  // An effect is known by its place in the chain: removing an earlier one makes it another.
  const chain = [];
  for (let stage = el.closest('[data-fx]'); stage; stage = stage.previousElementSibling) chain.push(stage.dataset.fx);
  return [el.tagName, el.id, el.type, label, el.tagName === 'BUTTON' && !label ? el.textContent : '', el.className, el.closest('[data-track]')?.dataset.track || '', chain.join()].join('|');
};

// A button or choice the keyboard is on. A mouse click leaves none to restore, so Space stays Play after one.
const isKeyboardControl = (el) => Boolean(el) && (el.tagName === 'BUTTON' || el.tagName === 'SELECT') && Boolean(el.matches?.(':focus-visible'));

// Export and Add return read these only when pressed and the song does not store them.
const ACTION_INPUTS = ['Export path', 'Project format', 'New return bus name', 'New return chain'].map((label) => '[aria-label="' + label + '"]');

function keepActionInputs() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return () => {};
  const kept = ACTION_INPUTS.map((selector) => [selector, document.querySelector(selector)?.value]).filter(([, value]) => value);
  return () => {
    for (const [selector, value] of kept) {
      const next = document.querySelector(selector);
      // A choice is put back while it is still offered; text only into a field the repaint left empty.
      if (next?.options ? [...next.options].some((option) => option.value === value) : next && !next.value) next.value = value;
    }
  };
}

// A reload of the song leaves no focus where only the mouse put it, so Space goes on playing and pausing.
export function dropPointerFocus() {
  const el = typeof document === 'undefined' ? null : document.activeElement;
  if (el && !isTyped(el) && el.matches && !el.matches(':focus-visible')) el.blur();
}

// A repaint can replace, hide or empty the focused text or number field, or the button or choice the keyboard
// is on. Call this just before it, and what it returns just after, to put focus, caret and text back. Only a
// name exactly one control has is restored. A field with uncommitted text is never replaced: see below.
// What was typed or chosen for an action that has not been pressed yet is put back too.
export function keepField() {
  const restoreInputs = keepActionInputs();
  const field = typeof document === 'undefined' ? null : document.activeElement;
  const typed = isTyped(field);
  if (!typed && !isKeyboardControl(field)) return restoreInputs;
  const name = fieldName(field);
  const { value, defaultValue, scrollTop } = field;
  const caret = typed ? caretOf(field) : null;
  const press = lastPress;
  return () => {
    restoreInputs();
    const found = [...document.querySelectorAll(field.tagName)].filter((el) => fieldName(el) === name);
    const next = found.length === 1 && !found[0].disabled ? found[0] : null;
    const active = document.activeElement;
    // The musician went elsewhere meanwhile: focus stays where they put it.
    if (!next || (active !== next && (press !== lastPress || (active && active !== document.body)))) return;
    // The same saved value behind it: keep the text shown (a repaint empties what the song does not store).
    if (typed && !next.value && next.defaultValue === defaultValue) next.value = value;
    next.focus({ preventScroll: true });
    placeCaret(next, caret);
    next.scrollTop = scrollTop;
  };
}

// ---- the field being typed in across a repaint ------------------------------

// Removing, hiding or moving a field with uncommitted text fires its change, which would save it, and loses its
// caret, undo history and composition. So clear() leaves it and the elements around it in place, and once the
// renderer has run, the new content is moved around them.
let held = null;

function keepWhileTyping(node) {
  const field = typeof document === 'undefined' ? null : document.activeElement;
  if (!uncommitted.has(field) || field === node || !node.contains?.(field)) return false;
  if (!held) {
    held = { field, host: node, name: fieldName(field), songId: uncommitted.get(field) };
    queueMicrotask(weaveHeld);
  } else if (node.contains(held.host)) held.host = node;
  for (let el = field; el !== node; el = el.parentNode) {
    for (const other of [...el.parentNode.childNodes]) if (other !== el) other.remove();
    // Until the new copy takes their place, a lookup by id finds the new elements, not the kept ones.
    el.removeAttribute('id');
  }
  return true;
}
repaint.keeps = keepWhileTyping;
// The status and alert lines sit above the workspace: changing them moves what is under the pointer.
repaint.later = (key, fn) => pressing() && deferPaint(key, fn);

const pathTo = (el, host) => {
  const path = [];
  for (; el && el !== host; el = el.parentNode) path.push(el);
  return path;
};

function weaveHeld() {
  const { field, host, name, songId } = held;
  held = null;
  if (!host.contains(field)) return;
  const copies = songId === state.songId ? [...host.querySelectorAll(field.tagName)].filter((el) => el !== field && fieldName(el) === name) : [];
  if (copies.length !== 1 || !weave(field, copies[0], host)) letGo(field, host);
}

function weave(field, next, host) {
  const kept = pathTo(field, host);
  const made = pathTo(next, host);
  if (kept.length !== made.length || kept.some((el, i) => el.tagName !== made[i].tagName)) return false;
  // What the song holds for the field: what the renderer shows as its value, unless it shows the typing there.
  const holds = (el) => el.dataset.saved ?? el.getAttribute('value');
  const now = holds(next);
  if (now !== null && now !== holds(field) && now !== field.value) {
    savedValues.set(field, now);
    overtaken.add(field);
  }
  kept.forEach((el, i) => {
    const copy = made[i];
    const parent = el.parentNode;
    if (copy.parentNode !== parent) {
      const all = [...copy.parentNode.childNodes];
      const at = all.indexOf(copy);
      for (const other of all.slice(0, at)) parent.insertBefore(other, el);
      parent.append(...all.slice(at + 1));
    } else {
      // The new content follows the kept element: what came before its copy goes before it.
      while (el.nextSibling !== copy) parent.insertBefore(el.nextSibling, el);
      copy.remove();
    }
    adopt(el, copy);
    copy.keptAs = el;
  });
  // What the renderer holds of the new field reads and writes the kept one.
  Object.defineProperty(next, 'value', { configurable: true, get: () => field.value, set: (value) => { field.value = value; } });
  return true;
}

// The kept element takes the new one's attributes and handlers. It is never disabled: that fires its change.
function adopt(el, copy) {
  for (const { name } of [...el.attributes]) if (!copy.hasAttribute(name)) el.removeAttribute(name);
  for (const { name, value } of [...copy.attributes]) if (name !== 'disabled' && el.getAttribute(name) !== value) el.setAttribute(name, value);
  for (const [type, fn] of el.handlers || []) el.removeEventListener(type, fn);
  for (const [type, fn] of copy.handlers || []) el.addEventListener(type, fn);
  el.handlers = copy.handlers;
}

// The track or item the text was typed for is gone: it is saved nowhere, and the status says so.
function letGo(field, host) {
  const path = pathTo(field, host);
  for (const el of path) for (const [type, fn] of el.handlers || []) el.removeEventListener(type, fn);
  const label = field.getAttribute('aria-label') || field.closest('label')?.firstChild?.textContent || 'That field';
  uncommitted.delete(field);
  path.at(-1).remove();
  holdStatus(label + ' is gone: what you typed there was not saved.');
}

// ---- ordered edit saves ----------------------------------------------------

const queues = new Map();
let saveSeq = 0;

function getQueue(songId) {
  const key = songKey(songId);
  if (!queues.has(key)) {
    queues.set(key, {
      songId: key,
      entries: new Set(),
      keyGen: new Map(),
      groupGen: new Map(),
      failures: new Map(),
    });
  }
  return queues.get(key);
}

function syncEditFailureState() {
  const q = queues.get(songKey(state.songId));
  state.editFailure = Boolean(q && [...q.failures.values()].some((item) => item.blocksRender !== false));
}

function failureMessage(error) {
  if (!error) return 'unknown error';
  return error.message || String(error);
}

// The status alert sits above the workspace. When a cleared failure hides it,
// keep the control the musician just used at the same place on screen.
function showSavedStatus() {
  if (pressing() && deferPaint('saved-status', showSavedStatus)) return;
  const inContent = (el) => Boolean(el && typeof el.closest === 'function' && el.closest('#workspace, #mixer-view'));
  const active = document.activeElement;
  let held = inContent(active) ? active : null;
  if (!held && lastPress) {
    const pressed = document.elementFromPoint(lastPress.x, lastPress.y);
    if (inContent(pressed)) held = pressed;
  }
  const before = held ? held.getBoundingClientRect().top : 0;
  setStatus('Saved.', false);
  if (!held || !held.isConnected || before < 0 || before >= window.innerHeight) return;
  const shift = held.getBoundingClientRect().top - before;
  if (shift) window.scrollBy(0, shift);
}

export function enqueueEditSave(songId, spec = {}) {
  const key = songKey(songId);
  const q = getQueue(key);
  const id = ++saveSeq;
  const entryKey = String(spec.key || spec.group || 'edit');
  const group = String(spec.group || entryKey);
  const keyGen = (q.keyGen.get(entryKey) || 0) + 1;
  q.keyGen.set(entryKey, keyGen);
  const groupGen = (q.groupGen.get(group) || 0) + 1;
  q.groupGen.set(group, groupGen);
  let settledResolve;
  const settledPromise = new Promise((resolve) => { settledResolve = resolve; });
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const entry = {
    id,
    songId: key,
    key: entryKey,
    group,
    spec,
    controller,
    signal: controller ? controller.signal : undefined,
    aborted: false,
    settled: false,
    status: 'queued',
    isLatestKey: () => q.keyGen.get(entryKey) === keyGen,
    isLatestGroup: () => q.groupGen.get(group) === groupGen,
  };
  const existing = [...q.entries];
  const deps = existing.filter((other) => other.key !== entryKey || !spec.latestWins);
  if (spec.latestWins) {
    for (const other of existing) {
      if (other.key !== entryKey || !other.spec.latestWins || other.settled || other.aborted) continue;
      other.aborted = true;
      try { other.controller?.abort(); } catch { /* already aborted */ }
    }
  }
  q.entries.add(entry);
  scheduleNotify();
  entry.settledPromise = settledPromise;
  entry.done = (async () => {
    let outcome = { ok: false, aborted: false };
    try {
      await Promise.all(deps.map((other) => other.done));
      if (entry.aborted) {
        outcome = { ok: false, aborted: true };
        return outcome;
      }
      entry.status = 'running';
      let value;
      try {
        value = await spec.run(entry);
      } catch (error) {
        entry.settled = true;
        settledResolve();
        if (entry.aborted) {
          outcome = { ok: false, aborted: true };
          return outcome;
        }
        entry.status = 'error';
        let recorded = false;
        if (entry.isLatestKey()) {
          q.failures.set(entryKey, {
            key: entryKey,
            group,
            message: failureMessage(error),
            error,
            blocksRender: spec.blocksRender !== false,
            at: Date.now(),
          });
          recorded = true;
          syncEditFailureState();
          if (typeof spec.onError === 'function') {
            try { await spec.onError(error, entry); } catch (callbackError) { console.error('Edit save error handler failed:', callbackError); }
          }
        }
        outcome = { ok: false, error, recorded };
        return outcome;
      }
      entry.settled = true;
      settledResolve();
      if (entry.aborted) {
        outcome = { ok: false, aborted: true };
        return outcome;
      }
      entry.status = 'success';
      if (entry.isLatestKey() && q.failures.has(entryKey)) {
        const cleared = q.failures.get(entryKey);
        q.failures.delete(entryKey);
        syncEditFailureState();
        if (cleared && cleared.blocksRender !== false && !state.editFailure && songKey(state.songId) === key) showSavedStatus();
      }
      if (typeof spec.onSuccess === 'function') {
        try { await spec.onSuccess(value, entry); } catch (callbackError) { console.error('Edit save success handler failed:', callbackError); }
      }
      outcome = { ok: true, value };
      return outcome;
    } finally {
      if (!entry.settled) {
        entry.settled = true;
        settledResolve();
      }
      if (typeof spec.onSettled === 'function') {
        try { await spec.onSettled(entry, outcome); } catch (callbackError) { console.error('Edit save settle handler failed:', callbackError); }
      }
      q.entries.delete(entry);
      syncEditFailureState();
      scheduleNotify();
    }
  })();
  return entry;
}

export function saveStamp() {
  return saveSeq;
}

export function pendingEntries(songId = state.songId) {
  const q = queues.get(songKey(songId));
  return q ? [...q.entries] : [];
}

export function hasPending(songId = state.songId) {
  const q = queues.get(songKey(songId));
  return Boolean(q && q.entries.size);
}

export function failures(songId = state.songId) {
  const q = queues.get(songKey(songId));
  return q ? [...q.failures.values()] : [];
}

export function hasBlockingFailure(songId = state.songId) {
  const q = queues.get(songKey(songId));
  return Boolean(q && [...q.failures.values()].some((item) => item.blocksRender !== false));
}

export function hasFailure(songId = state.songId) {
  const q = queues.get(songKey(songId));
  return Boolean(q && q.failures.size);
}

export function editStopNotice(action, songId = state.songId) {
  const q = queues.get(songKey(songId));
  const items = q ? [...q.failures.values()] : [];
  const blocking = items.find((item) => item.blocksRender !== false);
  if (blocking) return { failed: true, message: 'Could not ' + action + ': ' + (blocking.message || 'an edit could not be saved.') };
  if (items.length) return { failed: false, message: 'Could not ' + action + ': the last edit did not save and was rolled back.' };
  return { failed: true, message: 'Could not ' + action + ': pending edits could not be saved.' };
}

export async function flushEdits(songId = state.songId) {
  const q = queues.get(songKey(songId));
  if (!q) return true;
  let guard = 0;
  let rejected = false;
  while (q.entries.size) {
    const entries = [...q.entries];
    const outcomes = await Promise.all(entries.map((entry) => entry.done));
    if (outcomes.some((outcome) => outcome && !outcome.ok && !outcome.aborted && outcome.recorded)) rejected = true;
    if (q.entries.size && ++guard > 10000) return false;
  }
  if (rejected) return false;
  return ![...q.failures.values()].some((item) => item.blocksRender !== false);
}

export function waitForQuiet(songId = state.songId) {
  const key = songKey(songId);
  const ready = () => !isDrafting(key) && !hasPending(key);
  if (state.songId !== key && key !== '') return Promise.resolve(false);
  if (ready()) return Promise.resolve(state.songId === key || key === '');
  return new Promise((resolve) => {
    const waiter = {
      songId: key,
      test: () => {
        if (state.songId !== key) return true;
        return ready();
      },
      value: () => state.songId === key,
      resolve,
    };
    waiters.add(waiter);
    scheduleNotify();
  });
}

export function waitForSaved(songId = state.songId) {
  const key = songKey(songId);
  const ready = () => !isDrafting(key) && !hasPending(key) && !hasBlockingFailure(key);
  if (state.songId !== key && key !== '') return Promise.resolve(false);
  if (ready()) return Promise.resolve(state.songId === key || key === '');
  return new Promise((resolve) => {
    const waiter = {
      songId: key,
      test: () => {
        if (state.songId !== key) return true;
        return ready();
      },
      value: () => state.songId === key,
      resolve,
    };
    waiters.add(waiter);
    scheduleNotify();
  });
}

export function onSongChange(previousSongId) {
  cancelDrafts(previousSongId);
  const current = songKey(state.songId);
  for (const [key, item] of [...deferredPaints]) if (item.songId !== current) deferredPaints.delete(key);
  syncEditFailureState();
  scheduleNotify();
}

function flushDeferredPaints() {
  const current = songKey(state.songId);
  if (!deferredPaints.size || isDrafting(current) || pressing()) return;
  const restore = keepField();
  for (const [key, item] of [...deferredPaints]) {
    if (item.songId !== current) {
      deferredPaints.delete(key);
      continue;
    }
    if (isDrafting(current) || pressing()) break;
    deferredPaints.delete(key);
    try { item.fn(); } catch (error) { console.error('Deferred repaint failed:', error); }
  }
  restore();
}

function scheduleNotify() {
  if (notifyTimer) return;
  if (typeof setTimeout !== 'function') return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    flushDeferredPaints();
    for (const waiter of [...waiters]) {
      if (!waiter.test()) continue;
      waiters.delete(waiter);
      waiter.resolve(waiter.value());
    }
  }, 0);
}
