// Whether what should be heard is still what the shown render holds. Engine master plays the render file
// while it is, and the live mix at the file's level as soon as anything differs.
import { state, enc } from '/state.js';
import { getJson } from '/api.js';
import * as edits from '/edits.js';
import { drafting } from '/clip/live.js';
import { live } from '/live.js';

const LOOK_MS = 500;
const SETTLE_MS = 100;
const RETRY_MAX_MS = 30000;

// The last answer about the song and render it was asked for.
let answer = null;
// A setting is being moved that is heard before it is saved.
let drafted = false;
let asked = '';
let timer = null;
// Comparisons that failed in a row.
let failures = 0;
let said = 'false|undefined';
const watchers = new Set();

const subject = () => state.songId + '|' + state.tag;
const mixText = () => JSON.stringify([...state.mix]);
// Changes whenever the saved song, the render or an unsaved mix control may have.
// A song or a render read again is a new object, with the same content or not.
const read = new WeakMap();
let reads = 0;
const which = (object) => {
  if (!object) return 0;
  if (!read.has(object)) read.set(object, (reads += 1));
  return read.get(object);
};
const marks = () => [subject(), mixText(), state.journalSeq, edits.saveStamp(), drafting(), which(state.render), which(state.song), which(state.tags), state.tags?.length, state.picked].join('\n');

// Whether the shown render is played as it is, whatever has changed since: one picked by name that is not the
// newest of the song, and one that holds only a part of it. What Studio loads by itself is stood in for.
export const older = () => Boolean(answer && answer.subject === subject()
  && (answer.whole === false || (state.picked === subject() && answer.newest === false)));

// What of the song only a render can play. While there is any, Engine master keeps the render until the next.
export const held = () => [...(live.waitsFor?.() ?? []), ...(answer && answer.subject === subject() && answer.limited ? ['loudness limiting'] : [])];

export function differs() {
  if (!state.render || !answer || answer.subject !== subject() || older()) return false;
  return drafted || drafting() || !answer.same || mixText() !== answer.mix;
}

export function draft() {
  drafted = true;
  ask(800);
  tell();
}

// The gain the file has over the live mix: the render's normalising gain, what it was turned down by for its
// peaks, and the master fader where the live mix does not run it.
export function fileGainDb(wholeMix) {
  if (!answer || answer.subject !== subject()) return 0;
  const now = Number(state.song?.song?.master?.gain_db) || 0;
  const peak = peakDb();
  if (answer.gain_db === null) return peak + (wholeMix ? 0 : now);
  return peak + answer.gain_db - (wholeMix ? now : 0);
}

// What the shown render was turned down by for its peaks, in dB.
export const peakDb = () => (answer && answer.subject === subject() && answer.peak_db) || 0;

export const onHeard = (fn) => { watchers.add(fn); return () => watchers.delete(fn); };

function tell() {
  const is = differs();
  // A new level is news as well as a new verdict: what plays is set to it.
  const now = is + '|' + older() + '|' + held().join() + '|' + answer?.gain_db + '|' + peakDb() + '|' + state.song?.song?.master?.gain_db;
  if (now === said) return;
  said = now;
  for (const fn of watchers) fn(is);
}

function ask(delay) {
  clearTimeout(timer);
  timer = setTimeout(check, delay);
}

async function check() {
  if (!state.songId || !state.render) return;
  if (edits.hasPending(state.songId) || edits.isDrafting(state.songId)) {
    ask(SETTLE_MS);
    return;
  }
  const about = subject();
  const mix = mixText();
  const before = marks();
  let data;
  try {
    data = await getJson('/api/live/same?id=' + enc(state.songId) + '&tag=' + enc(state.tag));
  } catch (error) {
    console.debug('Could not compare the song with its render.', error.message);
    failures += 1;
    ask(Math.min(RETRY_MAX_MS, SETTLE_MS * 2 ** failures));
    return;
  }
  failures = 0;
  // Something moved while the answer was on its way: it is asked again.
  if (before !== marks() || edits.hasPending(state.songId)) {
    ask(SETTLE_MS);
    return;
  }
  answer = { subject: about, mix, same: data.same, gain_db: data.gain_db, whole: data.whole, newest: data.newest, limited: data.limited, peak_db: data.peak_db };
  drafted = false;
  tell();
}

// Call after anything that may have changed what should be heard.
export function look() {
  const now = marks();
  if (now !== asked) {
    asked = now;
    ask(SETTLE_MS);
  }
  tell();
}

// Under Node the looking must not keep the process alive.
if (typeof window !== 'undefined') setInterval(look, LOOK_MS)?.unref?.();
