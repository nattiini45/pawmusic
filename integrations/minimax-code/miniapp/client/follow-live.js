import { ABSwitch } from './ab-switch.js';
import { measuredInputs, measurement, pairedLevels } from './follow-core.js';
import { coreBytes } from './core-live.js';
import { latencyFrames } from './live-limiter.js';
import { readResponse } from './api.js';
import { loopBounds } from './state.js';
import { live } from './live.js';

const RATE = 48000;
const LEAD = RATE * 2;
const FIRST = 128 * 192;
const PIECE = 128 * 224;
const AHEAD = 3;

class Reader {
  constructor() {
    this.worker = new Worker('/follow-worker.js', { type: 'module' });
    this.worker.onmessage = ({ data }) => data.error ? this.reject(new Error(data.error)) : this.resolve(data);
    this.worker.onerror = (event) => this.reject(new Error(event.message || 'The comparison stopped.'));
  }

  ask(message) {
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
      this.worker.postMessage(message);
    });
  }

  stop() {
    this.worker.terminate();
    this.reject?.(new DOMException('Stopped', 'AbortError'));
  }
}

export class Comparison {
  constructor(query, at, through) {
    this.controller = new AbortController();
    this.url = '/api/follow/stem?id=' + encodeURIComponent(query.get('id')) + '&file=';
    this.sources = new Set();
    this.offset = at;
    this.query = '/api/follow/live?' + query;
    this.opened = this.open(through);
    this.cue(at);
  }

  cue(at) {
    if (this.primedAt === at) return;
    this.primedAt = at;
    this.primed = this.opened.then(() => this.primed && this.primedAt === at && this.prime(at));
    this.primed.catch(() => {});
  }

  async open(through) {
    const query = this.query + '&through=' + through;
    const response = fetch(query, { signal: this.controller.signal, priority: 'low' }).then(readResponse);
    const [pair, bytes] = await Promise.all([response, coreBytes()]);
    this.controller.signal.throwIfAborted();
    this.bytes = bytes;
    this.padding = [];
    this.describe(pair);
  }

  describe({ before, after, layouts }) {
    const bytes = this.bytes;
    this.layouts = layouts;
    this.through = before.through || after.through;
    this.total = Math.max(before.total || 0, after.total || 0);
    this.sides = [before, after].map(({ song, sounds, tracks }) => ({ type: 'open', bytes, url: this.url, layouts, data: { song, sounds, tracks } }));
    this.plans = this.sides.map(({ data }) => measurement(data));
    this.levels = [before, after].map((source, i) => measuredInputs(this.sides[i].data, this.plans[i], source.levels));
    if (!this.pair) this.pair = pairedLevels(...this.levels);
  }

  complete() {
    if (!this.completing && this.through) {
      this.completing = fetch(this.query, { signal: this.controller.signal, priority: 'low' }).then(readResponse).then((pair) => {
        this.describe(pair);
      });
    }
    return this.completing;
  }

  async prime(at) {
    this.readers?.forEach((r) => r.stop());
    const ticket = this.ticket = {};
    if (this.through && (at + 2) * RATE >= this.through) await this.complete();
    this.controller.signal.throwIfAborted();
    if (ticket !== this.ticket) throw new DOMException('Stopped', 'AbortError');
    const readers = this.readers = this.sides.map(() => new Reader());
    this.openSides = this.sides;
    const opened = await Promise.all(readers.map((r, i) => r.ask(this.sides[i])));
    this.length = Math.max(this.total, ...opened.map((s) => s.length));
    if (!this.length) throw new Error('Neither version has a track to hear.');
    const loop = loopBounds();
    const end = this.end = loop ? Math.min(this.length, Math.round(loop.end * RATE)) : this.length;
    this.back = loop && Math.round(loop.start * RATE) < end ? Math.round(loop.start * RATE) : null;
    const start = this.start = Math.round(at * RATE) >= end ? this.back ?? 0 : Math.round(at * RATE);
    this.next = start;
    this.used = this.pair;
    return this.piece(readers, FIRST, true);
  }

  async piece(readers, count, restart = false) {
    const at = this.next;
    const frames = Math.min(count, this.end - at);
    if (this.through && at + frames + RATE >= this.through) await this.complete();
    if (readers !== this.readers) throw new DOMException('Stopped', 'AbortError');
    const extend = this.openSides !== this.sides;
    this.openSides = this.sides;
    const begin = restart || at === this.back;
    const swap = restart || (begin && this.used !== this.pair);
    if (swap) this.used = this.pair;
    const audio = await Promise.all(readers.map(async (r, i) => {
      const message = { type: 'read', frames };
      if (extend) message.extend = { tracks: this.openSides[i].data.tracks, layouts: this.layouts };
      if (begin) Object.assign(message, { at, from: Math.max(0, at - LEAD) });
      if (swap) message.levels = this.used[i];
      const piece = await r.ask(message);
      this.padding[i] = piece.padding;
      return piece.audio;
    }));
    if (readers !== this.readers) throw new DOMException('Stopped', 'AbortError');
    this.next = at + frames === this.end ? this.back : at + frames;
    return audio;
  }

  async play(at, current) {
    if (this.ab) this.pause();
    await this.opened;
    if (!current()) return;
    const ctx = live.ctx;
    if (!(await live.monitoring)) throw new Error('Studio couldn’t start the volume protection for live playback.');
    if (!current()) return;
    const ready = this.primed && this.primedAt === at;
    const audio = await (ready ? this.primed : this.prime(at));
    this.primed = null;
    if (!current()) return;
    this.offset = this.start / RATE;
    this.ab = new ABSwitch(ctx, live.monitor, this.side);
    this.when = this.until = Math.ceil((ctx.currentTime + 0.05) * RATE);
    this.enqueue(audio);
    void this.pump(this.readers);
    if (!this.measuring) this.measuring = this.measure().catch((error) => {
      if (!this.controller.signal.aborted) console.warn('Keeping the live level estimates:', error.message);
    });
  }

  select(side) {
    this.side = side;
    this.ab?.select(side);
  }

  enqueue(audio) {
    const ctx = live.ctx;
    const sources = audio.map((channels) => {
      const source = ctx.createBufferSource();
      source.buffer = ctx.createBuffer(2, channels[0].length, RATE);
      channels.forEach((c, i) => source.buffer.copyToChannel(c, i));
      source.onended = () => {
        this.sources.delete(source);
        source.disconnect();
      };
      return source;
    });
    if (this.until < ctx.currentTime * RATE + 384) {
      const later = Math.ceil(ctx.currentTime * RATE) + 1920;
      this.when += later - this.until;
      this.until = later;
      live.dropouts++;
    }
    sources.forEach((source, i) => {
      this.sources.add(source);
      source.connect(i ? this.ab.after : this.ab.before);
      source.start(this.until / RATE);
    });
    this.until += audio[0][0].length;
  }

  async pump(readers) {
    try {
      while (readers === this.readers && this.next !== null) {
        const wait = this.until / RATE - live.ctx.currentTime - AHEAD;
        if (wait > 0) {
          this.timer = setTimeout(() => this.pump(readers), wait * 1000);
          return;
        }
        const audio = await this.piece(readers, PIECE);
        if (readers === this.readers) this.enqueue(audio);
      }
    } catch (error) {
      if (readers === this.readers) this.failed(error);
    }
  }

  async measure() {
    const signal = this.controller.signal;
    let lost = live.dropouts;
    const rest = async () => {
      while (lost !== live.dropouts || (this.ab && this.next !== null && this.until / RATE - live.ctx.currentTime < 1.25)) {
        const delay = lost !== live.dropouts ? 3000 : 250;
        lost = live.dropouts;
        await new Promise((resolve) => setTimeout(resolve, delay));
        signal.throwIfAborted();
      }
    };
    await rest();
    signal.throwIfAborted();
    await this.complete();
    signal.throwIfAborted();
    const shared = this.padding[0] === this.padding[1] && JSON.stringify(this.plans[0]) === JSON.stringify(this.plans[1]);
    for (let i = 0; i < 2; i++) {
      if (shared) this.levels[i] ??= this.levels[1 - i];
      if (this.levels[i] || !Object.keys(this.plans[i].tracks).length) continue;
      await rest();
      signal.throwIfAborted();
      const reader = this.meter = new Reader();
      try {
        await reader.ask({ ...this.sides[i], data: this.plans[i] });
        for (;;) {
          await rest();
          signal.throwIfAborted();
          const result = await reader.ask({ type: 'measure', padding: this.padding[i] });
          if (!result.done) continue;
          this.levels[i] = result.levels;
          break;
        }
      } finally {
        reader.stop();
        this.meter = null;
      }
    }
    this.pair = pairedLevels(...this.levels);
  }

  time() {
    if (!this.ab) return this.offset;
    const elapsed = Math.max(0, Math.round(live.ctx.currentTime * RATE) - this.when - latencyFrames(RATE));
    let position = this.start + elapsed;
    if (this.back !== null && position >= this.end) position = this.back + (position - this.end) % (this.end - this.back);
    return Math.min(this.end, position) / RATE;
  }

  get ended() {
    return this.back === null && this.time() >= this.end / RATE;
  }

  pause() {
    this.offset = this.time();
    clearTimeout(this.timer);
    this.readers?.forEach((r) => r.stop());
    this.readers = null;
    this.ticket = null;
    this.primed = null;
    this.ab?.disconnect();
    this.ab = null;
    for (const source of this.sources) {
      source.stop();
      source.disconnect();
    }
    this.sources.clear();
  }

  dispose() {
    this.controller.abort();
    this.pause();
    this.meter?.stop();
  }
}
