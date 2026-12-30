import { $, state, enc, h, clear, facts, fmtSeconds, trackIds, track, engineLabel, syncMix, setStatus, takesLoading, tellNotices } from '/state.js';
import { variantField } from '/variants.js';
import { notePreview } from '/preview.js';
import { getJson, postJson } from '/api.js';
import { live } from '/live.js';
import './vendor/ui-sdk/browser/web/segmented-control.js';
import { askDialog } from '/dialogs.js';
import { loadMidi } from '/midi.js';
import { renderCompare } from '/playback.js';
import { startRender, pollJobs } from '/jobs.js';
import { refreshJournal } from '/journal.js';
import { hooks } from '/hooks.js';
import { renderFxEditor, renderFxReviews, writeTrackFx } from '/fx.js';
import { syncHistoryButtons } from '/history.js';
import * as edits from '/edits.js';
import { channelPanel } from '/tools/channel.js';
import { onPhone, openSheet, refreshSheet } from '/tools/sheet.js';
import { keepFocus, holdForMenu } from '/tools/focus.js';
import { edit } from '/tools/store.js';
import { queueTrackWrite } from '/songEdits.js';
import { entryById, shelfData } from '/shelf-data.js';
import { soundList } from '/tools/sound-list.js';
import { sameSetup } from './strings-choice.mjs';
import { useInstrument } from '/place.js';
import { engineTag, faderScale, fmtLevel, fmtPan, infoButton, panDial, rail, trackTone } from '/controls.js';

hooks.selectTrack = selectTrack;
hooks.setLock = (id, locked) => setLock(id, locked);

// Each track's controls head its own lane in the arrangement (arrangement.js asks for them by id), so a row
// always sits level with its waveform and its automation. Rows are kept between timeline redraws, which lets a
// focused or dragged control survive a mute, a solo or a resize.
const rows = new Map();

// A mute or solo the server rejected is shown beside the track's name until that control saves. A failed attempt to
// switch it on names the control ("Mute failed"); a failed attempt to switch it off that leaves it on says so
// ("Still muted"). Only the latest attempt on a control may set or clear it, so a slow rejection cannot contradict
// a newer save that succeeded.
const rejected = { songId: null, byTrack: new Map() };
const attempts = new Map();
let noteIds = 0;

function rejectedFor(id) {
  if (rejected.songId !== state.songId) {
    rejected.songId = state.songId;
    rejected.byTrack.clear();
  }
  if (!rejected.byTrack.has(id)) rejected.byTrack.set(id, []);
  return rejected.byTrack.get(id);
}

function rejectionText(id) {
  const controls = rejectedFor(id);
  return controls.length ? controls[controls.length - 1].label : '';
}

function markSaved(id, control, ok, off) {
  const controls = rejectedFor(id);
  const at = controls.findIndex((entry) => entry.control === control);
  if (at >= 0) controls.splice(at, 1);
  if (!ok) {
    const mix = state.mix.get(id);
    const staysOn = Boolean(off && mix && (control === 'Mute' ? mix.mute : mix.solo));
    const label = staysOn ? (control === 'Mute' ? 'Still muted' : 'Still soloed') : control + ' failed';
    controls.push({ control, label });
  }
  const note = rows.get(id)?.querySelector('.track-fail');
  if (note) note.textContent = rejectionText(id);
}

/** The control row for one track, built on first use and reused until the tracks are rendered again. */
export function trackRow(id) {
  if (!rows.has(id) && track(id) && state.mix.get(id)) rows.set(id, buildTrackRow(id));
  return rows.get(id) || null;
}

/** Rebuilds every track's row and puts each new row where the old one stood, keeping focus on the same control. */
export function renderTracks() {
  if (edits.deferPaint('tracks', renderTracks)) return;
  const previous = new Map(rows);
  rows.clear();
  if (!state.song) return;
  for (const id of trackIds()) {
    const row = trackRow(id);
    const old = previous.get(id);
    if (!row || !old || !old.isConnected) continue;
    const active = old.contains(document.activeElement) ? document.activeElement : null;
    const key = active ? active.getAttribute('aria-label') || active.className : '';
    old.replaceWith(row);
    if (!active) continue;
    const same = [...row.querySelectorAll('button, input')].find((el) => (el.getAttribute('aria-label') || el.className) === key);
    if (same) same.focus({ preventScroll: true });
  }
}

function buildTrackRow(id) {
  const item = track(id);
  const mix = state.mix.get(id);
  const locked = Boolean(item.locked);
  const gainVal = h('span', { text: fmtLevel(mix.gain_db) });
  const gainOut = h('output', { class: 'level-read' }, gainVal, h('small', { text: 'dB' }));
  const panOut = h('output', { class: 'pan-read', text: fmtPan(mix.pan) });
  const gain = h('input', {
    type: 'range',
    class: 'track-gain',
    min: '-48',
    max: '12',
    step: '0.5',
    value: String(mix.gain_db),
    'aria-label': id + ' gain in decibels',
    disabled: locked,
    oninput: (event) => {
      const current = state.mix.get(id);
      if (!current) return;
      current.gain_db = Number(event.target.value);
      gainVal.textContent = fmtLevel(current.gain_db);
      live.apply();
    },
    onchange: (event) => {
      const current = state.mix.get(id);
      if (current) void updateTrack(id, { gain_db: Number(event.target.value) });
    },
  });
  const pan = h('input', {
    type: 'range',
    min: '-1',
    max: '1',
    step: '0.05',
    value: String(mix.pan),
    'aria-label': id + ' pan',
    disabled: locked,
    oninput: (event) => {
      const current = state.mix.get(id);
      if (!current) return;
      current.pan = Number(event.target.value);
      panOut.textContent = fmtPan(current.pan);
      live.apply();
    },
    onchange: (event) => {
      const current = state.mix.get(id);
      if (current) void updateTrack(id, { pan: Number(event.target.value) });
    },
  });
  const note = h('span', { class: 'track-state track-fail', role: 'status', id: 'track-fail-' + (noteIds += 1), text: rejectionText(id) });
  const mute = h('button', {
    type: 'button',
    class: 'chip cap mute',
    'aria-pressed': String(mix.mute),
    'aria-label': 'Mute ' + id,
    'aria-describedby': note.id,
    title: 'Mute ' + id,
    text: 'M',
    disabled: locked,
    onclick: () => {
      const current = state.mix.get(id);
      if (!current) return;
      const next = !current.mute;
      current.mute = next;
      mute.setAttribute('aria-pressed', String(next));
      live.apply();
      hooks.renderTimeline();
      void updateTrack(id, { mute: next }, false, 'Mute', !next);
    },
  });
  const solo = h('button', {
    type: 'button',
    class: 'chip cap solo',
    'aria-pressed': String(mix.solo),
    'aria-label': 'Solo ' + id,
    'aria-describedby': note.id,
    title: 'Solo ' + id,
    text: 'S',
    disabled: locked,
    onclick: () => {
      const current = state.mix.get(id);
      if (!current) return;
      const next = !current.solo;
      current.solo = next;
      solo.setAttribute('aria-pressed', String(next));
      live.apply();
      hooks.renderTimeline();
      void updateTrack(id, { solo: next }, false, 'Solo', !next);
    },
  });
  const tags = [engineTag(item.engine)];
  if (locked) tags.push(h('span', { class: 'tag locked', text: 'Locked' }));
  return h(
    'div',
    { class: 'track' + (state.selected === id ? ' selected' : ''), role: 'group', 'aria-label': id, 'data-track': id, 'data-tone': trackTone(id) },
    h(
      'div',
      { class: 'track-head' },
      h(
        'span',
        { class: 'track-title' },
        h(
          'span',
          { class: 'track-line' },
          h('button', { type: 'button', class: 'track-name', title: 'Select ' + id, 'aria-pressed': String(state.selected === id), text: id, onclick: () => { pickByName(id); if (onPhone()) openSheet('track:' + id); } }),
          h('span', { class: 'track-state' }),
          note,
        ),
        h('span', { class: 'tags' }, tags),
      ),
      h('span', { class: 'track-pan' }, panDial(pan), panOut),
      h('span', { class: 'chips' }, mute, solo),
    ),
    h('div', { class: 'track-row' }, h('span', { class: 'track-fader' }, rail(gain), faderScale(-48, 12, [12, 0, -12, -24, -48])), gainOut),
  );
}

export function renderHeader() {
  if (edits.deferPaint('track-header', renderHeader)) return;
  const song = state.song;
  tellNotices(song);
  // Undo brings the earlier sound back, and this line with it.
  const soundLine = $('song-sound');
  if (soundLine) {
    soundLine.hidden = !song?.status?.earlier_sound;
    $('song-sound-move').onclick = () => void edit([{ op: 'sound' }]);
  }
  $('song-line').textContent = song
    ? song.status.name + ' · ' + song.status.branch + '@' + song.status.commit + ' · ' + song.status.bpm + ' BPM · ' + song.status.key + ' · ' + song.status.bars + ' bars'
    : state.songs.length
      ? 'No song loaded'
      : 'No songs configured';
  // The transport shows tempo and key beside the clock, the header the branch and commit; #song-line keeps the full line for assistive technology.
  const tempo = $('tempo');
  if (tempo) {
    clear(tempo);
    if (song) tempo.append(h('b', { text: String(song.status.bpm) }), h('small', { text: 'BPM' }), h('small', { text: 'Key' }), h('b', { text: String(song.status.key) }));
  }
  const version = $('song-version');
  if (version) version.textContent = song ? song.status.branch + '@' + song.status.commit : '';
  const songSelect = $('song');
  clear(songSelect);
  for (const item of state.songs) {
    songSelect.append(h('option', { value: item.id, text: item.ok ? item.status.name + ' · ' + item.id : item.id + ' (unreadable)' }));
  }
  songSelect.disabled = !state.songs.length;
  if (state.songId) songSelect.value = state.songId;
  const tagSelect = $('tag');
  clear(tagSelect);
  for (const item of state.tags) tagSelect.append(h('option', { value: item.tag, text: item.tag }));
  tagSelect.disabled = !state.tags.length;
  if (state.tag) tagSelect.value = state.tag;
  $('snapshot').disabled = !song;
  $('play').disabled = !state.raw;
  $('stop').disabled = !state.raw;
  $('add-track').disabled = !song;
  renderCompare();
  syncHistoryButtons();
}

let setupOpen = false;

// The one list of instruments: the built-in synths, the sound banks and his own files and plug-ins,
// grouped, each heard on a click while the list stays open.
function instrumentSounds(id, item) {
  const engine = item.engine || {};
  const entries = shelfData.all.filter((entry) => entry.kind === 'instrument' && entry.installed);
  const same = (other) => other.type === engine.type && (other.type === 'strings' ? other.preset === engine.preset
    : other.path ? other.path === engine.path : other.bank ? other.bank === engine.bank : other.name === engine.name);
  // A setup of his own that is on exactly is named before the starting point it came from.
  const on = entries.find((entry) => entry.own && sameSetup(entry.engine, engine)) || entries.find((entry) => !entry.own && same(entry.engine));
  const list = soundList({
    key: 'instrument:' + id,
    label: 'Sound of ' + id,
    current: on?.id || '',
    otherwise: engine.type === 'synth' ? '' : engineLabel(engine),
    items: [...entries.filter((entry) => entry.own), ...entries.filter((entry) => !entry.own)].map((entry) => ({ value: entry.id, name: entry.name, line: entry.line, group: entry.group })),
    locked: item.locked,
    pick: (value, browse) => void useInstrument(entryById(value), id, { browse }),
    redraw: renderInspector,
  });
  return h('div', { class: 'paw', role: 'group', 'aria-label': 'Instrument for ' + id }, list);
}

export function renderInspector() {
  if (edits.deferPaint('inspector', renderInspector)) return;
  refreshSheet();
  const pane = $('pane-inspector');
  if (holdForMenu(pane, renderInspector)) return;
  const restoreFocus = keepFocus(pane);
  clear(pane);
  const id = state.selected;
  for (const card of renderFxReviews()) pane.append(card);
  if (!state.song || !id || !track(id)) {
    pane.append(h('p', { class: 'muted', text: 'Select a track to see its settings.' }));
    return;
  }
  const item = track(id);
  pane.append(channelPanel('track:' + id));
  restoreFocus();
  const setup = h('details', { class: 'track-setup' }, h('summary', { text: 'Track settings' }));
  setup.open = setupOpen;
  setup.addEventListener('toggle', () => { setupOpen = setup.open; });
  const rows = [
    ['Kind', item.kind],
    ['Source', item.source],
    ['Sends', Object.keys(item.sends || {}).length ? JSON.stringify(item.sends) : 'none (engine only)'],
  ];
  setup.append(h('div', { class: 'group' }, h('h3', { text: id }), facts(rows)));
  if (item.kind === 'stem' && item.provenance && item.provenance.origin === 'remote') {
    const recipe = state.takes[id];
    if (recipe === undefined) void loadTake(id);
    const group = h('div', { class: 'group' }, h('h3', { text: 'Take' }));
    if (recipe) {
      group.append(
        facts([
          ['Made by', recipe.engine + ' · ' + recipe.role],
          ['Prompt', recipe.prompt || '–'],
          ['Seed', String(recipe.seed)],
          ['Length', fmtSeconds(recipe.duration)],
          ['Licence', (recipe.license || 'unknown') + (recipe.commercial_ok ? ' · commercial ' + recipe.commercial_ok : '')],
        ]),
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn small', text: 'Re-render this take', disabled: item.locked, onclick: () => void rerenderTake(recipe) }), h('button', { type: 'button', class: 'btn small', text: 'Use these settings', onclick: () => useTakeSettings(recipe) })),
        h('p', { class: 'muted', text: 'A re-render is a new sample from the same recipe, not the same performance. It replaces this stem.' }),
      );
    } else if (recipe === null) {
      group.append(h('p', { class: 'muted', text: 'The recipe for this take could not be read.' }));
    } else {
      group.append(h('p', { class: 'muted', text: 'Reading the recipe…' }));
    }
    setup.append(group);
  }
  const engine = item.engine || {};
  if (item.kind === 'midi') {
    // A strings track has its instrument at the top of the Channel; the list here still swaps it for another.
    const note = engine.type === 'synth' || engine.type === 'strings' ? null : engineLabel(engine) + '. pawmusic and plug-in instruments render only when the rack runtime is installed.';
    setup.append(h('div', { class: 'group' }, h('h3', { text: 'Instrument' }), instrumentSounds(id, item), note ? h('p', { class: 'muted', text: note }) : null, variantField(id, item)));
  }
  if (item.kind === 'midi') {
    const playable = (state.instruments || []).filter((inst) => inst.playable);
    const pawSelect = h('select', { id: 'inspector-paw', 'aria-label': 'pawmusic instrument for ' + id, disabled: item.locked }, h('option', { value: '', text: playable.length ? 'Choose an instrument…' : 'No pawmusic instrument installed' }));
    for (const inst of playable) pawSelect.append(h('option', { value: inst.name, text: inst.name }));
    const presetSelect = h('select', { id: 'inspector-paw-preset', 'aria-label': 'Preset for ' + id, disabled: item.locked }, h('option', { value: '', text: 'No preset' }));
    const fillPresets = () => {
      const inst = playable.find((entry) => entry.name === pawSelect.value);
      clear(presetSelect);
      presetSelect.append(h('option', { value: '', text: 'No preset' }));
      for (const preset of inst ? inst.presets : []) presetSelect.append(h('option', { value: preset, text: preset }));
    };
    pawSelect.addEventListener('change', fillPresets);
    if (engine.type === 'paw') {
      if (!playable.some((entry) => entry.name === engine.name)) {
        pawSelect.append(h('option', { value: engine.name, text: engine.name + ' (not playable here)' }));
      }
      pawSelect.value = engine.name;
      fillPresets();
      if (engine.preset && !Array.from(presetSelect.options).some((option) => option.value === engine.preset)) {
        presetSelect.append(h('option', { value: engine.preset, text: engine.preset }));
      }
      presetSelect.value = engine.preset || '';
    }
    const usePaw = h('button', { type: 'button', class: 'btn small', text: 'Use instrument', disabled: item.locked || !playable.length, onclick: () => { if (pawSelect.value) void setEngine(id, { type: 'paw', name: pawSelect.value, preset: presetSelect.value || null }); } });
    // pawmusic and plug-in instruments fold into one disclosure that states what is there; it opens by itself when one is in use.
    const inUse = engine.type === 'paw' || engine.type === 'vst3' || engine.type === 'sfz' || engine.type === 'strings';
    const sources = h(
      'details',
      { class: 'group sources' },
      h('summary', {}, h('span', { text: 'Other instrument sources' }), h('span', { class: 'sources-state', text: inUse ? 'In use' : playable.length || state.plugins.length || state.strings ? 'Available' : 'None installed' })),
    );
    sources.open = inUse;
    setup.append(sources);
    sources.append(
      h(
        'div',
        { class: 'group' },
        h('h3', { text: 'pawmusic instrument' }),
        engine.type === 'paw' ? h('p', { class: 'muted', text: engine.name + (engine.preset ? ' · ' + engine.preset : '') }) : null,
        h('div', { class: 'row' }, pawSelect, presetSelect, usePaw),
        h('p', { class: 'muted', text: playable.length ? 'Listed by the engine; a preset belongs to its own instrument.' : 'Install the rack runtime to play pawmusic instruments.' }),
      ),
    );
    const starts = state.strings?.presets || [];
    if (starts.length && engine.type !== 'strings') {
      const startSelect = h('select', { id: 'inspector-strings', 'aria-label': 'Strings starting point for ' + id, disabled: item.locked }, h('option', { value: '', text: 'Choose a starting point…' }));
      const missing = new Set(state.strings.banks.filter((bank) => !bank.installed).map((bank) => bank.name));
      for (const start of starts) {
        const lacks = start.instrument === 'recorded' && missing.has(start.bank);
        startSelect.append(h('option', { value: start.name, text: start.name.replaceAll('-', ' ') + (lacks ? ' (bank not installed)' : ''), disabled: lacks }));
      }
      const about = h('p', { class: 'muted' });
      const describe = () => { about.textContent = starts.find((entry) => entry.name === startSelect.value)?.about || 'Guitar and bass whose strings keep ringing from one stroke to the next.'; };
      startSelect.addEventListener('change', describe);
      describe();
      const useStrings = h('button', { type: 'button', class: 'btn small', text: 'Use strings', disabled: item.locked, onclick: () => { const picked = starts.find((entry) => entry.name === startSelect.value); if (picked) void setEngine(id, { type: 'strings', name: picked.instrument, preset: picked.name }); } });
      sources.append(h('div', { class: 'group' }, h('h3', { text: 'pawmusic strings' }), h('div', { class: 'row' }, startSelect, useStrings), about));
    }
    const plugSelect = h('select', { id: 'inspector-plugin', 'aria-label': 'Plug-in instrument for ' + id, disabled: item.locked }, h('option', { value: '', text: state.plugins.length ? 'Choose a plug-in…' : 'No plug-ins found' }));
    for (const plug of state.plugins) plugSelect.append(h('option', { value: plug.path, text: plug.name }));
    const useButton = h('button', { type: 'button', class: 'btn small', text: 'Use plug-in', disabled: item.locked || !state.plugins.length, onclick: () => { if (plugSelect.value) void setEngine(id, { type: 'vst3', path: plugSelect.value }); } });
    const backButton = engine.type === 'vst3' || engine.type === 'sfz' || engine.type === 'paw' || engine.type === 'strings' ? h('button', { type: 'button', class: 'btn small', text: 'Back to synth', disabled: item.locked, onclick: () => void setEngine(id, { type: 'synth', name: 'pluck' }) }) : null;
    sources.append(
      h(
        'div',
        { class: 'group' },
        h('h3', { text: 'Plug-in instrument' }),
        engine.path ? h('p', { class: 'muted', text: engine.type + ' · ' + engine.path }) : null,
        h('div', { class: 'row' }, plugSelect, useButton, backButton),
        h('p', { class: 'muted', text: 'Plug-ins come from the folders listed under Settings. The agent can set any plug-in path, effect chain or send from chat.' }),
      ),
    );
  }
  const sends = item.sends || {};
  const sendText = Object.keys(sends).length ? Object.keys(sends).map((bus) => bus + ' ' + sends[bus] + ' dB').join(', ') : 'none';
  const fxGroup = renderFxEditor(id);
  fxGroup.append(h('p', { class: 'muted', text: 'Sends: ' + sendText }));
  // Older effects stay in view while the track uses any; with none they wait in Track settings.
  if ((item.fx || []).some((stage) => !String(stage.fx).startsWith('paw:'))) pane.append(fxGroup);
  else setup.append(fxGroup);
  if (engine.type === 'vst3' || (Array.isArray(item.fx) && item.fx.some((stage) => stage.vst || stage.vst_path))) {
    const way = item.plugin_print === 2 ? '2' : '1';
    const ways = {
      2: ['Follow the song', 'Plug-ins hear this song’s tempo and position.', 'New way: the plug-ins hear this song’s tempo and position, and their delay is removed.'],
      1: ['As before', 'The sound stays as it was.', 'Old way: the plug-ins are told 120 bpm and stopped, and their delay is not fully removed. The sound stays as it was.'],
    };
    const choice = h('ui-segmented-control', { class: 'segmented', 'aria-label': 'Plug-in timing for ' + id, 'default-value': way, disabled: item.locked ? true : null },
      ['2', '1'].map((value) => h('ui-segmented-control-item', { value, 'as-child': true }, h('button', { type: 'button', class: 'seg', text: ways[value][0], disabled: item.locked }))));
    choice.addEventListener('valuechange', (event) => {
      if (event.detail.value !== null && event.detail.value !== way) void updateTrack(id, { plugin_print: Number(event.detail.value) }, true);
    });
    setup.append(h('div', { class: 'group plugin-timing' }, h('h3', { text: 'Plug-in timing' }),
      h('p', { class: 'muted', text: ways[way][2] }),
      h('div', { class: 'row' }, choice),
      h('p', { class: 'muted', text: ways[way][1] })));
  }
  const lockButton = h('button', {
    type: 'button',
    class: 'btn',
    text: item.locked ? 'Unlock track' : 'Lock track',
    onclick: () => void setLock(id, !item.locked),
  });
  const removeButton = h('button', {
    type: 'button',
    class: 'btn danger',
    text: 'Remove track',
    disabled: item.locked,
    onclick: async () => {
      const ok = await askDialog({ title: 'Remove ' + id + '?', text: 'The track is taken out of the song. Its files stay in the song folder until the next snapshot.', confirmLabel: 'Remove' });
      if (!ok) return;
      try {
        await postJson('/api/track/remove', { id: state.songId, track: id });
        await refreshJournal();
        await hooks.loadSong(state.songId, { keepTag: true });
      } catch (error) {
        setStatus(error.message, true);
      }
    },
  });
  setup.append(h('div', { class: 'group' }, h('h3', { text: 'Protect' }), h('div', { class: 'row' }, lockButton, removeButton), h('p', { class: 'muted', text: 'A locked track cannot be edited until it is unlocked.' })));
  pane.append(setup);
  for (const group of [...Array.from(pane.children || []), ...Array.from(setup.children || [])]) if (group.classList && group.classList.contains('group')) foldHelp(group);
}

/** Long explanations under a group heading move behind an (i) key on that heading; short state lines stay in place. */
function foldHelp(group) {
  const children = Array.from(group.children || []);
  const heading = children.find((el) => el.tagName === 'H3');
  if (!heading) return;
  const notes = children.filter((el) => el.tagName === 'P' && el.classList.contains('muted') && el.textContent.trim().length >= 60);
  if (!notes.length) return;
  const head = h('div', { class: 'group-head' });
  group.insertBefore(head, heading);
  head.append(heading, infoButton('About ' + heading.textContent.trim(), ...notes));
}

// The Gain and Pan lanes leave the track picked before, so a row below them would move from under the pointer and
// a second click could hit its neighbour. The page scrolls by as much as the row moved, as far as it can scroll.
function pickByName(id) {
  const top = () => [...$('timeline').querySelectorAll('.lane[data-key]')].find((lane) => lane.dataset.key === 'track:' + id)?.getBoundingClientRect?.().top;
  const before = top();
  selectTrack(id);
  const moved = top() - before;
  if (moved) window.scrollBy({ top: moved, behavior: 'instant' });
}

export function selectTrack(id) {
  state.selected = id;
  state.returnShown = '';
  renderTracks();
  renderInspector();
  for (const lane of $('timeline').querySelectorAll('.lane[data-key]')) lane.classList.toggle('selected', lane.dataset.key === 'track:' + id);
  if (typeof hooks.trackSelected === 'function') hooks.trackSelected(id);
  hooks.renderShelf?.();
  if (track(id) && track(id).kind === 'midi' && state.midiTrack !== id) void loadMidi(id);
}

export async function updateTrack(id, patch, rerender, control, off) {
  const songId = state.songId;
  const key = songId + '\n' + id + '\n' + control;
  const attempt = (attempts.get(key) || 0) + 1;
  if (control) attempts.set(key, attempt);
  const latest = () => Boolean(control) && state.songId === songId && attempts.get(key) === attempt;
  const entry = queueTrackWrite(songId, id, patch, {
    blocksRender: !control,
    onSuccess: async (res, item) => {
      if (state.songId !== songId || !state.song || !state.song.song.tracks[id]) return;
      live.apply();
      if (latest()) markSaved(id, control, true);
      if (rerender) {
        renderTracks();
        renderInspector();
      }
      if (patch.track_engine) void notePreview.resound(id);
      if (patch.track_engine || patch.plugin_print) await startRender(false);
    },
    onError: async (error, item) => {
      if (state.songId !== songId) return;
      if (!control) setStatus(error && error.message ? error.message : 'The track could not be saved.', true);
      const otherPending = edits.pendingEntries(songId).some((entry) => entry.id !== item.id && !entry.settled);
      if (!otherPending) await reloadSongQuiet();
      if (otherPending || edits.isDrafting(songId)) {
        syncMix();
        live.apply();
        renderTracks();
        hooks.renderTimeline();
        renderInspector();
      }
      if (latest()) markSaved(id, control, false, off);
    },
  });
  const outcome = await entry.done;
  return outcome && outcome.ok && outcome.value ? outcome.value.track : undefined;
}

/**
 * `what` names the control of the strings panel changed, so that only changes of one control replace each
 * other while waiting. The panel means the whole instrument: a field it leaves out is cleared, not kept.
 * `browse` is the open list the choice came from, whose tries are one Undo step.
 */
export async function setEngine(id, spec, what, { browse } = {}) {
  const songId = state.songId;
  const entry = queueTrackWrite(songId, id, { track_engine: spec }, {
    endpoint: '/api/track/engine',
    body: { id: songId, track: id, ...(what ? { preset: '', bank: '', path: '', tuning: '', settings: {} } : {}), ...spec, ...(browse ? { browse } : {}) },
    key: 'track:' + id + ':engine' + (what ? ':' + what : ''),
    onSuccess: async () => {
      if (state.songId !== songId || !state.song || !state.song.song.tracks[id]) return;
      live.apply();
      renderTracks();
      renderInspector();
      void notePreview.resound(id);
      await startRender(false);
    },
    onError: async (error) => {
      if (state.songId === songId) {
        setStatus(error && error.message ? error.message : 'The instrument could not be saved.', true);
        renderTracks();
        renderInspector();
      }
    },
  });
  const outcome = await entry.done;
  return outcome && outcome.ok && outcome.value ? outcome.value.track : undefined;
}

export async function setFx(id, fx) {
  return writeTrackFx(id, fx);
}

export async function setLock(id, locked) {
  const songId = state.songId;
  const entry = queueTrackWrite(songId, id, null, {
    endpoint: '/api/track/lock',
    body: { id: songId, track: id, locked },
    key: 'track:' + id + ':lock',
    expectTrack: false,
    onSuccess: async () => {
      if (state.songId !== songId) return;
      await reloadSongQuiet();
      if (state.midiTrack === id) await loadMidi(id);
    },
    onError: async (error) => {
      if (state.songId === songId) setStatus(error && error.message ? error.message : 'The lock could not be saved.', true);
    },
  });
  await entry.done;
}

export async function reloadSongQuiet() {
  const id = state.songId;
  if (!id) return;
  try {
    const song = await getJson('/api/song?id=' + enc(id) + '&fresh=1');
    if (state.songId !== id) return;
    if (edits.isDrafting(id) || edits.pendingEntries(id).some((entry) => !entry.settled)) return;
    state.song = song;
    syncMix();
    live.apply();
    renderTracks();
    hooks.renderTimeline();
    renderInspector();
    renderHeader();
  } catch (error) {
    setStatus('Track refresh failed. ' + error.message, true);
  }
}

export async function loadTake(id) {
  if (state.takes[id] !== undefined || takesLoading.has(id)) return;
  // A take that lands after a song switch belongs to the previous song.
  const songId = state.songId;
  takesLoading.add(id);
  try {
    const res = await getJson('/api/take?id=' + enc(songId) + '&track=' + enc(id));
    if (state.songId !== songId) return;
    state.takes[id] = res.recipe;
  } catch {
    if (state.songId !== songId) return;
    state.takes[id] = null;
  } finally {
    if (state.songId === songId) takesLoading.delete(id);
  }
  if (state.pane === 'inspector' && state.selected === id) renderInspector();
}

export async function rerenderTake(recipe) {
  const where = state.worker ? state.worker.where : 'local';
  const payload = { id: state.songId, track: recipe.track, role: recipe.role, where, engine: recipe.engine, prompt: recipe.prompt, seed: recipe.seed, synth: 'pluck' };
  if (recipe.role === 'generate') payload.duration = recipe.duration || 8;
  if (recipe.role === 'lego') payload.instrument = recipe.instrument;
  if (recipe.role === 'repaint') {
    payload.start_s = recipe.start_s;
    payload.end_s = recipe.end_s;
  }
  if (where === 'colab') {
    payload.confirm = await askDialog({ word: 'START', title: 'Re-render on Colab?', text: 'This runs a model on your billed Colab GPU and replaces the stem ' + recipe.track + '.', confirmLabel: 'Re-render' });
    if (!payload.confirm) return;
  }
  try {
    await postJson('/api/generate', payload);
    setStatus('Re-render started for ' + recipe.track + '.', false);
    pollJobs();
  } catch (error) {
    setStatus(error.message, true);
  }
}

export function useTakeSettings(recipe) {
  state.genForm.role = recipe.role;
  state.genForm.prompt = recipe.prompt;
  state.genForm.seed = String(recipe.seed);
  state.genForm.engine = recipe.engine;
  state.genForm.name = '';
  if (recipe.role === 'generate') state.genForm.duration = String(recipe.duration || 8);
  if (recipe.role === 'lego') state.genForm.klass = recipe.instrument || state.genForm.klass;
  if (recipe.role === 'repaint') {
    state.genForm.stem = recipe.track;
    state.genForm.start = String(recipe.start_s);
    state.genForm.end = String(recipe.end_s);
  }
  hooks.showPane('generate');
}
