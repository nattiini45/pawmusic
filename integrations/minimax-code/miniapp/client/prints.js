// Keeps Live's stems in step with the song without a render. After anything is saved, each track is asked for
// as the song has it now; a print that differs from what is loaded takes its place where the song is.
import { state, enc, trackIds, holdStatus, playStarting } from '/state.js';
import { getJson } from '/api.js';
import * as edits from '/edits.js';
import { live } from '/live.js';
import { release, syncMaster } from '/classic-live.js';
import { differs } from '/heard.js';
import { tellMissing } from '/clip/live.js';

const LOOK_MS = 250;
const SETTLE_MS = 100;
const RETRY_MAX_MS = 30000;
// A song just opened is left this long to a first Play before prints that only confirm its render.
const OPENING_MS = 2000;
// A print that answers faster than this is not worth a mark on the track.
const SHOW_MS = 300;

let handled = '';
let running = false;
// Each track's entry as last asked for, so that the ones that changed are asked for first.
const asked = new Map();
// Tracks whose print failed and why, asked for again after a growing pause, and those whose new print did not load.
const failed = new Map();
const unloaded = new Set();
let failures = 0;
let retryAt = 0;
let openedSong = '';
let openedAt = 0;
let said = '';
const printing = new Set();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A song or a stem list read again is a new object, with the same content or not.
const read = new WeakMap();
let reads = 0;
const which = (object) => {
  if (!object) return 0;
  if (!read.has(object)) read.set(object, (reads += 1));
  return read.get(object);
};
// A save changes the song in place, so it is counted as well.
const marks = () => [state.songId, state.tag, state.journalSeq, edits.saveStamp(), which(state.song), which(state.raw)].join('\n');

function tellFailed() {
  const list = [...failed].filter(([id]) => state.raw?.tracks?.[id]);
  const line = list.map(([id]) => id + (state.raw.tracks[id].raw ? ' plays its last print' : ' is silent')).join(', ');
  if (line === said) return;
  said = line;
  if (line) holdStatus('Not heard as it is now: ' + line + '. ' + String(list[0][1]).slice(0, 160));
}

// The tracks still printing, for the views that draw them.
export const catchingUp = () => printing;
// Whether the last try to print this track failed. It is asked for again.
export const printFailed = (id) => failed.has(id);
// Called on every look, for what says whether a print is in yet.
const lookers = new Set();
export const onLook = (fn) => { lookers.add(fn); };

function show() {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  for (const id of trackIds()) {
    const on = printing.has(id);
    const name = CSS.escape(id);
    for (const node of document.querySelectorAll('[data-track="' + name + '"], section[aria-label="' + name + ' channel strip"]')) {
      node.classList.toggle('catching-up', on);
      if (on) node.setAttribute('aria-busy', 'true');
      else node.removeAttribute('aria-busy');
    }
  }
}

// Applied after the print, so a change to one of these leaves a print still good.
const AFTER_PRINT = ['gain_db', 'pan', 'mute', 'solo', 'sends'];
const mine = (id) => {
  const track = state.song?.song?.tracks?.[id] ?? null;
  return JSON.stringify(track && Object.entries(track).filter(([key]) => !AFTER_PRINT.includes(key)));
};

async function one(id, song) {
  const entry = mine(id);
  const mark = setTimeout(() => {
    printing.add(id);
    show();
  }, SHOW_MS);
  try {
    const data = await getJson('/api/live/print?id=' + enc(song) + '&track=' + enc(id));
    const item = state.songId === song && state.raw?.tracks?.[id];
    // Changed again while it printed: this one is out of date before it plays, and the next pass asks anew.
    if (!item || mine(id) !== entry) return false;
    tellMissing(id, data.missing);
    // Older effects run by the page while they were moved give way to the print, the same one or not.
    if (!release(id) && item.raw === data.file && !unloaded.has(id)) return;
    // The render's own file name is kept: a later read of the render is compared with it, not with the print.
    // It can be null: a track the render left out, muted at the time.
    if (!('rendered' in item)) item.rendered = item.raw;
    item.raw = data.file;
    live.stale.add(id);
    if (!live.ctx) return;
    // Whether the mix is sounding is asked once the print is loaded: it can start meanwhile.
    await live.refresh();
    live.sweep();
    if (live.stale.has(id)) {
      unloaded.add(id);
      throw new Error('its print did not load');
    }
    unloaded.delete(id);
  } finally {
    clearTimeout(mark);
    if (printing.delete(id)) show();
  }
}

async function catchUp() {
  if (running) return;
  running = true;
  try {
    while (state.raw && (marks() !== handled || (failed.size && Date.now() >= retryAt))) {
      if (edits.hasPending(state.songId) || edits.isDrafting(state.songId)) {
        await wait(SETTLE_MS);
        continue;
      }
      const now = marks();
      const song = state.songId;
      if (song !== openedSong) {
        failed.clear();
        openedSong = song;
        openedAt = Date.now();
        said = '';
      }
      // With nothing new saved, only what failed is asked for again.
      const ids = trackIds().filter((id) => state.raw.tracks[id] && (now !== handled || failed.has(id)));
      ids.sort((a, b) => Number(asked.get(a) === mine(a)) - Number(asked.get(b) === mine(b)));
      let interrupted = false;
      for (const id of ids) {
        // A print the sound waits for goes at once: of a track with nothing to play, or of a changed song.
        while (state.raw?.tracks?.[id]?.raw && !differs() && (Date.now() < openedAt + OPENING_MS || playStarting())) await wait(SETTLE_MS);
        // Something newer was saved: start again, with what changed first.
        if (marks() !== now) {
          interrupted = true;
          break;
        }
        const entry = mine(id);
        try {
          await one(id, song);
          asked.set(id, entry);
          failed.delete(id);
        } catch (error) {
          console.warn(id + ' could not be printed:', error.message);
          if (state.songId === song) failed.set(id, error.message);
        }
      }
      if (interrupted) continue;
      handled = now;
      tellFailed();
      if (!ids.some((id) => failed.has(id))) {
        failed.clear();
        failures = 0;
      } else {
        failures += 1;
        retryAt = Date.now() + Math.min(RETRY_MAX_MS, 500 * 2 ** failures);
      }
    }
  } finally {
    running = false;
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  setInterval(() => {
    if (printing.size) show();
    for (const fn of lookers) fn();
    void catchUp();
    void syncMaster();
  }, LOOK_MS)?.unref?.();
}
