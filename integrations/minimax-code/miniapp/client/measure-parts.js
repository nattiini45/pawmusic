// The automatic-level pass taken apart the way the export takes a mix apart: every track (or the tracks
// that hear each other), every return and the master are measured by themselves, each on the finished sound
// of what feeds it. The values are the same ones as of one pass over the whole song; a part that did not
// change keeps its values, and a stretch of the song can be measured for an early answer.
import { Core, BLOCK, liveStart } from './core-host.js';

export const HOP = 4800;
// Frames a sweep hands from part to part at a time: two seconds, whole blocks.
export const CHUNK = BLOCK * 750;
// Chunks on their way through the parts at once.
const AHEAD = 3;
// Of an early stretch: the values from this long before the playhead are used, and not those of its last two
// seconds, which have not heard what follows.
const LEAD = 48000;
const TRAIL = 2 * 48000;

const TIMING = ['bpm', 'bars', 'bar_seconds', 'time_signature', 'sound'];
const chainsOf = (song) => [
  ...Object.values(song.tracks || {}).map((t) => t.fx),
  ...Object.values(song.returns || {}).map((r) => r.chain),
  song.master && song.master.fx,
].filter(Array.isArray);
const live = (chain) => (Array.isArray(chain) ? chain.slice(liveStart(chain)) : []);

// The tracks that hear one another through a key or a link, as groups; null when a return or the master is
// linked to a track, and with `strict` when one listens to a track through a key.
export function hearing(song, strict = false) {
  const tracks = song.tracks || {};
  const groups = new Map(Object.keys(tracks).map((id) => [id, new Set([id])]));
  const links = new Map();
  let whole = false;
  const join = (a, b) => {
    if (!groups.has(a) || !groups.has(b) || groups.get(a) === groups.get(b)) return;
    for (const id of groups.get(b)) {
      groups.get(a).add(id);
      groups.set(id, groups.get(a));
    }
  };
  const visit = (owner, value) => {
    if (Array.isArray(value)) value.forEach((item) => visit(owner, item));
    else if (value && typeof value === 'object') {
      if (value.link) {
        if (!links.has(value.link)) links.set(value.link, owner);
        else if (owner === null || links.get(value.link) === null) whole = true;
        else join(links.get(value.link), owner);
      }
      if (value.key && typeof value.key === 'object') {
        for (const source of value.key.from || [value.key]) {
          if (owner !== null) join(owner, source.track);
          else if (strict) whole = true;
        }
      }
      Object.values(value).forEach((item) => visit(owner, item));
    }
  };
  for (const [id, track] of Object.entries(tracks)) visit(id, live(track.fx));
  for (const bus of Object.values(song.returns || {})) visit(null, live(bus.chain));
  visit(null, live(song.master && song.master.fx));
  return whole ? null : groups;
}

// What a track sends to one return, or null.
function sendsTo(track, bus) {
  const sends = track.sends || {};
  const points = track.automation && track.automation.sends && track.automation.sends[bus];
  if (!(bus in sends) && !(points && points.length)) return null;
  return { sends: { [bus]: bus in sends ? sends[bus] : 0 }, automation: { sends: { [bus]: points || [] } } };
}

// The parts of the song's mix in the order they can be measured, or null when only the whole song will do.
// ids are the tracks with a stem, printed the returns whose sound arrives as a stem of its own.
export function split(song, ids, printed = []) {
  const tracks = song.tracks || {};
  const names = Object.keys(tracks);
  const master = song.master || {};
  const stages = chainsOf(song).flatMap((chain) => chain).filter((s) => s && String(s.fx).startsWith('paw:'));
  if (!names.length || master.sidechain || stages.some((s) => (s.sound ?? song.sound ?? 1) < 2 || s.file || s.notes_from)) return null;
  const groups = hearing(song, true);
  if (!groups) return null;
  const timing = Object.fromEntries(TIMING.filter((k) => k in song).map((k) => [k, song[k]]));
  const soloed = Object.values(tracks).some((t) => t.solo);
  const parts = [];
  const at = new Map();
  for (const group of new Set(groups.values())) {
    const members = names.filter((id) => group.has(id));
    const only = Object.fromEntries(members.map((id) => {
      const track = tracks[id];
      const mute = Boolean(track.mute || (soloed && !track.solo));
      return [id, { ...track, mute, sends: {}, automation: { ...(track.automation || {}), sends: {} } }];
    }));
    for (const id of members) at.set(id, parts.length);
    const sends = members.length > 1 && members.some((id) => Object.keys(song.returns || {}).some((bus) => sendsTo(tracks[id], bus)));
    parts.push({ kind: 'track', sends, song: { ...timing, tracks: only }, inputs: members.map((id) => ({ kind: 'track', name: id, stem: ids.includes(id) ? id : null })), outputs: members.map((id) => ['track', id]) });
  }
  const buses = [];
  for (const [bus, spec] of Object.entries(song.returns || {})) {
    if (printed.includes(bus)) {
      buses.push({ stem: 'return:' + bus });
      continue;
    }
    const sent = names.map((id) => [id, sendsTo(tracks[id], bus)]).filter(([, send]) => send);
    buses.push({ part: parts.length });
    parts.push({ kind: 'return', song: { ...timing, tracks: Object.fromEntries(sent), returns: { [bus]: spec } }, inputs: sent.map(([id]) => ({ kind: 'track', name: id, part: at.get(id), output: parts[at.get(id)].outputs.findIndex(([, n]) => n === id) })), outputs: [['return', bus]] });
  }
  const feeds = [
    ...names.map((id) => ({ part: at.get(id), output: parts[at.get(id)].outputs.findIndex(([, n]) => n === id) })),
    ...buses.map((bus) => (bus.stem ? { stem: bus.stem } : { part: bus.part, output: 0 })),
  ];
  parts.push({
    kind: 'master',
    song: { ...timing, tracks: Object.fromEntries(feeds.map((_, i) => [String(i), {}])), master },
    inputs: feeds.map((feed, i) => ({ kind: 'track', name: String(i), ...feed })),
    outputs: [['master', 'Master']],
  });
  return parts;
}

// One part in a core of its own. Its sound starts `delay` frames late, like what feeds it.
export class Part {
  constructor(bytes, song, inputs, outputs, delay, lanes = null) {
    this.core = new Core(bytes);
    const layout = this.core.load(song);
    this.delay = delay;
    this.latency = delay + (outputs[0][0] === 'master' ? layout.latency : layout.stem_latency);
    this.needs = this.core.w.paw_needs_measuring() !== 0;
    this.in = inputs.map(([kind, name]) => layout.inputs.findIndex((i) => i.kind === kind && i.name === name));
    this.out = outputs.map(([kind, name]) => layout.outputs.findIndex((o) => o.kind === kind && o.name === name));
    if (lanes) this.core.loadLanes(lanes);
  }

  // The next run starts at frame `from` of the delayed song.
  seek(from) {
    this.core.w.paw_seek(from - this.delay);
  }

  // pieces holds [left, right] per input, `frames` long or shorter (silence past the end); null is silence.
  // When `wantOut` is false, outputs are neither allocated nor copied back.
  run(pieces, frames, wantOut = true) {
    const w = this.core.w;
    const out = wantOut ? this.out.map(() => [new Float32Array(frames), new Float32Array(frames)]) : null;
    let buffer = null;
    let views = [];
    let sinks = [];
    for (let done = 0; done < frames; done += BLOCK) {
      if (w.memory.buffer !== buffer) {
        buffer = w.memory.buffer;
        views = this.in.map((i) => (i < 0 ? null : this.core.view(w.paw_input(i))));
        sinks = wantOut ? this.out.map((o) => this.core.view(w.paw_output(o))) : [];
      }
      for (let i = 0; i < views.length; i += 1) {
        const view = views[i];
        if (!view) continue;
        const piece = pieces[i];
        const ldst = view[0];
        const rdst = view[1];
        if (!piece) {
          ldst.fill(0);
          rdst.fill(0);
        } else {
          const lsrc = piece[0];
          const rsrc = piece[1];
          const avail = Math.min(BLOCK, lsrc.length - done);
          if (avail === BLOCK) {
            for (let k = 0; k < BLOCK; k += 1) {
              ldst[k] = lsrc[done + k];
              rdst[k] = rsrc[done + k];
            }
          } else {
            ldst.fill(0);
            rdst.fill(0);
            for (let k = 0; k < avail; k += 1) {
              ldst[k] = lsrc[done + k];
              rdst[k] = rsrc[done + k];
            }
          }
        }
      }
      w.paw_run();
      if (wantOut) {
        if (w.memory.buffer !== buffer) {
          buffer = w.memory.buffer;
          views = this.in.map((i) => (i < 0 ? null : this.core.view(w.paw_input(i))));
          sinks = this.out.map((o) => this.core.view(w.paw_output(o)));
        }
        for (let o = 0; o < sinks.length; o += 1) {
          out[o][0].set(sinks[o][0], done);
          out[o][1].set(sinks[o][1], done);
        }
      }
    }
    return out;
  }

  // True when the part wants to be heard once more.
  solve() {
    return this.core.w.paw_solve() !== 0;
  }

  lanes() {
    return this.core.lanes();
  }
}

// Holds a stream back by `frames`.
class Line {
  constructor(frames) {
    this.held = [new Float32Array(frames), new Float32Array(frames)];
  }

  run([left, right]) {
    const late = this.held[0].length;
    if (!late) return [left, right];
    return [left, right].map((piece, c) => {
      const all = new Float32Array(late + piece.length);
      all.set(this.held[c]);
      all.set(piece, late);
      this.held[c] = all.slice(piece.length);
      return all.subarray(0, piece.length);
    });
  }
}

// Measures the parts of a song over the frames from..to (the whole song by default).
// load(spec, delay, lanes) makes a part where it is to run: { latency, needs, seek, run, solve, lanes, free },
// all of which may answer later. read(frame, frames, names) gives the requested stems by name. known(key) gives
// the values kept for a part, keep(key, lanes) keeps them. schedule(running, made) may place unstarted or
// finished parts across workers before a sweep. Returns { lanes, peaks, hop, total }, or null when the parts
// do not add up to the whole song.
export async function measureParts({ parts, layout, order, total, from = 0, to = total, stemKeys, load, read, known = () => null, keep = () => {}, schedule = null }) {
  const made = [];
  try {
    for (const spec of parts) {
      const feeding = spec.inputs.filter((i) => i.part !== undefined).map((i) => made[i.part]);
      const delay = spec.kind === 'master' ? layout.stem_latency : Math.max(0, ...feeding.map((f) => f.handle.latency));
      const key = JSON.stringify([spec.kind, spec.song, delay, total, spec.inputs.map((i) => (i.part === undefined ? stemKeys(i.stem) : made[i.part].key))]);
      const kept = known(key, spec);
      const handle = await load(spec, delay, kept);
      // The sources of a part must all be heard when it is: what comes later than the part allows cannot be.
      if (spec.inputs.some((i) => (i.part === undefined ? 0 : made[i.part].handle.latency) > delay)) return null;
      made.push({ spec, handle, key, delay, measuring: !kept && handle.needs, lanes: kept, passRan: false, ms: 0 });
      // As the export: tracks that send and hear each other late are only right in one piece.
      if (spec.sends && handle.latency) return null;
    }
    if (made[made.length - 1].handle.latency !== layout.latency) return null;
    while (made.some((p) => p.measuring)) {
      const ready = (p) => p.spec.inputs.every((i) => i.part === undefined || !made[i.part].measuring);
      const now = new Set(made.filter((p) => p.measuring && ready(p)));
      // Whatever feeds one of them is heard along with it.
      for (let k = made.length - 1; k >= 0; k -= 1) if (now.has(made[k])) for (const i of made[k].spec.inputs) if (i.part !== undefined) now.add(made[i.part]);
      // made is in an order where what feeds a part comes before it.
      const running = made.filter((p) => now.has(p));
      const consumed = new Set();
      const partRefs = new Map();
      const stemSet = new Set();
      for (const p of running) {
        for (const i of p.spec.inputs) {
          if (i.part === undefined) stemSet.add(i.stem);
          else {
            consumed.add(made[i.part]);
            const outKey = i.part + ':' + i.output;
            partRefs.set(outKey, (partRefs.get(outKey) || 0) + 1);
          }
        }
      }
      const needStems = [...stemSet];
      if (schedule) await schedule(running, made);
      for (const p of running) {
        await p.handle.seek(from);
        p.lines = p.spec.inputs.map((i) => new Line(p.handle.delay - (i.part === undefined ? 0 : made[i.part].handle.latency)));
        p.done = Promise.resolve();
      }
      // Parts run side by side, and the next chunks start before the master has heard this one.
      // Prefetch one chunk of needed stems ahead while workers chew on the chunks in flight.
      const sent = [];
      let pending = from < to ? read(from, Math.min(CHUNK, to - from), needStems) : null;
      if (pending) pending.catch(() => {});
      for (let frame = from; frame < to; frame += CHUNK) {
        const frames = Math.min(CHUNK, to - frame);
        const stems = await pending;
        const nextFrame = frame + CHUNK;
        pending = nextFrame < to ? read(nextFrame, Math.min(CHUNK, to - nextFrame), needStems) : null;
        if (pending) pending.catch(() => {});
        const stemBuffers = new Map();
        for (const p of running) {
          for (const i of p.spec.inputs) {
            if (i.part !== undefined) continue;
            const source = stems[i.stem];
            if (!source) continue;
            const b0 = source[0].buffer;
            const b1 = source[1].buffer;
            stemBuffers.set(b0, (stemBuffers.get(b0) || 0) + 1);
            if (b1 !== b0) stemBuffers.set(b1, (stemBuffers.get(b1) || 0) + 1);
          }
        }
        for (const p of running) {
          const feeding = p.spec.inputs.map((i) => (i.part === undefined ? null : made[i.part].done));
          const wantOut = consumed.has(p);
          p.done = Promise.all([p.done, ...feeding]).then(([, ...heard]) => {
            const transfer = [];
            const seen = new Set();
            const take = (buf) => {
              if (!seen.has(buf)) {
                seen.add(buf);
                transfer.push(buf);
              }
            };
            const pieces = p.spec.inputs.map((i, k) => {
              const source = i.part === undefined ? stems[i.stem] : heard[k][i.output];
              const padded = source ? pad(source, frames) : [new Float32Array(frames), new Float32Array(frames)];
              const piece = p.lines[k].run(padded);
              for (let c = 0; c < 2; c += 1) {
                const buf = piece[c].buffer;
                const fresh = !source || (buf !== source[0].buffer && buf !== source[1].buffer);
                const unique = i.part === undefined ? stemBuffers.get(buf) === 1 : partRefs.get(i.part + ':' + i.output) === 1;
                if (fresh || unique) take(buf);
              }
              return piece;
            });
            return p.handle.run(pieces, frames, wantOut, transfer);
          });
          p.done.catch(() => {});
        }
        sent.push(Promise.all(running.map((p) => p.done)));
        sent[sent.length - 1].catch(() => {});
        if (sent.length >= AHEAD) await sent.shift();
      }
      await Promise.all(sent);
      for (const p of running) {
        if (p.handle.lastMs) p.ms = p.handle.lastMs;
        if (!p.measuring) continue;
        p.heard = true;
        p.passRan = true;
        if (!(await p.handle.solve())) {
          p.measuring = false;
          p.lanes = await p.handle.lanes();
          keep(p.key, p.lanes);
        }
      }
    }
    const found = new Map();
    for (const p of made) for (const lane of (p.lanes && p.lanes.lanes) || []) found.set(lane.name + '#' + lane.lane, lane);
    if (order.some((name) => !found.has(name))) return null;
    const master = made[made.length - 1].lanes;
    // Which values come from a measurement over from..to and not from one kept of the whole song.
    const measured = new Set(made.filter((p) => p.heard).flatMap((p) => ((p.lanes && p.lanes.lanes) || []).map((l) => l.name + '#' + l.lane)));
    return { hop: HOP, lanes: order.map((name) => found.get(name)), peaks: (master && master.peaks) || [], measured };
  } finally {
    await Promise.all(made.map((p) => p.handle.free()));
  }
}

// The values to play while the whole song is still being measured, for the tools a stretch around `at` was
// measured for: its own values where they are good, and what was measured before (or the stretch's edge)
// everywhere else.
export function splice(found, base, from, to, at, total) {
  const first = Math.floor(Math.max(from, at - LEAD) / HOP);
  const before = new Map(((base && base.lanes) || []).map((l) => [l.name + '#' + l.lane, l]));
  const lanes = found.lanes.filter((lane) => found.measured.has(lane.name + '#' + lane.lane)).map((lane) => {
    const key = lane.name + '#' + lane.lane;
    // The end of a stretch has not heard what follows it, unless the song ends there.
    const last = Math.min(lane.corr.length, to >= total ? lane.corr.length : Math.floor((to - TRAIL) / HOP));
    if (last <= first) return before.get(key) || lane;
    const old = before.get(key);
    const length = Math.max(old ? old.corr.length : Math.ceil(total / HOP), last);
    const fill = (name) => {
      const out = old ? Array.from(old[name]) : [];
      while (out.length < length) out.push(out.length < first ? lane[name][first] : old ? out[out.length - 1] : lane[name][last - 1]);
      for (let h = first; h < last; h += 1) out[h] = lane[name][h];
      return out;
    };
    const inside = (p) => p >= first * HOP && p < last * HOP;
    // Every list of positions a lane holds, taken from the stretch inside it and from before outside it.
    const positions = Object.fromEntries(Object.keys(lane).filter((k) => k.endsWith('jumps')).map((k) => [k, [...((old && old[k]) || []).filter((p) => !inside(p)), ...lane[k].filter(inside)].sort((a, b) => a - b)]));
    return { ...lane, ...positions, corr: fill('corr'), input: fill('input') };
  });
  return { hop: found.hop, lanes, peaks: [] };
}

function pad(piece, frames) {
  if (piece[0].length >= frames) return piece;
  return piece.map((channel) => {
    const full = new Float32Array(frames);
    full.set(channel);
    return full;
  });
}
