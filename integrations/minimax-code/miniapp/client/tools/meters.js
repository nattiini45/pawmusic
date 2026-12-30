// What the running core reports and what the track sounds like now, for the pictures.
// The shared loop draws them: only what is on screen, and while nothing plays only after something changed.
import { state } from '/state.js';
import { live } from '/live.js';
import { everyFrame } from '/frame.js';

const painters = new Set();
let stop = null;
let playing = false;
let stirred = 0;
let core = null;
let values = null;
let layout = null;

function follow() {
  if (live.core === core) return;
  core = live.core;
  values = null;
  if (!core) return;
  core.onMeters = (next, plan) => { values = next; layout = plan; };
  core.node.port.postMessage({ type: 'meters', on: true });
}

/** The meter values of one tool by name, or null while nothing plays through the core. */
export function metersOf(target, toolId) {
  if (!values || !layout || !state.playing) return null;
  const found = layout.tools.find((tool) => tool.name === target + '/' + toolId);
  if (!found) return null;
  return Object.fromEntries(found.meters.map((name, i) => [name, values[found.meter_at + i]]));
}

// The loop runs while something moves. Once all on screen is drawn it stops, and a stir starts it again.
const wake = () => { if (!stop && painters.size) stop = everyFrame(tick); };
const stir = () => { stirred = Date.now() + 600; wake(); };
if (typeof document !== 'undefined' && document.addEventListener) {
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'keydown', 'input', 'change', 'wheel']) document.addEventListener(type, stir, { capture: true, passive: true });
  if (typeof MutationObserver === 'function') new MutationObserver(stir).observe(document.documentElement, { attributes: true });
  globalThis.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', stir);
  globalThis.addEventListener?.('resize', stir);
  document.addEventListener('visibilitychange', stir);
}

// Off screen or in a hidden view, nothing is drawn.
const unseen = new WeakSet();
const sight = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) unseen.add(entry.target);
    else if (unseen.delete(entry.target)) stir();
  }
}) : null;

function drop(painter) {
  painters.delete(painter);
  if (painter.watched && ![...painters].some((other) => other.node === painter.node)) sight.unobserve(painter.node);
}

function tick() {
  if (!painters.size) { stop?.(); stop = null; return; }
  if (typeof document !== 'undefined' && document.hidden) return;
  if (playing !== Boolean(state.playing)) { playing = Boolean(state.playing); stir(); }
  const moving = playing || Date.now() < stirred;
  follow();
  for (const painter of painters) {
    if (painter.node.isConnected === false) { drop(painter); continue; }
    if (sight && !painter.watched) { sight.observe(painter.node); painter.watched = true; }
    if (sight ? unseen.has(painter.node) : painter.node.offsetParent === null) { painter.drawn = false; continue; }
    if (!moving && painter.drawn) continue;
    painter.drawn = true;
    painter.draw();
  }
  if (!moving) { stop?.(); stop = null; }
}

/** Calls draw about 30 times a second while node is on screen and there is something new to show. */
export function paint(node, draw) {
  const painter = { node, draw };
  painters.add(painter);
  stir();
  return () => drop(painter);
}

// ---- spectrum -----------------------------------------------------------

export const FFT_SIZE = 4096;
const hann = new Float32Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i += 1) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1));

// Magnitudes in dBFS of FFT_SIZE samples.
function spectrum(samples) {
  const n = FFT_SIZE;
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i += 1) {
    re[j] = samples[i] * hann[i];
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
  }
  for (let size = 2; size <= n; size <<= 1) {
    const step = (-2 * Math.PI) / size;
    const wr = Math.cos(step);
    const wi = Math.sin(step);
    for (let start = 0; start < n; start += size) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < size >> 1; k += 1) {
        const a = start + k;
        const b = a + (size >> 1);
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const next = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = next;
      }
    }
  }
  const out = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i += 1) out[i] = 10 * Math.log10((re[i] * re[i] + im[i] * im[i]) / (n * n / 16) + 1e-14);
  return out;
}

const taps = new WeakMap();

function afterSamples(target) {
  if (target.startsWith('return:')) return null;
  const strip = target.startsWith('track:') ? live.coreStrips.get(target.slice(6)) : null;
  const from = target === 'master' ? live.core?.node : strip?.tap;
  if (!from || !live.ctx || typeof live.ctx.createAnalyser !== 'function') return null;
  let analyser = taps.get(from);
  if (!analyser) {
    analyser = live.ctx.createAnalyser();
    analyser.fftSize = FFT_SIZE;
    if (target === 'master') from.connect(analyser, live.core.masterOutput);
    else from.connect(analyser);
    taps.set(from, analyser);
  }
  const out = new Float32Array(FFT_SIZE);
  analyser.getFloatTimeDomainData(out);
  return out;
}

const pieces = new Map();

// The track's own sound before its tools, from the stem Live plays. A long song's stem is read in pieces.
function beforeSamples(target) {
  if (!target.startsWith('track:')) return null;
  const id = target.slice(6);
  const buffer = live.buffers.get(id);
  if (!buffer) return null;
  const start = Math.max(0, Math.min(buffer.length - FFT_SIZE, Math.floor(live.time() * buffer.sampleRate) - FFT_SIZE / 2));
  if (buffer.stream === true) {
    const piece = pieces.get(id) || { samples: null, asked: -1, busy: false };
    pieces.set(id, piece);
    if (!piece.busy && piece.asked !== start) {
      piece.busy = true;
      piece.asked = start;
      buffer.read(start, FFT_SIZE).then(([left, right]) => {
        piece.samples = Float32Array.from(left, (v, i) => (v + (right ? right[i] : v)) / 2);
      }).catch(() => {}).finally(() => { piece.busy = false; });
    }
    return piece.samples;
  }
  const out = new Float32Array(FFT_SIZE);
  const channels = buffer.numberOfChannels;
  for (let c = 0; c < channels; c += 1) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < FFT_SIZE; i += 1) out[i] += (data[start + i] || 0) / channels;
  }
  return out;
}

/** dB at each of freqs, before and after the channel's tools; either may be null. */
export function spectra(target, freqs) {
  if (!state.playing || !live.ctx) return { before: null, after: null };
  const rate = live.ctx.sampleRate;
  const at = (samples) => {
    if (!samples) return null;
    const bins = spectrum(samples);
    const width = rate / FFT_SIZE;
    return freqs.map((f, i) => {
      const lo = Math.max(1, Math.floor((i ? Math.sqrt(freqs[i - 1] * f) : f) / width));
      const hi = Math.min(bins.length - 1, Math.max(lo, Math.ceil((i + 1 < freqs.length ? Math.sqrt(f * freqs[i + 1]) : f) / width) - 1));
      let power = -140;
      for (let k = lo; k <= hi; k += 1) power = Math.max(power, bins[k]);
      // 4.5 dB per octave of tilt, so music reads about level across the range.
      return power + 4.5 * Math.log2(Math.max(20, f) / 1000);
    });
  };
  return { before: at(beforeSamples(target)), after: at(afterSamples(target)) };
}
