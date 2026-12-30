// What only the master has: whether Live plays through its tools, and the levels of what it puts out.
import { h } from '/state.js';
import { live } from '/live.js';
import { sw } from './controls.js';
import { chainOf, holder } from './store.js';
import { paint } from './meters.js';
import { sizeOf, setText, setNumber } from '/frame.js';

const paw = (stage) => String(stage.fx).startsWith('paw:');

/** The switch above the master's tools. Never saved: the export always has them. */
export function throughRow(redraw) {
  const chain = chainOf('master');
  if (!chain.length) return null;
  if (!chain.every(paw)) return h('p', { class: 'through-note', text: 'Live can’t play a plug-in on the master, so it plays the tracks without the master. The export has it.' });
  const on = live.throughMaster();
  return h('div', { class: 'through' },
    h('div', { class: 'through-text' }, h('b', { text: 'Through the master' }),
      h('small', { text: on ? 'Live plays these tools, 6 dB under the export.' : 'Live skips the master tools. The export keeps them.' })),
    sw('Master › Through the master', on, { change: (value) => { void live.setThroughMaster(value).then(redraw); redraw(); } }));
}

// ---- levels ---------------------------------------------------------------

const SIZE = 2048;
const SHOWN_S = 30;
const LOW = -36;
const HIGH = -6;
const SHORT_S = 3;
const MONO_WARN_DB = 1.5;

// Kept beside the page, so a redraw of the Channel does not lose the last half minute.
const history = [];
const recent = [];
let loudest = null;
let peak = 0;

const taps = new WeakMap();

// The master's left and right, once as they are and once weighted the way loudness is heard.
function tapsOf(core) {
  let made = taps.get(core.node);
  if (made) return made;
  const ctx = live.ctx;
  const pair = (from, output) => {
    const split = ctx.createChannelSplitter(2);
    from.connect(split, output ?? 0);
    return [0, 1].map((channel) => {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = SIZE;
      split.connect(analyser, channel);
      return analyser;
    });
  };
  const shelf = new BiquadFilterNode(ctx, { type: 'highshelf', frequency: 1682, gain: 4 });
  const cut = new BiquadFilterNode(ctx, { type: 'highpass', frequency: 38, Q: -6 });
  core.node.connect(shelf, core.masterOutput);
  shelf.connect(cut);
  made = { plain: pair(core.node, core.masterOutput), heard: pair(cut), buffers: [0, 1, 2, 3].map(() => new Float32Array(SIZE)) };
  taps.set(core.node, made);
  return made;
}

function read(core) {
  const { plain, heard, buffers } = tapsOf(core);
  [...plain, ...heard].forEach((analyser, i) => analyser.getFloatTimeDomainData(buffers[i]));
  const [left, right, wl, wr] = buffers;
  let stereo = 0;
  let mid = 0;
  let side = 0;
  let weighted = 0;
  let top = 0;
  for (let i = 0; i < SIZE; i += 1) {
    const l = left[i];
    const r = right[i];
    stereo += (l * l + r * r) / 2;
    mid += ((l + r) / 2) ** 2;
    side += ((l - r) / 2) ** 2;
    weighted += wl[i] * wl[i] + wr[i] * wr[i];
    top = Math.max(top, Math.abs(l), Math.abs(r));
  }
  return { stereo: stereo / SIZE, mid: mid / SIZE, side: side / SIZE, weighted: weighted / SIZE, top };
}

const db = (power) => 10 * Math.log10(power + 1e-12);

/** Takes one reading into the half minute that is shown. */
function take(now) {
  if (!live.running || !live.core?.whole || !live.ctx || typeof live.ctx.createChannelSplitter !== 'function') return false;
  const found = read(live.core);
  recent.push({ at: now, ...found });
  while (recent.length && now - recent[0].at > SHORT_S * 1000) recent.shift();
  peak = Math.max(peak, found.top);
  return true;
}

function summary() {
  const sum = recent.reduce((all, one) => ({ stereo: all.stereo + one.stereo, mid: all.mid + one.mid, side: all.side + one.side, weighted: all.weighted + one.weighted }), { stereo: 0, mid: 0, side: 0, weighted: 0 });
  const n = recent.length || 1;
  const silent = sum.stereo / n < 1e-8;
  return {
    lufs: silent ? null : -0.691 + db(sum.weighted / n),
    width: silent ? null : db(sum.side / n) - db(sum.mid / n),
    loss: silent ? null : db(sum.stereo / n) - db(sum.mid / n),
  };
}

const widthWord = (value) => (value < -30 ? 'mono' : value < -12 ? 'narrow' : value < -4 ? 'open' : 'very wide');

export function levelsCard() {
  const now = h('b', { class: 'lv-now', text: '–' });
  const top = h('b', { text: '–' });
  const max = h('b', { text: '–' });
  const width = h('b', { text: '–' });
  const note = h('p', { class: 'lv-note', role: 'status', text: 'Press play in Live to see the levels.' });
  const canvas = h('canvas', { class: 'lv-history', role: 'img', 'aria-label': 'Master › Loudness over the last 30 seconds' });
  const card = h('section', { class: 'levels', 'aria-label': 'Master › Levels' },
    h('div', { class: 'lv-head' }, h('h3', { text: 'Levels' }), h('span', { class: 'ch-grow' }), now, h('span', { class: 'lv-unit', text: 'LUFS now' })),
    canvas,
    h('dl', { class: 'lv-facts' },
      h('div', null, h('dt', { text: 'Loudest' }), h('dd', null, max)),
      h('div', null, h('dt', { text: 'Peak' }), h('dd', null, top)),
      h('div', null, h('dt', { text: 'Width' }), h('dd', null, width))),
    note);
  let drawn = 0;
  const draw = () => {
    const time = performance.now();
    const fed = take(time);
    const found = summary();
    if (fed && found.lufs !== null) {
      // The loudest is only counted once the three seconds are full.
      if (recent.length > 1 && time - recent[0].at > SHORT_S * 900) loudest = loudest === null ? found.lufs : Math.max(loudest, found.lufs);
      history.push({ at: time, lufs: found.lufs });
    }
    while (history.length && time - history[0].at > SHOWN_S * 1000) history.shift();
    if (recent.length) {
      setNumber(now, found.lufs === null ? '–' : found.lufs.toFixed(1));
      setNumber(max, loudest === null ? '–' : loudest.toFixed(1) + ' LUFS');
      setNumber(top, peak ? (20 * Math.log10(peak)).toFixed(1) + ' dB' : '–');
      setNumber(width, found.width === null ? '–' : widthWord(found.width));
      const warn = found.loss !== null && found.loss > MONO_WARN_DB;
      note.classList.toggle('warn', warn);
      setText(note, warn ? 'On one speaker this loses ' + found.loss.toFixed(1) + ' dB: wide parts partly cancel.' : 'Holds up on one speaker.');
    }
    if (time - drawn < 100 && fed) return;
    drawn = time;
    plot(canvas, time);
  };
  paint(canvas, draw);
  return card;
}

function plot(canvas, time) {
  const { width, height } = sizeOf(canvas);
  if (!width || !height) return;
  const ratio = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const g = canvas.getContext('2d');
  if (!g) return;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  const style = getComputedStyle(canvas);
  const y = (lufs) => height - 2 - ((Math.min(HIGH, Math.max(LOW, lufs)) - LOW) / (HIGH - LOW)) * (height - 4);
  const target = holder('master')?.loudness_target_lufs;
  if (typeof target === 'number') {
    g.strokeStyle = style.getPropertyValue('--mcode-text-subtle');
    g.setLineDash([3, 4]);
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(0, y(target));
    g.lineTo(width, y(target));
    g.stroke();
    g.setLineDash([]);
  }
  if (history.length < 2) return;
  g.strokeStyle = style.color;
  g.lineWidth = 2;
  g.lineJoin = 'round';
  g.beginPath();
  history.forEach((point, i) => {
    const x = width - ((time - point.at) / (SHOWN_S * 1000)) * width;
    if (i) g.lineTo(x, y(point.lufs));
    else g.moveTo(x, y(point.lufs));
  });
  g.stroke();
}
