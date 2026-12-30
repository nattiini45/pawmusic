// Answers an agent's read of what the musician has open right now: song, view, track, playhead,
// loop and the notes selected in the piano roll. It only reads; nothing here changes the song,
// the view or the selection, and nothing is sent anywhere except in reply to a read.
import { $, state, timing } from '/state.js';
import { roll } from '/midi.js';
import { position } from '/playback.js';
import { studio } from '/api.js';

const PENDING_SAVE_KEY = 'pawmusic-studio-pending-save';
const MAX_NOTES = 256;
const TAB = studio.tab;
// The view is the song as Studio last loaded it, notes included. A re-read of the song in place (the mixer,
// a track lock) does not reload the roll, so it moves neither the revision the view shows nor its load.
const shown = () => (state.song && state.loaded) || null;
studio.view = () => shown()?.revision || '';
// The lists the page sends back come from the song it holds now, a re-read in place included.
studio.shows = (id) => (state.song && state.songId === id ? state.song.revision || '' : '');
// Each time Studio loads the song from disk it gets a new song object, and with it a new load id.
const loads = new WeakMap();
let loadCount = 0;
studio.load = () => {
  const song = shown();
  if (!song) return '';
  if (!loads.has(song)) loads.set(song, TAB.slice(0, 8) + '-' + (++loadCount));
  return loads.get(song);
};
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('pawmusic-studio-context') : null;

let chosen = { track: '', song: '', by: 'default' };

// A track counts as the musician's pick only when they chose it themselves with a track control
// (its name, its lane label or the automation track menu), even if it is the first track that Studio
// selects by default. Any other change of the selected track (a reload that lost the track, an agent,
// another panel) is Studio's choice, never the musician's.
const PICKERS = '.track-name, .lane-label, select[aria-label="Automation track"]';

function pickedTrack(target) {
  if (target.matches('select')) return target.value;
  if (target.matches('.track-name')) return target.textContent.trim();
  const key = target.closest('.lane')?.dataset.key || '';
  return key.startsWith('track:') ? key.slice(6) : '';
}

function notePick(event) {
  const target = event.isTrusted && event.target instanceof Element ? event.target.closest(PICKERS) : null;
  if (!target) return;
  setTimeout(() => {
    const track = pickedTrack(target);
    if (track && track === state.selected && state.song) chosen = { track, song: state.songId, by: 'you' };
  }, 0);
}
addEventListener('click', notePick, true);
addEventListener('change', notePick, true);

function trackChoice() {
  const song = state.songId;
  // While the open song reloads nothing is selected; the pick made before the reload still stands.
  if (song && !state.song) return chosen;
  const first = state.song ? Object.keys(state.song.song.tracks || {})[0] || '' : '';
  if (chosen.song !== song) chosen = { track: state.selected, song, by: state.selected === first ? 'default' : 'studio' };
  else if (chosen.track !== state.selected) chosen = { track: state.selected, song, by: 'studio' };
  return chosen;
}

function summary() {
  return { tab: TAB, load: studio.load(), songId: state.songId || '', visible: document.visibilityState === 'visible', focused: document.hasFocus(), comparing: Boolean($('snapshot-dialog')?.open) };
}

if (channel) {
  channel.onmessage = (event) => {
    if (event.data?.type === 'who' && event.data.from !== TAB) channel.postMessage({ type: 'here', to: event.data.from, query: event.data.query, ...summary(), context: readContext() });
  };
}

// Late replies from an earlier read must never count as a second, current tab.
let contextRead = 0;
function otherTabs(wait = 150) {
  if (!channel) return Promise.resolve([]);
  return new Promise((resolve) => {
    const seen = new Map();
    const query = ++contextRead;
    const listen = (event) => {
      const row = event.data;
      if (row?.type === 'here' && row.to === TAB && row.query === query && row.tab && row.tab !== TAB) seen.set(row.tab, row);
    };
    channel.addEventListener('message', listen);
    channel.postMessage({ type: 'who', from: TAB, query });
    setTimeout(() => {
      channel.removeEventListener('message', listen);
      resolve([...seen.values()]);
    }, wait);
  });
}

function unsavedNotes() {
  try {
    const raw = localStorage.getItem(PENDING_SAVE_KEY);
    const save = raw ? JSON.parse(raw) : null;
    return Boolean(save && save.songId === state.songId);
  } catch {
    return false;
  }
}

const round = (value) => Math.round(value * 1000) / 1000;
// A note as the saved file has it: the ticks Studio writes it at (rounded half to even, as the engine's
// write_midi does) read back as tick / ticks_per_beat, the same numbers get.midi reports for that note.
// A note loaded from the file is itself; one the musician moved is where the save put it.
const toTick = (x) => { const f = Math.floor(x); const d = x - f; return d > 0.5 || (d === 0.5 && f % 2 !== 0) ? f + 1 : f; };
function saved(n) {
  const tpb = Number(state.midi?.to_json?.ticks_per_beat) || 960;
  const start = Math.max(0, toTick(n.beat * tpb));
  const end = Math.max(start + 1, toTick((n.beat + n.dur) * tpb));
  return { beat: start / tpb, dur: Math.max(1 / tpb, end / tpb - start / tpb), end: end / tpb, pitch: n.pitch, vel: n.vel, ch: n.ch ?? 0, track: n.track ?? 0 };
}

// Loop passages carry the roll's notes in the loop's bars (as rounded keys) so the server can check
// them against the saved file: a draft or review note inside the loop is not a ready binding.
const noteKey = (n) => [Math.round(n.beat * 1e4), Math.round(n.dur * 1e4), n.pitch, n.vel, n.ch ?? 0, n.track ?? 0].join('|');

export function where(beat, beatsPerBar) {
  const bar = Math.floor(beat / beatsPerBar);
  return { bar: bar + 1, beat: round(beat - bar * beatsPerBar + 1) };
}

export function readContext({ tabs = [] } = {}) {
  const song = state.song?.song || null;
  const t = song ? timing(song) : null;
  const choice = trackChoice();
  const out = {
    version: 1,
    at: new Date().toISOString(),
    tab: summary(),
    song: null,
    view: state.view || 'arrangement',
    follow: Boolean(document.documentElement?.classList.contains('follow-on')),
    listening: {
      tag: state.tag || null, mode: state.mode || null,
      followPreview: Boolean(state.hearUrl), comparing: Boolean(state.compareOn),
    },
    pane: state.pane || '',
    track: state.selected ? { id: state.selected, chosenBy: choice.by } : null,
    playhead: null,
    loop: null,
    notes: null,
    passage: null,
    pending: { unsavedNotes: unsavedNotes(), saveFailed: Boolean(state.saveFailed), loading: Boolean(state.songId && !state.song) },
    ambiguity: [],
  };
  if (!song || !t) {
    if (!state.songId) out.ambiguity.push('no-song-open');
    return out;
  }
  out.song = { id: state.songId, name: state.song.status?.name || state.songId, commit: state.song.status?.commit || '', revision: shown()?.revision || null, bpm: t.bpm, beatsPerBar: t.beatsPerBar, timeSignature: Array.isArray(song.time_signature) ? song.time_signature.map(Number) : [4, 4], bars: Number(song.bars) || 0 };
  const seconds = position();
  const songBeat = seconds / t.beat;
  out.playhead = { seconds: round(seconds), songBeat: round(songBeat), ...where(songBeat, t.beatsPerBar), playing: Boolean(state.playing) };
  const loop = song.loop || {};
  if (loop.enabled) {
    const start = Number(loop.start_bar) || 0;
    const end = Number.isFinite(loop.end_bar) ? loop.end_bar : out.song.bars;
    out.loop = { enabled: true, startBeat: start * t.beatsPerBar, endBeat: end * t.beatsPerBar, label: 'bars ' + (start + 1) + '–' + end };
  }
  const selected = state.midiTrack ? roll.getSelected().map(saved) : [];
  let exact = null;
  if (selected.length) {
    const startBeat = Math.min(...selected.map((n) => n.beat));
    const endBeat = Math.max(...selected.map((n) => n.end));
    const from = where(startBeat, t.beatsPerBar);
    const to = where(endBeat, t.beatsPerBar);
    exact = [startBeat, endBeat];
    out.notes = {
      track: state.midiTrack,
      count: selected.length,
      truncated: selected.length > MAX_NOTES,
      selected: selected.slice(0, MAX_NOTES).map((n) => ({ beat: n.beat, dur: n.dur, pitch: n.pitch, vel: n.vel, ch: n.ch, track: n.track })),
      span: { startBeat, endBeat, low: Math.min(...selected.map((n) => n.pitch)), high: Math.max(...selected.map((n) => n.pitch)) },
      label: 'bar ' + from.bar + ' beat ' + from.beat + ' to bar ' + to.bar + ' beat ' + to.beat,
    };
  }
  if (out.notes && out.loop) {
    const inside = exact[0] >= out.loop.startBeat && exact[1] <= out.loop.endBeat;
    if (!inside) out.ambiguity.push('selected-notes-outside-loop');
  }
  // Bars are zero-based and fractional with an exclusive end (ruler bar 3 is [2, 3)), computed from the unrounded beats.
  const span = (startBeat, endBeat) => ({ startBeat, endBeat, startBar: startBeat / t.beatsPerBar, endBar: endBeat / t.beatsPerBar, beatsPerBar: t.beatsPerBar });
  if (out.notes) out.passage = { source: 'notes', songId: state.songId, track: out.notes.track, ...span(exact[0], exact[1]), label: out.notes.label };
  else if (out.loop && (out.loop.startBeat > 0 || out.loop.endBeat < out.song.bars * t.beatsPerBar)) {
    const mine = out.track?.chosenBy === 'you' ? out.track.id : null;
    out.passage = { source: 'loop', songId: state.songId, track: mine, ...span(out.loop.startBeat, out.loop.endBeat), label: out.loop.label };
    if (!mine) out.ambiguity.push('track-not-chosen');
  }
  if (out.passage?.source === 'loop' && state.midi && state.midiTrack === out.passage.track) {
    const lo = out.passage.startBeat;
    const hi = out.passage.endBeat;
    out.passage.roll = roll.getNotes().map(saved).filter((n) => n.beat >= lo && n.beat < hi).map(noteKey).sort();
  }
  if (out.tab.comparing) out.ambiguity.push('comparison-open');
  if (out.pending.unsavedNotes || out.pending.saveFailed) out.ambiguity.push('unsaved-notes');
  if (tabs.length) out.otherTabs = tabs.map((tab) => ({ songId: tab.songId, visible: tab.visible, focused: tab.focused }));
  return out;
}

// Several Studio tabs: answer for the one the musician is looking at. A tab that is hidden or
// unfocused hands over to the single visible, focused one; two candidates are reported, not guessed.
function pick(mine, tabs) {
  const all = [{ ...mine.tab, context: mine }, ...tabs];
  const visible = all.filter((tab) => tab.visible);
  const focused = visible.filter((tab) => tab.focused);
  const candidates = focused.length ? focused : visible;
  if (candidates.length === 1) {
    const chosen = candidates[0].context;
    if (chosen === mine) return mine;
    return { ...chosen, answeredBy: 'another-tab', otherTabs: all.filter((tab) => tab !== candidates[0]).map((tab) => ({ songId: tab.songId, visible: tab.visible, focused: tab.focused })) };
  }
  if (candidates.length > 1) return { ...mine, ambiguity: [...mine.ambiguity, 'another-studio-tab'] };
  return tabs.length ? { ...mine, ambiguity: [...mine.ambiguity, 'no-visible-studio-tab'] } : mine;
}

export async function liveContext(body = {}) {
  const tabs = await otherTabs();
  const out = pick(readContext({ tabs }), tabs);
  if (body.id && body.id !== out.tab.songId) out.ambiguity.push('different-song-open');
  return out;
}
