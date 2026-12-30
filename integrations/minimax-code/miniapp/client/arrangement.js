import { $, state, h, clear, timing, clamp, lanes, trackIds, fileStart, songEnd } from '/state.js';
import { seek, updatePosition } from '/playback.js';
import { selectTrack, trackRow } from '/tracks.js';
import { hooks } from '/hooks.js';
import { beginArrangement, appendTrackAutomation } from '/automation.js';
import { trackTone } from '/controls.js';
import * as edits from '/edits.js';

if (hooks && !hooks.selectTrack) hooks.selectTrack = selectTrack;

// A canvas with a drawing of its own is composed again with every frame of playback, so a lane's
// waveform is drawn off the page and shown as the element's picture, kept until what it shows changes.
const pictures = new Map();
const ids = new WeakMap();
let seen = 0;
const idOf = (value) => {
  if (!value) return 0;
  if (!ids.has(value)) ids.set(value, (seen += 1));
  return ids.get(value);
};

function show(entry) {
  if (entry.url) entry.node.style.backgroundImage = 'url("' + entry.url + '")';
}

export function drawLane(canvas, peaks, kind) {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 1;
  const height = canvas.clientHeight || 1;
  const css = getComputedStyle(document.documentElement);
  const grid = css.getPropertyValue('--mcode-grid').trim() || '#8883';
  // A track lane paints in its own identity tone, set on the lane row; other lanes keep the shared tokens.
  const tone = kind === 'master' ? '' : getComputedStyle(canvas).getPropertyValue('--tone').trim();
  const colour = tone || css.getPropertyValue(kind === 'master' ? '--mcode-lane-master' : '--mcode-lane').trim() || '#09f';
  const loopColour = css.getPropertyValue('--mcode-loop').trim() || '#09f2';
  if (!state.song || !state.render) return;
  const t = timing(state.song.song);
  const duration = songEnd() || 1;
  // The master's file starts where the render's does; a track's stem where the render began to print it.
  const receipt = state.render.receipt;
  const starts = kind === 'master' ? fileStart() : (receipt.range?.render_start_frame ?? 0) / (receipt.sample_rate || 48000);
  const lasts = peaks?.frames && peaks.samplerate ? peaks.frames / peaks.samplerate : receipt.seconds || duration;
  const loop = state.song.song.loop || {};
  const from = loop.enabled ? (loop.start_bar * t.bar) / duration : 0;
  const to = loop.enabled ? ((loop.end_bar ?? state.song.song.bars) * t.bar) / duration : 0;
  const still = typeof canvas.toBlob === 'function';
  const key = canvas.getAttribute?.('aria-label');
  const stamp = [idOf(peaks), width, height, ratio, colour, grid, loopColour, from, to, t.bar, duration, starts, lasts].join();
  const kept = pictures.get(key);
  if (still && kept) {
    kept.node = canvas;
    canvas.picture = kept.picture;
    show(kept);
    if (kept.stamp === stamp) return;
  }
  const picture = still ? document.createElement('canvas') : canvas;
  picture.width = Math.floor(width * ratio);
  picture.height = Math.floor(height * ratio);
  const ctx = picture.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  drawWaveform(ctx, { width, height, peaks, colour, grid, loopColour, from, to, bar: t.bar, duration, starts, lasts });
  if (!still) return;
  const entry = { stamp, picture, node: canvas, url: kept?.url };
  pictures.set(key, entry);
  canvas.picture = picture;
  picture.toBlob((blob) => {
    if (!blob || pictures.get(key) !== entry) return;
    const old = entry.url;
    entry.url = URL.createObjectURL(blob);
    show(entry);
    if (old) URL.revokeObjectURL(old);
  });
}

function drawWaveform(ctx, { width, height, peaks, colour, grid, loopColour, from, to, bar: seconds, duration, starts, lasts }) {
  if (to > from) {
    ctx.fillStyle = loopColour;
    ctx.fillRect(from * width, 0, Math.max(0, (to - from) * width), height);
  }
  ctx.strokeStyle = grid;
  ctx.lineWidth = 1;
  for (let bar = 0; bar * seconds <= duration; bar += 1) {
    const x = Math.round(((bar * seconds) / duration) * width) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  if (!peaks || !peaks.buckets) return;
  const mid = height / 2;
  const step = (width * lasts) / duration / peaks.buckets;
  const x = (starts / duration) * width;
  ctx.fillStyle = colour;
  ctx.globalAlpha = 0.9;
  for (let i = 0; i < peaks.buckets; i += 1) {
    const left = Math.min(1, (peaks.left[i] || 0) / 1000);
    const right = Math.min(1, (peaks.right[i] || 0) / 1000);
    const w = Math.max(1, step);
    ctx.fillRect(x + i * step, mid - left * mid, w, left * mid);
    ctx.fillRect(x + i * step, mid, w, right * mid);
  }
  ctx.globalAlpha = 1;
}

const laneRow = (key) => [...$('timeline').querySelectorAll('.lane[data-key]')].find((row) => row.getAttribute('data-key') === key);

export function laneInSight(key) {
  const box = laneRow(key)?.getBoundingClientRect();
  return Boolean(box && box.height && box.bottom > 0 && box.top < window.innerHeight);
}

// One lane's waveform arrived: only that lane is drawn again.
export function drawPeaks(lane) {
  const canvas = laneRow(lane.key)?.querySelector('canvas');
  if (canvas) drawLane(canvas, state.peaks.get(lane.key), lane.kind);
  if (hooks.following?.()) hooks.renderFollow?.();
}

export function renderTimeline() {
  if (edits.deferPaint('timeline', renderTimeline)) return;
  const root = $('timeline');
  // Track rows are reused across redraws (tracks.js), so a control the user is on keeps focus through a mute or a resize.
  const active = typeof root.contains === 'function' && root.contains(document.activeElement) ? document.activeElement : null;
  const held = root.style.minHeight;
  root.style.minHeight = root.offsetHeight + 'px';
  let filled;
  try {
    filled = fillTimeline(root);
  } finally {
    root.style.minHeight = held;
  }
  if (!filled) return;
  if (active && active.isConnected && document.activeElement !== active) active.focus({ preventScroll: true });
  updatePosition();
}

function fillTimeline(root) {
  clear(root);
  if (!state.song || !state.song.song) {
    root.append(h('p', { class: 'muted', text: 'No render loaded.' }));
    return false;
  }
  beginArrangement(root);
  const ids = trackIds();
  if (!ids.length) root.append(h('p', { class: 'muted', text: 'This song has no tracks yet.' }));
  const audio = new Map(lanes().map((lane) => [lane.key, lane]));
  const anySolo = [...state.mix.values()].some((item) => item.solo);
  // Every track gets a lane, rendered or not, so its controls and automation are always in the arrangement.
  const list = ids.map((id) => ({ key: 'track:' + id, kind: 'track', id, label: id }));
  if (audio.has('master')) list.push(audio.get('master'));
  if (!audio.size) root.append(h('p', { class: 'muted timeline-note', text: state.render ? 'This render has no audio on disk.' : 'No render loaded.' }));
  for (const lane of list) {
    const mix = lane.kind === 'track' ? state.mix.get(lane.id) : null;
    const silent = Boolean(mix && (mix.mute || (anySolo && !mix.solo)));
    const hasAudio = audio.has(lane.key);
    const canvas = hasAudio ? h('canvas', { role: 'img', 'aria-label': lane.label + ' waveform' }) : null;
    const body = h(
      'div',
      {
        class: 'lane-body' + (silent ? ' dim' : '') + (hasAudio ? '' : ' empty'),
        onclick: (event) => {
          if (!state.raw) return;
          const rect = body.getBoundingClientRect();
          const duration = songEnd();
          seek(clamp(((event.clientX - rect.left) / rect.width) * duration, 0, Math.max(0, duration - 0.05)));
        },
      },
      canvas || h('span', { class: 'lane-empty', text: state.render ? 'Not in this render' : 'Not rendered yet' }),
      h('div', { class: 'playhead', hidden: true }),
    );
    const row = lane.kind === 'track' ? trackRow(lane.id) : null;
    if (row) {
      const stateText = row.querySelector('.track-state');
      if (stateText) stateText.textContent = silent ? 'silent' : '';
    }
    const head = row || h('span', { class: 'lane-label', title: lane.label, text: lane.label });
    root.append(
      h(
        'div',
        { class: 'lane' + (lane.kind === 'track' && state.selected === lane.id ? ' selected' : '') + (silent ? ' silent' : ''), 'data-key': lane.key, 'data-tone': lane.kind === 'track' ? trackTone(lane.id) : null },
        head,
        body,
      ),
    );
    if (canvas) drawLane(canvas, state.peaks.get(lane.key), lane.kind);
    if (lane.kind === 'track') appendTrackAutomation(root, lane.id);
  }
  return true;
}
