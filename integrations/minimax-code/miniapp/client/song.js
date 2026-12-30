import { $, state, audio, enc, takesLoading, setStatus, holdStatus, syncMix, trackIds, midiTrackIds, lanes, masterFile, liveFits, playStarting } from '/state.js';
import { getJson } from '/api.js';
import { live } from '/live.js';
import { notePreview } from '/preview.js';
import { flushSave, resetMidi, loadMidi, roll, reviewTracks } from '/midi.js';
import { followBounds, engaged, pause, playFrom, position, setMode, startCheck } from '/playback.js';
import { laneInSight, drawPeaks } from '/arrangement.js';
import { loadJournal, readJournalFor } from '/journal.js';
import { hooks } from '/hooks.js';
import { refreshInPlace, transportKey } from '/refresh.js';
import { noteRenders } from '/jobs.js';
import * as edits from '/edits.js';

export let songSeq = 0;

export let renderSeq = 0;

// A repaint for a new render keeps the focused field.
function repaint() {
  const restore = edits.keepField();
  hooks.renderAll();
  restore();
}

const readRender = (id, tag, fresh) => Promise.all([getJson('/api/render?id=' + enc(id) + '&tag=' + enc(tag) + fresh), getJson('/api/raw?id=' + enc(id) + '&tag=' + enc(tag) + fresh)]);

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const pickTag = (tags, opts) => opts.keepTag && tags.some((item) => item.tag === state.tag) ? state.tag : opts.tag && tags.some((item) => item.tag === opts.tag) ? opts.tag : tags[0] ? tags[0].tag : '';

const listening = () => state.audition || state.hearUrl;

// Waveforms come in after the song, so a drawing never holds up the sound. The lanes on screen are read
// first, one at a time, so that what Play asks for is not queued behind all of them.
async function loadPeaks(seq, tag, list) {
  const songId = state.songId;
  const todo = [...list];
  const current = () => seq === renderSeq && state.songId === songId;
  while (todo.length && current()) {
    await playStarting();
    if (!current()) return;
    const [lane] = todo.splice(Math.max(0, todo.findIndex((item) => laneInSight(item.key))), 1);
    const query = new URLSearchParams({ id: songId, kind: lane.kind === 'master' ? 'master' : 'raw', name: lane.kind === 'master' ? masterFile().name : lane.id, buckets: '900' });
    query.set('tag', tag);
    const peaks = await getJson('/api/peaks?' + query.toString()).catch(() => null);
    if (!current()) return;
    state.peaks.set(lane.key, peaks);
    drawPeaks(lane);
  }
}

function resetPlayback() {
  if (!listening() && engaged()) pause();
  live.stopVoices();
  live.buffers.clear();
  live.offset = 0;
  if (!state.hearUrl) {
    audio.removeAttribute('src');
    audio.dataset.url = '';
  }
}

// The open song and its render, read while they stay on screen and while no edit of the song is held or saving,
// so the answer holds every edit. null when a newer load took over.
async function readOpenSong(id, opts, current) {
  for (;;) {
    if (edits.isDrafting(id) || edits.hasPending(id)) await edits.waitForQuiet(id);
    if (!current()) return null;
    const stamp = edits.saveStamp();
    const journal = await readJournalFor(id);
    if (!current()) return null;
    const [song, tags] = await Promise.all([getJson('/api/song?id=' + enc(id) + '&fresh=1'), getJson('/api/tags?id=' + enc(id))]);
    const tag = opts.skipRender ? '' : pickTag(tags.tags, opts);
    // A render that cannot be read is read again by loadRender, which reports it.
    const render = tag ? await readRender(id, tag, '').catch(() => null) : null;
    if (!current()) return null;
    if (!edits.isDrafting(id) && !edits.hasPending(id) && edits.saveStamp() === stamp) return { song, tags, tag, render, journal };
  }
}

// read: the render and its raw tracks, when they are already in hand. quiet: the screen already shows this song,
// so it is painted once, when the render is in.
export async function loadRender(tag, hot, read, quiet) {
  const seq = ++renderSeq;
  const songId = state.songId;
  // Never repaint or swap the render out from under a control being held or an
  // edit whose save is still running.
  if (edits.isDrafting(songId) || edits.hasPending(songId)) {
    await edits.waitForQuiet(songId);
    if (seq !== renderSeq || state.songId !== songId) return;
  }
  // A new render of the playing tag keeps the current one loaded until it
  // arrives, so the transport and its stems stay usable meanwhile.
  const keep = hot && tag === state.tag && Boolean(state.render || state.raw);
  state.tag = tag;
  if (!keep) {
    state.render = null;
    state.raw = null;
    state.peaks = new Map();
  }
  state.report = null;
  if (state.compareTag === tag) state.compareOn = false;
  if (!hot) resetPlayback();
  if (!quiet || !tag) repaint();
  let render;
  let raw;
  try {
    // A finished render must not be answered from the server's short-lived cache.
    // Without a render there is only the list of tracks: each one is heard once it is printed.
    [render, raw] = !tag ? [null, await getJson('/api/raw?id=' + enc(songId) + '&tag=studio&fresh=1')] : read || await readRender(songId, tag, hot ? '&fresh=1' : '');
  } catch (error) {
    if (seq === renderSeq) {
      if (quiet) repaint();
      setStatus('The render could not be loaded: ' + error.message, true);
      if (!listening() && !state.playing && engaged()) pause();
    }
    return;
  }
  if (seq !== renderSeq) return;
  if (edits.isDrafting(songId) || edits.hasPending(songId)) {
    await edits.waitForQuiet(songId);
    if (seq !== renderSeq || state.songId !== songId) return;
  }
  // Read again with no newer render: what was printed since stays until it is printed anew.
  if (keep && same(render, state.render)) {
    for (const [id, item] of Object.entries(raw.tracks)) item.raw = state.raw?.tracks?.[id]?.raw ?? item.raw;
  }
  state.render = render;
  state.raw = raw;
  state.renderVersion += 1;
  if (render) void loadPeaks(seq, tag, lanes());
  state.liveOk = liveFits();
  // A hot reload keeps the playing stems until their replacements are decoded.
  if (hot) live.recheck();
  else live.buffers.clear();
  if (state.liveOk) live.warmReturns();
  // setMode pauses playback, even when the requested mode hasn't changed.
  let takeOver = null;
  if (!engaged() || (!hot && !listening())) setMode(render ? state.mode : 'live');
  else if (!listening() && state.mode === 'live') {
    if (!state.liveOk) {
      const from = position();
      const sounding = engaged();
      setMode('master');
      if (sounding) await playFrom(from);
    } else if (state.playing) takeOver = startCheck();
    else await playFrom(position());
  }
  if (edits.isDrafting(songId) || edits.hasPending(songId)) {
    await edits.waitForQuiet(songId);
    if (seq !== renderSeq || state.songId !== songId) return;
  }
  repaint();
  if (!render && state.song) setStatus('Loaded ' + state.song.status.name + ' · no render yet: Live plays it as it is now.', false);
  // After the screen: the new stems and their levels can take a while, and the song plays on meanwhile.
  if (takeOver) await live.refresh(takeOver);
}

export async function loadSong(id, options) {
  const opts = options || {};
  const sameSong = id === state.songId;
  if (!sameSong) hooks.endHearing?.();
  const wasEngaged = engaged();
  if (opts.inPlace && sameSong) {
    const at = songSeq;
    if (edits.isDrafting(id) || edits.hasPending(id)) {
      await edits.waitForQuiet(id);
      if (at !== songSeq || state.songId !== id) return false;
    }
    if (await refreshInPlace(() => at === songSeq && state.songId === id, opts.own)) return;
  }
  const seq = ++songSeq;
  roll.setEditable(false);
  if (!(await flushSave()) || seq !== songSeq) {
    if (seq === songSeq) {
      hooks.endHearing?.();
      roll.setEditable(Boolean(state.midi && !state.midi.locked));
      hooks.renderAll();
    }
    return false;
  }
  if (sameSong && (edits.isDrafting(id) || edits.hasPending(id))) {
    await edits.waitForQuiet(id);
    if (seq !== songSeq || state.songId !== id) return false;
  }
  // A Play pressed while the agent's change waited is not undone by the reload.
  let playAgainFrom = opts.inPlace && sameSong && !wasEngaged && engaged() && !listening() ? position() : null;
  // A reload of the open song leaves it on screen until the new one is in hand, so nothing typed or focused
  // there is taken out of the page.
  let read = null;
  let journalRead = null;
  // The open song's render is still the one to play: its sound goes on while the song is read again, and
  // afterwards.
  let goesOn = false;
  const previews = notePreview.tracks().length;
  const transport = transportKey(previews);
  if (sameSong && state.song) {
    // With something to play, Play and Stop stay usable through the read.
    if (!state.raw) {
      resetPlayback();
      $('play').disabled = true;
      $('stop').disabled = true;
    }
    setStatus('Loading the song…', false);
    try {
      read = await readOpenSong(id, opts, () => seq === songSeq);
    } catch (error) {
      if (seq !== songSeq) return;
      hooks.endHearing?.();
      roll.setEditable(Boolean(state.midi && !state.midi.locked));
      hooks.renderAll();
      setStatus('The song could not be loaded: ' + error.message, true);
      return;
    }
    if (!read) return;
    goesOn = Boolean(state.raw && Boolean(state.render) === Boolean(read.render) && read.tag === state.tag && !state.compareOn);
    // A sound that goes on is not started again: a Pause pressed during the reload would be undone.
    if (goesOn) playAgainFrom = null;
    else {
      if (engaged() && !listening()) playAgainFrom = position();
      resetPlayback();
    }
    edits.dropPointerFocus();
  }
  // A reload of the open song keeps what the musician had picked: the track, the roll's track and,
  // when every one is still there unchanged, the highlighted notes. A track or note that is gone is
  // not guessed at, and a pick made while the song loads wins over the kept one. Notes a reload found
  // changed are picked again by the one that finds them back, as after an Undo.
  const picked = sameSong && state.midiTrack ? roll.getSelected() : [];
  const kept = sameSong ? { track: state.selected, midi: state.midiTrack, notes: picked.length || !state.midiTrack ? picked : roll.dropped?.() || [] } : null;
  ++renderSeq;
  const previousSongId = state.songId;
  const keepMidi = sameSong ? state.midiTrack : '';
  const view = sameSong && state.midiTrack ? roll.getZoom() : null;
  // ABC the musician typed or changed in the box stays with its track.
  const abc = $('abc-text');
  const typedAbc = sameSong && String(abc?.value || '') !== (abc?.dataset?.shown || '') ? state.midiTrack : '';
  state.songId = id;
  edits.onSongChange(previousSongId);
  state.song = null;
  state.loaded = null;
  state.tags = [];
  if (!goesOn) {
    state.render = null;
    state.raw = null;
  }
  resetMidi(typedAbc);
  state.selected = '';
  state.takes = {};
  takesLoading.clear();
  state.compareOn = false;
  state.compareTag = '';
  state.report = null;
  if (!sameSong) hooks.endHearing?.();
  if (!goesOn) resetPlayback();
  let song;
  let tags;
  if (read) ({ song, tags } = read);
  else {
    setStatus('Loading the song…', false);
    hooks.renderAll();
    journalRead = await readJournalFor(id);
    if (seq !== songSeq) return;
    try {
      [song, tags] = await Promise.all([getJson('/api/song?id=' + enc(id) + '&fresh=1'), getJson('/api/tags?id=' + enc(id))]);
    } catch (error) {
      if (seq === songSeq) setStatus('The song could not be loaded: ' + error.message, true);
      return;
    }
    if (seq !== songSeq) return;
  }
  state.song = song;
  state.loaded = song;
  noteRenders(song.renders);
  state.tags = tags.tags;
  syncMix();
  if (!state.selected) state.selected = kept && trackIds().includes(kept.track) ? kept.track : trackIds()[0] || '';
  // A reload of the open song keeps what was seen: a journal poll during it must not take old changes for new ones.
  if (!sameSong) state.journalSeq = 0;
  if (read) journalRead = read.journal;
  loadJournal(journalRead);
  if (!sameSong) state.renderAgain = null;
  else hooks.songReread?.();
  const midiIds = midiTrackIds();
  const midiFirst = (midiIds.includes(keepMidi) ? keepMidi : reviewTracks(id).find((track) => midiIds.includes(track)) || midiIds[0]) || '';
  const keep = pickTag(tags.tags, opts);
  // What can wait asks for its data after the song's own, so it does not hold up Play.
  let shown;
  state.reading = new Promise((done) => { shown = done; });
  try {
    if (!read) hooks.renderAll();
    const rendered = loadRender(opts.skipRender ? '' : keep, goesOn, read?.tag === keep ? read.render : null, Boolean(read));
    // Ahead of the stems and their levels: a loop or a tempo the reload brought is taken up at once.
    if (goesOn && transportKey(previews) !== transport) followBounds();
    await Promise.all([rendered, loadMidi(midiFirst)]);
  } finally {
    state.reading = null;
    shown();
  }
  if (seq === songSeq && view && state.midiTrack === kept.midi) roll.setView?.(view);
  if (seq === songSeq && kept?.notes.length && state.midiTrack === kept.midi && !roll.getSelected().length && !roll.selectExactly(kept.notes)) roll.drop?.(kept.notes);
  if (seq === songSeq && state.render) setStatus('Loaded ' + song.status.name + ' · render ' + state.tag + '.', false);
  if (seq === songSeq && typedAbc && !midiIds.includes(typedAbc)) holdStatus(typedAbc + ' is gone: the ABC typed for it was not saved.');
  if (seq === songSeq && state.raw && playAgainFrom !== null && !listening()) await playFrom(playAgainFrom);
}
