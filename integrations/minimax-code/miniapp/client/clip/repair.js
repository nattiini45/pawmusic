// The Repair tab of the clip view: what is wrong in the recording, the repairs
// the clip keeps, and a spectrum picture to paint sounds out of. Every change is
// the clip.edit call an agent makes; every sound heard here is printed by the core.
import { h, enc, clamp } from '/state.js';
import { menu, toggle, pill, row, iconButton, check } from '/tools/controls.js';
import { icon } from '/tools/icons.js';
import { getJson } from '/api.js';
import { live } from '/live.js';
import { seek } from '/playback.js';
import { floatWav } from '/clip/core.js';
import { TITLE, drawGrid } from '/clip/wave.js';
import { KEYS_W } from '/clip/notes.js';

const RATE = 48000;
const SIZE = 2048;
// The window for the lows: long enough that they are lines, not blocks.
const LONG = 8192;
// Under the bar numbers, the lane where found problems are numbered.
const LANE_H = 20;
const TOP = TITLE + LANE_H;
// The quietest and loudest level the picture tells apart, in dB of a full-scale sine.
const QUIET_DB = -96;
const LOUD_DB = -16;
const LOW_HZ = 30;
const HIGH_HZ = 22000;
// The stretch of recording the picture reads at once.
const WINDOW_S = 60;
const SHOWN = 30;

const st = {
  key: '',
  found: null,
  finding: false,
  audio: null,
  asked: '',
  image: null,
  imageKey: '',
  box: null,
  drag: null,
  chosen: null,
  hits: [],
  catalogue: null,
  wanted: ['declip', 'hum', 'denoise', 'clicks'],
};
// What can be looked for. Finger squeaks only make sense on a guitar, so they are off until asked.
const LOOKS = [['declip', 'Clipped peaks'], ['hum', 'Mains hum'], ['denoise', 'Steady noise'], ['clicks', 'Clicks'], ['guitar', 'Finger squeaks']];
const sure = (confidence) => (confidence >= 0.75 ? 'sure' : confidence >= 0.5 ? 'likely' : 'unsure');
let api = null;
let speaker = null;
let playing = null;

export function initRepair(hooks) {
  api = hooks;
  document.head.append(h('link', { rel: 'stylesheet', href: '/clip/repair.css' }));
}

const where = () => 'id=' + enc(api.view.songId) + '&track=' + enc(api.view.track) + '&clip=' + enc(api.chosen().id);
const keyOf = (clip) => JSON.stringify([api.view.songId, api.view.track, clip.id, clip.repair ?? null]);
const item = () => api.shapes().find((entry) => entry.clip.id === api.chosen()?.id);
const label = (kind) => st.catalogue?.find((tool) => tool.tool === kind)?.label || kind;
const clock = (s) => Math.floor(s / 60) + ':' + (s % 60).toFixed(2).padStart(5, '0');
const hz = (f) => (f >= 1000 ? Number((f / 1000).toFixed(1)) + ' kHz' : Math.round(f) + ' Hz');

// Forgets what was read once the clip or its repairs change.
function current(clip) {
  const key = keyOf(clip);
  if (key === st.key) return;
  Object.assign(st, { key, found: null, finding: false, audio: null, asked: '', box: null, drag: null, chosen: null, hits: [] });
}

async function catalogue() {
  if (st.catalogue) return;
  st.catalogue = (await getJson('/api/clip/repairs')).tools;
  api.rows();
}

async function look(clip) {
  if (st.finding || st.found) return;
  st.finding = true;
  const key = st.key;
  const wanted = st.wanted.join(',');
  const stale = () => key !== st.key || wanted !== st.wanted.join(',');
  try {
    const found = wanted ? (await getJson('/api/clip/problems?' + where() + '&tools=' + wanted)).problems : [];
    if (stale()) return;
    st.found = found;
  } catch (error) {
    if (stale()) return;
    st.found = [];
    api.say(error.message);
  }
  st.finding = false;
  api.rows();
  api.draw();
}

// ---- hearing -----------------------------------------------------------------

async function excerpt(query) {
  const info = await getJson('/api/clip/listen?' + where() + query);
  const res = await fetch('/api/clip/audio?id=' + enc(api.view.songId) + '&file=' + enc(info.file));
  if (!res.ok) throw new Error('The excerpt could not be read.');
  return { ...info, samples: floatWav(await res.arrayBuffer()) };
}

function stop() {
  if (playing) playing.stop();
  playing = null;
}

async function hear(what, { step, add, from, to } = {}) {
  stop();
  let query = '&hear=' + what;
  if (step) query += '&step=' + enc(step);
  if (add) query += '&add=' + enc(JSON.stringify(add));
  if (from !== undefined) query += '&from=' + Math.max(0, from).toFixed(4) + '&to=' + to.toFixed(4);
  api.say('Preparing the sound\u2026');
  try {
    const part = await excerpt(query);
    if (part.peak_dbfs === null) return api.say(what === 'removed' ? 'Nothing is taken out here.' : 'This stretch is silent.');
    const ctx = live.ctx || (speaker ||= new AudioContext({ sampleRate: RATE }));
    await ctx.resume();
    const frames = part.samples.length / 2;
    const buffer = ctx.createBuffer(2, frames, RATE);
    for (let c = 0; c < 2; c += 1) {
      const out = buffer.getChannelData(c);
      for (let i = 0; i < frames; i += 1) out[i] = part.samples[2 * i + c];
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start();
    playing = source;
    api.say((what === 'removed' ? 'Playing only what is taken out, ' : 'Playing, ') + 'peak ' + part.peak_dbfs + ' dB.');
  } catch (error) {
    api.say(error.message);
  }
}

// ---- changing ----------------------------------------------------------------

const send = (fields, why) => void api.send([{ op: 'repair', clip: api.chosen().id, ...fields }], why);

// Kept passages of one tool gather in one step, so the list stays short.
function keep(step) {
  const list = step.params.only ? 'only' : step.params.regions ? 'regions' : '';
  const rest = (params) => JSON.stringify(Object.entries(params).filter(([name]) => name !== list).sort());
  const held = list && (api.chosen().repair || []).find((s) => s.tool === step.tool && s.on !== false && s.params?.[list] && rest(s.params) === rest(step.params));
  const why = 'Repaired: ' + label(step.tool);
  if (held) send({ id: held.id, set: { params: { [list]: [...held.params[list], ...step.params[list]] } } }, why);
  else send({ add: step }, why);
}

// One row in the look of the other tools under the picture.
function tool(name, { on, meta, switcher, control, chips = [], below, all, key = name }) {
  return h(
    'section',
    { class: 'tool' + (on === false ? ' is-off' : ''), 'aria-label': key, 'data-row': key },
    h(
      'div',
      { class: 'tool-head clip-row' },
      switcher || h('span', { class: 'clip-gap' }),
      h('div', { class: 'th-title' }, h('h3', { text: name }), meta ? h('span', { class: 'clip-meta', text: meta }) : null),
      control || h('div', { class: 'clip-main' }),
      h('div', { class: 'clip-auto' }, chips.filter(Boolean)),
    ),
    below || null,
    all ? h('div', { class: 'all-block' }, all) : null,
  );
}

const main = (...items) => h('div', { class: 'clip-main' }, items);

function lookFor(kind, wanted) {
  st.wanted = LOOKS.map(([name]) => name).filter((name) => (name === kind ? wanted : st.wanted.includes(name)));
  Object.assign(st, { found: null, finding: false, chosen: null, hits: [] });
  api.rows();
  api.draw();
}

const looks = () => h(
  'div',
  { class: 'repair-looks' },
  h('span', { class: 'clip-meta', text: 'Look for' }),
  LOOKS.map(([kind, name]) => h('span', { class: 'repair-look' }, check('Look for ' + name, st.wanted.includes(kind), { change: (on) => lookFor(kind, on) }), h('span', { text: name }))),
);

// What a found problem is called, and where it stands in the song.
function called(p) {
  const n = p.places.length;
  if (p.tool === 'clicks') return p.step.params.kind === 'crackle' ? 'Crackle' : n + (n === 1 ? ' click' : ' clicks');
  if (p.tool === 'declip') return 'Clipped peaks';
  if (p.tool === 'hum') return 'Mains hum, ' + p.step.params.base + ' Hz';
  if (p.tool === 'denoise') return p.left_db === undefined ? 'Steady noise' : 'Noise left after repair';
  if (p.tool === 'guitar') return 'Finger squeak';
  return label(p.tool);
}

const whole = (p, shape) => p.at <= shape.from + 0.5 && p.end >= shape.to - 0.5;
const trimmed = (p, shape) => p.end < shape.from || p.at > shape.to;
const songAt = (shape, t) => shape.toSong(clamp(t, shape.from, shape.to));

function stands(p) {
  const shape = item()?.shape;
  if (!shape) return clock(p.at);
  if (trimmed(p, shape)) return 'trimmed off the clip';
  if (whole(p, shape)) return 'whole clip';
  const first = api.place(songAt(shape, p.at));
  const last = api.place(songAt(shape, p.end));
  return p.end - p.at > 1 && last !== first ? first + ' to ' + last : first;
}

// One problem is chosen in the list and in the picture together. From the list
// the picture moves to it; from the picture the list does.
function choose(index, from) {
  st.chosen = index;
  const p = st.found[index];
  const shape = item()?.shape;
  if (from === 'list' && shape && !trimmed(p, shape)) {
    if (!whole(p, shape)) api.show(songAt(shape, p.at), songAt(shape, p.end));
    seek(Math.max(0, songAt(shape, p.at) - 0.25));
  }
  api.rows();
  api.draw();
  const picture = document.querySelector('#clip-view .clip-picture');
  if (from === 'list') {
    // Far down the list the picture is out of sight: bring it back to show where this is.
    const seen = picture.getBoundingClientRect();
    if (Math.min(seen.bottom, innerHeight) - Math.max(seen.top, 0) < seen.height / 2) picture.scrollIntoView({ block: 'nearest' });
    return;
  }
  const row = document.querySelector('#clip-view .repair-item[data-problem="' + index + '"]');
  const list = row?.parentElement;
  if (!list) return;
  // A list that scrolls by itself moves inside; one laid out in full moves the page or the sheet.
  if (list.scrollHeight > list.clientHeight) list.scrollTop = row.offsetTop - list.clientHeight / 2 + row.offsetHeight / 2;
  else row.scrollIntoView({ block: 'nearest' });
}

function problemRow(p, i, off) {
  const n = i + 1;
  const span = { from: p.at - 0.5, to: p.end + 0.5 };
  const name = called(p);
  const where = stands(p);
  const on = st.chosen === i;
  return h(
    'div',
    { class: 'repair-item' + (on ? ' is-chosen' : ''), 'data-problem': String(i) },
    h(
      'button',
      { type: 'button', class: 'repair-name', 'aria-pressed': String(on), 'aria-label': 'Show problem ' + n + ': ' + name + ', ' + where, title: p.text, onclick: () => choose(i, 'list') },
      h('span', { class: 'repair-no', text: String(n) }),
      h('span', { class: 'repair-words' }, h('b', { text: name }), h('span', { class: 'clip-meta', text: p.left_db === undefined ? where + ' \u00b7 ' + sure(p.confidence) : -p.left_db + ' dB below full scale' })),
    ),
    h(
      'div',
      { class: 'repair-acts' },
      pill('Hear it', () => void hear('after', span), { label: 'Hear it, problem ' + n }),
      pill('Hear what goes', () => void hear('removed', { ...span, add: p.step }), { label: 'Hear what goes, problem ' + n }),
      pill('Repair this', () => keep(p.step), { label: 'Repair this, problem ' + n, locked: off }),
    ),
  );
}

function foundRow(all) {
  const choose = all ? looks() : null;
  if (!st.found) return tool('Found', { meta: 'Looking through the recording\u2026', all: choose });
  if (!st.found.length) return tool('Found', { meta: st.wanted.length ? 'Nothing found' : 'Nothing to look for', all: choose });
  const off = api.locked();
  const items = st.found.slice(0, SHOWN).map((p, i) => problemRow(p, i, off));
  if (st.found.length > SHOWN) items.push(h('span', { class: 'clip-meta', text: st.found.length - SHOWN + ' more appear as these are repaired.' }));
  // What a noise repair left is listed, but is not one more problem.
  const count = st.found.filter((p) => p.left_db === undefined).length;
  return tool('Found', {
    meta: count ? count + (count === 1 ? ' problem' : ' problems') : 'No other problems',
    control: main(h('span', { class: 'clip-meta', text: 'Repair this adds a repair below. Undo takes it back.' })),
    below: h('div', { class: 'repair-list' }, items),
    all: choose,
  });
}

const stepOf = (control) => (control.name.endsWith('_hz') || control.unit === 'ms' ? 1 : control.unit === 'dB' ? 0.5 : control.unit === 's' ? 0.001 : control.max - control.min >= 5 ? 0.1 : 0.01);

// The core's table entry in the shape the shared controls read.
const specOf = (control) => ({
  ...control,
  scale: control.values ? 'choice' : typeof control.default === 'boolean' ? 'switch' : 'linear',
  step: stepOf(control),
});

function settings(step, entry) {
  return h(
    'div',
    { class: 'all-grid clip-all' },
    h('p', { class: 'muted repair-help', text: entry.help }),
    entry.controls.map((control) => row(specOf(control), step.params || {}, {
      label: control.label + ' of ' + step.id,
      locked: api.locked(),
      commit: (v) => send({ id: step.id, set: { params: { [control.name]: v } } }, 'Set ' + control.label.toLowerCase()),
    })),
  );
}

function stepRow(step, i, all) {
  const off = api.locked();
  const entry = st.catalogue?.find((t) => t.tool === step.tool);
  const places = step.params?.only?.length || step.params?.regions?.length;
  const on = step.on !== false;
  const meta = [step.id, step.from ? 'from ' + step.from : '', places ? places + (places === 1 ? ' place' : ' places') : '', on ? '' : 'off'].filter(Boolean).join(' \u00b7 ');
  return tool(label(step.tool), {
    key: 'Repair ' + step.id,
    on,
    meta,
    switcher: toggle('Repair ' + step.id + ', on or off', icon('power'), on, {
      cls: 'power',
      locked: off,
      change: (wanted) => send({ id: step.id, set: { on: wanted } }, wanted ? 'Switched a repair on' : 'Switched a repair off'),
    }),
    control: main(
      pill('Hear result', () => void hear('after', { step: step.id }), { label: 'Hear result, ' + step.id }),
      pill('Hear what goes', () => void hear('removed', { step: step.id }), { label: 'Hear what goes, ' + step.id }),
    ),
    chips: [iconButton('x', 'Remove ' + step.id, () => send({ id: step.id, remove: true }, 'Removed a repair'), { locked: off })],
    all: all && entry ? settings(step, entry) : null,
  });
}

function addRow() {
  if (!st.catalogue) return tool('Add a repair', { meta: 'Reading the repair tools\u2026' });
  const items = st.catalogue.filter((t) => t.tool !== 'paint').flatMap((t) =>
    t.reference ? api.otherTracks().map((id) => [t.tool + ':' + id, 'Bleed from ' + id, undefined, t.help]) : [[t.tool, t.label, undefined, t.help]]);
  return tool('Add a repair', {
    meta: 'Repairs run in order',
    control: main(menu('Add a repair', [icon('plus'), h('span', { text: 'Add a repair' })], items, (value) => {
      const cut = value.indexOf(':');
      const kind = cut < 0 ? value : value.slice(0, cut);
      const add = { tool: kind, params: {}, ...(cut < 0 ? {} : { from: value.slice(cut + 1) }) };
      send({ add }, 'Added: ' + label(kind));
    }, { cls: 'types clip-chip-menu', locked: api.locked() })),
  });
}

function paintRow() {
  if (!st.box) return tool('Paint out', { meta: 'Drag across the picture' });
  const { t0, t1, lo_hz: lo, hi_hz: hi } = st.box;
  const off = api.locked();
  const region = { t0, t1, lo_hz: lo, hi_hz: hi };
  const paint = (mode) => ({ tool: 'paint', params: { mode, regions: [region] } });
  const span = { from: t0 - 0.5, to: t1 + 0.5 };
  const shape = item()?.shape;
  return tool('Paint out', {
    meta: (shape ? api.place(songAt(shape, t0)) : clock(t0)) + ', ' + (t1 - t0).toFixed(2) + ' s, ' + hz(lo) + ' to ' + hz(hi),
    control: main(
      pill('Hear what would go', () => void hear('removed', { ...span, add: paint('remove') })),
      pill('Fill from around', () => keep(paint('fill')), { locked: off }),
      pill('Take out', () => keep(paint('remove')), { locked: off }),
      pill('Turn down', () => keep(paint('lower')), { locked: off }),
      pill('This is only noise', () => send({ add: { tool: 'denoise', params: { learn: [t0, t1] } } }, 'Learned the noise and cleaned it'), { locked: off }),
      pill('Clear', () => {
        st.box = null;
        api.rows();
        api.draw();
      }),
    ),
  });
}

export function repairRows({ clip, all }) {
  current(clip);
  void catalogue();
  void look(clip);
  return [paintRow(), foundRow(all), ...(clip.repair || []).map((step, i) => stepRow(step, i, all)), addRow()];
}

// ---- the picture -------------------------------------------------------------

// The sound stands between the marker lane and the bottom edge, low notes at the bottom.
const rowHz = (y, height) => LOW_HZ * (HIGH_HZ / LOW_HZ) ** (1 - (y - TOP) / (height - TOP));
const hzRow = (f, height) => TOP + (height - TOP) * (1 - Math.log(f / LOW_HZ) / Math.log(HIGH_HZ / LOW_HZ));

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j |= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const wr = Math.cos((2 * Math.PI) / len);
    const wi = -Math.sin((2 * Math.PI) / len);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k += 1) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
      }
    }
  }
}

// Reads the stretch of repaired recording under the picture when it moved out of what was read.
function read(entry, width, view) {
  const { shape } = entry;
  const second = (px) => shape.toRecording(clamp(view.scroll + px / view.pps, shape.start, shape.end));
  const a = second(0);
  const b = Math.min(second(width - KEYS_W), a + WINDOW_S);
  const held = st.audio;
  if (held && held.a <= a + 0.01 && held.b >= b - 0.01) return;
  const from = Math.max(shape.from, Math.floor(a / 20) * 20);
  const to = Math.min(shape.to, from + WINDOW_S);
  const asked = st.key + from + ':' + to;
  if (st.asked === asked) return;
  st.asked = asked;
  excerpt('&hear=after&from=' + from.toFixed(4) + '&to=' + to.toFixed(4)).then((part) => {
    if (st.asked !== asked) return;
    const mono = new Float32Array(part.samples.length / 2);
    for (let i = 0; i < mono.length; i += 1) mono[i] = 0.5 * (part.samples[2 * i] + part.samples[2 * i + 1]);
    st.audio = { a: part.from_s, b: part.from_s + part.seconds, mono, asked };
    api.draw();
  }, (error) => api.say(error.message));
}

function rgb(color) {
  const dot = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  dot.fillStyle = color;
  dot.fillRect(0, 0, 1, 1);
  return dot.getImageData(0, 0, 1, 1).data;
}

// One colour from nothing to loud: quiet sinks into the lane, then the track's
// colour fills in, and the loudest glows (towards white on dark, ink on light).
function ramp(colors) {
  const bed = rgb(colors.bed);
  const dark = 0.2126 * bed[0] + 0.7152 * bed[1] + 0.0722 * bed[2] < 128;
  const tone = rgb(colors.tone);
  const glow = dark ? [255, 250, 240] : rgb(colors.text);
  const stops = [[0, 0, 0], [0.22, 0, 0], [0.42, 0.2, 0], [0.62, 0.62, 0], [0.76, 1, 0], [1, 1, dark ? 0.85 : 0.7]];
  const table = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i += 1) {
    const t = i / 255;
    const k = stops.findIndex((s) => s[0] >= t);
    const [t1, a1, m1] = stops[Math.max(1, k)];
    const [t0, a0, m0] = stops[Math.max(1, k) - 1];
    const u = (t - t0) / (t1 - t0);
    const mixed = m0 + (m1 - m0) * u;
    for (let c = 0; c < 3; c += 1) table[4 * i + c] = tone[c] + (glow[c] - tone[c]) * mixed;
    table[4 * i + 3] = 255 * (a0 + (a1 - a0) * u);
  }
  return { table, dark };
}

// The spectrum around one sample, in dB.
function analyser(mono, size) {
  const window = new Float32Array(size).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
  const re = new Float32Array(size);
  const im = new Float32Array(size);
  const power = new Float64Array(size / 2 + 1);
  const db = new Float32Array(size / 2 + 1);
  const full = (size * size) / 16;
  return (centre) => {
    const at = centre - size / 2;
    for (let i = 0; i < size; i += 1) {
      re[i] = (mono[at + i] || 0) * window[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k <= size / 2; k += 1) {
      power[k] = (re[k] * re[k] + im[k] * im[k]) / full;
      db[k] = 10 * Math.log10(power[k] + 1e-20);
    }
    return { power, db };
  };
}

// The level one pixel row shows. Where a row is narrower than a bin it runs
// smoothly between the bins; where it spans several, the strong ones lead.
function level({ power, db }, size, lo, hi, centre) {
  const a = (lo * size) / RATE;
  const b = (hi * size) / RATE;
  if (b - a <= 1) {
    const x = (centre * size) / RATE;
    const i = Math.min(db.length - 3, Math.max(1, Math.floor(x)));
    const t = x - i;
    const [p, q, r, s] = [db[i - 1], db[i], db[i + 1], db[i + 2]];
    return q + 0.5 * t * (r - p + t * (2 * p - 5 * q + 4 * r - s + t * (3 * (q - r) + s - p)));
  }
  let sum = 0;
  let weight = 0;
  for (let k = Math.max(0, Math.round(a)); k <= Math.min(power.length - 1, Math.round(b)); k += 1) {
    const share = Math.max(0, Math.min(b, k + 0.5) - Math.max(a, k - 0.5));
    sum += share * power[k] ** 3;
    weight += share;
  }
  return (10 / 3) * Math.log10(sum / (weight || 1) + 1e-60);
}

function picture(entry, width, height, view) {
  const key = [st.audio.asked, view.scroll, view.pps, width, height, view.colors.bed, view.colors.tone].join('|');
  if (st.imageKey === key) return st.image;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const image = canvas.getContext('2d').createImageData(width, height);
  const { table, dark } = ramp(view.colors);
  const { shape } = entry;
  const { mono, a } = st.audio;
  const whole = height + TOP;
  const rows = Array.from({ length: height }, (_, y) => {
    const centre = rowHz(y + TOP + 0.5, whole);
    // The long window below 250 Hz, the short one above 700 Hz, a blend between.
    const low = clamp(Math.log(700 / centre) / Math.log(700 / 250), 0, 1);
    return { lo: rowHz(y + TOP + 1, whole), hi: rowHz(y + TOP, whole), centre, low };
  });
  const short = analyser(mono, SIZE);
  const long = analyser(mono, LONG);
  const sample = (px) => Math.round((shape.toRecording(clamp(view.scroll + px / view.pps, shape.start, shape.end)) - a) * RATE);
  // The lows change slowly, so they are read every 20 ms and blended between.
  const hop = Math.max(1, Math.round(0.02 * view.pps));
  const lows = new Map();
  const lowAt = (px) => {
    let found = lows.get(px);
    if (!found) {
      const spectrum = long(sample(px));
      found = Float32Array.from(rows, (row) => (row.low ? level(spectrum, LONG, row.lo, row.hi, row.centre) : 0));
      lows.set(px, found);
    }
    return found;
  };
  for (let px = 0; px < width; px += 1) {
    const s = view.scroll + px / view.pps;
    if (s < shape.start || s > shape.end) continue;
    const spectrum = short(sample(px));
    const before = lowAt(px - (px % hop));
    const after = lowAt(px - (px % hop) + hop);
    const u = (px % hop) / hop;
    for (let y = 0; y < height; y += 1) {
      const row = rows[y];
      let db = row.low < 1 ? level(spectrum, SIZE, row.lo, row.hi, row.centre) : 0;
      if (row.low) db += row.low * (before[y] + (after[y] - before[y]) * u - db);
      const i = 4 * Math.round(255 * clamp((db - QUIET_DB) / (LOUD_DB - QUIET_DB), 0, 1));
      image.data.set(table.subarray(i, i + 4), 4 * (y * width + px));
    }
  }
  canvas.getContext('2d').putImageData(image, 0, 0);
  st.image = canvas;
  st.imageKey = key;
  st.dark = dark;
  return canvas;
}

// The frequency scale in the left margin, like the keys beside the notes.
function scale(ctx, width, height, colors) {
  ctx.fillStyle = colors.bed;
  ctx.fillRect(0, 0, KEYS_W, height);
  ctx.font = '10px ' + colors.mono;
  ctx.textAlign = 'right';
  let last = Infinity;
  for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
    const y = Math.round(hzRow(f, height));
    if (last - y < 18 || y < TOP + 6) continue;
    last = y;
    ctx.fillStyle = colors.subtle;
    ctx.fillText(f >= 1000 ? f / 1000 + 'k' : String(f), KEYS_W - 7, y + 3);
    ctx.globalAlpha = 0.5;
    ctx.fillRect(KEYS_W - 4, y, 4, 1);
    ctx.globalAlpha = 0.09;
    ctx.fillStyle = colors.text;
    ctx.fillRect(KEYS_W, y, width - KEYS_W, 1);
    ctx.globalAlpha = 1;
  }
  ctx.textAlign = 'left';
  ctx.fillStyle = colors.subtle;
  ctx.fillText('Hz', 8, TOP - 7);
  ctx.globalAlpha = 0.5;
  ctx.fillRect(KEYS_W, TOP, width - KEYS_W, 1);
  ctx.fillRect(KEYS_W - 1, 0, 1, height);
  ctx.globalAlpha = 1;
}

// How much of each pixel column the stretches cover, averaged over its neighbours, so their edges fade
// instead of standing as blocks: [column, share] for every column the shading reaches.
const SOFT = 14;
function softened(spans, from, to) {
  const cover = new Float32Array(Math.max(0, Math.ceil(to - from)) + 1);
  for (const [a, b] of spans) {
    for (let k = Math.max(0, Math.floor(a - from)); k < Math.min(cover.length, b - from); k += 1) cover[k] = 1;
  }
  const blur = (values) => {
    const sums = new Float64Array(values.length + 1);
    values.forEach((v, i) => { sums[i + 1] = sums[i] + v; });
    // The picture's own edges stay as dark as the stretch that reaches them.
    return values.map((_, i) => {
      const lo = Math.max(0, i - SOFT / 2);
      const hi = Math.min(values.length, i + SOFT / 2 + 1);
      return (sums[hi] - sums[lo]) / (hi - lo);
    });
  };
  const out = [];
  blur(blur(cover)).forEach((share, k) => { if (share > 0.01) out.push([from + k, share]); });
  return out;
}

// Every found problem at its place: a hairline for each click, a band at each
// hum frequency, shading where noise or clipping is, and its number in the lane.
function marks(ctx, width, height, view, shape) {
  st.hits = [];
  if (!st.found) return;
  const { colors } = view;
  const x = (t) => KEYS_W + (songAt(shape, t) - view.scroll) * view.pps;
  const shown = st.found.slice(0, SHOWN).map((p, i) => ({ p, i })).filter(({ p }) => !trimmed(p, shape))
    .sort((a, b) => Math.max(a.p.at, shape.from) - Math.max(b.p.at, shape.from));
  const deep = height - TOP;
  const fill = (alpha, ...rect) => {
    ctx.globalAlpha = alpha;
    ctx.fillRect(...rect);
  };
  let taken = KEYS_W + 2;
  ctx.save();
  for (const { p, i } of shown) {
    const on = st.chosen === i;
    const places = p.places.filter(([a, b]) => b >= shape.from && a <= shape.to);
    const left = x(Math.max(p.at, shape.from));
    const long = x(p.end) - left;
    // Out of the stretch shown, it has no number at the edge.
    if (left > width || left + long < KEYS_W) continue;
    const lines = [];
    const bands = [];
    ctx.fillStyle = colors.text;
    if (p.tool === 'hum') {
      for (const f of (p.hz || []).filter((f) => f < HIGH_HZ).slice(0, 8)) {
        const y = hzRow(f, height);
        fill(on ? 0.24 : 0.07, left, y - 4, long, 9);
        // Dashed, so the mark is never read as a sound.
        ctx.globalAlpha = on ? 1 : 0.6;
        for (let at = left; at < left + long; at += 11) ctx.fillRect(at, Math.round(y), Math.min(6, left + long - at), on ? 2 : 1);
        bands.push(y);
      }
    } else if (p.tool === 'denoise' || p.tool === 'declip') {
      const spans = (p.tool === 'declip' ? [[p.at, p.end]] : places).map(([a, b]) => [x(a), x(a) + Math.max(2, x(b) - x(a))]);
      // Shaded from the lane down, all the way when chosen, and soft at both ends of a stretch.
      const shade = ctx.createLinearGradient(0, TOP, 0, TOP + deep * (on ? 1.6 : 0.3));
      shade.addColorStop(0, colors.text);
      shade.addColorStop(1, 'transparent');
      ctx.fillStyle = shade;
      for (const [at, share] of softened(spans, KEYS_W, width)) fill((on ? 0.2 : 0.09) * share, at, TOP, 1, deep);
      ctx.fillStyle = colors.text;
      ctx.globalAlpha = on ? 1 : 0.45;
      for (const [from, to] of spans) {
        ctx.beginPath();
        ctx.roundRect(from, TOP - 3, to - from, 3, 1.5);
        ctx.fill();
      }
      if (p.tool === 'declip') for (const [a] of places) fill(on ? 0.9 : 0.35, x(a), TOP, 1, 10);
    } else {
      const many = places.length > 40;
      for (const [a, b] of places) {
        const at = x((a + b) / 2);
        fill(on ? 1 : many ? 0.25 : 0.6, at - (on ? 1 : 0.5), TOP, on ? 2 : 1, deep);
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.moveTo(at - 3.5, TOP - 5);
        ctx.lineTo(at + 3.5, TOP - 5);
        ctx.lineTo(at, TOP);
        ctx.fill();
        lines.push(at);
      }
    }
    // The number, as in the list; the chosen one also says what it is.
    const text = on ? called(p) : String(i + 1);
    ctx.font = '600 10px ' + colors.font;
    const w = Math.max(15, ctx.measureText(text).width + 9);
    // A number stands over its first mark, or just inside the start of a long stretch.
    const first = p.tool === 'hum' || p.tool === 'denoise' ? left + 5 + w / 2 : places.length ? x(places[0][0]) : left;
    const bx = Math.min(width - w - 2, Math.max(taken, first - w / 2));
    taken = bx + w + 3;
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.roundRect(bx, TITLE, w, 14, 7);
    ctx.fillStyle = on ? colors.accent : colors.bed;
    ctx.fill();
    ctx.strokeStyle = on ? colors.accent : colors.muted;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = on ? colors.onAccent : colors.text;
    ctx.textAlign = 'center';
    ctx.fillText(text, bx + w / 2, TITLE + 10.5);
    ctx.textAlign = 'left';
    st.hits.push({ i, x0: bx, x1: bx + w, lines, bands, left, right: left + long });
  }
  ctx.restore();
}

// Which problem stands under a point of the picture.
function hit(px, py) {
  if (py >= TITLE && py < TOP) return st.hits.find((h) => px >= h.x0 - 2 && px <= h.x1 + 2) || st.hits.find((h) => h.lines.some((x) => Math.abs(px - x) <= 5));
  if (py < TOP) return undefined;
  return st.hits.find((h) => h.lines.some((x) => Math.abs(px - x) <= 4))
    || st.hits.find((h) => px >= h.left && px <= h.right && h.bands.some((y) => Math.abs(py - y) <= 5));
}

// The found problems as marks along the bottom of the wave picture.
export function drawFound(ctx, width, height, view) {
  const clip = api?.chosen();
  const entry = item();
  if (!clip || !entry || !st.found || keyOf(clip) !== st.key) return;
  ctx.fillStyle = view.colors.accent;
  for (const p of st.found) {
    for (const [a, b] of p.places) {
      if (b < entry.shape.from || a > entry.shape.to) continue;
      const left = (songAt(entry.shape, a) - view.scroll) * view.pps;
      const right = (songAt(entry.shape, b) - view.scroll) * view.pps;
      ctx.fillRect(left, height - 4, Math.max(2, right - left), 4);
    }
  }
}

export function drawRepair(ctx, width, height, view) {
  const entry = item();
  if (!entry) return;
  current(entry.clip);
  read(entry, width, view);
  const { colors } = view;
  const { shape } = entry;
  ctx.save();
  ctx.translate(KEYS_W, 0);
  drawGrid(ctx, width - KEYS_W, height, view);
  ctx.restore();
  if (st.audio) {
    const image = picture(entry, Math.max(1, Math.round(width - KEYS_W)), Math.max(1, Math.round(height - TOP)), view);
    ctx.drawImage(image, KEYS_W, TOP, width - KEYS_W, height - TOP);
    // The loud parts throw a little light into the dark around them.
    if (st.dark) {
      ctx.save();
      ctx.filter = 'blur(5px)';
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = 0.28;
      ctx.drawImage(image, KEYS_W, TOP, width - KEYS_W, height - TOP);
      ctx.restore();
    }
  }
  // The clip's edges, as in the wave picture.
  const edge = (s) => KEYS_W + (s - view.scroll) * view.pps;
  ctx.strokeStyle = colors.text;
  ctx.globalAlpha = 0.4;
  ctx.lineWidth = 1;
  ctx.strokeRect(edge(shape.start) + 0.5, TITLE + 0.5, edge(shape.end) - edge(shape.start) - 1, height - TITLE - 1);
  ctx.globalAlpha = 1;
  marks(ctx, width, height, view, shape);
  if (st.box) {
    const x = (t) => edge(shape.toSong(t));
    const top = hzRow(st.box.hi_hz, height);
    const box = [x(st.box.t0), top, x(st.box.t1) - x(st.box.t0), hzRow(st.box.lo_hz, height) - top];
    ctx.fillStyle = colors.accent;
    ctx.globalAlpha = 0.22;
    ctx.fillRect(...box);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = colors.text;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(...box);
    ctx.setLineDash([]);
  }
  scale(ctx, width, height, colors);
}

// ---- pointer and keys --------------------------------------------------------

function point(event, canvas, view) {
  const box = canvas.getBoundingClientRect();
  const entry = item();
  const px = event.clientX - box.left;
  const py = event.clientY - box.top;
  const s = view.scroll + (px - KEYS_W) / view.pps;
  return {
    px,
    py,
    s,
    t: entry.shape.toRecording(clamp(s, entry.shape.start, entry.shape.end)),
    f: rowHz(clamp(py, TOP, box.height), box.height),
  };
}

export function repairDown(event, canvas, view) {
  if (!item() || event.button > 0) return;
  canvas.focus({ preventScroll: true });
  canvas.setPointerCapture(event.pointerId);
  st.drag = point(event, canvas, view);
}

export function repairMove(event, canvas, view) {
  if (!item()) return;
  const now = point(event, canvas, view);
  canvas.style.cursor = hit(now.px, now.py) ? 'pointer' : now.py < TOP ? 'default' : 'crosshair';
  // A drag that starts in the ruler or the lane paints nothing.
  if (!st.drag || st.drag.py < TOP) return;
  if (Math.hypot(now.px - st.drag.px, now.py - st.drag.py) < 4) return;
  const round = (v, d) => Number(v.toFixed(d));
  st.box = {
    t0: round(Math.min(st.drag.t, now.t), 4),
    t1: round(Math.max(st.drag.t, now.t), 4),
    lo_hz: round(Math.min(st.drag.f, now.f), 1),
    hi_hz: round(Math.max(st.drag.f, now.f), 1),
  };
  api.draw();
}

export function repairUp(event, canvas, view) {
  const from = st.drag;
  st.drag = null;
  if (!from) return;
  const now = point(event, canvas, view);
  if (Math.hypot(now.px - from.px, now.py - from.py) >= 4) return void api.rows();
  const found = hit(from.px, from.py);
  if (found) choose(found.i, 'picture');
  else seek(Math.max(0, from.s));
}

export function repairKey(event) {
  if (event.key !== 'Escape' || !st.box) return false;
  st.box = null;
  api.rows();
  api.draw();
  return true;
}

export const stopRepairSound = stop;
