// One slim row per tool under the picture, in the look of the Channel: power,
// name, the main control on a silver slider and what was set for you. Every number
// is in All controls.
import { h } from '/state.js';
import { pitchName } from '/roll.js';
import { fader, menu, seg, toggle, pill, row, iconButton } from '/tools/controls.js';
import { icon } from '/tools/icons.js';
import { num, fDb } from '/tools/format.js';
import * as say from '/clip/names.js';
import { addedTo, aimFor } from '/clip/model.js';

const SCALES = ['chromatic', 'major', 'minor', 'harmonic_minor', 'melodic_minor', 'dorian', 'mixolydian', 'major_pentatonic', 'minor_pentatonic'];
const KEYS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const SHAPES = [['equal_power', 'Equal power'], ['equal_gain', 'Equal gain'], ['linear', 'Linear'], ['slow', 'Slow'], ['fast', 'Fast']];
// Where Correction starts when it is switched on: moderate, not the hardest setting.
export const CORRECTION = { amount: 0.8, speed_ms: 80 };
const VOICE_PAN = 0.4;

// What a switched-off tool held, so switching it on brings it back.
const held = new Map();

const round = (v, digits = 3) => Number(v.toFixed(digits));

function power(api, name, on, off, restore) {
  const key = api.view.songId + '|' + api.view.track + '|' + api.clip.id + '|' + name;
  const able = on || Boolean(restore(held.get(key)));
  return toggle(api.view.track + ' \u203a ' + name + ', on or off', icon('power'), on, {
    cls: 'power',
    locked: api.off || !able,
    change: (wanted) => {
      if (wanted) api.send(restore(held.get(key)), 'Switched ' + name.toLowerCase() + ' on');
      else {
        const { keep, ops } = off();
        held.set(key, keep);
        api.send(ops, 'Switched ' + name.toLowerCase() + ' off');
      }
    },
  });
}

// The main control with its value in words beside it.
export function main(api, label, value, { min, max, step = 1, words, live, commit }) {
  const out = h('b', { class: 'ctl-value', text: words(value) });
  const slide = fader({ name: label, min, max, step }, value, {
    label,
    locked: api.off,
    format: words,
    live: (v) => {
      out.textContent = words(v);
      live?.(v);
    },
    commit,
  });
  return h('div', { class: 'clip-main' }, slide, out);
}

export function tool(api, name, { on, meta, switcher, control, chips = [], help, all = [] }) {
  return h(
    'section',
    { class: 'tool' + (on === false ? ' is-off' : ''), 'aria-label': name, 'data-row': name },
    h(
      'div',
      { class: 'tool-head clip-row' },
      switcher || h('span', { class: 'clip-gap' }),
      h('div', { class: 'th-title' }, h('h3', { text: name }), meta ? h('span', { class: 'clip-meta', text: meta }) : null),
      control || h('div', { class: 'clip-main' }),
      h('div', { class: 'clip-auto' }, chips.filter(Boolean)),
      help ? h('p', { class: 'clip-meta clip-wide', text: help }) : null,
    ),
    api.all && all.filter(Boolean).length ? h('div', { class: 'all-block' }, h('div', { class: 'all-grid clip-all' }, all.filter(Boolean))) : null,
  );
}

/** One exact value in All controls; reset writes its default. */
export function exact(api, { name, label, min, max, step, unit, fallback }, value, commit) {
  const spec = { name, label, min, max, step, unit, default: fallback, scale: 'linear', help: label };
  return row(spec, { [name]: value }, {
    label,
    locked: api.off,
    commit: (v) => commit(v === null ? fallback : v),
  });
}

function choice(api, label, items, value, pick) {
  return h('div', { class: 'ctl', 'data-control': label }, h('div', { class: 'ctl-top' }, h('span', { class: 'ctl-label', text: label })),
    h('div', { class: 'ctl-line' }, menu(label + ': ' + (items.find(([v]) => v === value)?.[1] ?? value),
      [h('span', { text: items.find(([v]) => v === value)?.[1] ?? String(value) }), icon('chev')], items, pick, { cls: 'types clip-chip-menu', locked: api.off })));
}

// A pill that opens a list, for a value that was chosen for you.
export const picker = (api, label, text, items, pick) =>
  menu(label, [h('span', { text }), icon('chev')], items, pick, { cls: 'types clip-chip-menu', locked: api.off });

// ---- length and pitch --------------------------------------------------------

// What makes a clip longer, shorter, higher or lower, chosen for the recording unless picked.
function methodChip(api) {
  const { clip } = api;
  const found = api.view.data.methods?.[clip.id] || { chosen: clip.method || 'auto', plays: null, kept: false };
  const name = (id) => say.METHODS.find(([m]) => m === id)?.[1] ?? id;
  const text = found.kept ? 'Method: as before' : found.chosen !== 'auto' ? 'Method: ' + name(found.chosen) : found.plays ? 'Auto: ' + name(found.plays) : 'Method: ' + name('auto');
  const items = say.METHODS.map(([id, label, help]) => [id, label, null, help]);
  return picker(api, clip.id + ' method: ' + text, text, items, (v) => api.send([{ op: 'method', clip: clip.id, method: v }], 'Chose how a clip is stretched'));
}

function lengthRow(api) {
  const { clip } = api;
  const stretch = Number(clip.stretch) || 1;
  const semitones = Number(clip.tune?.transpose) || 0;
  const changed = stretch !== 1 || semitones !== 0;
  const length = (v) => api.send([{ op: 'stretch', clip: clip.id, factor: v }], 'Stretched the clip');
  const transpose = (v) => api.send([{ op: 'tune', clip: clip.id, transpose: v }], 'Transposed the clip');
  const { kept, plays } = api.view.data.methods?.[clip.id] || {};
  return tool(api, 'Length and pitch', {
    on: changed,
    help: plays === 'chords' && (semitones || clip.pitch_line?.length)
      ? 'Drum attacks keep their pitch; the ringing body of a kick or tom moves with the chords. Smooth or Waveform moves the drums too.' : null,
    switcher: power(api, 'Length and pitch', changed,
      () => ({ keep: { stretch, semitones }, ops: [{ op: 'stretch', clip: clip.id, factor: 1 }, { op: 'tune', clip: clip.id, transpose: 0 }] }),
      (was) => was && [{ op: 'stretch', clip: clip.id, factor: was.stretch }, { op: 'tune', clip: clip.id, transpose: was.semitones }]),
    meta: kept ? 'Sounds as it did before' : changed ? say.lengthWord(stretch) + ' \u00b7 ' + say.pitchWord(semitones) : 'As recorded',
    control: main(api, 'Length', Math.round(stretch * 100), { min: 50, max: 200, words: (v) => say.lengthWord(v / 100), commit: (v) => length(v / 100) }),
    chips: [
      picker(api, clip.id + ' pitch: ' + say.pitchWord(semitones), say.pitchWord(semitones), say.PITCHES, (v) => transpose(Number(v))),
      methodChip(api),
    ],
    all: [
      exact(api, { name: 'length', label: 'Length', min: 50, max: 200, step: 0.1, unit: '%', fallback: 100 }, round(stretch * 100, 1), (v) => length(v / 100)),
      exact(api, { name: 'transpose', label: 'Transpose', min: -24, max: 24, step: 0.01, unit: 'st', fallback: 0 }, semitones, transpose),
    ],
  });
}

// ---- the wave ----------------------------------------------------------------

export function waveRows(api) {
  const { clip, view } = api;
  const set = (patch, why) => api.send([{ op: 'set', clip: clip.id, ...patch }], why);
  const line = (points, why) => api.send([{ op: 'level', clip: clip.id, points }], why);
  const gain = Number(clip.gain_db) || 0;
  const points = clip.level || [];
  const point = points[view.point];
  const movePoint = (part, v) => {
    const next = api.current().level.map((p) => [...p]);
    next[view.point][part] = v;
    line(next, 'Set a level point');
  };
  const fadeIn = Number(clip.fade_in_s) || 0;
  const fadeOut = Number(clip.fade_out_s) || 0;
  const shape = clip.fade_in_shape || 'equal_gain';
  const later = view.data.clips.filter((c) => (Number(c.start_bar) || 0) > (Number(clip.start_bar) || 0)).sort((a, b) => a.start_bar - b.start_bar)[0];
  const { seconds } = api;
  return [
    tool(api, 'Level', {
      on: gain !== 0 || points.length > 0,
      switcher: power(api, 'Level', gain !== 0 || points.length > 0,
        () => ({ keep: { gain, points }, ops: [{ op: 'set', clip: clip.id, gain_db: 0 }, { op: 'level', clip: clip.id, points: [] }] }),
        (was) => was && [{ op: 'set', clip: clip.id, gain_db: was.gain }, { op: 'level', clip: clip.id, points: was.points }]),
      meta: points.length ? points.length + (points.length === 1 ? ' point' : ' points') + ' on the line' : 'Double-click the wave to draw',
      control: main(api, 'Clip gain', gain, { min: -36, max: 12, step: 0.1, words: fDb, live: (v) => api.change({ gain_db: v }), commit: (v) => set({ gain_db: v }, 'Set the clip gain') }),
      chips: [
        points.length ? pill('Copy line', () => {
          view.copied = api.current().level.map(([t, db]) => [t - api.current().level[0][0], db]);
          api.say('Copied the level line of ' + clip.id + '.');
          api.rows();
        }) : null,
        view.copied ? pill('Paste here', () => {
          const found = api.under();
          const start = found ? found.shape.toRecording(api.position()) : Number(clip.trim_start_s) || 0;
          line(view.copied.map(([t, db]) => [round(Math.min(seconds, start + t), 4), db]), 'Pasted a level line');
        }, { locked: api.off }) : null,
        points.length ? pill('Clear', () => line([], 'Cleared the level line'), { locked: api.off, label: 'Clear the level line' }) : null,
      ],
      all: [
        exact(api, { name: 'gain_db', label: 'Gain', min: -96, max: 24, step: 0.1, unit: 'dB', fallback: 0 }, gain, (v) => set({ gain_db: v }, 'Set the clip gain')),
        point && exact(api, { name: 't', label: 'Point time', min: 0, max: seconds, step: 0.001, unit: 's', fallback: point[0] }, round(point[0]), (v) => movePoint(0, v)),
        point && exact(api, { name: 'db', label: 'Point level', min: -96, max: 24, step: 0.1, unit: 'dB', fallback: 0 }, point[1], (v) => movePoint(1, v)),
        point && pill('Remove point', api.removePoint, { locked: api.off }),
        pill('Add a point at the playhead', api.pointAtPlayhead, { locked: api.off }),
      ],
    }),
    tool(api, 'Fades', {
      on: fadeIn > 0 || fadeOut > 0,
      switcher: power(api, 'Fades', fadeIn > 0 || fadeOut > 0,
        () => ({ keep: { fade_in_s: fadeIn, fade_out_s: fadeOut }, ops: [{ op: 'set', clip: clip.id, fade_in_s: 0, fade_out_s: 0 }] }),
        (was) => was && [{ op: 'set', clip: clip.id, ...was }]),
      meta: fadeIn || fadeOut ? 'in ' + num(fadeIn, 2) + ' s \u00b7 out ' + num(fadeOut, 2) + ' s' : 'Drag a top corner',
      control: h('div', { class: 'clip-main' }, seg('Fade shape', SHAPES.slice(0, 3), shape, { locked: api.off, pick: (v) => set({ fade_in_shape: v, fade_out_shape: v }, 'Set the fade shape') })),
      chips: [later ? pill('Crossfade into ' + later.id, () => api.send([{ op: 'crossfade', clip: clip.id, with: later.id, seconds: 0.05, shape: 'equal_power' }], 'Crossfaded two clips'), { locked: api.off }) : null],
      all: [
        exact(api, { name: 'fade_in_s', label: 'Fade in', min: 0, max: 60, step: 0.001, unit: 's', fallback: 0 }, fadeIn, (v) => set({ fade_in_s: v }, 'Set the fade in')),
        exact(api, { name: 'fade_out_s', label: 'Fade out', min: 0, max: 60, step: 0.001, unit: 's', fallback: 0 }, fadeOut, (v) => set({ fade_out_s: v }, 'Set the fade out')),
        choice(api, 'Fade in shape', SHAPES, clip.fade_in_shape || 'equal_gain', (v) => set({ fade_in_shape: v }, 'Set the fade shape')),
        choice(api, 'Fade out shape', SHAPES, clip.fade_out_shape || 'equal_gain', (v) => set({ fade_out_shape: v }, 'Set the fade shape')),
        later && exact(api, { name: 'cross', label: 'Crossfade into ' + later.id, min: 0.001, max: 60, step: 0.001, unit: 's', fallback: 0.05 }, 0.05,
          (v) => api.send([{ op: 'crossfade', clip: clip.id, with: later.id, seconds: v, shape: 'equal_power' }], 'Crossfaded two clips')),
      ],
    }),
    lengthRow(api),
    tool(api, 'Clip', {
      meta: [clip.id, api.playing[clip.id], 'bar ' + round((Number(clip.start_bar) || 0) + 1, 2)].filter(Boolean).join(' \u00b7 '),
      control: h('div', { class: 'clip-main' },
        pill('Split at playhead', () => {
          const found = api.under();
          if (!found) return api.say('Move the playhead onto ' + clip.id + ' first.');
          api.send([{ op: 'split', clip: clip.id, at_s: round(found.shape.toRecording(api.position()), 4) }], 'Split a clip');
        }, { locked: api.off }),
        pill('Delete clip', () => api.send([{ op: 'remove', clip: clip.id }], 'Removed a clip'), { locked: api.off || view.data.clips.length < 2 }),
        pill('Reset clip', () => api.send([{ op: 'reset', clip: clip.id }], 'Reset a clip'), { locked: api.off || !clip.edit })),
      all: [
        exact(api, { name: 'start', label: 'Start bar', min: 1, max: 100000, step: 0.001, fallback: 1 }, round((Number(clip.start_bar) || 0) + 1), (v) => set({ start_bar: v - 1 }, 'Moved a clip')),
        exact(api, { name: 'trim_start_s', label: 'Trim start', min: 0, max: seconds, step: 0.01, unit: 's', fallback: 0 }, round(Number(clip.trim_start_s) || 0), (v) => set({ trim_start_s: v }, 'Trimmed a clip')),
        exact(api, { name: 'trim_end_s', label: 'Trim end', min: 0, max: seconds, step: 0.01, unit: 's', fallback: seconds }, round(clip.trim_end_s ?? seconds), (v) => set({ trim_end_s: v }, 'Trimmed a clip')),
      ],
    }),
  ];
}

// ---- the sung notes ------------------------------------------------------------

export function noteRows(api) {
  const { clip, view, sung } = api;
  const t = clip.tune || {};
  const tune = (patch, why) => api.send([{ op: 'tune', clip: clip.id, ...patch }], why);
  const amount = t.amount ?? 0;
  const speed = t.speed_ms ?? 40;
  const own = api.songKey();
  const scale = t.scale || own?.[1] || 'chromatic';
  const key = t.key || own?.[0] || 'C';
  const heard = sung.sung_key;
  const keyName = (k, s) => (s === 'chromatic' ? 'Any note' : k + ' ' + say.scaleName(s));
  const keys = [['C:chromatic', 'Any note'], ...['major', 'minor'].flatMap((s) => KEYS.map((k) => [k + ':' + s, k + ' ' + s]))];
  const setKey = (value) => {
    const [k, s] = value.split(':');
    tune({ key: k, scale: s }, 'Set the key');
  };
  const vibrato = t.vibrato ?? 1;
  const stretch = Number(clip.stretch) || 1;
  const stretched = clip.stretch_line || [];
  const bent = clip.pitch_line || [];
  const formant = t.formant ?? 0;
  const starts = Object.entries(view.data.correction_starts || {});
  const startName = starts.find(([, start]) => Object.entries(start.set).every(([name, v]) => (t[name] ?? (name === 'speed_ms' ? 40 : name === 'amount' ? 0 : 1)) === v))?.[1].name;
  const note = sung.notes[view.note];
  const shown = sung.sings.notes[view.note];
  const one = (patch, why) => api.send([{ op: 'note', clip: clip.id, note: view.note, ...patch }], why);
  const percent = (name, label, value, commit, max = 200) =>
    exact(api, { name, label, min: 0, max, step: 1, unit: '%', fallback: name === 'note_amount' ? 0 : 100 }, Math.round(value * 100), (v) => commit(v / 100));
  const chosen = view.note >= 0 && note;
  return [
    // Always there, so choosing a note moves nothing.
    chosen ? tool(api, pitchName(Math.round(shown.pitch)), {
      meta: 'Note ' + (view.note + 1) + ' of ' + sung.notes.length + ' \u00b7 ' + say.moveWord(shown.pitch - Math.round(note.pitch)),
      control: h('div', { class: 'clip-main' },
        pill('Down', () => one({ to: aimFor(clip, note, Math.round(shown.pitch) - 1) }, 'Moved a note'), { locked: api.off, label: 'Move the note down' }),
        pill('Up', () => one({ to: aimFor(clip, note, Math.round(shown.pitch) + 1) }, 'Moved a note'), { locked: api.off, label: 'Move the note up' }),
        pill('As sung', () => api.resetNote(view.note), { locked: api.off, label: 'Reset note' })),
      chips: [h('span', { class: 'clip-meta', text: 'Drag the handles for vibrato and drift' })],
      all: [
        exact(api, { name: 'to', label: 'Pitch (MIDI)', min: 0, max: 127, step: 0.01, fallback: round(note.pitch + addedTo(clip, note), 2) }, round(shown.pitch, 2), (v) => one({ to: aimFor(clip, note, v) }, 'Moved a note')),
        exact(api, { name: 'start', label: 'Note start', min: 0, max: api.seconds, step: 0.01, unit: 's', fallback: round(note.a) }, round(note.start ?? note.a), (v) => one({ start: v }, 'Changed a note\u2019s timing')),
        exact(api, { name: 'end', label: 'Note end', min: 0, max: api.seconds, step: 0.01, unit: 's', fallback: round(note.b) }, round(note.end ?? note.b), (v) => one({ end: v }, 'Changed a note\u2019s timing')),
        percent('note_amount', 'Note correction', note.amount ?? amount, (v) => one({ amount: v }, 'Set a note\u2019s correction'), 100),
        percent('note_vibrato', 'Note vibrato', note.vibrato ?? vibrato, (v) => one({ vibrato: v }, 'Set a note\u2019s vibrato')),
        percent('note_drift', 'Note drift', note.drift ?? t.drift ?? 1, (v) => one({ drift: v }, 'Set a note\u2019s drift')),
        exact(api, { name: 'note_formant', label: 'Note formant', min: -12, max: 12, step: 0.1, unit: 'st', fallback: 0 }, note.formant ?? formant, (v) => one({ formant: v }, 'Set a note\u2019s formant')),
      ],
    }) : tool(api, 'Note', { meta: 'Choose one on the picture', control: h('div', { class: 'clip-main' }, h('span', { class: 'clip-meta', text: 'Drag it to move it, drag an end to move its time, double-click to put it back.' })) }),
    tool(api, 'Correction', {
      on: amount > 0,
      switcher: power(api, 'Correction', amount > 0,
        () => ({ keep: { amount, speed_ms: speed }, ops: [{ op: 'tune', clip: clip.id, amount: 0 }] }),
        (was) => [{ op: 'tune', clip: clip.id, ...(was || CORRECTION) }]),
      meta: amount > 0 ? say.speedWord(speed) : 'Off: sung as recorded',
      control: main(api, 'Correction', Math.round(amount * 100), { min: 0, max: 100, words: (v) => Math.round(v) + ' %', commit: (v) => tune({ amount: v / 100 }, 'Set the pitch correction') }),
      chips: [
        starts.length
          ? menu('Correction starting point' + (startName ? ': ' + startName : ''), [h('span', { text: startName || 'Starting points' }), icon('chev')],
            starts.map(([id, start]) => [id, start.name, null, start.line]), (id) => tune({ start: id }, 'Set the pitch correction'), { cls: 'types clip-chip-menu', locked: api.off })
          : null,
        picker(api, 'Key', keyName(key, scale), keys, setKey),
        heard && (heard.key !== key || heard.scale !== scale)
          ? pill('Use ' + heard.key + ' ' + heard.scale, () => setKey(heard.key + ':' + heard.scale), { cls: 'agent', locked: api.off, label: 'This take sounds like ' + heard.key + ' ' + heard.scale + '. Use it.' })
          : null,
        seg('How fast it corrects', say.SPEEDS.map(([v, text]) => [v, text]), say.speedWord(speed), { locked: api.off, cls: 'small', pick: (v) => tune({ speed_ms: say.SPEEDS.find(([id]) => id === v)[2] }, 'Set the correction speed') }),
      ],
      all: [
        exact(api, { name: 'speed_ms', label: 'Speed', min: 0, max: 1000, step: 1, unit: 'ms', fallback: 40 }, speed, (v) => tune({ speed_ms: v }, 'Set the correction speed')),
        choice(api, 'Scale', SCALES.map((s) => [s, say.scaleName(s)]), scale, (v) => tune({ scale: v, key }, 'Set the scale')),
        choice(api, 'Root note', KEYS.map((k) => [k, k]), key, (v) => tune({ key: v, scale: scale === 'chromatic' ? 'major' : scale }, 'Set the key')),
        exact(api, { name: 'transpose', label: 'Transpose', min: -24, max: 24, step: 1, unit: 'st', fallback: 0 }, t.transpose ?? 0, (v) => tune({ transpose: v }, 'Transposed the voice')),
        bent.length ? pill('Clear the pitch line', () => api.send([{ op: 'pitch_line', clip: clip.id, points: [] }], 'Cleared the pitch line'), { locked: api.off }) : null,
      ],
    }),
    tool(api, 'Vibrato', {
      on: vibrato !== 1,
      switcher: power(api, 'Vibrato', vibrato !== 1,
        () => ({ keep: { vibrato }, ops: [{ op: 'tune', clip: clip.id, vibrato: 1 }] }),
        (was) => was && [{ op: 'tune', clip: clip.id, ...was }]),
      control: main(api, 'Vibrato', Math.round(vibrato * 100), { min: 0, max: 200, words: (v) => say.vibratoWord(v / 100), commit: (v) => tune({ vibrato: v / 100 }, 'Set the vibrato') }),
      all: [percent('drift', 'Drift', t.drift ?? 1, (v) => tune({ drift: v }, 'Set the drift'))],
    }),
    tool(api, 'Timing', {
      on: stretch !== 1 || stretched.length > 0,
      switcher: power(api, 'Timing', stretch !== 1 || stretched.length > 0,
        () => ({ keep: { stretch, stretched }, ops: [{ op: 'stretch', clip: clip.id, factor: 1 }, { op: 'stretch_line', clip: clip.id, points: [] }] }),
        (was) => was && [{ op: 'stretch', clip: clip.id, factor: was.stretch }, { op: 'stretch_line', clip: clip.id, points: was.stretched }]),
      meta: stretched.length ? 'A stretch line is drawn' : 'Drag a note\u2019s ends to move it',
      control: main(api, 'Length', Math.round(stretch * 100), { min: 50, max: 200, words: (v) => say.timingWord(v / 100), commit: (v) => api.send([{ op: 'stretch', clip: clip.id, factor: v / 100 }], 'Stretched the clip') }),
      chips: [methodChip(api)],
    }),
    tool(api, 'Formant', {
      on: formant !== 0,
      switcher: power(api, 'Formant', formant !== 0,
        () => ({ keep: { formant }, ops: [{ op: 'tune', clip: clip.id, formant: 0 }] }),
        (was) => was && [{ op: 'tune', clip: clip.id, ...was }]),
      control: main(api, 'Formant', formant, { min: -6, max: 6, step: 0.1, words: say.formantWord, commit: (v) => tune({ formant: v }, 'Set the formant') }),
    }),
    voiceRow(api),
  ];
}

function voiceRow(api) {
  const { clip } = api;
  const voices = clip.harmonies || [];
  const voice = (index, patch, why) => api.send([{ op: 'harmony', clip: clip.id, index, ...patch }], why);
  const add = (what) => api.send([{ op: 'harmony', clip: clip.id, add: { ...what, level_db: -6, pan: voices.length % 2 ? -VOICE_PAN : VOICE_PAN, delay_ms: 12 } }], 'Added a harmony voice');
  const sounding = voices.some((v) => !v.mute);
  const name = (v) => (v.notes ? (v.from_track ? v.from_track + '\u2019s notes' : 'its own notes') : say.intervalName(v.steps ?? 2));
  const chips = voices.map((v, i) => h(
    'div',
    { class: 'clip-voice voice-' + (i % 4), role: 'group', 'aria-label': 'Voice ' + (i + 1) },
    v.notes
      ? h('b', { text: name(v) })
      : picker(api, 'Voice ' + (i + 1) + ' interval', name(v), say.INTERVALS.map(([s, text]) => [String(s), text]), (s) => voice(i, { set: { steps: Number(s) } }, 'Changed a harmony voice')),
    h('label', { class: 'clip-mini' }, h('span', { text: 'Level' }), main(api, 'Level ' + (i + 1), v.level_db ?? -6, { min: -36, max: 6, step: 0.5, words: fDb, commit: (x) => voice(i, { set: { level_db: x } }, 'Set a voice level') })),
    h('label', { class: 'clip-mini' }, h('span', { text: 'Pan' }), main(api, 'Pan ' + (i + 1), Math.round((v.pan ?? 0) * 100), { min: -100, max: 100, words: (x) => say.panWord(x / 100), commit: (x) => voice(i, { set: { pan: x / 100 } }, 'Panned a voice') })),
    iconButton('x', 'Remove voice ' + (i + 1), () => voice(i, { remove: true }, 'Removed a harmony voice'), { locked: api.off }),
  ));
  const adds = [...say.INTERVALS.map(([s, text]) => [String(s), text]), ...(api.rollTracks.length ? ['-', ...api.rollTracks.map((id) => ['track:' + id, 'Notes of ' + id])] : [])];
  return tool(api, 'Voices', {
    on: sounding,
    switcher: voices.length
      ? toggle(api.view.track + ' \u203a Voices, on or off', icon('power'), sounding, {
          cls: 'power',
          locked: api.off,
          change: (on) => api.send(voices.map((_, index) => ({ op: 'harmony', clip: clip.id, index, set: { mute: !on } })), on ? 'Switched the voices on' : 'Switched the voices off'),
        })
      : null,
    meta: voices.length ? 'Drag its dashed line' : 'Sing along with the take',
    control: h('div', { class: 'clip-voices' }, chips,
      menu('Add a voice', [icon('plus'), h('span', { text: 'Add a voice' })], adds,
        (v) => (v.startsWith('track:') ? add({ track: v.slice(6) }) : add({ steps: Number(v) })), { cls: 'types clip-chip-menu', locked: api.off || voices.length >= 8 })),
    all: voices.flatMap((v, i) => {
      const put = (patch, why) => voice(i, { set: patch }, why);
      const n = 'Voice ' + (i + 1) + ' ';
      return [
        exact(api, { name: 'delay_ms', label: n + 'timing', min: -100, max: 250, step: 1, unit: 'ms', fallback: 0 }, v.delay_ms ?? 0, (x) => put({ delay_ms: x }, 'Set a voice\u2019s timing')),
        exact(api, { name: 'formant', label: n + 'formant', min: -12, max: 12, step: 0.1, unit: 'st', fallback: 0 }, v.formant ?? 0, (x) => put({ formant: x }, 'Set a voice\u2019s formant')),
        exact(api, { name: 'detune_cents', label: n + 'tuning', min: -100, max: 100, step: 1, unit: 'cents', fallback: 0 }, v.detune_cents ?? 0, (x) => put({ detune_cents: x }, 'Set a voice\u2019s tuning')),
        exact(api, { name: 'vibrato', label: n + 'vibrato', min: 0, max: 200, step: 1, unit: '%', fallback: 100 }, Math.round((v.vibrato ?? 1) * 100), (x) => put({ vibrato: x / 100 }, 'Set a voice\u2019s vibrato')),
      ];
    }),
  });
}
