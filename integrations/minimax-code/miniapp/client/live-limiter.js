// Live monitoring output stage: a fixed 6 dB of headroom, then a stereo-linked
// lookahead true-peak limiter that holds the Live mix at or below -1 dBTP. There is
// no make-up gain and no automatic level change. While the limiter has nothing to do,
// what plays is the input 6 dB down and delayed, sample for sample.
// While it reduces, a linear-phase low-pass (63 taps, Kaiser beta 8, cutoff 0.45 of the
// sample rate: 19.8 kHz at 44.1 kHz, 21.6 kHz at 48 kHz) band-limits what is played, so
// nothing is left so close to Nyquist that a short reconstruction could miss its peaks
// between samples. The detector reconstructs those peaks with an 8-phase, 32-tap
// Kaiser-windowed sinc of the band-limited signal and aims 0.4 dB under the ceiling.
// What the low-pass takes away is watched too: once it could lift a peak past the
// ceiling unseen, the band-limit plays as well. The two cross over linearly across the
// 1.5 ms lookahead and back over some tens of milliseconds, so neither switch clicks.
// The gain is the lookahead minimum of what each frame needs, released exponentially
// over 100 ms and ramped in linearly across the 1.5 ms lookahead, so it is fully down
// before the peak leaves the delay line. Frames that need no reduction pass at unity gain.
// Work per frame is bounded: 2 x 63 + 2 x 256 multiply-adds and at most one queue pass
// per entry that the lookahead window holds. process() allocates nothing and takes no locks.
import { Ceiling } from './ceiling.js';
import { Chain } from './classic-worklet.js';

export const HEADROOM_DB = -6;
const LEVEL_MS = 5;
const CEILING_DBTP = -1;
const MARGIN_DB = 0.4;
const LOOKAHEAD_MS = 1.5;
const RELEASE_MS = 100;
const PHASES = 8;
const TAPS = 32;
const KAISER_BETA = 8.6;
const BAND_TAPS = 63;
const BAND_CUTOFF = 0.45;
const BAND_BETA = 8;
// How far above its samples what the band-limit takes away is allowed to reach between them,
// and how long a burst of it is remembered.
const ABOVE_REACH = 4;
const ABOVE_FRAMES = 256;
const BACK_MS = 20;

export const LIVE_LIMITER = 'pawmusic-live-limiter';

// Delay in frames between the input and the output at a sample rate.
export const latencyFrames = (rate) => Math.max(1, Math.round(LOOKAHEAD_MS * 1e-3 * rate)) + TAPS / 2 + (BAND_TAPS - 1) / 2;

function bessel0(x) {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 40; k += 1) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
  }
  return sum;
}

// One row of TAPS coefficients per phase, each row normalised to unity gain.
function kernel() {
  const half = TAPS / 2;
  const h = new Float64Array(PHASES * TAPS);
  for (let phase = 0; phase < PHASES; phase += 1) {
    let sum = 0;
    for (let k = 0; k < TAPS; k += 1) {
      const x = k - (half - 1) - phase / PHASES;
      const u = x / half;
      const w = Math.abs(u) <= 1 ? bessel0(KAISER_BETA * Math.sqrt(1 - u * u)) / bessel0(KAISER_BETA) : 0;
      const v = (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)) * w;
      h[phase * TAPS + k] = v;
      sum += v;
    }
    for (let k = 0; k < TAPS; k += 1) h[phase * TAPS + k] /= sum;
  }
  return h;
}

// The band-limit: a Kaiser-windowed sinc normalised to unity gain at DC.
function band() {
  const m = (BAND_TAPS - 1) / 2;
  const f = new Float64Array(BAND_TAPS);
  let sum = 0;
  for (let k = 0; k < BAND_TAPS; k += 1) {
    const x = k - m;
    const u = x / m;
    const w = bessel0(BAND_BETA * Math.sqrt(Math.max(0, 1 - u * u))) / bessel0(BAND_BETA);
    const v = (x === 0 ? 2 * BAND_CUTOFF : Math.sin(2 * Math.PI * BAND_CUTOFF * x) / (Math.PI * x)) * w;
    f[k] = v;
    sum += v;
  }
  for (let k = 0; k < BAND_TAPS; k += 1) f[k] /= sum;
  return f;
}

const Base = globalThis.AudioWorkletProcessor || class {};

export class LiveLimiter extends Base {
  constructor() {
    super();
    const rate = globalThis.sampleRate;
    this.headroom = Math.fround(Math.pow(10, HEADROOM_DB / 20));
    // The gain ahead of the limiter eases to what is asked: Live's headroom, or the render file's own gain
    // while Studio stands in for it.
    this.asked = this.headroom;
    this.ease = 1 - Math.exp(-1 / (LEVEL_MS * 1e-3 * rate));
    // Where the output crosses over with the render file, in context frames.
    this.fading = false;
    this.fadeFrom = 1;
    this.fadeTo = 1;
    this.fadeAt = 0;
    this.fadeLength = 1;
    // What this stage holds the mix to, and what it aims at now.
    this.promise = Math.pow(10, CEILING_DBTP / 20) * Math.pow(10, -MARGIN_DB / 20);
    this.target = this.promise;
    this.aside = false;
    // The song's own ceiling: the core's limiter where the mix has not had it, and the level it holds.
    this.ceiling = null;
    this.behind = null;
    this.playing = false;
    this.tail = 0;
    // The context frame of the block being processed, counted so a late report cannot move it.
    this.frame = -128;
    this.cappedLeft = new Float32Array(128);
    this.cappedRight = new Float32Array(128);
    this.look = Math.max(1, Math.round(LOOKAHEAD_MS * 1e-3 * rate));
    this.release = Math.exp(-1 / (RELEASE_MS * 1e-3 * rate));
    // The master's older effects, ahead of the gain, for a mix that runs them nowhere else.
    this.master = null;
    this.masterLeft = new Float32Array(128);
    this.masterRight = new Float32Array(128);
    if (this.port) this.port.onmessage = ({ data }) => this.receive(data);
    this.h = kernel();
    this.f = band();
    // Band-limit history, kept twice like the detector's; consecutive silent frames in it.
    this.fl = new Float64Array(2 * BAND_TAPS);
    this.fr = new Float64Array(2 * BAND_TAPS);
    this.fp = 0;
    this.fq = BAND_TAPS;
    // History kept twice so the newest TAPS samples are contiguous at hp..hp+TAPS-1.
    this.hl = new Float64Array(2 * TAPS);
    this.hr = new Float64Array(2 * TAPS);
    this.hp = 0;
    // Consecutive silent input frames: once the whole history is silent, the detector reads zero.
    this.quiet = TAPS;
    this.delay = this.look + TAPS / 2;
    this.size = 1;
    while (this.size < 2 * (this.delay + 256)) this.size *= 2;
    this.dl = new Float32Array(this.size);
    this.dr = new Float32Array(this.size);
    // Monotonic queue of (needed gain, frame) over the lookahead window.
    this.qv = new Float64Array(this.size);
    this.qi = new Float64Array(this.size);
    this.qh = 0;
    this.qt = 0;
    // The last look + 1 released gains, their sum and how many of them are below 1.
    this.env = new Float64Array(this.size).fill(1);
    this.sum = this.look + 1;
    this.below = 0;
    this.depth = 0;
    this.n = 0;
    this.w = 0;
    // The input as it lines up with the band-limited signal, and how much of the latter plays:
    // the last look + 1 shares, their sum, how many are above 0 and how many are whole.
    this.al = new Float32Array(this.size);
    this.ar = new Float32Array(this.size);
    this.share = new Float64Array(this.size);
    this.shares = 0;
    this.some = 0;
    this.whole = 0;
    this.wet = 0;
    this.back = Math.exp(-1 / (BACK_MS * 1e-3 * rate));
    this.above = 0;
    this.forget = Math.exp(-1 / ABOVE_FRAMES);
    this.risk = -Infinity;
  }

  receive(data) {
    if (data.type === 'master') this.master = data.chain ? new Chain(data.bytes, data.chain, globalThis.sampleRate) : null;
    else if (data.type === 'masterValues') this.master?.values(data.stage, data.values);
    else if (data.type === 'level') this.asked = data.gain ?? Math.fround(Math.pow(10, HEADROOM_DB / 20));
    else if (data.type === 'fade') {
      this.fadeFrom = data.from;
      this.fadeTo = data.to;
      this.fadeAt = data.at;
      this.fadeLength = Math.max(1, data.length);
      this.fading = data.from !== 1 || data.to !== 1;
    } else if (data.type === 'transport') {
      // The older effects and the ceiling of the master play while the transport does.
      this.playing = data.on;
      this.master?.reset();
      this.tail = data.on || !this.ceiling ? 0 : this.ceiling.latency + 256;
      if (data.on && data.at !== undefined) this.ceiling?.start(data.at, data.offset);
    } else if (data.type === 'ceiling') {
      try {
        if (data.song) {
          this.ceiling ||= new Ceiling(data.bytes);
          this.ceiling.load(data.song);
        } else this.ceiling = null;
        this.behind = data.behind;
      } catch (error) {
        this.ceiling = null;
        this.behind = null;
        this.port?.postMessage({ type: 'failed', reason: error.message });
      }
      this.port?.postMessage({ type: 'ceiling', latency: this.ceiling?.latency ?? 0 });
    }
    this.guard();
  }

  // Behind a ceiling of the song that keeps what plays at or below its own, at the level asked for, this stage
  // does not limit a second time and does not band-limit ahead of need: it only keeps it under full scale.
  guard() {
    const sounding = this.playing || this.tail > 0;
    this.aside = sounding && this.behind !== null && this.behind + 20 * Math.log10(this.asked) <= CEILING_DBTP;
    this.target = this.aside ? 1 : this.promise;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    let L = input && input[0];
    let R = input && (input[1] || input[0]);
    if (this.master && this.playing) {
      this.master.run(L, R, this.masterLeft, this.masterRight);
      L = this.masterLeft;
      R = this.masterRight;
    }
    const reported = globalThis.currentFrame;
    this.frame = reported > this.frame + 128 ? reported : this.frame + 128;
    // The ceiling of the song ends the mix while it plays, and afterwards gives out what it still holds.
    if (this.ceiling && this.playing) {
      this.ceiling.run(L, R, this.cappedLeft, this.cappedRight, this.frame);
      L = this.cappedLeft;
      R = this.cappedRight;
    } else if (this.ceiling && this.tail > 0) {
      this.ceiling.run(null, null, this.cappedLeft, this.cappedRight);
      if (L) for (let i = 0; i < this.cappedLeft.length; i += 1) {
        this.cappedLeft[i] += L[i];
        this.cappedRight[i] += R[i];
      }
      L = this.cappedLeft;
      R = this.cappedRight;
      this.tail -= 128;
      if (this.tail <= 0) {
        this.ceiling.rest();
        this.guard();
      }
    }
    const OL = output[0];
    const OR = output[1] || output[0];
    const frames = OL.length;
    const h = this.h;
    const f = this.f;
    const fl = this.fl;
    const fr = this.fr;
    const hl = this.hl;
    const hr = this.hr;
    const size = this.size;
    const look = this.look;
    const target = this.target;
    const aside = this.aside;
    for (let k = 0; k < frames; k += 1) {
      let l = L ? L[k] : 0;
      let r = R ? R[k] : 0;
      // A non-finite sample (NaN or infinity) is never passed on: it plays as silence.
      if (l - l !== 0) l = 0;
      if (r - r !== 0) r = 0;
      if (this.headroom !== this.asked) {
        this.headroom += (this.asked - this.headroom) * this.ease;
        if (Math.abs(this.headroom - this.asked) < 1e-6) this.headroom = this.asked;
      }
      l = Math.fround(l * this.headroom);
      r = Math.fround(r * this.headroom);
      const fp = this.fp;
      fl[fp] = l;
      fl[fp + BAND_TAPS] = l;
      fr[fp] = r;
      fr[fp + BAND_TAPS] = r;
      this.fp = (fp + 1) % BAND_TAPS;
      this.fq = l === 0 && r === 0 ? this.fq + 1 : 0;
      let bl = 0;
      let br = 0;
      if (this.fq < BAND_TAPS) {
        const base = this.fp;
        for (let q = 0; q < BAND_TAPS; q += 1) {
          bl += f[q] * fl[base + q];
          br += f[q] * fr[base + q];
        }
      }
      l = Math.fround(bl);
      r = Math.fround(br);
      const mid = this.fp + (BAND_TAPS - 1) / 2;
      const al = fl[mid];
      const ar = fr[mid];
      const lost = Math.max(Math.abs(al - l), Math.abs(ar - r));
      this.above = Math.max(lost, this.above * this.forget);
      const w = this.w;
      this.dl[w] = l;
      this.dr[w] = r;
      this.al[w] = al;
      this.ar[w] = ar;
      const hp = this.hp;
      hl[hp] = l;
      hl[hp + TAPS] = l;
      hr[hp] = r;
      hr[hp + TAPS] = r;
      this.hp = (hp + 1) % TAPS;
      this.quiet = l === 0 && r === 0 ? this.quiet + 1 : 0;
      let peak = 0;
      if (this.quiet < TAPS) {
        const base = this.hp;
        for (let phase = 0; phase < PHASES; phase += 1) {
          let a = 0;
          let b = 0;
          const off = phase * TAPS;
          for (let q = 0; q < TAPS; q += 1) {
            const c = h[off + q];
            a += c * hl[base + q];
            b += c * hr[base + q];
          }
          if (a < 0) a = -a;
          if (b < 0) b = -b;
          if (a > peak) peak = a;
          if (b > peak) peak = b;
        }
      }
      const need = peak > target ? target / peak : 1;
      const idx = this.n;
      this.n = idx + 1;
      while (this.qt > this.qh && this.qv[(this.qt - 1) % size] >= need) this.qt -= 1;
      this.qv[this.qt % size] = need;
      this.qi[this.qt % size] = idx;
      this.qt += 1;
      while (this.qi[this.qh % size] < idx - look) this.qh += 1;
      let env = this.qv[this.qh % size];
      this.depth = Math.max(1 - env, this.depth * this.release);
      if (this.depth < 1e-6) this.depth = 0;
      env = 1 - this.depth;
      const old = this.env[(idx + size - look - 1) % size];
      if (old < 1) this.below -= 1;
      if (env < 1) this.below += 1;
      this.sum += env - old;
      this.env[idx % size] = env;
      let g;
      if (this.below === 0) {
        g = 1;
        this.sum = look + 1;
      } else g = Math.min(1, this.sum / (look + 1));
      if (!aside && peak + ABOVE_REACH * this.above > target) this.risk = idx;
      this.wet = idx - this.risk <= look + TAPS / 2 || this.depth > 0 ? 1 : this.wet * this.back;
      if (this.wet < 1e-4) this.wet = 0;
      const gone = this.share[(idx + size - look - 1) % size];
      this.some += (this.wet > 0) - (gone > 0);
      this.whole += (this.wet === 1) - (gone === 1);
      this.shares += this.wet - gone;
      this.share[idx % size] = this.wet;
      let a;
      if (this.some === 0) {
        a = 0;
        this.shares = 0;
      } else if (this.whole === look + 1) {
        a = 1;
        this.shares = look + 1;
      } else a = Math.min(1, this.shares / (look + 1));
      const rd = (w + size - this.delay) % size;
      const xl = a === 0 ? this.al[rd] : a === 1 ? this.dl[rd] : this.al[rd] + (this.dl[rd] - this.al[rd]) * a;
      const xr = a === 0 ? this.ar[rd] : a === 1 ? this.dr[rd] : this.ar[rd] + (this.dr[rd] - this.ar[rd]) * a;
      OL[k] = g === 1 ? xl : xl * g;
      if (OR !== OL) OR[k] = g === 1 ? xr : xr * g;
      if (this.fading) {
        const done = Math.min(1, Math.max(0, (currentFrame + k - this.fadeAt) / this.fadeLength));
        const share = this.fadeFrom + (this.fadeTo - this.fadeFrom) * done;
        OL[k] *= share;
        if (OR !== OL) OR[k] *= share;
        if (done === 1 && this.fadeTo === 1) this.fading = false;
      }
      this.w = (w + 1) % size;
    }
    return true;
  }
}

if (typeof globalThis.registerProcessor === 'function') globalThis.registerProcessor(LIVE_LIMITER, LiveLimiter);
