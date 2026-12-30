// The desktop window loads this file under Node from the connected Studio, so an edited note sounds the same.
// Built-in synth voices for live note preview. This is a port of the engine's
// render_builtin_synth (Tools/daw.py): same oscillators, envelopes, pitch wheel,
// CC7/CC11 expression and drum hits. The engine computes in float32, so every
// step rounds through Math.fround to keep the preview within the engine's own
// rounding of the printed stem. Noise sources (pluck excitation, drum noise)
// take injectable generators so tests can replay the engine's exact draws.

const f = Math.fround;
const TWO_PI = 2 * Math.PI;

// Python's round() rounds halves to even.
export function roundHalfEven(value) {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

export function midiHz(pitch) {
  return 440 * 2 ** ((pitch - 69) / 12);
}

// Seeded generator for preview noise. Stable per seed, so a note sounds the
// same each time it is auditioned or looped.
export function noiseSource(seed) {
  let a = (Number(seed) >>> 0) || 1;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let spare = null;
  return {
    uniform: () => -1 + 2 * next(),
    normal: () => {
      if (spare !== null) {
        const value = spare;
        spare = null;
        return value;
      }
      let u = 0;
      while (u <= 1e-300) u = next();
      const r = Math.sqrt(-2 * Math.log(u));
      const theta = TWO_PI * next();
      spare = r * Math.sin(theta);
      return r * Math.cos(theta);
    },
  };
}

export function hashSeed(...parts) {
  let h = 2166136261;
  for (const part of parts) {
    const text = String(part);
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    h ^= 0x2c;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// np.interp on float32 knots, evaluated in float64.
function interp(x, xp, fp, left) {
  const n = xp.length;
  if (x < xp[0]) return left;
  if (x >= xp[n - 1]) return fp[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xp[mid] <= x) lo = mid;
    else hi = mid;
  }
  const slope = (fp[lo + 1] - fp[lo]) / (xp[lo + 1] - xp[lo]);
  return slope * (x - xp[lo]) + fp[lo];
}

// Channel controls in seconds: { wheel: Map(ch -> [[t, semitones]]), expr: Map(ch -> [[t, gain]]) }.
export function channelControls(midi, secPerBeat) {
  const wheel = new Map();
  const expr = new Map();
  for (const item of (midi && midi.wheel) || []) {
    if (!Number.isFinite(item.pitch)) continue;
    const list = wheel.get(item.ch) || [];
    list.push([item.beat * secPerBeat, (item.pitch / 8192) * 2]);
    wheel.set(item.ch, list);
  }
  for (const item of (midi && midi.cc) || []) {
    if ((item.control !== 7 && item.control !== 11) || !Number.isFinite(item.value)) continue;
    const list = expr.get(item.ch) || [];
    list.push([item.beat * secPerBeat, Math.max(0.05, item.value / 127)]);
    expr.set(item.ch, list);
  }
  const pack = (map) => {
    const out = new Map();
    for (const [ch, list] of map) out.set(ch, { t: Float32Array.from(list.map((e) => e[0])), v: Float32Array.from(list.map((e) => e[1])) });
    return out;
  };
  return { wheel: pack(wheel), expr: pack(expr) };
}

function sin32(x) {
  return f(Math.sin(x));
}

// Whole-sample loop. Songs without a stored tuning were made with it.
function pluckOriginal(buf, out, damp) {
  const period = buf.length;
  const k = damp * 0.5;
  let idx = 0;
  let prev = 0;
  for (let i = 0; i < out.length; i += 1) {
    const cur = buf[idx];
    out[i] = cur;
    buf[idx] = k * (cur + prev);
    prev = cur;
    idx = idx + 1 === period ? 0 : idx + 1;
  }
}

// The engine's in-tune loop: a first-order allpass with the exact phase delay
// at the fundamental (Tools/daw.py _pluck_tuned).
function pluckTuned(buf, out, damp, freq, sr) {
  const delay = sr / Math.max(20, freq);
  const w = (2 * Math.PI * freq) / sr;
  const whole = Math.max(1, Math.floor(delay - 1));
  const frac = delay - 0.5 - whole;
  const t = Math.tan((w * (1 - frac)) / 2);
  const den = Math.sin(w) - t * Math.cos(w);
  const a = Math.abs(den) < 1e-15 ? (1 - frac) / (1 + frac) : t / den;
  const size = whole + 2;
  const ring = new Float32Array(size);
  const half = damp * 0.5;
  let passed = 0;
  let idx = 0;
  for (let i = 0; i < out.length; i += 1) {
    const v = a * (ring[(idx + 2) % size] - passed) + ring[(idx + 1) % size];
    const x = i < buf.length ? buf[i] : half * (v + passed);
    out[i] = x;
    ring[idx] = x;
    passed = v;
    idx = idx + 1 === size ? 0 : idx + 1;
  }
}

function karplusStrong(freq, n, velNorm, sr, uniform, left, right, tuned) {
  const period = Math.max(2, roundHalfEven(sr / Math.max(20, freq)));
  const buf = new Float32Array(period);
  let sum = 0;
  for (let i = 0; i < period; i += 1) {
    buf[i] = uniform();
    sum += buf[i];
  }
  const mean = f(sum / period);
  for (let i = 0; i < period; i += 1) buf[i] = buf[i] - mean;
  const damp = 0.9965 - 0.0025 * Math.min(1, freq / 900);
  if (tuned) pluckTuned(buf, left, damp, freq, sr);
  else pluckOriginal(buf, left, damp);
  const shift = Math.min(24, Math.max(2, Math.floor(period / 8)));
  const g = f(0.45 * velNorm);
  for (let i = n - 1; i >= 0; i -= 1) right[i] = i >= shift ? f(left[i - shift] * g) : 0;
  for (let i = 0; i < n; i += 1) left[i] = f(left[i] * g);
}

// One melodic note, note-local: sample 0 is the note start. Returns
// { left, right } Float32Arrays of the note plus its release.
export function renderSynthNote({ name, pitch, velocity, channel = 0, startSec = 0, durSec, sampleRate, params = {}, controls = null, uniform, maxFrames = Infinity }) {
  const S = sampleRate;
  const p = params || {};
  const relS = Number(p.release_s ?? (name === 'pad' ? 0.35 : 0.14));
  const attS = Number(p.attack_s ?? (name === 'pad' ? 0.18 : 0.005));
  const dT = Math.max(0.02, durSec);
  const n = Math.max(1, Math.min(maxFrames, Math.max(1, roundHalfEven((dT + relS) * S))));
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const velNorm = (velocity / 127) ** 1.35;
  const sT32 = f(startSec);
  const u = (i) => f(i / S);

  if (name === 'pluck') {
    karplusStrong(midiHz(pitch), n, velNorm, S, uniform, left, right, p.tuning === 'tuned');
  } else {
    const phase = new Float32Array(n);
    const wheel = controls && controls.wheel.get(channel);
    if (wheel && wheel.t.length && wheel.t[0] <= f(sT32 + u(n - 1))) {
      let acc = 0;
      for (let i = 0; i < n; i += 1) {
        const semi = interp(f(sT32 + u(i)), wheel.t, wheel.v, 0);
        const freq = 440 * 2 ** ((pitch + semi - 69) / 12);
        acc += (TWO_PI * freq) / S;
        phase[i] = acc;
      }
    } else {
      const w = f(TWO_PI * midiHz(pitch));
      for (let i = 0; i < n; i += 1) phase[i] = f(w * u(i));
    }
    if (name === 'sub_bass') {
      const g42 = f(0.42);
      const gv = f(velNorm);
      for (let i = 0; i < n; i += 1) {
        const bend = f(f(0.04) * f(1 - f(Math.exp(f(-45 * u(i))))));
        const ph = f(phase[i] + bend);
        const a = f(sin32(ph) + f(f(0.28) * sin32(f(2 * ph))));
        const b = f(a + f(f(0.12) * sin32(f(3 * ph))));
        left[i] = right[i] = f(f(b * g42) * gv);
      }
    } else if (name === 'pad') {
      const g24 = f(0.24);
      const gv = f(velNorm);
      const voice = (ph) => f(f(f(f(sin32(ph) + f(f(0.35) * sin32(f(2 * ph)))) + f(f(0.15) * sin32(f(3 * ph)))) * g24) * gv);
      for (let i = 0; i < n; i += 1) {
        left[i] = voice(f(phase[i] * f(0.997)));
        right[i] = voice(f(f(phase[i] * f(1.003)) + f(0.4)));
      }
    } else if (name === 'saw' || name === 'square') {
      const fr = midiHz(pitch);
      const odd = name === 'square';
      const maxH = Math.max(1, Math.min(odd ? 9 : 10, Math.floor(16000 / Math.max(20, fr))));
      const g = f((odd ? 0.34 : 0.28) * velNorm);
      for (let i = 0; i < n; i += 1) {
        let acc = 0;
        for (let h = 1; h <= maxH; h += odd ? 2 : 1) acc = f(acc + f(sin32(f(phase[i] * h)) / h));
        left[i] = right[i] = f(acc * g);
      }
    } else if (name === 'triangle') {
      const g = f(0.38 * velNorm);
      const k = f(2 / Math.PI);
      for (let i = 0; i < n; i += 1) left[i] = right[i] = f(f(k * f(Math.asin(sin32(phase[i])))) * g);
    } else {
      const g = f(0.38 * velNorm);
      for (let i = 0; i < n; i += 1) left[i] = right[i] = f(sin32(phase[i]) * g);
    }
  }

  const env = new Float32Array(n).fill(1);
  const nAtt = Math.min(n, Math.max(1, roundHalfEven(attS * S)));
  if (nAtt > 1) {
    const step = 1 / (nAtt - 1);
    for (let i = 0; i < nAtt - 1; i += 1) env[i] = f(i * step);
    env[nAtt - 1] = 1;
  }
  const holdIdx = Math.min(n, Math.max(nAtt, roundHalfEven(dT * S)));
  if (n > holdIdx) {
    const nRel = n - holdIdx;
    const start = env[holdIdx - 1];
    const step = nRel > 1 ? (0 - start) / (nRel - 1) : 0;
    for (let i = 0; i < nRel; i += 1) {
      const v = i === nRel - 1 && nRel > 1 ? 0 : f(start + i * step);
      env[holdIdx + i] = f(Math.pow(v, 1.5));
    }
  }
  const expr = controls && controls.expr.get(channel);
  if (expr && expr.t.length) {
    for (let i = 0; i < n; i += 1) env[i] = f(env[i] * f(interp(f(sT32 + u(i)), expr.t, expr.v, expr.v[0])));
  }
  for (let i = 0; i < n; i += 1) {
    left[i] = f(left[i] * env[i]);
    right[i] = f(right[i] * env[i]);
  }
  return { left, right };
}

// Second-order Butterworth band-pass, as scipy.signal.butter(2, [lo, hi],
// btype="bandpass", fs=sr, output="sos") designs it: bilinear transform with
// pre-warping. The engine normalises the output by its deviation, so only the
// poles matter; the zeros are (1 - z^-2) per section.
function bandPassSections(lo, hi, sr) {
  const w0 = 4 * Math.tan((Math.PI * lo) / sr);
  const w1 = 4 * Math.tan((Math.PI * hi) / sr);
  const bw = w1 - w0;
  const wo2 = w0 * w1;
  const sections = [];
  for (const sign of [1, -1]) {
    // Prototype pole with positive imaginary part, scaled by bw/2.
    const pr = (-Math.SQRT1_2 * bw) / 2;
    const pi = (Math.SQRT1_2 * bw) / 2;
    // sqrt(p^2 - wo^2)
    const zr = pr * pr - pi * pi - wo2;
    const zi = 2 * pr * pi;
    const mod = Math.hypot(zr, zi);
    let sr2 = Math.sqrt((mod + zr) / 2);
    let si2 = Math.sqrt(Math.max(0, (mod - zr) / 2));
    if (zi < 0) si2 = -si2;
    const ar = pr + sign * sr2;
    const ai = pi + sign * si2;
    // Bilinear: z = (4 + p) / (4 - p)
    const nr = 4 + ar;
    const ni = ai;
    const dr = 4 - ar;
    const di = -ai;
    const den = dr * dr + di * di;
    const qr = (nr * dr + ni * di) / den;
    const qi = (ni * dr - nr * di) / den;
    sections.push([-2 * qr, qr * qr + qi * qi]);
  }
  return sections;
}

function bandPass(noise, lo, hi, sr) {
  const n = noise.length;
  let y = Float64Array.from(noise);
  for (const [a1, a2] of bandPassSections(lo, hi, sr)) {
    let z1 = 0;
    let z2 = 0;
    for (let i = 0; i < n; i += 1) {
      const x = y[i];
      const out = x + z1;
      z1 = z2 - a1 * out;
      z2 = -x - a2 * out;
      y[i] = out;
    }
  }
  const y32 = Float32Array.from(y);
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += y32[i];
  mean /= n || 1;
  let sq = 0;
  for (let i = 0; i < n; i += 1) sq += (y32[i] - mean) ** 2;
  const div = f(f(Math.sqrt(sq / (n || 1))) + 1e-6);
  for (let i = 0; i < n; i += 1) y32[i] = f(y32[i] / div);
  return y32;
}

// One drum hit as the engine plays it for the kit synth or MIDI channel 10.
export function renderDrumHit({ pitch, velocity, sampleRate, normal }) {
  const S = sampleRate;
  const amp = (velocity / 127) ** 1.3;
  const dur = pitch === 46 || pitch === 49 || pitch === 57 ? 0.65 : 0.35;
  const n = Math.trunc(dur * S);
  const u = new Float32Array(n);
  const w = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    u[i] = f(i / S);
    w[i] = normal();
  }
  const e = (k, i) => f(Math.exp(f(f(k) * u[i])));
  const sig = new Float32Array(n);
  let pan = 0;
  if (pitch === 35 || pitch === 36) {
    const bp = bandPass(w, 1800, 4500, S);
    const c98 = f(TWO_PI * 98);
    for (let i = 0; i < n; i += 1) {
      const sweep = f(f(48 * u[i]) + f(1.25 * f(1 - e(-72, i))));
      const a = f(sin32(f(f(TWO_PI) * sweep)) * e(-8.5, i));
      const b = f(f(0.25 * sin32(f(c98 * u[i]))) * e(-26, i));
      const c = f(f(f(0.2) * bp[i]) * e(-140, i));
      sig[i] = f(f(a + b) + c);
    }
  } else if (pitch === 38 || pitch === 40) {
    const bp = bandPass(w, 900, 9500, S);
    for (let i = 0; i < n; i += 1) {
      const sweep = f(f(185 * u[i]) + f(f(0.45) * f(1 - e(-65, i))));
      const a = f(f(0.75 * sin32(f(f(TWO_PI) * sweep))) * e(-18, i));
      const b = f(f(f(0.65) * bp[i]) * e(-15, i));
      sig[i] = f(a + b);
    }
    pan = 0.05;
  } else if (pitch === 39) {
    const bp = bandPass(w, 1000, 6000, S);
    for (let i = 0; i < n; i += 1) {
      let bursts = 0;
      for (const t of [0, 0.011, 0.022, 0.036]) bursts = f(bursts + f(Math.exp(f(-90 * Math.abs(f(u[i] - f(t)))))));
      sig[i] = f(f(f(f(0.7) * bp[i]) * bursts) * e(-12, i));
    }
    pan = -0.08;
  } else if (pitch === 42 || pitch === 44) {
    const bp = bandPass(w, 6200, 14500, S);
    for (let i = 0; i < n; i += 1) sig[i] = f(bp[i] * e(-42, i));
    pan = 0.22;
  } else if (pitch === 46 || pitch === 49 || pitch === 57) {
    const bp = bandPass(w, 4800, 14000, S);
    const decay = pitch === 46 ? -8 : -4;
    for (let i = 0; i < n; i += 1) sig[i] = f(bp[i] * e(decay, i));
    pan = pitch === 49 ? -0.25 : 0.25;
  } else {
    const fr = midiHz(Math.max(36, Math.min(72, pitch))) * 1.4;
    for (let i = 0; i < n; i += 1) {
      const sweep = f(f(f(fr) * u[i]) + f(f(0.6) * f(1 - e(-40, i))));
      sig[i] = f(sin32(f(f(TWO_PI) * sweep)) * e(-12, i));
    }
    pan = (((pitch % 5) + 5) % 5 - 2) * 0.15;
  }
  const fade = (count, fn, from) => {
    if (count <= 1) return;
    const step = (Math.PI / 2) / (count - 1);
    for (let i = 0; i < count; i += 1) {
      const x = i === count - 1 ? f(Math.PI / 2) : f(i * step);
      const r = f(fn(x));
      sig[from + i] = f(sig[from + i] * f(r * r));
    }
  };
  fade(Math.min(n, Math.max(0, roundHalfEven(0.0005 * S))), (x) => sin32(x), 0);
  const nOut = Math.min(n, Math.max(0, roundHalfEven(0.02 * S)));
  fade(nOut, (x) => f(Math.cos(x)), n - nOut);
  const theta = (pan + 1) * (Math.PI / 4);
  const gl = f(f(Math.cos(theta)) * f(Math.SQRT2));
  const gr = f(f(Math.sin(theta)) * f(Math.SQRT2));
  const ga = f(amp);
  const g65 = f(0.65);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const s = f(f(sig[i] * ga) * g65);
    left[i] = f(s * gl);
    right[i] = f(s * gr);
  }
  return { left, right };
}

// Which tracks the preview can play faithfully: MIDI tracks on the built-in
// synth with no track effects and no clips. Everything else keeps the render.
export function previewSupport(track) {
  if (!track || track.kind !== 'midi') return { ok: false, reason: 'not a MIDI track' };
  const engine = track.engine || {};
  const type = engine.type || 'synth';
  if (type !== 'synth') return { ok: false, reason: (type === 'vst3' ? 'VST3' : type === 'sfz' ? 'SFZ' : type === 'paw' ? 'pawmusic' : type === 'strings' ? 'pawmusic strings' : type) + ' instrument' };
  if (Array.isArray(track.fx) ? track.fx.length : track.fx) return { ok: false, reason: 'track effects' };
  if (Array.isArray(track.clips) && track.clips.length) return { ok: false, reason: 'clips' };
  return { ok: true, reason: '', name: engine.name || 'pluck', params: engine.params || {} };
}
