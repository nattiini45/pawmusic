// The page's side of the lanes: decides which tracks workers run ahead of the playhead, hands them
// the song, the stems and every change, and tells the audio thread which tracks to take from them.
// A track that cannot be run there stays on the audio thread, as before.
import { BLOCK } from '../core-host.js';
import { groupsOf, eligible, groupSong, spread as binsOf, preRollOf, busPreRoll, remembers } from './plan.js';

// Above this share of a block's time the tracks' tools are run by workers. They go back to the
// audio thread only below the lower one, so that an edit does not send them to and fro.
export const HIGH = 0.5;
export const LOW = 0.38;
// So many reports of missed blocks within so long use the workers whatever was measured.
const MISSES = 3;
const MISS_MS = 5000;

// Whether to use the workers, given what a block costs. Moving the tools back while sound plays
// would drop them, so that waits until nothing does.
export function choose(using, cost, playing, high = HIGH, low = LOW) {
  if (cost === null) return using;
  if (cost > high) return true;
  return using && (playing || cost >= low);
}

// The longest a Play waits for the first stretch of the lanes.
const PRIME_MS = 4000;
// A transport may start this far past the frame the lanes were started from.
const REACH = 9600;

// The audio thread's core does little once tracks are held, so there is a worker for every core.
export const workerCount = (cores) => Math.max(1, Math.min(6, cores || 2));

const sameLoop = (a, b) => (a && b ? a[0] === b[0] && a[1] === b[1] : !a && !b);

// Stereo copies of a stem held whole, for a worker.
function samples(buffer) {
  if (buffer.track) {
    const left = new Float32Array(buffer.length);
    const right = new Float32Array(buffer.length);
    for (let i = 0; i < buffer.length; i += 1) {
      left[i] = buffer.track[2 * i];
      right[i] = buffer.track[2 * i + 1];
    }
    return [left, right];
  }
  return [0, 1].map((c) => buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1)).slice());
}

export class Lanes {
  static create(core, wasm) {
    if (typeof Worker === 'undefined' || typeof MessageChannel === 'undefined' || globalThis.pawLanes === false) return null;
    if (!WebAssembly.Module.exports(new WebAssembly.Module(wasm)).some((item) => item.name === 'paw_hold')) return null;
    try {
      return new Lanes(core, wasm);
    } catch (error) {
      console.warn('Tracks cannot be run beside the audio thread:', error.message);
      return null;
    }
  }

  constructor(core, wasm) {
    this.core = core;
    this.active = true;
    this.owner = new Map();
    // The tracks of each group, which a worker runs together or not at all.
    this.groupOf = new Map();
    // Why a track is heard from the page's own voices for now, and the timers that will say so.
    this.off = new Map();
    this.pending = new Map();
    // Gives tracks that come back from the workers a voice of their own. It may answer with a
    // promise of when that voice sounds.
    this.restore = null;
    this.held = '';
    this.gen = 0;
    this.running = false;
    // True from a prime until a transport takes it: a stop between the two is not one for the workers.
    this.unused = false;
    // How long priming took last, for a start that has to aim ahead of something already sounding.
    this.primeSeconds = 0.2;
    this.from = 0;
    this.loop = null;
    // Frames the audio thread runs its returns and master over before a jump plays.
    this.warm = 0;
    this.primed = Promise.resolve();
    this.awaiting = new Set();
    // Called when the lanes give up, so that playing goes on without them.
    this.onFail = null;
    this.wasm = wasm;
    // Started when a song first has something for them.
    this.workers = [];
    // Whether the workers carry the tools. A song the audio thread has room for stays there, with
    // nothing between a change and the ear. window.pawLanes true uses them for every song.
    this.forced = globalThis.pawLanes === true;
    this.using = this.forced;
    this.high = HIGH;
    this.low = LOW;
    // What a block of the loaded song costs here, as a share of its time; null until measured.
    this.cost = null;
    this.spec = null;
    this.meter = null;
    this.asked = 0;
    this.weighed = null;
    this.stale = false;
    this.misses = [];
    // The automatic values measured so far, for workers that take a track on later.
    this.stored = new Map();
    this.hop = 0;
    // Gives the buffers Live holds, for workers taken into use while it plays.
    this.source = null;
  }

  spawn() {
    const count = workerCount(globalThis.navigator?.hardwareConcurrency);
    this.workers = Array.from({ length: count }, () => {
      const worker = new Worker('/lanes/worker.js', { type: 'module' });
      const channel = new MessageChannel();
      const lane = { worker, stems: new Map(), sounds: new Set(), tracks: 0 };
      worker.onmessage = ({ data }) => this.receive(lane, data);
      worker.onerror = (event) => this.fail(event.message || 'a track worker stopped');
      worker.postMessage({ type: 'init', bytes: this.wasm, port: channel.port1 }, [channel.port1]);
      this.core.node.port.postMessage({ type: 'lanes-port', port: channel.port2 }, [channel.port2]);
      return lane;
    });
  }

  receive(lane, message) {
    if (message.type === 'primed') {
      if (message.gen !== this.gen) return;
      this.awaiting.delete(lane);
      if (!this.awaiting.size) this.resolve?.();
    } else if (message.type === 'errors') {
      this.core.problem('A built-in tool produced a bad number and was bypassed: ' + message.errors.map((item) => item.name).join(', ') + '.');
    } else if (message.type === 'failed') {
      this.fail(message.reason);
    }
  }

  fail(reason) {
    if (!this.active) return;
    this.active = false;
    console.warn('The tracks run on the audio thread again:', reason);
    this.apply();
    this.resolve?.();
    for (const lane of this.workers) lane.worker.terminate();
    this.onFail?.();
  }

  // Takes the song as it is loaded. ids are the tracks with a stem. Resolves once it is measured.
  plan(song, ids, recordings = []) {
    if (!this.active) return Promise.resolve();
    this.spec = { song, ids, recordings };
    if (this.using) this.spread();
    return this.weigh();
  }

  // The groups of tracks a worker could run: a group without a built-in tool has nothing to run ahead.
  groups() {
    const { song, ids } = this.spec;
    const has = new Set(ids);
    // One that a worker already sounds stays there when its last tool goes, rather than drop out.
    const stays = (name) => preRollOf(song.tracks[name].fx) > 0 || (Boolean(this.core.started) && this.owner.has(name));
    return eligible(groupsOf(song), (name) => has.has(name))
      .filter((members) => members.some(stays) && !members.some((name) => remembers(song.tracks[name].fx)));
  }

  // Measures what a block of the song costs here, in a worker of its own.
  weigh() {
    this.weighed?.();
    if (!this.active || this.forced || !this.spec || !this.groups().length) return Promise.resolve();
    // While the workers carry the song and it plays, the measure waits: it would take their time.
    if (this.using && this.core.started) {
      this.stale = true;
      return Promise.resolve();
    }
    this.stale = false;
    if (!this.meter) {
      this.meter = new Worker('/lanes/worker.js', { type: 'module' });
      this.meter.onmessage = ({ data }) => this.measured(data);
      this.meter.onerror = () => this.measured({ id: this.asked, cost: null });
      this.meter.postMessage({ type: 'init', bytes: this.wasm });
    }
    this.asked += 1;
    const sounds = this.spec.recordings.map(([name, data]) => [name, data]);
    this.meter.postMessage({ type: 'cost', id: this.asked, song: this.spec.song, sounds });
    return new Promise((resolve) => {
      this.weighed = resolve;
    });
  }

  measured({ id, cost }) {
    if (id !== this.asked) return;
    this.cost = cost;
    this.decide();
    this.weighed?.();
  }

  // Takes the workers into use or out of it, by what was measured.
  decide() {
    if (!this.active || this.forced) return;
    const using = choose(this.using, this.cost, Boolean(this.core.started), this.high, this.low);
    if (using !== this.using) this.use(using);
  }

  // The audio thread missed blocks while it ran the tools itself.
  missed() {
    if (!this.active || this.using || !this.spec) return;
    const now = performance.now();
    this.misses = [...this.misses.filter((at) => now - at < MISS_MS), now];
    if (this.misses.length >= MISSES && (this.cost === null || this.cost >= this.low) && this.groups().length) this.use(true);
  }

  use(using) {
    this.using = using;
    if (!using) {
      this.owner.clear();
      this.apply();
      this.running = false;
      for (const lane of this.workers) lane.worker.postMessage({ type: 'stop' });
      return;
    }
    this.spread();
    if (this.core.started) this.follow();
  }

  // Starts the workers beside a transport that already plays: they aim at where it is, and each
  // track goes over to them as soon as their sound for it arrives.
  follow() {
    if (!this.owner.size) return;
    const { at, offset, loop } = this.core.started;
    const now = Math.round(this.core.context.currentTime * this.core.rate);
    this.running = true;
    this.unused = false;
    this.from = Math.floor((offset + Math.max(0, now - at)) / BLOCK) * BLOCK;
    this.loop = loop;
    for (const lane of this.workers) lane.worker.postMessage({ type: 'start', gen: this.gen, from: this.from, loop, warm: 0 });
  }

  // Splits the song among the workers.
  spread() {
    const { song, recordings } = this.spec;
    const groups = this.groups();
    // Without the whole mix in the core, returns and master are the page's own nodes.
    this.warm = this.core.whole ? Math.ceil((busPreRoll(song) * this.core.rate) / BLOCK) * BLOCK : 0;
    if (groups.length && !this.workers.length) this.spawn();
    const kept = (members) => this.workers.indexOf(this.owner.get(members[0]));
    const bins = this.workers.length ? binsOf(song, groups, this.workers.length, kept) : [];
    this.owner.clear();
    this.groupOf.clear();
    for (const members of groups) for (const name of members) this.groupOf.set(name, members);
    bins.forEach((bin, i) => {
      const lane = this.workers[i];
      const sounds = [];
      const message = bin.map((members) => {
        const part = groupSong(song, members);
        const named = new Set(members.flatMap((name) => (part.tracks[name].fx || []).map((stage) => stage && stage.file)));
        for (const [name, data, file] of recordings) {
          if (!named.has(name) || lane.sounds.has(name + '|' + file)) continue;
          lane.sounds.add(name + '|' + file);
          sounds.push([name, data]);
        }
        for (const name of members) this.owner.set(name, lane);
        const preRoll = Math.max(0, ...members.map((name) => preRollOf(song.tracks[name].fx)));
        return { key: members.join('\n'), song: part, text: JSON.stringify(part), preRoll };
      });
      lane.tracks = bin.reduce((n, members) => n + members.length, 0);
      lane.worker.postMessage({ type: 'song', groups: message, sounds });
      this.sendLevels(lane, [...this.stored.values()]);
    });
    // A track new to a worker needs its stem there before it is taken from the audio thread.
    for (const [id, buffer] of this.source?.() ?? []) this.stem(id, buffer);
    this.apply();
  }

  // Tells the audio thread which tracks to take from the workers. One that comes back is let go
  // only when the page's voice for it sounds.
  apply() {
    const names = [...this.owner.keys()].filter((name) => this.takes(name));
    const held = JSON.stringify(names);
    if (held === this.held) return;
    const gone = JSON.parse(this.held || '[]').filter((name) => !names.includes(name));
    this.held = held;
    const post = () => {
      if (this.held === held) this.core.node.port.postMessage({ type: 'hold', names });
    };
    const wait = gone.length ? this.restore?.(gone) : null;
    if (wait) wait.then(post, post);
    else post();
  }

  // Whether a worker's sound is what is heard of a track.
  takes(id) {
    return this.active && this.owner.has(id) && !(this.groupOf.get(id) ?? [id]).some((name) => this.off.get(name)?.size);
  }

  get working() {
    return this.active && this.owner.size > 0;
  }

  // A track that has to be heard from the page's own voices while 'reason' holds ('on' false: no
  // longer), from 'seconds' from now on. Voices made meanwhile already go by it.
  release(id, reason, on = true, seconds = 0) {
    const reasons = this.off.get(id) ?? new Set();
    if (on === reasons.has(reason)) return;
    if (on) reasons.add(reason);
    else reasons.delete(reason);
    this.off.set(id, reasons);
    const key = id + '\n' + reason;
    clearTimeout(this.pending.get(key));
    if (seconds > 0) this.pending.set(key, setTimeout(() => this.apply(), seconds * 1000));
    else this.apply();
  }

  listening(track, on) {
    this.release(track, 'listen', on);
  }

  // What stands for the page's source of a track a worker runs: it makes no sound.
  voice(buffer) {
    const source = {
      buffer,
      onended: null,
      stop: (when) => {
        const wait = when === undefined ? 0 : Math.max(0, when - this.core.context.currentTime);
        if (when !== undefined) setTimeout(() => source.onended?.(), wait * 1000 + 20);
      },
      disconnect: () => {},
    };
    return source;
  }

  // The buffer Live holds for a track, handed to its worker once.
  stem(id, buffer) {
    const lane = this.owner.get(id);
    if (!this.active || !lane || lane.stems.get(id) === buffer) return;
    lane.stems.set(id, buffer);
    if (buffer.stream && !buffer.track) {
      lane.worker.postMessage({ type: 'stem', name: id, source: { pieces: { url: buffer.url, name: buffer.name, data: buffer.data, frames: buffer.length, rate: buffer.sampleRate } } });
      return;
    }
    const pair = samples(buffer);
    lane.worker.postMessage({ type: 'stem', name: id, source: { samples: pair } }, pair.map((channel) => channel.buffer));
  }

  // Starts the workers at song frame 'offset'. Resolves when their first stretch is on the audio thread.
  prime(offset, loop) {
    if (!this.active || !this.owner.size) return Promise.resolve();
    this.gen += 1;
    this.running = true;
    this.unused = true;
    const asked = performance.now();
    this.from = Math.floor(offset / BLOCK) * BLOCK;
    this.loop = loop;
    this.awaiting = new Set(this.workers.filter((lane) => lane.tracks));
    this.resolve?.();
    this.primed = new Promise((resolve) => {
      this.resolve = resolve;
      setTimeout(resolve, PRIME_MS);
    });
    const gen = this.gen;
    this.primed.then(() => {
      if (gen === this.gen) this.primeSeconds = (performance.now() - asked) / 1000 + 0.05;
    });
    for (const lane of this.workers) lane.worker.postMessage({ type: 'start', gen: this.gen, from: this.from, loop, warm: this.warm });
    return this.primed;
  }

  // The run a transport at song frame 'offset' plays: its number, and the frames to run before it.
  transport(offset, loop) {
    if (!this.running || offset < this.from || offset > this.from + REACH || !sameLoop(loop, this.loop)) this.prime(offset, loop);
    this.unused = false;
    return { gen: this.gen, warm: Math.min(this.warm, this.from) };
  }

  stop() {
    if (this.stale) this.weigh();
    if (this.unused) return;
    this.running = false;
    for (const lane of this.workers) lane.worker.postMessage({ type: 'stop' });
  }

  set(track, tool, name, value) {
    this.owner.get(track)?.worker.postMessage({ type: 'set', track, tool, name, value });
  }

  fader(track, gain_db, pan, on, read) {
    this.owner.get(track)?.worker.postMessage({ type: 'fader', track, gain_db, pan, on, read });
  }

  levels(values) {
    if (!this.active) return;
    this.hop = values.hop;
    for (const item of values.lanes) this.stored.set(item.name + '#' + item.lane, item);
    for (const lane of this.workers) this.sendLevels(lane, values.lanes);
  }

  // Each worker gets the values of the tools on its own tracks.
  sendLevels(lane, items) {
    const own = items.filter((item) => item.name.startsWith('track:') && this.owner.get(item.name.slice(6, item.name.lastIndexOf('/'))) === lane);
    if (own.length) lane.worker.postMessage({ type: 'levels', values: { hop: this.hop, lanes: own } });
  }

  destroy() {
    this.active = false;
    this.resolve?.();
    this.weighed?.();
    this.meter?.terminate();
    for (const lane of this.workers) lane.worker.terminate();
  }
}
