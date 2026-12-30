// Edited clips in Live: the track's stem is laid on the page from each clip's
// printed audio, with its gain, fades and level line as the song holds them now.
// A drag is heard without a render.
import { state, enc, setStatus } from '/state.js';
import { getJson } from '/api.js';
import { ClipCore, floatWav } from '/clip/core.js';
import { Stem } from '/stream.js';

// The same keys as the engine's CLIP_EDIT_KEYS: a clip with one of them is played by the core.
const EDIT_KEYS = ['edit', 'fade_in_shape', 'fade_out_shape', 'level', 'words', 'tune', 'notes', 'stretch', 'harmonies', 'pitch_line', 'stretch_line', 'repair', 'method'];
// What a printed piece depends on. Anything else is applied here.
const PRINTED = ['source', 'source_bpm', 'trim_start_s', 'trim_end_s', 'tune', 'notes', 'stretch', 'harmonies', 'pitch_line', 'stretch_line', 'method', 'heard', 'sound', 'timebase', 'repair', 'print'];

export const edited = (clips) => Array.isArray(clips) && clips.some((clip) => clip && EDIT_KEYS.some((key) => key in clip));

// Of the words only those with an effect are printed; a word's level is applied here.
const printed = (clip) => (clip.words || []).filter((w) => w.fx).map((w) => [w.a, w.b, w.fx]);

export const printKey = (clip) => JSON.stringify([...PRINTED.map((key) => clip[key] ?? null), printed(clip), clip.timebase === 'beats' ? clip.start_bar ?? 0 : null]);

const trackOf = (id) => state.song?.song?.tracks?.[id];

let core = null;
const audio = new Map();
// Parts of each track as last read, and the stem made from them.
const read = new Map();
const made = new Map();
// The missing recordings last named in the status line.
let told = '';

// What is said of clips with no sound, given by their recording and track.
function missingNote(silent) {
  const named = [...silent].map(([at, clips]) => {
    const [source, id] = JSON.parse(at);
    return source + ' (' + id + ', ' + (clips.length > 1 ? 'clips ' : 'clip ') + clips.join(', ') + ')';
  });
  return named.length ? 'Recording missing from the song folder: ' + named.join(', ') + '. Live plays the rest without it.' : '';
}

function addMissing(silent, id, missing) {
  for (const { source, clip } of missing || []) {
    const at = JSON.stringify([source, id]);
    silent.set(at, [...(silent.get(at) || []), clip]);
  }
}

// For a track Live plays from its print: an edited one is named where its clips are laid.
export function tellMissing(id, missing) {
  if (!missing?.length || edited(clipsOf(id))) return;
  const silent = new Map();
  addMissing(silent, id, missing);
  setStatus(missingNote(silent), true);
}
// Clips being dragged but not yet saved, by track.
const drafts = new Map();

export function draft(id, clips) {
  if (clips) drafts.set(id, clips);
  else drafts.delete(id);
}

const clipsOf = (id) => drafts.get(id) ?? trackOf(id)?.clips;

export const drafting = () => drafts.size > 0;

async function partAudio(songId, file) {
  if (!audio.has(file)) {
    const res = await fetch('/api/clip/audio?id=' + enc(songId) + '&file=' + enc(file));
    if (!res.ok) throw new Error('A clip’s audio could not be read.');
    audio.set(file, floatWav(await res.arrayBuffer()));
  }
  return audio.get(file);
}

const partsUrl = (songId, id) => '/api/clip/parts?id=' + enc(songId) + '&track=' + enc(id);

// Tracks with a repair printing, and who hears about it when one is done.
const waiting = new Set();
const failed = new Map();
let onPrint = () => {};
export function onPrinted(listener) {
  onPrint = listener;
}

// Waits beside everything else for a track's repairs, then has its parts read again.
function awaitPrint(songId, id) {
  const token = JSON.stringify([songId, id]);
  if (waiting.has(token)) return;
  waiting.add(token);
  failed.delete(token);
  getJson(partsUrl(songId, id) + '&wait=1').then(
    () => {
      waiting.delete(token);
      const held = read.get(id);
      if (held) held.key = null;
      onPrint(songId, id);
    },
    (error) => {
      waiting.delete(token);
      // Read again at the next change of the clips, not before.
      failed.set(token, error.message);
      onPrint(songId, id);
    },
  );
}

// A long stretch or transpose comes first as the part at the playhead: laid into its
// place in a buffer as long as the whole clip.
async function placed(songId, part) {
  const heard = await partAudio(songId, part.file);
  if (!part.window || heard.length === part.frames * 2) return;
  const whole = new Float32Array(part.frames * 2);
  whole.set(heard, part.window.first * 2);
  audio.set(part.file, whole);
}

// The parts of the saved clips, read again only when a printed thing changed.
async function partsOf(songId, id, song, at = 0) {
  const track = trackOf(id);
  const saved = track?.clips || [];
  // A new take, a new render of it or a plug-in printed into the stem all change what the parts are.
  const plugged = (track?.fx || []).some((stage) => !String(stage?.fx).startsWith('paw:'));
  const key = JSON.stringify([songId, song.bpm, song.loop, track?.timebase, track?.source_bpm, track?.source, state.raw?.tracks?.[id]?.raw, plugged, saved.map(printKey)]);
  const held = read.get(id);
  // A missing recording is looked for again each time: the file may be back.
  if (held && held.key === key && !held.value.missing?.length) return held.value;
  const value = await getJson(partsUrl(songId, id) + '&at=' + Math.max(0, at).toFixed(2));
  // A clip whose repair is still printing keeps what it last played.
  const before = held?.songId === songId ? held.value.parts : [];
  value.parts = value.parts.map((part) => {
    const last = part.printing && !part.window ? before.find((old) => old.clip.id === part.clip.id) : null;
    return last ? { ...last, printing: true, stale: true } : part;
  });
  for (const part of value.parts) await placed(songId, part);
  read.set(id, { key, value, songId });
  if (value.printing?.length) awaitPrint(songId, id);
  return value;
}

// The clip of `clips` a part was printed for, when what was printed still holds.
function match(part, clips) {
  if (part.clip.id === undefined) return part.clip;
  const now = clips.find((clip) => clip.id === part.clip.id);
  if (!now) return null;
  // Until its repair is printed a clip plays the last print, with everything else as it is now.
  const printedAs = part.stale ? { ...now, repair: part.clip.repair } : now;
  return printKey(printedAs) === printKey(part.clip) ? now : null;
}

function lay(songId, id, parts, clips, frames, bar) {
  const track = new Float32Array(frames * 2);
  for (const part of parts.parts) {
    // While a new print is on its way the clip keeps its last good one.
    const clip = match(part, clips) || part.clip;
    const spec = {
      clip,
      from_s: part.from_s,
      source_frames: part.source_frames,
      warp: part.warp,
      start_s: (Number(clip.start_bar) || 0) * bar,
      window: 0,
    };
    core.mix(spec, audio.get(part.file), track);
  }
  return track;
}

// A long song plays its stems in pieces: an edited track's pieces come from what was laid.
class LaidStem extends Stem {
  constructor(name, track, frames, rate) {
    super('', name, { data: 0, frames, rate });
    this.track = track;
  }

  async read(from, frames) {
    const out = [new Float32Array(frames), new Float32Array(frames)];
    const count = Math.max(0, Math.min(frames, this.length - from));
    for (let i = 0; i < count; i += 1) {
      out[0][i] = this.track[2 * (from + i)];
      out[1][i] = this.track[2 * (from + i) + 1];
    }
    return out;
  }
}

function barSeconds(song) {
  const [top, bottom] = Array.isArray(song.time_signature) ? song.time_signature : [4, 4];
  return Number(top) * (4 / Number(bottom)) * (60 / Number(song.bpm));
}

/**
 * Brings Live's stem buffers in step with the song's edited clips. Returns false
 * when a track that is no longer edited needs its rendered stem read again.
 */
export async function clipStems(live, current) {
  const song = state.song?.song;
  if (!song) return true;
  let complete = true;
  const problems = [];
  const repairing = [];
  const making = [];
  // Clips with no sound, by their recording and track.
  const silent = new Map();
  for (const [id, buffer] of [...live.buffers]) {
    const clips = clipsOf(id);
    if (!edited(clips)) {
      if (made.get(id)?.buffer === buffer) {
        made.delete(id);
        live.buffers.delete(id);
        complete = false;
      }
      continue;
    }
    if (id.startsWith('return:')) continue;
    try {
      core = core || (await ClipCore.create());
      const parts = await partsOf(state.songId, id, song, live.time());
      if (!current()) return true;
      addMissing(silent, id, parts.missing);
      if (parts.printing?.length) {
        const why = failed.get(JSON.stringify([state.songId, id]));
        (parts.parts.some((part) => part.window) ? making : repairing).push(why ? id + ' (' + why + ')' : id);
      }
      if (!parts.live) {
        problems.push(id);
        continue;
      }
      const key = JSON.stringify([state.songId, buffer.length, Boolean(buffer.stream), barSeconds(song), clips, parts.parts.map((part) => part.file)]);
      const held = made.get(id);
      if (held && held.key === key) {
        live.buffers.set(id, held.buffer);
        continue;
      }
      const track = lay(state.songId, id, parts, clips, buffer.length, barSeconds(song));
      let out;
      if (buffer.stream) out = new LaidStem('clips:' + key, track, buffer.length, buffer.sampleRate);
      else {
        out = live.ctx.createBuffer(2, buffer.length, buffer.sampleRate);
        const left = out.getChannelData(0);
        const right = out.getChannelData(1);
        for (let i = 0; i < buffer.length; i += 1) {
          left[i] = track[2 * i];
          right[i] = track[2 * i + 1];
        }
      }
      made.set(id, { key, buffer: out });
      live.buffers.set(id, out);
    } catch (error) {
      problems.push(id + ' (' + error.message + ')');
    }
  }
  const gone = missingNote(silent);
  if (gone && gone !== told) setStatus(gone, true);
  told = gone;
  live.clipNote = [
    gone,
    problems.length ? 'You hear the clip changes on ' + problems.join(', ') + ' after the next render.' : '',
    repairing.length ? 'Still repairing ' + repairing.join(', ') + ': you hear the last version.' : '',
    making.length ? 'Still making ' + making.join(', ') + ': for now you hear the part at the playhead.' : '',
  ].filter(Boolean).join(' ');
  return complete;
}

// For the clip view: the printed parts of a track, their audio, and the core that lays them.
export async function clipPieces(id, at) {
  core = core || (await ClipCore.create());
  const parts = await partsOf(state.songId, id, state.song.song, at);
  return { parts: parts.parts, live: parts.live, printing: parts.printing || [], core, audio: (file) => audio.get(file) };
}

// The stem as laid for Live, for checks against the export.
export const laidStem = (id) => made.get(id)?.buffer ?? null;
