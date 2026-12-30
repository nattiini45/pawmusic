import { BLOCK, Core } from './core-host.js';

const SIMPLE = new Set(['paw:eq', 'paw:reverb', 'paw:delay', 'paw:drive', 'paw:chorus', 'paw:trim', 'paw:width', 'paw:cabinet']);

function linked(item) {
  return item && typeof item === 'object' && (item.key || item.link || Object.values(item).some(linked));
}

export function measurement(data) {
  const { song } = data;
  const simple = (s) => SIMPLE.has(s.fx) && s.id && !linked(s) && !s.beside && !s.ranges;
  const staticMix = (chain) => (chain || []).every((s) => simple(s) && s.auto_level === false);
  if (song.master.sidechain || song.master.automation || !staticMix(song.master.fx)) return data;
  if (Object.values(song.returns || {}).some((bus) => bus.automation || !staticMix(bus.chain))) return data;
  const tracks = {};
  const inputs = {};
  for (const [id, t] of Object.entries(song.tracks)) {
    const printed = t.fx || [];
    const chain = printed.slice(printed.findLastIndex((s) => !s.fx) + 1);
    if (t.automation?.fx?.length || !chain.every(simple) || chain.some((s) => s.file)) return data;
    const last = chain.findLastIndex((s) => s.auto_level !== false);
    if (last < 0 || !data.tracks[id]) continue;
    tracks[id] = { fx: chain.slice(0, last + 1) };
    inputs[id] = data.tracks[id];
  }
  return {
    song: { bpm: song.bpm, bars: song.bars, time_signature: song.time_signature, tracks, master: { mix: 'core' } },
    tracks: inputs,
    sounds: {},
  };
}

export function measuredInputs(data, plan, values) {
  if (!values || data === plan) return values;
  const names = new Set();
  for (const [id, t] of Object.entries(plan.song.tracks)) {
    for (const s of t.fx) names.add('track:' + id + '/' + s.id);
  }
  return { hop: values.hop, lanes: values.lanes.filter((l) => names.has(l.name)), peaks: [] };
}

export function pairedLevels(a, b) {
  if (!a || !b || a.hop !== b.hop) return [null, null];
  const names = (values) => {
    const map = new Map();
    for (const { name, lane } of values.lanes) {
      if (!map.has(name)) map.set(name, []);
      map.get(name).push(lane);
    }
    return map;
  };
  const left = names(a);
  const right = names(b);
  const both = new Set([...left].filter(([name, lanes]) => lanes.join() === right.get(name)?.join()).map(([name]) => name));
  const keep = (values, other) => ({
    hop: values.hop,
    lanes: values.lanes.filter(({ name }) => both.has(name)),
    peaks: (values.peaks || []).filter(({ name }) => other.peaks?.some((p) => p.name === name)),
  });
  return [keep(a, b), keep(b, a)];
}

export class Listen {
  constructor(bytes, data, sounds, levels, at, from) {
    this.core = new Core(bytes);
    const layout = this.core.load(data.song, sounds);
    this.padding = Math.max(layout.latency, layout.stem_latency);
    this.inputs = layout.inputs.map((i) => data.tracks[i.name]);
    this.master = layout.outputs.findIndex((o) => o.kind === 'master');
    if (this.master < 0) throw new Error('The mix has no master.');
    if (levels) this.core.loadLanes(levels);
    this.frame = from;
    this.skip = at - from + layout.latency;
    this.core.w.paw_seek(from);
  }

  async read(length, read) {
    const w = this.core.w;
    const out = [new Float32Array(length), new Float32Array(length)];
    const used = Math.min(length, this.left?.[0].length || 0);
    if (used) {
      out.forEach((channel, i) => channel.set(this.left[i].subarray(0, used)));
      this.left = this.left.map((channel) => channel.subarray(used));
    }
    if (used === length) return out;
    const frames = Math.ceil((this.skip + length - used) / BLOCK) * BLOCK;
    const audio = await Promise.all(this.inputs.map((file) => file && read(this.frame, frames, file)));
    let views;
    let buffer;
    let next = used - this.skip;
    for (let i = 0; i < frames; i += BLOCK) {
      if (buffer !== w.memory.buffer) {
        buffer = w.memory.buffer;
        views = this.inputs.map((_, k) => this.core.view(w.paw_input(k)));
      }
      for (let k = 0; k < views.length; k++) {
        for (let c = 0; c < 2; c++) {
          if (audio[k]) views[k][c].set(audio[k][c].subarray(i, i + BLOCK));
          else views[k][c].fill(0);
        }
      }
      w.paw_run();
      if (next + BLOCK > 0) {
        const mix = this.core.view(w.paw_output(this.master));
        for (let c = 0; c < 2; c++) out[c].set(mix[c].subarray(Math.max(0, -next), length - next), Math.max(0, next));
        if (next + BLOCK > length) this.left = mix.map((channel) => channel.slice(length - next));
      }
      next += BLOCK;
    }
    this.skip = 0;
    this.frame += frames;
    if (this.core.errors().length) throw new Error('A tool was bypassed in this comparison.');
    return out;
  }
}
