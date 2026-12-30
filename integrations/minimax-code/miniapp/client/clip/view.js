// One recording over the whole work area, with the transport kept: the picture is
// the tool. Every change is one call of clip.edit, the same one an agent makes,
// and one Undo.
import { $, state, h, enc, clamp, setStatus } from '/state.js';
import { getJson, postJson } from '/api.js';
import { hooks } from '/hooks.js';
import { live } from '/live.js';
import { position, seek, startCheck } from '/playback.js';
import { refreshJournal } from '/journal.js';
import { trackTone } from '/controls.js';
import { pitchName } from '/roll.js';
import { seg, menu, pill } from '/tools/controls.js';
import { icon } from '/tools/icons.js';
import { makeSheet, onPhone } from '/tools/sheet.js';
import { num, signed } from '/tools/format.js';
import { clipPieces, draft, onPrinted } from '/clip/live.js';
import { aimFor, barSeconds, shapeOf } from '/clip/model.js';
import { drawWave, waveHit, yToDb, dbToY, topOf, TITLE } from '/clip/wave.js';
import { drawNotes, notesHit, range, yToPitch, pitchToY, yToLine, KEYS_W } from '/clip/notes.js';
import { waveRows, noteRows } from '/clip/rows.js';
import { initRepair, repairRows, drawRepair, drawFound, repairDown, repairMove, repairUp, repairKey, stopRepairSound } from '/clip/repair.js';
import { wordRow, blank } from '/clip/words.js';
import * as words from '/clip/names.js';
import { recordingName } from '/recordings.js';

// Live is laid again this often at most while something is dragged.
const HEAR_MS = 120;
const KEPT = 'pawmusic-clip';

const view = {
  track: '',
  songId: '',
  data: null,
  pieces: null,
  sung: null,
  seen: '',
  clip: '',
  tab: 'wave',
  // What a double-click and a drag draw on the notes tab: notes, pitch or stretch.
  draws: 'notes',
  point: -1,
  note: -1,
  // The chosen word of the chosen clip, whether a change goes to every such word, and what the word finder is doing.
  word: -1,
  every: false,
  finder: null,
  pps: 100,
  scroll: 0,
  lo: 55,
  hi: 72,
  drag: null,
  draftClips: null,
  moving: null,
  voiceMove: null,
  copied: null,
  suggestion: null,
  all: false,
  busy: 0,
  message: '',
  turn: 0,
  // The picture had no width when the time scale was to be fitted to it.
  unfitted: false,
};
try {
  view.all = Boolean(JSON.parse(globalThis.localStorage?.getItem(KEPT) || '{}').all);
} catch {
  // A browser that keeps nothing still works for this visit.
}
let root = null;
let canvas = null;
// On a phone the clip comes up as a full-height sheet, like the Channel; made once and kept.
let sheet = null;
const inSheet = () => Boolean(sheet && root.parentElement === sheet.body);

function intoSheet(title) {
  if (!sheet) {
    sheet = makeSheet({ title, closes: 'Close the clip' });
    sheet.drawer.querySelector('ui-drawer-content').classList.add('clip-sheet');
    sheet.drawer.addEventListener('openchange', (event) => {
      if (event.target === sheet.drawer && event.detail.value === false && view.track) close();
    });
  }
  sheet.title.textContent = title;
  sheet.body.append(root);
  sheet.drawer.open = true;
}
let queue = Promise.resolve();
// Edits sent and not yet saved. The view shows them and builds the next edit on
// them, so a second edit made before the first is saved keeps the first.
const unsaved = new Set();

const song = () => state.song?.song;
const trackOf = (id) => song()?.tracks?.[id];
const isAudio = (track) => Boolean(track) && (track.kind === 'stem' || track.engine?.type === 'audio') && Boolean(track.source);
const clips = () => view.draftClips || view.data?.clips || [];
const chosen = () => clips().find((clip) => clip.id === view.clip) || clips()[0];
// A clip may play a recording of its own, so its trim ends where that one does.
const lengthOf = (clip) => view.data.recordings?.[clip?.id]?.seconds ?? view.data.seconds;
// What each clip plays, by clip, once the track's clips don't all play the same recording.
function playing() {
  const found = view.data?.recordings;
  if (!found || new Set(Object.values(found).map((item) => item.source)).size < 2) return {};
  return Object.fromEntries(Object.entries(found).map(([id, item]) => [id, recordingName(item.source)]));
}
const named = (clip) => [clip.id, playing()[clip.id], 'bar ' + round((Number(clip.start_bar) || 0) + 1, 2)].filter(Boolean).join(' \u00b7 ');
const bar = () => (song() ? barSeconds(song()) : 2);
const locked = () => Boolean(view.data?.locked || trackOf(view.track)?.locked);
const round = (v, digits = 3) => Number(v.toFixed(digits));
const sungOf = () => view.sung?.[chosen()?.id];
const listed = () => JSON.stringify(trackOf(view.track)?.clips ?? null);
const rollTracks = () => Object.entries(song()?.tracks || {}).filter(([, track]) => track.kind === 'midi').map(([id]) => id);

// The clip as a step leaves it, for the steps the page can show before they are saved.
function applied(clip, step) {
  const { op, clip: _, ...fields } = step;
  if (op === 'set') return { ...clip, ...fields };
  if (op === 'level') return { ...clip, level: fields.points };
  if (op === 'pitch_line' || op === 'stretch_line') return { ...clip, [op]: fields.points };
  if (op === 'tune') return { ...clip, tune: { ...clip.tune, ...fields } };
  if (op === 'stretch') return { ...clip, stretch: fields.factor };
  if (op === 'word') {
    const { index, set, same, remove } = fields;
    if (!set || same || remove || !clip.words?.[index]) return null;
    const words = [...clip.words];
    const fx = Object.fromEntries(Object.entries({ ...words[index].fx, ...set.fx }).filter(([, amount]) => amount));
    words[index] = { ...words[index], ...set, ...(set.fx || words[index].fx ? { fx } : {}) };
    if (words[index].fx && !Object.keys(words[index].fx).length) delete words[index].fx;
    return { ...clip, words };
  }
  if (op !== 'harmony') return null;
  const voices = [...(clip.harmonies || [])];
  if (fields.add) {
    if (fields.add.track) return null;
    voices.push(fields.add);
  } else if (fields.remove) voices.splice(fields.index, 1);
  else voices[fields.index] = { ...voices[fields.index], ...fields.set };
  return { ...clip, harmonies: voices };
}

function withUnsaved(list) {
  return [...unsaved].reduce((all, { songId, track, op }) => {
    if (songId !== view.songId || track !== view.track) return all;
    return all.map((item) => (item.id === op.clip ? { ...(applied(item, op) || item), edit: 1 } : item));
  }, list);
}

export function isOpen() {
  return Boolean(view.track);
}

export async function open(id) {
  if (!isAudio(trackOf(id))) {
    setStatus('Clips are edited on recordings. Choose an audio track.', true);
    return;
  }
  Object.assign(view, { track: id, songId: state.songId, data: null, pieces: null, sung: null, clip: '', point: -1, note: -1, word: -1, every: false, finder: blank(), draws: 'notes', draftClips: null, moving: null, voiceMove: null, suggestion: null, drag: null, message: 'Reading ' + id + '\u2026' });
  root.hidden = false;
  if (onPhone()) intoSheet(id + ' \u203a Clip');
  else $('workspace').classList.add('clip-open');
  render();
  if (!inSheet()) root.scrollIntoView({ block: 'start' });
  if (await load()) fit();
  canvas.focus({ preventScroll: true });
}

export function close() {
  if (view.track) draft(view.track, null);
  stopRepairSound();
  view.track = '';
  view.turn += 1;
  root.hidden = true;
  $('workspace')?.classList.remove('clip-open');
  if (inSheet()) {
    // Out of the sheet first: a closed sheet empties itself.
    $('workspace').append(root);
    sheet.drawer.open = false;
  }
  void hear();
  hooks.renderTimeline?.();
}

// Reads the clips as saved, their laid audio and, on the notes tab, what is sung.
async function load() {
  const turn = ++view.turn;
  const { track, songId } = view;
  const query = 'id=' + enc(songId) + '&track=' + enc(track);
  try {
    view.seen = listed();
    const notes = view.tab === 'notes';
    if (notes && !view.sung) say('Listening to the recording\u2026');
    const [data, pieces] = await Promise.all([getJson('/api/clip?' + query + (notes ? '&notes=curves' : '')), clipPieces(track, position())]);
    if (turn !== view.turn) return false;
    view.data = { ...data, clips: withUnsaved(data.clips) };
    view.pieces = pieces;
    view.sung = data.sung || null;
    if (!data.clips.some((clip) => clip.id === view.clip)) view.clip = data.clips[0].id;
    if (view.word >= (chosen().words?.length || 0)) view.word = -1;
    view.message = '';
    if (view.sung) {
      const sung = sungOf();
      if (sung) {
        [view.lo, view.hi] = range(sung);
        if (view.note >= sung.sings.notes.length) view.note = -1;
      }
    }
    render();
    return true;
  } catch (error) {
    if (turn !== view.turn) return false;
    view.message = error.message;
    render();
    return false;
  }
}

function say(text) {
  view.message = text;
  const node = root.querySelector('.clip-note');
  if (node) node.textContent = text || note();
}

// The path of a clip's own recording when the file is not there.
function gone(clip) {
  const found = view.data?.recordings?.[clip?.id];
  return found && found.seconds === null ? found.source : '';
}

// What the person should know about hearing the change.
function note() {
  // Said by the tool when the chosen clip is transposed and holds chords.
  const chords = view.data?.warnings?.find((text) => text.startsWith('Clip ' + view.clip + ':'));
  if (chords) return chords;
  if (locked()) return view.track + ' is locked: everything can be read, nothing moves. Unlock the track to change it.';
  if (gone(chosen())) return 'This clip is silent: its recording ' + gone(chosen()) + ' is missing from the song folder.';
  if (view.pieces && !view.pieces.live) return 'This track has plug-in effects: you hear clip changes after the next render.';
  if (view.pieces?.parts.some((part) => part.window)) return 'Still making the whole clip\u2026 for now you hear the part at the playhead.';
  if (view.pieces?.printing.length) return 'Repairing\u2026 you hear the last version until it is ready.';
  if (state.mode !== 'live') return 'Engine master plays the last render. Switch to Live mix, or render, to hear a change.';
  return live.clipNote || '';
}

// One call, one Undo. Calls run one after another, each on what the last one left.
function send(ops, why) {
  const { track, songId } = view;
  const mine = ops.filter((op) => applied({}, op)).map((op) => ({ songId, track, op }));
  for (const item of mine) unsaved.add(item);
  view.busy += 1;
  root.setAttribute('aria-busy', 'true');
  view.suggestion = null;
  if (mine.length && view.data) {
    view.draftClips = null;
    view.data.clips = withUnsaved(view.data.clips);
    rows();
    draw();
  }
  queue = queue.then(async () => {
    try {
      const res = await postJson('/api/clip/edit', { id: songId, track, base: view.data.base, ops, why });
      for (const item of mine) unsaved.delete(item);
      if (view.track !== track || state.songId !== songId) return;
      view.data.clips = withUnsaved(res.clips);
      view.data.base = res.base;
      // The page's song takes the saved clips at once, so nothing draws the old ones.
      trackOf(track).clips = res.clips;
      view.seen = listed();
      await after();
    } catch (error) {
      for (const item of mine) unsaved.delete(item);
      say(error.message);
      setStatus(error.message, true);
      if (view.track === track) {
        view.draftClips = null;
        draft(track, null);
        await load();
        say(error.message);
      }
    } finally {
      view.busy -= 1;
      if (!view.busy) root.removeAttribute('aria-busy');
    }
  });
  return queue;
}

// Brings the picture, Live and the journal in step with what was saved.
async function after() {
  if (!view.drag) {
    view.draftClips = null;
    view.moving = null;
    view.voiceMove = null;
    draft(view.track, null);
  }
  say({ notes: 'Singing it\u2026', repair: 'Repairing\u2026' }[view.tab] || '');
  await load();
  await hear();
  await refreshJournal();
  hooks.renderTimeline?.();
}

async function hear() {
  // The graph also plays under Engine master while the song differs from its render.
  if ((state.mode === 'live' || live.running) && live.ctx) await live.refresh(startCheck());
  const node = root.querySelector('.clip-note');
  if (node) node.textContent = view.message || note();
}

let hearing = 0;
let heardAt = 0;
// While dragging, Live follows what the pointer shows.
function hearDraft() {
  draft(view.track, view.draftClips);
  clearTimeout(hearing);
  const wait = Math.max(0, HEAR_MS - (performance.now() - heardAt));
  hearing = setTimeout(() => {
    heardAt = performance.now();
    void hear();
  }, wait);
}

function change(patch, id = view.clip) {
  view.draftClips = view.data.clips.map((clip) => (clip.id === id ? { ...clip, ...patch, edit: 1 } : clip));
  hearDraft();
  draw();
}

const ROOTS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

// ---- Suggest -------------------------------------------------------------------

// The engine measures the take and proposes; the agent reads the same proposal.
function suggest() {
  const sung = sungOf();
  if (!sung) return;
  view.suggestion = { ...sung.suggest, clip: chosen().id };
  rows();
}

function suggestionCard() {
  const found = view.suggestion;
  if (!found || found.clip !== chosen()?.id) return null;
  const where = found.scale === 'chromatic' ? 'the nearest note' : found.key + ' ' + words.scaleName(found.scale);
  return h(
    'div',
    { class: 'banner clip-suggestion', role: 'status' },
    icon('suggest'),
    h('p', null, h('b', { text: 'Correct ' + Math.round(found.amount * 100) + ' %, ' + words.speedWord(found.speed_ms) + '. ' }),
      'The notes sit ' + found.cents + ' cents from ' + where + ' on average.'),
    pill('Keep', () => send([{ op: 'tune', clip: found.clip, amount: found.amount, speed_ms: found.speed_ms, key: found.key, scale: found.scale }], 'Corrected pitch as suggested'), { cls: 'strong', locked: locked() }),
    pill('Not now', () => {
      view.suggestion = null;
      rows();
    }),
  );
}

// ---- the picture -------------------------------------------------------------

function colors() {
  const css = getComputedStyle(root);
  const read = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  return {
    grid: read('--mcode-grid', '#8883'),
    text: read('--mcode-text', '#111'),
    muted: read('--mcode-text-muted', '#555'),
    subtle: read('--mcode-text-subtle', '#777'),
    accent: read('--mcode-accent', '#09f'),
    onAccent: read('--mcode-accent-on', '#fff'),
    bed: read('--pm-bed', '#fff'),
    // The card glass of the chips and fields below the picture.
    glass: read('--ch-card', '#8882'),
    edge: read('--ch-card-line', '#8886'),
    tone: read('--tone', read('--mcode-note', '#09f')),
    // The track colour pulled towards the ink, which is light on dark and dark on light.
    core: 'color-mix(in srgb, ' + read('--tone', read('--mcode-note', '#09f')) + ' 62%, ' + read('--mcode-text', '#111') + ')',
    voices: [2, 3, 4, 5].map((n) => read('--pm-tone-' + n, '#09f')),
    fader: read('--clip-fader', '#8b95a5'),
    font: read('--clip-font', 'system-ui, sans-serif'),
    mono: read('--pm-mono', 'monospace'),
  };
}

// The clips as the core lays them now.
function shapes() {
  if (!view.pieces) return [];
  const out = [];
  for (const part of view.pieces.parts) {
    const clip = clips().find((item) => item.id === part.clip.id);
    if (!clip) continue;
    try {
      out.push({ clip, shape: shapeOf(view.pieces.core, part, view.pieces.audio(part.file), clip, bar()) });
    } catch (error) {
      say(error.message);
    }
  }
  return out;
}

let model = null;
function draw() {
  if (!canvas || root.hidden) return;
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 1;
  const height = canvas.clientHeight || 1;
  if (canvas.width !== Math.floor(width * ratio) || canvas.height !== Math.floor(height * ratio)) {
    canvas.width = Math.floor(width * ratio);
    canvas.height = Math.floor(height * ratio);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const items = shapes();
  model = { colors: colors(), scroll: view.scroll, pps: view.pps, bar: bar(), clips: items, selected: view.clip, point: view.point, locked: locked(), playing: playing() };
  if (view.tab === 'wave') {
    Object.assign(model, { words: items.some((item) => item.clip.words?.length), word: view.word });
    drawWave(ctx, width, height, model);
    drawFound(ctx, width, height, model);
  } else if (view.tab === 'repair') drawRepair(ctx, width, height, model);
  else {
    const sung = sungOf();
    const item = items.find((entry) => entry.clip.id === view.clip);
    if (!sung || !item) return;
    const voices = (item.clip.harmonies || []).map((v, i) => ({ v, i })).filter(({ v }) => !v.mute).map(({ i }) => i);
    Object.assign(model, {
      sung, shape: item.shape, clip: item.clip, voices, start: item.shape.start, lo: view.lo, hi: view.hi,
      selected: view.note, moving: view.moving, voiceMove: view.voiceMove, draws: view.draws,
    });
    drawNotes(ctx, width, height, model);
  }
  head();
}

function extent() {
  const items = shapes();
  if (!items.length) return [0, 8];
  return [Math.min(...items.map((i) => i.shape.start)), Math.max(...items.map((i) => i.shape.end))];
}

// The notes and repair pictures keep a margin at the left for their scale; time starts beside it.
function gutter() {
  return view.tab === 'wave' ? 0 : KEYS_W;
}

// The picture's width that view.pps was last set for.
let wide = 0;

export function fit() {
  const [from, to] = view.tab === 'wave' ? extent() : extentOfChosen();
  view.unfitted = !canvas.clientWidth;
  wide = canvas.clientWidth;
  const width = (canvas.clientWidth || 800) - gutter();
  const pad = Math.max(0.05, (to - from) * 0.02);
  view.pps = clamp(width / Math.max(0.2, to - from + 2 * pad), 4, 4000);
  view.scroll = from - pad;
  draw();
}

function extentOfChosen() {
  const item = shapes().find((entry) => entry.clip.id === view.clip);
  return item ? [item.shape.start, item.shape.end] : extent();
}

function zoom(factor, at) {
  const x = at ?? (canvas.clientWidth || 800) / 2;
  const left = gutter();
  const second = view.scroll + (x - left) / view.pps;
  view.pps = clamp(view.pps * factor, 4, 4000);
  view.scroll = second - (x - left) / view.pps;
  draw();
}

function head() {
  const line = root.querySelector('.clip-playhead');
  if (!line) return;
  const x = (position() - view.scroll) * view.pps + gutter();
  const inside = x >= gutter() && x <= canvas.clientWidth;
  line.hidden = !inside;
  if (inside) line.style.transform = 'translateX(' + x + 'px)';
}

function tick() {
  if (view.track && !root.hidden) head();
  requestAnimationFrame(tick);
}

// ---- the value at the point you are holding ----------------------------------

function bubble(px, py, strong, rest) {
  const node = root.querySelector('.readout');
  if (!strong) {
    node.replaceChildren();
    return;
  }
  node.replaceChildren(h('b', { text: strong }), ...(rest ? [h('span', { text: rest })] : []));
  const half = node.offsetWidth / 2;
  node.style.left = clamp(px, half + 4, canvas.clientWidth - half - 4) + 'px';
  node.style.top = (py > 48 ? py - 42 : py + 18) + 'px';
}

const secs = (v) => num(v, 2) + ' s';

function describe(hit, px, py) {
  if (!hit || hit.type === 'empty' || hit.type === 'clip') return bubble();
  const clip = clips().find((c) => c.id === hit.clip?.id) || chosen();
  if (hit.type === 'fadeIn') return bubble(px, py, 'Fade in ' + secs(Number(clip.fade_in_s) || 0));
  if (hit.type === 'fadeOut') return bubble(px, py, 'Fade out ' + secs(Number(clip.fade_out_s) || 0));
  if (hit.type === 'trimL') return bubble(px, py, 'Starts ' + secs(Number(clip.trim_start_s) || 0), 'into the take');
  if (hit.type === 'trimR') return bubble(px, py, 'Ends ' + secs(clip.trim_end_s ?? lengthOf(clip)), 'into the take');
  if (hit.type === 'move') return bubble(px, py, 'Bar ' + round((Number(clip.start_bar) || 0) + 1, 2), 'drag to move');
  if (hit.type === 'point') {
    const point = (clip.level || [])[hit.index];
    return point ? bubble(px, py, signed(point[1]) + ' dB', 'at ' + secs(point[0])) : bubble();
  }
  if (hit.type === 'line') {
    const point = (chosen()[view.draws + '_line'] || [])[hit.index];
    if (!point) return bubble();
    const value = view.draws === 'pitch' ? signed(point[1], 1) + ' half steps' : Math.round(point[1] * 100) + ' % length';
    return bubble(px, py, value, 'at ' + secs(point[0]));
  }
  if (hit.type === 'vibrato' || hit.type === 'drift') {
    const note = sungOf().notes[hit.index];
    const value = view.moving?.[hit.type] ?? note[hit.type] ?? chosen().tune?.[hit.type] ?? 1;
    return bubble(px, py, (hit.type === 'vibrato' ? 'Vibrato ' : 'Drift ') + (hit.type === 'vibrato' ? words.vibratoWord(value) : words.driftWord(value)));
  }
  if (hit.type === 'voice') {
    const voice = chosen().harmonies[hit.voice];
    const steps = view.voiceMove?.index === hit.voice ? view.voiceMove.steps : voice.steps ?? 2;
    return bubble(px, py, voice.notes ? 'Sings the roll\u2019s notes' : words.intervalName(steps), 'voice ' + (hit.voice + 1));
  }
  if (hit.type.startsWith('note')) {
    const sung = sungOf();
    const now = view.moving?.index === hit.index ? view.moving : sung.sings.notes[hit.index];
    if (hit.type === 'noteL') return bubble(px, py, 'Starts ' + secs(now.a));
    if (hit.type === 'noteR') return bubble(px, py, 'Ends ' + secs(now.b));
    const off = Math.round((now.pitch - Math.round(now.pitch)) * 100);
    const moved = now.pitch - Math.round(sung.notes[hit.index].pitch);
    return bubble(px, py, pitchName(Math.round(now.pitch)), [off ? signed(off, 0) + ' cents' : '', Math.round(moved) ? words.moveWord(moved) : ''].filter(Boolean).join(' \u00b7 '));
  }
  return bubble();
}

// ---- pointer and keys --------------------------------------------------------

const local = (event) => {
  const box = canvas.getBoundingClientRect();
  return [event.clientX - box.left, event.clientY - box.top, box.height];
};
const secondAt = (px) => view.scroll + (px - gutter()) / view.pps;
const hitAt = (px, py, height) => {
  if (!model) return { type: 'empty' };
  if (view.tab === 'wave') return waveHit(px, py, height, model);
  return model.sung ? notesHit(px, py, height, model) : { type: 'empty' };
};

const CURSORS = { word: 'pointer', wordL: 'col-resize', wordR: 'col-resize', fadeIn: 'ew-resize', fadeOut: 'ew-resize', trimL: 'col-resize', trimR: 'col-resize', noteL: 'col-resize', noteR: 'col-resize', move: 'grab', point: 'move', line: 'move', note: 'ns-resize', vibrato: 'ns-resize', drift: 'ns-resize', voice: 'ns-resize' };

function down(event) {
  if (!view.data || !model || event.button > 0) return;
  if (view.tab === 'repair') return repairDown(event, canvas, view);
  canvas.focus({ preventScroll: true });
  const [px, py, height] = local(event);
  const hit = hitAt(px, py, height);
  canvas.setPointerCapture(event.pointerId);
  view.drag = { hit, x: px, y: py, moved: false, add: event.ctrlKey || event.metaKey, before: hit.clip ? { ...hit.clip } : null, scroll: view.scroll };
  if (hit.clip && hit.clip.id !== view.clip) {
    view.clip = hit.clip.id;
    view.point = -1;
    view.word = -1;
    rows();
  }
  if (hit.type.startsWith('word') && view.word !== hit.index) {
    view.word = hit.index;
    view.drag.chose = true;
  }
  if (hit.type === 'point' || hit.type === 'line') view.point = hit.index;
  if (view.tab === 'notes' && hit.type.startsWith('note')) view.note = hit.index;
  else if (view.tab === 'notes' && hit.type === 'empty' && view.draws === 'notes') view.note = -1;
  describe(hit, px, py);
  draw();
}

function move(event) {
  if (view.tab === 'repair') return repairMove(event, canvas, view);
  const [px, py, height] = local(event);
  const drag = view.drag;
  if (!drag) {
    if (!model) return;
    const hit = hitAt(px, py, height);
    canvas.style.cursor = locked() ? 'default' : CURSORS[hit.type] || 'default';
    describe(hit, px, py);
    return;
  }
  if (!drag.moved && Math.hypot(px - drag.x, py - drag.y) < 3) return;
  drag.moved = true;
  const { hit, before } = drag;
  const dt = (px - drag.x) / view.pps;
  if (hit.type === 'empty' || hit.type === 'clip') {
    view.scroll = drag.scroll - dt;
    draw();
    return;
  }
  if (locked()) return;
  if (hit.type === 'word') return;
  if (hit.type === 'wordL' || hit.type === 'wordR') {
    change({ words: retimed(before.words, hit, hit.shape.toRecording(secondAt(px))) });
  } else if (hit.type.startsWith('note')) {
    const note = hit.note;
    const moving = { index: hit.index, a: note.a, b: note.b, pitch: note.pitch };
    if (hit.type === 'note') {
      const pitch = note.pitch + (yToPitch(py, height, model) - yToPitch(drag.y, height, model));
      moving.pitch = event.altKey ? round(pitch, 2) : Math.round(pitch);
    } else if (hit.type === 'noteL') moving.a = Math.min(note.b - 0.03, Math.max(0, note.a + dt));
    else moving.b = Math.max(note.a + 0.03, note.b + dt);
    view.moving = moving;
  } else if (hit.type === 'vibrato' || hit.type === 'drift') {
    view.moving = { ...hit.note, index: hit.index, [hit.type]: round(clamp(Math.round((hit.value + (drag.y - py) / 80) * 20) / 20, 0, 2), 2) };
  } else if (hit.type === 'voice') {
    const semitones = yToPitch(py, height, model) - yToPitch(drag.y, height, model);
    view.voiceMove = { index: hit.voice, semitones, steps: clamp((chosen().harmonies[hit.voice].steps ?? 2) + Math.round((semitones * 7) / 12), -14, 14) };
  } else if (hit.type === 'line') {
    const name = view.draws + '_line';
    const points = (chosen()[name] || []).map((p) => [...p]);
    const source = drag.points || (drag.points = points);
    const next = source.map((p) => [...p]);
    const lo = next[hit.index - 1]?.[0] ?? model.shape.from;
    const hi = next[hit.index + 1]?.[0] ?? model.shape.to;
    const t = clamp(model.shape.toRecording(secondAt(px)), lo, hi);
    next[hit.index] = [round(t, 4), yToLine(py, height, model)];
    change({ [name]: next });
  } else {
    const shape = hit.shape;
    const length = shape.end - shape.start;
    if (hit.type === 'fadeIn') change({ fade_in_s: round(clamp((Number(before.fade_in_s) || 0) + dt, 0, length)) });
    else if (hit.type === 'fadeOut') change({ fade_out_s: round(clamp((Number(before.fade_out_s) || 0) - dt, 0, length)) });
    else if (hit.type === 'move') change({ start_bar: round(Math.max(0, (Number(before.start_bar) || 0) + dt / bar()), 6) });
    else if (hit.type === 'trimL') {
      const from = Number(before.trim_start_s) || 0;
      const by = clamp(dt, -Math.min(from, shape.start), length - 0.05);
      change({ trim_start_s: round(from + by, 6), start_bar: round((shape.start + by) / bar(), 6) });
    } else if (hit.type === 'trimR') {
      const end = before.trim_end_s ?? lengthOf(before);
      const from = Number(before.trim_start_s) || 0;
      change({ trim_end_s: round(clamp(end + dt, from + 0.05, lengthOf(before)), 6) });
    } else if (hit.type === 'point') {
      const points = (before.level || []).map((p) => [...p]);
      const t = clamp(shape.toRecording(secondAt(px)), shape.from, shape.to);
      const lo = points[hit.index - 1]?.[0] ?? shape.from;
      const hi = points[hit.index + 1]?.[0] ?? shape.to;
      points[hit.index] = [round(clamp(t, lo, hi), 4), round(yToDb(py, height, topOf(model)) - (Number(before.gain_db) || 0), 1)];
      change({ level: points });
    }
  }
  draw();
  describe(hit, px, py);
}

// One edge of a word at a new time. A word it touches gives way, so words never overlap.
function retimed(words, { type, index, shape }, at) {
  const next = words.map((word) => ({ ...word }));
  const word = next[index];
  if (type === 'wordL') {
    const before = next[index - 1];
    word.a = round(clamp(at, before ? before.a + 0.02 : shape.from, word.b - 0.02), 3);
    if (before && before.b > word.a) before.b = word.a;
  } else {
    const later = next[index + 1];
    word.b = round(clamp(at, word.a + 0.02, later ? later.b - 0.02 : shape.to), 3);
    if (later && later.a < word.b) later.a = word.b;
  }
  return next;
}

function up(event) {
  if (view.tab === 'repair') return repairUp(event, canvas, view);
  const drag = view.drag;
  view.drag = null;
  if (!drag) return;
  const [px, py] = local(event);
  const { hit } = drag;
  if (!drag.moved && hit.type.startsWith('word')) {
    rows();
    draw();
    return;
  }
  if (!drag.moved) {
    if (drag.add) again(event);
    else if (hit.type === 'empty' || hit.type === 'clip') seek(Math.max(0, secondAt(px)));
    else rows();
    describe(hit, px, py);
    return;
  }
  bubble();
  if (hit.type === 'word') {
    rows();
    return;
  }
  if (hit.type === 'wordL' || hit.type === 'wordR') {
    const was = drag.before.words;
    const now = view.draftClips?.find((clip) => clip.id === hit.clip.id)?.words || was;
    const ops = now.flatMap((word, index) => (word.a !== was[index].a || word.b !== was[index].b ? [{ op: 'word', clip: hit.clip.id, index, set: { a: word.a, b: word.b } }] : []));
    if (ops.length) void send(ops, 'Moved a word\u2019s edge');
    return;
  }
  if (hit.type.startsWith('note')) {
    const moving = view.moving;
    if (!moving) return;
    const sung = sungOf();
    const stretch = Number(chosen().stretch) || 1;
    const op = { op: 'note', clip: view.clip, note: moving.index };
    if (hit.type === 'note') op.to = aimFor(chosen(), sung.notes[moving.index], moving.pitch);
    else op[hit.type === 'noteL' ? 'start' : 'end'] = round(sung.from_s + (hit.type === 'noteL' ? moving.a : moving.b) / stretch, 4);
    void send([op], hit.type === 'note' ? 'Moved a note to ' + pitchName(Math.round(moving.pitch)) : 'Changed a note\u2019s timing');
    return;
  }
  if (hit.type === 'vibrato' || hit.type === 'drift') {
    if (view.moving) void send([{ op: 'note', clip: view.clip, note: hit.index, [hit.type]: view.moving[hit.type] }], 'Set a note\u2019s ' + hit.type);
    return;
  }
  if (hit.type === 'voice') {
    const next = view.voiceMove;
    if (next) void send([{ op: 'harmony', clip: view.clip, index: hit.voice, set: { steps: next.steps } }], 'Moved a harmony voice to ' + words.intervalName(next.steps));
    return;
  }
  const next = view.draftClips?.find((clip) => clip.id === (hit.clip?.id ?? view.clip));
  if (!next) return;
  const fields = { fadeIn: ['fade_in_s'], fadeOut: ['fade_out_s'], move: ['start_bar'], trimL: ['trim_start_s', 'start_bar'], trimR: ['trim_end_s'] }[hit.type];
  if (hit.type === 'point') void send([{ op: 'level', clip: next.id, points: next.level }], 'Moved a level point');
  else if (hit.type === 'line') void send([{ op: view.draws + '_line', clip: next.id, points: next[view.draws + '_line'] }], 'Moved a point of the ' + view.draws + ' line');
  else if (fields) void send([{ op: 'set', clip: next.id, ...Object.fromEntries(fields.map((key) => [key, next[key]])) }], { fadeIn: 'Set the fade in', fadeOut: 'Set the fade out', move: 'Moved a clip', trimL: 'Trimmed a clip', trimR: 'Trimmed a clip' }[hit.type]);
}

// A double click (or Ctrl-click) adds a point to a line, or puts a note back as sung.
function again(event) {
  if (!view.data || !model || locked()) return;
  const [px, py, height] = local(event);
  if (view.tab === 'wave') {
    const hit = waveHit(px, py, height, model);
    if (hit.type === 'clip') addPoint(hit, secondAt(px), yToDb(py, height, topOf(model)));
    return;
  }
  if (!model.sung) return;
  if (view.draws !== 'notes') {
    const name = view.draws + '_line';
    const t = round(clamp(model.shape.toRecording(secondAt(px)), model.shape.from, model.shape.to), 4);
    const points = [...(chosen()[name] || []), [t, yToLine(py, height, model)]].sort((a, b) => a[0] - b[0]);
    view.point = points.findIndex((p) => p[0] === t);
    void send([{ op: name, clip: view.clip, points }], 'Drew the ' + view.draws + ' line');
    return;
  }
  const hit = notesHit(px, py, height, model);
  if (hit.type === 'note') resetNote(hit.index);
}

function addPoint(hit, second, db) {
  const { clip, shape } = hit;
  const t = round(clamp(shape.toRecording(second), shape.from, shape.to), 4);
  const points = [...(clip.level || []), [t, round(db - (Number(clip.gain_db) || 0), 1)]].sort((a, b) => a[0] - b[0]);
  view.point = points.findIndex((p) => p[0] === t);
  void send([{ op: 'level', clip: clip.id, points }], 'Drew the level line');
}

const under = () => {
  const found = shapes().find((entry) => entry.clip.id === chosen().id);
  return found && position() > found.shape.start && position() < found.shape.end ? found : null;
};

function pointAtPlayhead() {
  const found = under();
  if (!found) return say('Move the playhead onto ' + chosen().id + ' first.');
  // The line's own level there, not the heard one: fades and word levels stay their own.
  const points = found.clip.level || [];
  const t = found.shape.toRecording(position());
  const next = points.findIndex(([at]) => at > t);
  const [a, da] = points[next < 0 ? points.length - 1 : Math.max(0, next - 1)] || [0, 0];
  const [b, db] = next > 0 ? points[next] : [a, da];
  const line = b > a ? da + ((db - da) * clamp(t - a, 0, b - a)) / (b - a) : da;
  addPoint(found, position(), line + (Number(found.clip.gain_db) || 0));
}

const resetNote = (index) => void send([{ op: 'note', clip: view.clip, note: index, reset: true }], 'Put a note back as sung');

function removePoint() {
  const clip = chosen();
  const name = view.tab === 'wave' ? 'level' : view.draws + '_line';
  const points = (clip[name] || []).filter((_, i) => i !== view.point);
  view.point = -1;
  bubble();
  void send([{ op: name, clip: clip.id, points }], 'Removed a point');
}

function keys(event) {
  if (!view.data) return;
  if (view.tab === 'repair' && repairKey(event)) return event.preventDefault();
  const step = event.shiftKey ? 0.1 : 1;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (view.tab === 'wave' && view.word >= 0) choose(-1);
    else close();
  } else if (view.tab === 'wave' && view.word >= 0 && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    event.preventDefault();
    choose(clamp(view.word + (event.key === 'ArrowRight' ? 1 : -1), 0, (chosen().words?.length || 1) - 1));
  } else if (event.key === '+' || event.key === '=') zoom(1.4);
  else if (event.key === '-') zoom(1 / 1.4);
  else if ((event.key === 'Delete' || event.key === 'Backspace') && view.point >= 0 && !locked()) {
    event.preventDefault();
    removePoint();
  } else if (view.tab === 'notes' && view.sung) {
    const notes = sungOf()?.sings.notes || [];
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      view.note = clamp(view.note + (event.key === 'ArrowRight' ? 1 : -1), 0, notes.length - 1);
      rows();
      draw();
    } else if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && notes[view.note] && !locked()) {
      const to = round(Math.round(notes[view.note].pitch / step) * step + (event.key === 'ArrowUp' ? step : -step), 2);
      void send([{ op: 'note', clip: view.clip, note: view.note, to: aimFor(chosen(), sungOf().notes[view.note], to) }], 'Moved a note');
    } else return;
    event.preventDefault();
  }
}

// ---- the rows under the picture ------------------------------------------------

// The song's key as the engine reads it: "Am", "A minor", "Bb".
function songKey() {
  const found = /^\s*([A-Ga-g])([#b]?)\s*(.*?)\s*$/.exec(String(song()?.key || ''));
  if (!found) return null;
  const flats = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#' };
  const name = found[1].toUpperCase() + found[2];
  const key = flats[name] || name;
  const rest = found[3].toLowerCase();
  const scale = ['', 'maj', 'major'].includes(rest) ? 'major' : ['m', 'min', 'minor'].includes(rest) ? 'minor' : null;
  return ROOTS.includes(key) && scale ? [key, scale] : null;
}

const api = () => ({
  view, clip: chosen(), sung: sungOf(), off: locked(), all: view.all, rollTracks: rollTracks(), seconds: view.data ? lengthOf(chosen()) : 0, playing: playing(),
  current: chosen, send: (ops, why) => void send(ops, why), change, say, rows, under, position, songKey,
  removePoint, pointAtPlayhead, resetNote, choose, saved,
});

function choose(index) {
  view.word = index;
  view.point = -1;
  rows();
  draw();
}

// Words were put on a clip outside the queue of edits (finding them takes a while).
function saved(track, songId, res) {
  view.busy += 1;
  root.setAttribute('aria-busy', 'true');
  queue = queue.then(async () => {
    try {
      if (view.track !== track || state.songId !== songId) return;
      view.data.clips = withUnsaved(res.clips);
      view.data.base = res.base;
      trackOf(track).clips = res.clips;
      view.seen = listed();
      view.word = -1;
      if (res.clip) view.clip = res.clip;
      await after();
    } finally {
      view.busy -= 1;
      if (!view.busy) root.removeAttribute('aria-busy');
    }
  });
  return queue;
}

// Rebuilds the rows, keeping the focused control focused.
function rows() {
  const box = root.querySelector('.clip-tools');
  const active = box.contains(document.activeElement) ? document.activeElement : null;
  // Typing goes on where it was when the row is drawn again.
  const caret = active?.classList.contains('clip-lyrics') ? [active.selectionStart, active.selectionEnd] : null;
  const held = active && (active.getAttribute('aria-label') || active.closest('[aria-label]')?.getAttribute('aria-label'));
  box.textContent = '';
  const foot = root.querySelector('.ch-foot');
  foot.textContent = '';
  const clip = view.data && chosen();
  if (!clip) return;
  if (view.tab === 'wave') box.append(wordRow(api()), ...waveRows(api()));
  else if (view.tab === 'repair') box.append(...repairRows(api()));
  else if (!sungOf()) box.append(h('p', { class: 'muted', text: gone(chosen()) ? note() : view.message || 'Listening to the recording\u2026' }));
  else if (!sungOf().sings.notes.length) box.append(h('p', { class: 'muted', text: 'No sung notes were found in this clip.' }));
  else box.append(...[suggestionCard(), ...noteRows(api())].filter(Boolean));
  foot.append(
    view.tab === 'notes' ? pill('Suggest', suggest, { glyph: 'suggest', locked: locked() }) : h('span'),
    h('button', { type: 'button', class: 'pill', 'aria-pressed': String(view.all), onclick: () => {
      view.all = !view.all;
      try {
        globalThis.localStorage?.setItem(KEPT, JSON.stringify({ all: view.all }));
      } catch {
        // Kept for this visit only.
      }
      rows();
    } }, icon('sliders'), h('span', { text: 'All controls' })),
  );
  if (held) [...box.querySelectorAll('[aria-label]')].find((el) => el.getAttribute('aria-label') === held)?.focus?.({ preventScroll: true });
  if (caret) box.querySelector('.clip-lyrics')?.setSelectionRange(...caret);
}

function render() {
  if (!view.track) return;
  root.dataset.tab = view.tab;
  root.style.setProperty('--tone', 'var(--pm-tone-' + trackTone(view.track) + ')');
  const top = root.querySelector('.clip-head');
  const all = clips();
  const picker = all.length > 1
    ? menu('Clip ' + view.clip, [h('span', { text: named(chosen()) }), icon('chev')],
      all.map((clip) => [clip.id, named(clip)]), (id) => {
        view.clip = id;
        view.point = -1;
        view.note = -1;
        view.word = -1;
        const sung = sungOf();
        if (sung) [view.lo, view.hi] = range(sung);
        render();
        fit();
      }, { cls: 'types' })
    : null;
  top.replaceChildren(
    h('button', { type: 'button', class: 'pill clip-back', 'aria-label': 'Back to the arrangement', onclick: close }, h('span', { 'aria-hidden': 'true', text: '\u2190' }), h('span', { text: 'Arrangement' })),
    h('span', { class: 'ch-dot', style: '--dot:var(--tone)' }),
    h('h2', { class: 'clip-title', text: view.track }),
    ...(picker ? [picker] : []),
    seg('Clip picture', [['wave', 'Wave'], ['notes', 'Notes'], ['repair', 'Repair']], view.tab, { pick: (tab) => void showTab(tab) }),
    ...(view.tab === 'notes' ? [seg('What you draw', [['notes', 'Notes'], ['pitch', 'Pitch line'], ['stretch', 'Stretch line']], view.draws, { cls: 'small', pick: (what) => {
      view.draws = what;
      view.point = -1;
      bubble();
      draw();
    } })] : []),
    h('span', { class: 'ch-grow' }),
    h('div', { class: 'clip-zoom' }, pill('\u2212', () => zoom(1 / 1.5), { label: 'Zoom out' }), pill('Fit', fit), pill('+', () => zoom(1.5), { label: 'Zoom in' })),
  );
  root.querySelector('.clip-note').textContent = view.message || note();
  if (view.tab === 'repair') canvas.setAttribute('aria-label', 'Spectrum of ' + view.track + ' with found problems marked and numbered. Drag to choose a sound to paint out. Problems and repairs are listed below.');
  else canvas.setAttribute('aria-label', view.tab === 'wave' ? 'Clips of ' + view.track + ' with fades and level line. Exact values are in All controls.' : 'Sung notes of ' + view.track + '. Left and right choose a note, up and down move it.');
  rows();
  draw();
}

async function showTab(tab) {
  if (view.tab === tab) return;
  view.tab = tab;
  view.note = -1;
  view.point = -1;
  bubble();
  render();
  if (tab === 'notes' && !view.sung) await load();
  fit();
}

function build() {
  canvas = h('canvas', { class: 'clip-canvas', tabindex: '0', role: 'application' });
  canvas.addEventListener('pointerdown', down);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointerleave', () => { if (!view.drag) bubble(); });
  canvas.addEventListener('pointercancel', () => {
    view.drag = null;
    view.draftClips = null;
    view.moving = null;
    view.voiceMove = null;
    draft(view.track, null);
    bubble();
    draw();
    void hear();
  });
  canvas.addEventListener('dblclick', again);
  canvas.addEventListener('keydown', keys);
  canvas.addEventListener('wheel', (event) => {
    if (event.ctrlKey || event.metaKey) zoom(Math.exp(-event.deltaY / 200), local(event)[0]);
    else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      view.scroll += (event.deltaX || event.deltaY) / view.pps;
      draw();
    } else return;
    event.preventDefault();
  }, { passive: false });
  return h(
    'section',
    { id: 'clip-view', class: 'paw ch clip-view panel', 'aria-label': 'Clip', hidden: true },
    h('div', { class: 'clip-head' }),
    h('p', { class: 'muted clip-note', role: 'status' }),
    h('div', { class: 'clip-picture' }, canvas, h('div', { class: 'clip-playhead', hidden: true }), h('div', { class: 'readout', 'aria-hidden': 'true' })),
    h('div', { class: 'clip-tools' }),
    h('footer', { class: 'ch-foot' }),
  );
}

// The song changed under the view: an agent edit, Undo, a snapshot or a lock.
function follow() {
  if (!view.track || view.busy || view.drag) return;
  if (state.songId !== view.songId || !isAudio(trackOf(view.track))) {
    close();
    return;
  }
  if (listed() !== view.seen || Boolean(trackOf(view.track).locked) !== Boolean(view.data?.locked)) {
    view.sung = null;
    void load().then(() => hear());
  } else draw();
}

export function mount() {
  const timeline = $('timeline');
  const workspace = $('workspace');
  if (!timeline || !workspace || root) return;
  document.head.append(h('link', { rel: 'stylesheet', href: '/clip/clip.css' }));
  root = build();
  workspace.append(root);
  // A repair printed in the background is shown and heard as soon as it is ready.
  onPrinted(async (songId, track) => {
    if (view.track === track && view.songId === songId && !view.drag) await load();
    await hear();
  });
  initRepair({
    view,
    send,
    say,
    rows,
    draw,
    chosen,
    locked,
    shapes,
    // Where a moment of the song stands, as a musician says it.
    place: (seconds) => {
      const beats = Array.isArray(song()?.time_signature) ? Number(song().time_signature[0]) || 4 : 4;
      const beat = bar() / beats;
      const count = Math.max(0, Math.floor(seconds / beat + 1e-6));
      return 'bar ' + (Math.floor(count / beats) + 1) + ' beat ' + ((count % beats) + 1);
    },
    // Brings a stretch of song seconds into the middle of the picture.
    show: (from, to) => {
      const width = (canvas.clientWidth || 800) - gutter();
      const span = Math.max(1.5, (to - from) * 1.6);
      view.pps = clamp(width / span, 4, 4000);
      view.scroll = (from + to) / 2 - span / 2;
    },
    otherTracks: () => Object.keys(song()?.tracks || {}).filter((id) => id !== view.track && isAudio(trackOf(id))),
  });
  timeline.addEventListener('dblclick', (event) => {
    const lane = event.target.closest?.('.lane[data-key^="track:"]');
    if (lane && !event.target.closest('button, input, select') && isAudio(trackOf(lane.dataset.key.slice(6)))) void open(lane.dataset.key.slice(6));
  });
  // The keyboard way in: the same view for the selected track.
  hooks.openRepair = (id) => { view.tab = 'repair'; void open(id); };
  const opener = h('button', { id: 'open-clips', type: 'button', class: 'btn small', text: 'Clips', hidden: true });
  opener.addEventListener('click', () => void open(isAudio(trackOf(state.selected)) ? state.selected : Object.keys(song()?.tracks || {}).find((id) => isAudio(trackOf(id)))));
  $('add-track')?.before(opener);
  const watch = () => {
    opener.hidden = !Object.values(song()?.tracks || {}).some(isAudio);
    follow();
  };
  new MutationObserver(watch).observe(timeline, { childList: true });
  // A narrower or wider picture keeps showing the same stretch of time.
  new ResizeObserver(() => {
    const width = canvas.clientWidth;
    // The keys keep their width; only the time beside them scales.
    const keys = gutter();
    // A sheet that was still coming up is fitted once it has its width.
    if (width && view.unfitted) {
      wide = width;
      return fit();
    }
    if (width && wide && width !== wide) view.pps = clamp((view.pps * (width - keys)) / (wide - keys), 4, 4000);
    if (width) wide = width;
    draw();
  }).observe(canvas);
  watch();
  requestAnimationFrame(tick);
}
