// pawmusic's built-in instruments in Studio's note preview, played by engine/paw-core.wasm with the same
// code, settings and events as the export (engine/CONTRACT.md, "Built-in instruments").
import { coreBytes } from '/core-live.js';
import { roundHalfEven } from '/preview-synth.js';

// project.INSTRUMENT_SOUND: the sound revision from which built-in instruments play their current version.
export const INSTRUMENT_SOUND = 3;
const RATE = 48000;
const CHUNK = 4096;
const FIELDS = 7;
// How far before a note the run starts, so controls set earlier have reached their value.
const LEAD = 1000;

let core = null;
let loading = null;
let failed = false;

// A pluck set to "original" asks for the pluck as it was made.
export const currentInstrument = (track, song) => (track?.engine?.sound ?? song?.sound ?? 1) >= INSTRUMENT_SOUND
  && !((track?.engine?.name ?? 'pluck') === 'pluck' && track?.engine?.params?.tuning === 'original');
export const instrumentsReady = () => core !== null;
// A copy of pawmusic without the core previews, like its export, the earlier sound.
export const instrumentsMissing = () => failed;

export function loadInstruments() {
  if (!loading) {
    loading = coreBytes()
      .then((bytes) => WebAssembly.instantiate(bytes, {}))
      .then(({ instance }) => {
        if (instance.exports.paw_abi() !== 1) throw new Error('engine/paw-core.wasm and Studio are different versions; update pawmusic.');
        core = instance.exports;
      })
      .catch((error) => {
        failed = true;
        throw error;
      });
  }
  return loading;
}

// The number that sets one stroke apart from others of its pitch; the export works it out the same.
const variationOf = (beat) => Math.floor(beat * 960 + 0.5) >>> 0;

// The controls of one channel as [sample, kind, number, value], in order. kind: 2 wheel, 3 controller.
function channelEvents(midi, ch, secPerBeat) {
  const out = [];
  for (const item of midi?.cc || []) {
    if (item.ch !== ch || !Number.isFinite(item.control) || !Number.isFinite(item.value)) continue;
    out.push([Math.max(0, roundHalfEven(item.beat * secPerBeat * RATE)), 3, item.control, item.value]);
  }
  for (const item of midi?.wheel || []) {
    if (item.ch !== ch || !Number.isFinite(item.pitch)) continue;
    out.push([Math.max(0, roundHalfEven(item.beat * secPerBeat * RATE)), 2, 0, item.pitch / 8192]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// The sample at which the key or the pedal lets a note go: `off`, or the pedal's release after it.
function letGo(events, off) {
  let down = false;
  for (const [at, kind, number, value] of events) {
    if (kind !== 3 || number !== 64) continue;
    if (at > off && down && value < 64) return at;
    if (at <= off) down = value >= 64;
    else if (!down) break;
  }
  return down ? Infinity : off;
}

// Song seconds at which a note's key and pedal have both let go.
export function heldUntil(midi, note, secPerBeat) {
  const off = roundHalfEven((note.beat + note.dur) * secPerBeat * RATE);
  return letGo(channelEvents(midi, note.ch || 0, secPerBeat), off) / RATE;
}

// Controls long past only matter for where they left things.
function settled(events, from) {
  const last = new Map();
  const near = [];
  for (const event of events) {
    const [at, kind, number] = event;
    if (at >= from) near.push(event);
    else if (kind === 2) last.set('wheel', event);
    else if (number === 7 || number === 11) last.set('volume', event);
    else if (number === 64) last.set('pedal', event);
  }
  return [...[...last.values()].map(([, kind, number, value]) => [from, kind, number, value]), ...near];
}

// The kit's open hat, and the strokes that stop it (engine/core/src/synth/kit.rs).
const OPEN_HAT = 46;
const CLOSING_HATS = [42, 44];

// The stroke among a track's notes that stops this open hat in the export, as { at, ch }, or null. The
// export plays the whole track through one instrument; a preview note is played alone and needs telling.
export function stoppedBy(name, note, notes, secPerBeat) {
  const drum = (item) => name === 'kit' || (item.ch || 0) === 9;
  if (note.pitch !== OPEN_HAT || !drum(note)) return null;
  const sample = (item) => Math.max(0, roundHalfEven(item.beat * secPerBeat * RATE));
  const on = sample(note);
  let first = null;
  for (const other of notes) {
    if (!CLOSING_HATS.includes(other.pitch) || !drum(other)) continue;
    const at = sample(other);
    const ch = other.ch || 0;
    // Strokes of one sample play by channel then pitch, so a lower one comes before the open hat.
    if (at < on || (at === on && ch <= (note.ch || 0))) continue;
    if (!first || at < first.at) first = { at, ch };
  }
  return first;
}

// One note as the export plays it alone, from its first sample to its last: { left, right } at 48 kHz.
// maxDurS cuts the held length of an audition; maxS bounds a note the pedal never releases; stop is what
// stoppedBy found.
export function renderInstrumentNote({ name, params, note, midi, secPerBeat, maxDurS = Infinity, maxS, stop = null }) {
  const ch = note.ch || 0;
  const on = roundHalfEven(note.beat * secPerBeat * RATE);
  const off = on + roundHalfEven(Math.max(0.02, Math.min(note.dur * secPerBeat, maxDurS)) * RATE);
  const from = Math.max(0, on - LEAD);
  const controls = settled(channelEvents(midi, ch, secPerBeat), from);
  const up = letGo(controls, off);
  const limit = on - from + Math.ceil(maxS * RATE);
  const rows = controls.map(([at, kind, number, value]) => [at - from, kind, ch, number, value, 0, 0]);
  rows.push([on - from, 0, ch, note.pitch, note.vel, 0, variationOf(note.beat)], [off - from, 1, ch, note.pitch, 0, 0, 0]);
  // A stroke with no force is silent and still stops the open hat, as the export's stroke does.
  if (stop) rows.push([stop.at - from, 0, stop.ch, CLOSING_HATS[0], 0, 1, 0]);
  // At one sample controls come first, then releases, then strokes.
  const order = (row) => (row[1] >= 2 ? 0 : row[1] === 1 ? 1 : 2);
  rows.sort((a, b) => a[0] - b[0] || order(a) - order(b));

  const settings = new TextEncoder().encode(JSON.stringify({ name, params: params || {} }));
  const pointer = core.paw_alloc(settings.length);
  new Uint8Array(core.memory.buffer, pointer, settings.length).set(settings);
  const refused = core.paw_inst_open(pointer, settings.length);
  core.paw_free(pointer, settings.length);
  if (refused) throw new Error(new TextDecoder().decode(new Uint8Array(core.memory.buffer, core.paw_inst_text(), core.paw_inst_text_len())));

  const capacity = core.paw_inst_capacity();
  const chunks = [];
  let next = 0;
  for (let at = 0; at < limit; at += CHUNK) {
    let end = next;
    while (end < rows.length && rows[end][0] < at + CHUNK && end - next < capacity) end += 1;
    const view = new Float64Array(core.memory.buffer, core.paw_inst_events(), (end - next) * FIELDS);
    for (let i = next; i < end; i += 1) view.set([rows[i][0] - at, ...rows[i].slice(1)], (i - next) * FIELDS);
    core.paw_inst_run(CHUNK, end - next);
    next = end;
    const chunk = new Float32Array(core.memory.buffer, core.paw_inst_buffer(), 2 * CHUNK).slice();
    chunks.push(chunk);
    // Once the note is let go, a silent stretch is its end.
    if (at >= Math.min(up, limit) - from && at >= off - from && chunk.every((x) => x === 0)) break;
  }
  core.paw_inst_close();

  const lead = on - from;
  let last = chunks.length * CHUNK - 1;
  while (last > lead && chunks[Math.floor(last / CHUNK)][2 * (last % CHUNK)] === 0 && chunks[Math.floor(last / CHUNK)][2 * (last % CHUNK) + 1] === 0) last -= 1;
  const length = Math.max(1, Math.min(last + 1, limit) - lead);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const s = lead + i;
    const chunk = chunks[Math.floor(s / CHUNK)];
    left[i] = chunk[2 * (s % CHUNK)];
    right[i] = chunk[2 * (s % CHUNK) + 1];
  }
  return { left, right };
}
