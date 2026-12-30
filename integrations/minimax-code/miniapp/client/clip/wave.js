// The wave picture: clips where they sound, their fades, trim edges and level
// line. Everything drawn comes from the core's own output.
import { span, loudness, RATE } from '/clip/model.js';

export const TOP_DB = 12;
export const FLOOR_DB = -48;
export const TITLE = 18;
const HANDLE = 9;
// The lane the words stand in, between the bar numbers and the wave.
export const LANE = 24;
export const topOf = (view) => TITLE + (view.words ? LANE : 0);

export const dbToY = (db, height, top = TITLE) => top + ((TOP_DB - db) / (TOP_DB - FLOOR_DB)) * (height - top - 4);
export const yToDb = (y, height, top = TITLE) => Math.max(FLOOR_DB, Math.min(TOP_DB, TOP_DB - ((y - top) / (height - top - 4)) * (TOP_DB - FLOOR_DB)));

export function drawGrid(ctx, width, height, view) {
  const { colors, scroll, pps, bar } = view;
  ctx.strokeStyle = colors.grid;
  ctx.fillStyle = colors.subtle;
  ctx.font = '10px ' + colors.mono;
  ctx.lineWidth = 1;
  const every = Math.max(1, Math.ceil(48 / (bar * pps)));
  for (let k = Math.floor(scroll / bar); k * bar <= scroll + width / pps; k += 1) {
    const x = Math.round((k * bar - scroll) * pps) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
    if (k % every === 0 && k >= 0) ctx.fillText(String(k + 1), x + 3, 11);
  }
}

export function drawWave(ctx, width, height, view) {
  const { colors, scroll, pps, clips, selected, point } = view;
  drawGrid(ctx, width, height, view);
  const x = (s) => (s - scroll) * pps;
  const top = topOf(view);
  const mid = top + (height - top) / 2;
  const half = (height - top) / 2 - 4;
  // dB scale of the level line.
  ctx.fillStyle = colors.subtle;
  for (const db of [0, -12, -24]) {
    const y = dbToY(db, height, top);
    ctx.globalAlpha = 0.35;
    ctx.fillRect(0, Math.round(y), width, 1);
    ctx.globalAlpha = 1;
  }
  for (const item of clips) {
    const { clip, shape } = item;
    const left = x(shape.start);
    const right = x(shape.end);
    if (right < 0 || left > width) continue;
    const on = clip.id === selected;
    // The lane stays the lane; the track colour only tints it.
    ctx.fillStyle = colors.tone;
    ctx.globalAlpha = on ? 0.045 : 0.02;
    ctx.fillRect(left, TITLE, right - left, height - TITLE);
    // Peaks outside, loudness as a brighter core inside them.
    const columns = [];
    for (let px = Math.max(0, Math.floor(left)); px < Math.min(width, right); px += 1) {
      const from = (px / pps + scroll - shape.start) * RATE;
      const [lo, hi] = span(shape, from, from + RATE / pps);
      columns.push([px, Math.min(1, hi), Math.max(-1, lo), Math.min(1, loudness(shape, from, from + RATE / pps))]);
    }
    ctx.globalAlpha = on ? 0.55 : 0.4;
    for (const [px, hi, lo] of columns) ctx.fillRect(px, mid - hi * half, 1, Math.max(1, (hi - lo) * half));
    ctx.globalAlpha = on ? 1 : 0.7;
    ctx.fillStyle = colors.core;
    for (const [px, hi, lo, rms] of columns) {
      const up = Math.min(hi, rms);
      const down = Math.max(lo, -rms);
      if (up - down > 0) ctx.fillRect(px, mid - up * half, 1, (up - down) * half);
    }
    ctx.globalAlpha = 1;
    ctx.strokeStyle = on ? colors.text : colors.tone;
    ctx.lineWidth = on ? 1.5 : 1;
    ctx.strokeRect(left + 0.5, TITLE + 0.5, right - left - 1, height - TITLE - 1);
    ctx.fillStyle = on ? colors.text : colors.muted;
    ctx.font = (on ? '600 ' : '') + '11px ' + colors.font;
    // A long name of a recording stops at its clip's right edge.
    ctx.save();
    ctx.beginPath();
    ctx.rect(Math.max(0, left), top, Math.max(0, right - left), 18);
    ctx.clip();
    ctx.fillText([clip.id, view.playing?.[clip.id]].filter(Boolean).join(' \u00b7 ') + (clip.gain_db ? '  ' + fmt(clip.gain_db) + ' dB' : ''), Math.max(4, left + 6), top + 13);
    ctx.restore();
    // The gain the core gives each moment, drawn on the dB scale.
    ctx.strokeStyle = colors.text;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let pen = false;
    for (let px = Math.max(0, Math.floor(left)); px <= Math.min(width, right); px += 1) {
      const i = Math.max(0, Math.min(shape.gain.length - 1, Math.round((px / pps + scroll - shape.start) * RATE)));
      const g = shape.gain[i];
      const y = g > 0 ? dbToY(Math.max(FLOOR_DB, 20 * Math.log10(g)), height, top) : height - 4;
      if (pen) ctx.lineTo(px, y);
      else ctx.moveTo(px, y);
      pen = true;
    }
    ctx.stroke();
    if (view.words) drawWords(ctx, height, view, item);
    if (view.locked) continue;
    // Fade handles at the top corners, trim grips at the edges.
    ctx.fillStyle = colors.fader;
    for (const hx of [left + (Number(clip.fade_in_s) || 0) * pps, right - (Number(clip.fade_out_s) || 0) * pps]) {
      ctx.beginPath();
      ctx.arc(hx, top, HANDLE / 2 + 1, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillRect(left, mid - 16, 4, 32);
    ctx.fillRect(right - 4, mid - 16, 4, 32);
    for (const [index, [t, db]] of (clip.level || []).entries()) {
      const px = x(shape.toSong(t));
      // A point sits on the gain curve: its level plus the clip's gain.
      const py = dbToY(db + (Number(clip.gain_db) || 0), height, top);
      const chosen = on && point === index;
      ctx.fillStyle = chosen ? colors.accent : colors.bed;
      ctx.strokeStyle = colors.text;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px, py, chosen ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  // The scale stands left of the first clip, or just inside it, so the playhead resting
  // at the start never covers a minus sign.
  const first = clips.length ? x(Math.min(...clips.map((item) => item.shape.start))) : width;
  const scaleX = first > 44 ? 4 : Math.max(4, first + 6);
  ctx.font = '10px ' + colors.mono;
  for (const db of [0, -12, -24]) {
    const y = dbToY(db, height, top);
    ctx.fillStyle = colors.bed;
    ctx.globalAlpha = 0.7;
    ctx.fillRect(scaleX - 2, y - 13, ctx.measureText(db + ' dB').width + 4, 11);
    ctx.globalAlpha = 1;
    ctx.fillStyle = colors.subtle;
    ctx.fillText(db + ' dB', scaleX, y - 4);
  }
}

const fmt = (db) => (db > 0 ? '+' : '') + Number(db).toFixed(1).replace('-', '\u2212');

// Where each word of a clip stands, as far as the clip still plays it.
export function wordBoxes(view, { clip, shape }) {
  const x = (s) => (s - view.scroll) * view.pps;
  return (clip.words || []).map((word, index) => ({ word, index }))
    .filter(({ word }) => word.b > shape.from && word.a < shape.to)
    .map(({ word, index }) => ({ word, index, left: x(shape.toSong(Math.max(word.a, shape.from))), right: x(shape.toSong(Math.min(word.b, shape.to))) }));
}

// As much of a word as its chip holds; a letter or two would only be noise.
function fitted(ctx, text, width) {
  if (ctx.measureText(text).width <= width) return text;
  let cut = text.length - 1;
  while (cut > 2 && ctx.measureText(text.slice(0, cut) + '\u2026').width > width) cut -= 1;
  return ctx.measureText(text.slice(0, cut) + '\u2026').width <= width ? text.slice(0, cut) + '\u2026' : '';
}

const labelOf = (word) => word.text + (word.unsure ? ' ?' : '') + (word.db ? ' ' + fmt(word.db) : '');

// Where a chip is too narrow even for a cut word, as on a phone, the words that stand together are
// written as one line over their place. `empty` says whether a box would show nothing.
export function wordRuns(boxes, empty, end) {
  const groups = [];
  for (const box of boxes) {
    const group = groups[groups.length - 1];
    if (group && box.left - group[group.length - 1].right < 12) group.push(box);
    else groups.push([box]);
  }
  return groups.map((group, at) => ({ group, left: group[0].left, limit: Math.min(end, groups[at + 1] ? groups[at + 1][0].left - 3 : end) }))
    .filter((run) => run.group.some(empty));
}

// Up to two lines of a run; what is left over is cut.
function runLines(ctx, labels, width) {
  const lines = [''];
  for (const label of labels) {
    const last = lines.length - 1;
    const joined = lines[last] ? lines[last] + ' ' + label : label;
    if (!lines[last] || ctx.measureText(joined).width <= width || last === 1) lines[last] = joined;
    else lines.push(label);
  }
  return lines.map((line) => fitted(ctx, line, width)).filter(Boolean);
}

function drawRun(ctx, view, run) {
  const { colors } = view;
  ctx.save();
  ctx.font = '10px ' + colors.font;
  const lines = runLines(ctx, run.group.map((box) => labelOf(box.word)), run.limit - run.left - 9);
  if (lines.length) {
    const width = Math.ceil(Math.max(...lines.map((line) => ctx.measureText(line).width))) + 9;
    ctx.beginPath();
    ctx.roundRect(run.left + 0.5, TITLE + 1, width, LANE - 2, 5);
    ctx.fillStyle = colors.bed;
    ctx.fill();
    ctx.fillStyle = colors.glass;
    ctx.fill();
    ctx.strokeStyle = colors.edge;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = colors.tone;
    ctx.fillRect(run.left + 2, TITLE + 5, 2, LANE - 10);
    ctx.fillStyle = colors.text;
    ctx.textBaseline = 'middle';
    lines.forEach((line, i) => ctx.fillText(line, run.left + 6, TITLE + LANE / 2 + (i - (lines.length - 1) / 2) * 10.5));
  }
  ctx.restore();
}

function drawWords(ctx, height, view, item) {
  const { colors } = view;
  const isChosen = (index) => item.clip.id === view.selected && index === view.word;
  const boxes = wordBoxes(view, item);
  const empty = ({ word, index, left, right }) => {
    if (isChosen(index)) return false;
    ctx.font = (word.unsure ? 'italic ' : '') + '10px ' + colors.font;
    return !fitted(ctx, labelOf(word), Math.max(2, right - left - 1) - 8);
  };
  const runs = wordRuns(boxes, empty, Math.min(ctx.canvas.clientWidth || Infinity, (item.shape.end - view.scroll) * view.pps));
  const inRun = new Set(runs.flatMap((run) => run.group.map((box) => box.index)));
  for (const run of runs) drawRun(ctx, view, run);
  // The chosen word last: its chip grows to read in full, over its neighbours.
  for (const { word, index, left, right } of boxes.sort((a, b) => isChosen(a.index) - isChosen(b.index))) {
    const chosen = isChosen(index);
    if (inRun.has(index) && !chosen) {
      if (word.fx) {
        ctx.fillStyle = colors.accent;
        ctx.fillRect(left, TITLE + LANE - 1, Math.max(2, right - left - 1), 2);
      }
      continue;
    }
    const label = labelOf(word);
    ctx.font = (word.unsure ? 'italic ' : '') + (chosen ? '600 ' : '') + '12px ' + colors.font;
    const width = Math.max(2, right - left - 1, chosen ? ctx.measureText(label).width + 10 : 0);
    if (chosen) {
      // The stretch of the wave the word covers, with its two edges to drag.
      ctx.fillStyle = colors.accent;
      ctx.globalAlpha = 0.12;
      ctx.fillRect(left, TITLE + LANE, right - left, height - TITLE - LANE);
      ctx.globalAlpha = 0.9;
      ctx.fillRect(left, TITLE + LANE, 1.5, height - TITLE - LANE);
      ctx.fillRect(right - 1.5, TITLE + LANE, 1.5, height - TITLE - LANE);
      ctx.globalAlpha = 1;
    }
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(left + 0.5, TITLE + 2.5, width, LANE - 5, 5);
    // The neutral glass of the other labels; the track colour is only a thin mark.
    ctx.fillStyle = chosen ? colors.accent : colors.bed;
    ctx.fill();
    if (!chosen) {
      ctx.fillStyle = colors.glass;
      ctx.fill();
    }
    // A guess keeps a broken outline and a question mark, so it never reads as certain.
    ctx.setLineDash(word.unsure ? [3, 2] : []);
    ctx.strokeStyle = word.unsure ? (chosen ? colors.text : colors.muted) : colors.edge;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.clip();
    // Too narrow for a word, a chip has no room for the mark either.
    if (!chosen && width >= 14) {
      ctx.fillStyle = colors.tone;
      ctx.fillRect(left + 3, TITLE + 6, 2, LANE - 12);
    }
    ctx.fillStyle = chosen ? colors.bed : word.unsure ? colors.muted : colors.text;
    ctx.textBaseline = 'middle';
    let shown = fitted(ctx, label, width - 10);
    let inset = chosen ? 4 : 8;
    // A short word in a narrow chip is set smaller before it is left out.
    if (!chosen && shown !== label) {
      ctx.font = (word.unsure ? 'italic ' : '') + '10px ' + colors.font;
      shown = fitted(ctx, label, width - 8);
      inset = 7;
    }
    ctx.fillText(shown, left + inset, TITLE + LANE / 2);
    ctx.textBaseline = 'alphabetic';
    if (word.fx) {
      ctx.fillStyle = chosen ? colors.bed : colors.accent;
      ctx.fillRect(left + 2, TITLE + LANE - 6, width - 3, 2);
    }
    ctx.restore();
  }
}

// What is under the pointer.
export function waveHit(px, py, height, view) {
  const { scroll, pps, clips, locked } = view;
  const x = (s) => (s - scroll) * pps;
  const near = (a, b, r = 8) => Math.abs(a - b) <= r;
  // The selected clip first, then the ones drawn on top.
  const order = [...clips].reverse().sort((a, b) => (b.clip.id === view.selected) - (a.clip.id === view.selected));
  const top = topOf(view);
  for (const item of order) {
    const { clip, shape } = item;
    const left = x(shape.start);
    const right = x(shape.end);
    if (px < left - 8 || px > right + 8) continue;
    if (view.words && py >= TITLE && py < top) {
      const boxes = wordBoxes(view, item);
      // Only the chosen word's edges are dragged, so choosing never retimes.
      const held = clip.id === view.selected && !locked && boxes.find((box) => box.index === view.word);
      if (held && near(px, held.left, 6)) return { type: 'wordL', clip, shape, index: held.index };
      if (held && near(px, held.right, 6)) return { type: 'wordR', clip, shape, index: held.index };
      const box = boxes.find((entry) => px >= entry.left && px < entry.right);
      if (box) return { type: 'word', clip, shape, index: box.index };
    }
    if (!locked) {
      for (const [index, [t, db]] of (clip.level || []).entries()) {
        if (near(px, x(shape.toSong(t))) && near(py, dbToY(db + (Number(clip.gain_db) || 0), height, top))) return { type: 'point', clip, shape, index };
      }
      if (near(py, top, 10) && py >= top - (view.words ? 0 : 10)) {
        if (near(px, left + (Number(clip.fade_in_s) || 0) * pps)) return { type: 'fadeIn', clip, shape };
        if (near(px, right - (Number(clip.fade_out_s) || 0) * pps)) return { type: 'fadeOut', clip, shape };
      }
      if (py > top + 16 && near(px, left, 6)) return { type: 'trimL', clip, shape };
      if (py > top + 16 && near(px, right, 6)) return { type: 'trimR', clip, shape };
      if (py > top && py <= top + 16 && px >= left && px <= right) return { type: 'move', clip, shape };
    }
    if (px >= left && px <= right) return { type: 'clip', clip, shape };
  }
  return { type: 'empty' };
}
