import { state, enc, timing } from '/state.js';
import { getJson } from '/api.js';
import { position, playFrom, pause, seek, setMode, setCompare, engaged } from '/playback.js';
import { Comparison } from '/follow-live.js';
import { live } from '/live.js';

let current = null;
let returnTo = null;
let token = 0;
let primed = null;

export const hearing = () => current;

function start(entry) {
  return entry.bars && state.song ? (entry.bars[0] - 1) * timing(state.song.song).bar : 0;
}

function prepare(entry) {
  const query = new URLSearchParams({ id: state.songId, before: entry.before, after: entry.after || entry.before });
  const key = String(query);
  if (primed?.key !== key) {
    primed?.player.dispose();
    const at = engaged() ? position() : position() || start(entry);
    const end = entry.bars && state.song ? entry.bars[1] * timing(state.song.song).bar : at;
    const through = Math.ceil(Math.min(at + 24, Math.max(at + 12, end + 2)));
    primed = { key, player: new Comparison(query, at, through) };
  }
  return primed.player;
}

export function warm(entry) {
  if (current || !entry?.before || !entry.after || document.visibilityState !== 'visible') return;
  if (!live.ctx && navigator.userActivation?.isActive) {
    void live.ensure().catch((error) => console.warn('Waiting for Play to open audio:', error.message));
  }
  const player = prepare(entry);
  if (!engaged()) player.cue(position() || start(entry));
}

function leave() {
  pause();
  state.audition?.dispose();
  state.audition = null;
  state.hearUrl = '';
}

export function stopHearing(resume = true) {
  token += 1;
  current = null;
  primed?.player.dispose();
  primed = null;
  if (!returnTo) return;
  const at = position();
  const playing = engaged();
  leave();
  const previous = returnTo;
  returnTo = null;
  if (state.songId !== previous.songId) return;
  setMode(previous.mode);
  if (previous.compare) setCompare(true);
  if (resume && playing && state.render) void playFrom(at);
  else seek(at);
}

async function finished(entry, side, mine, songId) {
  const query = 'id=' + enc(songId) + '&state=' + enc(entry[side]);
  while (mine === token && state.songId === songId) {
    const answer = await getJson('/api/follow/render?' + query);
    if (answer.status === 'ready') return '/api/follow/audio?' + query;
    if (answer.status === 'failed') throw new Error(answer.message);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

export async function hear(entry, side, changed, exact = false) {
  if (!exact && current?.key === entry.key && current.status !== 'failed') {
    if (current.side === side) {
      stopHearing();
      changed();
      return;
    }
    if (!current.exact && current.before === entry.before && current.after === entry.after && state.audition) {
      current.side = side;
      state.audition.select(side);
      if (!engaged()) void playFrom(position());
      changed();
      return;
    }
  }
  const mine = ++token;
  const songId = state.songId;
  current = { key: entry.key, before: entry.before, after: entry.after, side, exact, status: 'preparing', message: exact ? 'Preparing the finished export. You can keep listening.' : '' };
  changed();
  const valid = () => mine === token && state.songId === songId;
  const failed = (error) => {
    if (!valid()) return;
    stopHearing();
    let message = error.message;
    if (error.name === 'NotAllowedError') message = 'Your browser blocked playback. Allow sound and try again.';
    else if (error.message === 'Failed to fetch') message = 'Studio couldn’t load the audio. Try again.';
    else if (exact && error.name === 'NotSupportedError') message = 'Studio couldn’t play the finished file. Try again.';
    current = { key: entry.key, side, exact, status: 'failed', message };
    changed();
  };
  try {
    const url = exact ? await finished(entry, side, mine, songId) : '';
    if (!valid()) return;
    const at = engaged() ? position() : position() || start(entry);
    returnTo ??= { mode: state.mode, songId, compare: state.compareOn };
    leave();
    if (state.compareOn) setCompare(false);
    setMode('master');
    if (exact) {
      state.hearUrl = url;
    } else {
      if (live.core?.worker) {
        live.core.endMeasure();
        live.core.measureKey = '';
      }
      const player = prepare(entry);
      primed = null;
      player.select(side);
      player.failed = failed;
      state.audition = player;
    }
    await playFrom(at, failed);
    if (!valid()) return;
    current.status = 'playing';
    current.message = '';
    changed();
  } catch (error) {
    failed(error);
  }
}
