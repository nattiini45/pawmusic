import { state, h, clear, MAX_LIVE_BYTES } from '/state.js';
import { postJson, getJson } from '/api.js';
import { live } from '/live.js';
import { engaged, position, pause, seek } from '/playback.js';
import { alignedTime } from '/version-time.js';
import { HEADROOM, SLOTS, barAt, createCompareEngine, secondsAtBar, sharedTimeline } from '/compare-engine.js';
import { soloChoices } from '/compare-solo.js';
import './vendor/ui-sdk/browser/web/toggle.js';
import './vendor/ui-sdk/browser/web/segmented-control.js';
import './vendor/ui-sdk/browser/web/select.js';
import './vendor/ui-sdk/browser/web/slider.js';

// A, B and C panes over one transport. Every pane is rendered from Git objects
// and a disposable copy of the working song, so comparing never edits the song,
// its branch or its undo history. Only Restore and Branch change anything.
const CURRENT = { ref: 'current', subject: 'Current song', scope: 'working' };
// Together, every column is folded to mono and placed: A left, B in both ears, C right.
const EAR = { A: 'Left ear', B: 'Both ears', C: 'Right ear' };
const SIDE = { A: 'L', B: 'L+R', C: 'R' };
const EMPTY = 'empty';

function title(item) {
  if (!item) return 'Empty';
  if (item.scope === 'tracks') return (item.name || item.line) + ' · r' + item.revision;
  return item.subject || item.ref;
}

function optionText(item) {
  if (!item) return 'Empty';
  if (item.ref === 'current') return 'Current song (unsaved edits included)';
  if (item.scope === 'tracks') return title(item) + ' — ' + item.tracks.join(' + ') + ' · ' + item.subject;
  return item.subject + ' · ' + item.ref;
}

function scopeText(item, entry) {
  if (!item || item.scope === 'working') return entry?.scope?.tracks ? 'Tracks · ' + entry.scope.tracks.join(' + ') : 'Whole song';
  if (item.scope === 'song') return 'Whole song';
  return (item.tracks.length === 1 ? 'Track · ' : 'Tracks · ') + item.tracks.join(' + ');
}

function contextText(item) {
  return item?.scope === 'song' ? 'Snapshot mix' : 'Unsaved edits included';
}

function bpmText(value) {
  return Number(value.toFixed(2)) + ' BPM';
}

function lufsText(value) {
  return Number.isFinite(value) ? value.toFixed(1).replace('-', '\u2212') + ' LUFS' : 'Unmeasured';
}

export function comparison(dialog, mount, items, options = {}) {
  const id = state.songId;
  const initial = position();
  if (engaged()) pause();
  const byRef = new Map([[CURRENT.ref, CURRENT], ...items.map((item) => [item.ref, item])]);
  const panes = new Map();
  let disposed = false;
  let raf;
  let shown = null;
  let explained = null;
  let soloChoice = null;
  const holds = new Map();
  let passageChosen = false;
  let writes = Promise.resolve();
  let prepares = Promise.resolve();
  const engine = createCompareEngine({ get context() { return live.ctx; }, get output() { return live.out; }, onChange: sync });

  function persist(change) {
    writes = writes.then(() => postJson('/api/compare', { id, local: true, ...change }))
      .catch((error) => { say(error.message); });
    return writes;
  }

  const status = h('p', { class: 'cmp-status', role: 'status' });
  const playButton = h('button', { type: 'button', class: 'cmp-play', 'aria-label': 'Play', 'data-state': 'paused', disabled: true, onclick: () => void toggle() });
  const clock = h('output', { class: 'cmp-clock num', text: 'Bar 1.1' });
  const clockSub = h('small', { class: 'num' });
  const summary = h('small', { class: 'cmp-summary num' });
  summary.hidden = true;
  // The engine owns what is heard, so every requested press is refused and the controls are set back from the engine in sync().
  const seg = h('ui-toggle-group', { class: 'cmp-seg', multiple: true, 'aria-label': 'Audible version' });
  const segButtons = new Map(SLOTS.map((slot, index) => {
    const button = h('button', { type: 'button' },
      h('span', { class: 'cmp-speaker', 'aria-hidden': 'true' }), slot, h('span', { class: 'cmp-route', 'aria-hidden': 'true' }), h('kbd', { text: String(index + 1) }));
    const toggle = h('ui-toggle', { value: slot, disabled: true }, button);
    toggle.addEventListener('pressedchange', (event) => { event.preventDefault(); choose(slot); });
    seg.append(toggle);
    return [slot, button];
  }));
  const listenSeg = h('ui-segmented-control', { class: 'cmp-listen', 'aria-label': 'Listen', 'default-value': 'switch' },
    ...[['switch', 'One at a time', null], ['together', 'Together', 'L · C · R']].map(([value, text, hint]) =>
      h('ui-segmented-control-item', { value, 'as-child': true },
        h('button', { type: 'button', 'data-listen': value, title: hint ? 'A in your left ear, B in both ears, C in your right ear, all on one clock' : null },
          text, hint ? h('small', { 'aria-hidden': 'true', text: hint }) : null))));
  listenSeg.addEventListener('valuechange', (event) => { if (event.detail.value) setListen(event.detail.value); else event.preventDefault(); });
  const mode = h('select', { 'aria-label': 'Align versions by', onchange: () => { engine.setMode(mode.value); explain(); void ensureLocks(); void settings(); } },
    h('option', { value: 'beats', text: 'Bar and beat' }), h('option', { value: 'seconds', text: 'Seconds' }));
  const matched = h('input', { type: 'checkbox', checked: true, onchange: () => { engine.setMatched(matched.checked); void settings(); } });
  const trim = h('span', { class: 'num cmp-trim' });
  // Replay: the selected bars in A, then B, then C, one version at a time, until paused.
  const replayButton = h('button', { type: 'button', class: 'cmp-replay-btn', title: 'Play the selected bars in each version in turn, one at a time, over and over' },
    h('span', { class: 'cmp-replay-icon', 'aria-hidden': 'true' }), 'Replay', h('small', { class: 'cmp-replay-order', 'aria-hidden': 'true', text: 'A \u2192 B \u2192 C' }));
  const replayToggle = h('ui-toggle', { class: 'cmp-replay-toggle' }, replayButton);
  replayToggle.addEventListener('pressedchange', (event) => { event.preventDefault(); setReplay({ on: !engine.replay.on }); });
  const passageText = h('ui-slider-value', { class: 'num cmp-passage-text' });
  const passage = h('ui-slider', { class: 'cmp-passage', 'aria-label': 'Replay passage', step: 1, 'min-steps-between-thumbs': 1, 'default-value': '0/4' },
    passageText,
    h('ui-slider-control', null, h('ui-slider-track', null, h('ui-slider-indicator'),
      h('ui-slider-thumb', { 'aria-label': 'Passage start' }), h('ui-slider-thumb', { 'aria-label': 'Passage end' }))));
  passage.format = (beats) => barBeat(beats);
  passage.addEventListener('valuecommit', (event) => {
    const [from, to] = event.detail.value;
    const count = beatsPerBar();
    setReplay({ from: from / count, to: to / count });
  });
  const material = h('ui-segmented-control', { class: 'cmp-material', 'aria-label': 'Panes play', 'default-value': 'mix' },
    ...[['mix', 'Full mix'], ['solo', 'Solo']].map(([value, text]) =>
      h('ui-segmented-control-item', { value, 'as-child': true }, h('button', { type: 'button', 'data-material': value, text }))));
  material.addEventListener('valuechange', (event) => {
    event.preventDefault();
    const value = event.detail.value;
    if (value) void setMaterial(value === 'solo' ? [soloTrack()] : null);
  });
  const soloPick = h('ui-select', { class: 'cmp-solo', value: '' });
  soloOptions();
  const replayOptions = h('div', { class: 'cmp-replay-options', hidden: true }, passage, material, soloPick);
  const transport = h('footer', { class: 'cmp-transport', 'aria-label': 'Compare transport' },
    status, playButton, h('div', { class: 'cmp-pos' }, clock, clockSub, summary), listenSeg, seg,
    h('label', { class: 'cmp-field' }, 'Align ', mode),
    h('label', { class: 'cmp-field' }, matched, ' Match loudness ', trim),
    h('div', { class: 'cmp-replay', role: 'group', 'aria-label': 'Replay' }, replayToggle, replayOptions));
  const stack = h('div', { class: 'cmp-panes' });
  const snapForm = snapshotForm();
  const head = h('header', { class: 'cmp-head' },
    h('span', { class: 'cmp-over', text: 'Compare' }),
    h('h2', { id: 'snapshot-title', text: state.song?.song?.name || 'Song' }),
    h('span', { class: 'cmp-note', text: 'Listening here never changes your song or its history.' }),
    h('span', { class: 'cmp-grow' }),
    h('button', { type: 'button', class: 'btn small', text: 'Snapshot tracks…', 'aria-expanded': 'false',
      onclick: (event) => { snapForm.hidden = !snapForm.hidden; event.currentTarget.setAttribute('aria-expanded', String(!snapForm.hidden)); if (!snapForm.hidden) snapForm.querySelector('input')?.focus(); } }),
    h('button', { type: 'button', class: 'btn small', text: 'Close', onclick: () => dialog.close() }));
  clear(mount);
  mount.append(head, snapForm, h('div', { class: 'cmp-body' }, stack), transport);

  for (const slot of SLOTS) panes.set(slot, pane(slot));

  function snapshotForm() {
    const ids = Object.keys(state.song?.song?.tracks || {});
    const boxes = ids.map((track) => h('label', { class: 'cmp-check' },
      h('input', { type: 'checkbox', value: track, checked: track === state.selected }), ' ' + track));
    const name = h('input', { type: 'text', maxlength: 60, placeholder: 'Line name (defaults to the tracks)', 'aria-label': 'Snapshot name' });
    const message = h('input', { type: 'text', maxlength: 200, required: true, placeholder: 'What changed', 'aria-label': 'Snapshot message' });
    const form = h('form', { class: 'cmp-snapform', hidden: true, 'aria-label': 'Snapshot tracks' },
      h('fieldset', null, h('legend', { text: 'Tracks' }), boxes),
      name, message, h('button', { type: 'submit', class: 'btn primary small', text: 'Save snapshot' }));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const tracks = boxes.map((box) => box.firstChild).filter((box) => box.checked).map((box) => box.value);
      if (!tracks.length) { say('Choose at least one track.'); return; }
      say('Saving snapshot of ' + tracks.join(', ') + '…');
      try {
        const saved = await postJson('/api/versions/snapshot', { id, tracks, message: message.value.trim(), name: name.value.trim() || undefined });
        say('Saved ' + saved.line_name + ' r' + saved.revision + ' (' + saved.commit + '). Your song was not changed.' + (saved.warning ? ' ' + saved.warning : ''));
        form.hidden = true;
        message.value = '';
        await options.refresh?.({ assign: saved.ref });
      } catch (error) {
        say('Could not save the snapshot. ' + error.message);
      }
    });
    return form;
  }

  function pickerOptions(select, slot) {
    clear(select);
    const option = (value, text) => h('ui-select-item', { value }, h('ui-select-item-indicator', { 'keep-mounted': true, 'aria-hidden': 'true' }), h('ui-select-item-text', { text }));
    const group = (label, children) => h('ui-select-group', null, h('ui-select-group-label', { text: label }), children);
    const songs = items.filter((item) => item.scope !== 'tracks');
    const tracks = items.filter((item) => item.scope === 'tracks');
    select.append(
      h('ui-select-trigger', null, h('button', { type: 'button', class: 'cmp-pick-trigger', 'aria-label': 'Version in pane ' + slot }, h('ui-select-value', null, optionText(null)))),
      h('ui-select-content', { class: 'cmp-pick-list' }, option(EMPTY, optionText(null)), option('current', optionText(CURRENT)),
        tracks.length ? group('Track snapshots', tracks.map((item) => option(item.ref, optionText(item)))) : null,
        songs.length ? group('Song snapshots', songs.map((item) => option(item.ref, optionText(item)))) : null));
  }

  function soloOptions() {
    clear(soloPick);
    const ids = Object.keys(state.song?.song?.tracks || {});
    soloPick.append(
      h('ui-select-trigger', null, h('button', { type: 'button', class: 'cmp-pick-trigger', 'aria-label': 'Solo track' }, h('ui-select-value'))),
      h('ui-select-content', { class: 'cmp-pick-list' }, ids.map((track) => h('ui-select-item', { value: track },
        h('ui-select-item-indicator', { 'keep-mounted': true, 'aria-hidden': 'true' }), h('ui-select-item-text', { text: track })))));
    soloPick.addEventListener('valuechange', (event) => {
      const track = event.detail.value;
      if (!track) { event.preventDefault(); return; }
      soloChoice = track;
      if (materialOf()) void setMaterial([track]);
    });
  }

  // The tracks every filled pane plays alone, or null when they play their full mix.
  function materialOf() {
    const filled = [...panes.values()].filter((view) => view.item);
    const solo = (view) => view.tracks?.length && (view.item.scope !== 'tracks' || view.context.value === 'solo');
    if (!filled.length || !filled.every(solo)) return null;
    return filled.every((view) => view.tracks.join('\n') === filled[0].tracks.join('\n')) ? filled[0].tracks : null;
  }

  function materialState() {
    const filled = [...panes.values()].filter((view) => view.item);
    if (materialOf()) return 'solo';
    return filled.every((view) => !view.tracks && (view.item.scope !== 'tracks' || view.context.value === 'mix')) ? 'mix' : null;
  }

  // A track snapshot holds only its own tracks. A song snapshot holds the tracks its renders report, and none until one has.
  function soloTracks() {
    const filled = [...panes.values()].filter((view) => view.item);
    return soloChoices(Object.keys(state.song?.song?.tracks || {}), filled.map((view) => (view.item.scope === 'tracks' ? view.item.tracks
      : view.item.ref === 'current' ? null : holds.get(view.item.ref) || [])));
  }

  function soloTrack() {
    const choices = soloTracks();
    const snapshot = [...panes.values()].find((view) => view.item?.scope === 'tracks')?.item.tracks[0];
    return [soloChoice, snapshot, state.selected, choices[0]].find((track) => track && choices.includes(track));
  }

  // Every filled pane plays the chosen tracks alone, or its full mix again. Nothing in the song changes.
  async function setMaterial(solo) {
    if (solo && !solo.every((track) => track && soloTracks().includes(track))) {
      say('No track is in every pane, so none can play alone in each. Pick versions that share a track.');
      sync();
      return;
    }
    say(solo ? 'Preparing ' + solo.join(' + ') + ' alone in every pane\u2026' : 'Preparing the full mix in every pane\u2026');
    await Promise.all([...panes.values()].filter((view) => view.item).map((view) =>
      assign(view.slot, view.item.ref, solo || undefined, solo ? 'solo' : view.item.scope === 'tracks' ? 'mix' : view.context.value)));
    if (!disposed) { explain(); sync(); }
  }

  function reference() {
    return engine.entries().get(SLOTS.find((slot) => engine.entries().has(slot))) || { meter: state.song?.song?.time_signature || [4, 4] };
  }

  function beatsPerBar() {
    return reference().meter[0];
  }

  function barBeat(beats) {
    const count = beatsPerBar();
    const whole = Math.round(beats * 1000) / 1000;
    return (Math.floor(whole / count) + 1) + '.' + (Number((whole % count).toFixed(3)) + 1);
  }

  function passageLabel() {
    const { from, to } = engine.replay;
    const count = beatsPerBar();
    return 'bar ' + barBeat(from * count) + ' to ' + barBeat(to * count);
  }

  function pane(slot) {
    const letter = h('button', { type: 'button', class: 'cmp-slot', text: slot, 'aria-label': 'Listen to ' + slot });
    const letterToggle = h('ui-toggle', { class: 'cmp-slot-toggle' }, letter);
    letterToggle.addEventListener('pressedchange', (event) => { event.preventDefault(); choose(slot); });
    const picker = h('ui-select', { class: 'cmp-pick', value: EMPTY });
    const mini = h('span', { class: 'cmp-mini', 'aria-hidden': 'true' });
    const side = h('span', { class: 'cmp-route', 'aria-hidden': 'true', text: SIDE[slot] });
    pickerOptions(picker, slot);
    const context = h('select', { class: 'cmp-context', 'aria-label': 'Play pane ' + slot + ' in', hidden: true },
      h('option', { value: 'mix', text: 'In current mix' }), h('option', { value: 'solo', text: 'Solo' }));
    const badgeText = h('span', { text: 'Audible' });
    const badge = h('span', { class: 'cmp-audible', hidden: true }, h('span', { class: 'cmp-speaker', 'aria-hidden': 'true' }), badgeText);
    const tempo = h('p', { class: 'cmp-tempo', hidden: true });
    const chips = h('span', { class: 'cmp-chips' });
    const facts = h('p', { class: 'cmp-facts num' });
    const warn = h('p', { class: 'cmp-warn', role: 'note', hidden: true });
    const restore = h('button', { type: 'button', class: 'btn small', hidden: true });
    const branch = h('button', { type: 'button', class: 'btn small', text: 'Branch…', hidden: true });
    const lanes = h('div', { class: 'cmp-lanes' });
    const ruler = h('div', { class: 'cmp-ruler', 'aria-hidden': 'true' });
    const node = h('section', { class: 'cmp-pane', 'data-slot': slot, 'aria-label': 'Pane ' + slot },
      h('div', { class: 'cmp-meta' }, h('div', { class: 'cmp-line' }, letterToggle, picker, mini, side), h('div', { class: 'cmp-line' }, badge, chips, context),
        facts, tempo, warn, h('div', { class: 'cmp-line cmp-actions' }, restore, branch)),
      ruler, lanes);
    stack.append(node);
    const view = { slot, node, letter, letterToggle, picker, mini, side, context, badge, badgeText, chips, facts, tempo, warn, restore, branch, ruler, lanes, item: null, entry: null, tracks: undefined, abort: null, heads: [], bands: [], locking: null };
    picker.addEventListener('valuechange', (event) => { const ref = event.detail.value; if (ref === null) { event.preventDefault(); return; } void assign(slot, ref === EMPTY ? null : ref, undefined, context.value); });
    context.addEventListener('change', () => void assign(slot, view.item?.ref, undefined, context.value));
    restore.addEventListener('click', () => void restoreTracks(view));
    branch.addEventListener('click', () => { dialog.close(); void options.branch?.(view.item); });
    lanes.addEventListener('pointerdown', (event) => {
      const bed = event.target.closest('.cmp-bed');
      if (!bed || !engine.active) return;
      const rect = bed.getBoundingClientRect();
      const { origin, bars } = timeline();
      const bar = origin + (event.clientX - rect.left) / rect.width * bars;
      const target = view.entry && engine.mode === 'seconds' ? barAt(secondsAtBar(bar, view.entry), engine.entries().get(engine.active)) : bar;
      engine.seekBar(target);
      void persist({ action: 'seek', seconds: engine.position() });
    });
    return view;
  }

  function timeline() {
    return sharedTimeline([...engine.entries().values()]);
  }

  function workingEntry() {
    return [...panes.values()].find((view) => view.item?.ref === 'current' && view.entry && !view.entry.scope?.tracks)?.entry;
  }

  async function assign(slot, ref, tracks, context = 'mix', remember = true) {
    const view = panes.get(slot);
    view.abort?.abort();
    const abort = new AbortController();
    view.abort = abort;
    const item = ref ? byRef.get(ref) : null;
    if (ref && !item) throw new Error('Unknown snapshot.');
    view.item = item;
    view.entry = null;
    view.tracks = tracks;
    view.locking = null;
    view.picker.value = ref || EMPTY;
    view.context.hidden = item?.scope !== 'tracks';
    view.context.value = context;
    engine.clear(slot);
    render(view, item ? 'Rendering ' + title(item) + '…' : null);
    sync();
    reexplain();
    if (remember) void persist({ action: 'assign', slot, ref: ref || null, tracks, context });
    if (!item) return null;
    try {
      // The Studio runs one prepare per song at a time, so a newer pick waits for the older render.
      const job = prepares.then(() => (abort.signal.aborted ? null
        : postJson('/api/versions/prepare', { id, ref, tracks, context: item.scope === 'tracks' ? context : 'solo' })));
      prepares = job.catch(() => {});
      const data = await job;
      if (data?.available) holds.set(ref, data.available);
      if (abort.signal.aborted) return null;
      const used = [...engine.entries().values()].reduce((total, entry) => total + entry.buffer.length * 8, 0);
      if (used + data.seconds * live.ctx.sampleRate * 8 > MAX_LIVE_BYTES) throw new Error('Empty a pane to free playback memory.');
      const res = await fetch('/api/audio?' + new URLSearchParams({ id, kind: 'version', name: data.audio }), { signal: abort.signal });
      if (!res.ok) throw new Error('Could not read the mix.');
      const buffer = await live.ctx.decodeAudioData(await res.arrayBuffer());
      if (abort.signal.aborted) return null;
      view.entry = { ...data, ref, buffer };
      engine.assign(slot, view.entry);
      render(view);
      redraw();
      reexplain();
      void ensureLocks();
      return view.entry;
    } catch (error) {
      if (abort.signal.aborted) return null;
      render(view, null, error.message);
      sync();
      reexplain();
      return null;
    }
  }

  function render(view, loading, failed) {
    const { item, entry } = view;
    view.node.classList.toggle('empty', !item);
    view.mini.textContent = !item ? 'Empty' : item.ref === 'current' ? 'Current song' : title(item);
    view.letter.setAttribute('aria-label', letterLabel(view));
    view.node.dataset.state = failed ? 'failed' : loading ? 'loading' : entry ? 'ready' : 'empty';
    // On a phone the pane being heard keeps room for the most lanes any pane has, so the transport below it stays put.
    mount.style.setProperty('--cmp-tracks', String(Math.max(0, ...[...panes.values()].map((other) => other.entry?.lanes.length ?? 0))));
    // A track snapshot's title leads with its message; its line and revision follow, small.
    view.picker.querySelector('ui-select-value')?.replaceChildren(...(item?.scope === 'tracks'
      ? [h('span', { class: 'cmp-pick-subject', text: item.subject || title(item) }), h('span', { class: 'cmp-pick-meta', text: (item.name || item.line) + ' r' + item.revision })]
      : [optionText(item)]));
    clear(view.chips);
    // A track snapshot's mode is its own picker beside the chips, so it is not repeated as a chip.
    if (item) view.chips.append(h('span', { class: 'cmp-chip', text: scopeText(item, entry) }));
    if (item && item.scope !== 'tracks') view.chips.append(h('span', { class: 'cmp-chip', text: contextText(item) }));
    view.facts.textContent = failed ? 'Could not prepare: ' + failed : loading || (entry
      ? [item.ref === 'current' ? 'working copy' : item.ref, entry.bpm + ' BPM', lufsText(entry.lufs)].join(' · ')
      : 'Choose a snapshot for this pane.');
    const warnings = [...(entry?.warnings || []), ...(entry?.partial ? ['Partial preview: ' + entry.failed.join(', ') + ' did not render'] : [])];
    view.warn.hidden = !warnings.length;
    view.warn.textContent = warnings.join(' · ');
    const tracks = item?.scope === 'tracks' ? item.tracks : null;
    view.restore.hidden = !tracks || !entry;
    view.restore.textContent = tracks ? 'Restore ' + tracks.join(' + ') + '…' : '';
    view.branch.hidden = !(item?.scope === 'song' && options.branch);
    clear(view.lanes);
    view.heads = [];
    view.bands = [];
    if (!entry) {
      view.lanes.append(h('div', { class: 'cmp-placeholder', text: failed ? 'Unavailable' : loading ? 'Rendering…' : 'Empty' }));
      return;
    }
    const rows = [{ id: 'Mix', peaks: entry.peaks, kind: 'mix' }, ...entry.lanes];
    for (const lane of rows) {
      const snap = lane.kind !== 'mix' && item.scope === 'tracks' && lane.match !== 'current';
      const label = h('span', { class: 'cmp-lane-name' }, lane.kind === 'mix' ? h('b', { text: 'Mix' }) : null,
        snap ? h('span', { class: 'cmp-tag', title: lane.match === 'renamed' ? 'From ' + lane.from + ' in the snapshot' : 'From the snapshot', text: lane.match === 'added' ? 'ADDED' : 'SNAP' }) : null,
        lane.kind === 'mix' ? null : lane.id);
      const canvas = h('canvas', { 'data-lane': lane.id });
      const head = h('div', { class: 'cmp-head-line' });
      const band = h('div', { class: 'cmp-band', hidden: true });
      view.heads.push(head);
      view.bands.push(band);
      view.lanes.append(h('div', { class: 'cmp-lane' + (lane.kind === 'mix' ? ' mix' : ''), 'data-track': lane.id }, label, h('div', { class: 'cmp-bed' }, canvas, band, head)));
      canvas._peaks = lane.peaks;
      canvas._mix = lane.kind === 'mix';
    }
  }

  function redraw() {
    const { origin, bars } = timeline();
    for (const view of panes.values()) {
      clear(view.ruler);
      for (let bar = 0; bar < bars; bar++) view.ruler.append(h('span', { class: 'num', style: 'left:' + (bar / bars * 100) + '%', text: String(origin + bar + 1) }));
    }
    paint();
    sync();
  }

  // A canvas takes the size of its lane when it is drawn, so lanes hidden on a narrow screen are drawn again once their pane is shown.
  function paint() {
    const { origin, bars } = timeline();
    const css = getComputedStyle(mount);
    for (const view of panes.values()) {
      if (!view.entry) continue;
      const from = ((view.entry.startBar || 0) - origin) / bars;
      const to = (barAt(view.entry.buffer.duration, view.entry) - origin) / bars;
      for (const canvas of view.lanes.querySelectorAll('canvas')) draw(canvas, canvas._peaks, from, to, css, canvas._mix);
    }
  }

  function draw(canvas, peaks, from, to, css, mix) {
    const rect = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * ratio));
    canvas.height = Math.max(1, Math.round(rect.height * ratio));
    const g = canvas.getContext('2d');
    g.scale(ratio, ratio);
    const left = rect.width * from;
    const width = rect.width * (to - from);
    const middle = rect.height / 2;
    const top = Math.max(0.02, ...peaks);
    g.fillStyle = css.getPropertyValue(mix ? '--cmp-wave-mix' : '--cmp-wave').trim() || '#6aa0ff';
    const step = width / peaks.length;
    for (let i = 0; i < peaks.length; i++) {
      const a = Math.max(0.5, peaks[i] / top * (middle - 1));
      g.fillRect(left + i * step, middle - a, Math.max(1, step), a * 2);
    }
  }

  function sync() {
    if (disposed) return;
    const active = engine.active;
    const moved = active !== shown;
    shown = active;
    const together = engine.listen === 'together';
    const ref = active ? panes.get(active).entry : null;
    const replay = engine.replay;
    mount.dataset.listen = engine.listen;
    mount.dataset.replay = replay.on ? 'on' : 'off';
    replayToggle.pressed = replay.on;
    const order = SLOTS.filter((slot) => panes.get(slot).entry).join(' \u2192 ') || 'A \u2192 B \u2192 C';
    replayButton.querySelector('.cmp-replay-order').textContent = order;
    summary.hidden = !replay.on;
    if (replay.on) {
      const count = beatsPerBar();
      const said = ['Replay ' + barBeat(replay.from * count) + '\u2013' + barBeat(replay.to * count), ' \u00b7 ' + order.replace(/ /g, '\u202f') + ' \u00b7 ' + (mode.value === 'seconds' ? 'same seconds' : 'own tempo')];
      if (summary.textContent !== said.join('')) summary.replaceChildren(said[0], h('span', { class: 'cmp-summary-more', text: said[1] }));
    }
    replayToggle.disabled = together || !active;
    replayButton.title = together ? 'Replay plays one version at a time. Choose One at a time first.' : 'Play the selected bars in each version in turn, one at a time, over and over';
    replayOptions.hidden = !replay.on;
    const { origin, bars } = timeline();
    const count = beatsPerBar();
    passage.setAttribute('min', String(Math.floor(origin * count)));
    passage.setAttribute('max', String(Math.ceil((origin + bars) * count)));
    const want = [Math.round(replay.from * count), Math.round(replay.to * count)];
    if (String(passage.value) !== String(want)) passage.value = want;
    const how = materialState();
    if (material.value !== how) material.value = how;
    const choices = soloTracks();
    const soloItem = material.querySelector('[data-material=solo]');
    soloItem.parentElement.toggleAttribute('disabled', !choices.length && how !== 'solo');
    soloItem.title = choices.length ? 'Play ' + (soloTrack() || 'one track') + ' alone in every pane' : 'No track is in every pane';
    for (const option of soloPick.querySelectorAll('ui-select-item')) option.toggleAttribute('disabled', !choices.includes(option.getAttribute('value')));
    const solo = materialOf();
    soloPick.hidden = how !== 'solo';
    const track = solo?.[0] || soloTrack() || '';
    if (soloPick.value !== track) soloPick.value = track;
    for (const view of panes.values()) {
      const span = replay.on && view.entry ? engine.passage(view.slot) : null;
      for (const band of view.bands) {
        band.hidden = !span;
        if (span) {
          band.style.left = ((span.from - origin) / bars * 100) + '%';
          band.style.width = ((span.to - span.from) / bars * 100) + '%';
        }
      }
    }
    if (listenSeg.value !== engine.listen) listenSeg.value = engine.listen;
    seg.value = SLOTS.filter((slot) => engine.heard(slot));
    for (const [slot, view] of panes) {
      const on = slot === active;
      const heard = engine.heard(slot);
      view.node.classList.toggle('on', on);
      view.node.classList.toggle('heard', heard);
      view.node.classList.toggle('muted', together && Boolean(view.entry) && !heard);
      view.node.setAttribute('aria-current', on ? 'true' : 'false');
      view.letterToggle.pressed = together ? heard : on;
      view.letter.setAttribute('aria-label', letterLabel(view));
      view.badge.hidden = !heard;
      view.badgeText.textContent = together ? EAR[slot] : 'Audible';
      view.side.hidden = !together || !view.entry;
      view.side.classList.toggle('off', !heard);
      const button = segButtons.get(slot);
      button.querySelector('.cmp-route').textContent = together ? SIDE[slot] : '';
      button.parentElement.disabled = !view.entry;
      button.setAttribute('aria-label', together ? slot + ', ' + EAR[slot].toLowerCase() : slot);
      button.title = (view.item ? title(view.item) : 'Empty pane') + (together ? ' · ' + EAR[slot] : '');
      tempoNote(view, together, ref);
    }
    playButton.disabled = !active;
    playButton.setAttribute('aria-label', engine.playing ? 'Pause' : 'Play');
    playButton.setAttribute('data-state', engine.playing ? 'playing' : 'paused');
    const level = engine.level();
    trim.textContent = !active ? '' : together ? (20 * Math.log10(HEADROOM)).toFixed(1).replace('-', '\u2212') + ' dB shared' + (matched.checked ? ', matched' : '')
      : matched.checked ? (20 * Math.log10(level)).toFixed(1).replace('-', '\u2212') + ' dB' : '';
    if (moved) paint();
    tick();
    if (engine.playing && raf === undefined) raf = requestAnimationFrame(loop);
  }

  // Together, a column at another tempo is stretched to the reference tempo (pitch kept) in
  // bar-and-beat mode, and plays at its own tempo in seconds mode. Say which, per column.
  function tempoNote(view, together, ref) {
    const plays = engine.plays(view.slot);
    let text = '';
    if (together && view.entry && ref && view.entry !== ref && view.entry.bpm !== ref.bpm) {
      if (plays !== view.entry) text = 'Stretched ' + bpmText(view.entry.bpm) + ' \u2192 ' + bpmText(plays.bpm) + ' to stay on ' + engine.active + '\u2019s beat, pitch kept';
      else if (engine.mode === 'beats') text = view.locking === ref.bpm ? 'Matching ' + engine.active + '\u2019s ' + bpmText(ref.bpm) + '\u2026' : 'Own tempo ' + bpmText(view.entry.bpm) + ': drifts from ' + engine.active;
      else text = 'Own tempo ' + bpmText(view.entry.bpm) + ': same second as ' + engine.active + ', bars drift';
    }
    view.tempo.hidden = !text;
    view.tempo.textContent = text;
  }

  function loop() {
    raf = undefined;
    if (disposed) return;
    if (engine.active !== shown) sync();
    else tick();
    if (engine.playing) raf = requestAnimationFrame(loop);
  }

  function tick() {
    const active = engine.active && engine.entries().get(engine.active);
    if (!active) { clock.textContent = 'Bar 1.1'; clockSub.textContent = ''; return; }
    const seconds = engine.position();
    const bar = barAt(seconds, active);
    const beat = Math.floor((bar - Math.floor(bar)) * active.meter[0]) + 1;
    clock.textContent = 'Bar ' + (Math.floor(bar) + 1) + '.' + beat;
    clockSub.textContent = seconds.toFixed(1) + ' s · ' + active.bpm + ' BPM · ' + (engine.listen === 'together' ? 'clock ' : '') + engine.active;
    const { origin, bars } = timeline();
    for (const view of panes.values()) {
      if (!view.entry) continue;
      const own = engine.barOf(view.slot) ?? (engine.mode === 'seconds' ? barAt(Math.min(seconds, view.entry.buffer.duration), view.entry) : bar);
      const x = (own - origin) / bars * 100;
      for (const head of view.heads) head.style.translate = x + '% 0';
    }
  }

  function letterLabel(view) {
    return (engine.listen === 'together' ? view.slot + ', ' + EAR[view.slot].toLowerCase() : 'Listen to ' + view.slot) + ': ' + view.mini.textContent;
  }

  function choose(slot) {
    if (!panes.get(slot)?.entry) return;
    if (engine.listen === 'together') {
      engine.setMuted(engine.heard(slot) ? [...engine.muted, slot] : engine.muted.filter((other) => other !== slot));
      void settings();
      return;
    }
    focus(slot);
  }

  // The listened column alone, or, together, the column whose clock and tempo the others follow.
  function focus(slot) {
    engine.choose(slot);
    void persist({ action: 'switch', ref: panes.get(slot).item.ref, slot, seconds: engine.position() });
    if (engine.listen === 'together') { explain(); void ensureLocks(); }
  }

  async function toggle() {
    if (engine.playing) engine.pause();
    else {
      await live.ensure();
      if (!disposed) await engine.play();
    }
  }

  function settings() {
    const { on, from, to } = engine.replay;
    return persist({ action: 'settings', mode: mode.value, matched: matched.checked, listen: engine.listen, muted: engine.muted,
      replay: on, passage: [from + 1, to + 1] });
  }

  function setReplay(change) {
    const next = { ...change };
    // The first time, replay the bar the playhead is in.
    if (next.on && !passageChosen && next.from === undefined && engine.active) {
      const bar = Math.floor(barAt(engine.position(), engine.entries().get(engine.active)) + 1e-9);
      Object.assign(next, { from: Math.max(0, bar), to: Math.max(0, bar) + 1 });
    }
    try {
      engine.setReplay(next);
    } catch (error) {
      say(error.message);
      sync();
      return;
    }
    if (next.from !== undefined) passageChosen = true;
    explain();
    sync();
    void settings();
  }

  function explain() {
    explained = explanation();
    say(explained);
  }

  // The key hints and the replay sentence stay for assistive tech; anything else the status says is shown.
  function say(text) {
    status.textContent = text;
    status.dataset.kind = text === explained && engine.listen !== 'together' ? 'hint' : 'message';
  }

  // The order a replay plays follows the filled panes, so the explanation is redone when they change, unless another message shows.
  function reexplain() {
    if (!disposed && status.textContent === explained) explain();
  }

  function explanation() {
    if (engine.listen !== 'together' && engine.replay.on) {
      const order = SLOTS.filter((slot) => panes.get(slot).entry);
      return 'Replay: ' + passageLabel() + ' in ' + (order.join(', then ') || 'each version') + ', one at a time'
        + (mode.value === 'beats' ? ', each at its own tempo' : ', the same seconds in each') + ', until you pause. Press 1, 2 or 3 to jump to a version.';
    }
    if (engine.listen !== 'together') return 'Press 1, 2 or 3 to switch at the same musical position. Space plays and pauses.';
    const ref = engine.active;
    return 'Together: A in your left ear, B in both ears, C in your right ear, each folded to mono, on ' + (ref ? ref + '\u2019s' : 'one') + ' clock. Press 1, 2 or 3 to mute or unmute a column. '
      + (mode.value === 'beats' ? 'Columns at another tempo are stretched to the clock\u2019s tempo with their pitch kept.' : 'Every column plays the same elapsed second; bars drift where tempi differ.');
  }

  function setListen(value) {
    engine.setListen(value);
    explain();
    void ensureLocks();
    void settings();
  }

  // Bar-and-beat together: load a pitch-kept copy of each column at another tempo, at the clock's tempo.
  async function ensureLocks() {
    const ref = engine.active ? panes.get(engine.active).entry : null;
    if (engine.listen !== 'together' || mode.value !== 'beats' || !ref) return;
    for (const view of panes.values()) {
      const { entry, item } = view;
      if (!entry || entry === ref || entry.bpm === ref.bpm || engine.plays(view.slot) !== entry || view.locking === ref.bpm) continue;
      view.locking = ref.bpm;
      sync();
      const abort = view.abort;
      try {
        const job = prepares.then(() => (abort?.signal.aborted ? null
          : postJson('/api/versions/prepare', { id, ref: item.ref, tracks: view.tracks, context: item.scope === 'tracks' ? view.context.value : 'solo', bpm: ref.bpm })));
        prepares = job.catch(() => {});
        const data = await job;
        if (!data || abort?.signal.aborted || view.entry !== entry || disposed) continue;
        const used = [...engine.entries().values()].reduce((total, other) => total + other.buffer.length * 8, 0);
        if (used + data.seconds * live.ctx.sampleRate * 8 > MAX_LIVE_BYTES) throw new Error('Not enough playback memory to match tempo.');
        const res = await fetch('/api/audio?' + new URLSearchParams({ id, kind: 'version', name: data.audio }), { signal: abort?.signal });
        if (!res.ok) throw new Error('Could not read the tempo-matched mix.');
        const buffer = await live.ctx.decodeAudioData(await res.arrayBuffer());
        if (abort?.signal.aborted || view.entry !== entry || disposed) continue;
        engine.lock(view.slot, { ...entry, ...data, ref: item.ref, buffer, of: entry });
      } catch (error) {
        if (!abort?.signal.aborted) say('Could not match ' + view.slot + '\u2019s tempo: ' + error.message);
      } finally {
        if (view.entry === entry) view.locking = null;
        sync();
      }
    }
  }

  async function restoreTracks(view) {
    const { item } = view;
    const ok = await options.ask?.({
      title: 'Restore ' + item.tracks.join(' + ') + ' from ' + title(item) + '?',
      text: 'Only ' + item.tracks.join(', ') + (item.tracks.length === 1 ? ' changes' : ' change') + ' in your working song, as one step. To take it back, close Compare, then use Undo (Ctrl+Z). Other tracks, unsaved edits elsewhere, branches and snapshots stay as they are.',
      confirmLabel: 'Restore',
    });
    if (!ok || disposed) return;
    try {
      const done = await postJson('/api/versions/restore', { id, ref: item.ref, tracks: item.tracks });
      say(done.label + '. To take it back, close Compare, then use Undo (Ctrl+Z).' + (done.warnings?.length ? ' ' + done.warnings.join(' · ') : ''));
      await options.restored?.(done);
      for (const other of panes.values()) {
        if (other.item && (other.item.ref === 'current' || other.context.value === 'mix' && other.item.scope === 'tracks')) {
          void assign(other.slot, other.item.ref, undefined, other.context.value, false);
        }
      }
    } catch (error) {
      say('Could not restore. ' + error.message);
    }
  }

  function shortcut(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const tag = event.target.tagName;
    if (tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA' || event.target.closest('ui-select')) return;
    if (/^[1-3]$/.test(event.key)) { event.preventDefault(); choose(SLOTS[Number(event.key) - 1]); }
    else if (event.key === ' ' && tag !== 'BUTTON' && !event.target.closest('ui-segmented-control')) { event.preventDefault(); void toggle(); }
  }
  dialog.addEventListener('keydown', shortcut);
  window.addEventListener('resize', redraw);

  const ready = (async () => {
    const [saved] = await Promise.all([getJson('/api/compare?id=' + encodeURIComponent(id)), live.ensure()]);
    if (disposed) return;
    mode.value = saved.mode;
    matched.checked = saved.matched;
    engine.setMode(saved.mode);
    engine.setMatched(saved.matched);
    engine.setMuted(saved.muted || []);
    engine.setListen(saved.listen || 'switch');
    if (Array.isArray(saved.passage)) {
      engine.setReplay({ from: saved.passage[0] - 1, to: saved.passage[1] - 1 });
      passageChosen = true;
    }
    const wanted = { ...(saved.panes || {}) };
    // Defaults are remembered, so a later refresh (after saving a track snapshot) keeps them.
    const defaults = !Object.keys(wanted).length;
    if (defaults) {
      wanted.A = { ref: 'current', context: 'solo' };
      const newest = options.assign ? byRef.get(options.assign) : items[0];
      const legacy = (saved.pins || []).filter((ref) => byRef.has(ref));
      if (newest) wanted.B = { ref: newest.ref, context: 'mix' };
      if (legacy[0] && legacy[0] !== newest?.ref) wanted.C = { ref: legacy[0], context: 'mix' };
    } else if (options.assign) {
      const free = SLOTS.find((slot) => !wanted[slot]) || 'C';
      wanted[free] = { ref: options.assign, context: 'mix' };
    }
    // Serialize renders so long songs stay inside the decoded audio budget.
    for (const slot of SLOTS) {
      const want = wanted[slot];
      if (disposed) break;
      if (want && byRef.has(want.ref)) await assign(slot, want.ref, want.tracks || undefined, want.context || 'mix', defaults || Boolean(options.assign));
      else render(panes.get(slot));
    }
    const start = SLOTS.includes(saved.slot) && panes.get(saved.slot)?.entry ? saved.slot : SLOTS.find((slot) => panes.get(slot).entry);
    if (start) {
      engine.choose(start);
      const target = panes.get(start).entry;
      const song = state.song?.song || {};
      const from = workingEntry() || { bpm: song.bpm, meter: song.time_signature || [4, 4], startBar: 0 };
      const at = Number.isFinite(from.bpm) ? alignedTime(initial, from, target, mode.value) : initial;
      engine.seek(Math.min(at, target.buffer.duration));
      if (saved.replay === true && engine.listen === 'switch') engine.setReplay({ on: true });
    }
    explain();
    void ensureLocks();
  })().catch((error) => { say(error.message); });

  function snapshotState() {
    const out = {};
    const routes = { A: ['left'], B: ['left', 'right'], C: ['right'] };
    for (const [slot, view] of panes) {
      if (!view.item) continue;
      const plays = engine.plays(slot);
      out[slot] = { ref: view.item.ref, scope: view.item.scope, context: view.context.hidden ? 'solo' : view.context.value,
        tracks: view.entry?.scope?.tracks ?? null, audio: view.entry?.audio ?? null, ready: Boolean(view.entry),
        heard: engine.heard(slot), ears: engine.listen === 'together' ? routes[slot] : engine.heard(slot) ? ['stereo'] : [],
        gain: view.entry ? engine.gain(slot) : undefined, bpm: plays?.bpm, stretched: plays && plays !== view.entry ? { from: view.entry.bpm, to: plays.bpm, audio: plays.audio } : null };
    }
    const active = engine.active ? panes.get(engine.active) : null;
    return { open: true, panes: out, slot: engine.active, ref: active?.item?.ref, audio: active?.entry?.audio, seconds: engine.position(),
      mode: mode.value, matched: matched.checked, listen: engine.listen, muted: engine.muted, gain: active?.entry ? engine.level() : undefined, playing: engine.playing,
      replay: engine.replay.on, passage: [engine.replay.from + 1, engine.replay.to + 1], solo: materialOf(),
      partial: active?.entry?.partial, failed: active?.entry?.failed, pins: Object.values(out).map((pane) => pane.ref).filter((ref) => ref !== 'current') };
  }

  async function control(command) {
    await ready;
    if (disposed) throw new Error('Comparison closed.');
    const { action, ref } = command;
    if (command.mode !== undefined) {
      if (!['beats', 'seconds'].includes(command.mode)) throw new Error('Choose beats or seconds.');
      mode.value = command.mode;
      engine.setMode(command.mode);
    }
    if (command.matched !== undefined) {
      if (typeof command.matched !== 'boolean') throw new Error('matched must be true or false.');
      matched.checked = command.matched;
      engine.setMatched(command.matched);
    }
    if (command.muted !== undefined) {
      if (!Array.isArray(command.muted) || command.muted.some((slot) => !SLOTS.includes(slot))) throw new Error('muted must list panes A, B or C.');
      engine.setMuted([...new Set(command.muted)]);
    }
    if (command.listen !== undefined) {
      if (!['switch', 'together'].includes(command.listen)) throw new Error('Choose switch or together.');
      engine.setListen(command.listen);
      explain();
    }
    if (command.replay !== undefined || command.passage !== undefined) {
      if (command.replay !== undefined && typeof command.replay !== 'boolean') throw new Error('replay must be true or false.');
      const change = {};
      if (command.passage !== undefined) {
        const bars = command.passage;
        if (!Array.isArray(bars) || bars.length !== 2 || bars.some((bar) => typeof bar !== 'number' || !Number.isFinite(bar)) || bars[0] < 1 || bars[1] <= bars[0]) {
          throw new Error('passage is [first bar, end bar], counted from bar 1, ending after it starts.');
        }
        Object.assign(change, { from: bars[0] - 1, to: bars[1] - 1 });
        passageChosen = true;
      }
      if (command.replay !== undefined) change.on = command.replay;
      engine.setReplay(change);
      explain();
    }
    if (command.mode !== undefined || command.listen !== undefined) void ensureLocks();
    if (command.mode !== undefined || command.matched !== undefined || command.listen !== undefined || command.muted !== undefined
      || command.replay !== undefined || command.passage !== undefined) await settings();
    const holder = (wanted) => SLOTS.find((slot) => panes.get(slot).item?.ref === wanted);
    if (['pin', 'assign', 'switch'].includes(action) && ref !== undefined && ref !== null && !byRef.has(ref)) throw new Error('Unknown snapshot.');
    if (action === 'assign') {
      if (!SLOTS.includes(command.slot)) throw new Error('Choose pane A, B or C.');
      if (command.context !== undefined && !['solo', 'mix'].includes(command.context)) throw new Error('Choose solo or mix.');
      const entry = await assign(command.slot, ref || null, command.tracks, command.context || 'mix');
      if (ref && !entry) throw new Error(panes.get(command.slot).facts.textContent);
    } else if (action === 'pin') {
      if (!holder(ref)) {
        const free = SLOTS.find((slot) => !panes.get(slot).item) || 'C';
        if (!(await assign(free, ref, undefined, 'mix'))) throw new Error(panes.get(free).facts.textContent);
      }
    } else if (action === 'unpin') {
      const slot = holder(ref);
      if (ref === 'current') throw new Error('Use assign to empty the current-song pane.');
      if (slot) await assign(slot, null);
    } else if (action === 'switch') {
      let slot = command.slot ?? holder(ref);
      if (slot === undefined) {
        slot = SLOTS.find((other) => !panes.get(other).item) || SLOTS.find((other) => other !== engine.active);
        await assign(slot, ref, undefined, 'mix');
      }
      if (!SLOTS.includes(slot) || !panes.get(slot).entry) throw new Error('The mix is unavailable or still loading.');
      focus(slot);
    } else if (action === 'seek') {
      if (!Number.isFinite(command.seconds) || command.seconds < 0) throw new Error('Invalid playback position.');
      engine.seek(command.seconds);
      void persist({ action: 'seek', seconds: engine.position() });
    } else if (action === 'play' && !engine.playing) await toggle();
    else if (action === 'pause' && engine.playing) engine.pause();
    await writes;
    return snapshotState();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    dialog.removeEventListener('keydown', shortcut);
    dialog.removeEventListener('close', dispose);
    window.removeEventListener('resize', redraw);
    if (raf !== undefined) cancelAnimationFrame(raf);
    const active = engine.active ? panes.get(engine.active).entry : null;
    const working = workingEntry();
    const at = engine.position();
    engine.dispose();
    for (const view of panes.values()) view.abort?.abort();
    if (id === state.songId && active && working) seek(alignedTime(at, active, working, mode.value));
    clear(mount);
  }
  dialog.addEventListener('close', dispose);
  return { dispose, control, state: snapshotState, ready };
}
