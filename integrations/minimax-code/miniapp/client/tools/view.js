// What this person has open: the chosen point, unfolded tools, all controls.
// Kept per browser, never in the song.
const KEY = 'pawmusic-channel';

function read() {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(KEY) || '{}');
  } catch {
    return {};
  }
}

const kept = read();

export const view = {
  band: {},
  fold: {},
  all: kept.all || {},
  section: kept.section || 'tone',
  suggest: {},
  face: {},
  // The open lists of sounds, each with the id its tries are one Undo step under.
  sounds: {},
};

export function keep() {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify({ all: view.all, section: view.section }));
  } catch {
    // A browser that keeps nothing still works for this visit.
  }
}
