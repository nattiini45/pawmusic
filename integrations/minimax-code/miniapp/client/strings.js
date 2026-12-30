// The instrument of a track that plays pawmusic's strings: everything the engine takes, on the Channel.
// Names, ranges, units and help are the core's own description, read from /api/instruments.
import './vendor/ui-sdk/browser/web/segmented-control.js';
import './vendor/ui-sdk/browser/web/popover.js';
import { state, h, track, trackIds } from '/state.js';
import { getJson } from '/api.js';
import { hooks } from '/hooks.js';
import * as edits from '/edits.js';
import { held, older } from '/heard.js';
import { onLook, printFailed } from '/prints.js';
import { infoButton } from '/controls.js';
import { shelfData } from '/shelf-data.js';
import { row, seg, pill } from '/tools/controls.js';
import { icon } from '/tools/icons.js';
import { toNumber, word } from '/tools/format.js';
import { channelName } from '/tools/store.js';
import { impliedTuning, noteName, readOpenStrings, sameSetup, switched } from './strings-choice.mjs';
import { soundList } from '/tools/sound-list.js';
import { browseDialog, instrumentSettings, saveDialog } from '/tools/settings.js';
import { keepFocus } from '/tools/focus.js';
import { variantField } from '/variants.js';

// Which tracks have all settings open, and which have the field for their own open strings.
const open = new Set();
const ownStrings = new Set();

const notesOf = (midi) => midi.map(noteName).join(' ');
const words = (name) => name.replaceAll('-', ' ');

// ---- whether what is heard is these settings -----------------------------------

const prints = new Map();

const audible = (id) => {
  const tracks = state.song.song.tracks;
  return !tracks[id].mute && (tracks[id].solo || !trackIds().some((other) => tracks[other].solo));
};

// Why what is heard is not these settings yet, or nothing while it is.
function unheard(id) {
  const known = prints.get(id);
  const raw = state.raw?.tracks?.[id];
  if (!known?.answer || !state.render || !raw) return '';
  // Engine master plays the render file as it is for an older render picked by name, and for a song with
  // something only a render can play. Otherwise the print is heard as soon as it is in.
  const kept = state.mode !== 'live' && (!state.liveOk || older() || held().length > 0);
  const heard = kept ? raw.rendered ?? raw.raw : raw.raw;
  const { file, notes } = known.answer;
  // A track with nothing to print and nothing heard needs no render; an emptied one still plays its old print.
  if (heard === file || (!heard && (!notes || !audible(id)))) return '';
  if (kept) return 'render';
  return printFailed(id) ? 'failed' : 'printing';
}

const WAITS = {
  render: ' Engine master is playing the render file, so a change is heard after the next render.',
  printing: ' The strings are being printed.',
  failed: ' The strings could not be printed.',
};

function fill(node, id) {
  const why = unheard(id);
  const rendering = why !== 'printing' && state.rendering && state.renderingSong === state.songId;
  const says = why && why + (rendering ? ' rendering' : '');
  // Drawn only when it says something else, so that its button stays put.
  if ((node.dataset.says || '') === says) return;
  node.dataset.says = says;
  node.textContent = '';
  if (!why) return;
  node.append(h('div', { class: 'banner plugin', role: 'status' }, icon('wait'),
    h('p', null, h('b', { text: rendering ? 'Rendering\u2026' : 'Not in what you hear yet.' }), WAITS[why]),
    rendering || why === 'printing' ? null : pill('Render now', () => void hooks.startRender?.(false), { cls: 'strong' })));
}

const slots = (id) => [...document.querySelectorAll('[data-print-note="' + CSS.escape(id) + '"]')];

onLook(() => {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  for (const node of document.querySelectorAll('[data-print-note]')) fill(node, node.dataset.printNote);
});

const printOf = (id) => getJson('/api/track/print?id=' + encodeURIComponent(state.songId) + '&track=' + encodeURIComponent(id));

// The tuning the engine would use for the saved track if it named none.
async function savedTuning(id) {
  if (edits.hasPending(state.songId)) await edits.waitForSaved(state.songId);
  return (await printOf(id).catch(() => ({}))).implied;
}

function printNote(id) {
  const node = h('div', { 'data-print-note': id });
  const song = state.song.song;
  const item = track(id);
  const key = JSON.stringify([state.songId, id, item.engine, item.source, item.clips, item.fx, song.bpm, song.bars, song.loop, state.journalSeq, edits.saveStamp()]);
  const known = prints.get(id);
  if (known?.key !== key) {
    // While a change is on its way to the song the print of the saved one says nothing about it.
    if (!edits.hasPending(state.songId) && (state.raw || item.engine.path)) {
      const asked = { key, answer: null };
      prints.set(id, asked);
      printOf(id)
        .then((answer) => {
          if (prints.get(id) !== asked) return;
          asked.answer = answer;
          for (const slot of slots(id)) {
            fill(slot, id);
            const auto = answer.implied && slot.closest('section')?.querySelector('select[aria-label$="› Tuning"] option[value=""]');
            if (auto) auto.textContent = 'Automatic: ' + words(answer.implied);
          }
        })
        .catch(() => { if (prints.get(id) === asked) prints.delete(id); });
    }
  } else fill(node, id);
  return node;
}

// ---- the card ------------------------------------------------------------------

function field(label, control) {
  return h('label', { class: 'field' }, label, control);
}

function select(label, options, value, { locked, pick }) {
  const node = h('select', { 'aria-label': label, disabled: locked }, options);
  node.value = value;
  node.addEventListener('change', () => pick(node.value));
  return node;
}

const option = (value, text, disabled) => h('option', { value, text, disabled: disabled || null });

export function instrumentCard(id) {
  if (track(id)?.engine?.type !== 'strings') return null;
  // Opening the settings or the own open strings draws this card again, wherever the Channel stands.
  const root = h('div', { class: 'instrument-card' });
  const redraw = () => {
    const restore = keepFocus(root);
    root.textContent = '';
    root.append(build(id, redraw));
    restore();
  };
  redraw();
  return root;
}

function build(id, redraw) {
  const item = track(id);
  const engine = item.engine;
  const title = channelName('track:' + id);
  const name = title + ' › Instrument';
  const locked = Boolean(item.locked);
  const head = (...extra) => h('div', { class: 'tool-head' }, h('div', { class: 'th-title' },
    h('h3', null, 'Instrument', h('span', { text: ' pawmusic strings' })),
    h('div', { class: 'th-meta' }, h('span', { class: 'mark printed', title: 'pawmusic prints these strings; the browser does not play them by itself.' }, icon('wait'), 'Printed'))),
  h('span', { class: 'ch-grow' }), ...extra);
  const card = (...body) => h('section', { class: 'tool instrument', 'aria-label': name }, ...body);
  const catalogue = state.strings;
  const instrument = engine.name || catalogue?.presets.find((entry) => entry.name === engine.preset)?.instrument;
  if (!catalogue?.settings?.[instrument]) return card(head(), h('p', { class: 'muted', role: 'status', text: 'The string instruments could not be read.' }));
  const preset = catalogue.presets.find((entry) => entry.name === engine.preset);
  // The reader of high notes is one of the sounds above, not a setting beside them.
  const controls = catalogue.settings[instrument].filter((control) => control.name !== 'high_notes');
  const missing = new Set(catalogue.banks.filter((bank) => !bank.installed).map((bank) => bank.name));
  const recorded = instrument === 'recorded';

  // One change is one save and one Undo step; quick changes of one control replace each other while waiting.
  const save = (next, what, browse) => void hooks.setEngine(id, next, what, { browse });
  const whole = () => ({ ...structuredClone(track(id).engine), name: instrument });
  const change = (what, edit) => {
    const next = whole();
    edit(next);
    save(next, what);
  };
  const setSetting = (control, value) => change('setting.' + control, (next) => {
    const settings = { ...next.settings };
    if (value === null || value === undefined) delete settings[control];
    else settings[control] = value;
    if (Object.keys(settings).length) next.settings = settings;
    else delete next.settings;
  });

  const kind = seg(name + ' › Recorded or modelled', Object.keys(catalogue.engines).map((value) => [value, word(value)]), instrument, {
    locked, cls: 'small', pick: async (value) => {
      if (value === instrument) return;
      // Only the engine knows what an SFZ of one's own is tuned as.
      const tuned = engine.path && !engine.tuning ? await savedTuning(id) : undefined;
      save(switched(whole(), value, catalogue, tuned), 'name');
    },
  });

  // The starting points by the names and lines the shelf gives them, after the setups saved as his own.
  // Choosing one is what the shelf puts on a track: nothing of the one before stays.
  const shelved = shelfData.all.filter((entry) => entry.engine?.type === 'strings' && !entry.own && !entry.choice);
  const points = shelved.length ? shelved.map((entry) => ({ key: entry.engine.preset, name: entry.name,
    line: entry.line.replace(/^(Recorded|String model), /, ''), engine: entry.engine }))
    : catalogue.presets.map((entry) => ({ key: entry.name, name: words(entry.name), line: '', engine: { type: 'strings', name: entry.instrument, preset: entry.name } }));
  const lacksBank = (setup) => setup.name === 'recorded' && !setup.path
    && missing.has(setup.bank || catalogue.presets.find((entry) => entry.name === setup.preset)?.bank);
  const offered = (value, title, line, group, setup) => ({ value, group, line, disabled: lacksBank(setup), name: title + (lacksBank(setup) ? ' (bank not installed)' : '') });
  const mine = instrumentSettings();
  const chosen = engine.preset || '';
  const own = mine.find((entry) => sameSetup(entry.instrument, engine));
  const startingPoint = soundList({
    key: 'strings:' + id,
    label: name + ' › Starting point',
    current: own ? 's:' + own.id : chosen ? 'p:' + chosen : '',
    otherwise: 'None',
    items: [
      ...mine.map((entry) => offered('s:' + entry.id, entry.name, entry.notes || 'Your strings sound', 'Yours', entry.instrument)),
      // Grouped as the card's own switch names them.
      ...Object.keys(catalogue.engines).flatMap((value) => points.filter((point) => point.engine.name === value)
        .map((point) => offered('p:' + point.key, point.name, point.line, word(value), point.engine))),
    ],
    locked,
    redraw,
    foot: h('div', { class: 'sounds-acts' },
      pill('Save as yours…', () => saveDialog('track:' + id, null, null, true), { locked, label: name + ' › Save as yours' }),
      mine.length ? pill('Rename or delete…', () => browseDialog('track:' + id, null, null, true), { label: name + ' › Rename or delete yours' }) : null),
    pick: (value, browse) => {
      const setup = value.startsWith('s:') ? mine.find((entry) => entry.id === value.slice(2))?.instrument
        : points.find((point) => point.key === value.slice(2))?.engine;
      if (setup) save(structuredClone(setup), 'preset', browse);
    },
  });

  let source = null;
  if (recorded) {
    const files = shelfData.entries.filter((entry) => entry.engine?.type === 'sfz' && entry.engine.path);
    const listed = files.map((entry) => option('file:' + entry.engine.path, entry.name));
    if (engine.path && !files.some((entry) => entry.engine.path === engine.path)) listed.push(option('file:' + engine.path, engine.path.split(/[\\/]/).pop()));
    const implied = preset?.bank || 'electric-guitar';
    source = select(name + ' › Sound bank', [
      option('', 'Automatic: ' + words(implied)),
      h('optgroup', { label: 'Installed banks' }, catalogue.banks.map((bank) => option(bank.name, words(bank.name) + (bank.installed ? '' : ' (not installed)'), !bank.installed))),
      listed.length ? h('optgroup', { label: 'Your SFZ files' }, listed) : null,
    ], engine.path ? 'file:' + engine.path : engine.bank || '', {
      locked,
      pick: (value) => change('bank', (next) => {
        delete next.bank;
        delete next.path;
        if (value.startsWith('file:')) next.path = value.slice(5);
        else if (value) next.bank = value;
      }),
    });
  }

  const printed = prints.get(id)?.answer;
  const implied = (engine.path && printed?.path === engine.path && printed.implied) || impliedTuning(engine, preset);
  const custom = Array.isArray(engine.tuning) || ownStrings.has(id);
  const current = Array.isArray(engine.tuning) ? engine.tuning : catalogue.tunings[engine.tuning || implied];
  const tuning = select(name + ' › Tuning', [
    option('', 'Automatic: ' + words(implied)),
    ...Object.entries(catalogue.tunings).map(([key, notes]) => option(key, words(key) + ' · ' + notesOf(notes))),
    option('own', 'Own open strings'),
  ], custom ? 'own' : engine.tuning || '', {
    locked,
    pick: (value) => {
      if (value === 'own') {
        ownStrings.add(id);
        redraw();
        return;
      }
      ownStrings.delete(id);
      change('tuning', (next) => {
        if (value) next.tuning = value;
        else delete next.tuning;
      });
    },
  });
  let typed = null;
  if (custom) {
    const input = h('input', { type: 'text', 'aria-label': name + ' › Own open strings', value: notesOf(current || []), disabled: locked, autocomplete: 'off', spellcheck: 'false' });
    const said = h('p', { class: 'muted', role: 'status', text: 'Lowest string first, as notes (D2 A2 D3) or MIDI numbers.' });
    input.addEventListener('change', () => {
      const notes = readOpenStrings(input.value);
      if (!notes) {
        said.textContent = 'Not read: write each string as a note such as E2 or a MIDI number.';
        input.setAttribute('aria-invalid', 'true');
        return;
      }
      change('tuning', (next) => { next.tuning = notes; });
    });
    typed = h('div', null, field('Open strings', input), said);
  }

  const about = h('p', { class: 'muted', text: preset?.about || catalogue.engines[instrument] });
  const all = open.has(id);
  const toggle = pill(all ? 'Hide settings' : 'All settings (' + controls.length + ')', () => {
    if (open.has(id)) open.delete(id);
    else open.add(id);
    redraw();
  }, { label: name + ' › All settings' });
  toggle.setAttribute('aria-expanded', String(all));
  let rows = null;
  if (all) {
    const base = preset?.settings || {};
    // One column: two leave a fader too short to set by hand in the Inspector and the Channel.
    rows = h('div', { class: 'all-block' }, controls.map((control) => {
      // Reset goes back to the starting point's value, which is the core's default where it sets none.
      const spec = { ...control, default: toNumber(control, base[control.name] ?? control.default) };
      return row(spec, engine.settings || {}, { label: name + ' › ' + control.label, locked, commit: (value) => setSetting(control.name, value) });
    }));
  }
  const help = infoButton(name + ' › What the settings do', ...controls.map((control) => h('p', null, h('b', { text: control.label + '. ' }), control.help)));

  return card(head(help),
    h('div', { class: 'mode-row' }, kind),
    h('div', { class: 'field' }, 'Starting point', startingPoint),
    source ? field('Sound bank', source) : null,
    field('Tuning', tuning),
    typed,
    about,
    variantField(id, { ...item, engine: { ...engine, name: instrument } }),
    printNote(id),
    h('div', { class: 'mode-row' }, toggle),
    rows);
}
