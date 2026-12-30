import { createRoll, pitchName } from '/roll.js';
import { $, state, enc, h, clear, timing, midiTrackIds, setStatus } from '/state.js';
import { getJson, postJson, readResponse, studioHeaders } from '/api.js';
import { hooks } from '/hooks.js';
import { live } from '/live.js';
import { notePreview } from '/preview.js';
import { isReviewNoteEntry } from '/journal.js';

export let midiSeq = 0;

export let saveTimer = null;

export let pendingSave = null;

export const roll = createRoll({ canvas: $('roll'), velocityCanvas: $('velocity'), onCommit: () => commitNotes(), onSelect: () => {}, onAudition: (notes) => auditionNotes(notes) });

function commitNotes() {
  scheduleSave();
  if (!state.midi || !state.midiTrack || !notePreview.support(state.midiTrack).ok) return;
  notePreview.edited(state.midiTrack, roll.getNotes(), state.midi);
  live.refreshPreview();
}

// Sound the notes a gesture touched on a built-in synth track. The first
// gesture creates the audio context, so this must run inside the event.
// Auditions go through the Live monitor, at the Live mix's level and limit.
function auditionNotes(notes) {
  const id = state.midiTrack;
  if (!id || !state.midi || !notePreview.support(id).ok) return;
  const play = (ok) => ok && notePreview.audition(live.ctx, live.monitor, id, notes);
  if (live.monitor && live.ctx.state === 'running') play(true);
  else live.ensure().then(() => live.monitoring).then(play, (error) => setStatus('Audio could not start: ' + error.message, true));
}

let opBusy = false;

const opButtons = [];
const opInputs = [];
const OP_LABELS = { quantize: 'Quantized', humanize: 'Humanized', transpose: 'Transposed', split: 'Split', merge: 'Merged' };

const opsBar = document.createElement('div');
opsBar.className = 'roll-ops';
opsBar.id = 'roll-ops';
opsBar.setAttribute('role', 'group');
opsBar.setAttribute('aria-label', 'Note operations');

function opButton(id, label, title, op, args) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn small';
  button.id = id;
  button.textContent = label;
  button.title = title;
  button.disabled = true;
  button.addEventListener('click', () => {
    const resolved = typeof args === 'function' ? args() : args || {};
    void applyMidiOp(op, resolved);
  });
  opButtons.push(button);
  return button;
}

function opNumber(id, label, value, min, max) {
  const input = document.createElement('input');
  input.type = 'number';
  input.id = id;
  input.value = String(value);
  input.min = String(min);
  input.max = String(max);
  input.step = '1';
  input.title = label;
  input.setAttribute('aria-label', label);
  input.disabled = true;
  opInputs.push(input);
  return input;
}

function opSelect(id, label, entries) {
  const select = document.createElement('select');
  select.id = id;
  select.title = label;
  select.setAttribute('aria-label', label);
  select.disabled = true;
  for (const [value, text] of entries) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = text;
    select.appendChild(option);
  }
  opInputs.push(select);
  return select;
}

const transposeInput = opNumber('op-transpose-semitones', 'Semitones to transpose by', 12, -72, 72);
const splitMode = opSelect('op-split-mode', 'Split mode', [['pitch', 'Pitch'], ['channel', 'Channel'], ['voice', 'Voice']]);
const splitPitchInput = opNumber('op-split-pitch', 'Split pitch (pitch mode)', 60, 0, 127);
const opQuantize = opButton('op-quantize', 'Quantize', 'Snap notes to the current snap grid', 'quantize', () => ({ grid: roll.model.snap, strength: 1, swing: 0 }));
const opHumanize = opButton('op-humanize', 'Humanize', 'Add small timing and velocity variation', 'humanize', () => ({ timing_beats: 0.015, vel_jitter: 8, seed: Math.floor(Math.random() * 2147483647) }));
const opTranspose = opButton('op-transpose', 'Transpose', 'Shift pitches by the semitone amount', 'transpose', () => ({ semitones: Math.round(Number(transposeInput.value) || 0) }));
const opSplit = opButton('op-split', 'Split', 'Split the notes into another MIDI track', 'split', () => ({ mode: splitMode.value || 'pitch', split_pitch: Math.round(Number(splitPitchInput.value) || 60) }));
const opMerge = opButton('op-merge', 'Merge', 'Merge the other MIDI tracks into this one', 'merge', () => ({ tracks: midiTrackIds().filter((name) => name !== state.midiTrack) }));

opsBar.append(opQuantize, opHumanize, opTranspose, transposeInput, opSplit, splitMode, splitPitchInput, opMerge);
{
  const anchor = roll.zoomBar && roll.zoomBar.parentNode ? roll.zoomBar : roll.wrap;
  if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(opsBar, anchor);
}

export async function applyMidiOp(op, args) {
  const id = state.midiTrack;
  if (!id) {
    setStatus('Select a MIDI track first.', true);
    return null;
  }
  if (state.midiReview) {
    setStatus('Choose which notes to keep first.', true);
    return null;
  }
  if (opBusy || !state.midi || state.midi.locked) return null;
  const songId = state.songId;
  roll.setEditable(false);
  opBusy = true;
  renderNotesInfo();
  try {
    if (!(await flushSave()) || state.songId !== songId || state.midiTrack !== id) return null;
    const res = await postJson('/api/midi/ops', { id: songId, track: id, op, args: args || {} });
    if (state.songId !== songId || state.midiTrack !== id) return null;
    const created = Array.isArray(res.created) ? res.created : [];
    if (res.track && state.song && state.song.song && state.song.song.tracks) state.song.song.tracks[id] = res.track;
    if (created.length && typeof hooks.loadSong === 'function') {
      await hooks.loadSong(state.songId, { keepTag: true });
      if (state.midiTrack !== id) await loadMidi(id);
    } else {
      await loadMidi(id);
    }
    if (typeof hooks.refreshJournal === 'function') await hooks.refreshJournal();
    setStatus((OP_LABELS[op] || 'Changed') + ' the notes. Rendering…', false);
    if (typeof hooks.startRender === 'function') await hooks.startRender(false);
    return res;
  } catch (error) {
    setStatus('The note operation was not applied: ' + error.message, true);
    return null;
  } finally {
    opBusy = false;
    renderNotesInfo();
  }
}

let inFlight = null;
let inFlightSave = null;

const PENDING_SAVE_KEY = 'pawmusic-studio-pending-save';
const KEEPALIVE_LIMIT = 60000;

// A save names the exact file its notes were edited from: the file the roll loaded, or after a save
// that the server combined with a newer change, the notes this tab sent. The server then keeps
// changes to other notes and refuses to overwrite changes to the same ones.
const baseOf = (save) => save.base || save.midi.base || save.midi.file_sha || undefined;

function notesBody(save) {
  const midi = save.midi;
  return JSON.stringify({
    id: save.songId,
    track: save.trackId,
    notes: save.notes,
    cc: midi.to_json.cc,
    wheel: midi.to_json.wheel,
    ticks_per_beat: midi.to_json.ticks_per_beat,
    beforeNotes: save.beforeNotes,
    base: baseOf(save),
  });
}

// localStorage survives a tab close, a crash and a second tab; sessionStorage
// survives none of them.
function pendingStore() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function clearStashedSave(expected) {
  try {
    const store = pendingStore();
    if (expected !== undefined && store?.getItem(PENDING_SAVE_KEY) !== expected) return;
    store?.removeItem(PENDING_SAVE_KEY);
  } catch {
    /* storage unavailable */
  }
}

function postNotes(save) {
  const body = notesBody(save);
  // Browsers refuse keepalive above roughly 64 KB, so large bodies are sent
  // normally and the pending payload is kept for the next session instead.
  return fetch('/api/midi', {
    method: 'POST', headers: { 'content-type': 'application/json', ...studioHeaders() }, body, keepalive: body.length < KEEPALIVE_LIMIT,
  }).then(readResponse);
}

// A save issued while the page closes cannot be awaited, and a body above the
// keepalive limit is cancelled by the browser. Keep the payload so the next
// session can send it.
export function stashPendingSave() {
  const save = pendingSave || inFlightSave;
  const store = pendingStore();
  if (!save || !store) return false;
  try {
    store.setItem(PENDING_SAVE_KEY, JSON.stringify(save));
    return true;
  } catch {
    return false;
  }
}

export async function replayStashedSave() {
  let raw;
  let save = null;
  try {
    raw = pendingStore()?.getItem(PENDING_SAVE_KEY);
    save = raw ? JSON.parse(raw) : null;
  } catch {
    save = null;
  }
  if (!save || !save.songId) return false;
  // Only the next startup can recover this edit. A later visit may have newer notes.
  if (save.songId !== state.songId) {
    clearStashedSave(raw);
    return false;
  }
  const seq = midiSeq;
  try {
    const result = await postNotes(save);
    clearStashedSave(raw);
    if (seq !== midiSeq || state.songId !== save.songId || pendingSave || inFlight) return false;
    const track = state.song?.song.tracks[save.trackId];
    if (track) track.source = result.source;
    if (!(await loadMidi(save.trackId))) return false;
    hooks.renderInspector();
    setStatus('Recovered unsaved notes for ' + save.trackId + ' from the last session.', false);
    return true;
  } catch (error) {
    if (error.code === 'midi_conflict') {
      clearStashedSave(raw);
      putReview({ songId: save.songId, trackId: save.trackId, base: baseOf(save), notes: save.notes });
      if (seq === midiSeq && state.songId === save.songId && !pendingSave && !inFlight) await loadMidi(save.trackId);
      setStatus('Your unsaved notes for ' + save.trackId + ' from the last session clash with newer saved notes: ' + error.message + ' Choose which notes to keep below the roll.', true);
      return false;
    }
    setStatus('The notes saved when the page closed could not be restored: ' + error.message, true);
    return false;
  }
}

export async function flushSave() {
  while (pendingSave || inFlight) {
    if (!inFlight) {
      const save = pendingSave;
      cancelPendingSave();
      inFlightSave = save;
      inFlight = writeNotes(save).finally(() => { inFlight = null; inFlightSave = null; });
    }
    if (!(await inFlight)) return false;
  }
  return true;
}

// What Undo held for the last tracks the roll showed, so that opening another track does not empty it.
const KEPT_HISTORIES = 8;
const histories = new Map();
let rollShows = '';

function keepHistory() {
  const held = rollShows ? roll.keepHistory?.() : null;
  if (held && (held.past.length || held.future.length)) {
    histories.delete(rollShows);
    histories.set(rollShows, held);
    if (histories.size > KEPT_HISTORIES) histories.delete(histories.keys().next().value);
  }
  rollShows = '';
}

export function resetMidi(id = '') {
  keepHistory();
  ++midiSeq;
  state.midiReview = null;
  clearTimeout(reviewTimer);
  reviewShown = null;
  reviewRolled = null;
  reviewBase = null;
  roll.setGhost(null);
  if (state.midiTrack !== id) {
    $('abc-text').value = '';
    $('abc-note').textContent = '';
    $('abc-text').dataset.shown = '';
    $('abc-text').dataset.revision = '';
  }
  state.midiTrack = id;
  state.midi = null;
  state.saveFailed = false;
  roll.setData([], { editable: false });
  renderNotesInfo();
}

export async function loadMidi(id) {
  roll.setEditable(false);
  if ((pendingSave || inFlight) && !(await flushSave())) {
    renderNotesInfo();
    return false;
  }
  resetMidi(id);
  const seq = midiSeq;
  if (!id) return;
  try {
    const data = await getJson('/api/midi?id=' + enc(state.songId) + '&fresh=1&track=' + enc(id));
    if (seq !== midiSeq) return;
    state.midi = data;
    const alertNode = $('alert');
    if (!alertNode.hidden && alertNode.textContent.startsWith('The notes could not be read:')) setStatus('', false);
    const t = timing(state.song.song);
    const review = reviewFor(state.songId, id);
    const shown = review ? await askReview(review) : null;
    if (seq !== midiSeq) return;
    roll.setData(shown ? shown.mine : rollNotes(data), { bpm: t.bpm, beatsPerBar: t.beatsPerBar, totalBeats: Math.max(state.song.song.bars * t.beatsPerBar, data.inspect.total_beats, 4), editable: !data.locked && !opBusy });
    state.midiReview = review ? { songId: state.songId, trackId: id } : null;
    if (review) {
      seeSaved(state.midiReview, data);
      showShown(shown);
      reviewRolled = data.file_sha;
      reviewBase = shown;
    } else {
      roll.setGhost(null);
    }
    notePreview.loaded(id, roll.getNotes(), data);
    rollShows = state.songId + '|' + id;
    const held = histories.get(rollShows);
    if (held) roll.restoreHistory?.(held);
  } catch (error) {
    if (seq !== midiSeq) return;
    state.midi = null;
    roll.setData([], { editable: false });
    setStatus('The notes could not be read: ' + error.message, true);
  }
  renderNotesInfo();
  return Boolean(state.midi);
}

// After a save the server combined with a newer change, show the file as saved, unless the
// musician has edited again meanwhile or is still dragging: that edit is then saved on top of the
// notes this tab sent.
async function showSavedNotes(id) {
  const seq = midiSeq;
  const midi = state.midi;
  let data;
  try {
    data = await getJson('/api/midi?id=' + enc(state.songId) + '&fresh=1&track=' + enc(id));
  } catch (error) {
    setStatus('Notes saved together with a newer change. Reopen the track to see both: ' + error.message, true);
    return;
  }
  if (seq !== midiSeq || state.midi !== midi || pendingSave || roll.editing() || state.midiTrack !== id) return;
  state.midi = data;
  roll.replaceNotes(rollNotes(data));
  notePreview.loaded(id, roll.getNotes(), data);
  renderNotesInfo();
}

export function scheduleSave() {
  if (!state.midi || !state.midiTrack) return;
  if (state.midiReview) {
    const review = state.midiReview;
    putReview({ ...review, base: reviewFor(review.songId, review.trackId)?.base, notes: draftFrom(roll.getNotes()) });
    renderNotesInfo();
    clearTimeout(reviewTimer);
    reviewTimer = setTimeout(() => void showReviewSaved().catch(() => {}), 300);
    return;
  }
  pendingSave = { songId: state.songId, trackId: state.midiTrack, midi: state.midi, notes: roll.getNotes(), beforeNotes: state.midi.inspect.note_count, base: baseOf({ midi: state.midi }) };
  // Keep the payload as soon as the edit is committed: a crash or a forced
  // close never runs pagehide.
  stashPendingSave();
  if (notesBody(pendingSave).length >= KEEPALIVE_LIMIT) {
    setStatus('This edit is too large to save on unload: it is lost if you close the window now. The kept copy is not used after a new session (new port), in a private window, when storage is full, when a second large edit replaces it, or when another song opens at the next start.', true);
  } else {
    setStatus('Saving notes…', false);
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveNotes(), 500);
}

export function cancelPendingSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  pendingSave = null;
}

export const saveNotes = flushSave;

async function writeNotes(save) {
  const midi = save.midi;
  let res;
  try {
    res = await postNotes(save);
  } catch (error) {
    if (error.code === 'midi_conflict') {
      await openReview(save, error.message);
      return false;
    }
    pendingSave ??= save;
    state.saveFailed = true;
    setStatus('The notes could not be saved: ' + error.message + ' The editor still shows your change; press Retry save or Undo.', true);
    renderNotesInfo();
    return false;
  }
  state.saveFailed = false;
  clearStashedSave();
  if (res.draft_sha) {
    midi.base = res.draft_sha;
    if (pendingSave && pendingSave.midi === midi) pendingSave.base = res.draft_sha;
  }
  notePreview.saved(save.trackId, save.notes);
  try {
    if (state.midi === midi) {
      midi.inspect = res.inspect;
      midi.validate = res.validate;
      if (state.song && state.song.song.tracks[save.trackId]) state.song.song.tracks[save.trackId].source = res.source;
      renderNotesInfo();
      hooks.renderInspector();
    }
    if (state.songId !== save.songId || pendingSave) return true;
    if (res.merged && state.midi === midi && state.midiTrack === save.trackId) await showSavedNotes(save.trackId);
    await hooks.refreshJournal();
    // A note edit never starts a full render on its own: the Master pane shows
    // that the render is out of date and the user re-renders explicitly.
    setStatus(notePreview.support(save.trackId).ok
      ? 'Notes saved. The Live mix plays them now as a preview; re-render to print them.'
      : 'Notes saved. Re-render to hear the change.', false);
  } catch (error) {
    setStatus('Notes saved. Refresh failed: ' + error.message, true);
  }
  return true;
}

const rollNotes = (data) => data.to_json.notes.map((note) => ({ beat: note.start_beat, dur: note.dur_beat, pitch: note.pitch, vel: note.velocity, ch: note.channel, track: note.track }));

// A refused draft waits for the musician's choice, kept per song and track in localStorage so a
// reload, a track switch or a new session shows it again. It is never sent on its own.
const REVIEW_KEY = 'pawmusic-studio-midi-review';
let reviewBusy = false;
// The saved version each open review last showed, and whether it has changed since the review opened.
const reviewSeen = new Map();

function seeSaved(review, data) {
  const key = review.songId + '|' + review.trackId;
  const seen = reviewSeen.get(key);
  reviewSeen.set(key, { sha: data.file_sha, changed: Boolean(seen && (seen.changed || seen.sha !== data.file_sha)) });
}

// The list also lives in memory, so a review survives reloads in this tab when storage is unavailable or full.
let reviewMemory = null;

function storedReviews() {
  const store = pendingStore();
  if (!store || reviewMemory?.unsaved) return reviewMemory?.list || [];
  try {
    const list = JSON.parse(store.getItem(REVIEW_KEY) || '[]');
    return Array.isArray(list) ? list.filter((item) => item && item.songId && item.trackId && Array.isArray(item.notes)) : [];
  } catch {
    return reviewMemory?.list || [];
  }
}

function storeReviews(list) {
  reviewMemory = { list, unsaved: false };
  try {
    const store = pendingStore();
    if (!store) throw new Error('no storage');
    if (list.length) store.setItem(REVIEW_KEY, JSON.stringify(list));
    else store.removeItem(REVIEW_KEY);
  } catch {
    reviewMemory.unsaved = true;
    if (list.length) setStatus('Your draft is kept only until this tab closes: storage is unavailable or full.', true);
  }
}

const sameReview = (a, b) => a.songId === b.songId && a.trackId === b.trackId;
const reviewFor = (songId, trackId) => storedReviews().find((item) => sameReview(item, { songId, trackId })) || null;
const putReview = (review) => storeReviews([...storedReviews().filter((item) => !sameReview(item, review)), { songId: review.songId, trackId: review.trackId, base: review.base, notes: review.notes }]);
const dropReview = (review) => storeReviews(storedReviews().filter((item) => !sameReview(item, review)));
export const reviewTracks = (songId) => storedReviews().filter((item) => item.songId === songId).map((item) => item.trackId);

// The refused save is not retried. The newest edit of that track becomes the draft, and the saved
// file is read again and drawn dashed over it. The refused flush still reports failure, so whatever
// waited for it stops; later flushes have nothing to send.
async function openReview(save, message) {
  const shown = state.songId === save.songId && state.midiTrack === save.trackId && state.midi === save.midi;
  const notes = shown ? roll.getNotes() : pendingSave && pendingSave.trackId === save.trackId && pendingSave.songId === save.songId ? pendingSave.notes : save.notes;
  if (pendingSave && sameReview(pendingSave, save)) cancelPendingSave();
  clearStashedSave();
  state.saveFailed = false;
  putReview({ songId: save.songId, trackId: save.trackId, base: baseOf(save), notes });
  if (state.songId === save.songId) {
    if (typeof hooks.refreshReviewJournal === 'function') await hooks.refreshReviewJournal(save.trackId);
    else await hooks.refreshJournal?.();
  }
  const who = savedBy(save.trackId);
  setStatus('Not saved: ' + message + ' Your edit stays filled in the roll and the notes ' + (who ? 'saved by ' + who : 'saved meanwhile') + ' are dashed; choose which to keep below the roll.' + (reviewMemory?.unsaved ? ' Your draft is kept only until this tab closes: storage is unavailable or full.' : ''), true);
  if (shown) {
    state.midiReview = { songId: save.songId, trackId: save.trackId };
    await showReviewSaved();
  }
  renderNotesInfo();
}

// Name the agent only when its note edit is the latest change that can have set this file.
function savedBy(trackId) {
  const edits = (state.journal || []).filter((entry) => (entry.target === trackId && /midi|abc/.test(entry.kind || '')) || ['undo', 'redo', 'snapshot_restore'].includes(entry.kind));
  const last = edits[edits.length - 1];
  return last && last.actor === 'agent' && last.target === trackId ? 'the agent' : '';
}

// What each choice would write, computed by the server from the exact version the draft was edited
// from and the newest saved file. The draft stays the musician's own edit: separate edits of the saved
// version are shown in the roll but never stored as the musician's.
let reviewShown = null;
let reviewTimer = null;
// The saved file whose combined notes the roll currently shows, so a change that arrived while a
// gesture was held is rolled in once the gesture ends.
let reviewRolled = null;
// The review result whose saved version the roll's notes are based on; draftFrom reads this one, so a
// gesture that commits while a newer saved version is still waiting to be rolled in keeps its separate
// edits separate. reviewShown may already name the newer version for the dashed notes and the legend.
let reviewBase = null;

const noteKey = (note) => [Math.round(note.beat * 1e4), Math.round(note.dur * 1e4), note.pitch, note.vel, note.ch, note.track].join('|');

function askReview(review) {
  return postJson('/api/midi/review', { id: review.songId, track: review.trackId, base: review.base || null, notes: review.notes });
}

// The musician's draft from the notes in the roll: each separate saved edit still there untouched is
// taken back out. One the musician changed is theirs from then on, and becomes part of the choice.
function draftFrom(notes) {
  const shown = reviewBase;
  if (!shown || !shown.base_found) return notes;
  let left = notes.slice();
  for (const edit of shown.free_saved || []) {
    const rest = left.slice();
    const present = edit.added.every((note) => {
      const at = rest.findIndex((other) => noteKey(other) === noteKey(note));
      if (at < 0) return false;
      rest.splice(at, 1);
      return true;
    });
    // A removed note the musician drew back is already in the roll: put it back only once.
    if (present) {
      const absent = edit.removed.filter((note) => !rest.some((other) => noteKey(other) === noteKey(note)));
      left = [...rest, ...absent.map((note) => ({ ...note }))];
    }
  }
  return left.sort((a, b) => a.beat - b.beat || a.pitch - b.pitch);
}

function showShown(shown) {
  reviewShown = shown;
  const who = savedBy(state.midiReview ? state.midiReview.trackId : '') ? 'agent' : 'saved';
  roll.setGhost(shown.saved, [...shown.kept.agent.map((note) => ({ ...note, who })), ...shown.kept.yours.map((note) => ({ ...note, who: 'yours' }))]);
}

const sameNotes = (a, b) => a.length === b.length && a.map(noteKey).sort().join() === b.map(noteKey).sort().join();

// Read the saved file again and recompute the review. The roll takes the new result when the saved file
// changed. Returns the file read and the review, or null when the view moved on.
async function showReviewSaved() {
  const review = state.midiReview;
  if (!review) return null;
  const seq = midiSeq;
  for (;;) {
    const data = await getJson('/api/midi?id=' + enc(review.songId) + '&fresh=1&track=' + enc(review.trackId));
    if (seq !== midiSeq || state.midiReview !== review) return null;
    const stored = reviewFor(review.songId, review.trackId) || { ...review, notes: roll.getNotes() };
    const shown = await askReview(stored);
    if (seq !== midiSeq || state.midiReview !== review) return null;
    const latest = reviewFor(review.songId, review.trackId);
    const draftChanged = latest
      ? latest.base !== stored.base || !sameNotes(latest.notes, stored.notes)
      : !sameNotes(roll.getNotes(), stored.notes);
    if (draftChanged) continue;
    state.midi = data;
    seeSaved(review, data);
    showShown(shown);
    if (reviewRolled !== data.file_sha) {
      if (roll.editing()) {
        clearTimeout(reviewTimer);
        reviewTimer = setTimeout(() => void showReviewSaved().catch(() => {}), 300);
      } else {
        if (!sameNotes(roll.getNotes(), shown.mine)) roll.replaceNotes(shown.mine);
        reviewRolled = data.file_sha;
      }
    }
    if (reviewRolled === data.file_sha) reviewBase = shown;
    renderNotesInfo();
    return { data, shown };
  }
}

// An agent note edit on the reviewed track that lands while the review is open is recomputed from the
// newest saved file in place; the journal poll does not reload the whole song under the musician for
// it. Any other agent change (another track, a whole-song undo or snapshot restore) returns false and
// takes the usual reload.
export async function refreshOpenReview(entries) {
  const review = state.midiReview;
  if (!review) return false;
  if (!Array.isArray(entries) || !entries.length || !entries.every((entry) => isReviewNoteEntry(entry, review.trackId))) return false;
  return Boolean(await showReviewSaved());
}

async function reviewChoice(apply) {
  const review = state.midiReview;
  if (!review || reviewBusy || !state.midi) return;
  reviewBusy = true;
  renderNotesInfo();
  try {
    await apply(review);
  } catch (error) {
    setStatus('Nothing was changed: ' + error.message, true);
  } finally {
    reviewBusy = false;
    renderNotesInfo();
  }
}

const changedAgain = 'The saved notes changed again. The dashed notes now show the newest version; choose again.';

function closeReview(review, data) {
  dropReview(review);
  reviewSeen.delete(review.songId + '|' + review.trackId);
  clearTimeout(reviewTimer);
  reviewShown = null;
  reviewRolled = null;
  reviewBase = null;
  state.midiReview = null;
  state.midi = data;
  roll.setGhost(null);
  roll.replaceNotes(rollNotes(data));
  notePreview.loaded(review.trackId, roll.getNotes(), data);
}

// Each choice writes the server's result for it over the saved version shown, as one step, or nothing
// when that result is already the saved file. A newer saved version refuses it and the review is shown again.
async function choose(review, choice) {
  const saved = state.midi;
  const seq = midiSeq;
  const stored = reviewFor(review.songId, review.trackId) || { ...review, notes: draftFrom(roll.getNotes()) };
  let res;
  try {
    res = await postJson('/api/midi', {
      id: review.songId, track: review.trackId, notes: stored.notes, base: stored.base || undefined, expect_file_sha: saved.file_sha, choice,
      cc: saved.to_json.cc, wheel: saved.to_json.wheel, ticks_per_beat: saved.to_json.ticks_per_beat, beforeNotes: saved.inspect.note_count,
    });
  } catch (error) {
    if (error.code !== 'midi_conflict') throw error;
    if (await showReviewSaved()) setStatus(changedAgain, true);
    return null;
  }
  if (seq !== midiSeq || state.midiReview !== review) {
    dropReview(review);
    return null;
  }
  const data = await getJson('/api/midi?id=' + enc(review.songId) + '&fresh=1&track=' + enc(review.trackId));
  if (seq !== midiSeq || state.midiReview !== review) return null;
  closeReview(review, data);
  const track = state.song?.song.tracks[review.trackId];
  if (track && data.source) track.source = data.source;
  hooks.renderInspector();
  if (res.written !== false) await hooks.refreshJournal();
  return res;
}

export function keepSaved() {
  return reviewChoice(async (review) => {
    const shown = state.midi.file_sha;
    const read = await showReviewSaved();
    if (!read) return;
    if (read.data.file_sha !== shown) {
      setStatus(changedAgain, true);
      return;
    }
    if (sameNotes(read.shown.saved, rollNotes(read.data))) {
      closeReview(review, read.data);
      setStatus('Kept the saved notes. Nothing was written.', false);
      return;
    }
    const res = await choose(review, 'saved');
    if (res) setStatus(res.written === false ? 'Kept the saved notes. Nothing was written.' : 'Kept the saved notes and your separate edits. Undo in the header brings back the saved version.', false);
  });
}

export function keepMine() {
  return reviewChoice(async (review) => {
    const res = await choose(review, 'mine');
    if (res) setStatus(res.written === false ? 'Kept your edit. It was already saved, so nothing was written.' : 'Kept your edit. Undo in the header brings back the saved version.', false);
  });
}

const pitchRange = (notes) => {
  if (!notes.length) return 'no notes';
  const pitches = notes.map((note) => note.pitch);
  return pitchName(Math.min(...pitches)) + ' to ' + pitchName(Math.max(...pitches));
};

const reviewBox = h('div', { id: 'midi-review', class: 'midi-review', role: 'region', 'aria-label': 'Notes to choose between' });
reviewBox.hidden = true;
const reviewKey = h('span', { class: 'midi-review-key', 'aria-hidden': 'true' });
const reviewLegend = h('span', { id: 'midi-review-legend' });
const keepSavedButton = h('button', { id: 'keep-saved', type: 'button', class: 'btn small', onclick: () => void keepSaved() });
const keepMineButton = h('button', { id: 'keep-mine', type: 'button', class: 'btn small primary', onclick: () => void keepMine() });
reviewBox.append(h('p', { class: 'midi-review-text' }, reviewKey, reviewLegend), h('div', { class: 'midi-review-actions' }, keepSavedButton, keepMineButton));
{
  const anchor = $('velocity');
  if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(reviewBox, anchor.nextSibling);
}

const barOf = (beat) => Math.floor(beat / (state.song ? timing(state.song.song).beatsPerBar : 4) + 1e-9) + 1;

function barsText(bars) {
  if (bars.length === 1) return 'bar ' + bars[0];
  if (bars.length <= 3) return 'bars ' + bars.slice(0, -1).join(', ') + ' and ' + bars.at(-1);
  return bars.length + ' bars';
}

function keptText(shown, agent) {
  let items = [
    ...shown.kept.agent.map((note) => [note.beat, agent + ' ' + pitchName(note.pitch) + ' in bar ' + barOf(note.beat)]),
    ...shown.kept.yours.map((note) => [note.beat, 'your ' + pitchName(note.pitch) + ' in bar ' + barOf(note.beat)]),
  ].sort((a, b) => a[0] - b[0]).map((item) => item[1]);
  const counts = new Map();
  for (const item of items) counts.set(item, (counts.get(item) || 0) + 1);
  items = [...counts].map(([item, count]) => (count > 1 ? item + ' (' + count + ' notes)' : item));
  if (!items.length) return '';
  const listed = items.length > 4 ? [...items.slice(0, 3), items.length - 3 + ' more separate notes'] : items;
  return ' Kept either way: ' + (listed.length === 1 ? listed[0] : listed.slice(0, -1).join(', ') + ' and ' + listed.at(-1)) + '.';
}

function renderReview(editable) {
  const review = state.midiReview;
  reviewBox.hidden = !review;
  if (!review) return;
  const who = savedBy(review.trackId);
  const seen = reviewSeen.get(review.songId + '|' + review.trackId);
  const shown = reviewShown;
  const whole = shown && !shown.base_found;
  const bars = shown && !whole ? [...new Set(shown.conflicts.map((group) => barOf(Math.min(...[...group.mine, ...group.saved, ...group.removed].map((note) => note.beat)))))].sort((a, b) => a - b) : [];
  const scope = whole ? 'whole part' : bars.length ? barsText(bars) : 'notes';
  const lead = !shown ? ''
    : whole ? 'The version you started from is not kept, so separate changes cannot be told apart: your choice decides the whole part, and the other side\'s separate changes may be lost. '
    : shown.same ? 'Both choices give the same notes' + (sameNotes(shown.mine, state.midi ? rollNotes(state.midi) : []) ? '; nothing is written either way. ' : '. ')
    : 'Your choice decides ' + scope + '. ';
  reviewLegend.textContent = lead + 'Dashed: ' + (who ? 'saved by ' + who : 'saved meanwhile') + '. Filled: your edit, not saved.' + (shown && !whole ? keptText(shown, who ? 'the agent\'s' : 'the saved') : '') + ' Nothing changes until you choose.' + (seen && seen.changed ? ' The saved notes changed again while this was open; the dashed notes show the newest version.' : '');
  keepSavedButton.textContent = (who ? 'Keep the agent\'s ' : 'Keep the saved ') + scope;
  keepMineButton.textContent = 'Keep my ' + (scope === 'notes' ? 'edit' : scope);
  keepSavedButton.disabled = reviewBusy || !state.midi;
  keepMineButton.disabled = reviewBusy || !editable;
}

function previewNote() {
  const support = notePreview.support(state.midiTrack);
  return support.ok ? ' · edits play live as a preview' : ' · edits play after a re-render (' + support.reason + ')';
}

function historyNote() {
  const info = typeof roll.history === 'function' ? roll.history() : null;
  return info && info.dropped > 0 ? ' · undo keeps the last ' + info.maxSteps + ' steps' : '';
}

export function renderNotesInfo() {
  const midi = state.midi;
  const editable = Boolean(midi && !midi.locked) && !opBusy;
  const reviewing = Boolean(state.midiReview);
  if (roll.model.editable !== editable) roll.setEditable(editable);
  $('notes-summary').textContent = midi && reviewing
    ? midi.track + ' · your edit, not saved: ' + roll.getNotes().length + ' notes, ' + pitchRange(roll.getNotes()) + ' · saved: ' + midi.inspect.note_count + ' notes, ' + pitchRange(rollNotes(midi)) + historyNote()
    : midi
    ? midi.track + ' · ' + midi.inspect.note_count + ' notes · ' + midi.inspect.total_beats + ' beats · ' + (midi.inspect.pitch_min_name || '–') + ' to ' + (midi.inspect.pitch_max_name || '–') + ' · polyphony ' + midi.inspect.max_polyphony + historyNote() + previewNote()
    : state.song
      ? 'This song has no MIDI track to edit.'
      : '';
  $('validate').textContent = midi
    ? midi.validate.valid
      ? 'Valid for ' + midi.validate.instrument + '.'
      : midi.validate.errors.length + ' issue(s): ' + midi.validate.errors[0]
    : '';
  $('validate').className = midi && !midi.validate.valid ? 'status error' : 'muted';
  for (const id of ['tool-draw', 'tool-erase', 'undo', 'redo']) $(id).disabled = !editable;
  const others = state.song ? midiTrackIds().filter((name) => name !== state.midiTrack).length : 0;
  for (const button of opButtons) button.disabled = !editable || reviewing;
  // Disabling the field being typed in would drop it from under the keys.
  for (const input of opInputs) input.disabled = (!editable || reviewing) && input !== document.activeElement;
  opMerge.disabled = !editable || reviewing || others === 0;
  $('retry-save').hidden = !state.saveFailed || reviewing;
  $('retry-save').disabled = !editable;
  $('roll').setAttribute('aria-readonly', String(!editable));
  const select = $('midi-track');
  clear(select);
  const waiting = state.songId ? reviewTracks(state.songId) : [];
  for (const id of midiTrackIds()) select.append(h('option', { value: id, text: waiting.includes(id) ? id + ' · choose notes' : id }));
  select.disabled = !midiTrackIds().length;
  if (state.midiTrack) select.value = state.midiTrack;
  $('snap').disabled = !editable;
  $('abc-show').disabled = !midi;
  $('abc-apply').disabled = !editable || reviewing;
  renderReview(editable);
  hooks.renderNoteCheck?.();
}

export async function showAbc() {
  const id = state.midiTrack;
  const seq = midiSeq;
  if (!id || !state.midi) {
    $('abc-note').textContent = 'Select a MIDI track first.';
    return;
  }
  try {
    if (!(await flushSave()) || seq !== midiSeq) return;
    const res = await getJson('/api/abc?id=' + enc(state.songId) + '&track=' + enc(id));
    if (seq !== midiSeq) return;
    $('abc-text').value = res.abc;
    $('abc-text').dataset.shown = $('abc-text').value;
    // The text stands for the notes as they are now, even if the page reads the song again before Apply.
    $('abc-text').dataset.revision = state.song?.revision || '';
    $('abc-note').textContent = res.quantized ? 'Applying rounds note timing to a 1/32 grid.' : 'Applying keeps the velocity of notes that stay on the same beat and pitch; other notes get velocity 88.';
  } catch (error) {
    if (seq === midiSeq) $('abc-note').textContent = error.message;
  }
}

export async function applyAbc() {
  const id = state.midiTrack;
  const abc = $('abc-text').value;
  if (!id || !abc.trim()) {
    $('abc-note').textContent = 'Show or paste some ABC first.';
    return;
  }
  if (opBusy || !state.midi || state.midi.locked || state.midiReview) return;
  const songId = state.songId;
  opBusy = true;
  roll.setEditable(false);
  renderNotesInfo();
  try {
    if (!(await flushSave()) || state.songId !== songId || state.midiTrack !== id) return;
    const seen = $('abc-text').dataset.revision;
    const res = await postJson('/api/abc', { id: songId, track: id, abc, ...(seen ? { expect_revision: seen } : {}) });
    if (state.songId !== songId || state.midiTrack !== id) return;
    $('abc-note').textContent = 'Applied ' + res.inspect.note_count + ' notes.';
    await loadMidi(id);
    await hooks.refreshJournal();
    setStatus('ABC applied. Rendering…', false);
    await hooks.startRender(false);
  } catch (error) {
    // The typed text stays. After being told the notes moved on, a second Apply replaces them.
    if (error.code === 'changed_since_read') $('abc-text').dataset.revision = '';
    $('abc-note').textContent = error.code === 'changed_since_read' ? error.message + ' Your text is still here: Apply again to replace the newer notes.' : error.message;
    setStatus('The ABC was not applied: ' + error.message, true);
  } finally {
    opBusy = false;
    renderNotesInfo();
  }
}
