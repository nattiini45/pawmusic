// The effects that move: chorus, flanger, phaser and doubler, tremolo and ring, chop and repeat.
import { h } from '/state.js';
import { menu } from './controls.js';
import { icon } from './icons.js';
import { word, fHz, signed } from './format.js';
import { metersOf, paint } from './meters.js';
import { setItem } from './store.js';
import { run, drawn, tone, renderReady } from './fx-render.js';
import { draft, choice, follow, topRow, mains, rest, picture, grid, glow, bpm, songTime } from './fx-stage.js';
import { RATE, clamp, logAt, logFrom, spread, toDb, strengths, NOTE_QUARTERS } from './fx-math.js';

// One sweep, in seconds.
const period = (d) => (d.get('sync') ? (NOTE_QUARTERS[d.spec.note.values.indexOf(d.get('note'))] * 60) / bpm() : 1 / d.get('rate_hz'));

/** The stretch of song a picture shows: the one of this length that holds the playhead. */
const shown = (length) => Math.floor(songTime() / length) * length;
const head = (length) => () => (songTime() - shown(length)) / length;

// The speed control under a picture: a fader in Hz, or note values when it runs in time.
function speed(ctx, d, label = 'Speed') {
  if (!d.get('sync')) return { name: 'rate_hz', label, format: (v) => (v < 1 ? v.toFixed(2) : v.toFixed(1)) + ' Hz' };
  const name = d.name + ' › ' + d.spec.note.label;
  const pick = menu(name + ': ' + d.get('note'), [h('span', { text: d.get('note') }), icon('chev')], d.spec.note.values.map((v) => [v, v]), (v) => d.commit({ note: v }), { cls: 'types', locked: ctx.locked });
  return { name: 'note', label, pick };
}

// Dragging a point sideways changes the speed: to the right is slower.
function drift(d, du, from) {
  if (d.get('sync')) {
    const values = d.spec.note.values;
    return { note: values[clamp(values.indexOf(from.note) + Math.round(du * 10), 0, values.length - 1)] };
  }
  return { rate_hz: d.fit('rate_hz', from.rate_hz * 2 ** (-du * 5)) };
}
const speedText = (d) => (d.get('sync') ? d.get('note') : d.get('rate_hz').toFixed(2) + ' Hz');

// ---- chorus, flanger, phaser, doubler ------------------------------------

const PICTURE_HZ = [40, 16000];
const WORDS = { flanger: 'Flanger', doubler: 'Doubler', chorus: 'Chorus', phaser: 'Phaser' };

export function chorusSection(ctx) {
  const d = draft(ctx);
  const mode = d.get('mode');
  const copies = mode === 'chorus' || mode === 'doubler';
  const seconds = () => (8 * 60) / bpm();
  const COLUMNS = 180;
  const cycles = () => {
    const start = shown(seconds());
    return Array.from({ length: COLUMNS }, (_, i) => (start + ((i + 0.5) / COLUMNS) * seconds()) / period(d));
  };
  // Where the first crest of the sweep falls, as a share of the picture: the point sits on it.
  const crest = () => {
    const length = period(d);
    const first = (((0.25 - shown(seconds()) / length) % 1) + 1) % 1;
    return clamp((first * length) / seconds(), 0.05, 0.95);
  };
  const shape = {
    id: 'shape', label: 'Speed and depth', tone: 1,
    at: () => [crest(), 0.14 + 0.72 * (d.get('depth_pct') / 100)],
    move: (du, dv, from) => ({ ...drift(d, du, from), depth_pct: d.fit('depth_pct', from.depth_pct + (dv / 0.72) * 100) }),
    text: () => speedText(d) + ' · depth ' + Math.round(d.get('depth_pct')) + '%',
  };
  const lines = (g, { w, h: hh, colour, data }) => {
    const { width, values } = data;
    let most = 5;
    for (let i = 0; i < COLUMNS; i += 1) for (let k = 0; k < 8; k += 1) most = Math.max(most, values[i * width + k]);
    const top = [10, 15, 20, 30, 40, 60, 80, 160].find((v) => v >= most) || Math.ceil(most);
    const y = (ms) => 18 + (ms / top) * (hh - 40);
    grid(g, { w, h: hh, colour }, [[w / 2, 'bar 2']]);
    for (const ms of [top / 2, top]) {
      g.strokeStyle = colour('--ch-grid');
      g.beginPath(); g.moveTo(0, y(ms)); g.lineTo(w, y(ms)); g.stroke();
    }
    g.strokeStyle = colour('--ch-curve');
    g.lineWidth = 2.5;
    g.beginPath(); g.moveTo(0, y(0)); g.lineTo(w, y(0)); g.stroke();
    const sides = [colour('--pm-tone-1'), colour('--pm-tone-2')];
    for (let v = 0; v < 4; v += 1) {
      const level = values[8 + v];
      if (!level) continue;
      for (let c = 0; c < 2; c += 1) {
        g.strokeStyle = sides[c];
        g.globalAlpha = clamp(0.25 + level, 0.25, 0.95);
        g.lineWidth = 1 + 2.2 * Math.min(1, level);
        g.beginPath();
        for (let i = 0; i < COLUMNS; i += 1) g[i ? 'lineTo' : 'moveTo']((i / (COLUMNS - 1)) * w, y(values[i * width + 2 * v + c]));
        g.stroke();
      }
    }
    g.globalAlpha = 1;
    // Named last, so the copies run behind the words.
    g.textAlign = 'right';
    g.strokeStyle = colour('--pm-plane');
    g.lineWidth = 4;
    for (const [ms, text] of [[0, 'your sound'], [top / 2, top / 2 + ' ms later'], [top, top + ' ms later']]) {
      g.strokeText(text, w - 8, y(ms) - (ms ? 3 : 5));
      g.fillText(text, w - 8, y(ms) - (ms ? 3 : 5));
    }
  };
  const notches = (g, { w, h: hh, colour, data }) => {
    const { width, values } = data;
    const bottom = hh - 16;
    const y = (hz) => bottom - logAt(hz, ...PICTURE_HZ) * bottom;
    const cell = bottom / width;
    const cut = colour('--ch-curve');
    const lift = colour('--pm-tone-1');
    for (let i = 0; i < COLUMNS; i += 1) {
      const x = (i / COLUMNS) * w;
      for (let k = 0; k < width; k += 1) {
        const db = values[i * width + k];
        if (Math.abs(db) < 0.7) continue;
        g.globalAlpha = Math.min(0.92, db < 0 ? -db / 16 : db / 12);
        g.fillStyle = db < 0 ? cut : lift;
        g.fillRect(x, bottom - (k + 1) * cell, w / COLUMNS + 0.6, cell + 0.6);
      }
    }
    g.globalAlpha = 1;
    g.fillStyle = colour('--ch-axis');
    g.textAlign = 'center';
    g.fillText('bar 2', w / 2, hh - 5);
    g.textAlign = 'right';
    g.strokeStyle = colour('--pm-plane');
    g.lineWidth = 3;
    for (const [hz, text] of [[100, '100 Hz'], [1000, '1 kHz'], [10000, '10 kHz']]) { g.strokeText(text, w - 8, y(hz) + 4); g.fillText(text, w - 8, y(hz) + 4); }
  };
  const view = picture(ctx, d, {
    label: copies ? 'Copies over two bars' : 'Frequencies taken out over two bars',
    handles: [shape],
    data: () => drawn(d.stage(), cycles()),
    key: () => shown(seconds()) + '|' + bpm(),
    draw: copies ? lines : notches,
    playhead: head(seconds()),
    caption: copies ? [h('span', { class: 'fx-key k1', text: 'Left' }), h('span', { class: 'fx-key k2', text: 'Right' }), ' copies of your sound, and how late each one is']
      : [h('span', { class: 'fx-key cut', text: 'Taken out' }), h('span', { class: 'fx-key k1', text: 'Lifted' }), ' over two bars'],
  });
  return [
    topRow(ctx, d, [choice(ctx, d, 'mode', { words: WORDS, label: 'Movement' }), follow(ctx, d)]),
    view,
    mains(ctx, d, ['amount_pct', speed(ctx, d), 'depth_pct']),
    ...rest(ctx, d),
  ];
}

// ---- tremolo and ring ------------------------------------------------------

const SHAPE_WORDS = { sine: 'Smooth', triangle: 'Triangle', square: 'Square', saw_up: 'Ramp up', saw_down: 'Ramp down' };

export function ringmodSection(ctx) {
  const d = draft(ctx);
  const ring = d.get('mode') === 'ring';
  const shapePick = () => {
    const name = d.name + ' › ' + d.spec.shape.label;
    const value = d.get('shape');
    return menu(name + ': ' + SHAPE_WORDS[value], [h('span', { text: SHAPE_WORDS[value] }), icon('chev')], d.spec.shape.values.map((v) => [v, SHAPE_WORDS[v]]), (v) => d.commit({ shape: v }), { cls: 'types', locked: ctx.locked });
  };
  const top = topRow(ctx, d, [choice(ctx, d, 'mode', { words: { tremolo: 'Tremolo', ring: 'Ring' } }), ring ? null : follow(ctx, d)]);
  if (ring) return [top, ringPicture(ctx, d), mains(ctx, d, [{ name: 'freq_hz', format: fHz }, 'depth_pct', { name: 'shape', pick: shapePick() }]), ...rest(ctx, d)];

  const seconds = () => (4 * 60) / bpm();
  const volume = () => {
    const length = Math.round(seconds() * RATE);
    const out = run(d.stage(), new Float32Array(length).fill(0.5), { bpm: bpm(), start: Math.round(shown(seconds()) * RATE) });
    return out && out.map((side) => Float32Array.from(side, (v) => v / 0.5));
  };
  // The bottom of the first dip.
  const dip = (data) => {
    if (!data) return [0.25, 0.5];
    const until = Math.min(data[0].length, Math.max(2, Math.round(period(d) * RATE)));
    let at = 0;
    for (let i = 1; i < until; i += 8) if (data[0][i] < data[0][at]) at = i;
    return [clamp(at / data[0].length, 0.04, 0.96), 0.1 + 0.8 * clamp(data[0][at], 0, 1)];
  };
  const trough = {
    id: 'dip', label: 'Speed and depth', tone: 1,
    at: dip,
    move: (du, dv, from) => ({ ...drift(d, du, from), depth_pct: d.fit('depth_pct', from.depth_pct - (dv / 0.8) * 100) }),
    text: () => speedText(d) + ' · depth ' + Math.round(d.get('depth_pct')) + '%',
  };
  const view = picture(ctx, d, {
    label: 'Volume over one bar',
    handles: [trough],
    data: volume,
    key: () => shown(seconds()) + '|' + bpm(),
    playhead: head(seconds()),
    draw: (g, { w, h: hh, colour, data }) => {
      const y = (v) => hh - 18 - 0.8 * clamp(v, 0, 1.15) * (hh - 22);
      grid(g, { w, h: hh, colour }, [1, 2, 3].map((beat) => [(beat / 4) * w, 'beat ' + (beat + 1)]));
      const trace = (side) => {
        const step = data[side].length / w;
        for (let x = 0; x <= w; x += 1) g[x ? 'lineTo' : 'moveTo'](x, y(data[side][Math.min(data[side].length - 1, Math.floor(x * step))]));
      };
      g.beginPath(); trace(0); g.lineTo(w, hh - 18); g.lineTo(0, hh - 18); g.closePath();
      g.globalAlpha *= 0.16; g.fillStyle = colour('--pm-tone-1'); g.fill(); g.globalAlpha /= 0.16;
      if (d.get('stereo_deg') > 0) {
        g.beginPath(); trace(1); g.setLineDash([4, 4]); g.strokeStyle = colour('--pm-tone-2'); g.lineWidth = 1.75; g.stroke(); g.setLineDash([]);
      }
      glow(g, colour, () => trace(0));
      g.fillStyle = colour('--ch-axis'); g.textAlign = 'left';
      g.fillText('full volume', 8, y(1) - 5);
    },
    caption: ['How loud your sound is, over one bar.'],
  });
  return [top, view, mains(ctx, d, ['depth_pct', speed(ctx, d), { name: 'shape', pick: shapePick() }]), ...rest(ctx, d)];
}

// What a single test tone becomes.
const NOTE_HZ = 440;
function ringPicture(ctx, d) {
  const LOW = 20;
  const HIGH = 16000;
  const freqs = spread(300, LOW, HIGH);
  const heard = () => {
    const x = tone(16384, NOTE_HZ, 0.25);
    const out = run(d.stage(), x, { bpm: bpm() });
    if (!out) return null;
    const read = (samples) => strengths(samples, freqs, { window: true, from: 4096, length: 12288 }).map((v) => toDb(v / (12288 * 0.0625)));
    return { after: read(out[0]), before: read(x) };
  };
  const upper = () => Math.min(HIGH, NOTE_HZ + d.get('freq_hz'));
  const handle = {
    id: 'tone', label: 'Tone', tone: 1,
    at: () => [logAt(upper(), LOW, HIGH), 0.18 + 0.66 * (d.get('depth_pct') / 100)],
    move: (du, dv, from) => ({
      freq_hz: d.fit('freq_hz', logFrom(clamp(from.at[0] + du, 0, 1), LOW, HIGH) - NOTE_HZ),
      depth_pct: d.fit('depth_pct', from.depth_pct + (dv / 0.66) * 100),
    }),
    text: () => fHz(d.get('freq_hz')) + ' · depth ' + Math.round(d.get('depth_pct')) + '%',
  };
  return picture(ctx, d, {
    label: 'What a test note becomes',
    handles: [handle],
    data: heard,
    draw: (g, { w, h: hh, colour, data }) => {
      const x = (f) => logAt(f, LOW, HIGH) * w;
      const y = (db) => 14 + clamp(-db / 48, 0, 1) * (hh - 34);
      grid(g, { w, h: hh, colour }, [[x(100), '100'], [x(1000), '1k'], [x(10000), '10k']]);
      const trace = (values) => values.forEach((v, i) => g[i ? 'lineTo' : 'moveTo'](x(freqs[i]), y(v)));
      g.beginPath(); trace(data.before); g.strokeStyle = colour('--ch-before'); g.lineWidth = 1.5; g.stroke();
      g.beginPath(); trace(data.after); g.lineTo(w, hh - 20); g.lineTo(0, hh - 20); g.closePath();
      g.globalAlpha *= 0.14; g.fillStyle = colour('--pm-tone-1'); g.fill(); g.globalAlpha /= 0.14;
      glow(g, colour, () => trace(data.after));
      g.fillStyle = colour('--ch-axis'); g.textAlign = 'center';
      g.fillText('your note', x(NOTE_HZ), 12);
      const two = [Math.abs(NOTE_HZ - d.get('freq_hz')), NOTE_HZ + d.get('freq_hz')];
      // A tone close to your note is named a line lower, so the two words stay apart.
      for (const f of two) if (f >= LOW && f <= HIGH && Math.abs(x(f) - x(NOTE_HZ)) > 12) g.fillText(fHz(f), x(f), Math.abs(x(f) - x(NOTE_HZ)) < 52 ? 25 : 12);
    },
    caption: ['A test note at 440 Hz goes in. It comes out with two new tones, one below and one above.'],
  });
}

// ---- chop and repeat ---------------------------------------------------------

const PATTERNS = { stutter: 'Stutter', repeat: 'Repeat', reverse: 'Reverse', gate: 'Gate', build: 'Build', plain: 'Plain' };

/** One step of the pattern in words. */
const stepText = (s) => (!s.play ? 'silent' : [
  s.from ? 'plays ' + s.from + (s.from === 1 ? ' step back' : ' steps back') : 'plays',
  s.repeats > 1 ? s.repeats + ' times' : '',
  s.reverse ? 'backwards' : '',
  s.pitch ? signed(s.pitch, 0) + ' semitones' : '',
  s.gate < 0.99 ? 'cut to ' + Math.round(s.gate * 100) + '%' : '',
  s.level < -0.05 || s.level > 0.05 ? signed(s.level) + ' dB' : '',
  s.cutoff < 19999 ? 'darkened to ' + fHz(s.cutoff) : '',
].filter(Boolean).join(', '));

export function chopSection(ctx) {
  const { stage, target, locked } = ctx;
  const d = draft(ctx);
  const items = () => stage.params?.steps || [];
  const beats = () => NOTE_QUARTERS[[0, 1, 2, 3, 6][d.spec.step.values.indexOf(d.get('step'))]];
  const stepSeconds = () => (beats() * 60) / bpm();
  const cycle = () => Math.floor(songTime() / (stepSeconds() * d.get('length'))) * d.get('length');
  const grid16 = h('div', { class: 'fx-steps' + (stage.bypass ? ' bypass' : ''), role: 'group', 'aria-label': d.name + ' › Steps' });
  let drawnAs = '';
  let cells = [];
  const fill = () => {
    const length = d.get('length');
    const start = cycle();
    const stamp = JSON.stringify([d.params, start]);
    if (stamp === drawnAs) return;
    const data = drawn(d.stage(), Array.from({ length }, (_, i) => start + i));
    if (!data) return;
    drawnAs = stamp;
    const steps = Array.from({ length }, (_, i) => {
      const [play, from, repeats, reverse, pitch, gate, level, cutoff] = data.values.subarray(i * data.width, (i + 1) * data.width);
      return { play: play > 0.5, from, repeats, reverse: reverse > 0.5, pitch, gate, level, cutoff };
    });
    const before = document.activeElement?.closest?.('.fx-step')?.dataset.step;
    cells = steps.map((s, i) => {
      const n = i + 1;
      const own = items().find((item) => item.step === n);
      const button = h('button', {
        type: 'button', class: 'fx-step' + (s.play ? '' : ' silent') + (i % 4 === 0 ? ' beat' : ''), 'data-step': String(n), 'data-tool-control': true, disabled: locked,
        'aria-pressed': String(s.play), 'aria-label': d.name + ' › Step ' + n + ': ' + stepText(s),
        onclick: () => {
          // Turning a step back on gives the pattern its say again, unless the step has settings of its own.
          if (!s.play && own && own.play === false && Object.keys(own).every((k) => ['id', 'step', 'play'].includes(k))) void setItem(target, stage.id, 'steps', { id: own.id, remove: true });
          else void setItem(target, stage.id, 'steps', { id: own?.id || 's' + n, step: n, play: !s.play });
        },
      },
      h('span', { class: 'fx-bars', style: '--high:' + clamp(1 + s.level / 36, 0.12, 1) + ';--wide:' + s.gate + ';--dark:' + (s.cutoff < 19999 ? 0.55 : 1) },
        Array.from({ length: s.play ? Math.min(8, s.repeats) : 1 }, () => h('i'))),
      h('span', { class: 'fx-tag', 'aria-hidden': 'true', text: !s.play ? 'off' : [s.from ? '↶' + s.from : '', s.reverse ? '◀' : '', s.pitch ? signed(s.pitch, 0) : ''].filter(Boolean).join(' ') || String(n) }));
      return button;
    });
    grid16.replaceChildren(...cells);
    if (before) cells[before - 1]?.focus({ preventScroll: true });
  };
  d.watch(fill);
  let now = -1;
  // The step that sounds now is lit; only its class changes while the song plays.
  const light = () => {
    const meters = metersOf(target, stage.id);
    const step = meters ? Math.round(meters.step) - 1 : -1;
    if (step === now) return;
    cells[now]?.classList.remove('now');
    cells[step]?.classList.add('now');
    now = step;
  };
  renderReady().then(() => { fill(); paint(grid16, () => { fill(); light(); }); });
  const pattern = () => {
    const name = d.name + ' › ' + d.spec.pattern.label;
    const value = d.get('pattern');
    return menu(name + ': ' + PATTERNS[value], [h('span', { text: PATTERNS[value] }), icon('chev')], d.spec.pattern.values.map((v) => [v, PATTERNS[v]]), (v) => d.commit({ pattern: v }), { cls: 'types fx-choice', locked });
  };
  const view = h('figure', { class: 'fx-figure' }, grid16,
    h('figcaption', { class: 'hintline' }, 'Tap a step to silence it or bring it back. ↶2 plays the sound from 2 steps before, ◀ runs backwards.'));
  return [
    topRow(ctx, d, [pattern()]),
    view,
    mains(ctx, d, ['amount_pct', { name: 'step', label: 'Step length', pick: choice(ctx, d, 'step', { menuAt: 2 }) }, { name: 'repeats', format: (v) => Math.round(v) + '×' }]),
    ...rest(ctx, d),
  ];
}
