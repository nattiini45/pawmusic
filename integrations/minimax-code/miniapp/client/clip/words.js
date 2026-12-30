// Words above the wave: find them or type them, choose one, change its level or
// give it an effect. Every change is the same clip.edit step an agent makes.
import { h, clamp } from '/state.js';
import { getJson, postJson } from '/api.js';
import { pill, toggle, iconButton, menu } from '/tools/controls.js';
import { icon } from '/tools/icons.js';
import { fDb } from '/tools/format.js';
import { tool, main, exact, picker } from '/clip/rows.js';
import * as say from '/clip/names.js';

const KEPT = 'pawmusic-words';
const percent = (v) => Math.round(v) + ' %';
// Each effect: its name, how much it starts with and how its amount is shown.
const EFFECTS = {
  echo: ['Echo', 0.5],
  reverb: ['Reverb', 0.5],
  reverse: ['Reverse reverb', 0.6],
  drive: ['Drive', 0.5],
  double: ['Double', 0.7],
  harmony: ['Harmony', 2],
  pitch: ['Pitch', 2],
};
const megabytes = (bytes) => Math.round(bytes / 1e6) + ' MB';

const kept = () => {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(KEPT) || '{}');
  } catch {
    return {};
  }
};
const keep = (patch) => {
  try {
    globalThis.localStorage?.setItem(KEPT, JSON.stringify({ ...kept(), ...patch }));
  } catch {
    // Kept for this visit only.
  }
};

// A clip's words as they were placed, so the note about how they were placed goes when Undo takes them back.
const placedAs = (clip) => JSON.stringify([clip?.id, clip?.words]);

// What the row is doing, apart from the clips themselves.
export const blank = () => ({ language: kept().language || 'auto', model: kept().model || 'standard', status: null, reading: false, ask: null, busy: '', typing: null, error: '', byNotes: '' });

function readStatus(api) {
  const w = api.view.finder;
  if (w.status || w.reading) return;
  w.reading = true;
  getJson('/api/clip/words').then((status) => {
    w.status = status;
    if (!status.models[w.model]) w.model = 'standard';
  }, () => {}).finally(() => {
    w.reading = false;
    api.rows();
  });
}

// The long steps: the download a person confirmed, then the words themselves.
async function run(api, what) {
  const { view, clip } = api;
  const w = view.finder;
  const { track, songId } = view;
  w.error = '';
  w.ask = null;
  w.byNotes = '';
  try {
    if (what.download) {
      w.busy = 'Downloading the word finder, ' + megabytes(what.download) + '\u2026';
      api.rows();
      w.status = await postJson('/api/clip/words/download', { model: w.model, confirm_bytes: what.download });
    }
    w.busy = what.lyrics ? 'Placing your words on the take\u2026' : 'Listening for the words. A long take needs a few minutes\u2026';
    api.rows();
    const res = await postJson('/api/clip/words', {
      id: songId, track, clip: clip.id, language: w.language, model: w.model,
      ...(what.lyrics ? { lyrics: what.lyrics } : {}),
      why: what.lyrics ? 'Placed typed lyrics on the take' : 'Found the words of the take',
    });
    w.typing = null;
    w.busy = '';
    // Said in the row: a line above the picture would move it under the pointer.
    w.byNotes = res.by === 'notes' ? placedAs(res.clips.find((item) => item.id === res.clip)) : '';
    await api.saved(track, songId, res);
  } catch (error) {
    w.busy = '';
    w.error = error.message;
    api.rows();
  }
}

async function find(api, lyrics) {
  const w = api.view.finder;
  if (lyrics) return run(api, { lyrics });
  try {
    w.status = await getJson('/api/clip/words');
  } catch (error) {
    w.error = error.message;
    return api.rows();
  }
  if (!w.status.supported) {
    w.error = 'Finding words needs 64-bit Windows or Linux. Type or paste the lyrics instead.';
    return api.rows();
  }
  const need = w.status.models[w.model].to_download;
  if (need) {
    w.ask = need;
    return api.rows();
  }
  return run(api, {});
}

function language(api) {
  const w = api.view.finder;
  const list = w.status?.languages || { auto: 'Detect it' };
  return picker(api, 'Language sung', list[w.language] || 'Detect it', Object.entries(list).map(([v, name]) => [v, v === 'auto' ? 'Detect the language' : name]), (v) => {
    w.language = v;
    keep({ language: v });
    api.rows();
  });
}

function model(api) {
  const w = api.view.finder;
  const models = Object.entries(w.status?.models || {});
  if (models.length < 2) return null;
  return picker(api, 'Word finder', w.model === 'standard' ? 'Standard' : 'More accurate',
    models.map(([v, m]) => [v, m.label + (m.installed ? '' : ' \u00b7 ' + megabytes(m.to_download))]), (v) => {
      w.model = v;
      w.ask = null;
      keep({ model: v });
      api.rows();
    });
}

function typing(api) {
  const w = api.view.finder;
  const box = h('textarea', { class: 'clip-lyrics', rows: 4, 'aria-label': 'Lyrics of this clip', placeholder: 'Type or paste the words of this clip, line by line.' });
  box.value = w.typing;
  box.addEventListener('input', () => { w.typing = box.value; });
  return h('div', { class: 'clip-type' }, box, h('div', { class: 'clip-type-keys' },
    pill('Put them on the take', () => (w.typing.trim() ? find(api, w.typing) : null), { cls: 'strong', locked: api.off }),
    pill('Cancel', () => {
      w.typing = null;
      api.rows();
    })));
}

const notices = (api) => {
  const w = api.view.finder;
  const out = [];
  const expect = w.status?.expect?.[w.model]?.[w.language];
  if (expect) out.push(h('p', { class: 'clip-meta clip-wide clip-expect', text: expect }));
  if (w.error) out.push(h('p', { class: 'clip-wide clip-error', role: 'alert', text: w.error }));
  if (w.ask) {
    out.push(h('div', { class: 'banner clip-wide', role: 'group', 'aria-label': 'Download the word finder' },
      h('p', null, h('b', { text: 'A one-time download of ' + megabytes(w.ask) + '. ' }), 'The word finder then runs on this computer. Your audio is not sent anywhere.'),
      pill('Download and find', () => run(api, { download: w.ask }), { cls: 'strong' }),
      pill('Not now', () => {
        w.ask = null;
        api.rows();
      })));
  }
  if (w.typing !== null) out.push(typing(api));
  return out;
};

const lyricsOf = (words) => words.map((word) => word.text).join(' ');
const plain = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

export function wordRow(api) {
  const { clip, view } = api;
  const w = view.finder;
  readStatus(api);
  const words = clip.words || [];
  const word = words[view.word];
  const step = (patch, why) => api.send([{ op: 'word', clip: clip.id, index: view.word, ...patch }], why);
  const startTyping = () => {
    w.typing = lyricsOf(words);
    api.rows();
  };
  const busy = Boolean(w.busy);
  const findKey = pill(words.length ? 'Find again' : 'Find words', () => find(api), { cls: words.length ? '' : 'strong', locked: api.off || busy });
  const typeKey = pill('Type lyrics', startTyping, { locked: api.off || busy });
  const chooser = () => menu('Choose a word', [h('span', { text: 'Choose a word' }), icon('chev')],
    words.map((item, i) => [String(i), item.text + (item.unsure ? ' ?' : '')]), (v) => api.choose(Number(v)), { cls: 'types clip-chip-menu' });
  let row;
  if (!word) {
    const unsure = words.filter((item) => item.unsure).length;
    row = tool(api, 'Words', {
      meta: w.busy || (words.length ? words.length + (words.length === 1 ? ' word' : ' words') + (unsure ? ', ' + unsure + ' to check' : '') + (w.byNotes === placedAs(clip) ? ' \u00b7 placed by the sung notes' : '') : 'None on this clip yet'),
      control: h('div', { class: 'clip-main' }, words.length ? chooser() : findKey, typeKey),
      chips: [language(api), model(api), words.length ? findKey : null],
    });
  } else {
    const fx = word.fx || {};
    const same = words.filter((item) => plain(item.text) === plain(word.text)).length;
    const all = view.every && same > 1;
    const change = (set, why) => step({ set, ...(all ? { same: true } : {}) }, why);
    const amount = (name, value) => {
      if (name === 'pitch') return main(api, 'Pitch of the word', value, { min: -12, max: 12, step: 1, words: (v) => say.moveWord(v), commit: (v) => change({ fx: { pitch: v } }, 'Changed a word\u2019s pitch') });
      if (name === 'harmony') return picker(api, 'Harmony on the word', say.intervalName(value), say.INTERVALS.map(([s, text]) => [String(s), text]), (v) => change({ fx: { harmony: Number(v) } }, 'Changed a word\u2019s harmony'));
      return main(api, EFFECTS[name][0] + ' amount', Math.round(value * 100), { min: 5, max: 100, step: 5, words: percent, commit: (v) => change({ fx: { [name]: v / 100 } }, 'Changed a word\u2019s ' + EFFECTS[name][0].toLowerCase()) });
    };
    const effects = Object.keys(EFFECTS).filter((name) => fx[name]).map((name) => h('div', { class: 'clip-voice', role: 'group', 'aria-label': EFFECTS[name][0] },
      h('b', { class: 'clip-fx-name', text: EFFECTS[name][0] }),
      h('div', { class: 'clip-mini' }, amount(name, fx[name])),
      iconButton('x', 'Take ' + EFFECTS[name][0].toLowerCase() + ' off the word', () => change({ fx: { [name]: 0 } }, 'Took an effect off a word'), { locked: api.off })));
    const spare = Object.keys(EFFECTS).filter((name) => !fx[name]).map((name) => [name, EFFECTS[name][0]]);
    const level = Number(word.db) || 0;
    const text = h('input', { type: 'text', class: 'clip-text', value: word.text, maxlength: 80, 'aria-label': 'The word', readonly: api.off ? true : null });
    text.addEventListener('change', () => (text.value.trim() ? step({ set: { text: text.value.trim() } }, 'Corrected a word') : api.rows()));
    row = tool(api, 'Words', {
      meta: w.busy || (view.word + 1) + ' of ' + words.length + (word.unsure ? ' \u00b7 check this one' : ''),
      control: h('div', { class: 'clip-main clip-word' }, text,
        main(api, 'Word level', level, { min: -24, max: 12, step: 0.5, words: fDb,
          live: (v) => api.change({ words: (api.current().words || []).map((item, i) => (i === view.word || (all && plain(item.text) === plain(word.text)) ? { ...item, db: v } : item)) }),
          commit: (v) => change({ db: v }, 'Set a word\u2019s level') })),
      chips: [
        same > 1 ? toggle('Change every \u201c' + word.text + '\u201d alike', h('span', { text: 'All ' + same }), all, { cls: 'pill', change: (on) => {
          view.every = on;
          api.rows();
        } }) : null,
        spare.length ? menu('Add an effect to the word', [icon('plus'), h('span', { text: 'Effect' })], spare,
          (name) => change({ fx: { [name]: EFFECTS[name][1] } }, 'Gave a word ' + EFFECTS[name][0].toLowerCase()), { cls: 'types clip-chip-menu', locked: api.off }) : null,
        iconButton('x', 'Done with this word', () => api.choose(-1)),
      ],
      all: [
        exact(api, { name: 'word_a', label: 'Word start', min: 0, max: api.seconds, step: 0.001, unit: 's', fallback: word.a }, word.a, (v) => step({ set: { a: clamp(v, 0, word.b - 0.02) } }, 'Moved a word\u2019s start')),
        exact(api, { name: 'word_b', label: 'Word end', min: 0, max: api.seconds, step: 0.001, unit: 's', fallback: word.b }, word.b, (v) => step({ set: { b: clamp(v, word.a + 0.02, api.seconds) } }, 'Moved a word\u2019s end')),
        pill('Remove word', () => {
          step({ remove: true }, 'Removed a word');
          api.choose(-1);
        }, { locked: api.off }),
        findKey,
        typeKey,
      ],
    });
    if (effects.length) row.querySelector('.tool-head').after(h('div', { class: 'clip-voices clip-effects' }, effects));
  }
  const extra = notices(api);
  if (extra.length) row.append(...extra);
  return row;
}
