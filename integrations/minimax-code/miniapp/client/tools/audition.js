// Hearing what a proposal would do: the versions the server rendered, at equal loudness, switched in place.
import { state, enc, timing } from '/state.js';
import { postJson } from '/api.js';
import { live } from '/live.js';
import { songData } from './store.js';

const BARS = 4;

/** The four bars around where the song is now. */
export function passage() {
  const song = songData();
  const bar = timing(song).bar;
  const total = Math.max(1, Number(song.bars) || 1);
  const at = Math.floor((live.time() || 0) / bar) + 1;
  const start = Math.max(1, Math.min(at, total - BARS + 1));
  return { start_bar: start, end_bar: Math.min(total, start + BARS - 1) };
}

// The window holds the bar numbers as Studio shows them, from 1 and with the last one included: `bars` to the server.
export const tryOut = (proposals, window) => postJson('/api/tools/try', { id: state.songId, proposals, bars: [window.start_bar, window.end_bar] });

let player = null;
let playing = null;

export function stop() {
  player?.pause();
  playing = null;
}

/** Plays one version from the place the last one had reached. */
export function hear(version, window) {
  if (!version) return stop();
  document.getElementById('stop')?.click();
  const at = player && !player.paused ? player.currentTime : 0;
  player ||= new Audio();
  player.volume = live.volume ?? 1;
  live.players.add(player);
  player.loop = true;
  player.src = '/api/audio?id=' + enc(state.songId) + '&tag=' + enc(version.tag) + '&kind=master&name=master&v=' + enc(version.proposal + ':' + (version.match_db ?? 0));
  player.addEventListener('loadedmetadata', () => { player.currentTime = at % (player.duration || 1); }, { once: true });
  playing = version.tag;
  void player.play().catch(() => {});
}

export const heard = () => playing;
export const barsText = (window) => 'Bars ' + window.start_bar + ' to ' + window.end_bar + ', on repeat';
