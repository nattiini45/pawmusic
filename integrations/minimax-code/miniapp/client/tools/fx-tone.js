// The effects that colour: the playing filter, cabinets and rooms, worn media and the machine voices.
import { h, state, enc } from '/state.js';
import { slide as move, sizeOf } from '/frame.js';
import { loadSounds } from '/core-live.js';
import { menu } from './controls.js';
import { icon } from './icons.js';
import { word, fHz, signed, MINUS } from './format.js';
import { metersOf } from './meters.js';
import { run, impulse, tone } from './fx-render.js';
import { draft, choice, topRow, mains, rest, picture, grid, glow, bpm } from './fx-stage.js';
import { RATE, clamp, logAt, logFrom, spread, toDb, strengths, smooth, noteName } from './fx-math.js';

const LOW = 20;
const HIGH = 20000;
const TICKS = [[50, '50'], [100, '100'], [200, '200'], [500, '500'], [1000, '1k'], [2000, '2k'], [5000, '5k'], [10000, '10k']];
const across = (w) => (f) => logAt(f, LOW, HIGH) * w;

/** A response over the frequencies, `top` to `bottom` dB between two heights. */
const scale = (from, to, top, bottom) => (db) => from + clamp((top - db) / (top - bottom), 0, 1) * (to - from);
const trace = (g, x, y, freqs, values) => () => values.forEach((v, i) => g[i ? 'lineTo' : 'moveTo'](x(freqs[i]), y(v)));
function zero(g, w, y, colour, text) {
  g.strokeStyle = colour('--ch-zero');
  g.lineWidth = 1;
  g.beginPath(); g.moveTo(0, Math.round(y) + 0.5); g.lineTo(w, Math.round(y) + 0.5); g.stroke();
  g.fillStyle = colour('--ch-axis');
  g.textAlign = 'left';
  g.fillText(text, 8, y - 4);
}
const pick = (ctx, d, name, words) => {
  const full = d.name + ' › ' + d.spec[name].label;
  const value = d.get(name);
  const say = (v) => words?.[v] || word(v);
  return menu(full + ': ' + say(value), [h('span', { text: say(value) }), icon('chev')], d.spec[name].values.map((v) => [v, say(v)]), (v) => d.commit({ [name]: v }), { cls: 'types fx-choice', locked: ctx.locked });
};

// ---- playing filter ---------------------------------------------------------

const TYPES = { lowpass: 'Low-pass', highpass: 'High-pass', bandpass: 'Band', notch: 'Notch' };

export function filterSection(ctx) {
  const { target, stage } = ctx;
  const d = draft(ctx);
  const freqs = spread(140, LOW, HIGH);
  const cutoff = (sweep) => logFrom(sweep / 100, d.get('low_hz'), d.get('high_hz'));
  const sweepOf = (hz) => 100 * logAt(clamp(hz, LOW, HIGH), d.get('low_hz'), d.get('high_hz'));
  // What the filter does to a very quiet click with everything that moves it held still.
  const response = (sweep) => {
    const out = run({ ...d.stage(), mix: undefined }, impulse(8192, 0.01), { bpm: bpm(), params: { sweep_pct: sweep, env_oct: 0, lfo_oct: 0, spread_pct: 0 } });
    return out && strengths(out[0], freqs).map((v) => toDb(v / 0.01));
  };
  const curves = () => {
    const now = response(d.get('sweep_pct'));
    return now && { now, low: response(0), high: response(100) };
  };
  const SPAN = { top: 24, bottom: -48 };
  const height = (res) => 0.3 + 0.55 * (res / 100);
  const cut = {
    id: 'cut', label: 'Sweep and resonance', tone: 1,
    at: () => [logAt(cutoff(d.get('sweep_pct')), LOW, HIGH), height(d.get('resonance_pct'))],
    move: (du, dv, from) => ({ sweep_pct: d.fit('sweep_pct', sweepOf(logFrom(clamp(from.at[0] + du, 0, 1), LOW, HIGH))), resonance_pct: d.fit('resonance_pct', from.resonance_pct + (dv / 0.55) * 100) }),
    text: () => fHz(cutoff(d.get('sweep_pct'))) + ' · resonance ' + Math.round(d.get('resonance_pct')) + '%',
  };
  const end = (name, label, tint) => ({
    id: name, label, tone: tint, small: true,
    at: () => [logAt(d.get(name), LOW, HIGH), 0.24],
    move: (du, dv, from) => ({ [name]: d.fit(name, logFrom(clamp(from.at[0] + du, 0, 1), LOW, HIGH)) }),
    text: () => fHz(d.get(name)),
  });
  // Where the filter is while it plays.
  const marker = h('i', { class: 'fx-marker', 'aria-hidden': 'true', hidden: true });
  const view = picture(ctx, d, {
    label: 'What gets through',
    handles: [cut, end('low_hz', 'Low end of the sweep', 2), end('high_hz', 'High end of the sweep', 2)],
    marks: [marker],
    data: curves,
    key: () => bpm(),
    draw: (g, { w, h: hh, colour, data }) => {
      const x = across(w);
      const y = scale(10, hh - 16, SPAN.top, SPAN.bottom);
      grid(g, { w, h: hh, colour }, TICKS.map(([f, t]) => [x(f), t]));
      zero(g, w, y(0), colour, 'unchanged');
      const base = hh - 0.24 * hh;
      g.fillStyle = colour('--pm-tone-2');
      g.globalAlpha *= 0.14;
      g.fillRect(x(d.get('low_hz')), 0, x(d.get('high_hz')) - x(d.get('low_hz')), hh - 16);
      g.globalAlpha /= 0.14;
      g.strokeStyle = colour('--pm-tone-2');
      g.lineWidth = 2;
      g.beginPath(); g.moveTo(x(d.get('low_hz')), base); g.lineTo(x(d.get('high_hz')), base); g.stroke();
      g.setLineDash([3, 4]); g.lineWidth = 1.25; g.strokeStyle = colour('--ch-axis');
      for (const values of [data.low, data.high]) { g.beginPath(); trace(g, x, y, freqs, values)(); g.stroke(); }
      g.setLineDash([]);
      glow(g, colour, trace(g, x, y, freqs, data.now));
    },
    tick: () => {
      const meters = metersOf(target, stage.id);
      marker.hidden = !meters || !meters.cutoff_hz;
      if (!marker.hidden) move(marker, logAt(clamp(meters.cutoff_hz, LOW, HIGH), LOW, HIGH) * sizeOf(marker.parentNode).width, 0);
    },
    caption: ['The filter at its sweep point. Dashed: the two ends it moves between.'],
  });
  return [
    topRow(ctx, d, [choice(ctx, d, 'type', { words: TYPES }), pick(ctx, d, 'character', { clean: 'Clean', steep: 'Steep', ladder: 'Ladder', dirty: 'Dirty' })]),
    view,
    mains(ctx, d, ['sweep_pct', 'resonance_pct', { name: 'env_oct', label: 'Level moves it', format: (v) => signed(v) + ' oct' }]),
    ...rest(ctx, d),
  ];
}

// ---- cabinets and rooms -----------------------------------------------------

const PLACES = { small: 'Small cabinet', combo: 'Combo amp', stack: 'Big stack', speaker: 'Small speaker', room: 'Room', chamber: 'Echo chamber' };

export function cabinetSection(ctx) {
  const { stage } = ctx;
  const d = draft(ctx);
  const freqs = spread(160, LOW, HIGH);
  let sounds = null;
  let failed = false;
  const mine = () => {
    if (!stage.file) return [];
    if (sounds) return sounds;
    if (!failed) {
      loadSounds(state.raw?.sounds, (file) => '/api/audio?id=' + enc(state.songId) + '&kind=sound&name=sound&file=' + enc(file))
        .then((found) => { sounds = found; view.again(); })
        .catch(() => { failed = true; });
    }
    return null;
  };
  const LENGTH = 144000;
  const heard = () => {
    const loaded = mine();
    if (!loaded) return null;
    const out = run(d.stage(), impulse(LENGTH, 0.25), { bpm: bpm(), sounds: loaded });
    if (!out) return null;
    const response = smooth(freqs, strengths(out[0], freqs, { length: 24000 }), 1 / 6).map((v) => toDb(v / 0.25));
    const sorted = [...response].sort((a, b) => a - b);
    const middle = sorted[Math.floor(sorted.length * 0.6)];
    const tail = Array.from({ length: LENGTH / 48 }, (_, i) => {
      let power = 0;
      for (let n = i * 48; n < (i + 1) * 48; n += 1) power += out[0][n] ** 2 + out[1][n] ** 2;
      return 10 * Math.log10(power / 96 + 1e-12);
    });
    const loud = tail.reduce((most, v) => Math.max(most, v), -120);
    // Shown up to where it has fallen 60 dB.
    let last = tail.length - 1;
    while (last > 19 && tail[last] < loud - 60) last -= 1;
    return { response: response.map((v) => v - middle), tail: tail.slice(0, last + 1) };
  };
  const RESPONSE = 0.64;
  const corner = (name, label) => ({
    id: name, label, tone: 1,
    at: () => [logAt(d.get(name), LOW, HIGH), 1 - RESPONSE * 0.55],
    move: (du, dv, from) => ({ [name]: d.fit(name, logFrom(clamp(from.at[0] + du, 0, 1), LOW, HIGH)) }),
    text: () => fHz(d.get(name)),
  });
  const view = picture(ctx, d, {
    label: 'Tone and ringing',
    tall: true,
    handles: [corner('low_hz', 'Low cut'), corner('high_hz', 'High cut')],
    data: heard,
    draw: (g, { w, h: hh, colour, data }) => {
      const x = across(w);
      const split = Math.round(hh * RESPONSE);
      const y = scale(8, split - 14, 18, -30);
      grid(g, { w, h: split + 2, colour }, TICKS.map(([f, t]) => [x(f), t]));
      zero(g, w, y(0), colour, 'tone');
      glow(g, colour, trace(g, x, y, freqs, data.response));
      // Below: how it rings on after a click.
      const loud = data.tail.reduce((most, v) => Math.max(most, v), -120);
      const floor = hh - 4;
      const top = split + 8;
      g.fillStyle = colour('--pm-tone-2');
      const each = w / data.tail.length;
      data.tail.forEach((v, i) => {
        const tall = clamp((v - loud + 60) / 60, 0, 1) * (floor - top);
        g.fillRect(i * each, floor - tall, Math.max(1, each - 0.5), tall);
      });
      g.fillStyle = colour('--ch-axis');
      g.textAlign = 'right';
      const ms = data.tail.length;
      g.fillText('rings for ' + (ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s'), w - 8, top + 8);
    },
    caption: ['The line is the tone it gives. Below is how long it rings.'],
  });
  const where = stage.file
    ? h('span', { class: 'fx-file', title: stage.file, text: 'Your recording: ' + stage.file.split('/').pop() })
    : pick(ctx, d, 'source', PLACES);
  return [
    topRow(ctx, d, [where]),
    view,
    mains(ctx, d, ['distance_pct', { name: 'tilt_db', format: (v) => (v > 0.05 ? 'brighter ' : v < -0.05 ? 'darker ' : '') + Math.abs(v).toFixed(1) + ' dB' }, { name: 'length_pct', label: 'Length' }]),
    ...rest(ctx, d),
  ];
}

// ---- worn media -------------------------------------------------------------

const MEDIA = { radio: 'Radio', cassette: 'Cassette', record: 'Record', telephone: 'Phone' };
const STILL = { noise_pct: 0, wobble_pct: 0, dropouts_pct: 0, crush_pct: 0, compress_pct: 0 };

export function mediaSection(ctx) {
  const d = draft(ctx);
  const freqs = spread(160, LOW, HIGH);
  const heard = () => {
    const response = run(d.stage(), impulse(8192, 0.05), { bpm: bpm(), params: STILL });
    if (!response) return null;
    // Its own noise. It rests on silence, so next to nothing goes in.
    const silence = run(d.stage(), new Float32Array(16384).fill(1e-7), { bpm: bpm(), params: { dropouts_pct: 0, wobble_pct: 0 } });
    const noise = smooth(freqs, strengths(silence[0], freqs, { window: true, from: 4096, length: 12288 }), 1 / 2).map((v) => toDb(v / 3072));
    // How far the pitch of a steady tone is pushed, cycle by cycle.
    const steady = run(d.stage(), tone(52800, 1000, 0.25), { bpm: bpm(), params: { noise_pct: 0, dropouts_pct: 0, crush_pct: 0, compress_pct: 0, band_pct: 0 } })[0];
    const crossings = [];
    for (let i = 4800; i < steady.length - 1; i += 1) if (steady[i] < 0 && steady[i + 1] >= 0) crossings.push(i + steady[i] / (steady[i] - steady[i + 1]));
    const drift = [];
    for (let i = 0; i + 20 < crossings.length; i += 10) drift.push(1200 * Math.log2((20 * 48) / (crossings[i + 20] - crossings[i])));
    return { response: strengths(response[0], freqs).map((v) => toDb(v / 0.05)), noise, drift };
  };
  const wear = {
    id: 'wear', label: 'Wear', tone: 1,
    at: () => [0.93, 0.32 + 0.56 * (d.get('wear_pct') / 100)],
    move: (du, dv, from) => ({ wear_pct: d.fit('wear_pct', from.wear_pct + (dv / 0.56) * 100) }),
    text: () => 'Wear ' + Math.round(d.get('wear_pct')) + '%',
  };
  const view = picture(ctx, d, {
    label: 'What is left, its noise and its wobble',
    tall: true,
    handles: [wear],
    data: heard,
    draw: (g, { w, h: hh, colour, data }) => {
      const x = across(w);
      const split = hh - 52;
      const y = scale(10, split - 16, 12, -36);
      grid(g, { w, h: split, colour }, TICKS.map(([f, t]) => [x(f), t]));
      zero(g, w, y(0), colour, 'your sound');
      const hiss = scale(10, split - 16, -36, -110);
      g.beginPath(); g.moveTo(0, split - 16);
      data.noise.forEach((v, i) => g.lineTo(x(freqs[i]), hiss(v)));
      g.lineTo(w, split - 16); g.closePath();
      g.globalAlpha *= 0.34; g.fillStyle = colour('--pm-tone-2'); g.fill(); g.globalAlpha /= 0.34;
      glow(g, colour, trace(g, x, y, freqs, data.response));
      const middle = hh - 22;
      zero(g, w, middle, colour, 'pitch wobble');
      const reach = Math.max(10, ...data.drift.map(Math.abs));
      g.beginPath();
      data.drift.forEach((v, i) => g[i ? 'lineTo' : 'moveTo']((i / (data.drift.length - 1)) * w, middle - (v / reach) * 18));
      g.strokeStyle = colour('--pm-tone-1'); g.lineWidth = 1.75; g.stroke();
      g.fillStyle = colour('--ch-axis'); g.textAlign = 'right';
      g.fillText('± ' + Math.round(reach) + ' cents over 1 s', w - 8, hh - 3);
    },
    caption: ['Line: what gets through. Filled: the noise it adds.'],
  });
  return [
    topRow(ctx, d, [choice(ctx, d, 'kind', { words: MEDIA })]),
    view,
    mains(ctx, d, ['wear_pct', 'noise_pct', 'wobble_pct']),
    ...rest(ctx, d),
  ];
}

// ---- machine voices ----------------------------------------------------------

const VOICES = { vocoder: 'Vocoder', formant: 'Formant', talkbox: 'Talkbox', robot: 'Robot' };
const CHORDS = { one: [0], fifth: [0, 7], octave: [0, 12], minor: [0, 3, 7], major: [0, 4, 7] };

// A stand-in voice: a buzz through two mouth resonances.
function voice(length) {
  const low = [0, 0];
  const high = [0, 0];
  return Float32Array.from({ length }, (_, i) => {
    const buzz = 2 * ((120 * i) / RATE % 1) - 1;
    const ring = (s, hz) => {
      const r = 0.985;
      const y = buzz + 2 * r * Math.cos((2 * Math.PI * hz) / RATE) * s[0] - r * r * s[1];
      s[1] = s[0];
      s[0] = y;
      return y * (1 - r);
    };
    return 0.3 * (ring(low, 500) + 0.7 * ring(high, 1500));
  });
}

export function vocoderSection(ctx) {
  const { target, stage } = ctx;
  const d = draft(ctx);
  const freqs = spread(220, 60, 12000);
  const said = voice(36000);
  const keyed = () => d.get('carrier') === 'key';
  const read = (x) => smooth(freqs, strengths(x, freqs, { window: true, from: 16000, length: 16384 }), 1 / 2);
  let before = null;
  const heard = () => {
    // The picture plays the built-in synth, also when another track is the synth.
    const out = run(d.stage(), said, { bpm: bpm(), params: { carrier: 'notes', sibilance_pct: 0 } });
    if (!out) return null;
    before = before || read(said);
    const after = smooth(freqs, read(out[0]), 1 / 3);
    const lines = strengths(out[0], freqs, { window: true, from: 16000, length: 16384 });
    const most = (values) => Math.max(1e-9, ...values);
    const top = most(after);
    const own = most(before);
    return { before: before.map((v) => toDb(v / own)), after: after.map((v) => toDb(v / top)), lines: lines.map((v) => toDb(v / top) - 6) };
  };
  const at = () => 1000 * 2 ** (d.get('formant_st') / 12);
  const mouth = {
    id: 'formant', label: 'Formant', tone: 1,
    at: () => [logAt(at(), 60, 12000), 0.86],
    move: (du, dv, from) => ({ formant_st: d.fit('formant_st', 12 * Math.log2(logFrom(clamp(from.at[0] + du, 0, 1), 60, 12000) / 1000)) }),
    text: () => 'Mouth ' + signed(d.get('formant_st')) + ' semitones',
  };
  const unvoiced = h('span', { class: 'fx-hiss', text: 'hiss passing', hidden: true });
  const view = picture(ctx, d, {
    label: 'A test voice and what comes out',
    handles: [mouth],
    data: heard,
    tick: () => {
      const meters = metersOf(target, stage.id);
      unvoiced.hidden = !meters || !(meters.unvoiced > 0.5);
    },
    draw: (g, { w, h: hh, colour, data }) => {
      const x = (f) => logAt(f, 60, 12000) * w;
      const y = scale(10, hh - 20, 6, -42);
      grid(g, { w, h: hh, colour }, [[x(100), '100'], [x(1000), '1k'], [x(10000), '10k']]);
      g.beginPath(); trace(g, x, y, freqs, data.before)(); g.lineTo(w, hh - 16); g.lineTo(0, hh - 16); g.closePath();
      g.fillStyle = colour('--ch-before'); g.globalAlpha *= 0.6; g.fill(); g.globalAlpha /= 0.6;
      g.beginPath(); trace(g, x, y, freqs, data.lines)();
      g.strokeStyle = colour('--pm-tone-1'); g.lineWidth = 1; g.stroke();
      glow(g, colour, trace(g, x, y, freqs, data.after));
      // The point stands for the whole shape: drag it and the mouth changes size.
      g.strokeStyle = colour('--pm-tone-1'); g.setLineDash([3, 4]);
      g.beginPath(); g.moveTo(x(at()), 0.14 * hh); g.lineTo(x(at()), hh - 16); g.stroke(); g.setLineDash([]);
    },
    caption: ['Grey: a test voice. Orange: what comes out. Line: its shape.'],
  });
  const root = Number(d.get('note'));
  const playing = stage.notes_from ? 'Plays the notes of ' + stage.notes_from
    : stage.notes?.length ? 'Plays its own notes'
      : keyed() ? 'Plays through the track it listens to' : 'Holds ' + CHORDS[d.get('chord')].map((step) => noteName(root + step)).join(' + ');
  view.querySelector('figcaption').append(' ', h('span', { class: 'fx-notes', text: playing }), ' ', unvoiced);
  return [
    topRow(ctx, d, [choice(ctx, d, 'voice', { words: VOICES })]),
    view,
    mains(ctx, d, ['clarity_pct', { name: 'formant_st', format: (v) => signed(v) + ' st' }, 'breath_pct']),
    ...rest(ctx, d, { listens: keyed() }),
  ];
}
