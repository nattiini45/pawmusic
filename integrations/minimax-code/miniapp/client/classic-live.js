// An older effect's setting, heard while it is moved: the track printed up to that effect plays through the
// older effects on the audio thread. The full print takes over once the setting is saved.
import { state, enc, LIMITS, liveBytes } from '/state.js';
import { getJson } from '/api.js';
import { live } from '/live.js';
import { liveStart } from '/core-live.js';
import { Stem } from '/stream.js';
import { fxData, ensureFxData, schemaEntry } from '/fx.js';
import { draft } from '/heard.js';
import * as edits from '/edits.js';
import { CLASSIC, CLASSIC_WASM } from '/classic-worklet.js';

// These hold the sound back, or are made by FFmpeg: they are heard once the track has printed.
const PRINT_ONLY = new Set(['Resample', 'GSMFullRateCompressor', 'BrickwallLimiter', 'MP3Compressor', 'PitchShift']);

// Track id to the print ahead of one stage, and the node it plays through.
const prepared = new Map();
let bytes = null;

const chainOf = (id) => state.song?.song?.tracks?.[id]?.fx;

const runs = (stage) => {
  const kind = schemaEntry(stage?.fx)?.kind;
  return Boolean(stage) && !PRINT_ONLY.has(stage.fx) && Number.isInteger(kind) && kind >= 0;
};

// The stages from 'index' on that the print would hold and this page can run instead, each with its place
// in the chain, or null. A stage that is switched off is left out, as the print leaves it out.
function span(id, index) {
  const chain = chainOf(id);
  if (!Array.isArray(chain)) return null;
  const stages = chain.slice(0, liveStart(chain)).map((stage, at) => ({ stage, at })).filter(({ stage, at }) => at >= index && stage?.bypass !== true);
  if (!stages.length || stages.some(({ stage }) => !runs(stage))) return null;
  const lanes = state.song.song.tracks[id].automation?.fx;
  if (Array.isArray(lanes) && lanes.some((lane) => !(lane.stage < index))) return null;
  return stages;
}

const kindOf = (stage) => schemaEntry(stage.fx).kind;

const valuesOf = (stage, changed = {}) => {
  const { defaults, lead = [] } = schemaEntry(stage.fx);
  return [...lead, ...Object.entries(defaults).map(([name, value]) => Math.fround(Number(changed[name] ?? stage[name] ?? value)))];
};

async function load(id, index) {
  const song = state.songId;
  const data = await getJson('/api/live/print?id=' + enc(song) + '&track=' + enc(id) + '&stop=' + index);
  const url = '/api/audio?id=' + enc(song) + '&tag=' + enc(state.tag || 'studio') + '&kind=raw&name=' + enc(id) + '&file=' + enc(data.file);
  if (liveBytes() > LIMITS.stream) return Stem.open(url, data.file, live.ctx.sampleRate);
  const response = await fetch(url);
  if (!response.ok) throw new Error('The print of ' + id + ' could not be read.');
  return live.ctx.decodeAudioData(await response.arrayBuffer());
}

const wasmBytes = () => (bytes ||= fetch(CLASSIC_WASM).then((response) => {
  if (!response.ok) throw new Error('The older effects could not be loaded.');
  return response.arrayBuffer();
}));

// Loads what a setting of this stage needs, so that the first move is already heard.
export function prepare(id, index) {
  if (!live.ctx || !state.liveOk || !span(id, index)) return null;
  const key = [state.songId, id, index, JSON.stringify(chainOf(id).slice(0, index)), state.journalSeq].join('\n');
  let entry = prepared.get(id);
  if (entry?.key === key) return entry;
  drop(id);
  entry = { key, index, buffer: null, node: null, values: null, moved: {} };
  prepared.set(id, entry);
  entry.ready = Promise.all([
    load(id, index),
    wasmBytes(),
    live.ctx.audioWorklet.addModule('/classic-worklet.js'),
  ]).then(([buffer, wasm]) => {
    entry.buffer = buffer;
    entry.wasm = wasm;
    if (Object.keys(entry.moved).length) insert(id, entry);
  }).catch((error) => {
    prepared.delete(id);
    console.warn('The effect cannot be heard while it is moved:', error.message);
  });
  return entry;
}

function values(id, entry) {
  return span(id, entry.index)?.map(({ stage, at }) => valuesOf(stage, entry.moved[at]));
}

function insert(id, entry) {
  if (prepared.get(id) !== entry || !state.playing || !entry.buffer) return;
  const now = values(id, entry);
  if (!now) return;
  if (!entry.node) {
    const stages = span(id, entry.index);
    entry.node = new AudioWorkletNode(live.ctx, CLASSIC, {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit',
      processorOptions: { bytes: entry.wasm, chain: stages.map(({ stage }, i) => ({ kind: kindOf(stage), values: now[i] })) },
    });
    const before = live.inserts.get(id);
    if (before) live.released.add(before);
    live.inserts.set(id, { id, node: entry.node, buffer: entry.buffer });
    live.buffers.set(id, entry.buffer);
    // Not running yet while the render file plays: the mix takes this up as it joins.
    if (live.running) live.swap();
  }
  now.forEach((list, stage) => entry.node.port.postMessage({ type: 'values', stage, values: list }));
}

// A setting of an older effect is being moved.
export function move(id, index, name, value) {
  if (!state.playing) return;
  const entry = prepare(id, index) ?? prepared.get(id);
  if (!entry || entry.index > index) return;
  (entry.moved[index] ||= {})[name] = value;
  draft();
  insert(id, entry);
}

// The track's own print is back: the stages run here are to make way for it. True when they are in use.
export function release(id) {
  const entry = prepared.get(id);
  if (entry) {
    entry.node = null;
    entry.moved = {};
  }
  const insert = live.inserts.get(id);
  if (!insert) return false;
  live.released.add(insert);
  return true;
}

function drop(id) {
  release(id);
  prepared.delete(id);
}

// The master's older effects run in Live's output stage where the mix does not run in the sound core.
let sent = { node: null, key: '', kinds: '', moved: null };
let sending = Promise.resolve();

const masterChain = () => {
  const chain = state.song?.song?.master?.fx;
  return !live.core?.whole && Array.isArray(chain) ? chain : [];
};
// The ceiling of the maximizer in dB, or null: the limiter, make-up gain and all, of a song that asks for a
// ceiling and names no true-peak limiter.
const maximizer = () => {
  const master = state.song?.song?.master;
  return typeof master?.ceiling_db === 'number' && (master.limiter ?? 'maximizer') === 'maximizer' ? master.ceiling_db : null;
};
// It comes after the master's effects and fader, as in the export. A mix in the sound core has had the fader.
const maximizerStages = () => {
  const ceiling = maximizer();
  if (ceiling === null) return [];
  const fader = live.core?.whole ? [] : [{ at: -1, stage: { fx: 'Gain', gain_db: Number(state.song.song.master.gain_db) || 0 } }];
  return [...fader, { at: -2, stage: { fx: 'Limiter', threshold_db: ceiling, release_ms: 80 } }];
};
const masterStages = () => [...masterChain().map((stage, at) => ({ stage, at })).filter(({ stage }) => stage?.bypass !== true && runs(stage)), ...maximizerStages()];

// The master effects that are switched on and are heard only once the song is rendered.
const masterUnheard = () => (fxData.schema ? masterChain().filter((stage) => stage && stage.bypass !== true && !runs(stage)).map((stage) => stage.fx) : []);

async function send() {
  const port = live.limiter?.port;
  if (!port || !state.song || edits.hasPending(state.songId) || edits.isDrafting(state.songId)) return;
  const needed = masterChain().length || maximizer() !== null;
  if (needed) await ensureFxData();
  if (!fxData.schema && needed) return;
  const stages = masterStages();
  const kinds = stages.map(({ stage }) => kindOf(stage)).join();
  const key = JSON.stringify(stages.map(({ stage }) => valuesOf(stage))) + kinds;
  // A move that was not saved, or whose save failed, gives way to the saved values after the next save.
  const overtaken = sent.moved !== null && sent.moved !== edits.saveStamp();
  if (sent.node === live.limiter && sent.key === key && !overtaken) return;
  if (sent.node === live.limiter && sent.kinds === kinds) {
    stages.forEach(({ stage }, i) => port.postMessage({ type: 'masterValues', stage: i, values: valuesOf(stage) }));
  } else if (!stages.length) port.postMessage({ type: 'master', chain: null });
  else {
    const wasm = await wasmBytes();
    port.postMessage({ type: 'master', bytes: wasm, chain: stages.map(({ stage }) => ({ kind: kindOf(stage), values: valuesOf(stage) })) });
  }
  sent = { node: live.limiter, key, kinds, moved: null };
  const fader = stages.some(({ at }) => at === -1);
  if (live.faderInChain !== fader) {
    // The level ahead of the limiter no longer holds the fader, or holds it again.
    live.faderInChain = fader;
    live.onThrough?.();
  }
}

// Brings the output stage's master effects in step with the saved song.
export function syncMaster() {
  sending = sending.then(send).catch((error) => console.warn('The master effects cannot be heard:', error.message));
  return sending;
}

// A setting of an older master effect is being moved.
export function moveMaster(index, name, value) {
  const stages = masterStages();
  const i = stages.findIndex(({ at }) => at === index);
  if (i < 0 || sent.node !== live.limiter) return;
  draft();
  sent.moved = edits.saveStamp();
  live.limiter.port.postMessage({ type: 'masterValues', stage: i, values: valuesOf(stages[i].stage, { [name]: value }) });
}

live.prepareMaster = syncMaster;
// What of the song Live cannot play at all, so that Engine master keeps the render until the next one.
live.waitsFor = () => {
  const master = state.song?.song?.master;
  const ducks = master?.sidechain?.key_track && Object.values(master.sidechain.targets || {}).some((amount) => Number(amount) > 0);
  // One gain for the whole song, worked out from its highest peak once the export has it all.
  const turned = master?.limiter === 'fixed_gain' && [master.ceiling_db, master.true_peak_ceiling_dbtp].some((value) => typeof value === 'number');
  return [...(ducks && !live.core?.whole ? ['ducking'] : []), ...(master?.reference?.path && Number(master.reference.amount) > 0 ? ['reference match'] : []), ...(turned ? ['whole-song turn-down'] : [])];
};
// What the song has that the live mix cannot run, where the mix does not run in the sound core.
live.unheard = () => {
  if (live.core?.whole) return [];
  const master = state.song?.song?.master;
  return [...(master?.sidechain?.key_track ? ['side-chain ducking'] : []), ...masterUnheard(), ...(master?.reference?.path ? ['the reference match'] : [])];
};
