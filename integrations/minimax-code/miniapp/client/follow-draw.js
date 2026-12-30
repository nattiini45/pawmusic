// The pictures of the follow view. A lane is drawn when what it shows changes and then left alone.
import { timing } from '/state.js';

const drawn = new WeakMap();
const serial = new WeakMap();
let next = 0;
const idOf = (value) => {
  if (!value || typeof value !== 'object') return 0;
  if (!serial.has(value)) serial.set(value, (next += 1));
  return serial.get(value);
};

const gainOf = (track) => (track?.mute ? 0 : 10 ** ((Number(track?.gain_db) || 0) / 20));

export function prepare(canvas) {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return null;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const g = canvas.getContext('2d');
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  return { g, width, height };
}

const colourOf = (node) => getComputedStyle(node).getPropertyValue('--tone').trim() || '#4fb3ff';
const noteColour = () => getComputedStyle(document.getElementById('follow')).getPropertyValue('--fv-note').trim() || '#fff';

// from and to are the part of the song drawn across the width, as shares of the whole.
export function wave(g, peaks, gain, colour, box, from, to, alpha) {
  if (!peaks?.buckets) return;
  const mid = box.y + box.height / 2;
  const half = box.height / 2;
  const first = Math.floor(from * peaks.buckets);
  const count = Math.max(1, Math.ceil((to - from) * peaks.buckets));
  const step = box.width / count;
  g.fillStyle = colour;
  g.globalAlpha = alpha;
  g.beginPath();
  for (let i = 0; i < count; i += 1) {
    // Square root, so quiet parts stay visible and a change of level still shows.
    const up = Math.sqrt(Math.min(1, ((peaks.left[first + i] || 0) / 1000) * gain)) * half;
    const down = Math.sqrt(Math.min(1, ((peaks.right[first + i] || 0) / 1000) * gain)) * half;
    g.rect(i * step, mid - up, Math.max(1, step), Math.max(0.5, up + down));
  }
  g.fill();
  g.globalAlpha = 1;
}

// start and length are seconds; bpm places the notes, which are written in beats.
export function notes(g, list, bpm, colour, box, start, length, alpha, least = 1.5) {
  if (!list?.length || !length) return;
  let low = 127;
  let high = 0;
  for (const note of list) {
    low = Math.min(low, note[2]);
    high = Math.max(high, note[2]);
  }
  const range = Math.max(12, high - low);
  const base = (low + high - range) / 2;
  const thick = Math.max(1.5, Math.min(4, box.height / (range / 2)));
  g.fillStyle = colour;
  g.globalAlpha = alpha;
  for (const [beat, dur, pitch] of list) {
    const x = (((beat * 60) / bpm - start) / length) * box.width;
    const w = Math.max(least, (((dur * 60) / bpm) / length) * box.width - 1);
    if (x + w < 0 || x > box.width) continue;
    const y = box.y + box.height - 2 - thick - ((pitch - base) / range) * Math.max(0, box.height - 4 - thick);
    g.fillRect(x, y, w, thick);
  }
  g.globalAlpha = 1;
}

function curve(g, points, barSeconds, box, start, length, colour) {
  if (!points?.length || !length) return;
  const y = (db) => box.y + 2 + (1 - (Math.max(-36, Math.min(6, db)) + 36) / 42) * (box.height - 4);
  const x = (bar) => ((bar * barSeconds - start) / length) * box.width;
  g.strokeStyle = colour;
  g.lineWidth = 1.5;
  g.beginPath();
  g.moveTo(0, y(points[0][1]));
  for (const [bar, db] of points) g.lineTo(x(bar), y(db));
  g.lineTo(box.width, y(points.at(-1)[1]));
  g.stroke();
}

export function drawLane(canvas, { id, peaks, track, song, seconds }) {
  if (!song || !seconds) return;
  const colour = colourOf(canvas);
  const stamp = [id, idOf(peaks), idOf(track), track?.gain_db, track?.mute, seconds, song.bpm, canvas.clientWidth, canvas.clientHeight, window.devicePixelRatio, colour, noteColour()].join('|');
  if (drawn.get(canvas) === stamp) return;
  const surface = prepare(canvas);
  if (!surface) return;
  drawn.set(canvas, stamp);
  const { g, width, height } = surface;
  const box = { y: 0, width, height };
  const list = Array.isArray(track?.notes) ? track.notes : null;
  g.fillStyle = colour;
  g.globalAlpha = 0.3;
  g.fillRect(0, height / 2 - 0.5, width, 1);
  g.globalAlpha = 1;
  wave(g, peaks, gainOf(track), colour, box, 0, 1, track?.mute ? 0.18 : list ? 0.72 : 0.92);
  notes(g, list, song.bpm, noteColour(), box, 0, seconds, track?.mute ? 0.25 : 0.62);
}

function part(entry, state) {
  const t = timing(state.song.song);
  const seconds = state.render?.receipt?.seconds || state.song.song.bars * t.bar;
  const start = entry.bars ? (entry.bars[0] - 1) * t.bar : 0;
  const end = entry.bars ? Math.min(seconds, entry.bars[1] * t.bar) : seconds;
  return { seconds, start, length: Math.max(t.bar, end - start), bar: t.bar, bpm: state.song.song.bpm };
}

const rows = (entry) => entry.tracks.slice(0, 3);

function sight(picture, id) {
  const track = picture.tracks[id];
  return track ? JSON.stringify([track.gain_db, track.mute, track.lane, track.notes]) : '';
}

/** Whether the two states would draw differently: identical pictures would tell nothing. */
export function thumbsDiffer(before, after, entry) {
  return rows(entry).some((id) => sight(before, id) !== sight(after, id));
}

export function drawThumb(canvas, picture, entry, state) {
  if (!state.song) return;
  const ids = rows(entry);
  const stamp = [idOf(picture), ...ids.map((id) => idOf(state.peaks.get('track:' + id))), ids.join(), String(entry.bars), canvas.clientWidth, canvas.clientHeight, window.devicePixelRatio, noteColour()].join('|');
  if (drawn.get(canvas) === stamp) return;
  const surface = prepare(canvas);
  if (!surface) return;
  drawn.set(canvas, stamp);
  const { g, width, height } = surface;
  const { seconds, start, length, bar, bpm } = part(entry, state);
  const notesChanged = entry.changes.some((change) => change.target?.kind === 'notes');
  g.clearRect(0, 0, width, height);
  ids.forEach((id, index) => {
    const node = document.querySelector('#follow .fv-row[data-id="' + CSS.escape(id) + '"]');
    const colour = node ? colourOf(node) : '#4fb3ff';
    const box = { y: (height / ids.length) * index, width, height: height / ids.length - 1 };
    const track = picture.tracks[id];
    if (!track) return;
    // The loaded waveform belongs to the notes as they are now, so it stands for a level only.
    if (!notesChanged) wave(g, state.peaks.get('track:' + id), gainOf(track), colour, box, start / seconds, (start + length) / seconds, track.notes ? 0.55 : 0.9);
    notes(g, track.notes, bpm, notesChanged ? colour : noteColour(), box, start, length, track.mute ? 0.3 : 0.95, 3);
    // Where one side rides a lane, the other shows its flat fader, so the two can be told apart.
    const ridden = entry.changes.some((change) => change.target?.kind === 'automation');
    curve(g, track.lane || (ridden ? [[0, track.gain_db]] : null), bar, box, start, length, noteColour());
  });
}
