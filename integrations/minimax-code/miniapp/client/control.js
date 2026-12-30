import { $, state } from '/state.js';
import { getJson, postJson, studio } from '/api.js';
import { loadSong, loadRender } from '/song.js';
import { selectTrack } from '/tracks.js';
import { showPane, showView } from '/panels.js';
import { flushSave } from '/midi.js';
import { flushEdits } from '/edits.js';
import { controlVersions } from '/history.js';
import { position, playFrom, pause, stopAll, seek, setMode, setCompare } from '/playback.js';
import { liveContext } from '/context.js';
import { readNow } from '/journal.js';
import { live } from '/live.js';

// A browser holds sound back until someone has used the page, and the resume asked of it then never answers.
const soundAllowed = () => Promise.race([live.ensure().then(() => true, () => false), new Promise((done) => setTimeout(done, 2000, false))]);

export async function control(type, body) {
  if (type === 'context') return liveContext(body);
  const action = body.action;
  if (action === 'flush') {
    if (!(await flushSave())) throw new Error('Pending MIDI could not be saved.');
    if (!(await flushEdits())) throw new Error('Pending edits could not be saved.');
    return { saved: true };
  }
  if (body.id && body.id !== state.songId) {
    // A project made since the page loaded is not in its list yet.
    if (action === 'select' && !state.songs.some((s) => s.id === body.id)) state.songs = (await getJson('/api/songs?fresh=1')).songs;
    if (action !== 'select' || !state.songs.some((s) => s.id === body.id)) throw new Error('Select the song in Studio first.');
    if (await loadSong(body.id) === false) throw new Error('Could not switch songs.');
  }
  if (type === 'compare') return controlVersions(body);
  if (action !== 'status' && $('snapshot-dialog')?.open) throw new Error('Close comparison before using the main transport.');
  if (action === 'select') {
    if (body.tag) {
      if (!state.tags.some((item) => item.tag === body.tag)) throw new Error('Unknown render.');
      state.picked = state.songId + '|' + body.tag;
      await loadRender(body.tag, false);
    }
    if (body.track) {
      if (!Object.hasOwn(state.song.song.tracks, body.track)) throw new Error('Unknown track.');
      selectTrack(body.track);
    }
    if (['arrangement', 'mixer'].includes(body.view)) showView(body.view);
    if (['inspector', 'generate', 'journal', 'engine', 'master'].includes(body.pane)) showPane(body.pane);
  } else if (action === 'play') {
    if (!state.raw) throw new Error('The song is not loaded yet.');
    if (!state.playing) {
      if ((state.mode === 'live' || !state.render) && !await soundAllowed()) throw new Error('The browser has not let Studio make sound yet. Click once in Studio, then play again.');
      await playFrom(position());
    }
    if (!state.playing) throw new Error('Playback could not start.');
  } else if (action === 'pause') pause();
  else if (action === 'stop') stopAll();
  else if (action === 'seek') {
    if (!Number.isFinite(body.seconds) || body.seconds < 0) throw new Error('Invalid position.');
    seek(body.seconds);
  } else if (action === 'loop') {
    $('loop').checked = Boolean(body.loop);
    $('loop').dispatchEvent(new Event('change'));
  } else if (action === 'mode') {
    if (!['live', 'master'].includes(body.mode)) throw new Error('Choose live or master.');
    setMode(body.mode);
  } else if (action === 'ab') {
    if (body.tag) state.compareTag = body.tag;
    setCompare(Boolean(body.tag));
  }
  return { id: state.songId, track: state.selected, tag: state.tag, mode: state.mode, seconds: position(),
    playing: state.playing, loop: $('loop').checked, view: state.view, pane: state.pane, comparing: state.compareOn };
}

let lastUsedAt = null;
function markUsed() {
  lastUsedAt = Date.now();
}
if (typeof globalThis.addEventListener === 'function') {
  for (const type of ['pointerdown', 'keydown', 'click']) {
    globalThis.addEventListener(type, (event) => { if (event.isTrusted) markUsed(); }, { capture: true, passive: true });
  }
}

function pollUrl(keepalive = false) {
  const params = new URLSearchParams({ client: studio.client, kind: 'page', visible: document.visibilityState === 'visible' ? '1' : '0' });
  if (state.songId) params.set('song', state.songId);
  if (lastUsedAt !== null) params.set('idle', String(Math.max(0, Math.round(Date.now() - lastUsedAt))));
  if (keepalive) params.set('keepalive', '1');
  return '/api/session/next?' + params.toString();
}

// A page says goodbye with its own client id; a keepalive POST carries the page's cookie through
// tab close. A missing goodbye keeps the ten-second silence wait.
export function goodbye() {
  const body = JSON.stringify({ client: studio.client });
  try {
    void fetch('/api/session/bye', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pawmusic-client': studio.client },
      body,
      keepalive: true,
      credentials: 'same-origin',
    }).catch(() => {});
  } catch { /* no goodbye transport */ }
}

async function takeRequest(request) {
  if (!request.id) return;
  const response = { id: request.id, client: studio.client };
  const keepalive = setInterval(() => { getJson(pollUrl(true)).catch(() => {}); }, 2000);
  try { response.result = await control(request.type, request.body); }
  catch (error) { response.error = error.message; }
  finally { clearInterval(keepalive); }
  await postJson('/api/session/reply', response);
}

// The server's answer says so once the engine found pawmusic's files changed under it. This page and
// the server still run the old files, so only reopening Studio finishes the update.
function sayUpdated() {
  const note = $('updated');
  if (!note.hidden) return;
  note.textContent = 'pawmusic was updated while Studio was open. The engine helper has restarted with the new files. Close Studio and open it again to finish the update.';
  note.hidden = false;
}

// The song and where its journal stood at the last poll.
let journalMark = ['', ''];

async function pollOnce() {
  const song = state.songId;
  const answer = await getJson(pollUrl());
  if (answer.updated) sayUpdated();
  if (answer.journal && song === state.songId) {
    if (journalMark[0] === song && journalMark[1] !== answer.journal) readNow();
    journalMark = [song, answer.journal];
  }
  await takeRequest(answer);
}

function signOn() {
  void pollOnce().catch(() => {});
}

export function listen() {
  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('pageshow', (event) => { if (event.persisted) signOn(); });
  }
  async function poll() {
    try { await pollOnce(); } catch { /* Reconnect when the studio server is available again. */ }
    setTimeout(poll, document.hidden ? 1000 : 350);
  }
  void poll();
}
