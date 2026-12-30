// The close-up on the card at the top: what the last change does, drawn from the song's own data.
import { getJson } from '/api.js';
import { state, timing, h } from '/state.js';
import { laneAt, onsets } from './follow-story.mjs';
import { prepare, notes } from './follow-draw.js';

const fineCache = new Map();
const db = (value) => (value > 0 ? '+' : value < 0 ? '−' : '') + Math.abs(value).toFixed(1) + ' dB';
const amp = (value) => 10 ** (value / 20);
const css = (node, name, fallback) => getComputedStyle(node).getPropertyValue(name).trim() || fallback;
const toneOf = (id) => css(document.querySelector('#follow .fv-row[data-id="' + CSS.escape(id) + '"]') || document.body, '--tone', '#4fb3ff');

// The song's own waveforms are drawn 900 wide; two bars of them need finer ones.
export function finePeaks(id) {
  const key = [state.songId, state.tag, state.renderVersion, id].join('|');
  const kept = fineCache.get(key);
  if (kept) return kept.value;
  const entry = { value: null };
  fineCache.set(key, entry);
  if (fineCache.size > 24) fineCache.delete(fineCache.keys().next().value);
  const query = new URLSearchParams({ id: state.songId, kind: 'raw', name: id, buckets: '4000', tag: state.tag || 'studio' });
  entry.done = getJson('/api/peaks?' + query).then((peaks) => { entry.value = peaks; return true; }, () => false);
  return null;
}
const peaksOf = (id) => finePeaks(id) || state.peaks.get('track:' + id);
export const waiting = (ids) => Promise.all(ids.map((id) => { finePeaks(id); return fineCache.get([state.songId, state.tag, state.renderVersion, id].join('|'))?.done; }));

const panel = (g, x, y, width, height, colour) => { g.fillStyle = colour; g.beginPath(); g.roundRect(x, y, width, height, 8); g.fill(); };

// A waveform over part of the song, scaled so that the loudest moment shown fills its box; level(t) rides on it.
function shape(g, peaks, box, from, length, seconds, colour, alpha, level = () => 1, outline = false) {
  if (!peaks?.buckets) return;
  const first = Math.floor((from / seconds) * peaks.buckets);
  const count = Math.max(1, Math.ceil((length / seconds) * peaks.buckets));
  let top = 1;
  for (let i = 0; i < count; i += 1) top = Math.max(top, peaks.left[first + i] || 0, peaks.right[first + i] || 0);
  const mid = box.y + box.height / 2;
  const half = box.height / 2 - 2;
  const at = (i) => Math.pow(Math.min(1, ((Math.max(peaks.left[first + i] || 0, peaks.right[first + i] || 0)) / top) * level(from + (i / count) * length)), 0.7) * half;
  g.globalAlpha = alpha;
  g.beginPath();
  for (let i = 0; i <= count; i += 1) g.lineTo(box.x + (i / count) * box.width, mid - at(Math.min(i, count - 1)));
  for (let i = count; i >= 0; i -= 1) g.lineTo(box.x + (i / count) * box.width, mid + at(Math.min(i, count - 1)));
  g.closePath();
  if (outline) { g.strokeStyle = colour; g.lineWidth = 1; g.stroke(); } else { g.fillStyle = colour; g.fill(); }
  g.globalAlpha = 1;
}

function marks(g, list, box, from, length, colour) {
  g.strokeStyle = colour;
  g.globalAlpha = 0.6;
  g.lineWidth = 1;
  g.setLineDash([3, 4]);
  for (const [at] of list) {
    if (at < from) continue;
    const x = Math.round(box.x + ((at - from) / length) * box.width) + 0.5;
    g.beginPath(); g.moveTo(x, box.y); g.lineTo(x, box.y + box.height); g.stroke();
  }
  g.setLineDash([]);
  g.globalAlpha = 1;
}

const label = (g, text, x, y, colour, size = 15, weight = 650, align = 'left') => { g.fillStyle = colour; g.font = weight + ' ' + size + 'px Inter, system-ui, sans-serif'; g.textBaseline = 'middle'; g.textAlign = align; g.fillText(text, x, y); g.textAlign = 'left'; };

/** Draws the picture and returns where time runs across it, for the playhead. */
export function drawCloseup(canvas, spec, { before, after, window: shown, seconds }) {
  const surface = prepare(canvas);
  if (!surface) return null;
  const { g, width, height } = surface;
  const ink = css(canvas, '--fv-ink', '#fff');
  const mute = css(canvas, '--fv-mute', '#aab');
  const agent = css(canvas, '--fv-agent', '#bda2ff');
  const lane = css(canvas, '--fv-lane', '#081027');
  const { from, length } = shown || { from: 0, length: 1 };
  const t = timing(state.song.song);
  g.clearRect(0, 0, width, height);
  const gap = 6;

  if (spec.kind === 'duck' || spec.kind === 'lane') {
    const side = Math.min(64, width * 0.2);
    const plot = width - side;
    const top = spec.source ? Math.round(height * 0.34) : 0;
    const box = { x: side, y: spec.source ? top + gap : 0, width: plot, height: height - (spec.source ? top + gap : 0) };
    const hits = spec.source ? onsets(after, spec.source, t.bpm, from - 1, from + length) : [];
    if (spec.source) {
      panel(g, side, 0, plot, top, lane);
      shape(g, peaksOf(spec.source), { x: side, y: 0, width: plot, height: top }, from, length, seconds, toneOf(spec.source), 0.95);
      label(g, spec.source, 0, top / 2, ink);
    }
    panel(g, box.x, box.y, box.width, box.height, lane);
    label(g, spec.target, 0, box.y + box.height / 2, ink);
    const track = after.tracks[spec.target];
    let level;
    let line;
    let was = null;
    if (spec.kind === 'duck') {
      const floor = amp(-spec.depth);
      level = (time) => {
        let held = 0;
        for (const [at, dur] of hits) {
          const u = time - at;
          if (u < 0) continue;
          const hold = Math.max(spec.attack, Math.min(dur, 0.12));
          held = Math.max(held, u < spec.attack ? u / spec.attack : u < hold ? 1 : Math.exp(-(u - hold) / spec.release));
        }
        return 1 - (1 - floor) * held;
      };
      // Flat at the top, dipping on every hit, by as much as the setting asks.
      line = (time) => box.y + box.height * 0.1 + ((1 - level(time)) / (1 - floor)) * box.height * 0.3;
    } else {
      const before_ = before.tracks[spec.target];
      const span = [...(track.lane || []), ...(before_.lane || [])].map((point) => point[1]).concat(track.gain_db, before_.gain_db);
      const high = Math.max(...span);
      const low = Math.min(...span, high - 6);
      const y = (value) => box.y + 8 + ((high - value) / (high - low)) * (box.height - 16);
      level = (time) => amp(laneAt(track.lane, track.gain_db, time / t.bar) - high);
      line = (time) => y(laneAt(track.lane, track.gain_db, time / t.bar));
      was = (time) => y(laneAt(before_.lane, before_.gain_db, time / t.bar));
    }
    shape(g, peaksOf(spec.target), box, from, length, seconds, ink, 0.22, () => 1, true);
    shape(g, peaksOf(spec.target), box, from, length, seconds, toneOf(spec.target), 0.95, level);
    marks(g, hits, { x: side, y: 0, width: plot, height }, from, length, agent);
    const trace = (at, colour, thick, dashed) => {
      g.strokeStyle = colour; g.lineWidth = thick; g.lineJoin = 'round'; g.setLineDash(dashed ? [5, 4] : []);
      g.beginPath();
      for (let px = 0; px <= plot; px += 2) g.lineTo(side + px, at(from + (px / plot) * length));
      g.stroke(); g.setLineDash([]);
    };
    if (was) trace(was, mute, 1.5, true);
    trace(line, agent, 2.5, false);
    return { left: side, width: plot };
  }

  if (spec.kind === 'levels') {
    const side = Math.min(84, width * 0.24);
    const tail = 74;
    const plot = width - side - tail;
    const each = (height - gap * (spec.ids.length - 1)) / spec.ids.length;
    spec.ids.forEach((id, i) => {
      const y = i * (each + gap);
      const box = { x: side, y, width: plot, height: each };
      const now = after.tracks[id].gain_db;
      const old = before.tracks[id].gain_db;
      const top = Math.max(now, old);
      panel(g, side, y, plot, each, lane);
      shape(g, peaksOf(id), box, from, length, seconds, toneOf(id), 0.95, () => amp((now - top) * 2));
      shape(g, peaksOf(id), box, from, length, seconds, ink, 0.6, () => amp((old - top) * 2), true);
      label(g, id, 0, y + each / 2, ink, 15, 650);
      label(g, now === old ? 'no change' : db(now - old), width, y + each / 2, agent, 15, 700, 'right');
    });
    return { left: side, width: plot };
  }

  if (spec.kind === 'notes') {
    const foot = 20;
    const box = { y: 0, width, height: height - foot };
    panel(g, 0, 0, width, box.height, lane);
    g.fillStyle = css(canvas, '--fv-grid', 'rgba(150,180,240,.12)');
    for (let i = 1; i < 8; i += 1) g.fillRect(Math.round((i / 8) * width), 4, 1, box.height - 8);
    const all = [...before.tracks[spec.track].notes, ...after.tracks[spec.track].notes].filter(([beat]) => (beat * 60) / t.bpm >= from - 0.05 && (beat * 60) / t.bpm < from + length);
    // Both sides are drawn on one scale of pitches, or a transposed note would not look moved.
    const pitches = all.map((note) => note[2]);
    const low = Math.min(...pitches, 127);
    const high = Math.max(...pitches, 0);
    const fixed = [[-1e6, 0, low], [-1e6, 0, high]];
    const inner = { y: 4, width, height: box.height - 8 };
    notes(g, [...fixed, ...before.tracks[spec.track].notes], t.bpm, mute, inner, from, length, 0.45, 4);
    notes(g, [...fixed, ...after.tracks[spec.track].notes], t.bpm, toneOf(spec.track), inner, from, length, 1, 4);
    const first = Math.round(from / t.bar) + 1;
    label(g, 'bar ' + first, 2, height - foot / 2, mute, 14, 600);
    label(g, 'bar ' + (first + 1), width / 2 + 4, height - foot / 2, mute, 14, 600);
    return { left: 0, width };
  }
  return null;
}

/** The EQ now and before, taken from the sound core itself, so the picture is what plays. */
export async function drawEq(canvas, spec) {
  const { eqCurve, curveReady } = await import('./tools/curve.js');
  if (!(await curveReady())) return false;
  const surface = prepare(canvas);
  if (!surface) return false;
  const { g, width, height } = surface;
  const ink = css(canvas, '--fv-ink', '#fff');
  const mute = css(canvas, '--fv-mute', '#aab');
  const agent = css(canvas, '--fv-agent', '#bda2ff');
  const LO = 30;
  const HI = 18000;
  const freqs = Array.from({ length: 161 }, (_, i) => LO * (HI / LO) ** (i / 160));
  const read = (stage) => {
    const values = stage && !stage.bypass ? eqCurve({ fx: stage.fx, id: stage.id, params: stage.params || {} }, freqs) : null;
    // Of left, right, mid and side the one that moves furthest is the one the bands act on.
    return freqs.map((_, i) => (values ? [0, 1, 2, 3].map((c) => values[4 * i + c]).reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0) : 0));
  };
  const now = read(spec.after);
  const old = read(spec.before);
  const most = Math.max(6, ...now.map(Math.abs), ...old.map(Math.abs));
  const reach = most > 12 ? 24 : most > 6 ? 12 : 6;
  const foot = 20;
  const tall = height - foot;
  const x = (i) => (i / 160) * width;
  const y = (value) => tall / 2 - (Math.max(-reach, Math.min(reach, value)) / reach) * (tall / 2 - 8);
  g.clearRect(0, 0, width, height);
  panel(g, 0, 0, width, tall, css(canvas, '--fv-lane', '#081027'));
  g.fillStyle = css(canvas, '--fv-grid', 'rgba(150,180,240,.12)');
  g.fillRect(0, Math.round(tall / 2), width, 1);
  const path = (values) => { g.beginPath(); values.forEach((value, i) => g.lineTo(x(i), y(value))); };
  path(now); g.lineTo(width, tall / 2); g.lineTo(0, tall / 2); g.closePath(); g.fillStyle = toneOf(spec.track); g.globalAlpha = 0.3; g.fill(); g.globalAlpha = 1;
  path(old); g.strokeStyle = mute; g.lineWidth = 1.5; g.setLineDash([5, 4]); g.stroke(); g.setLineDash([]);
  path(now); g.strokeStyle = agent; g.lineWidth = 2.5; g.stroke();
  const at = (hz) => (Math.log(hz / LO) / Math.log(HI / LO)) * width;
  label(g, 'low', at(120), height - foot / 2, mute, 14, 600, 'center');
  label(g, 'middle', at(900), height - foot / 2, mute, 14, 600, 'center');
  label(g, 'high', at(7000), height - foot / 2, mute, 14, 600, 'center');
  label(g, '+' + reach + ' dB', 8, 14, ink, 13, 600);
  return true;
}

export const words = (spec) => h('ul', { class: 'fv-quick', 'aria-label': 'The changes' }, ...spec.words.slice(0, 8).map((text) => h('li', { text })), spec.words.length > 8 ? h('li', { text: 'and ' + (spec.words.length - 8) + ' more' }) : null);
