// The sung notes on a pitch grid like the piano roll's: the pitch as it was
// sung, the pitch the clip now sings, one box per note with vibrato and drift
// handles on the chosen one, the harmony voices and the drawn lines.
import { pitchName } from '/roll.js';
import { drawGrid } from '/clip/wave.js';

export const KEYS_W = 40;
const BLACK = new Set([1, 3, 6, 8, 10]);
// How far up the picture a doubled length sits from "as sung" on the stretch line.
const STRETCH_UNIT = 0.3;

// The pitches shown: everything sung or set in the clip, with room around it.
export function range(sung) {
  const values = sung.sings.notes.map((n) => n.pitch);
  for (const note of sung.notes) values.push(note.pitch);
  if (!values.length) return [55, 72];
  let lo = Math.floor(Math.min(...values)) - 4;
  let hi = Math.ceil(Math.max(...values)) + 5;
  if (hi - lo < 16) {
    lo -= Math.ceil((16 - (hi - lo)) / 2);
    hi = lo + 16;
  }
  return [lo, hi];
}

const rowH = (height, view) => (height - 14) / (view.hi - view.lo + 1);
export const pitchToY = (pitch, height, view) => 14 + (view.hi - pitch) * rowH(height, view) + rowH(height, view) / 2;
export const yToPitch = (y, height, view) => view.hi - (y - 14 - rowH(height, view) / 2) / rowH(height, view);

const middle = (height) => 14 + (height - 14) / 2;
// A value of the drawn line to its height, and back.
export const lineToY = (value, height, view) => (view.draws === 'pitch'
  ? middle(height) - value * rowH(height, view)
  : middle(height) - Math.log2(value) * height * STRETCH_UNIT);
export function yToLine(y, height, view) {
  if (view.draws === 'pitch') return Math.max(-24, Math.min(24, Math.round(((middle(height) - y) / rowH(height, view)) * 10) / 10));
  return Math.max(0.5, Math.min(2, Math.round(2 ** ((middle(height) - y) / (height * STRETCH_UNIT)) * 100) / 100));
}

const xOf = (view) => (t) => KEYS_W + (view.start + t - view.scroll) * view.pps;
const linePoint = (view) => (t) => KEYS_W + (view.shape.toSong(t) - view.scroll) * view.pps;

// Where the vibrato and drift handles of the chosen note sit.
function handles(height, view) {
  const note = view.sung.sings.notes[view.selected];
  if (!note || view.locked || view.draws !== 'notes') return [];
  const shown = view.moving && view.moving.index === view.selected ? view.moving : note;
  const x = xOf(view);
  const cx = (x(shown.a) + x(shown.b)) / 2;
  const y = pitchToY(shown.pitch ?? note.pitch, height, view);
  const off = rowH(height, view) / 2 + 13;
  return [['vibrato', cx, y - off], ['drift', cx, y + off]];
}

export function drawNotes(ctx, width, height, view) {
  const { colors, sung, selected, moving } = view;
  const row = rowH(height, view);
  const x = xOf(view);
  for (let p = view.lo; p <= view.hi; p += 1) {
    const y = pitchToY(p, height, view) - row / 2;
    if (BLACK.has(((p % 12) + 12) % 12)) {
      ctx.globalAlpha = 0.5;
      ctx.fillStyle = colors.grid;
      ctx.fillRect(KEYS_W, y, width, row);
      ctx.globalAlpha = 1;
    }
    ctx.fillStyle = colors.grid;
    ctx.fillRect(0, Math.round(y), width, p % 12 === 11 ? 1 : 0.5);
  }
  ctx.save();
  ctx.translate(KEYS_W, 0);
  drawGrid(ctx, width - KEYS_W, height, view);
  ctx.restore();
  ctx.save();
  ctx.beginPath();
  ctx.rect(KEYS_W, 14, width - KEYS_W, height - 14);
  ctx.clip();
  const { sings } = sung;
  // Note boxes under the pitch lines.
  sings.notes.forEach((note, i) => {
    const shown = moving && moving.index === i && moving.a !== undefined ? moving : note;
    const left = x(shown.a);
    const w = Math.max(3, x(shown.b) - left);
    const y = pitchToY(shown.pitch, height, view) - row / 2 + 1;
    ctx.fillStyle = colors.tone;
    ctx.globalAlpha = i === selected ? 0.55 : 0.28;
    ctx.beginPath();
    ctx.roundRect(left, y, w, Math.max(6, row - 2), 4);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = i === selected ? colors.text : colors.tone;
    ctx.lineWidth = i === selected ? 1.5 : 1;
    ctx.stroke();
  });
  const line = (values, colour, wide, dash, lift = 0) => {
    ctx.strokeStyle = colour;
    ctx.lineWidth = wide;
    ctx.setLineDash(dash);
    ctx.beginPath();
    let pen = false;
    let last = -1e9;
    let was = 0;
    for (let i = 0; i < values.length; i += 1) {
      const v = values[i];
      if (v === null) {
        pen = false;
        continue;
      }
      const px = x(sings.t[i]);
      if (px < KEYS_W - 20 || px > width + 20 || (pen && px - last < 1)) continue;
      // A leap this wide between two readings is a creaky start, not a slide to draw.
      if (Math.abs(v - was) > 9) pen = false;
      was = v;
      const py = pitchToY(v + lift, height, view);
      if (pen) ctx.lineTo(px, py);
      else ctx.moveTo(px, py);
      pen = true;
      last = px;
    }
    ctx.stroke();
    ctx.setLineDash([]);
  };
  line(sung.midi, colors.muted, 1, [3, 3]);
  sings.harmonies.forEach((voice, k) => {
    const index = view.voices[k] ?? k;
    const lift = view.voiceMove?.index === index ? view.voiceMove.semitones : 0;
    line(voice, colors.voices[index % colors.voices.length], 2, [7, 3], lift);
  });
  line(sings.midi, colors.text, 1.75, []);
  for (const [kind, hx, hy] of handles(height, view)) {
    ctx.fillStyle = colors.bed;
    ctx.strokeStyle = colors.text;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(hx, hy, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    // A wave for vibrato, a slope for drift.
    if (kind === 'vibrato') {
      ctx.moveTo(hx - 5, hy);
      ctx.bezierCurveTo(hx - 2.5, hy - 6, hx - 1, hy - 4, hx, hy);
      ctx.bezierCurveTo(hx + 1, hy + 4, hx + 2.5, hy + 6, hx + 5, hy);
    } else {
      ctx.moveTo(hx - 4.5, hy - 3);
      ctx.lineTo(hx + 4.5, hy + 3);
    }
    ctx.stroke();
  }
  if (view.draws !== 'notes') drawLine(ctx, width, height, view);
  ctx.restore();
  // The keys.
  ctx.fillStyle = colors.bed;
  ctx.fillRect(0, 14, KEYS_W, height - 14);
  ctx.font = '10px ' + colors.mono;
  for (let p = view.lo; p <= view.hi; p += 1) {
    const y = pitchToY(p, height, view);
    if (BLACK.has(((p % 12) + 12) % 12)) {
      ctx.fillStyle = colors.grid;
      ctx.fillRect(0, y - row / 2, KEYS_W - 10, row);
    }
    ctx.fillStyle = colors.muted;
    if (p % 12 === 0 || row >= 13) ctx.fillText(pitchName(p), 6, y + 3.5);
  }
}

// The pitch or stretch line being drawn, level beyond its first and last point.
function drawLine(ctx, width, height, view) {
  const { colors, shape, clip, draws, point } = view;
  const points = clip[draws + '_line'] || [];
  const x = linePoint(view);
  const neutral = draws === 'pitch' ? 0 : 1;
  ctx.strokeStyle = colors.subtle;
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 4]);
  ctx.beginPath();
  ctx.moveTo(KEYS_W, lineToY(neutral, height, view));
  ctx.lineTo(width, lineToY(neutral, height, view));
  ctx.stroke();
  ctx.setLineDash([]);
  // Said on the line itself, so its height is not read as a note.
  ctx.fillStyle = colors.muted;
  ctx.font = '11px ' + colors.font;
  ctx.textAlign = 'right';
  ctx.fillText(draws === 'pitch' ? 'no pitch change' : 'normal speed', width - 8, lineToY(neutral, height, view) - 5);
  ctx.textAlign = 'left';
  ctx.strokeStyle = colors.accent;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  const first = points[0]?.[1] ?? neutral;
  ctx.moveTo(x(shape.from), lineToY(first, height, view));
  for (const [t, v] of points) ctx.lineTo(x(t), lineToY(v, height, view));
  ctx.lineTo(x(shape.to), lineToY(points[points.length - 1]?.[1] ?? neutral, height, view));
  ctx.stroke();
  points.forEach(([t, v], i) => {
    ctx.fillStyle = point === i ? colors.accent : colors.bed;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x(t), lineToY(v, height, view), point === i ? 6 : 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  });
}

// What is under the pointer: a point of the drawn line, a handle of the chosen
// note, a note's middle or one of its ends, or a harmony voice.
export function notesHit(px, py, height, view) {
  const { sung, clip } = view;
  if (view.draws !== 'notes') {
    const x = linePoint(view);
    const index = (clip[view.draws + '_line'] || []).findIndex(([t, v]) => Math.hypot(px - x(t), py - lineToY(v, height, view)) <= 9);
    return index >= 0 && !view.locked ? { type: 'line', index } : { type: 'empty' };
  }
  for (const [kind, hx, hy] of handles(height, view)) {
    if (Math.hypot(px - hx, py - hy) > 11) continue;
    const note = sung.notes[view.selected];
    return { type: kind, index: view.selected, note: sung.sings.notes[view.selected], value: note[kind] ?? clip.tune?.[kind] ?? 1 };
  }
  const row = rowH(height, view);
  const x = xOf(view);
  for (let i = 0; i < sung.sings.notes.length; i += 1) {
    const note = sung.sings.notes[i];
    const y = pitchToY(note.pitch, height, view);
    const left = x(note.a);
    const right = x(note.b);
    if (Math.abs(py - y) > Math.max(8, row / 2 + 2) || px < left - 4 || px > right + 4) continue;
    if (!view.locked && right - left > 18 && px - left < 7) return { type: 'noteL', index: i, note };
    if (!view.locked && right - left > 18 && right - px < 7) return { type: 'noteR', index: i, note };
    return { type: 'note', index: i, note };
  }
  const t = (px - KEYS_W) / view.pps + view.scroll - view.start;
  const at = sung.sings.t.findIndex((v) => v >= t);
  for (let k = 0; at >= 0 && k < sung.sings.harmonies.length; k += 1) {
    const value = sung.sings.harmonies[k][at];
    const voice = view.voices[k] ?? k;
    if (value !== null && Math.abs(py - pitchToY(value, height, view)) <= 7 && !view.locked && !clip.harmonies[voice]?.notes) return { type: 'voice', voice };
  }
  return { type: 'empty' };
}
