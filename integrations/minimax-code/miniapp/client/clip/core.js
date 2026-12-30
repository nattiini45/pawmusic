// The clip functions of engine/paw-core.wasm on the page: the same code the export
// runs, so a clip laid here is the clip in the file.
import { Core } from '/core-host.js';
import { coreBytes } from '/core-live.js';

export class ClipCore {
  constructor(bytes) {
    this.core = new Core(bytes);
  }

  static async create() {
    return new ClipCore(await coreBytes());
  }

  text() {
    const w = this.core.w;
    const bytes = new Uint8Array(w.memory.buffer, w.paw_clip_text(), w.paw_clip_text_len());
    return new TextDecoder().decode(bytes);
  }

  // Where each time of the recording (seconds) lies in the clip's sound (seconds):
  // the map the core lays fades and level lines by.
  place(spec, seconds) {
    const w = this.core.w;
    const data = new TextEncoder().encode(JSON.stringify(spec));
    const at = w.paw_alloc(data.length);
    const times = w.paw_clip_buffer(seconds.length);
    try {
      new Uint8Array(w.memory.buffer, at, data.length).set(data);
      new Float32Array(w.memory.buffer, times, seconds.length).set(seconds);
      if (w.paw_clip_place(at, data.length, times, seconds.length)) throw new Error(this.text());
      return Float32Array.from(new Float32Array(w.memory.buffer, times, seconds.length));
    } finally {
      w.paw_free(at, data.length);
      w.paw_clip_buffer_free(times, seconds.length);
    }
  }

  // Adds one clip onto `track`, both interleaved stereo Float32Array.
  mix(spec, audio, track) {
    const w = this.core.w;
    const data = new TextEncoder().encode(JSON.stringify(spec));
    const at = w.paw_alloc(data.length);
    const source = w.paw_clip_buffer(audio.length);
    const target = w.paw_clip_buffer(track.length);
    try {
      new Uint8Array(w.memory.buffer, at, data.length).set(data);
      new Float32Array(w.memory.buffer, source, audio.length).set(audio);
      new Float32Array(w.memory.buffer, target, track.length).set(track);
      if (w.paw_clip_mix(at, data.length, source, audio.length / 2, target, track.length / 2)) throw new Error(this.text());
      track.set(new Float32Array(w.memory.buffer, target, track.length));
    } finally {
      w.paw_free(at, data.length);
      w.paw_clip_buffer_free(source, audio.length);
      w.paw_clip_buffer_free(target, track.length);
    }
  }
}

// The samples of a 48 kHz float32 stereo WAV, as the engine writes its parts.
export function floatWav(buffer) {
  const view = new DataView(buffer);
  const tag = (at) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
  if (buffer.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Clip audio is not a WAV file.');
  let at = 12;
  let format = null;
  while (at + 8 <= buffer.byteLength) {
    const size = view.getUint32(at + 4, true);
    if (tag(at) === 'fmt ') {
      format = { kind: view.getUint16(at + 8, true), channels: view.getUint16(at + 10, true), rate: view.getUint32(at + 12, true), bits: view.getUint16(at + 22, true) };
    } else if (tag(at) === 'data') {
      // 3 is IEEE float; 0xFFFE says the same in the extended header.
      if (!format || (format.kind !== 3 && format.kind !== 0xfffe) || format.bits !== 32 || format.channels !== 2 || format.rate !== 48000) {
        throw new Error('Clip audio is not 48 kHz float stereo.');
      }
      return new Float32Array(buffer.slice(at + 8, at + 8 + size));
    }
    at += 8 + size + (size % 2);
  }
  throw new Error('Clip audio holds no samples.');
}
