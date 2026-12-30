// The audio thread's side of the lanes: a ring of finished sound per held track, written by the
// workers' messages and read a block at a time. Nothing is allocated while a block is read.

// Frames each ring holds; more than the workers run ahead.
export const RING = 1 << 17;
const MASK = RING - 1;
// Meter readings kept per track, one for each chunk: as many chunks as a ring holds.
const SLOTS = 128;

export class Feed {
  constructor() {
    this.rings = new Map();
    // Per track: its tools that have meters, and their readings by song position.
    this.tools = new Map();
    // Blocks in which a track's sound was due and had not arrived.
    this.missed = 0;
  }

  ring(name) {
    let ring = this.rings.get(name);
    if (!ring) {
      ring = { left: new Float32Array(RING), right: new Float32Array(RING), gen: 0, from: 0, to: 0, next: 0, delays: new Int32Array(SLOTS), frames: 0 };
      this.rings.set(name, ring);
    }
    return ring;
  }

  // What a worker sent: the meters its tracks' tools have and the delay of its chains, or a chunk: names, then [left, right] of
  // each over 'frames' from unwrapped frame u, and each track's meter readings after it.
  take(message) {
    if (message.type === 'meter-names') {
      for (const [name, tools, delay] of message.tracks) {
        this.ring(name).next = delay;
        const count = tools.reduce((sum, tool) => sum + tool[1], 0);
        this.tools.set(name, { tools, count, frames: 0, values: new Float32Array(SLOTS * count), places: null });
      }
      return;
    }
    const { gen, u, frames, names, data, meters } = message;
    let read = 0;
    for (let i = 0; i < names.length; i += 1) {
      const held = this.tools.get(names[i]);
      if (held && meters) {
        held.frames = frames;
        const base = (Math.floor(u / frames) % SLOTS) * held.count;
        for (let k = 0; k < held.count; k += 1) held.values[base + k] = meters[read + k];
        read += held.count;
      }
      const ring = this.ring(names[i]);
      if (gen < ring.gen) continue;
      if (gen > ring.gen || u > ring.to || u < ring.from) {
        ring.gen = gen;
        ring.from = u;
        ring.to = u;
      }
      ring.frames = frames;
      ring.delays[Math.floor(u / frames) % SLOTS] = ring.next;
      this.write(ring.left, u, data, 2 * i * frames, frames);
      this.write(ring.right, u, data, (2 * i + 1) * frames, frames);
      ring.to = Math.max(ring.to, u + frames);
    }
  }

  // Writes the readings a track's tools had at unwrapped frame u into out, the i-th at places[i];
  // one with no place is left out.
  meters(name, u, places, out) {
    const held = this.tools.get(name);
    if (!held || !held.frames) return;
    const base = (Math.floor(u / held.frames) % SLOTS) * held.count;
    for (let k = 0; k < held.count; k += 1) if (places[k] >= 0) out[places[k]] = held.values[base + k];
  }

  // How far the worker's chain lags in what it sent for unwrapped frame u.
  delay(name, u) {
    const ring = this.rings.get(name);
    return ring && ring.frames ? ring.delays[Math.floor(u / ring.frames) % SLOTS] : 0;
  }

  // Whether the block at unwrapped frame u of a track has arrived.
  has(name, gen, u, frames) {
    const ring = this.rings.get(name);
    return Boolean(ring) && ring.gen === gen && u >= ring.from && u + frames <= ring.to && u >= ring.to - RING;
  }

  write(target, u, data, offset, frames) {
    for (let done = 0; done < frames;) {
      const at = (u + done) & MASK;
      const count = Math.min(frames - done, RING - at);
      for (let i = 0; i < count; i += 1) target[at + i] = data[offset + done + i];
      done += count;
    }
  }

  // Puts the block at unwrapped frame u into view ([left, right] of the core). False, with silence,
  // when it is not there.
  read(name, gen, u, view) {
    const ring = this.rings.get(name);
    const [left, right] = view;
    if (!ring || ring.gen !== gen || u < ring.from || u + left.length > ring.to || u < ring.to - RING) {
      left.fill(0);
      right.fill(0);
      return false;
    }
    for (let i = 0; i < left.length; i += 1) {
      const at = (u + i) & MASK;
      left[i] = ring.left[at];
      right[i] = ring.right[at];
    }
    return true;
  }
}
