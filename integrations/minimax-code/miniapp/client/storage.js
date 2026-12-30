// The song folder window: what the song uses, what a cleanup would free, Keep and a size limit.
import './vendor/ui-sdk/browser/web/dialog.js';
import './vendor/ui-sdk/browser/web/checkbox.js';
import './vendor/ui-sdk/browser/web/toggle.js';
import './vendor/ui-sdk/browser/web/number-input.js';
import { $, h, enc, state } from '/state.js';
import { getJson, postJson } from '/api.js';
import { stopAll } from '/playback.js';
import { icon } from '/tools/icons.js';

const GB = 1024 ** 3;
const size = (bytes) => (bytes >= GB / 10 ? (bytes / GB).toFixed(1) + ' GB' : Math.round(bytes / 1024 ** 2) + ' MB');
const count = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const STATES = { complete: ['full', 'All tracks'], packed: ['pack', 'Packed'], recipe: ['mix', 'Mix only'] };
const WHY = { 'the newest render': 'newest: Engine master plays it', 'marked Keep': 'you kept it' };
let shown = null;

const usageOf = (songId) => getJson('/api/storage?id=' + enc(songId));
const ask = (view, action, extra = {}) => postJson('/api/storage', { id: view.songId, action, ...extra });

async function refreshButton() {
  const songId = state.songId;
  if (!songId) {
    $('storage-open').textContent = '';
    return;
  }
  const usage = await usageOf(songId);
  if (state.songId === songId) showSize(usage);
}

function showSize(usage) {
  const button = $('storage-open');
  const offer = !usage.settings.auto && usage.renders.some((row) => row.state === 'complete' && !row.why_complete);
  button.textContent = size(usage.total);
  button.classList.toggle('offer', offer);
  button.title = offer ? 'This song folder can be cleaned up. Nothing is removed until you confirm.' : 'What this song folder uses on disk';
  button.setAttribute('aria-label', 'Song folder, ' + size(usage.total) + (offer ? ', can be cleaned up' : ''));
}

export function mount() {
  $('storage-open').addEventListener('click', () => void show());
  let timer;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void refreshButton().catch(() => { $('storage-open').textContent = ''; }), 500);
  };
  // A song without renders leaves the render list empty; its version line still changes when it loads.
  const loaded = new MutationObserver(soon);
  for (const id of ['tag', 'song-version']) loaded.observe($(id), { childList: true });
  soon();
}

async function show() {
  if (!state.songId || shown) return;
  const audio = h('audio', { preload: 'none' });
  const head = h('div', { class: 'st-head' });
  const body = h('div', { class: 'st-body', tabindex: '0', role: 'region', 'aria-label': 'Renders' });
  const foot = h('div', { class: 'st-foot' });
  const content = h('ui-dialog-content', { class: 'paw paw-dialog storage-dialog', hidden: true },
    h('ui-dialog-title', { class: 'dlg-title' }, 'Song folder'), head, body, foot, audio,
    h('ui-dialog-close', { class: 'dlg-x' }, h('button', { type: 'button', class: 'mini', autofocus: true, 'aria-label': 'Close' }, icon('x'))));
  const dialog = h('ui-dialog', null, h('ui-dialog-backdrop', { class: 'paw-backdrop', hidden: true }), content);
  const view = (shown = { songId: state.songId, dialog, head, body, foot, audio, turn: 0, limitOn: null, limit: null, playing: '', message: '', running: false });
  dialog.addEventListener('openchangecomplete', (event) => {
    if (event.target !== dialog || dialog.open) return;
    audio.pause();
    dialog.remove();
    if (shown === view) shown = null;
  });
  for (const type of ['pause', 'ended', 'play']) audio.addEventListener(type, () => markPlaying(view));
  body.append(h('p', { class: 'dlg-note', text: 'Looking through the song folder…' }));
  document.body.append(dialog);
  dialog.open = true;
  await load(view);
}

async function load(view) {
  const turn = ++view.turn;
  try {
    const usage = await usageOf(view.songId);
    view.limitOn ??= Boolean(usage.settings.limit_gb);
    view.limit ??= usage.settings.limit_gb;
    const listed = await ask(view, 'list', view.limitOn && view.limit ? { limit_gb: view.limit } : {});
    view.limit ??= listed.default_limit_gb;
    if (turn !== view.turn) return;
    showSize(usage);
    if (view.limitOn && listed.limit_gb === null) await load(view);
    else draw(view, usage, listed);
  } catch (error) {
    if (turn === view.turn) view.body.replaceChildren(h('p', { class: 'dlg-error', role: 'alert', text: error.message }));
  }
}

function markPlaying(view) {
  for (const button of view.body.querySelectorAll('.st-play')) {
    const on = button.dataset.tag === view.playing && !view.audio.paused;
    button.setAttribute('aria-pressed', String(on));
    button.replaceChildren(icon(on ? 'pause' : 'play'));
  }
}

function play(view, tag) {
  if (view.playing === tag && !view.audio.paused) {
    view.audio.pause();
    return;
  }
  stopAll();
  view.playing = tag;
  view.audio.src = '/api/audio?id=' + enc(view.songId) + '&tag=' + enc(tag) + '&kind=master&name=master';
  view.audio.play().catch((error) => say(view, 'That render could not be played: ' + error.message));
}

function say(view, message) {
  view.message = message;
  const line = view.foot.querySelector('.st-message');
  if (line) line.textContent = message;
}

function made(seconds) {
  const date = new Date(seconds * 1000);
  const today = date.toDateString() === new Date().toDateString();
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return today ? 'today ' + time : date.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + time;
}

function bar(usage) {
  const stays = usage.renders.filter((row) => row.why_complete).reduce((sum, row) => sum + row.bytes, 0);
  const renders = usage.parts.renders || 0;
  const cache = usage.parts['track cache'] || 0;
  const parts = [
    ['stays', 'Stays complete', Math.min(stays, renders)],
    ['older', 'Older renders', Math.max(0, renders - stays)],
    ['cache', 'Track cache', cache],
    ['rest', 'Recordings, history and other', Math.max(0, usage.total - renders - cache)],
  ].filter(([, , bytes]) => bytes >= GB / 100);
  return [
    h('div', { class: 'st-bar', 'aria-hidden': 'true' }, parts.map(([kind, , bytes]) => h('span', { class: kind, style: 'flex-grow:' + bytes }))),
    h('ul', { class: 'st-legend' }, parts.map(([kind, label, bytes]) => h('li', { class: kind, text: label + ' ' + size(bytes) }))),
  ];
}

function keepToggle(view, row) {
  const button = h('button', { type: 'button', class: 'pill', 'data-focus': 'keep-' + row.tag, 'aria-label': 'Keep ' + row.tag }, row.keep ? '★ Kept' : '☆ Keep');
  const toggle = h('ui-toggle', { class: 'st-keep', 'default-pressed': row.keep ? true : null }, button);
  toggle.addEventListener('pressedchange', (event) => {
    void ask(view, event.detail.value ? 'keep' : 'unkeep', { tag: row.tag }).then(() => load(view), (error) => say(view, error.message));
  });
  return toggle;
}

function table(view, usage, listed, packing, dropping) {
  const kept = new Map(listed.kept.map((item) => [item.tag, item.why]));
  const changes = packing.size > 0 || dropping.size > 0;
  const rows = usage.renders.map((row) => {
    const [kind, label] = STATES[dropping.has(row.tag) ? 'recipe' : packing.has(row.tag) ? 'packed' : row.state];
    return h('tr', null,
      h('td', { class: 'st-c-play' }, h('button', { type: 'button', class: 'mini st-play', 'data-tag': row.tag, 'data-focus': 'play-' + row.tag, 'aria-pressed': 'false', 'aria-label': 'Play ' + row.tag, onclick: () => play(view, row.tag) }, icon('play'))),
      h('th', { scope: 'row', class: 'st-c-name', text: row.tag }),
      h('td', { class: 'st-c-made', text: made(row.made) }),
      h('td', { class: 'st-c-size', text: size(row.bytes) }),
      h('td', { class: 'st-c-state' }, h('span', { class: 'st-tag ' + kind, text: label })),
      h('td', { class: 'st-c-keep' }, keepToggle(view, row)),
      h('td', { class: 'st-c-why', text: WHY[row.why_complete] || row.why_complete || kept.get(row.tag) || '' }));
  });
  const column = (text, cls, hidden) => h('th', { scope: 'col', class: cls }, hidden ? h('span', { class: 'vh', text }) : text);
  return h('table', null,
    h('caption', { class: 'vh', text: 'Renders in this song' }),
    h('thead', null, h('tr', null,
      column('Play', 'st-c-play', true), column('Render', 'st-c-name'), column('Made', 'st-c-made'), column('Now', 'st-c-size'),
      column(changes ? 'After cleanup' : 'On disk', 'st-c-state'), column('Keep', 'st-c-keep', true), column('Why', 'st-c-why', true))),
    h('tbody', null, rows));
}

function notes(usage, listed, dropping) {
  const freed = (kinds) => listed.actions.filter((item) => kinds.includes(item.kind)).reduce((sum, item) => sum + item.frees, 0);
  const lines = usage.renders.length ? ['▶ plays the finished song at once.'] : [];
  if (usage.renders.some((row) => row.state === 'packed') || listed.actions.some((item) => item.kind === 'pack')) lines.unshift('Packed: every track file comes back exactly when you open that render, in seconds. A track that did not change is stored once.');
  if (dropping.size || usage.renders.some((row) => row.state === 'recipe')) lines.push('Mix only: the finished song is kept, and the tracks are rendered again when you open it, which takes about as long as a render.');
  if (freed(['cache'])) lines.push('Also removed: ' + size(freed(['cache'])) + ' of old track cache. An older render that used it can no longer play in Live mix; its finished song and Engine master still play.');
  if (freed(['checks'])) lines.push('Also removed: ' + size(freed(['checks'])) + ' of old note checks. To see one again, check the notes again.');
  if (freed(['processed'])) lines.push('Also removed for the limit: ' + size(freed(['processed'])) + ' of audio kept to make exports faster.');
  if (freed(['history'])) lines.push('Also removed: ' + size(freed(['history'])) + ' of what Follow kept to play and compare changes older than its newest 800. The written history stays.');
  if (freed(['unused', 'mixes'])) lines.push('Also removed: ' + size(freed(['unused', 'mixes'])) + ' of leftover copies that are made again when needed.');
  return h('p', { class: 'st-note', text: lines.join(' ') });
}

function everyFile(listed) {
  const items = listed.actions.filter((item) => item.kind !== 'processed').map((item) => h('li', null,
    h('b', { text: (item.tag || ({ cache: 'Old track cache', checks: 'Old note checks', history: 'Old Follow copies' }[item.kind] || 'Leftover copies')) + (item.kind === 'pack' ? ' (packed)' : item.kind === 'drop' ? ' (track files removed)' : ' (removed)') }),
    h('span', { text: item.kind === 'history' ? count(item.count, 'file') + ' under .pawmusic/follow/states and blobs' : item.files.join(', ') })));
  items.push(...listed.limit_drops.map((item) => h('li', null, h('b', { text: item.tag + ' (track files removed for the limit)' }))));
  return items.length ? h('details', { class: 'st-files' }, h('summary', { 'data-focus': 'files', text: 'See every file' }), h('ul', null, items)) : null;
}

function limitRow(view, usage, listed, dropping) {
  const box = h('ui-checkbox', { 'aria-label': 'Keep this song under a limit from now on', 'data-focus': 'limit-on', 'default-checked': view.limitOn ? true : null },
    h('ui-checkbox-indicator', { 'aria-hidden': 'true' }, icon('check')));
  box.addEventListener('checkedchange', (event) => {
    view.limitOn = event.detail.value === true;
    const off = !view.limitOn && usage.settings.limit_gb ? ask(view, 'limit_off') : Promise.resolve();
    void off.then(() => load(view), (error) => say(view, error.message));
  });
  const input = h('input', { 'aria-label': 'Limit in gigabytes', inputmode: 'decimal', 'data-focus': 'limit' });
  const number = h('ui-number-input', { class: 'st-limit', min: 1, max: 100000, step: 1, 'default-value': view.limit },
    h('ui-number-input-group', null, h('ui-number-input-control', null, input)));
  number.addEventListener('valuecommit', (event) => {
    const value = event.detail.value;
    if (value === null || value === undefined || value === view.limit) return;
    view.limit = value;
    if (view.limitOn) void load(view);
  });
  const today = !view.limitOn ? '' : dropping.size
    ? 'At ' + view.limit + ' GB this cleanup also takes the track files of ' + [...dropping].join(', ') + '.'
    : 'At ' + view.limit + ' GB nothing more goes today.';
  return h('div', { class: 'st-limit-row' }, box,
    h('div', null,
      h('div', { class: 'st-limit-name' }, 'Keep this song under ', number, ' GB from now on'),
      h('p', { text: 'When it grows past that, the oldest renders keep only the finished song (“Mix only”). After a pawmusic update their separate tracks may come back slightly different; the finished song stays exactly as it was. If that is not enough, the oldest of Follow’s copies go, never those its newest 800 changes need.' }),
      today ? h('p', { class: 'st-today', text: today }) : null));
}

function draw(view, usage, listed) {
  const focus = document.activeElement?.closest?.('[data-focus]')?.dataset.focus;
  const packing = new Set(listed.actions.filter((item) => item.kind === 'pack').map((item) => item.tag));
  const dropping = new Set(listed.limit_drops.map((item) => item.tag));
  const name = $('song').selectedOptions[0]?.textContent || '';
  view.head.replaceChildren(
    h('div', { class: 'st-summary' },
      h('span', { class: 'st-song', text: name + ' · ' + count(usage.renders.length, 'render') }),
      h('p', { class: 'st-total' }, size(listed.uses),
        listed.frees > 0 ? [h('span', { class: 'st-arrow', 'aria-hidden': 'true', text: '→' }), h('span', { class: 'vh', text: ' after cleanup ' }), h('b', { text: size(Math.max(0, listed.uses - listed.frees)) })] : null)),
    ...bar(usage));
  const renders = usage.renders.length ? table(view, usage, listed, packing, dropping) : h('p', { class: 'dlg-note', text: 'No renders yet.' });
  view.body.replaceChildren(renders, notes(usage, listed, dropping));
  markPlaying(view);

  const steps = [];
  if (packing.size) steps.push('pack ' + count(packing.size, 'render'));
  if (dropping.size) steps.push('remove the track files of ' + count(dropping.size, 'render'));
  if (listed.actions.some((item) => item.kind === 'cache')) steps.push('remove old cache');
  if (listed.actions.some((item) => item.kind === 'checks')) steps.push('remove old note checks');
  if (listed.actions.some((item) => item.kind === 'processed')) steps.push('remove old export audio');
  if (listed.actions.some((item) => item.kind === 'history')) steps.push('remove old Follow copies');
  if (!steps.length && listed.actions.length) steps.push('remove leftover copies');
  const newLimit = view.limitOn && view.limit !== usage.settings.limit_gb;
  const go = h('button', { type: 'button', class: 'pill strong', 'data-focus': 'clean', disabled: view.running || !(steps.length || newLimit), onclick: () => void clean(view, listed) },
    steps.length || !newLimit ? 'Clean up now' : 'Set the limit');
  view.foot.replaceChildren(
    h('div', { class: 'st-go' },
      h('div', null,
        h('b', { text: steps.length ? 'Clean up: ' + steps.join(', ') : 'Nothing to clean up.' }),
        h('p', { text: (listed.frees > 0 ? 'Frees about ' + size(listed.frees) + '. ' : '') + 'Recordings, takes, Undo and saved versions are never part of a cleanup.' }),
        everyFile(listed)),
      h('div', { class: 'dlg-actions' }, h('button', { type: 'button', class: 'pill', onclick: () => { view.dialog.open = false; } }, 'Not now'), go)),
    limitRow(view, usage, listed, dropping),
    h('p', { class: 'st-message', role: 'status', text: view.message }));
  if (focus) view.dialog.querySelector('[data-focus="' + CSS.escape(focus) + '"]')?.focus();
}

async function finished(id) {
  for (;;) {
    const job = (await getJson('/api/jobs')).jobs.find((item) => item.id === id);
    if (!job || job.status !== 'running') return job;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function outcome(job) {
  if (job?.status !== 'done') {
    return job?.error?.code === 'stale_list' ? 'The song changed, so nothing was done. This is the new list.' : job?.error?.message || 'The cleanup did not finish. Nothing is lost.';
  }
  const result = job.result || {};
  return 'Done. Freed ' + size(Math.max(0, result.freed || 0)) + '.'
    + (result.failed?.length ? ' ' + count(result.failed.length, 'item') + ' stayed: ' + result.failed[0].why : '')
    + (result.over_limit ? ' Still over the limit: what is left stays complete.' : '');
}

async function clean(view, listed) {
  view.audio.pause();
  view.running = true;
  view.foot.querySelector('[data-focus="clean"]').disabled = true;
  say(view, 'Tidying… This waits while a song plays or renders.');
  try {
    const { job } = await ask(view, 'clean', { plan: listed.id, ...(view.limitOn ? { limit_gb: view.limit } : {}) });
    say(view, outcome(await finished(job.id)));
  } catch (error) {
    say(view, error.message);
  }
  view.running = false;
  await load(view);
  await refreshButton();
}
