// Long songs don't fit in memory as decoded audio, so Live reads their stems in
// pieces a few seconds ahead of the playhead. A voice made of those pieces
// stands where a buffer source would, on the same sample frames.

export const CHUNK_SECONDS = 2;
// How far ahead of the audio clock pieces are scheduled.
const AHEAD_SECONDS = 4;
// A piece that arrives late is taken up this many frames ahead of the clock.
export const LATE_LEAD = 768;
// The frames a source must still be ahead of the clock once it is connected.
const START_MARGIN = 384;
const HEADER_BYTES = 4096;

// A source started or connected after its time plays from its beginning, and so
// stays shifted by as much. Such a source is never connected: false then, and
// the caller takes up later at the sample that is due by then.
export function startOnTime(ctx, source, to, when, offset = 0) {
  const late = () => ctx.currentTime + START_MARGIN / ctx.sampleRate > when;
  source.start(when, offset);
  if (!late()) {
    source.connect(to);
    if (!late()) return true;
    source.disconnect();
  }
  source.stop();
  return false;
}

// Where the samples of a 32-bit float stereo WAV file start, and how many frames it holds.
export function wavLayout(bytes) {
  const view = new DataView(bytes);
  const tag = (at) => String.fromCharCode(...new Uint8Array(bytes, at, 4));
  if (bytes.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('A stem is not a WAV file.');
  let float = false;
  let rate = 0;
  for (let at = 12; at + 8 <= bytes.byteLength;) {
    const size = view.getUint32(at + 4, true);
    if (tag(at) === 'fmt ') {
      float = view.getUint16(at + 8, true) === 3 && view.getUint16(at + 10, true) === 2 && view.getUint16(at + 22, true) === 32;
      rate = view.getUint32(at + 12, true);
    } else if (tag(at) === 'data') {
      if (!float) throw new Error('Live can read only 32-bit float stereo stems in pieces.');
      return { data: at + 8, frames: Math.floor(size / 8), rate };
    }
    at += 8 + size + (size % 2);
  }
  throw new Error('A stem has no samples where they are expected.');
}

async function range(url, from, to) {
  const response = await fetch(url, { headers: { range: 'bytes=' + from + '-' + to } });
  if (!response.ok) throw new Error('A piece of a stem could not be read.');
  const bytes = await response.arrayBuffer();
  return response.status === 206 ? bytes : bytes.slice(from, to + 1);
}

// One stem on the server, held a few pieces at a time.
export class Stem {
  // url names one file for good; name tells two renders' files apart.
  static async open(url, name, rate) {
    const layout = wavLayout(await range(url, 0, HEADER_BYTES - 1));
    if (layout.rate !== rate) throw new Error('A stem has another sample rate than Live.');
    return new Stem(url, name, layout);
  }

  constructor(url, name, { data, frames, rate }) {
    this.stream = true;
    this.url = url;
    this.name = name;
    this.data = data;
    this.length = frames;
    this.sampleRate = rate;
    this.numberOfChannels = 2;
    this.duration = frames / rate;
    this.size = CHUNK_SECONDS * rate;
    // Piece number -> [left, right], or the promise of it.
    this.pieces = new Map();
  }

  // [left, right] of the frames from 'from' on; silence past the end.
  async read(from, frames) {
    const out = [new Float32Array(frames), new Float32Array(frames)];
    const count = Math.max(0, Math.min(frames, this.length - from));
    if (!count) return out;
    const both = new Float32Array(await range(this.url, this.data + from * 8, this.data + (from + count) * 8 - 1));
    for (let i = 0; i < count; i += 1) {
      out[0][i] = both[2 * i];
      out[1][i] = both[2 * i + 1];
    }
    return out;
  }

  get(k) {
    const piece = this.pieces.get(k);
    return Array.isArray(piece) ? piece : null;
  }

  load(k) {
    let piece = this.pieces.get(k);
    if (piece) return Promise.resolve(piece);
    piece = this.read(k * this.size, this.size).then(
      (samples) => {
        this.pieces.set(k, samples);
        return samples;
      },
      (error) => {
        this.pieces.delete(k);
        throw error;
      },
    );
    this.pieces.set(k, piece);
    return piece;
  }

  // The pieces playing from frame 'at' needs, also the one a loop goes back to.
  // Everything else is let go.
  ready(at, back = null) {
    const first = Math.floor(at / this.size);
    const wanted = new Set([first, first + 1, first + 2]);
    if (back !== null) wanted.add(Math.floor(back / this.size));
    for (const k of this.pieces.keys()) if (!wanted.has(k)) this.pieces.delete(k);
    return Promise.all([...wanted].filter((k) => k * this.size < this.length).map((k) => this.load(k)));
  }
}

// Plays a Stem through short buffer sources laid end to end.
export class StreamVoice {
  // onTrouble(seconds, error) hears of audio that came too late or not at all.
  constructor(ctx, stem, onTrouble) {
    this.ctx = ctx;
    this.buffer = stem;
    this.onTrouble = onTrouble;
    this.loop = false;
    this.loopStart = 0;
    this.loopEnd = 0;
    this.onended = null;
    this.sources = new Set();
    this.out = null;
    this.playing = false;
    this.stopAt = Infinity;
    this.waiting = false;
  }

  connect(node) {
    this.out = node;
  }

  disconnect() {
    this.playing = false;
    for (const source of this.sources) source.disconnect();
    this.sources.clear();
  }

  start(when, offset) {
    const rate = this.ctx.sampleRate;
    // The next piece starts at context frame 'at' with song frame 'pos'.
    this.at = Math.round(when * rate);
    this.pos = Math.round(offset * rate);
    this.playing = true;
    this.pump();
  }

  stop(when) {
    const now = this.ctx.currentTime;
    this.stopAt = when === undefined ? now : when;
    for (const source of this.sources) source.stop(this.stopAt);
    const end = () => {
      this.playing = false;
      if (this.onended) this.onended();
    };
    if (this.stopAt <= now) end();
    else setTimeout(end, (this.stopAt - now) * 1000 + 20);
  }

  // Carries on once stored piece k has arrived.
  await(k) {
    if (this.waiting) return;
    this.waiting = true;
    this.buffer.load(k).then(
      () => {
        this.waiting = false;
        this.pump();
      },
      (error) => {
        this.waiting = false;
        if (this.playing) this.onTrouble(0, error);
      },
    );
  }

  // Schedules pieces up to AHEAD_SECONDS past the clock.
  pump() {
    if (!this.playing) return;
    const rate = this.ctx.sampleRate;
    const stem = this.buffer;
    const looping = this.loop && this.loopEnd > this.loopStart;
    const end = looping ? Math.min(Math.round(this.loopEnd * rate), stem.length) : stem.length;
    const back = looping ? Math.round(this.loopStart * rate) : null;
    // The browser schedules in seconds: a piece must start on a frame that
    // survives the trip there and back, or it would be interpolated.
    const whole = (frame) => (frame / rate) * rate === frame;
    for (;;) {
      const now = Math.ceil(this.ctx.currentTime * rate);
      if (this.at >= now + AHEAD_SECONDS * rate || this.at / rate >= this.stopAt) break;
      if (this.pos >= end) {
        if (back === null) return;
        this.pos = back;
      }
      if (this.at < now + START_MARGIN) {
        let skip = now + LATE_LEAD - this.at;
        while (!whole(this.at + skip)) skip += 1;
        if (stem.get(Math.floor(this.pos / stem.size))) {
          this.onTrouble(skip / rate);
          this.at += skip;
          this.pos += skip;
          if (this.pos >= end && back !== null) this.pos = back + ((this.pos - back) % (end - back));
          continue;
        }
      }
      let frames = back === null ? Math.min(stem.size, end - this.pos) : stem.size;
      if (back !== null || this.pos + frames < end) while (frames > 1 && !whole(this.at + frames)) frames -= 1;
      // A piece runs across the stored pieces, and round the loop.
      const spans = [];
      for (let filled = 0, pos = this.pos; filled < frames;) {
        if (pos >= end) pos = back;
        const k = Math.floor(pos / stem.size);
        const count = Math.min(frames - filled, (k + 1) * stem.size - pos, end - pos);
        spans.push({ k, from: pos - k * stem.size, count });
        filled += count;
        pos += count;
      }
      const missing = spans.find((span) => !stem.get(span.k));
      if (missing) {
        this.await(missing.k);
        return;
      }
      const buffer = this.ctx.createBuffer(2, frames, rate);
      let filled = 0;
      for (const span of spans) {
        const piece = stem.get(span.k);
        for (let c = 0; c < 2; c += 1) buffer.copyToChannel(piece[c].subarray(span.from, span.from + span.count), c, filled);
        filled += span.count;
      }
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      if (!startOnTime(this.ctx, source, this.out, this.at / rate)) continue;
      source.onended = () => {
        this.sources.delete(source);
        source.disconnect();
      };
      if (this.stopAt < Infinity) source.stop(this.stopAt);
      this.sources.add(source);
      this.at += frames;
      this.pos = spans.at(-1).k * stem.size + spans.at(-1).from + spans.at(-1).count;
    }
    // Fetch what comes next; a failure shows when the piece is due.
    stem.ready(this.pos, back).catch(() => {});
  }
}
