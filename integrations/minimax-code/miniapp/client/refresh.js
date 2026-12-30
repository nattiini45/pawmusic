// A remote change to the open song (an agent edit or an agent Undo) is applied where it lands when
// it only moves track faders, pans, mutes and solos, switches instruments, changes notes on disk or
// changes built-in tools behind the last plug-in (the sound core plays those from the song), and,
// for the agent's tool actions and its sends, returns, master, automation and section changes (and
// Undo or Redo of them), sends, returns, the master, volume and pan automation and sections, and for
// an agent that adds tracks, the new tracks, and the loaded render, its receipt and its stems are
// still the ones playing, or the newer render is one this page follows and will load itself. The
// transport and its clock, the track pick, the roll and the view stay as they are. Anything else (a
// new or missing render, removed tracks, a new track source, tempo, length, loop, printed effects, or
// any of these changed by hand) still takes the full reload of the song and its stems.
// The musician's own Undo or Redo is applied the same way, also when it takes back sends, returns, the
// master, automation or sections.
//
// Notes the agent changes on a built-in synth track play in the Live mix as a preview from the
// moment Studio reads them, in place of the track's older render, like the musician's own roll
// edits. No note is auditioned and nothing is rendered. Tracks the preview cannot play (plug-in
// and SFZ instruments, track effects, clips) keep their render, and the status names them.
import { state, enc, timing, syncMix, setStatus, midiTrackIds, renderKey, loopBounds, playStarting } from '/state.js';
import { followBounds } from '/playback.js';
import { getJson } from '/api.js';
import { live } from '/live.js';
import { notePreview, notesFromMidi } from '/preview.js';
import * as midi from '/midi.js';
import { hooks } from '/hooks.js';
import * as edits from '/edits.js';
import { followRender, renderComing } from '/jobs.js';
import { liveStart } from '/core-live.js';

// A change this page did not make: the agent's, or the person's own from another window.
export const elsewhere = (entry) => entry.actor === 'agent' || entry.via === 'window';

// The wording of a status line, naming the other window where it alone made the changes.
export const say = (entries, text) => (entries.length && entries.every((entry) => entry.via === 'window')
  ? text.replaceAll('The agent', 'Your other window').replaceAll('the agent', 'your other window')
  : text);

const MIX = ['gain_db', 'pan', 'mute', 'solo'];

// A new instrument is heard once it is rendered; the loaded stems stay right until then.
// Edited clips are laid again on the page, from the engine's printed parts.
const IN_PLACE = [...MIX, 'engine', 'clips'];

// Answers that may pass when asked again.
const TRANSIENT = new Set([502, 503, 504]);

// Agent journal entries that change only these track controls.
const MIX_ONLY = new Set(['track_update']);

// The agent's tool actions: built-in tools, keys, sends, returns, the master and the level lanes.
const TOOL_KINDS = new Set(['tools_edit', 'tools_keep']);

// Journal entries that set the song's own settings. A new tempo or master among them still reloads.
const SETTING_KINDS = new Set(['song_set', 'song_loop']);

// What a song says that no stem holds. The loaded render plays the same whichever way they are set.
const SETTINGS = ['key', 'bars', 'loop'];

// Journal entries whose sound the core takes from the song while it plays: a full reload would read
// the same render and stems and hand the core the same song, after an agent's change as after the
// musician's Undo or Redo of one.
const CORE_KINDS = new Set([...TOOL_KINDS, 'track_sends', 'song_returns', 'song_master', 'song_sections', 'track_automation', 'track_add', 'undo', 'redo']);

// Agent journal entries that change no notes.
const NO_NOTES = new Set([...MIX_ONLY, ...TOOL_KINDS, 'track_engine', 'track_fx', 'track_automation']);

// Agent journal entries that change the notes of their target track and nothing else the render
// covers. Any other entry (Undo, Redo, a snapshot restore, a command) may change any track's notes.
const NOTES_OF_TARGET = new Set(['midi_edit', 'abc_edit', 'midi_ops']);

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// What a running transport has to take up where it is, when it changes: the loop, and the tempo while notes
// are played from the page (previews: whether any were when the change arrived).
export const transportKey = (previews) => JSON.stringify([loopBounds(), previews && state.song ? timing(state.song.song).bpm : null]);

const without = (object, keys) => Object.fromEntries(Object.entries(object || {}).filter(([key]) => !keys.includes(key)));

const noteKey = (notes) => notes.map((n) => [n.beat, n.dur, n.pitch, n.vel, n.ch ?? 0, n.track ?? 0].join(':')).sort().join(' ');

const midiKey = (data) => noteKey(notesFromMidi(data)) + '|' + JSON.stringify(data.to_json.cc || []) + '|' + JSON.stringify(data.to_json.wheel || []);

const shape = (song) => Object.entries(song.song.tracks || {}).map(([id, track]) => [id, track.kind]);

// The notes of every MIDI track as Studio last read them for the loaded render (first while the agent
// is quiet, then at each change), so an agent change that names no track (Undo, Redo, a restore) can
// still be traced to the tracks it changed.
let baseline = { key: '', notes: new Map() };
let baselineBusy = false;

// Read once per song and render while the agent is quiet. A read that overlaps an agent change is
// dropped and taken again on a later quiet poll.
export async function readBaseline() {
  const key = renderKey();
  if (baselineBusy || baseline.key === key || playStarting() || !state.song || !state.render || !state.tag) return;
  baselineBusy = true;
  try {
    const id = state.songId;
    const q = 'id=' + enc(id);
    const before = await getJson('/api/journal?' + q);
    // One request for all tracks: a request for each held up the person's own saves behind them.
    const { tracks } = await getJson('/api/midi/all?' + q + '&fresh=1');
    const after = await getJson('/api/journal?' + q);
    if (key !== renderKey() || after.entries.length !== before.entries.length) return;
    if (after.entries.some((entry) => entry.seq > state.journalSeq)) return;
    const notes = new Map();
    for (const [track, read] of Object.entries(tracks)) notes.set(track, midiKey(read));
    baseline = { key, notes };
  } catch (error) {
    console.debug('Note baseline delayed.', error.message);
  } finally {
    baselineBusy = false;
  }
}

// A channel as its stem or print sees it: without the built-in tools behind the last plug-in, which the
// sound core runs from the song, and without their automation lanes.
function printedChannel(owner, key) {
  if (!owner || typeof owner !== 'object') return owner;
  const view = { ...owner };
  const chain = Array.isArray(owner[key]) ? owner[key] : [];
  const start = liveStart(chain);
  if (Array.isArray(view[key])) {
    if (start) view[key] = chain.slice(0, start);
    else delete view[key];
  }
  if (view.automation) {
    const automation = { ...view.automation };
    const stageOf = (lane) => (lane.tool ? chain.findIndex((stage) => stage && stage.id === lane.tool) : lane.stage);
    const lanes = (automation.fx || []).filter((lane) => stageOf(lane) < start);
    if (lanes.length) automation.fx = lanes;
    else delete automation.fx;
    if (Object.keys(automation).length) view.automation = automation;
    else delete view.automation;
  }
  return view;
}

// The song without what reaches Live without a new render. With the agent's tool actions that also covers
// sends, returns, the master tools and the level lanes.
function printedTrack(track, tools) {
  const view = printedChannel(without(track, IN_PLACE), 'fx');
  if (!tools) return view;
  delete view.sends;
  if (view.automation) {
    const automation = without(view.automation, ['gain_db', 'pan', 'sends']);
    if (Object.keys(automation).length) view.automation = automation;
    else delete view.automation;
  }
  return view;
}

// Master settings the core reads from the song, or only an export does.
const MASTER_LIVE = ['gain_db', 'mix', 'ceiling_db', 'limiter', 'low_end', 'sidechain', 'tail_pad_s', 'loudness_target_lufs', 'true_peak_ceiling_dbtp', 'normalize', 'reference'];

function printedSong(song, tools, settings) {
  const view = without(song, ['schema_version', 'tracks', 'returns', 'master', ...(tools ? ['sections'] : []), ...(settings ? SETTINGS : [])]);
  view.master = printedChannel(tools ? without(song.master, MASTER_LIVE) : song.master, 'fx');
  if (tools && !Object.keys(view.master || {}).length) delete view.master;
  if (!tools) view.returns = Object.fromEntries(Object.entries(song.returns || {}).map(([name, bus]) => [name, printedChannel(bus, 'chain')]));
  return view;
}

// Every track is still there as the same kind; others may have joined them.
const onlyAdded = (before, after) => shape(before).every(([id, kind]) => after.song.tracks?.[id]?.kind === kind);

// Why the loaded render no longer fits the song as read now, or '' while it still does.
export function sourceChange(before, after, { tools = false, added = false, settings = false } = {}) {
  if (!before.render || !before.raw || !before.tag || !before.song) return 'no render loaded';
  if (!after.tags.some((item) => item.tag === before.tag)) return 'render removed';
  if (added ? !onlyAdded(before.song, after.song) : !same(shape(before.song), shape(after.song))) return 'tracks changed';
  if (!after.render || !after.raw) return 'render not read';
  if (!same(before.render, after.render)) return 'render changed';
  if (before.raw.frames !== after.raw.frames) return 'length changed';
  const tracks = before.song.song.tracks || {};
  const next = after.song.song.tracks || {};
  // A stem printed since the render was read is still that render's.
  const rendered = (stem) => (stem && 'rendered' in stem ? stem.rendered : stem?.raw) ?? null;
  for (const id of Object.keys(tracks)) {
    if (rendered(before.raw.tracks[id]) !== rendered(after.raw.tracks[id])) return 'stems changed';
    if (!same(printedTrack(tracks[id], tools), printedTrack(next[id], tools))) return 'track settings changed';
  }
  if (!same(printedSong(before.song.song, tools, settings), printedSong(after.song.song, tools, settings))) return 'song settings changed';
  return '';
}

// Which tracks' notes the agent entries after seq `seen` may have changed: named tracks, and
// whether an entry may have changed any track. A named track the musician saved after the agent's
// entry, before Studio read it, holds the musician's notes: theirs came from a roll without the agent's.
function noteScope(entries, seen) {
  const named = new Map();
  const last = new Map();
  const replaced = new Set();
  let any = false;
  for (const entry of entries) {
    if (entry.seq <= seen || NO_NOTES.has(entry.kind)) continue;
    if (!elsewhere(entry)) {
      if (NOTES_OF_TARGET.has(entry.kind) && last.has(entry.target)) replaced.add(entry.target);
      continue;
    }
    const at = Date.parse(entry.at);
    const when = Number.isFinite(at) ? at : Date.now();
    if (NOTES_OF_TARGET.has(entry.kind) && entry.target) {
      named.set(entry.target, Math.max(named.get(entry.target) || 0, when));
      last.set(entry.target, entry.seq);
      replaced.delete(entry.target);
    } else {
      any = Math.max(any || 0, when);
    }
  }
  return { named, any, replaced };
}

const list = (ids) => ids.length > 1 ? ids.slice(0, -1).join(', ') + ' and ' + ids[ids.length - 1] : ids[0];

// The tracks by name while that stays short, else as a count, so the line fits the phone header.
const short = (ids) => ids.length === 1 || list(ids).length <= 20 ? list(ids) : ids.length + ' tracks';

export const READING = 'Reading the agent\'s change…';

// A pointer held on the roll or its velocity lane is a gesture in progress (a note being dragged, a
// marquee, a velocity change). The refresh waits for it to end instead of replacing the roll under it;
// a roll that reports its own gestures (editing()) is asked first.
const pointers = new Set();
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const down = (event) => {
    const id = event.target && event.target.id;
    // A held tool knob (marked data-tool-control) makes an agent change wait, like a held note.
    const knob = event.target && typeof event.target.closest === 'function' && event.target.closest('[data-tool-control]');
    if (id !== 'roll' && id !== 'velocity' && !knob) return;
    if (event.button !== undefined && event.button !== 0) return;
    pointers.add(event.pointerId === undefined ? 0 : event.pointerId);
  };
  const up = (event) => { pointers.delete(event.pointerId === undefined ? 0 : event.pointerId); };
  window.addEventListener('pointerdown', down, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  window.addEventListener('blur', () => pointers.clear());
}
const gestureHeld = (roll) => pointers.size > 0 || (typeof roll.editing === 'function' && Boolean(roll.editing()));

// [line, account]: a line short enough for the phone header, and the full account behind it. Neither
// says the render is older or the notes new: Studio cannot tell from here whether they still match.
function noteStatus(name, tag, { previewed, agentNotes, kept, unknown, replaced, review }) {
  const line = [];
  const account = [];
  if (replaced.length) {
    line.push(short(replaced) + ' keep' + (replaced.length === 1 ? 's' : '') + ' your notes (see Journal).');
    account.push('You saved ' + list(replaced) + ' after the agent changed ' + (replaced.length === 1 ? 'it' : 'them') + ', before Studio showed the change: ' + list(replaced) + ' keep' + (replaced.length === 1 ? 's' : '') + ' your notes, and the agent\'s change there may be gone (see Journal).');
  }
  const whose = agentNotes ? 'the agent\'s ' : 'the ';
  if (state.mode === 'live') {
    if (previewed.length) {
      line.push('Live previews ' + whose + 'notes on ' + short(previewed) + '.');
      account.push('Live plays ' + whose + 'notes on ' + list(previewed) + ' as a preview: re-render to print them.');
    }
    if (kept.length) {
      line.push(kept.length === 1 ? kept[0].id + ' keeps its render (' + kept[0].reason + ').' : kept.length + ' tracks keep their render.');
      account.push(list(kept.map((item) => item.id + ' (' + item.reason + ')')) + ' still play' + (kept.length === 1 ? 's' : '') + ' render ' + tag + ': re-render to hear the agent\'s change.');
    }
  } else if (previewed.length || kept.length) {
    line.push('Master plays render ' + tag + '.');
    account.push('Master plays render ' + tag + '. ' + (previewed.length ? 'Switch to Live to hear ' + list(previewed) + ' as a preview, or re-render.' : 'Re-render to hear the agent\'s change.'));
  }
  if (unknown.length) {
    line.push('The agent\'s change may reach ' + short(unknown) + '.');
    account.push('The agent\'s change may also reach ' + list(unknown) + ', which play' + (unknown.length === 1 ? 's' : '') + ' render ' + tag + ' until you re-render.');
  }
  // Tracks whose draft waits for the musician's choice in the review below the roll: nothing of the
  // agent's saved notes there is played or written by this refresh.
  if (review && review.open.length) {
    line.push('Choose notes to keep on ' + short(review.open) + '.');
    account.push(review.openChanged
      ? 'The agent saved a newer version on ' + list(review.open) + ': your edit stays in the roll, the dashed notes show the newest saved version, and nothing is written until you choose below the roll.'
      : 'Your edit stays in the roll and the agent\'s saved notes are dashed; nothing is written until you choose below the roll.');
  }
  if (review && review.waiting.length) {
    line.push('Choose notes to keep on ' + short(review.waiting) + '.');
    account.push('The agent saved a newer version on ' + list(review.waiting) + ': open ' + list(review.waiting) + ' in the roll and choose which notes to keep.');
  }
  if (!line.length) return ['Updated with the agent\'s change.', 'Updated ' + name + ' with the agent\'s change: re-render to hear it in the print.'];
  return [line.join(' '), account.join(' ')];
}

// true: handled here (applied, or left as it is because it was superseded, the musician changed a
// control meanwhile, or it could not be read; the journal watcher tries again). false: the change
// needs the full reload.
// own is the journal number of the musician's Undo or Redo, which is applied like the agent's; where it
// cannot be, the answer is false and the song is loaded again, as no later read would bring it in.
export async function refreshInPlace(current, own) {
  const id = state.songId;
  const tag = state.tag;
  const render = state.render;
  if (!state.song || !render || !state.raw || !tag) return false;
  if (gestureHeld(midi.roll)) return !own;
  // A pending save that is refused or fails (a flush that answers false or throws) leaves the agent's
  // change unseen here; the journal watcher reads it again after the save is settled.
  let flushed = false;
  try {
    flushed = Boolean(await midi.flushSave());
  } catch {
    flushed = false;
  }
  if (!flushed) return !own;
  const live0 = () => current() && state.songId === id && state.tag === tag && state.render === render;
  if (!live0()) return true;
  const seen = own ? Math.min(state.journalSeq, own - 1) : state.journalSeq;
  const mixKey = JSON.stringify([...state.mix]);
  const rollTrack = state.midiTrack;
  const { roll } = midi;
  const rollNotes = JSON.stringify(roll.getNotes());
  const saves = edits.saveStamp();
  const edited = () => edits.isDrafting(id) || edits.hasPending(id) || edits.saveStamp() !== saves;
  const q = 'id=' + enc(id);
  const failed = (error) => {
    if (own) return false;
    if (live0()) setStatus('The agent changed the song, but Studio could not read the change yet (' + error.message + '). Nothing was changed here; it tries again.', true);
    return true;
  };
  let journal;
  let song;
  let tags;
  try {
    // The journal is read first, so an entry that lands during this read is still unseen afterwards.
    journal = await getJson('/api/journal?' + q);
    [song, tags] = await Promise.all([getJson('/api/song?' + q + '&fresh=1'), getJson('/api/tags?' + q + '&fresh=1')]);
  } catch (error) {
    return failed(error);
  }
  if (!live0()) return true;
  if (edited()) return !own;
  const loaded = { song: state.song, tag, render, raw: state.raw };
  const agentEntries = journal.entries.filter((entry) => entry.seq > seen && (elsewhere(entry) || entry.seq === own));
  const understood = agentEntries.every((entry) => CORE_KINDS.has(entry.kind) || SETTING_KINDS.has(entry.kind) || NOTES_OF_TARGET.has(entry.kind) || MIX_ONLY.has(entry.kind) || entry.kind === 'track_engine');
  const core = understood && agentEntries.some((entry) => CORE_KINDS.has(entry.kind));
  const settings = understood && agentEntries.some((entry) => SETTING_KINDS.has(entry.kind) || entry.kind === 'undo' || entry.kind === 'redo');
  const fits = { tools: core, added: core && (Boolean(own) || agentEntries.some((entry) => ['track_add', 'undo', 'redo'].includes(entry.kind))), settings };
  // A removed render or track is not read again here: the full reload handles it.
  if (sourceChange(loaded, { song, tags: tags.tags, render, raw: state.raw }, fits)) return false;
  const { named, any, replaced } = noteScope(journal.entries, seen);
  const midiIds = new Set(Object.entries(song.song.tracks || {}).filter(([, track]) => track.kind === 'midi').map(([track]) => track));
  // A review open on the open roll track holds the musician's draft there: its saved notes are read and
  // shown by the MIDI module's own review, never written into the roll by this refresh. A stored review
  // on another track waits for the musician to open it and choose; its saved notes are not previewed.
  const rollReview = Boolean(rollTrack && state.midiReview && state.midiReview.songId === id && state.midiReview.trackId === rollTrack && typeof midi.loadMidi === 'function');
  const stored = new Set(typeof midi.reviewTracks === 'function' ? midi.reviewTracks(id) : []);
  if (rollTrack) stored.delete(rollTrack);
  const touchedRoll = Boolean(rollTrack && (named.has(rollTrack) || any));
  // The open roll, every track the agent named, every track the Live mix already previews (its notes
  // are read fresh rather than from a cache that predates the agent's write) and, after an entry that
  // names no track, every MIDI track.
  const wanted = new Set([...named.keys(), ...notePreview.tracks(), ...(any ? midiIds : [])]);
  for (const track of stored) wanted.delete(track);
  if (rollTrack) wanted.delete(rollTrack);
  const others = [...wanted].filter((track) => midiIds.has(track));
  // A followed render may already be on disk: it is left to its own load, which does not stop Live.
  (journal.renders || []).forEach(followRender);
  const coming = renderComing(id);
  let read;
  try {
    read = await Promise.all([
      coming ? render : getJson('/api/render?' + q + '&tag=' + enc(tag) + '&fresh=1'),
      coming ? loaded.raw : getJson('/api/raw?' + q + '&tag=' + enc(tag) + '&fresh=1'),
      rollTrack ? getJson('/api/midi?' + q + '&track=' + enc(rollTrack) + '&fresh=1') : null,
      // A read that may pass on the next poll (no answer, or the helper busy) leaves the change unseen so it
      // is read again; a track whose notes cannot be read otherwise keeps what it plays and the status says so.
      Promise.all(others.map((track) => getJson('/api/midi?' + q + '&track=' + enc(track) + '&fresh=1').catch((error) => {
        if (!error.status || TRANSIENT.has(error.status)) throw error;
        return null;
      }))),
    ]);
  } catch (error) {
    if (!live0()) return true;
    if (error.status >= 400 && error.status < 500) return false;
    return failed(error);
  }
  if (!live0()) return true;
  if (edited()) return !own;
  const [nextRender, raw, notes, otherNotes] = read;
  if (sourceChange(loaded, { song, tags: tags.tags, render: nextRender, raw }, fits)) return false;
  // The musician moved a fader, pan, mute or solo during the read: read again after their save.
  if (JSON.stringify([...state.mix]) !== mixKey) return !own;
  // The musician opened another track in the roll or changed the open roll's notes during the read:
  // their save follows, and the next read shows the song as saved instead of this older one.
  if (rollTrack !== state.midiTrack || midi.pendingSave || JSON.stringify(roll.getNotes()) !== rollNotes || gestureHeld(roll)) return !own;
  const switched = Object.entries(song.song.tracks || {}).some(([track, item]) => !same(item.engine, loaded.song.song.tracks[track]?.engine));
  const clipsChanged = Object.entries(song.song.tracks || {}).some(([track, item]) => !same(item.clips, loaded.song.song.tracks[track]?.clips));
  const previews = notePreview.tracks().length;
  const transport = transportKey(previews);
  state.song = song;
  // Where Studio keeps the song as last loaded with its notes, the view now shows the song as read.
  if (state.loaded !== undefined) state.loaded = song;
  state.tags = tags.tags;
  state.raw = raw;
  syncMix();
  // Changed tool and level lanes are read into the automation the Live mix follows.
  const toolChange = [];
  for (const [track, item] of Object.entries(song.song.tracks || {})) {
    const before = loaded.song.song.tracks[track] || {};
    if (!same(item.fx, before.fx) || !same(item.automation, before.automation)) {
      toolChange.push(track);
      hooks.syncFxAutomation?.(track, !same((item.fx || []).map((s) => s && s.id), (before.fx || []).map((s) => s && s.id)));
    }
  }
  const sendsChange = Object.entries(song.song.tracks || {}).some(([track, item]) => !same(item.sends, loaded.song.song.tracks[track]?.sends));
  const coreChange = toolChange.length > 0 || sendsChange
    || !same(loaded.song.song.returns, song.song.returns) || !same(loaded.song.song.master, song.song.master)
    || !same(without(loaded.song.song, ['tracks', 'returns', 'master', 'sections', 'key']), without(song.song, ['tracks', 'returns', 'master', 'sections', 'key']));
  // The new length or loop reaches the roll and a running transport.
  if (loaded.song.song.bars !== song.song.bars) {
    const t = timing(song.song);
    midi.roll.setSpan(Math.max(song.song.bars * t.beatsPerBar, state.midi?.inspect.total_beats || 0, 4));
  }
  if (transportKey(previews) !== transport) followBounds();
  // Sections are kept by the arrangement, which reads them again.
  if (!same(loaded.song.song.sections, song.song.sections)) hooks.songReread?.();
  live.apply();
  // The core takes the new song over while it plays; its tools keep what they have heard.
  if (coreChange && live.ctx) {
    await live.load();
    // A new song in the core starts from the song's faders; the listener's mutes and solos go back on.
    live.apply();
  }
  if (!live0()) return true;
  // A previewed track plays the synth it now has, or goes back to its render if it has none.
  if (switched) live.refreshPreview();
  if (clipsChanged && (state.mode === 'live' || live.running)) await live.refresh(current);
  const fresh = new Map(others.map((track, i) => [track, otherNotes[i]]));
  const review = { open: [], openChanged: false, waiting: [] };
  if (notes) {
    fresh.set(rollTrack, notes);
    if (rollReview) {
      if (touchedRoll) review.open.push(rollTrack);
      // A newer saved version of the reviewed track: the review's own module recomputes it in place
      // from the newest saved file (a same-track note read), so the roll keeps the musician's draft,
      // selection, view and undo history; alone, without that hook, the track is loaded again and the
      // view restored.
      if (notes.file_sha !== (state.midi && state.midi.file_sha)) {
        if (typeof midi.refreshOpenReview === 'function') {
          if (!(await midi.refreshOpenReview([{ actor: 'agent', kind: 'midi_edit', target: rollTrack }]))) return true;
        } else {
          const view = roll.getZoom();
          if (!(await midi.loadMidi(rollTrack))) return true;
          roll.setZoom(view.zoom);
          roll.setScroll(view.scrollBeat);
        }
        review.openChanged = true;
      }
    } else if (!state.midi || !same(state.midi.to_json, notes.to_json) || state.midi.locked !== notes.locked) {
      const locked = Boolean(state.midi?.locked) !== Boolean(notes.locked);
      state.midi = notes;
      // The roll is replaced only when it shows other notes than the disk now holds (an agent edit), never
      // when it already shows them (the musician's own saved edit), so its Undo history stays.
      if (locked || noteKey(roll.getNotes()) !== noteKey(notesFromMidi(notes))) {
        const view = roll.getZoom();
        let picked = typeof roll.selectExactly === 'function' ? roll.getSelected() : null;
        // Notes an earlier edit changed are picked again once they are back, as after its Undo.
        if (picked && !picked.length) picked = roll.dropped?.() || picked;
        const t = timing(song.song);
        roll.setData(notesFromMidi(notes), { bpm: t.bpm, beatsPerBar: t.beatsPerBar, totalBeats: Math.max(song.song.bars * t.beatsPerBar, notes.inspect.total_beats, 4), editable: !notes.locked });
        roll.setZoom(view.zoom);
        roll.setScroll(view.scrollBeat);
        if (picked && picked.length && !roll.selectExactly(picked)) roll.drop?.(picked);
      }
    }
  }
  // Each track the agent changed: a built-in synth track plays its new notes in the Live mix from now;
  // any other keeps its render. A track under review (open in the roll or stored) is never previewed
  // from the agent's saved notes: its draft waits for the musician's choice.
  const changed = new Map();
  for (const [track, when] of named) {
    if (!midiIds.has(track)) continue;
    if (stored.has(track)) review.waiting.push(track);
    else if (track === rollTrack && rollReview) continue;
    else changed.set(track, when);
  }
  const unknown = [];
  const known = baseline.key === renderKey() ? baseline.notes : null;
  if (any) {
    for (const track of midiIds) {
      if (changed.has(track) || (track === rollTrack && rollReview)) continue;
      const data = fresh.get(track);
      if (stored.has(track)) {
        if (!review.waiting.includes(track) && data) review.waiting.push(track);
        continue;
      }
      // The open roll is compared with what it showed, so the musician's own saved edits are not
      // taken for the agent's.
      const before = track === rollTrack && data ? noteKey(JSON.parse(rollNotes)) : known?.get(track);
      const now = track === rollTrack && data ? noteKey(notesFromMidi(data)) : data && midiKey(data);
      if (data && before !== undefined) {
        if (now !== before) changed.set(track, any);
      } else if (!notePreview.replaces(track)) {
        unknown.push(track);
      }
    }
  }
  if (known) for (const [track, data] of fresh) if (data) known.set(track, midiKey(data));
  const previewed = [];
  const kept = [];
  const reads = [];
  for (const [track, data] of fresh) {
    if (!data || stored.has(track) || (track === rollTrack && rollReview)) continue;
    const support = notePreview.support(track);
    const start = changed.has(track) && support.ok;
    if (start || notePreview.replaces(track)) reads.push({ id: track, notes: notesFromMidi(data), midi: data, at: changed.get(track) || Date.now(), start });
  }
  for (const [track] of changed) {
    if (replaced.has(track)) continue;
    const support = notePreview.support(track);
    if (support.ok && fresh.get(track)) previewed.push(track);
    else if (!support.ok) kept.push({ id: track, reason: support.reason });
    else unknown.push(track);
  }
  // Every previewed track was read fresh just now: nothing is left for the preview to read again.
  // A previewed track the change reached without a note read to compare with is named by the preview.
  // Notes the agent wrote to a named track are the agent's; notes an Undo or a restore left are just the notes.
  const agentNotes = previewed.length > 0 && previewed.every((track) => named.has(track));
  const followed = notePreview.agentRead(song, reads).filter((track) => any && !changed.has(track) && !previewed.includes(track));
  previewed.push(...followed);
  // Another variant of a built-in synth is heard before anything is rendered; another instrument keeps
  // the track's stem until its render lands.
  const played = (from, id) => { const engine = from?.song?.tracks?.[id]?.engine; return engine && (engine.type || 'synth') + ' ' + (engine.name || 'pluck'); };
  for (const { kind, target } of agentEntries) {
    if (kind === 'track_engine' && played(loaded.song, target) === played(song, target)) void notePreview.resound(target);
  }
  state.journal = journal.entries;
  state.journalSeq = journal.entries.length ? journal.entries[journal.entries.length - 1].seq : 0;
  const restoreField = edits.keepField();
  hooks.renderAll();
  restoreField();
  // A fader, pan, mute or solo change is heard at once in the Live mix, and so are new notes on a
  // built-in synth track; nothing else is.
  const mixOnly = journal.entries.every((entry) => entry.seq <= seen || !elsewhere(entry) || MIX_ONLY.has(entry.kind));
  const soundless = agentEntries.length > 0 && agentEntries.every((entry) => entry.kind === 'song_sections' || entry.kind === 'track_add');
  const toolOnly = (fits.tools || coreChange) && !soundless && !previewed.length && !kept.length && !unknown.length;
  // Unless the core plays the whole mix, Live leaves the master out, as it does after any reload.
  const unheard = state.mode === 'live' && !live.core?.whole && agentEntries.length > 0 && agentEntries.every((entry) => entry.kind === 'song_master');
  const settingsOnly = agentEntries.length > 0 && agentEntries.every((entry) => SETTING_KINDS.has(entry.kind)) && !previewed.length && !kept.length && !unknown.length;
  const [line, account] = settingsOnly
    ? ['Applied the agent\'s song change.', 'Applied the agent\'s change to ' + song.status.name + '.']
    : unheard
    ? ['Master changed: re-render to hear it.', 'The agent changed the master. Live plays this song without its master, so the change is heard after a re-render.']
    : toolOnly
    ? (state.mode === 'live'
      ? ['Applied the agent\'s tool change.', 'Applied the agent\'s tool change to the Live mix · the printed master keeps render ' + tag + ' until you re-render.']
      : ['Master plays render ' + tag + '.', 'Applied the agent\'s tool change. The master plays render ' + tag + ': re-render to hear it there.'])
    : mixOnly && state.mode === 'live'
    ? ['Applied the agent\'s mix change.', 'Applied the agent\'s mix change to the Live mix · render ' + tag + '.']
    : noteStatus(song.status.name, tag, { previewed, agentNotes: agentNotes && !followed.length, kept, unknown, replaced: [...replaced].filter((track) => midiIds.has(track)), review: review.open.length || review.waiting.length ? review : null });
  // The musician's own step says itself what it took back.
  if (!own) setStatus(say(agentEntries, line), false, Array.isArray(account) ? account.map((text) => say(agentEntries, text)) : say(agentEntries, account));
  return true;
}
