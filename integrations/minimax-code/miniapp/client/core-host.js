// The JavaScript side of engine/paw-core.wasm, shared by the audio worklet, the
// measuring worker and tests. An audio worklet has no TextEncoder or TextDecoder,
// so UTF-8 is converted here.
import { CORE_INTERFACE } from './core-version.js';

export const ABI = 1;
export const BLOCK = 128;
export const MISMATCH = 'The Studio page and its sound core (engine/paw-core.wasm) come from different pawmusic versions. '
  + 'Reload the page. If this stays, close Studio, update pawmusic and run setup.cmd; update the Studio plug-in to the same version.';

// Index of the first stage of a chain that the core runs live: the built-in
// tools after the last plug-in. The engine splits chains the same way.
export function liveStart(chain) {
  if (!Array.isArray(chain)) return 0;
  for (let i = chain.length - 1; i >= 0; i -= 1) if (!String(chain[i] && chain[i].fx).startsWith('paw:')) return i + 1;
  return 0;
}

function encode(text) {
  const out = [];
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

function decode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const a = bytes[i++];
    let c = a;
    if (a >= 0xf0) c = ((a & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else if (a >= 0xe0) c = ((a & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else if (a >= 0xc0) c = ((a & 31) << 6) | (bytes[i++] & 63);
    out += String.fromCodePoint(c);
  }
  return out;
}

// What a core offers: the names of its functions and its table of tools. engine/build.py
// writes the value of the core it built into core-version.js and engine/interface.txt.
export function interfaceOf(w) {
  let hash = 0x811c9dc5;
  const add = (bytes) => {
    for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  };
  add(encode(Object.keys(w).filter((name) => name.startsWith('paw_')).sort().join(',')));
  const pointer = w.paw_describe();
  add(new Uint8Array(w.memory.buffer, pointer, w.paw_text_len()));
  return hash.toString(16).padStart(8, '0');
}

export class Core {
  // Takes the file's bytes, or the module already compiled from them.
  constructor(bytes) {
    const module = bytes instanceof WebAssembly.Module ? bytes : new WebAssembly.Module(bytes);
    this.w = new WebAssembly.Instance(module, {}).exports;
    if (this.w.paw_abi?.() !== ABI || !this.w.paw_describe || interfaceOf(this.w) !== CORE_INTERFACE) throw new Error(MISMATCH);
  }

  text(pointer) {
    return decode(new Uint8Array(this.w.memory.buffer, pointer, this.w.paw_text_len()));
  }

  send(text, call) {
    const data = encode(text);
    const pointer = this.w.paw_alloc(data.length);
    new Uint8Array(this.w.memory.buffer, pointer, data.length).set(data);
    try {
      if (call(pointer, data.length)) throw new Error(this.text(this.w.paw_message()));
    } finally {
      this.w.paw_free(pointer, data.length);
    }
  }

  // Registers interleaved stereo at 48 kHz for a stage's "file", before load.
  sound(name, samples) {
    const text = encode(name);
    const at = this.w.paw_alloc(text.length);
    const data = this.w.paw_alloc(samples.byteLength);
    new Uint8Array(this.w.memory.buffer, at, text.length).set(text);
    new Uint8Array(this.w.memory.buffer, data, samples.byteLength).set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
    try {
      if (this.w.paw_sound(at, text.length, data, samples.length / 2)) throw new Error(this.text(this.w.paw_message()));
    } finally {
      this.w.paw_free(at, text.length);
      this.w.paw_free(data, samples.byteLength);
    }
  }

  // Builds the song's graph, keeping the running state of the previous one.
  // sounds holds [name, samples] for every "file" the song names.
  load(song, sounds = []) {
    for (const [name, samples] of sounds) this.sound(name, samples);
    this.send(JSON.stringify(song), (p, n) => this.w.paw_load(p, n));
    return JSON.parse(this.text(this.w.paw_layout()));
  }

  set(node, name, value) {
    this.send(name, (p, n) => this.w.paw_set(node, p, n, value));
  }

  lanes() {
    return JSON.parse(this.text(this.w.paw_lanes()));
  }

  loadLanes({ lanes, peaks, ...rest }) {
    // As numbers, not text: a lane of a long song takes the core milliseconds to read.
    for (const { name, lane, corr, input, jumps = [], input_jumps: levels = [] } of lanes) {
      const steps = corr.length;
      const count = 2 * steps + jumps.length + levels.length;
      const at = this.w.paw_numbers(count);
      const numbers = new Float64Array(this.w.memory.buffer, at, count);
      numbers.set(corr);
      numbers.set(input, steps);
      numbers.set(jumps, 2 * steps);
      numbers.set(levels, 2 * steps + jumps.length);
      this.send(name, (p, n) => this.w.paw_lane_load(p, n, lane, steps, jumps.length));
    }
    this.send(JSON.stringify({ ...rest, lanes: [], peaks: peaks || [] }), (p, n) => this.w.paw_lanes_load(p, n));
  }

  errors() {
    return JSON.parse(this.text(this.w.paw_errors()));
  }

  // Left and right of one block in core memory. Stale once the memory grows.
  view(pointer) {
    return [new Float32Array(this.w.memory.buffer, pointer, BLOCK), new Float32Array(this.w.memory.buffer, pointer + BLOCK * 4, BLOCK)];
  }
}
