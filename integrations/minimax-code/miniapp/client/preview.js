// Live note preview for built-in synth tracks. Edited notes play through the
// Live mix in place of the track's out-of-date render, and the roll auditions
// inserted, moved and repitched notes at once. Voices are rendered on the main
// thread with the engine's own synth (preview-synth.js) and played by native
// AudioBufferSourceNodes, so nothing runs in the audio thread but the browser's
// own nodes. Saved notes and rendered audio are never changed here.
import { state, timing, clamp, enc, setStatus } from '/state.js';
import { getJson } from '/api.js';
import { renderSynthNote, renderDrumHit, previewSupport, channelControls, noiseSource, hashSeed } from '/preview-synth.js';
import { currentInstrument, instrumentsReady, instrumentsMissing, loadInstruments, renderInstrumentNote, heldUntil, stoppedBy } from '/core-synth.js';

const LOOKAHEAD_S = 0.2;
const PUMP_MS = 25;
// Voices for the next seconds are rendered ahead in small slices, so a dense
// chord never renders all at once right before it is due.
const PREPARE_S = 2;
const PREPARE_MS = 6;
const FADE_S = 0.008;
const AUDITION_MAX_S = 1.5;
const AUDITION_VOICES = 8;
const CACHE_BYTES = 48 * 1024 * 1024;

// songId -> trackId -> { songId, notes, midi, editedAt, savedAt }: an edit stays with its song, so it
// still plays when the musician comes back from another song with the same track ids.
const bySong = new Map();
function songEdits(songId = state.songId) {
  let edits = bySong.get(songId);
  if (!edits) {
    edits = new Map();
    bySong.set(songId, edits);
  }
  return edits;
}
const players = new Set();
const cache = new Map();
let cacheBytes = 0;
let audition = [];

function trackOf(id) {
  return state.song && state.song.song && state.song.song.tracks ? state.song.song.tracks[id] : null;
}

// core: the track plays the current version of its instrument, which the sound core previews.
export function support(id) {
  const track = trackOf(id);
  const sup = previewSupport(track);
  if (!sup.ok || !currentInstrument(track, state.song.song) || instrumentsMissing()) return sup;
  if (!instrumentsReady()) awaitInstruments();
  return { ...sup, core: true };
}

// The render keeps playing until the core is here; then the edited notes take over.
const playable = (sup) => sup.ok && (!sup.core || instrumentsReady());

let waiting = false;
function awaitInstruments() {
  if (waiting) return;
  waiting = true;
  loadInstruments().then(() => {
    for (const id of songEdits().keys()) changed(id);
  }, (error) => setStatus(error.message, true));
}

// The pitch wheel and expression curves, the events they came from, and the notes they are played with.
const controlsOf = (midi, secPerBeat, notes = []) => Object.assign(channelControls(midi, secPerBeat), { midi, notes });

function noteKey(note) {
  return [note.beat, note.dur, note.pitch, note.vel, note.ch || 0].join(':');
}

function cached(key, make) {
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const value = make();
  cache.set(key, value);
  cacheBytes += value.length * value.numberOfChannels * 4;
  for (const [old, buffer] of cache) {
    if (cacheBytes <= CACHE_BYTES) break;
    cache.delete(old);
    cacheBytes -= buffer.length * buffer.numberOfChannels * 4;
  }
  return value;
}

// The pitch-wheel and expression curves of one channel, as part of a cache key.
// Each note with the key that tells its voice apart: the note itself and, for an open hat, what stops it.
function keyed(notes, sup, secPerBeat) {
  const counts = new Map();
  // A voice also belongs to the sound it was made with, so a changed instrument replaces it.
  const sound = [sup.name, sup.core ? 'core' : '', JSON.stringify(sup.params || {})].join(' ');
  return notes.map((note) => {
    const stop = sup.core ? stoppedBy(sup.name, note, notes, secPerBeat) : null;
    const base = noteKey(note) + (stop ? ':' + stop.at : '') + ' ' + sound;
    const n = (counts.get(base) || 0) + 1;
    counts.set(base, n);
    return { note, key: base + '#' + n };
  });
}

function controlsKey(controls, ch) {
  const part = (lane) => (lane ? Array.from(lane.t).join(',') + '/' + Array.from(lane.v).join(',') : '');
  return part(controls.wheel.get(ch)) + ';' + part(controls.expr.get(ch));
}

// How long a note sounds, release or drum decay included.
function soundingSeconds(sup, note, secPerBeat, midi) {
  if (sup.name === 'kit' || (note.ch || 0) === 9) {
    const big = sup.core && sup.params?.kit === 'big';
    if (note.pitch === 49 || note.pitch === 57) return big ? 1.6 : 0.65;
    if (note.pitch === 46) return big ? 0.8 : 0.65;
    return big && note.pitch >= 35 && note.pitch <= 40 ? 0.5 : 0.35;
  }
  const params = sup.params || {};
  const release = Number(params.release_s ?? (sup.name === 'pad' ? 0.35 : 0.14));
  const held = sup.core ? heldUntil(midi, note, secPerBeat) - note.beat * secPerBeat : 0;
  return Math.max(0.02, note.dur * secPerBeat, held) + (Number.isFinite(release) ? Math.max(0, release) : 0);
}

export function notesFromMidi(data) {
  return data.to_json.notes.map((note) => ({ beat: note.start_beat, dur: note.dur_beat, pitch: note.pitch, vel: note.velocity, ch: note.channel, track: note.track }));
}

const sameContent = (entry, notes, midi) => JSON.stringify(entry.notes) === JSON.stringify(notes)
  && JSON.stringify(entry.midi?.cc || []) === JSON.stringify(midi?.cc || []) && JSON.stringify(entry.midi?.wheel || []) === JSON.stringify(midi?.wheel || []);

// One note as an AudioBuffer at the context rate, with the track's synth,
// params, pitch wheel and expression at the note's place in the song.
function noteBuffer(ctx, sup, note, controls, secPerBeat, maxDurS) {
  const params = sup.params || {};
  const seed = Number.isFinite(Number(params.seed)) ? Number(params.seed) : 1337;
  const drum = sup.name === 'kit' || (note.ch || 0) === 9;
  const ch = note.ch || 0;
  const timed = !drum && controls && (controls.wheel.has(ch) || controls.expr.has(ch));
  const durS = Math.min(note.dur * secPerBeat, maxDurS);
  if (sup.core) return coreBuffer(ctx, sup, note, controls, secPerBeat, maxDurS);
  const key = [ctx.sampleRate, sup.name, JSON.stringify(params), drum ? 'drum' : '', note.pitch, note.vel, ch,
    drum ? '' : durS, timed ? note.beat * secPerBeat + '~' + controlsKey(controls, ch) : '', drum ? '' : sup.name === 'pluck' ? note.beat : ''].join('|');
  return cached(key, () => {
    let voice;
    if (drum) {
      voice = renderDrumHit({ pitch: note.pitch, velocity: note.vel, sampleRate: ctx.sampleRate, normal: noiseSource(hashSeed(seed, 'kit', note.pitch)).normal });
    } else {
      voice = renderSynthNote({
        name: sup.name, pitch: note.pitch, velocity: note.vel, channel: ch, startSec: note.beat * secPerBeat, durSec: durS,
        sampleRate: ctx.sampleRate, params, controls: timed ? controls : null, uniform: noiseSource(hashSeed(seed, note.pitch, note.beat)).uniform,
      });
    }
    const buffer = ctx.createBuffer(2, voice.left.length, ctx.sampleRate);
    buffer.copyToChannel(voice.left, 0);
    buffer.copyToChannel(voice.right, 1);
    return buffer;
  });
}

function coreBuffer(ctx, sup, note, { midi, notes }, secPerBeat, maxDurS) {
  const ch = note.ch || 0;
  const stop = stoppedBy(sup.name, note, notes, secPerBeat);
  const own = (list) => (list || []).filter((item) => item.ch === ch);
  const key = ['core', sup.name, JSON.stringify(sup.params || {}), note.pitch, note.vel, ch, note.beat, note.dur, secPerBeat, maxDurS,
    JSON.stringify([own(midi?.cc), own(midi?.wheel), stop])].join('|');
  return cached(key, () => {
    const song = state.song.song;
    const songS = (Number(song.bars) || 1) * timing(song).bar + 2;
    const voice = renderInstrumentNote({ name: sup.name, params: sup.params, note, midi, secPerBeat, maxDurS, maxS: Math.min(songS, maxDurS + 4), stop });
    const buffer = ctx.createBuffer(2, voice.left.length, 48000);
    buffer.copyToChannel(voice.left, 0);
    buffer.copyToChannel(voice.right, 1);
    return buffer;
  });
}

function startVoice(ctx, dest, buffer, when, into) {
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  const gain = ctx.createGain();
  source.connect(gain);
  gain.connect(dest);
  const voice = { source, gain, ended: false, end: when - into + buffer.duration };
  source.onended = () => {
    voice.ended = true;
    source.disconnect();
    gain.disconnect();
  };
  source.start(when, Math.max(0, into));
  return voice;
}

function fadeVoice(ctx, voice) {
  if (voice.ended) return;
  const now = ctx.currentTime;
  try {
    voice.gain.gain.cancelScheduledValues(now);
    voice.gain.gain.setValueAtTime(voice.gain.gain.value, now);
    voice.gain.gain.linearRampToValueAtTime(0, now + FADE_S);
    voice.source.stop(now + FADE_S + 0.002);
  } catch (error) {
    if (error.name !== 'InvalidStateError') throw error;
  }
}

function editFor(id) {
  const entry = songEdits().get(id);
  return entry && entry.songId === state.songId && !entry.checking ? entry : null;
}

let songRef = null;

// Renders the voices of `notes` that sound at song time `at` or start within the next lookahead, so a
// switch to them never waits on synthesis with the track silent.
function warm(ctx, id, notes, midi, at) {
  const sup = support(id);
  if (!playable(sup) || !state.song) return;
  const spb = timing(state.song.song).beat;
  const controls = controlsOf(midi, spb, notes);
  const until = at + LOOKAHEAD_S + PUMP_MS / 1000;
  for (const note of notes) {
    const start = note.beat * spb;
    if (start < until && start + soundingSeconds(sup, note, spb, midi) > at) noteBuffer(ctx, sup, note, controls, spb, Infinity);
  }
}

// Answers that mean the notes are gone for good; anything else is retried.
const GONE = new Set(['unknown_track', 'midi_missing', 'unknown_song', 'song_missing']);
const RETRY_MS = [250, 500, 1000, 2000, 4000, 8000];

// The song was read again (history, an agent or another edit): notes of tracks
// that are not open in the roll may have changed on disk. Hold their preview
// until their saved notes are read back.
function revalidate() {
  if (!state.song || state.song === songRef) return;
  songRef = state.song;
  for (const [id, entry] of songEdits()) {
    if (id === state.midiTrack) continue;
    const ticket = (entry.ticket || 0) + 1;
    entry.ticket = ticket;
    entry.checking = true;
    readBack(id, entry, ticket, 0);
  }
}

// A track that left the song, or an answer that it is gone, drops the preview.
// A failed read keeps the edit, says that the render plays meanwhile, and
// retries until the notes are read or the song is read again.
function readBack(id, entry, ticket, attempt) {
  const edits = songEdits(entry.songId);
  const current = () => edits.get(id) === entry && entry.ticket === ticket;
  // While the song is being read again there is no track list: that is not a removal.
  if (state.song && !trackOf(id)) {
    edits.delete(id);
    changed(id);
    return;
  }
  getJson('/api/midi?id=' + enc(entry.songId) + '&track=' + enc(id)).then((data) => {
    if (!current()) return;
    const notes = notesFromMidi(data);
    if (!sameContent(entry, notes, data.to_json)) {
      entry.notes = notes;
      entry.midi = data.to_json;
      entry.savedAt = Date.now();
      entry.editedAt = Math.min(entry.editedAt, entry.savedAt);
    }
    entry.checking = false;
    if (attempt > 0 && state.songId === entry.songId) setStatus('Read the edited notes of ' + id + ' again: the Live mix plays them as a preview.', false);
    changed(id);
  }, (error) => {
    if (!current()) return;
    if ((state.song && !trackOf(id)) || (error && error.status === 404 && GONE.has(error.code))) {
      edits.delete(id);
      changed(id);
      return;
    }
    if (attempt === 0 && state.songId === entry.songId) {
      setStatus('The edited notes of ' + id + ' could not be read (' + (error && error.message ? error.message : 'request failed') + '). The Live mix plays its render until they are; retrying.', true);
    }
    setTimeout(() => {
      if (current()) readBack(id, entry, ticket, attempt + 1);
    }, RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
  });
}

function changed(id) {
  for (const player of players) if (player.id === id) player.update();
  if (typeof notePreview.onChange === 'function') notePreview.onChange();
}

// Plays one track's current notes in sync with the live transport. Song time s
// relates to context time c by s = offset + (c - when0), wrapped at the loop
// end the same way the rendered buffers loop.
class TrackPlayer {
  constructor(ctx, dest, id, when0, offset, bounds) {
    this.ctx = ctx;
    this.dest = dest;
    this.id = id;
    this.when0 = when0;
    this.offset = offset;
    this.bounds = bounds && bounds.end > bounds.start ? bounds : null;
    this.voices = new Map();
    this.cursor = when0;
    this.stopped = false;
    this.first = true;
    this.timer = setInterval(() => this.pump(), PUMP_MS);
    players.add(this);
    this.pump();
  }

  // Song pieces covered by context times [c0, c1): [songStart, songEnd, shift],
  // where context time = when0 + songTime + shift - offset.
  pieces(c0, c1) {
    const out = [];
    let u = this.offset + (c0 - this.when0);
    const u1 = this.offset + (c1 - this.when0);
    const b = this.bounds;
    if (!b) return [[u, u1, 0]];
    const len = b.end - b.start;
    while (u < u1 - 1e-9) {
      let shift = 0;
      let segEnd = b.end;
      if (u >= b.end) {
        const k = Math.floor((u - b.start) / len);
        shift = k * len;
        segEnd = b.start + (k + 1) * len;
      }
      const end = Math.min(u1, segEnd);
      out.push([u - shift, end - shift, shift]);
      u = end;
    }
    return out;
  }

  pump() {
    if (this.stopped) return;
    const entry = editFor(this.id);
    const sup = support(this.id);
    if (!entry || !playable(sup)) return;
    const now = this.ctx.currentTime;
    const from = Math.max(this.cursor, now);
    const until = now + LOOKAHEAD_S;
    if (until <= from) return;
    const spb = timing(state.song.song).beat;
    const controls = controlsOf(entry.midi, spb, entry.notes);
    const voices = keyed(entry.notes, sup, spb);
    for (const [s0, s1, shift] of this.pieces(from, until)) {
      for (const { note, key } of voices) {
        const start = note.beat * spb;
        const id = key + '@' + shift.toFixed(6);
        if (this.voices.has(id)) continue;
        let into = 0;
        if (start >= s0 && start < s1) into = 0;
        else if ((this.first || this.resync) && start < s0 && s0 < start + soundingSeconds(sup, note, spb, entry.midi)) into = s0 - start;
        else continue;
        const buffer = noteBuffer(this.ctx, sup, note, controls, spb, Infinity);
        if (into >= buffer.duration) continue;
        const when = this.when0 + start + into + shift - this.offset;
        this.voices.set(id, startVoice(this.ctx, this.dest, buffer, Math.max(when, now), into));
      }
    }
    this.first = false;
    this.resync = false;
    this.cursor = until;
    for (const [id, voice] of this.voices) if (voice.ended) this.voices.delete(id);
    this.prepare(voices, sup, controls, spb, until, now + PREPARE_S);
  }

  prepare(voices, sup, controls, spb, c0, c1) {
    const clock = typeof performance !== 'undefined' ? () => performance.now() : () => Date.now();
    const deadline = clock() + PREPARE_MS;
    for (const [s0, s1] of this.pieces(c0, c1)) {
      for (const { note } of voices) {
        const start = note.beat * spb;
        if (start < s0 || start >= s1) continue;
        if (clock() > deadline) return;
        noteBuffer(this.ctx, sup, note, controls, spb, Infinity);
      }
    }
  }

  // Notes changed: keep voices whose note is unchanged, fade the others and
  // schedule again from now, starting notes the playhead is already inside.
  // The new voices are rendered before the old ones fade.
  update() {
    if (this.stopped) return;
    const entry = editFor(this.id);
    const now = Math.max(this.ctx.currentTime, this.when0);
    if (entry) warm(this.ctx, this.id, entry.notes, entry.midi, this.pieces(now, now + 1e-6)[0][0]);
    const sup = support(this.id);
    const keep = new Set(entry && sup.ok ? keyed(entry.notes, sup, timing(state.song.song).beat).map((voice) => voice.key) : []);
    for (const [id, voice] of this.voices) {
      if (keep.has(id.slice(0, id.lastIndexOf('@')))) continue;
      fadeVoice(this.ctx, voice);
      this.voices.delete(id);
    }
    this.cursor = Math.max(this.when0, this.ctx.currentTime);
    this.resync = true;
    this.pump();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    players.delete(this);
    for (const voice of this.voices.values()) fadeVoice(this.ctx, voice);
    this.voices.clear();
  }

  disconnect() {
    this.stop();
  }
}

export const notePreview = {
  support,

  // Tracks whose live notes replace their render in the Live mix.
  tracks() {
    revalidate();
    const out = [];
    for (const id of songEdits().keys()) if (this.replaces(id)) out.push(id);
    return out;
  },

  replaces(id) {
    return Boolean(editFor(id)) && playable(support(id));
  },

  // A committed edit in the roll. midi carries the track's pitch wheel and CC.
  edited(id, notes, midi) {
    if (!id || !state.songId) return;
    if (songRef === null) songRef = state.song;
    const prev = editFor(id);
    songEdits().set(id, { songId: state.songId, notes: notes.map((note) => ({ ...note })), midi: midi ? midi.to_json : prev?.midi || null, editedAt: Date.now(), savedAt: prev?.savedAt || 0 });
    for (const player of players) if (player.id === id) player.update();
  },

  // Notes read back from the song after a save, an operation or Undo in the
  // history. They only replace notes the preview already plays.
  loaded(id, notes, midi) {
    const prev = songEdits().get(id);
    if (!prev) return;
    prev.ticket = (prev.ticket || 0) + 1;
    prev.checking = false;
    const json = midi ? midi.to_json : prev.midi;
    if (!sameContent(prev, notes, json)) {
      prev.notes = notes.map((note) => ({ ...note }));
      prev.midi = json;
      prev.savedAt = Date.now();
      prev.editedAt = Math.min(prev.editedAt, prev.savedAt);
    }
    changed(id);
  },

  // Notes read fresh from the song after an agent change, for the song now shown. A track with
  // start set begins to play its notes in place of its render (the agent changed them); a track the
  // preview already plays follows its notes on disk. at: when the change was saved, so a render that
  // started after it replaces the preview. Every previewed track was read, so none is read again.
  agentRead(song, reads) {
    songRef = song;
    const touched = [];
    for (const { id, notes, midi, at, start } of reads) {
      const open = songEdits().get(id) || null;
      if (open) {
        open.ticket = (open.ticket || 0) + 1;
        open.checking = false;
        if (sameContent(open, notes, midi.to_json)) continue;
        open.notes = notes.map((note) => ({ ...note }));
        open.midi = midi.to_json;
        open.editedAt = Math.min(open.editedAt, at);
        open.savedAt = Math.max(at, open.editedAt);
      } else if (start) {
        songEdits().set(id, { songId: state.songId, notes: notes.map((note) => ({ ...note })), midi: midi.to_json, editedAt: at, savedAt: at });
      } else {
        continue;
      }
      touched.push(id);
    }
    for (const player of players) if (touched.includes(player.id)) player.update();
    if (touched.length && typeof notePreview.onChange === 'function') notePreview.onChange();
    return touched;
  },

  // The track's instrument changed: play its notes with the new one at once, until a render that has it lands.
  resound(id) {
    const songId = state.songId;
    if (!songId || !support(id).ok) return Promise.resolve();
    const at = Date.now();
    const open = editFor(id);
    if (open && !(open.savedAt >= open.editedAt)) {
      for (const player of players) if (player.id === id) player.update();
      return Promise.resolve();
    }
    if (open) open.savedAt = Math.max(at, open.editedAt);
    return getJson('/api/midi?id=' + enc(songId) + '&track=' + enc(id) + '&fresh=1').then((data) => {
      if (state.songId !== songId) return;
      notePreview.agentRead(state.song, [{ id, notes: notesFromMidi(data), midi: data, at, start: true }]);
      for (const player of players) if (player.id === id) player.update();
    }, (error) => setStatus(error.message, true));
  },

  saved(id, notes) {
    const prev = editFor(id);
    if (prev && JSON.stringify(prev.notes) === JSON.stringify(notes)) prev.savedAt = Math.max(Date.now(), prev.editedAt);
  },

  // Drop edits of the open song that a finished render already contains: the
  // render started after the last edit was saved.
  reconcile() {
    const jobs = Array.isArray(state.jobs) ? state.jobs : [];
    const edits = songEdits();
    for (const [id, entry] of edits) {
      if (!entry.savedAt || entry.savedAt < entry.editedAt) continue;
      const fresh = jobs.some((job) => job && job.kind === 'render_song' && job.songId === state.songId && job.status === 'done'
        && Number(job.startedAt) > entry.savedAt && ((job.result && (job.result.tag || job.result.receipt?.tag)) || '') === state.tag);
      if (fresh) edits.delete(id);
    }
  },

  clear() {
    bySong.clear();
    songRef = null;
    for (const player of [...players]) player.stop();
  },

  // Renders the voices of a previewed track that are due at song time `at`, before the track switches to them.
  ready(ctx, id, at) {
    const entry = editFor(id);
    if (entry) warm(ctx, id, entry.notes, entry.midi, at);
  },

  play(ctx, dest, id, when0, offset, bounds) {
    return new TrackPlayer(ctx, dest, id, when0, offset, bounds);
  },

  // Plays notes now, through the track's fader gain and pan (mute and solo do
  // not silence an audition). A new audition ends the previous one.
  audition(ctx, out, id, notes) {
    const sup = support(id);
    if (!ctx || !out || !playable(sup) || !notes || !notes.length) return false;
    for (const voice of audition) fadeVoice(ctx, voice);
    audition = [];
    const spb = timing(state.song.song).beat;
    const item = state.mix.get(id);
    const gain = item ? Math.pow(10, item.gain_db / 20) : 1;
    const pan = item ? clamp(item.pan, -1, 1) : 0;
    const theta = ((pan + 1) * Math.PI) / 4;
    const split = ctx.createChannelSplitter(2);
    const left = ctx.createGain();
    const right = ctx.createGain();
    const merge = ctx.createChannelMerger(2);
    left.gain.value = Math.cos(theta) * Math.SQRT2 * gain;
    right.gain.value = Math.sin(theta) * Math.SQRT2 * gain;
    split.connect(left, 0);
    split.connect(right, 1);
    left.connect(merge, 0, 0);
    right.connect(merge, 0, 1);
    merge.connect(out);
    const controls = controlsOf(editFor(id)?.midi || state.midi?.to_json, spb);
    const now = ctx.currentTime;
    let last = now;
    for (const note of notes.slice(0, AUDITION_VOICES)) {
      const voice = startVoice(ctx, split, noteBuffer(ctx, sup, note, controls, spb, AUDITION_MAX_S), now, 0);
      last = Math.max(last, voice.end);
      audition.push(voice);
    }
    const strip = [split, left, right, merge];
    const release = () => strip.forEach((node) => node.disconnect());
    setTimeout(release, Math.ceil((last - now + 0.5) * 1000));
    return true;
  },

  stopAudition(ctx) {
    if (ctx) for (const voice of audition) fadeVoice(ctx, voice);
    audition = [];
  },

  // For tests and diagnostics.
  debug() {
    return { edits: [...songEdits().keys()], pitches: Object.fromEntries([...songEdits()].map(([id, entry]) => [id, entry.notes.map((note) => note.pitch)])), players: [...players].map((p) => ({ id: p.id, voices: p.voices.size })), audition: audition.filter((v) => !v.ended).length, cacheBytes };
  },
};
