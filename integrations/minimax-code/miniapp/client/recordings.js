// Putting a recording on the song as a clip: one the song already holds, or a
// sound file the person drops or picks, which is first copied into the song.
import { state, clamp, track, trackIds, setStatus } from '/state.js';
import { postJson, readResponse, studioHeaders } from '/api.js';
import { hooks } from '/hooks.js';
import { position } from '/playback.js';
import { refreshJournal } from '/journal.js';
import { selectTrack } from '/tracks.js';
import { barSeconds } from '/clip/model.js';

export const RECORDING_TYPE = 'application/x-pawmusic-recording';

// A file in recordings/ carries a hash of its content at the end of its name, which is not for reading.
function plainName(source) {
  const name = String(source || '').split('/').pop().replace(/\.[^.]+$/, '');
  return String(source).startsWith('recordings/') ? name.replace(/-(?:[0-9a-f]{8}|[0-9a-f]{16}|[0-9a-f]{64})$/, '') : name;
}

/** The name a recording is shown by: two that would read the same are numbered. */
export const recordingName = (source) => songRecordings().find((row) => row.source === source)?.name ?? plainName(source);

export const takesRecordings = (id) => {
  const item = track(id);
  return Boolean(item?.source) && (item.kind === 'stem' || item.engine?.type === 'audio');
};

/** Every recording a track or a clip of the song plays, each once, with the first track that plays it. */
export function songRecordings() {
  const found = new Map();
  for (const id of trackIds().filter(takesRecordings)) {
    const item = track(id);
    for (const source of [item.source, ...(item.clips || []).map((clip) => clip.source)]) {
      if (source && !found.has(source)) found.set(source, id);
    }
  }
  const taken = new Map();
  return [...found].map(([source, owner]) => {
    const plain = plainName(source);
    taken.set(plain, (taken.get(plain) || 0) + 1);
    return { source, owner, name: taken.get(plain) > 1 ? plain + ' ' + taken.get(plain) : plain };
  });
}

const barOf = (seconds) => Math.max(0, Math.floor(seconds / barSeconds(state.song.song) + 1e-6));

export const playheadBar = () => barOf(position());

/** The bar a drop landed in: the one under the pointer on a lane, otherwise the playhead's. */
export function dropBar(event) {
  const body = event.target.closest?.('.lane-body');
  const seconds = state.render?.receipt.seconds;
  if (!body || !seconds) return playheadBar();
  const box = body.getBoundingClientRect();
  return barOf(clamp((event.clientX - box.left) / box.width, 0, 1) * seconds);
}

async function shown(id, text) {
  await refreshJournal();
  await hooks.loadSong(state.songId, { keepTag: true });
  selectTrack(id);
  setStatus(text, false);
}

/** One of the song's recordings as a further clip of `id`. */
export async function placeRecording(source, id, bar = playheadBar()) {
  try {
    await postJson('/api/clip/edit', { id: state.songId, track: id, ops: [{ op: 'add', source, start_bar: bar }], why: 'Added ' + recordingName(source) });
    await shown(id, 'Added ' + recordingName(source) + ' to ' + id + ' at bar ' + (bar + 1) + '.');
  } catch (error) {
    setStatus(error.message, true);
  }
}

/** Sound files from the person: each a clip of `id` from `bar` on, or without `id` a track of its own. */
export async function addFiles(files, id = '', bar = playheadBar()) {
  const songId = state.songId;
  for (const file of files) {
    if (state.songId !== songId) return;
    setStatus('Copying ' + file.name + ' into the song\u2026', false);
    const query = new URLSearchParams({ id: songId, name: file.name, bar: String(bar) });
    if (id) query.set('track', id);
    try {
      const result = await fetch('/api/clip/file?' + query, { method: 'POST', headers: { 'content-type': 'application/octet-stream', ...studioHeaders() }, body: file }).then(readResponse);
      if (state.songId !== songId) return;
      await shown(result.track, id ? 'Added ' + file.name + ' to ' + id + ' at bar ' + (bar + 1) + '.' : 'Added the track ' + result.track + ' with ' + file.name + '. Render to hear it.');
    } catch (error) {
      setStatus(file.name + ': ' + error.message, true);
      return;
    }
  }
}

let picker = null;
let wanted = '';
/** The browser's own file chooser, for where a file cannot be dragged. */
export function pickFile(id) {
  if (!picker) {
    picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = 'audio/*,.wav,.flac,.aif,.aiff,.mp3,.m4a,.ogg';
    picker.hidden = true;
    picker.setAttribute('aria-label', 'Sound file to add');
    picker.id = 'recording-file';
    picker.addEventListener('change', () => {
      const files = [...picker.files];
      picker.value = '';
      if (files.length) void addFiles(files, wanted);
    });
    document.body.append(picker);
  }
  wanted = id;
  picker.click();
}
