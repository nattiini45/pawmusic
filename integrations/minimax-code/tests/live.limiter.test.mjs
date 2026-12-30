// The Live monitoring output stage: a fixed 6 dB of headroom, then a stereo-linked
// lookahead true-peak limiter at -1 dBTP with no make-up gain, which band-limits at
// 0.45 of the sample rate only while it has something to hold down.
// These run the AudioWorklet processor itself, block by block, the way the
// browser calls process(), on synthetic signals at several sample rates.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
const modulePath = join(clientDir, 'live-limiter.js');

const registered = new Map();
globalThis.registerProcessor = (name, cls) => registered.set(name, cls);
const { LIVE_LIMITER, LiveLimiter, latencyFrames } = await import(pathToFileURL(modulePath).href);

const RATES = [44100, 48000, 96000];
const HEADROOM = Math.fround(Math.pow(10, -6 / 20));
const CEILING = Math.pow(10, -1 / 20);
const db = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);

function make(rate) {
  globalThis.sampleRate = rate;
  return new (registered.get(LIVE_LIMITER))();
}

// Runs stereo input through the processor in blocks of the given sizes (128 by default),
// then 512 frames of silence so the delayed tail is flushed out and measured too.
const FLUSH = 512;
function run(node, left, right, sizes = null) {
  const frames = left.length + FLUSH;
  const inL = new Float32Array(frames);
  const inR = new Float32Array(frames);
  inL.set(left);
  if (right !== null) inR.set(right);
  const outL = new Float32Array(frames);
  const outR = new Float32Array(frames);
  let at = 0;
  let i = 0;
  while (at < frames) {
    const n = Math.min(sizes ? sizes[i++ % sizes.length] : 128, frames - at);
    const input = right === null ? [] : [inL.subarray(at, at + n), inR.subarray(at, at + n)];
    const output = [outL.subarray(at, at + n), outR.subarray(at, at + n)];
    assert.equal(node.process([input], [output], {}), true);
    at += n;
  }
  return [outL, outR];
}

// An LCG so every stimulus is the same on every run.
function noise(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 31 - 1;
  };
}

// A 12 dB/octave low-pass (RBJ biquad, Q 0.707).
function lowpass(rate, hz) {
  const w = (2 * Math.PI * hz) / rate;
  const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  const b0 = (1 - cos) / 2 / a0;
  const b1 = (1 - cos) / a0;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  let x1 = 0; let x2 = 0; let y1 = 0; let y2 = 0;
  return (x) => {
    const y = b0 * x + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    return y;
  };
}

// Drum-like decaying noise bursts every 250 ms over a 55 Hz sine, far above full
// scale, as the unmastered Live sum is on a loud snare (+4.6 dBFS was measured on
// the demo song, about +10 with its drums 6 dB up). Band-limited at 12 kHz unless
// fullBand, which keeps white noise right up to Nyquist.
function drums(rate, seconds, peak, { pan = 0, fullBand = false } = {}) {
  const frames = Math.round(rate * seconds);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const rnd = noise(7);
  const filter = fullBand ? (x) => x : lowpass(rate, 12000);
  const hit = Math.round(rate * 0.25);
  for (let i = 0; i < frames; i += 1) {
    const t = (i % hit) / rate;
    const v = peak * filter(rnd() * Math.exp(-t / 0.03)) + 0.3 * Math.sin((2 * Math.PI * 55 * i) / rate);
    left[i] = pan <= 0 ? v : v * (1 - pan);
    right[i] = pan >= 0 ? v : v * (1 + pan);
  }
  return [left, right];
}

// In-place iterative radix-2 FFT; inverse when sign is 1. Unnormalised both ways.
function fft(re, im, sign) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1; let ci = 0;
      for (let k = 0; k < len / 2; k += 1) {
        const a = i + k; const b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

// Independent true-peak meter: the exact band-limited reconstruction of the whole
// signal, zero-padded on both sides so the first and last frames and the flushed
// tail count, read 32x oversampled by zero-extending its spectrum. It shares nothing
// with the processor's detector and measures every frame, not only loud ones.
function truePeak(x, os = 32) {
  const pad = 1024;
  let n = 1;
  while (n < x.length + 2 * pad) n *= 2;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < x.length; i += 1) re[pad + i] = x[i];
  fft(re, im, -1);
  const big = n * os;
  const RE = new Float64Array(big);
  const IM = new Float64Array(big);
  const half = n / 2;
  for (let k = 0; k < half; k += 1) { RE[k] = re[k]; IM[k] = im[k]; }
  for (let k = 1; k < half; k += 1) { RE[big - k] = re[n - k]; IM[big - k] = im[n - k]; }
  RE[half] = re[half] / 2; IM[half] = im[half] / 2;
  RE[big - half] = re[half] / 2; IM[big - half] = im[half] / 2;
  fft(RE, IM, 1);
  let peak = 0;
  for (let i = 0; i < big; i += 1) peak = Math.max(peak, Math.abs(RE[i]));
  return peak / n;
}

const maxAbs = (x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

// What the limiter's gain acts on while it works: the input 6 dB down through the 63-tap
// Kaiser (beta 8) band-limit at 0.45 of the rate, where it lands in the output.
function bandLimited(rate, x) {
  const bessel = (v) => {
    let sum = 1;
    let term = 1;
    for (let k = 1; k < 40; k += 1) { term *= (v / (2 * k)) ** 2; sum += term; }
    return sum;
  };
  const f = Array.from({ length: 63 }, (_, k) => {
    const t = k - 31;
    return (t === 0 ? 0.9 : Math.sin(0.9 * Math.PI * t) / (Math.PI * t)) * bessel(8 * Math.sqrt(1 - (t / 31) ** 2)) / bessel(8);
  });
  const dc = f.reduce((a, b) => a + b, 0);
  const lag = latencyFrames(rate);
  const out = new Float32Array(x.length + FLUSH);
  for (let i = 0; i < out.length; i += 1) {
    let v = 0;
    for (let k = 0; k < 63; k += 1) v += f[k] * Math.fround((x[i - lag + 31 - k] ?? 0) * HEADROOM);
    out[i] = v / dc;
  }
  return out;
}

// The input 6 dB down where it lands in the output: what plays while nothing is limited.
function untouched(rate, x) {
  const out = new Float32Array(x.length + FLUSH);
  for (let i = 0; i < x.length; i += 1) out[i + latencyFrames(rate)] = x[i] * HEADROOM;
  return out;
}

// Names the first frame that differs: a diff of two whole signals would not fit in memory.
const sameSamples = (out, expected, label) => assert.equal(out.findIndex((v, i) => v !== expected[i]), -1, 'first differing frame, ' + label);

const tone = (rate, hz, frames, amp) => Float32Array.from({ length: frames }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));

test('the processor registers under its Live name', () => {
  assert.equal(LIVE_LIMITER, 'pawmusic-live-limiter');
  assert.equal(registered.get(LIVE_LIMITER), LiveLimiter);
});

test('latency is the 1.5 ms lookahead plus half the detector and half the band-limit: 113 frames at 44.1 kHz, 119 at 48 kHz, 191 at 96 kHz', () => {
  assert.equal(latencyFrames(44100), 113);
  assert.equal(latencyFrames(48000), 119);
  assert.equal(latencyFrames(96000), 191);
  for (const rate of RATES) {
    const node = make(rate);
    const left = new Float32Array(4096);
    left[1000] = 0.25;
    const [out] = run(node, left, new Float32Array(4096));
    let main = 0;
    for (let i = 1; i < out.length; i += 1) if (Math.abs(out[i]) > Math.abs(out[main])) main = i;
    assert.equal(main, 1000 + latencyFrames(rate), 'impulse delay at ' + rate);
  }
});

test('below the ceiling the output is the input 6 dB down, sample for sample, right up to Nyquist', () => {
  assert.equal(HEADROOM, Math.fround(0.5011872336272722));
  for (const rate of RATES) {
    const music = new Float32Array(rate);
    const right = new Float32Array(rate);
    for (let i = 0; i < rate; i += 1) {
      music[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / rate) + 0.3 * Math.sin((2 * Math.PI * 3100 * i) / rate) + 0.1 * Math.sin(2 * Math.PI * 0.47 * i);
      right[i] = 0.7 * Math.sin((2 * Math.PI * 330 * i) / rate);
    }
    for (const [l, r] of [[music, right], [tone(rate, 22000, rate, 0.1), tone(rate, 0.49 * rate, rate, 0.1)]]) {
      const [outL, outR] = run(make(rate), l, r);
      sameSamples(outL, untouched(rate, l), 'left at ' + rate);
      sameSamples(outR, untouched(rate, r), 'right at ' + rate);
    }
  }
});

// While there is something to hold down, what plays is a linear-phase band-limit, flat to
// well past 17 kHz and closed before Nyquist, then the gain. A small impulse one second
// after a loud one meets the limiter still releasing, at a gain a hair under unity.
test('while it reduces, the output is band-limited by a linear-phase low-pass: flat past 17 kHz, closed before Nyquist', () => {
  for (const rate of RATES) {
    const left = new Float32Array(rate * 2);
    left[100] = 4;
    const probe = 100 + rate;
    left[probe] = 0.5;
    const [ir] = run(make(rate), left, new Float32Array(left.length));
    const lag = probe + latencyFrames(rate);
    const h = Array.from(ir.slice(lag - 40, lag + 41), (v) => v / Math.fround(0.5 * HEADROOM));
    const g = h.reduce((a, b) => a + b, 0);
    assert.ok(g > 0.999 && g < 1, 'still releasing, gain ' + g);
    for (let k = 0; k < h.length; k += 1) h[k] /= g;
    for (let k = 1; k <= 40; k += 1) assert.ok(Math.abs(h[40 - k] - h[40 + k]) < 1e-6, 'symmetric (linear phase) at ' + k + ', ' + rate);
    assert.ok(h.slice(0, 9).every((v) => Math.abs(v) < 1e-6) && h.slice(-9).every((v) => Math.abs(v) < 1e-6), 'nothing outside the 63 taps');
    const gain = (hz) => {
      let re = 0;
      let im = 0;
      for (let k = 0; k < h.length; k += 1) {
        re += h[k] * Math.cos((2 * Math.PI * hz * (k - 40)) / rate);
        im -= h[k] * Math.sin((2 * Math.PI * hz * (k - 40)) / rate);
      }
      return db(Math.hypot(re, im));
    };
    for (const hz of [20, 100, 1000, 5000, 10000, 15000, 16000, 17000]) assert.ok(Math.abs(gain(hz)) < 0.001, gain(hz).toFixed(5) + ' dB at ' + hz + ' Hz, ' + rate);
    assert.ok(gain(0.499 * rate) < -60, 'closed just below Nyquist: ' + gain(0.499 * rate).toFixed(1) + ' dB at ' + rate);
    if (rate === 44100) assert.ok(gain(19000) > -1 && gain(20000) < -6, '44.1 kHz edge: 19 kHz ' + gain(19000).toFixed(2) + ', 20 kHz ' + gain(20000).toFixed(2));
    if (rate === 48000) assert.ok(gain(20000) > -0.1 && gain(21000) > -2.5, '48 kHz edge: 20 kHz ' + gain(20000).toFixed(3) + ', 21 kHz ' + gain(21000).toFixed(2));
  }
});

// A 22 kHz tone under a loud low one that brings the limiter to the edge of acting: the
// band-limit takes the high tone away, and its share of the output is read frame by frame.
test('the band-limit comes in across the lookahead and leaves gradually, so neither switch clicks', () => {
  const rate = 48000;
  const look = Math.round(1.5e-3 * rate);
  const high = tone(rate, 22000, rate, 0.05);
  const left = high.slice();
  for (let i = 4800; i < 9600; i += 1) left[i] += 1.6 * Math.sin((2 * Math.PI * 1000 * i) / rate);
  const [out] = run(make(rate), left, new Float32Array(rate));
  const from = untouched(rate, left);
  const to = bandLimited(rate, left);
  let share = 0;
  let most = 0;
  let whole = 0;
  for (let i = 1000; i < rate; i += 1) {
    if (Math.abs(to[i] - from[i]) < 0.005) continue;
    const next = (out[i] - from[i]) / (to[i] - from[i]);
    assert.ok(next > -1e-3 && next < 1 + 1e-3, 'between the two at frame ' + i + ': ' + next);
    if (Math.abs(next - share) > most) most = Math.abs(next - share);
    share = next;
    if (share > 0.999) whole += 1;
  }
  assert.ok(whole > 2000, 'fully band-limited while the low tone is loud: ' + whole + ' frames');
  assert.ok(most < 8 / look, 'largest step in the share from one readable frame to the next: ' + most.toFixed(4));
  sameSamples(out.slice(rate / 2, rate), from.slice(rate / 2, rate), 'untouched again afterwards');
});

// The hardest place for the switch: content near Nyquist just too quiet to bring the
// band-limit in, so it plays unfiltered. Each stimulus is turned up until it would not.
test('peaks stay under the ceiling at every level around the point where the band-limit comes in', () => {
  const rate = 48000;
  const rnd = noise(11);
  const uni = () => (rnd() + 1) / 2;
  const frames = 2048;
  const stimuli = [];
  for (let t = 0; t < 4; t += 1) {
    let sign = 1;
    stimuli.push(Float32Array.from({ length: frames }, (_, i) => {
      if (uni() < 0.03) sign = -sign;
      return sign * (i % 2 ? -1 : 1);
    }));
    const f = 0.44 + 0.0599 * uni();
    const from = Math.floor(uni() * frames / 2);
    const to = from + 8 + Math.floor(uni() * 600);
    stimuli.push(Float32Array.from({ length: frames }, (_, i) => (i >= from && i < to ? Math.cos(2 * Math.PI * f * i + t) : 0)));
    stimuli.push(Float32Array.from({ length: frames }, () => rnd()));
  }
  for (const [n, x] of stimuli.entries()) {
    let low = 0.01;
    let high = 8;
    for (let step = 0; step < 14; step += 1) {
      const mid = (low + high) / 2;
      const scaled = x.map((v) => v * mid);
      const [out] = run(make(rate), scaled, scaled);
      const same = untouched(rate, scaled);
      if (out.every((v, i) => v === same[i])) low = mid;
      else high = mid;
    }
    assert.ok(low > 0.05, 'stimulus ' + n + ' plays unfiltered when quiet: ' + low);
    for (const scale of [low, low * 1.01, low * 1.5]) {
      const scaled = x.map((v) => v * scale);
      const [out] = run(make(rate), scaled, scaled);
      const tp = truePeak(out);
      assert.ok(tp <= CEILING, 'stimulus ' + n + ' at ' + scale.toFixed(3) + ': ' + db(tp).toFixed(3) + ' dBTP');
    }
  }
});

test('a hot drum mix comes out at or below -1 dBTP on an independent 16x meter, with every sample below the ceiling', () => {
  for (const rate of RATES) {
    const [left, right] = drums(rate, 1.2, 3);
    const headroomTp = truePeak(left.map((v) => v * HEADROOM));
    assert.ok(db(headroomTp) > 0, 'the stimulus overs even after 6 dB of headroom (' + db(headroomTp).toFixed(2) + ' dBTP)');
    const [outL, outR] = run(make(rate), left, right);
    const sample = Math.max(maxAbs(outL), maxAbs(outR));
    const tp = Math.max(truePeak(outL), truePeak(outR));
    assert.ok(sample < CEILING, 'sample peak ' + db(sample).toFixed(3) + ' dBFS at ' + rate);
    assert.ok(tp <= CEILING, 'true peak ' + db(tp).toFixed(3) + ' dBTP at ' + rate);
    for (const v of [...outL, ...outR]) assert.ok(Number.isFinite(v));
  }
});

test('full-band noise bursts come out at or below -1 dBTP at every rate, and no sample passes -1.4 dBFS', () => {
  for (const rate of RATES) {
    const [left, right] = drums(rate, 1.2, 3, { fullBand: true });
    const [outL, outR] = run(make(rate), left, right);
    const sample = Math.max(maxAbs(outL), maxAbs(outR));
    assert.ok(sample <= CEILING * Math.pow(10, -0.4 / 20), 'sample peak ' + db(sample).toFixed(3) + ' dBFS at ' + rate);
    for (const [name, out] of [['L', outL], ['R', outR]]) {
      const tp = truePeak(out);
      assert.ok(tp <= CEILING, name + ' true peak ' + db(tp).toFixed(3) + ' dBTP at ' + rate);
    }
  }
});

test('full-band noise in one channel only, and in anti-phase, stays at or below -1 dBTP on both channels', () => {
  const rate = 48000;
  const [mono] = drums(rate, 1.2, 3, { fullBand: true });
  for (const right of [new Float32Array(mono.length), mono.map((v) => -v)]) {
    const [outL, outR] = run(make(rate), mono, right);
    for (const [name, out] of [['L', outL], ['R', outR]]) {
      const tp = truePeak(out);
      assert.ok(tp <= CEILING, name + ' true peak ' + db(tp).toFixed(3) + ' dBTP');
    }
  }
});

// Loud tones just under Nyquist that start and stop abruptly: between samples they
// swing far past what any short look at the samples suggests, most of all at the edges.
test('tones just below Nyquist, cut on and off at full level, stay at or below -1 dBTP', () => {
  for (const rate of RATES) {
    for (const f of [0.45, 0.47, 0.49, 0.499]) {
      for (const phase of [0.3, 1.9]) {
        const frames = Math.round(rate * 0.25);
        const left = new Float32Array(frames);
        const right = new Float32Array(frames);
        for (let i = 0; i < frames; i += 1) {
          left[i] = 3 * Math.cos(2 * Math.PI * f * i + phase);
          right[i] = 3 * Math.cos(2 * Math.PI * f * i + phase + 1.1);
        }
        const [outL, outR] = run(make(rate), left, right);
        for (const [name, out] of [['L', outL], ['R', outR]]) {
          const tp = truePeak(out);
          assert.ok(tp <= CEILING, name + ' true peak ' + db(tp).toFixed(3) + ' dBTP at ' + f + ' fs, phase ' + phase + ', ' + rate);
        }
      }
    }
  }
});

test('an alternating full-scale pattern with sign flips stays at or below -1 dBTP, edges included', () => {
  for (const rate of [44100, 48000]) {
    const frames = Math.round(rate * 0.25);
    const left = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) left[i] = (i % 2 ? -3 : 3) * (i % 97 === 0 ? -1 : 1);
    const right = left.map((v) => -v);
    const [outL, outR] = run(make(rate), left, right);
    for (const [name, out] of [['L', outL], ['R', outR]]) {
      const tp = truePeak(out);
      assert.ok(tp <= CEILING, name + ' true peak ' + db(tp).toFixed(3) + ' dBTP at ' + rate);
    }
  }
});

test('a hard-clipped loud mix, square-edged like a loud master, stays at or below -1 dBTP', () => {
  for (const rate of RATES) {
    const [l, r] = drums(rate, 1.2, 3, { pan: 0.4 });
    const clip = (v) => Math.max(-2.2, Math.min(2.2, 4 * v));
    const [outL, outR] = run(make(rate), l.map(clip), r.map(clip));
    for (const [name, out] of [['L', outL], ['R', outR]]) {
      const tp = truePeak(out);
      assert.ok(tp <= CEILING, name + ' true peak ' + db(tp).toFixed(3) + ' dBTP at ' + rate);
    }
  }
});

test('inter-sample peaks are caught: a quarter-rate sine whose samples sit under the ceiling but whose wave does not', () => {
  for (const rate of RATES) {
    const frames = Math.round(rate * 0.5);
    const left = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) left[i] = (i > rate * 0.1 ? 1.9 : 0.2) * Math.sin((Math.PI / 2) * i + Math.PI / 4);
    const shifted = left.map((v) => Math.fround(v * HEADROOM));
    assert.ok(maxAbs(shifted) < CEILING, 'samples after headroom stay under the ceiling');
    assert.ok(truePeak(shifted) > CEILING, 'but the reconstructed wave goes over it');
    const [out] = run(make(rate), left, new Float32Array(frames));
    const tp = truePeak(out);
    assert.ok(tp <= CEILING, 'true peak ' + db(tp).toFixed(3) + ' dBTP at ' + rate);
    assert.ok(db(tp) > -1.6, 'and the limiter does not pull it down further than the 0.4 dB margin plus filter error: ' + db(tp).toFixed(3));
  }
});

test('the gain is stereo-linked: drums hard left reduce the right channel by exactly the same gain', () => {
  const rate = 48000;
  const [left] = drums(rate, 1, 3, { pan: -1 });
  const right = new Float32Array(left.length);
  for (let i = 0; i < right.length; i += 1) right[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / rate);
  const [outL, outR] = run(make(rate), left, right);
  const refL = bandLimited(rate, left);
  const refR = bandLimited(rate, right);
  let reduced = 0;
  // From silence, the first 256 frames are still crossing over to the band-limit.
  for (let i = 256; i < outL.length; i += 1) {
    const l = refL[i];
    const r = refR[i];
    if (Math.abs(l) < 1e-3 || Math.abs(r) < 1e-3) continue;
    const gl = outL[i] / l;
    const gr = outR[i] / r;
    assert.ok(Math.abs(gl - gr) < 1e-5, 'frame ' + i + ' L gain ' + gl + ' R gain ' + gr);
    if (gl < 0.999) reduced += 1;
  }
  assert.ok(reduced > 1000, 'the right channel was ducked with the left on ' + reduced + ' frames');
  assert.ok(truePeak(outL) <= CEILING);
});

test('drums hard right are held under the ceiling as well', () => {
  for (const rate of [44100, 48000]) {
    const [left, right] = drums(rate, 1.2, 3, { pan: 1 });
    assert.ok(maxAbs(left) < 0.31 && maxAbs(right) > 2);
    const [outL, outR] = run(make(rate), left, right);
    const tp = truePeak(outR);
    assert.ok(tp <= CEILING, 'right true peak ' + db(tp).toFixed(3) + ' dBTP at ' + rate);
    assert.ok(maxAbs(outL) < 0.31 * HEADROOM, 'left is ducked, not raised');
  }
});

// The exact chain chosen in the listening rounds: a float32 -6 dB gain, a 63-tap Kaiser
// (beta 8) band-limit at 0.45 of the rate, then a 1.5 ms lookahead, 100 ms release, 8x32
// Kaiser detector and 0.4 dB margin under -1 dBTP. This is what plays while the limiter
// works. These hashes come from that study chain on the same stimuli, tail flushed, from
// frame 256 on (before it, the band-limit is still crossing in from silence); any change
// to the arithmetic changes them.
test('the output matches the chosen study chain sample for sample', () => {
  const expected = {
    '44100 band': '17bc0bb95cc984a96de476dfb327029672fa684ffbb8796b2da602195728817b',
    '44100 full': '5b471f54ec480d16780ed510c02fe20955447711383ad87e468e81b49062d587',
    '48000 band': 'ff53591b954d9756c0f40b0762c19d19f14c1e305f0e71d21e03d39a1a325f5d',
    '48000 full': '9cf525af24a6332dc4d966f62e29c48603185e61f838bcc250a1d7772689f488',
  };
  for (const rate of [44100, 48000]) {
    for (const fullBand of [false, true]) {
      const [left, right] = drums(rate, 1.2, 3, { pan: 0.4, fullBand });
      const [outL, outR] = run(make(rate), left, right);
      const both = new Float32Array(2 * (outL.length - 256));
      both.set(outL.subarray(256));
      both.set(outR.subarray(256), outL.length - 256);
      const hash = createHash('sha256').update(Buffer.from(both.buffer)).digest('hex');
      assert.equal(hash, expected[rate + (fullBand ? ' full' : ' band')], rate + (fullBand ? ' full band' : ' band-limited'));
    }
  }
});

test('the gain is fully down before a peak and recovers with a 100 ms release', () => {
  const rate = 48000;
  const frames = rate;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const tone = (i) => 0.4 * Math.sin((2 * Math.PI * 1000 * i) / rate);
  for (let i = 0; i < frames; i += 1) left[i] = right[i] = tone(i);
  const spike = 10000;
  left[spike] = 3.2;
  const [outL, outR] = run(make(rate), left, right);
  const refR = bandLimited(rate, right);
  const lag = latencyFrames(rate);
  const gain = (i) => outR[i] / refR[i];
  const at = spike + lag;
  assert.ok(Math.abs(outL[at]) < CEILING, 'the spike itself is under the ceiling: ' + db(Math.abs(outL[at])).toFixed(3));
  const g0 = gain(at);
  assert.ok(g0 < 0.6, 'deep reduction on the spike, gain ' + g0);
  // Linear attack over the lookahead: unity until 73 frames before the peak, reducing from there on.
  const look = Math.round(1.5e-3 * rate);
  const plain = untouched(rate, right);
  for (let i = at - look - 40; i < at - look - 1; i += 1) assert.ok(outR[i] >= Math.min(plain[i], refR[i]) - 1e-7 && outR[i] <= Math.max(plain[i], refR[i]) + 1e-7, 'unity gain before the lookahead window, frame ' + (i - at));
  assert.ok(gain(at - look - 1) < 1 - 1e-4, 'reducing from the start of the lookahead window');
  // Release: depth falls by 1/e every 100 ms once the lookahead has passed.
  const r0 = at + look + 20;
  const d0 = 1 - gain(r0);
  const d1 = 1 - gain(r0 + rate * 0.1);
  assert.ok(Math.abs(d1 / d0 - Math.exp(-1)) < 0.01, 'release ratio over 100 ms ' + (d1 / d0));
  let last = frames - 1;
  while (Math.abs(refR[last]) < 0.1) last -= 1;
  assert.ok(Math.abs(gain(last) - 1) < 0.02, 'nearly back to unity by the end: ' + gain(last));
  for (let i = at - 8; i <= at + 8; i += 1) if (Math.abs(refR[i]) > 0.1) assert.ok(g0 <= gain(i) + 1e-6, 'deepest at the spike');
});

test('block size does not change a single sample', () => {
  for (const rate of [44100, 48000]) {
    const [left, right] = drums(rate, 1, 3, { pan: 0.4 });
    const [a, b] = run(make(rate), left, right);
    const rnd = noise(3);
    const sizes = Array.from({ length: 64 }, () => 1 + Math.floor((rnd() + 1) * 255));
    const [c, d] = run(make(rate), left, right, sizes);
    assert.deepEqual(c, a);
    assert.deepEqual(d, b);
  }
});

test('NaN and infinity never reach the output, and playback carries on', () => {
  const rate = 48000;
  const left = new Float32Array(4800).fill(0.1);
  const right = new Float32Array(4800).fill(0.1);
  left[1000] = NaN;
  right[1001] = Infinity;
  left[1002] = -Infinity;
  const [outL, outR] = run(make(rate), left, right);
  for (let i = 0; i < 4800; i += 1) {
    assert.ok(Number.isFinite(outL[i]) && Number.isFinite(outR[i]), 'frame ' + i);
    assert.ok(Math.abs(outL[i]) < CEILING && Math.abs(outR[i]) < CEILING);
  }
  assert.equal(outL[4000], Math.fround(0.1 * HEADROOM));
});

test('silence and an unconnected input give exact zeros', () => {
  const node = make(48000);
  const [a, b] = run(node, new Float32Array(1024), new Float32Array(1024));
  assert.ok(a.every((v) => v === 0) && b.every((v) => v === 0));
  const [c, d] = run(node, new Float32Array(1024), null);
  assert.ok(c.every((v) => v === 0) && d.every((v) => v === 0));
});

test('process() allocates nothing: no constructors, literals, closures or strings in its body', async () => {
  const text = await readFile(modulePath, 'utf8');
  const start = text.indexOf('  process(inputs, outputs) {');
  assert.ok(start > 0);
  const end = text.indexOf('\n  }\n', start);
  const body = text.slice(start + '  process(inputs, outputs) {'.length, end);
  assert.doesNotMatch(body, /\bnew\b|=>|\bfunction\b|\[\s*\]|\{\s*\}|['"\x60]|\.(?:map|filter|slice|concat|push|fill)\(|postMessage|console/);
});
