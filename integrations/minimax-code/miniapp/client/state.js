import { postJson } from '/api.js';

export const $ = (id) => document.getElementById(id);

export const audio = $('audio');

export const enc = encodeURIComponent;

// Spaces cannot occur in a render tag, so this choice cannot mask a real tag.
export const AI_COMPARE = 'AI remaster';

export function renderKey() {
  return [state.songId, state.tag, state.renderVersion].join('|');
}

export const SYNTHS = ['pluck', 'pad', 'sub_bass', 'kit', 'saw', 'triangle', 'square', 'sine'];

export const MAX_LIVE_BYTES = 600e6;

// Above this much decoded audio, Live reads a render's stems in pieces.
export const LIMITS = { stream: MAX_LIVE_BYTES };

// What all stems of the loaded render would take decoded.
export function liveBytes() {
  if (!state.raw) return 0;
  const count = trackIds().filter((id) => state.raw.tracks[id] && state.raw.tracks[id].raw).length;
  return state.raw.frames * (count + Object.keys(state.raw.returns || {}).length) * 8;
}

export const state = {
  config: null,
  doctor: null,
  songs: [],
  songId: '',
  song: null,
  // The song as Studio last loaded it with its notes. A re-read in place (mixer, track lock) replaces song, not this.
  loaded: null,
  tags: [],
  tag: '',
  // The song and render the person last picked by name.
  picked: '',
  render: null,
  raw: null,
  peaks: new Map(),
  midi: null,
  midiTrack: '',
  selected: '',
  // The return whose Channel the Mixer's detail panel shows instead of the selected track.
  returnShown: '',
  mode: 'live',
  playing: false,
  liveOk: true,
  liveNote: '',
  journal: [],
  toldSeq: 0,
  jobs: [],
  worker: null,
  pane: 'inspector',
  mix: new Map(),
  hostTheme: false,
  plugins: [],
  instruments: [],
  variants: [],
  journalSeq: 0,
  genForm: { role: 'generate', name: '', prompt: '', seed: '42', stem: '', start: '0', end: '4', klass: 'drums', duration: '8', engine: '' },
  compareTag: '',
  aiComparison: null,
  compareOn: false,
  report: null,
  takes: {},
  models: null,
  modelsError: '',
  renderVersion: 0,
  renderAgain: null,
  rendering: false,
  renderingSong: '',
  saveFailed: false,
  editFailure: false,
  midiReview: null,
};

export const takesLoading = new Set();

// What pawmusic did to the open song without being asked (took a change back, set a damaged undo file
// aside) or cannot play in it. It stays until the musician presses OK, and OK is kept with the song.
const readNotices = new Set();
let shownNotices = [];
export function tellNotices(song) {
  const node = $('song-notice');
  if (!node) return;
  const id = state.songId;
  const rows = (song?.status?.notices || []).filter((row) => !readNotices.has(row.id));
  shownNotices = rows;
  node.hidden = !rows.length;
  if (!rows.length) return;
  $('song-notice-text').textContent = rows.map((row) => row.text).join(' ');
  $('song-notice-ok').onclick = () => {
    rows.forEach((row) => readNotices.add(row.id));
    node.hidden = true;
    postJson('/api/session/notice-ok', { id, ids: rows.map((row) => row.id) }).catch((error) => console.debug('The notice could not be closed for good.', error.message));
  };
}

// Notices the musician closed in another window leave this one too.
export function noticesRead(ids) {
  if (!ids?.some((id) => !readNotices.has(id))) return;
  ids.forEach((id) => readNotices.add(id));
  if (shownNotices.length) tellNotices({ status: { notices: shownNotices } });
}

export function h(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) {
        node.addEventListener(key.slice(2), value);
        (node.handlers ||= []).push([key.slice(2), value]);
      }
      else node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

// keeps(node) empties a container itself when something in it must stay where it is. later(key, fn) takes over
// a change to the screen that would move a control out from under a press.
export const repaint = { keeps: () => false, later: () => false };

export function clear(node) {
  if (repaint.keeps(node)) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function timing(song) {
  const bpm = Number(song.bpm) || 120;
  const ts = Array.isArray(song.time_signature) ? song.time_signature : [4, 4];
  const beatsPerBar = (Number(ts[0]) || 4) * (4 / (Number(ts[1]) || 4));
  const beat = 60 / bpm;
  return { bpm, beatsPerBar, beat, bar: beatsPerBar * beat };
}

export const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export const fmtBytes = (bytes) => (bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1048576).toFixed(2) + ' MB');

export const fmtSeconds = (seconds) => (Number.isFinite(seconds) ? seconds.toFixed(2) + ' s' : '–');

export const fmtDb = (value) => (Number.isFinite(value) ? value.toFixed(1) + ' dB' : '–');

// A notice that the routine messages right after it do not replace.
let notice = { text: '', until: 0 };

// Set while a Play is starting; work that can wait goes on once the song sounds.
let starting = null;
let started = null;
export function playStarting(is) {
  if (is === true && !started) starting = new Promise((resolve) => { started = resolve; });
  if (is === false && started) {
    started();
    starting = started = null;
  }
  return starting;
}

export function holdStatus(message) {
  notice = { text: message, until: Date.now() + 8000 };
  setStatus(message, false);
}

// detail: the full account behind a compact message, as its tooltip and read out with it.
export function setStatus(message, failed, detail) {
  if (repaint.later(failed ? 'alert' : 'status', () => setStatus(message, failed, detail))) return;
  if (!failed && Date.now() < notice.until) [message, detail] = [notice.text, undefined];
  const node = $('status');
  const alertNode = $('alert');
  node.title = !failed && detail ? detail : '';
  if (failed) {
    node.textContent = '';
    alertNode.textContent = message;
    alertNode.hidden = false;
  } else {
    node.textContent = message;
    if (detail && detail !== message && typeof node.append === 'function') {
      // The short line is read out first; the account follows without repeating its opening words.
      const rest = detail.startsWith(message + ' ') ? detail.slice(message.length + 1) : detail;
      node.append(h('span', { class: 'vh', text: ' ' + rest }));
    }
    if (!state.editFailure) {
      alertNode.textContent = '';
      alertNode.hidden = true;
    }
  }
}

export function liveFits() {
  if (!state.raw) return true;
  // A track taken out of the song since the render needs no stem.
  const rendered = Object.keys(state.render?.receipt?.track_stats || {}).filter((id) => !state.song || state.song.song.tracks?.[id]);
  if (rendered.some((id) => !state.raw.tracks[id]?.raw)) {
    state.liveNote = 'This render has no matching raw tracks. Render a new preview to enable live mixing.';
    return false;
  }
  state.liveNote = '';
  return true;
}

export function facts(rows) {
  const node = h('dl', { class: 'facts' });
  for (const [label, value] of rows) {
    node.append(h('dt', { text: label }));
    node.append(h('dd', null, value && value.nodeType ? value : String(value)));
  }
  return node;
}

export const trackIds = () => (state.song ? Object.keys(state.song.song.tracks || {}) : []);

export const track = (id) => state.song.song.tracks[id];

export const midiTrackIds = () => trackIds().filter((id) => track(id).kind === 'midi');

export function engineLabel(engine) {
  if (!engine || !engine.type) return 'audio';
  if (engine.type === 'synth') return 'synth ' + (engine.name || '');
  if (engine.type === 'paw') return 'paw ' + (engine.name || '');
  if (engine.type === 'strings') return (engine.name ? engine.name + ' ' : '') + 'strings';
  return engine.type;
}

export function syncMix() {
  state.mix.clear();
  for (const id of trackIds()) {
    const item = track(id);
    state.mix.set(id, { gain_db: Number(item.gain_db) || 0, pan: Number(item.pan) || 0, mute: Boolean(item.mute), solo: Boolean(item.solo) });
  }
}

export function masterFile() {
  if (!state.render) return null;
  const files = state.render.files.filter((file) => file.exists && file.kind === 'master');
  return files.find((file) => file.name === 'master-flac') || files[0] || null;
}

export function masterUrl() {
  // The follow view's before and after play a render of a kept state in place of the loaded master.
  if (state.hearUrl) return state.hearUrl;
  if (state.compareOn && state.compareTag === AI_COMPARE) {
    if (state.aiComparison?.key !== renderKey()) return '';
    return '/api/audio?id=' + enc(state.songId) + '&tag=' + enc(state.tag) + '&kind=master_ai&name=master&v=' + enc(state.aiComparison.version);
  }
  if (state.compareOn && state.compareTag) {
    return '/api/audio?id=' + enc(state.songId) + '&tag=' + enc(state.compareTag) + '&kind=master&name=master&v=compare-' + enc(state.compareTag);
  }
  const file = masterFile();
  if (!file) return '';
  return '/api/audio?id=' + enc(state.songId) + '&tag=' + enc(state.tag) + '&kind=master&name=' + enc(file.name) + '&v=' + state.renderVersion;
}

export function lanes() {
  const list = [];
  if (!state.render || !state.raw) return list;
  for (const id of trackIds()) {
    const info = state.raw.tracks[id];
    if (info && info.raw) list.push({ key: 'track:' + id, kind: 'track', id, label: id });
  }
  if (masterFile()) list.push({ key: 'master', kind: 'master', id: 'master', label: 'Master' });
  return list;
}

// Where the shown render's file sits in song time. A loop or range render's file holds only its own stretch of
// the song, so nothing may take the file's clock or length for the song's.
export function fileStart() {
  const receipt = state.render?.receipt;
  return (receipt?.range?.start_frame ?? 0) / (receipt?.sample_rate || 48000);
}

export const fileEnd = () => fileStart() + (state.render?.receipt.seconds ?? 0);

// Where the song ends, on screen and in Live: its last bar and the tail, as a full render of it has them. The
// timeline is the song's own, whatever the loaded render holds, and whether there is one. A render of a part,
// which a looped song's is, has no tail to speak for.
export function songEnd() {
  const song = state.song?.song;
  if (!song) return fileEnd();
  const bars = (Number(song.bars) || 0) * timing(song).bar;
  const receipt = state.render?.receipt;
  if (receipt && (receipt.loop_seam || receipt.range?.trimmed || fileStart() > 0)) return Math.max(fileEnd(), bars);
  return bars + Number(song.master?.tail_pad_s ?? 2);
}

export function loopBounds() {
  if (!$('loop').checked || !state.song) return null;
  const t = timing(state.song.song);
  const loop = state.song.song.loop || {};
  // On whole samples: a loop point between two of them makes every later pass an interpolation.
  const whole = (seconds) => Math.round(seconds * 48000) / 48000;
  if (loop.enabled) return { start: whole(loop.start_bar * t.bar), end: whole((loop.end_bar ?? state.song.song.bars) * t.bar) };
  const seconds = songEnd();
  return seconds > 0 ? { start: 0, end: seconds } : null;
}
