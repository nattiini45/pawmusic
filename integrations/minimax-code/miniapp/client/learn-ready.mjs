// When Learn Mode may point at a step's target: only once Studio shows the song after that step.
// Pure, so the rules are tested without a browser. learn-anchors.js gathers what Studio shows.

// After this long, a step Studio still does not show is explained in the strip, without marks.
export const RELOAD_MS = 10000;
const NUMBER = 1e-6;
const BEAT = 1e-4;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const keyOf = (target) => JSON.stringify(target);
// Which control a target is, without where on it the step landed: a later step that moves the same
// notes or redraws the same lane over other bars still supersedes it.
const BOUNDS = new Set(['beats', 'pitches', 'bars', 'small']);
const identityOf = (target) => JSON.stringify(Object.keys(target || {}).filter((key) => !BOUNDS.has(key)).sort().map((key) => [key, target[key]]));

function same(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= NUMBER;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => same(item, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => same(a[key], b[key]));
  }
  return a === b;
}

// The song.json path whose value a target shows, or null when the target shows no single value.
export function pathOf(target) {
  if (!target) return null;
  switch (target.kind) {
    case 'fader': return ['tracks', target.track, 'gain_db'];
    case 'pan': return ['tracks', target.track, 'pan'];
    case 'mute': return ['tracks', target.track, 'mute'];
    case 'solo': return ['tracks', target.track, 'solo'];
    case 'send': return ['tracks', target.track, 'sends', target.bus];
    case 'return': return target.bus ? ['returns', target.bus, 'gain_db'] : null;
    case 'master': return target.field ? ['master', target.field] : null;
    case 'automation': return ['tracks', target.track, 'automation', target.lane];
    case 'sends': return ['tracks', target.track, 'sends'];
    case 'inserts': return ['tracks', target.track, 'fx'];
    case 'instrument': return ['tracks', target.track, 'engine'];
    default: return null;
  }
}

const within = (path, root) => path.length >= root.length && root.every((key, i) => path[i] === key);

const notePart = (note) => (note.vel === undefined ? { beat: note.beat, dur: note.dur, pitch: note.pitch } : { beat: note.beat, dur: note.dur, pitch: note.pitch, vel: note.vel });

// What each target of a step must show: every value the step changed under its control (a removed
// value must be gone), or for notes the notes the roll must hold and the ones it must no longer hold.
// Built from the step's own diff. after is the control's own value when the step set it directly.
export function expectations(step) {
  const out = new Map();
  for (const target of step?.targets || []) {
    const path = pathOf(target);
    if (path) {
      const checks = (step.rawChanges || []).filter((item) => Array.isArray(item.path) && within(item.path, path)).map((item) => ({ path: item.path, after: item.after }));
      if (!checks.length) continue;
      const own = checks.find((item) => same(item.path, path));
      out.set(keyOf(target), own ? { path, after: own.after, checks } : { path, checks });
      continue;
    }
    if (target.kind === 'notes') {
      const diff = step.rawNotes?.[target.track];
      if (!diff) continue;
      const present = [...(diff.added || []), ...['moved', 'transposed', 'velocity', 'resized'].flatMap((key) => (diff[key] || []).map((pair) => pair.after))].map(notePart);
      const absent = (diff.removed || []).map(notePart);
      out.set(keyOf(target), { notes: { present, absent } });
    }
  }
  return out;
}

export function valueAt(song, path) {
  let value = song;
  for (const key of path) {
    if (!isObject(value)) return undefined;
    value = value[key];
  }
  return value;
}

const hasNote = (notes, want) => notes.some((note) => Math.abs(note.beat - want.beat) <= BEAT && Math.abs(note.dur - want.dur) <= BEAT && note.pitch === want.pitch && (want.vel === undefined || note.vel === undefined || note.vel === want.vel));

// Studio rebuilds the whole view after an agent edit: the song is unset, then the render's lanes and the
// roll's notes load. Learn points at nothing until every part it could point at has arrived.
export function studioSettled({ song, midiTrack, midiLoaded, tag, renderLoaded, lanesLoaded }) {
  if (!song) return { settled: false, reason: 'song' };
  if (midiTrack && !midiLoaded) return { settled: false, reason: 'roll' };
  if (tag && !(renderLoaded && lanesLoaded)) return { settled: false, reason: 'render' };
  return { settled: true, reason: null };
}

// fresh: the step is the newest one that touched this target, so a song that does not show its
// after-value yet is still on its way (or Studio has not loaded it) rather than changed since.
export function judgeModel({ expect, song, fresh }) {
  if (!expect || !expect.path) return { state: 'ready' };
  const checks = expect.checks || [{ path: expect.path, after: expect.after }];
  if (checks.every((item) => same(valueAt(song, item.path), item.after))) return { state: 'ready' };
  return fresh ? { state: 'wait', reason: 'reload' } : { state: 'changed', now: valueAt(song, expect.path) };
}

export function judgeNotes({ expect, roll, fresh }) {
  if (!expect || !expect.notes) return { state: 'ready' };
  if (!roll || !roll.loaded) return { state: 'wait', reason: 'roll' };
  const { present, absent } = expect.notes;
  const shows = present.every((note) => hasNote(roll.notes, note)) && absent.every((note) => present.some((p) => same(notePart(p), note)) || !hasNote(roll.notes, note));
  if (shows) return { state: 'ready' };
  return fresh ? { state: 'wait', reason: 'reload' } : { state: 'changed' };
}

// The control itself must already show the loaded song's value: Studio redraws its rows after the data
// lands. shown is the range input's number; a send that is off sits at the input's minimum.
export function judgeControl({ shown, model, step = 0, min = NaN, kind = '' }) {
  if (typeof shown !== 'number' || !Number.isFinite(shown)) return { state: 'ready' };
  if (kind === 'send' && (model === null || model === undefined)) return shown === min ? { state: 'ready' } : { state: 'wait', reason: 'control' };
  if (typeof model !== 'number') return { state: 'ready' };
  return Math.abs(shown - model) <= Math.max(step / 2, NUMBER) + NUMBER ? { state: 'ready' } : { state: 'wait', reason: 'control' };
}

// The newest step (by list order) that changed the target, so an older step is never waited for.
export function newestFor(steps, target) {
  const id = identityOf(target);
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.outcome !== 'applied' && step.outcome !== 'partial') continue;
    if ((step.targets || []).some((item) => identityOf(item) === id)) return step;
  }
  return null;
}
