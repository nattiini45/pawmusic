// The Check tab: which of a track's notes a recording supports. Nothing changes until the person
// accepts, and one accept, of one spot or several, is one Undo.
import { $, state, track, midiTrackIds, h, clear, timing, setStatus, enc } from '/state.js';
import { getJson, postJson } from '/api.js';
import { roll, flushSave, loadMidi } from '/midi.js';
import { pitchName } from '/roll.js';
import { hooks } from '/hooks.js';

const INSTRUMENTS = [['guitar', 'Guitar'], ['bass', 'Bass'], ['keys', 'Keys'], ['melody', 'One-line melody']];
const FILE = '\u0000file';
// What the panel holds for each song and track: the last check, what was accepted and what is ticked.
const kept = new Map();
const choice = new Map();
const player = new Audio();
let status = null;
let asking = false;
let busy = '';
let message = '';
let focus = '';
let drawn = '';

const active = () => state.pane === 'check' && Boolean(state.song);
const keyOf = () => state.songId + '|' + state.midiTrack;
const current = () => kept.get(keyOf());
const isRecording = (id) => track(id).kind === 'stem' || track(id).engine?.type === 'audio';
const recordings = () => Object.keys(state.song.song.tracks || {}).filter(isRecording);

function guess(id) {
  const words = (id + ' ' + (track(id).engine?.name || '') + ' ' + (track(id).engine?.bank || '')).toLowerCase();
  if (/bass/.test(words)) return 'bass';
  if (/piano|keys|organ|pad|rhodes|synth/.test(words)) return 'keys';
  if (/lead|melody|vocal|voice|flute|whistle|violin/.test(words)) return 'melody';
  return 'guitar';
}

function chosen() {
  const found = choice.get(keyOf()) || { recording: recordings()[0] || FILE, file: '', offset: '', instrument: guess(state.midiTrack) };
  choice.set(keyOf(), found);
  return found;
}

const beatsPerBar = () => timing(state.song.song).beatsPerBar;
function at(beat) {
  const per = beatsPerBar();
  const bar = Math.floor(beat / per + 1e-9);
  return 'bar ' + (bar + 1) + ', beat ' + Math.round((beat - bar * per + 1) * 100) / 100;
}
const capital = (text) => text[0].toUpperCase() + text.slice(1);

/** One line of the list: a proposed change, or a note the check could not decide. */
function spots(check) {
  const changes = check.proposals.map((p) => ({
    id: p.id, change: p, beat: p.beat ?? p.to_beat,
    text: p.kind === 'remove' ? pitchName(p.pitch) + ' doesn\u2019t match: remove it'
      : p.kind === 'repitch' ? pitchName(p.pitch) + ' doesn\u2019t match: sounds like ' + pitchName(p.to_pitch)
      : p.kind === 'move' ? pitchName(p.pitch) + ' doesn\u2019t match: starts at ' + at(p.to_beat)
      : pitchName(p.to_pitch) + ' seems to be missing',
  }));
  const undecided = check.notes.filter((n) => n.verdict === 'open').map((n) => ({
    id: 'u' + n.note, note: n, beat: n.beat,
    text: pitchName(n.pitch) + ' undecided' + (n.why ? ': it doubles a lower note' : ''),
  }));
  return [...changes, ...undecided].sort((a, b) => a.beat - b.beat);
}

// Accepted spots follow the file, so an Undo brings them back into the list.
function accepted(held) {
  const known = held.done.get(state.midi?.file_sha);
  if (known) held.last = known;
  return held.last;
}

function marks(held) {
  const done = accepted(held);
  const out = [];
  for (const spot of spots(held.check)) {
    if (done.has(spot.id)) continue;
    const p = spot.change;
    if (spot.note) out.push({ beat: spot.note.beat, dur: spot.note.dur, pitch: spot.note.pitch, kind: 'open' });
    if (p && p.kind !== 'add') out.push({ beat: p.beat, dur: p.dur, pitch: p.pitch, kind: 'contradicted' });
    if (p && p.kind !== 'remove') out.push({ beat: p.to_beat, dur: p.dur, pitch: p.to_pitch, kind: 'proposed' });
    if (spot.id !== focus) continue;
    const place = spot.note || (p.kind === 'add' ? { beat: p.to_beat, dur: p.dur, pitch: p.to_pitch } : p);
    out.push({ beat: place.beat, dur: place.dur, pitch: place.pitch, kind: 'focus' });
  }
  return out;
}

function drawMarks() {
  const held = active() && state.view !== 'mixer' && current();
  roll.setMarks(held && state.midi?.track === state.midiTrack ? marks(held) : []);
}

function show(spot) {
  focus = spot.id;
  if (state.view === 'mixer') hooks.showView('arrangement');
  const view = roll.getZoom();
  if (view.visibleBeats > 8 * beatsPerBar()) roll.setZoom(view.zoom * view.visibleBeats / (8 * beatsPerBar()), spot.beat, 0.3);
  const now = roll.getZoom();
  if (spot.beat < now.scrollBeat || spot.beat > now.scrollBeat + now.visibleBeats - 1) roll.setScroll(Math.max(0, spot.beat - now.visibleBeats / 4));
  for (const row of $('pane-check').querySelectorAll('.nc-item')) row.toggleAttribute('data-focus', row.dataset.id === focus);
  drawMarks();
  const canvas = $('roll');
  const box = canvas.getBoundingClientRect();
  if (box.top < 0 || box.bottom > window.innerHeight) canvas.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

async function run(label, work) {
  if (busy) return;
  busy = label;
  message = '';
  render();
  try {
    await work();
  } catch (error) {
    message = error.message;
  } finally {
    busy = '';
    render();
  }
}

async function askStatus() {
  if (status || asking) return;
  asking = true;
  try {
    status = await getJson('/api/midi/check');
  } catch (error) {
    message = error.message;
    status = { supported: false, failed: true };
  }
  asking = false;
  render();
}

const download = () => run('Downloading\u2026', async () => {
  status = await postJson('/api/midi/check/download', { confirm_bytes: status.to_download });
});

const check = () => run('Listening to the recording\u2026', async () => {
  const id = state.songId;
  const name = state.midiTrack;
  const pick = chosen();
  const file = pick.recording === FILE;
  const recording = file ? pick.file.trim() : pick.recording;
  if (!recording) throw new Error('Name the sound file to check against.');
  if (!(await flushSave())) throw new Error('Save the notes first: the last change could not be written.');
  const offset = file && pick.offset.trim() !== '' ? Number(pick.offset) : undefined;
  const found = await postJson('/api/midi/check', { id, track: name, recording, instrument: pick.instrument, offset_s: offset });
  const ticked = new Set(found.proposals.filter((p) => p.kind === 'repitch' || p.kind === 'move').map((p) => p.id));
  const none = new Set();
  kept.set(id + '|' + name, { check: found, ticked, done: new Map([[found.file_sha, none]]), last: none, heard: new Map() });
  focus = '';
});

const accept = () => run('Accepting\u2026', async () => {
  const id = state.songId;
  const name = state.midiTrack;
  const held = current();
  const done = accepted(held);
  const ids = [...held.ticked].filter((item) => !done.has(item));
  if (!ids.length) return;
  if (!(await flushSave())) throw new Error('Save the notes first: the last change could not be written.');
  const why = ids.length + (ids.length === 1 ? ' spot' : ' spots') + ' accepted from the note check against ' + held.check.recording + '.';
  const result = await postJson('/api/midi/check/apply', { id, track: name, check: held.check.check, accept: ids, why });
  if (!result.written) throw new Error('These spots were edited since the check, so nothing was accepted. Check again.');
  const now = new Set([...done, ...ids]);
  held.done.set(result.file_sha, now);
  held.last = now;
  if (state.songId === id && state.midiTrack === name) await loadMidi(name);
  await hooks.refreshJournal();
  setStatus('Accepted ' + ids.length + (ids.length === 1 ? ' spot' : ' spots') + '. One Undo takes it back.', false);
  void hooks.startRender(false);
});

const hear = (spot, which) => run('Preparing the sound\u2026', async () => {
  const held = current();
  let files = held.heard.get(spot.id);
  if (!files) {
    files = (await postJson('/api/midi/check/listen', { id: state.songId, track: state.midiTrack, check: held.check.check, proposal: spot.id })).files;
    held.heard.set(spot.id, files);
  }
  player.src = '/api/midi/check/audio?id=' + enc(state.songId) + '&track=' + enc(state.midiTrack) + '&file=' + enc(files[which]);
  await player.play();
});

const button = (label, onclick, extra = {}) => h('button', { type: 'button', class: 'btn small', onclick, ...extra }, label);

function picker() {
  const pick = chosen();
  const select = (label, value, options, onchange) => {
    const node = h('select', { 'aria-label': label, onchange: (event) => onchange(event.target.value) }, ...options.map(([v, text]) => h('option', { value: v, text })));
    node.value = value;
    return node;
  };
  const input = (label, value, placeholder, oninput, extra = {}) => {
    const node = h('input', { type: 'text', placeholder, oninput: (event) => oninput(event.target.value), ...extra });
    node.value = value;
    return h('label', { class: 'field' }, label, node);
  };
  const rows = [h('div', { class: 'nc-pick' },
    h('label', { class: 'field' }, 'Recording', select('Recording to check against', pick.recording, [...recordings().map((id) => [id, id]), [FILE, 'A sound file\u2026']], (value) => { pick.recording = value; render(); })),
    h('label', { class: 'field' }, 'Heard as', select('What the part is', pick.instrument, INSTRUMENTS, (value) => { pick.instrument = value; render(); })))];
  if (pick.recording === FILE) {
    rows.push(h('div', { class: 'nc-pick' },
      input('Sound file', pick.file, 'Full path of the file', (value) => { pick.file = value; }, { autocomplete: 'off', spellcheck: 'false' }),
      input('Starts at, seconds', pick.offset, 'Found for you', (value) => { pick.offset = value; }, { inputmode: 'decimal' })));
  }
  return rows;
}

function honesty() {
  const rate = current()?.check.measured || status?.measured?.[chosen().instrument];
  if (!rate) return null;
  const kind = INSTRUMENTS.find(([id]) => id === (current()?.check.instrument || chosen().instrument))[1].toLowerCase();
  const percent = (value) => (value < 0.1 ? Math.round(value * 1000) / 10 : Math.round(value * 100)) + '%';
  return h('p', { class: 'muted nc-honesty' }, 'On made-up ' + kind + ' songs it wrongly said \u201cdoesn\u2019t match\u201d for ' + percent(rate.false_alarms) + ' of right notes, let ' + percent(rate.wrong_missed)
    + ' of wrong notes pass and found ' + percent(rate.missing_found) + ' of the missing ones, and ' + percent(1 - rate.missing_precision) + ' of what it called missing was not there; expect worse on real recordings.');
}

function row(held, spot, done) {
  const isDone = done.has(spot.id);
  const where = at(spot.beat);
  const tick = spot.change ? h('input', {
    type: 'checkbox', 'aria-label': 'Accept at ' + where + ': ' + spot.text, disabled: isDone,
    onchange: (event) => { held.ticked[event.target.checked ? 'add' : 'delete'](spot.id); count(); },
  }) : h('span', {});
  if (spot.change) tick.checked = isDone || held.ticked.has(spot.id);
  const listen = (which, label, name) => button('\u25b6 ' + label, () => void hear(spot, which), { 'aria-label': 'Hear ' + name + ' at ' + where, disabled: Boolean(busy) });
  return h('li', { class: 'nc-item', 'data-id': spot.id, ...(spot.id === focus ? { 'data-focus': '' } : {}), ...(isDone ? { 'data-done': '' } : {}) },
    tick,
    h('button', { type: 'button', class: 'nc-where', onclick: () => show(spot) }, h('strong', {}, capital(where)), ' \u00b7 ' + spot.text + (isDone ? ' \u00b7 accepted' : '')),
    h('div', { class: 'nc-hear', role: 'group', 'aria-label': 'Hear ' + where },
      listen('recording', 'Recording', 'the recording'), listen('yours', 'Yours', 'your notes'), spot.change ? listen('proposed', 'Proposed', 'the proposed notes') : null));
}

// The buttons above the list, which change with every tick.
function count() {
  const held = current();
  const bar = $('nc-actions');
  if (!held || !bar) return;
  const done = accepted(held);
  const open = held.check.proposals.filter((p) => !done.has(p.id));
  const ticked = open.filter((p) => held.ticked.has(p.id)).length;
  const locked = Boolean(state.midi?.locked);
  const all = open.length > 0 && ticked === open.length;
  clear(bar);
  bar.append(
    h('strong', {}, open.length + (open.length === 1 ? ' proposed change' : ' proposed changes')),
    button(all ? 'Select none' : 'Select all', () => {
      for (const p of open) held.ticked[all ? 'delete' : 'add'](p.id);
      for (const box of $('pane-check').querySelectorAll('.nc-item:not([data-done]) input[type="checkbox"]')) box.checked = !all;
      count();
    }, { disabled: !open.length }),
    button(ticked ? 'Accept ' + ticked + ' selected' : 'Accept selected', () => void accept(), { class: 'btn small primary', id: 'nc-accept', disabled: !ticked || locked || Boolean(busy) || Boolean(state.midiReview), title: locked ? 'Unlock the track to accept changes.' : 'One Undo takes back everything accepted together.' }),
  );
}

function results(held) {
  const found = held.check;
  const done = accepted(held);
  const list = spots(found);
  const left = list.filter((spot) => !done.has(spot.id));
  const tally = [
    ['contradicted', left.filter((s) => s.change && s.change.kind !== 'add').length, 'don\u2019t match'],
    ['open', left.filter((s) => s.note).length, 'undecided'],
    ['proposed', left.filter((s) => s.change?.kind === 'add').length, 'seem to be missing'],
  ];
  return [
    h('p', { class: 'nc-tally' }, ...tally.map(([kind, n, words]) => h('span', {}, h('span', { class: 'nc-key', 'data-kind': kind, 'aria-hidden': 'true' }), n + ' ' + words)),
      h('span', { class: 'muted' }, found.counts.supported + ' supported')),
    ...found.warnings.map((text) => h('p', { class: 'nc-warning' }, text)),
    state.midi && !held.done.has(state.midi.file_sha) ? h('p', { class: 'nc-warning' }, 'The notes changed since this check. Check again to see them as they are now.') : null,
    h('div', { class: 'nc-actions', id: 'nc-actions' }),
    list.length ? h('ul', { class: 'nc-list', 'aria-label': 'What the check found' }, ...list.map((spot) => row(held, spot, done)))
      : h('p', {}, 'Every note matches, and none seems to be missing.'),
  ];
}

function body() {
  if (!midiTrackIds().length) return [h('p', { class: 'muted' }, 'This song has no MIDI track to check.')];
  if (!status) return [h('p', { class: 'muted' }, 'Looking for the note checker\u2026')];
  const intro = h('p', { class: 'muted' }, 'Compares the notes of ' + state.midiTrack + ' with a recording of the same part. Nothing changes until you accept.');
  if (status.failed) return [intro, button('Try again', () => { status = null; message = ''; void askStatus(); })];
  if (!status.supported) return [intro, h('p', {}, 'The note checker needs 64-bit Windows or Linux with Python 3.12.')];
  if (!status.installed) {
    const size = (status.to_download / 1e6).toFixed(1) + ' MB';
    return [intro, h('p', {}, 'The note checker is a one-time download of ' + size + ' (ONNX Runtime and Spotify\u2019s Basic Pitch model). It runs on this computer; nothing is sent anywhere.'),
      button('Download ' + size, () => void download(), { class: 'btn small primary', disabled: Boolean(busy) })];
  }
  const held = current();
  return [intro, ...picker(),
    h('div', {}, button(held ? 'Check again' : 'Check notes', () => void check(), { class: 'btn small' + (held ? '' : ' primary'), id: 'nc-check', disabled: Boolean(busy) })),
    ...(held ? results(held) : []),
    honesty()];
}

export function render() {
  if (!active()) {
    drawMarks();
    drawn = '';
    return;
  }
  void askStatus();
  const held = current();
  const signature = JSON.stringify([keyOf(), state.midi?.file_sha, state.midi?.locked, Boolean(state.midiReview), busy, message, status, held?.check.check, held && [...accepted(held)], chosen().recording, chosen().instrument, recordings()]);
  const pane = $('pane-check');
  if (signature !== drawn) {
    drawn = signature;
    const scrolled = pane.querySelector('.nc-list')?.scrollTop || 0;
    clear(pane);
    pane.append(...body().filter(Boolean), h('p', { class: 'nc-status', role: 'status' }, busy || message));
    count();
    const list = pane.querySelector('.nc-list');
    if (list) list.scrollTop = scrolled;
  }
  drawMarks();
}

export function mount() {
  hooks.renderNoteCheck = render;
  const open = button('Check notes\u2026', () => {
    hooks.showPane('check');
    $('tab-check').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, { id: 'op-check', title: 'Compare these notes with a recording of the part' });
  $('roll-ops').append(open);
  render();
}
