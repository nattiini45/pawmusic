// The automatic-level pass of the export, run beside Live: the whole song from
// its raw stems through a second core, then the stored values. Live replays them,
// so both use the same numbers, also after a jump.
import { Core, BLOCK } from './core-host.js';
import { Part, split, measureParts, splice } from './measure-parts.js';

// Frames of each stem asked for at a time.
export const PIECE = BLOCK * 750;

export class Measure {
  constructor(bytes, song, ids, length, returns = [], sounds = []) {
    this.core = new Core(bytes);
    const layout = this.core.load(song, sounds);
    // Nothing to measure when no tool keeps values.
    this.needed = this.core.w.paw_needs_measuring() !== 0;
    this.frame = 0;
    this.total = Math.ceil((length + Math.max(layout.latency, layout.stem_latency)) / BLOCK) * BLOCK;
    const input = (kind, name) => layout.inputs.findIndex((i) => i.kind === kind && i.name === name);
    this.at = [...ids.map((id) => input('track', id)), ...returns.map((name) => input('return', name))];
    this.core.w.paw_seek(0);
  }

  // Frames the next piece holds; 0 when the whole song has been heard.
  get wanted() {
    return Math.min(PIECE, this.total - this.frame);
  }

  // pieces holds [left, right] per track and printed return, from this.frame on; sound past their end is silence.
  run(pieces) {
    const w = this.core.w;
    const frames = this.wanted;
    let buffer = null;
    let views = [];
    for (let done = 0; done < frames; done += BLOCK) {
      if (w.memory.buffer !== buffer) {
        buffer = w.memory.buffer;
        views = this.at.map((at) => (at < 0 ? null : this.core.view(w.paw_input(at))));
      }
      views.forEach((view, i) => {
        if (!view) return;
        for (let c = 0; c < 2; c += 1) {
          const piece = pieces[i] && pieces[i][c].subarray(done, done + BLOCK);
          view[c].fill(0);
          if (piece) view[c].set(piece);
        }
      });
      w.paw_run();
      this.frame += BLOCK;
    }
  }

  // Stores the values of the pass. True when a tool wants the song heard once
  // more, which starts it again from the first frame.
  again() {
    if (!this.core.w.paw_solve()) return false;
    this.frame = 0;
    this.core.w.paw_seek(0);
    return true;
  }

  // The stored values.
  finish() {
    return this.core.lanes();
  }
}

// An early stretch around the playhead: this long before and after it, on a grid that is whole blocks and
// whole steps. A song shorter than twice the stretch is simply measured.
const EARLY_BEFORE = 8 * 48000;
const EARLY_AFTER = 8 * 48000;
const GRID = 19200;
// Parts whose values are kept, the least recently used dropped first.
const KEPT = 300;
const STALE = new Error('stale');

// Rough DSP cost and pass count for placing parts across workers before they have been timed.
function estimatePart(spec) {
  const chains = [
    ...Object.values(spec.song.tracks || {}).map((t) => t.fx || []),
    ...Object.values(spec.song.returns || {}).map((r) => r.chain || []),
    spec.song.master?.fx || [],
  ];
  let cost = spec.kind === 'master' ? 3.5 : 0.15;
  let passes = 1;
  for (const chain of chains) {
    for (const s of chain) {
      if (!s) continue;
      if (s.fx === 'paw:reverb') cost += 6;
      else if (s.fx === 'paw:multiband') {
        cost += 4;
        passes = Math.max(passes, 2);
      } else if (s.fx === 'paw:drive') cost += 1.9;
      else if (s.fx === 'paw:comp' || s.fx === 'paw:limit') {
        cost += 1.7;
        passes = Math.max(passes, 2);
      } else cost += 0.4;
      if (s.key) passes = Math.max(passes, 3);
    }
  }
  return { cost, passes };
}

// A part worker: runs the parts it was given, one request after the other.
function partHost(scope) {
  const parts = new Map();
  let module = null;
  scope.onmessage = ({ data }) => {
    const { op, req, id } = data;
    try {
      let value = null;
      let moved = [];
      let ms;
      if (op === 'bytes') module = new WebAssembly.Module(data.bytes);
      else if (op === 'load') {
        const part = new Part(module, data.song, data.inputs, data.outputs, data.delay, data.lanes);
        parts.set(id, part);
        value = { latency: part.latency, needs: part.needs };
      } else if (op === 'free') parts.delete(id);
      else if (op === 'run') {
        const t0 = performance.now();
        value = parts.get(id).run(data.pieces, data.frames, data.wantOut !== false);
        ms = performance.now() - t0;
        if (value) moved = value.flatMap((pair) => [pair[0].buffer, pair[1].buffer]);
      } else if (op === 'seek') parts.get(id).seek(data.from);
      else if (op === 'solve') value = parts.get(id).solve();
      else value = parts.get(id).lanes();
      scope.postMessage(ms === undefined ? { req, value } : { req, value, ms }, moved);
    } catch (error) {
      scope.postMessage({ req, failed: error.message });
    }
  };
}

// Where parts run: in workers of their own, side by side, or here when a worker cannot start one.
class Hosts {
  constructor(bytes) {
    this.bytes = bytes;
    this.module = new WebAssembly.Module(bytes);
    this.workers = null;
    this.waiting = new Map();
    this.next = 0;
  }

  start() {
    if (this.workers) return;
    const count = typeof Worker === 'function' ? Math.max(1, Math.min(8, (globalThis.navigator?.hardwareConcurrency || 2) - 2)) : 0;
    this.workers = Array.from({ length: count }, () => {
      const worker = new Worker('/core-measure.js', { type: 'module' });
      const host = { worker, load: 0 };
      worker.onmessage = ({ data }) => {
        const waiting = this.waiting.get(data.req);
        this.waiting.delete(data.req);
        if (!waiting) return;
        if (data.ms !== undefined && waiting.onMs) waiting.onMs(data.ms);
        if (data.failed) waiting.reject(new Error(data.failed));
        else waiting.resolve(data.value);
      };
      // A worker that stops answers nothing: what waits for it fails, and the next job starts new ones.
      worker.onerror = (event) => {
        event.preventDefault?.();
        for (const waiting of this.waiting.values()) waiting.reject(new Error(event.message || 'A measuring worker stopped.'));
        this.waiting.clear();
        for (const one of this.workers || []) one.worker.terminate();
        this.workers = null;
      };
      this.ask(host, { op: 'bytes', bytes: this.bytes }).catch(() => {});
      return host;
    });
  }

  ask(host, message, transfer = [], onMs = null) {
    const req = ++this.next;
    return new Promise((resolve, reject) => {
      this.waiting.set(req, { resolve, reject, onMs });
      host.worker.postMessage({ part: true, req, ...message }, transfer);
    });
  }

  async load(spec, delay, lanes, target = null) {
    this.start();
    const inputs = spec.inputs.map((i) => [i.kind, i.name]);
    if (!this.workers.length) {
      const part = new Part(this.module, spec.song, inputs, spec.outputs, delay, lanes);
      part.free = () => {};
      return part;
    }
    const est = estimatePart(spec);
    const host = target || this.workers.reduce((least, one) => (one.load < least.load ? one : least));
    host.load += est.cost;
    const id = ++this.next;
    const ask = (op, more, transfer, onMs) => this.ask(host, { op, id, ...more }, transfer, onMs);
    const { latency, needs } = await ask('load', { song: spec.song, inputs, outputs: spec.outputs, delay, lanes });
    const handle = {
      host, est, delay, latency, needs, lastMs: 0,
      seek: (from) => {
        handle.lastMs = 0;
        return ask('seek', { from });
      },
      run: (pieces, frames, wantOut = true, transfer = []) => ask('run', { pieces, frames, wantOut }, transfer, (ms) => { handle.lastMs += ms; }),
      solve: () => ask('solve'),
      lanes: () => ask('lanes'),
      free: () => {
        host.load -= est.cost;
        return ask('free').catch(() => {});
      },
    };
    return handle;
  }

  // Balances each sweep across workers using measured run times from earlier sweeps where available.
  // Parts that are midway through measuring stay on their current worker to keep their internal rank state.
  async schedule(running) {
    if (!this.workers?.length || this.workers.length < 2) return;
    const sweepLoad = new Map(this.workers.map((h) => [h, 0]));
    const passLoad = new Map(this.workers.map((h) => [h, 0]));
    const costOf = (p) => (p.ms > 0 ? p.ms : p.handle.est.cost * 1000);
    const pinned = running.filter((p) => p.passRan && p.measuring);
    const movable = running.filter((p) => !(p.passRan && p.measuring));
    for (const p of pinned) {
      const h = p.handle.host;
      sweepLoad.set(h, sweepLoad.get(h) + costOf(p));
      if (p.handle.est.passes > 1) passLoad.set(h, passLoad.get(h) + costOf(p));
    }
    movable.sort((a, b) => (b.passRan ? 0 : b.handle.est.passes) - (a.passRan ? 0 : a.handle.est.passes) || costOf(b) - costOf(a));
    await Promise.all(movable.map(async (p) => {
      const usePass = !p.passRan && p.handle.est.passes > 1;
      let target = this.workers[0];
      for (const h of this.workers) {
        if (usePass) {
          if (passLoad.get(h) < passLoad.get(target) || (passLoad.get(h) === passLoad.get(target) && sweepLoad.get(h) < sweepLoad.get(target))) target = h;
        } else if (sweepLoad.get(h) < sweepLoad.get(target)) target = h;
      }
      sweepLoad.set(target, sweepLoad.get(target) + costOf(p));
      if (usePass) passLoad.set(target, passLoad.get(target) + costOf(p));
      if (p.handle.host !== target) {
        const old = p.handle;
        p.handle = await this.load(p.spec, p.delay, p.lanes, target);
        await old.free();
      }
    }));
  }
}

// The measuring worker: one job at a time, a newer one takes over. It asks for the stems piece by piece.
function measuring(scope) {
  let hosts = null;
  let job = null;
  const cache = new Map();
  const known = (key) => {
    const lanes = cache.get(key);
    if (lanes) {
      cache.delete(key);
      cache.set(key, lanes);
    }
    return lanes || null;
  };
  const keep = (key, lanes) => {
    cache.set(key, lanes);
    if (cache.size > KEPT) cache.delete(cache.keys().next().value);
  };
  const post = (of, message) => {
    if (of === job) scope.postMessage({ ...message, job: of.number });
  };
  const ask = (of, frame, frames, ids) => new Promise((resolve, reject) => {
    if (of !== job) {
      reject(STALE);
      return;
    }
    const req = ++of.req;
    of.waiting = { req, resolve, reject };
    post(of, { type: 'need', req, frame, frames, ids });
  });
  const clearWaiting = (of) => {
    if (!of?.waiting) return;
    const waiting = of.waiting;
    of.waiting = null;
    waiting.reject(STALE);
  };
  const stop = () => {
    clearWaiting(job);
    job = null;
  };

  const whole = async (of, message) => {
    const measure = new Measure(hosts.module, message.song, message.ids, message.length, message.returns, message.sounds);
    if (!measure.needed) return null;
    const names = [...message.ids, ...message.returns.map((name) => 'return:' + name)];
    do {
      while (measure.wanted > 0) measure.run(await ask(of, measure.frame, measure.wanted, names));
    } while (measure.again());
    return measure.finish();
  };

  // The values of a part no pass is going to measure again: those in use.
  const held = (peek, spec) => {
    if (!peek.kept) return null;
    const names = spec.kind === 'master' ? ['master/'] : spec.kind === 'return' ? Object.keys(spec.song.returns).map((bus) => 'return:' + bus + '/') : spec.inputs.map((i) => 'track:' + i.name + '/');
    if (names.some((name) => !peek.kept.some((kept) => (name + '').startsWith(kept)))) return null;
    const lanes = peek.base.lanes.filter((lane) => names.some((name) => lane.name.startsWith(name)));
    return { hop: peek.base.hop, lanes, peaks: spec.kind === 'master' ? peek.base.peaks || [] : [] };
  };

  // The parts of one song over from..to, or over all of it; null when only the whole pass will do.
  const byParts = async (of, asked, message, peek) => {
    if (message.sounds && message.sounds.length) return null;
    const parts = split(asked.song, asked.ids, asked.returns);
    if (!parts) return null;
    const core = new Core(hosts.module);
    const layout = core.load(asked.song);
    if (!core.w.paw_needs_measuring()) return { lanes: null };
    const names = [...asked.ids, ...asked.returns.map((name) => 'return:' + name)];
    const total = Math.ceil((message.length + Math.max(layout.latency, layout.stem_latency)) / BLOCK) * BLOCK;
    let span = { from: 0, to: total };
    if (peek) {
      const before = peek.before ?? EARLY_BEFORE;
      const after = peek.after ?? EARLY_AFTER;
      if (total < 2 * (before + after)) return null;
      const at = Math.max(0, Math.min(total, peek.at));
      span = { from: Math.floor(Math.max(0, at - before) / GRID) * GRID, to: Math.min(total, Math.ceil((at + after) / GRID) * GRID) };
    }
    const found = await measureParts({
      parts,
      layout,
      order: core.lanes().lanes.map((l) => l.name + '#' + l.lane),
      total,
      ...span,
      stemKeys: (name) => message.stems?.[name] ?? 'silent',
      load: (spec, delay, lanes) => hosts.load(spec, delay, lanes),
      schedule: (running) => hosts.schedule(running),
      read: async (frame, frames, wanted = names) => {
        const pieces = await ask(of, frame, frames, wanted);
        return Object.fromEntries(wanted.map((name, i) => [name, pieces[i]]));
      },
      known: (key, spec) => known(key) || (peek ? held(peek, spec) : null),
      keep: peek ? () => {} : keep,
    });
    return found && { ...found, ...span, total };
  };

  // As byParts, and null also when it fails: the whole pass is there for that.
  const tryParts = async (...args) => {
    try {
      return await byParts(...args);
    } catch (error) {
      if (error === STALE) throw error;
      clearWaiting(args[0]);
      console.warn('Measuring by parts failed:', error.message);
      return null;
    }
  };

  const run = async (of, message) => {
    const peek = message.peek;
    if (peek) {
      const early = await tryParts(of, peek, message, peek);
      if (early && early.lanes && early.measured.size) {
        post(of, { type: 'part', lanes: splice(early, peek.base, early.from, early.to, peek.at, early.total) });
      }
    }
    const found = await tryParts(of, message, message);
    if (of !== job) return;
    if (!found) post(of, { type: 'done', lanes: await whole(of, message) });
    else post(of, { type: 'done', lanes: found.lanes && { hop: found.hop, lanes: found.lanes, peaks: found.peaks } });
  };

  scope.onmessage = ({ data }) => {
    if (data.type === 'warm') {
      try {
        const pass = new Measure(data.bytes, data.song, data.ids, PIECE, data.returns, data.sounds);
        const noise = Float32Array.from({ length: PIECE }, () => (Math.random() - 0.5) / 2);
        pass.run([...data.ids, ...data.returns].map(() => [noise, noise]));
        scope.postMessage({ type: 'done' });
      } catch (error) {
        scope.postMessage({ type: 'failed', reason: error.message });
      }
    } else if (data.type === 'start') {
      stop();
      const of = { number: data.job, req: 0, waiting: null };
      job = of;
      try {
        hosts ||= new Hosts(data.bytes);
      } catch (error) {
        post(of, { type: 'failed', reason: error.message });
        return;
      }
      run(of, data).catch((error) => {
        if (error !== STALE) post(of, { type: 'failed', reason: error.message });
      });
    } else if (data.type === 'piece') {
      if (job && data.job === job.number && job.waiting && data.req === job.waiting.req) {
        const waiting = job.waiting;
        job.waiting = null;
        waiting.resolve(data.pieces);
      }
    } else if (data.type === 'stop') stop();
  };
}

// As a module worker it is either, by what it is told first.
if (typeof globalThis.WorkerGlobalScope === 'function' && globalThis instanceof globalThis.WorkerGlobalScope) {
  globalThis.onmessage = (event) => {
    (event.data.part ? partHost : measuring)(globalThis);
    globalThis.onmessage(event);
  };
}
