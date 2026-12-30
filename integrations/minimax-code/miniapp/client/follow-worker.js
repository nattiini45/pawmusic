import { Listen } from './follow-core.js';
import { BLOCK } from './core-host.js';
import { Measure } from './core-measure.js';
import { Stem } from './stream.js';

let bytes;
let data;
let sounds;
let stems;
let length;
let listen;
let measure;
let levels;
let url;
const previous = new Map();

async function open(message) {
  ({ bytes, data } = message);
  url = (file) => message.url + encodeURIComponent(file);
  const files = [...new Set(Object.values(data.tracks))];
  stems = new Map(files.map((file) => [file, new Stem(url(file), file, message.layouts[file])]));
  length = Math.max(0, ...[...stems.values()].map((stem) => stem.length));
  sounds = await Promise.all(Object.entries(data.sounds).map(async ([name, file]) => {
    const response = await fetch(url(file));
    if (!response.ok) throw new Error('An effect recording could not be opened.');
    return [name, new Float32Array(await response.arrayBuffer())];
  }));
  return { length };
}

async function read(from, frames, file) {
  const samples = await stems.get(file).read(from, frames);
  if (previous.has(file)) {
    const n = Math.min(960, frames);
    const earlier = await previous.get(file).read(from, n);
    previous.delete(file);
    for (let c = 0; c < 2; c++) {
      for (let i = 0; i < n; i++) samples[c][i] = earlier[c][i] + (samples[c][i] - earlier[c][i]) * (i / n);
    }
  }
  for (const channel of samples) {
    for (let i = 0; i < frames; i++) if (!Number.isFinite(channel[i])) throw new Error('A track contains invalid samples.');
  }
  return samples;
}

async function run(message) {
  if (message.type === 'open') return open(message);
  if (message.type === 'measure') {
    if (!measure) {
      measure = new Measure(bytes, data.song, Object.keys(data.tracks), length, [], sounds);
      measure.total = Math.ceil((length + message.padding) / BLOCK) * BLOCK;
    }
    if (!measure.needed) return { done: true, levels: null };
    const audio = await Promise.all(Object.values(data.tracks).map((file) => read(measure.frame, measure.wanted, file)));
    measure.run(audio);
    if (measure.wanted || measure.again()) return { done: false };
    return { done: true, levels: measure.finish() };
  }
  if (message.at !== undefined) {
    if (message.levels !== undefined) levels = message.levels;
    listen = new Listen(bytes, data, sounds, levels, message.at, message.from);
  }
  if (message.extend) {
    for (const [id, file] of Object.entries(data.tracks)) {
      const next = message.extend.tracks[id];
      if (file === next) continue;
      if (message.at === undefined) previous.set(file, stems.get(file));
      stems.set(file, new Stem(url(next), next, message.extend.layouts[next]));
    }
  }
  return { audio: await listen.read(message.frames, read), padding: listen.padding };
}

globalThis.onmessage = async ({ data }) => {
  try {
    const reply = await run(data);
    globalThis.postMessage(reply, reply.audio?.map((c) => c.buffer) || []);
  } catch (error) {
    globalThis.postMessage({ error: error.message });
  }
};
