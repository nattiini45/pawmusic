// Runs engine/paw-core.wasm on the audio thread. Each track's voices feed one
// input; the output of the same number is that track after its built-in tools,
// delayed like every other track. Inputs after the tracks take the printed sound
// of returns with plug-in effects, and the last output is the core's master. The
// song position of each block comes from the transport, so automation and stored
// automatic values match the export.
import { Core, BLOCK } from './core-host.js';
import { Feed } from './lanes/feed.js';

export const CORE_PROCESSOR = 'pawmusic-core';

// Blocks between meter messages, about 30 per second at 48 kHz.
const METER_BLOCKS = 12;
// Blocks between reports of the playhead to the lane workers.
const AT_BLOCKS = 8;
// The most blocks run in one quantum before a jump plays.
const WARM_BLOCKS = 8;

const Base = globalThis.AudioWorkletProcessor || class {};

export class CoreProcessor extends Base {
  constructor(options) {
    super();
    const { bytes, ids, returns } = options.processorOptions;
    this.ids = ids;
    this.returns = returns || [];
    this.core = null;
    this.failure = '';
    this.layout = null;
    this.buffer = null;
    this.inViews = [];
    this.outViews = [];
    this.meterView = null;
    this.silence = new Float32Array(BLOCK);
    this.transport = null;
    this.next = null;
    this.expected = 0;
    // The frame of the block being processed, counted so a late report cannot move it.
    this.frame = null;
    // Blocks still processed after a stop, so delayed sound and tails come out.
    this.tail = 0;
    this.meters = false;
    this.sinceMeter = 0;
    this.seenErrors = 0;
    // Tracks whose tools workers run ahead: their finished sound comes from the feed.
    this.feed = new Feed();
    this.held = new Set();
    this.lanes = [];
    this.lanePorts = [];
    this.sinceAt = 0;
    this.saidMissed = 0;
    try {
      this.core = new Core(bytes);
    } catch (error) {
      this.failure = error.message;
    }
    if (this.port) this.port.onmessage = (event) => this.receive(event.data);
  }

  receive(message) {
    try {
      if (!this.core) throw new Error(this.failure);
      if (message.type === 'load') {
        this.layout = this.core.load(message.song, message.sounds);
        this.seenErrors = 0;
        this.bind();
        this.holding();
        this.port.postMessage({ type: 'loaded', id: message.id, layout: this.layout, needs: this.core.w.paw_needs_measuring() !== 0 });
      } else if (message.type === 'lanes-port') {
        const port = message.port;
        // Buffers go back to the worker that sent them, to be written again.
        const lane = { port, returned: [] };
        port.onmessage = ({ data }) => {
          this.feed.take(data);
          if (data.data) lane.returned.push(data.data.buffer);
          else if (this.layout) this.placeMeters();
        };
        this.lanePorts.push(lane);
      } else if (message.type === 'hold') {
        this.held = new Set(message.names);
        // Rings are made here, long before their sound arrives.
        for (const name of message.names) this.feed.ring(name);
        if (this.layout) this.holding();
      } else if (message.type === 'transport') {
        this.next = message;
        this.warming = null;
      } else if (message.type === 'stop') {
        if (this.layout) this.core.w.paw_listen(0, -1, 0);
        this.next = null;
        this.transport = null;
        this.tail = this.layout ? Math.ceil(this.layout.latency / BLOCK) + 1 : 0;
      } else if (message.type === 'set') {
        this.core.set(message.node, message.name, message.value);
      } else if (message.type === 'listen') {
        const input = this.layout ? this.layout.inputs.findIndex((i) => i.kind === 'track' && i.name === message.track) : -1;
        if (input >= 0) this.core.w.paw_listen(input, message.node ?? -1, message.on ? 1 : 0);
      } else if (message.type === 'fader') {
        const input = this.layout ? this.layout.inputs.findIndex((i) => i.kind === 'track' && i.name === message.track) : -1;
        if (input >= 0) this.core.w.paw_fader(input, message.gain_db, message.pan, message.on ? 1 : 0, message.read);
      } else if (message.type === 'lanes') {
        this.core.loadLanes(message.lanes);
        this.port.postMessage({ type: 'measured', id: message.id });
      } else if (message.type === 'meters') {
        this.meters = Boolean(message.on);
      }
    } catch (error) {
      this.port.postMessage({ type: 'failed', id: message.id, reason: error.message });
    }
  }

  // Lists the tracks that take finished sound from workers. A track goes over to it in the first
  // block for which that sound has arrived; until then, and when it is taken back, its tools run here.
  holding() {
    this.lanes = [];
    for (const held of this.feed.tools.values()) held.places = null;
    this.placeMeters();
    const w = this.core.w;
    if (!w.paw_hold) return;
    this.layout.inputs.forEach((input, at) => {
      if (input.kind !== 'track') return;
      if (this.held.has(input.name)) this.lanes.push({ name: input.name, index: this.ids.indexOf(input.name), at, delay: w.paw_tap_delay(at), taken: false });
      else w.paw_hold(at, 0);
    });
  }

  // Runs the held tracks' tools here again.
  takeBack() {
    for (let k = 0; k < this.lanes.length; k += 1) {
      this.lanes[k].taken = false;
      this.core.w.paw_hold(this.lanes[k].at, 0);
    }
  }

  // The frame of a worker's sound that belongs at frame u here: its chain can lag less or more
  // than this one, which keeps the delay of a tool taken out while it played.
  source(lane, u) {
    return u - (lane.delay - this.feed.delay(lane.name, u));
  }

  // Writes the finished sound of the held tracks over what their inputs were given.
  fill(now) {
    const t = this.transport;
    if (!t || !this.lanes.length) return;
    const u = t.offset + (now - t.at);
    let late = false;
    for (let k = 0; k < this.lanes.length; k += 1) {
      const lane = this.lanes[k];
      const view = this.inViews[lane.index];
      if (!view) continue;
      const from = this.source(lane, u);
      if (!lane.taken) {
        if (!this.feed.has(lane.name, t.gen, from, BLOCK)) continue;
        this.core.w.paw_hold(lane.at, 1);
        lane.taken = true;
      }
      if (!this.feed.read(lane.name, t.gen, from, view)) late = true;
    }
    if (late) this.feed.missed += 1;
    this.sinceAt += 1;
    if (this.sinceAt >= AT_BLOCKS) {
      this.sinceAt = 0;
      for (let i = 0; i < this.lanePorts.length; i += 1) {
        const lane = this.lanePorts[i];
        lane.port.postMessage({ type: 'at', gen: t.gen, u, returned: lane.returned }, lane.returned);
        lane.returned = [];
      }
      if (this.feed.missed !== this.saidMissed) {
        this.port.postMessage({ type: 'late', blocks: this.feed.missed - this.saidMissed });
        this.saidMissed = this.feed.missed;
      }
    }
  }

  // Core memory places of the node's inputs and outputs, by track name.
  bind() {
    const w = this.core.w;
    this.buffer = w.memory.buffer;
    const { inputs, outputs, meter_count: count } = this.layout;
    const input = (kind, name) => {
      const at = inputs.findIndex((i) => i.kind === kind && i.name === name);
      return at < 0 ? null : this.core.view(w.paw_input(at));
    };
    const output = (kind, name) => {
      const at = outputs.findIndex((o) => o.kind === kind && (name === undefined || o.name === name));
      return at < 0 ? null : this.core.view(w.paw_output(at));
    };
    this.inViews = [...this.ids.map((id) => input('track', id)), ...this.returns.map((name) => input('return', name))];
    this.outViews = [...this.ids.map((id) => output('post', id)), output('master')];
    this.meterView = new Float32Array(w.memory.buffer, w.paw_meters(), count);
  }

  // Sets the core's song position for the block that starts at context frame now.
  place(now) {
    const w = this.core.w;
    const next = this.next;
    if (next && now + BLOCK > next.at) {
      this.transport = next;
      this.next = null;
      this.expected = next.offset + (now - next.at);
      // After a run up to here what was heard stays; a jump would forget it.
      if (this.warming?.started) w.paw_jump(this.expected);
      else {
        this.takeBack();
        w.paw_seek(this.expected);
      }
      this.warming = null;
      // With the loop known, the core wraps each part when its delayed sound gets there.
      w.paw_loop?.(next.loop?.[0] ?? 0, next.loop?.[1] ?? 0);
    }
    const t = this.transport;
    if (!t) {
      if (this.tail <= 0) return false;
      this.tail -= 1;
      return true;
    }
    let position = t.offset + (now - t.at);
    const loop = t.loop;
    if (loop && loop[1] > loop[0] && position >= loop[1]) position = loop[0] + ((position - loop[0]) % (loop[1] - loop[0]));
    // A loop that wraps moves the position and keeps what the tools have heard.
    if (position !== this.expected) w.paw_jump(position);
    this.expected = position + BLOCK;
    return true;
  }

  // Before a jump plays, the core runs the frames before it on the held tracks' sound, a few
  // blocks at a time, so that returns and master start as they would have been.
  warm(now) {
    const next = this.next;
    if (!next || !next.warm || !this.lanes.length || this.tail > 0) return;
    const w = this.core.w;
    if (!this.warming) this.warming = { u: next.offset - next.warm, started: false };
    const state = this.warming;
    const left = Math.ceil((next.offset - state.u) / BLOCK);
    if (left <= 0) return;
    const quanta = Math.max(1, Math.floor((next.at - now) / BLOCK));
    for (let n = Math.min(WARM_BLOCKS, Math.ceil(left / quanta)); n > 0; n -= 1) {
      for (let k = 0; k < this.lanes.length; k += 1) if (!this.feed.has(this.lanes[k].name, next.gen, this.source(this.lanes[k], state.u), BLOCK)) return;
      if (!state.started) {
        for (let k = 0; k < this.lanes.length; k += 1) {
          w.paw_hold(this.lanes[k].at, 1);
          this.lanes[k].taken = true;
        }
        w.paw_seek(state.u);
        // The frames before the jump play straight on, whatever loop was playing.
        w.paw_loop?.(0, 0);
        state.started = true;
      }
      if (w.memory.buffer !== this.buffer) this.bind();
      for (let i = 0; i < this.inViews.length; i += 1) {
        const view = this.inViews[i];
        if (!view) continue;
        view[0].set(this.silence);
        view[1].set(this.silence);
      }
      for (let k = 0; k < this.lanes.length; k += 1) this.feed.read(this.lanes[k].name, next.gen, this.source(this.lanes[k], state.u), this.inViews[this.lanes[k].index]);
      w.paw_run();
      state.u += BLOCK;
      if (state.u >= next.offset) return;
    }
  }

  // Where each meter value of a held track's tools goes in the core's, worked out as the song or
  // the worker's list arrives so that nothing is looked up while sound plays.
  placeMeters() {
    let tools = null;
    for (const held of this.feed.tools.values()) {
      if (held.places) continue;
      tools = tools || new Map(this.layout.tools.map((tool) => [tool.name, tool.meter_at]));
      const out = [];
      for (const [name, length] of held.tools) {
        for (let i = 0; i < length; i += 1) out.push(tools.has(name) ? tools.get(name) + i : -1);
      }
      held.places = Int32Array.from(out);
    }
  }

  // Every call is the next block, and Chrome can report a block's frame late but
  // not early. A later frame than counted means audio time really moved on.
  clock() {
    const reported = globalThis.currentFrame;
    this.frame = this.frame === null || reported > this.frame + BLOCK ? reported : this.frame + BLOCK;
    return this.frame;
  }

  process(inputs, outputs) {
    const now = this.clock();
    if (!this.layout) return true;
    const w = this.core.w;
    if (!this.place(now)) {
      this.warm(now);
      return true;
    }
    if (w.memory.buffer !== this.buffer) this.bind();
    for (let i = 0; i < this.inViews.length; i += 1) {
      const view = this.inViews[i];
      if (!view) continue;
      const source = inputs[i];
      view[0].set((source && source[0]) || this.silence);
      view[1].set((source && (source[1] || source[0])) || this.silence);
    }
    this.fill(now);
    w.paw_run();
    // The tails have played out, so the next load has no sound to keep whole.
    if (!this.transport && this.tail <= 0) w.paw_rest();
    if (w.memory.buffer !== this.buffer) this.bind();
    for (let i = 0; i < this.outViews.length; i += 1) {
      const view = this.outViews[i];
      const out = outputs[i];
      if (!view || !out || !out[0]) continue;
      out[0].set(view[0]);
      if (out[1]) out[1].set(view[1]);
    }
    if (w.paw_error_count() !== this.seenErrors) {
      this.seenErrors = w.paw_error_count();
      this.port.postMessage({ type: 'errors', errors: this.core.errors() });
    }
    if (this.meters && ++this.sinceMeter >= METER_BLOCKS) {
      this.sinceMeter = 0;
      const values = this.meterView.slice();
      const t = this.transport;
      for (let k = 0; t && k < this.lanes.length; k += 1) {
        const lane = this.lanes[k];
        const held = lane.taken && this.feed.tools.get(lane.name);
        if (!held || !held.places) continue;
        this.feed.meters(lane.name, t.offset + (now - t.at), held.places, values);
      }
      this.port.postMessage({ type: 'meters', values });
    }
    return true;
  }
}

if (typeof globalThis.registerProcessor === 'function') globalThis.registerProcessor(CORE_PROCESSOR, CoreProcessor);
