// The follow view: the whole song on one side and a plain account of what the agent did on the other.
// It reads; it never writes (follow-guard.mjs), and the editor stays laid out underneath, so switching
// back finds the song, the place, the playback and the zoom as they were.
import './vendor/ui-sdk/browser/web/segmented-control.js';
import './vendor/ui-sdk/browser/web/slider.js';
import { $, state, enc, h, clear, timing, trackIds, songEnd, setStatus } from '/state.js';
import { getJson } from '/api.js';
import { hooks } from '/hooks.js';
import { flushSave } from '/midi.js';
import { flushEdits, editStopNotice } from '/edits.js';
import { installGuard } from '/follow-guard.mjs';
import { account, nowCard, awayCard, ago, closeup, describe, closeupWindow } from '/follow-story.mjs';
import { setText, sizeOf, slide } from '/frame.js';
import { position, seek, togglePlay, engaged } from '/playback.js';
import { trackMeters } from '/live.js';
import { trackTone } from '/controls.js';
import { readChoice, keepChoice } from '/follow-choice.js';
import { volumeControl, volumeButton } from '/follow-volume.js';
import { drawLane, drawThumb, thumbsDiffer } from '/follow-draw.js';
import { drawCloseup, drawEq, words, waiting } from '/follow-closeup.js';
import { hearing, hear, stopHearing, warm } from '/follow-hear.js';

const POLL_MS = 1000;
const AWAY_MS = 60 * 1000;
const KEEP = 800;
const PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>';
const PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>';

const guard = typeof window !== 'undefined' ? installGuard(window) : { on: false, refused: [] };

// Words the agent chose are quoted, so they cannot be taken for what Studio measured.
const quoted = (item) => (item.said ? '“' + item.title.replace(/^["“](.*)["”]$/, '$1') + '”' : item.title);

const view = { detail: '', on: false, switching: false, songId: '', session: '', seq: 0, events: [], page: null, picture: null, pictures: new Map(), told: null, newest: 0, now: null, awayFrom: null, hiddenAt: 0, seen: 0, selected: '', open: false, timer: 0, polling: false, heard: '', cu: null, canvases: new Map(), fitting: 0 };
let el = null;

const icon = (svg, className = 'ico') => {
  const node = h('span', { class: className, 'aria-hidden': 'true' });
  node.innerHTML = svg;
  return node;
};

function build() {
  const seg = h('ui-segmented-control', { class: 'fv-switch', 'aria-label': 'View', 'default-value': 'edit' },
    h('ui-segmented-control-indicator'),
    ...[['edit', 'Edit'], ['follow', 'Follow']].map(([value, text]) =>
      h('ui-segmented-control-item', { value, 'as-child': true }, h('button', { type: 'button', 'data-view': value, text }))));
  seg.addEventListener('valuechange', (event) => { if (event.detail.value) void setView(event.detail.value); else event.preventDefault(); });

  const play = h('button', { type: 'button', class: 'fv-play', 'aria-label': 'Play', onclick: () => void togglePlay().then(frame) });
  play.innerHTML = PLAY;
  const pos = h('b', { class: 'fv-pos' });
  const sect = h('span', { class: 'fv-sect' });
  const seekbar = h('ui-slider', { class: 'fv-seek', min: 0, max: 1000, step: 1, 'default-value': '0', 'aria-label': 'Position in the song' },
    h('ui-slider-control', null, h('ui-slider-track', null, h('ui-slider-indicator'), h('ui-slider-thumb', { 'aria-label': 'Position in the song' }))));
  seekbar.addEventListener('valuechange', (event) => {
    seek((Number(event.detail.value) / 1000) * duration());
    frame();
  });

  const song = h('b', { class: 'fv-song' });
  const switchSlot = h('div', { class: 'fv-switch-slot' });
  const notice = h('p', { class: 'fv-notice', role: 'status', hidden: true });
  const ruler = h('div', { class: 'fv-ruler', 'aria-hidden': 'true' });
  const rows = h('ul', { class: 'fv-rows', 'aria-label': 'Tracks' });
  const frames = h('div', { class: 'fv-frames', 'aria-hidden': 'true' });
  const head = h('i', { class: 'fv-head', 'aria-hidden': 'true', hidden: true });
  const cuts = h('div', { class: 'fv-cuts' });
  const over = h('div', { class: 'fv-over', 'aria-hidden': 'true' }, cuts, frames, head);
  const stage = h('div', { class: 'fv-stage' }, rows, over);
  const viewing = h('p', { class: 'fv-viewing', role: 'status' });
  const empty = h('p', { class: 'fv-empty', hidden: true });
  const picture = h('section', { class: 'fv-pic fv-glass', 'aria-label': 'The whole song' }, ruler, stage, empty, viewing);
  stage.addEventListener('click', (event) => {
    const lane = rows.querySelector('.fv-lane');
    if (!lane || !duration()) return;
    const box = lane.getBoundingClientRect();
    const x = (event.clientX - box.left) / box.width;
    if (x >= 0 && x <= 1) seek(x * duration());
    frame();
  });

  const nowBox = h('div', { class: 'fv-now fv-glass' });
  const live = h('p', { class: 'fv-vh', role: 'status' });
  const log = h('ol', { class: 'fv-log', 'aria-label': 'Earlier changes, newest first' });
  const more = h('button', { type: 'button', class: 'fv-btn fv-more', hidden: true, onclick: () => { view.open = !view.open; view.logKey = ''; renderLog(); } });
  const story = h('section', { class: 'fv-story', 'aria-label': 'What happened' }, nowBox, live, log, more);

  const transport = h('div', { class: 'fv-transport fv-glass', role: 'group', 'aria-label': 'Playback' }, play, h('span', { class: 'fv-where' }, pos, sect), seekbar, volumeControl('fv-volume'));
  const root = h('div', { id: 'follow', class: 'fv', hidden: true },
    h('header', { class: 'fv-hd' }, h('div', { class: 'fv-brand' }, h('span', { class: 'fv-kicker', text: 'pawmusic Studio' }), song), transport, switchSlot),
    notice,
    h('main', { class: 'fv-body' }, picture, story));
  document.body.append(root);

  // The editor's transport is full, so its volume stands by the switch.
  const home = document.querySelector('.fv-switch-home');
  home.append(volumeButton(), h('span', { class: 'fv-switch-seat' }, seg));
  el = { root, seg, home: home.lastChild, switchSlot, song, play, pos, sect, seekbar, notice, ruler, rows, stage, over, cuts, frames, head, viewing, empty, nowBox, live, log, more };

  log.addEventListener('click', onStoryClick);
  nowBox.addEventListener('click', onStoryClick);
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => { if (view.on) draw(); }).observe(stage);
  // The account loses room when the card above it grows, as when its picture is drawn: fit the cards again.
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => { if (view.on) fitSoon(); }).observe(log);
  if (typeof MutationObserver === 'function') new MutationObserver(() => { if (view.on) { view.logKey = view.nowKey = ''; draw(); renderStory(); } }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

const duration = () => state.audition?.length / 48000 || (state.render ? songEnd() : 0);

const sections = () => (Array.isArray(state.song?.song?.sections) ? state.song.song.sections : []).map((item) => ({ name: String(item.name || ''), from: Number(item.start_bar) || 0, to: Number(item.end_bar) || 0 })).filter((item) => item.to > item.from).sort((a, b) => a.from - b.from);

async function setView(next) {
  const follow = next === 'follow';
  if (follow === view.on || view.switching) return;
  view.switching = true;
  try {
    if (follow) {
      // Writes the editor still owes go out before the view stops all writing.
      if (!(await flushSave()) || !(await flushEdits())) {
        const notice = editStopNotice('switch to Follow', state.songId);
        setStatus(notice.message, notice.failed);
        el.seg.value = 'edit';
        return;
      }
    } else stopHearing();
    view.on = follow;
    guard.on = follow;
    keepChoice('pawmusic_view', next);
    const focused = el.seg.contains(document.activeElement);
    (follow ? el.switchSlot : el.home).append(el.seg);
    el.root.hidden = !follow;
    document.documentElement.classList.toggle('follow-on', follow);
    const editor = document.querySelector('.app');
    if (editor) editor.inert = follow;
    el.seg.value = next;
    if (focused) el.seg.querySelector('[data-view="' + next + '"]')?.focus();
    clearTimeout(view.timer);
    if (follow) {
      draw();
      renderStory();
      void poll();
    } else {
      hooks.renderAll?.();
      hooks.openPendingReview?.();
    }
  } finally {
    view.switching = false;
  }
}

function reset() {
  view.seq = 0;
  view.events = [];
  view.page = null;
  view.heard = '';
  view.picture = null;
  view.pictures.clear();
  view.told = null;
  view.selected = '';
  view.detail = '';
  view.newest = 0;
  view.logKey = view.nowKey = view.laneKey = '';
  const seen = Number(readChoice('pawmusic_seen_' + enc(state.songId)));
  view.seen = Number.isFinite(seen) ? seen : 0;
  view.awayFrom = view.seen || null;
}

async function poll() {
  clearTimeout(view.timer);
  if (!view.on || view.polling) return;
  view.polling = true;
  let more = false;
  try {
    const id = state.songId;
    if (id !== view.songId) {
      stopHearing(false);
      view.songId = id;
      view.session = '';
      reset();
    }
    if (id && document.visibilityState === 'visible') {
      const page = await getJson('/api/follow?id=' + enc(id) + '&since=' + view.seq);
      if (id === state.songId && view.on) {
        if (view.session && page.session !== view.session) {
          // Studio started again: its history is read from the start.
          stopHearing();
          reset();
          view.session = page.session;
          more = true;
        } else {
          view.session = page.session;
          view.seq = Math.max(view.seq, page.events.length ? page.seq : view.seq);
          view.events = view.events.concat(page.events).slice(-KEEP);
          view.page = page;
          more = Boolean(page.more);
          await readPicture(id, page.state);
          // The account is only put together again when something in it moved.
          const moved = JSON.stringify([view.seq, page.question?.id, page.say?.at, page.doing.map((event) => event.txn)]);
          if (moved !== view.heard || !view.told) {
            view.heard = moved;
            tell();
          }
        }
      }
      el.notice.hidden = true;
    }
  } catch (error) {
    if (error.code !== 'follow_view') {
      el.notice.textContent = 'Studio is not answering. What you see may be old.';
      el.notice.hidden = false;
    }
  } finally {
    view.polling = false;
    if (view.on) view.timer = setTimeout(poll, more ? 0 : POLL_MS);
  }
}

async function pictureOf(songId, stateId) {
  if (!stateId) return null;
  const key = songId + ':' + stateId;
  if (!view.pictures.has(key)) {
    const reading = getJson('/api/follow/state?id=' + enc(songId) + '&state=' + enc(stateId)).catch(() => null);
    view.pictures.set(key, reading);
    if (view.pictures.size > 60) view.pictures.delete(view.pictures.keys().next().value);
  }
  return view.pictures.get(key);
}

async function readPicture(songId, stateId) {
  if (!stateId || view.picture?.id === stateId) return;
  const picture = await pictureOf(songId, stateId);
  if (picture && songId === state.songId) {
    view.picture = picture;
    draw();
  }
}

function tell() {
  const t = timing(state.song?.song || {});
  const beatsPerBar = Math.round(t.bar / t.beat) || 4;
  const ids = trackIds();
  const faders = Object.fromEntries(ids.map((id) => [id, state.song.song.tracks[id]?.gain_db ?? 0]));
  const laned = ids.filter((id) => {
    const lane = state.song.song.tracks[id]?.automation?.gain_db;
    return (lane?.points || lane)?.length > 0;
  });
  view.told = account(view.events, { trackIds: ids, beatsPerBar, faders, laned });
  // A new change takes the marking back from the card the person had picked.
  const newest = view.told.entries[0]?.lastSeq || 0;
  if (newest > view.newest && !hearing()) view.selected = '';
  view.newest = newest;
  renderStory();
}

// What the person has looked at, so coming back can say what is new since.
function remember() {
  const last = view.told?.entries[0]?.lastSeq || 0;
  if (last > view.seen && document.visibilityState === 'visible') {
    view.seen = last;
    keepChoice('pawmusic_seen_' + enc(state.songId), String(last));
  }
}

function focus() {
  const entry = view.selected && view.told?.entries.find((item) => item.key === view.selected);
  if (entry) return { tracks: entry.tracks, bars: entry.bars, why: 'Showing: ' + quoted(entry) };
  const card = view.now;
  if (!card) return { tracks: [], bars: null, why: '' };
  return { tracks: card.tracks, bars: card.bars, why: card.kind === 'away' ? 'Everything that changed while you were away' : '' };
}

function renderStory() {
  if (!view.on) return;
  const told = view.told;
  let card = told && view.page ? nowCard(view.page, told, { trackIds: trackIds() }) : { kind: 'rest', pill: 'Watching', title: 'Reading what happened', sub: '', tracks: [], bars: null, choices: null, entry: null };
  if (told && view.awayFrom !== null) {
    const away = awayCard(told, view.awayFrom);
    // Something new under way, or a question, matters more than the summary.
    if (away && !['work', 'ask'].includes(card.kind)) card = away;
    if (!away || ['work', 'ask'].includes(card.kind)) view.awayFrom = null;
  }
  view.now = card;
  warm(card.entry || told?.entries.find((entry) => entry.before && entry.after));
  renderNow(card);
  renderLog();
  applyFocus();
  remember();
}

function hearButton(entry, side, label, extra = '') {
  const current = hearing();
  const mine = current?.key === entry.key && current.side === side && current.status !== 'failed';
  const title = mine && current.status === 'preparing' ? 'Preparing…' : mine ? 'Back to now' : label;
  const button = h('button', { type: 'button', class: 'fv-btn fv-hear ' + extra, 'data-hear': side, 'data-key': entry.key, 'aria-pressed': String(Boolean(mine)) }, icon(PLAY), title);
  return button;
}

function auditionNote(entry) {
  const current = hearing();
  const mine = current?.key === entry.key;
  let text = "Live · without the export's final loudness";
  if (mine && current.status === 'failed') text = current.exact ? 'Finished mix unavailable' : 'Live comparison unavailable';
  else if (mine && current.exact && current.status === 'playing') text = 'Finished mix · ' + current.side;
  const note = h('div', { class: 'fv-audition' }, h('span', { text }));
  if (mine && (!current.exact || current.status === 'failed')) {
    const label = 'Hear the finished export';
    note.append(h('button', {
      type: 'button', class: 'fv-btn', 'data-exact': current.side, 'data-key': entry.key,
      text: label, 'aria-label': label + ' ' + current.side + ' this change',
    }));
  }
  return note;
}

function renderNow(card) {
  const current = hearing();
  const key = JSON.stringify([card.kind, card.pill, card.title, card.said, card.fact, card.sub, card.choices, view.detail, card.entry?.key, card.entry?.before, card.entry?.after, card.left?.before, current?.key, current?.side, current?.status, current?.message]);
  if (key === view.nowKey) return;
  view.nowKey = key;
  const focused = el.nowBox.contains(document.activeElement) ? document.activeElement : null;
  const held = focused?.getAttribute('data-hear') ? '[data-hear="' + focused.getAttribute('data-hear') + '"]' : focused?.hasAttribute('data-detail') ? '[data-detail]' : null;
  clear(el.nowBox);
  const tone = { ask: 'ask', done: 'done', work: 'work', rest: 'rest', away: 'done' }[card.kind];
  const top = h('div', { class: 'fv-top' }, h('span', { class: 'fv-pill ' + tone }, h('i', { 'aria-hidden': 'true' }), card.pill));
  if (card.kind === 'done' && card.entry?.before) {
    top.append(hearButton(card.entry, 'before', 'Hear before'));
    if (card.entry.after) top.append(hearButton(card.entry, 'after', 'Hear after'));
  }
  if (card.left) top.append(hearButton(card.left, 'before', 'Hear it as you left it'));
  if (card.kind === 'done' && card.entry?.values.length) {
    const open = view.detail === card.entry.key;
    top.append(h('button', { type: 'button', class: 'fv-btn fv-detail', 'data-detail': '', 'data-key': card.entry.key, 'aria-expanded': String(open), text: 'Details' }));
  }
  const title = quoted(card);
  el.nowBox.append(top, h('h2', { class: title.length > 38 ? 'long' : '', text: title }));
  if (card.fact) el.nowBox.append(h('p', { class: 'fv-fact', text: card.fact }));
  if (card.sub) el.nowBox.append(h('p', { text: card.sub }));
  if (card.choices) el.nowBox.append(h('ol', { class: 'fv-choices', 'aria-label': 'The answers your agent offers' }, ...card.choices.map((choice, index) => h('li', null, h('b', { 'aria-hidden': 'true', text: String(index + 1) }), choice))));
  view.cu = null;
  if (card.kind === 'done' && card.entry) el.nowBox.append(look(card.entry));
  if (card.left || (card.kind === 'done' && card.entry?.before)) el.nowBox.append(auditionNote(card.left || card.entry));
  if (current?.message && (card.entry?.key === current.key || current.key === 'away')) el.nowBox.append(h('p', { class: 'fv-wait', text: current.message }));
  if (held) el.nowBox.querySelector(held)?.focus();
  // Only the headline is read out, once per change.
  setText(el.live, card.pill + ': ' + title + (card.fact ? '. ' + card.fact : ''));
}

// What the card at the top shows of its change: the values, and a close-up where the kept states can draw one,
// else the two small pictures.
function look(entry) {
  const box = h('div', { class: 'fv-look' });
  if (entry.values.length && view.detail === entry.key) box.append(values(entry));
  if (!entry.before || !entry.after) return box;
  const songId = state.songId;
  void Promise.all([pictureOf(songId, entry.before), pictureOf(songId, entry.after)]).then(([before, after]) => {
    if (!before || !after || !box.isConnected) return;
    const spec = closeup(entry, before, after);
    const thumbs = () => {
      const made = pair(entry, 'big');
      if (made) box.append(made);
    };
    if (!spec) return thumbs();
    if (spec.kind === 'words') return box.append(words(spec));
    const canvas = h('canvas', { role: 'img', 'aria-label': describe(spec, entry) });
    const marker = h('i', { class: 'fv-cu-head', 'aria-hidden': 'true', hidden: true });
    const figure = h('div', { class: 'fv-cu fv-cu-' + spec.kind }, canvas, marker);
    if (spec.kind === 'levels') figure.style.setProperty('--rows', spec.ids.length);
    box.append(figure);
    if (spec.kind === 'duck') box.append(h('p', { class: 'fv-cap', text: spec.target + ' dips by up to ' + spec.depth + ' dB each time ' + spec.source + ' plays.' }));
    view.cu = { canvas, marker, spec, entry, before, after, shown: null, plot: null, slot: null };
    if (spec.kind === 'eq') {
      void drawEq(canvas, spec).then((drawnIt) => { if (!drawnIt && figure.isConnected) { figure.remove(); thumbs(); } });
      return undefined;
    }
    paintCloseup();
    const mine = view.cu;
    void waiting(spec.tracks).then(() => { if (view.cu === mine) paintCloseup(); });
    return undefined;
  });
  return box;
}

function paintCloseup() {
  const cu = view.cu;
  if (!view.on || !cu?.canvas.isConnected || cu.spec.kind === 'eq' || !state.song) return;
  const seconds = duration() || state.song.song.bars * timing(state.song.song).bar;
  cu.shown = closeupWindow(cu.spec, cu.entry, cu.before, cu.after, timing(state.song.song), seconds, position());
  cu.slot = Math.floor(position() / cu.shown.length);
  cu.plot = drawCloseup(cu.canvas, cu.spec, { before: cu.before, after: cu.after, window: cu.shown, seconds });
}

function markCloseup(seconds) {
  const cu = view.cu;
  if (!cu?.plot || !cu.shown) return;
  // The two bars shown follow the playhead, and are drawn again only when it enters other ones.
  if (cu.shown.follows && Math.floor(seconds / cu.shown.length) !== cu.slot) paintCloseup();
  // A card with no room has nothing to mark.
  if (!cu.plot) return;
  const { from, length } = cu.shown;
  const inside = seconds >= from && seconds < from + length;
  cu.marker.hidden = !inside;
  if (inside) slide(cu.marker, cu.plot.left + (cu.plot.width * (seconds - from)) / length);
}

const values = (entry) => h('ul', { class: 'fv-values' }, ...entry.values.map((line) => h('li', { text: line })), entry.more ? h('li', { text: 'and ' + entry.more + ' more' }) : null);

// A picture already drawn moves to its new card with what is on it; drawing every card again on every change cost
// more than a tenth of a second, which playback can hear.
function keptCanvas(key) {
  let canvas = view.canvases.get(key);
  if (!canvas) {
    canvas = h('canvas', { 'aria-hidden': 'true' });
    view.canvases.set(key, canvas);
    if (view.canvases.size > 60) view.canvases.delete(view.canvases.keys().next().value);
  }
  return canvas;
}

// Several cards get their pictures at once; the account is measured once for all of them.
function fitSoon() {
  if (view.fitting) return;
  view.fitting = requestAnimationFrame(() => {
    view.fitting = 0;
    fit();
  });
}

// The before and after pictures of a change, only when the two really look different.
function pair(entry, size) {
  if (!entry.before || !entry.after || !entry.tracks.length) return null;
  const box = h('div', { class: 'fv-ba ' + size, hidden: true });
  const songId = state.songId;
  void Promise.all([pictureOf(songId, entry.before), pictureOf(songId, entry.after)]).then(([before, after]) => {
    if (!before || !after || !thumbsDiffer(before, after, entry, state)) return;
    const current = hearing();
    for (const [side, picture, label] of [['before', before, 'Before'], ['after', after, entry.taken ? 'What I tried' : 'After']]) {
      const canvas = keptCanvas([songId, entry.key, entry.before, entry.after, size, side].join('|'));
      const mine = current?.key === entry.key && current.side === side && current.status !== 'failed';
      const button = h('button', { type: 'button', class: 'fv-thumb', 'data-hear': side, 'data-key': entry.key, 'aria-pressed': String(Boolean(mine)), 'aria-label': 'Hear it ' + label.toLowerCase() + ': ' + quoted(entry) }, canvas, h('span', null, icon(PLAY), mine && current.status === 'preparing' ? 'Preparing…' : label));
      box.append(button);
    }
    box.hidden = false;
    let index = 0;
    for (const canvas of box.querySelectorAll('canvas')) {
      const picture = index++ ? after : before;
      canvas.redraw = () => drawThumb(canvas, picture, entry, state);
      canvas.redraw();
    }
    if (size === 'small') fitSoon();
  });
  return box;
}

function renderLog() {
  if (!view.told) return;
  const shownNow = view.now?.kind === 'done' ? view.now.entry?.key : '';
  const items = view.told.entries.filter((entry) => entry.key !== shownNow);
  const current = hearing();
  const clock = Date.now();
  const key = JSON.stringify([items.map((entry) => [entry.key, entry.lastSeq, entry.taken]), view.selected, view.open, current?.key, current?.side, current?.status, current?.message, el.log.clientWidth]);
  if (key === view.logKey) {
    // Only the times move on by themselves.
    for (const time of el.log.querySelectorAll('time')) setText(time, ago(time.getAttribute('datetime'), clock));
    return;
  }
  view.logKey = key;
  const active = el.log.contains(document.activeElement) ? document.activeElement : null;
  const held = active ? '[data-key="' + CSS.escape(active.getAttribute('data-key') || '') + '"]' + (active.dataset.hear ? '[data-hear="' + active.dataset.hear + '"]' : '[data-sel]') : null;
  const top = el.log.scrollTop;
  clear(el.log);
  el.log.classList.toggle('open', view.open);
  for (const entry of items.slice(0, view.open ? 120 : 8)) {
    const sel = view.selected === entry.key;
    const article = h('article', { class: 'fv-entry' + (sel ? ' sel' : '') + (entry.taken ? ' taken' : '') },
      h('button', { type: 'button', class: 'fv-entry-h', 'data-sel': '', 'data-key': entry.key, 'aria-pressed': String(sel), 'aria-expanded': entry.values.length ? String(sel) : null }, h('b', { text: quoted(entry) }), h('time', { datetime: entry.at, text: ago(entry.at, clock) })),
      entry.said ? h('p', { class: 'fv-fact', text: entry.fact }) : null,
      entry.taken ? h('p', { text: 'Taken back later.' }) : entry.why ? h('p', { text: entry.why }) : null);
    // The numbers and control names are the details: they show once the card is opened.
    if (sel && entry.values.length) article.append(values(entry));
    const thumbs = pair(entry, 'small');
    if (thumbs) article.append(thumbs);
    if (entry.before && entry.after) {
      const plain = h('div', { class: 'fv-plain' }, hearButton(entry, 'before', 'Before'), hearButton(entry, 'after', entry.taken ? 'What I tried' : 'After'));
      article.append(plain);
      if (sel || current?.key === entry.key) article.append(auditionNote(entry));
    }
    if (current?.message && current.key === entry.key) article.append(h('p', { class: 'fv-wait', text: current.message }));
    el.log.append(h('li', null, article));
  }
  if (held) el.log.querySelector(held)?.focus();
  el.log.scrollTop = top;
  fitSoon();
}

// A card is never left cut off: only the ones that fit are shown until more are asked for.
function fit() {
  const items = [...el.log.children];
  for (const item of items) {
    item.hidden = false;
    item.classList.remove('tight');
  }
  for (const canvas of el.log.querySelectorAll('canvas')) canvas.style.height = '';
  const total = view.told ? view.told.entries.length - (view.now?.kind === 'done' ? 1 : 0) : 0;
  if (view.open) {
    el.more.hidden = false;
    setText(el.more, 'Show less');
    return;
  }
  el.more.hidden = false;
  const limit = el.log.getBoundingClientRect().bottom + 1;
  const selected = hearing()?.key;
  if (selected) {
    const button = '[data-key="' + CSS.escape(selected) + '"]';
    const item = el.log.querySelector(button)?.closest('li');
    if (item && item.getBoundingClientRect().bottom > limit) {
      view.open = true;
      renderLog();
      el.log.querySelector(button)?.closest('li')?.scrollIntoView({ block: 'nearest' });
      return;
    }
  }
  if (items[0] && items[0].getBoundingClientRect().bottom > limit) items[0].classList.add('tight');
  const over = items.filter((item, index) => index && item.getBoundingClientRect().bottom > limit);
  for (const item of over) item.hidden = true;
  const left = total - (items.length - over.length);
  el.more.hidden = left <= 0;
  if (left > 0) setText(el.more, left + ' earlier');
  fill();
}

// Room left under a short account goes to its pictures.
function fill() {
  const canvases = [...el.log.querySelectorAll('li:not([hidden]) .fv-ba:not([hidden]) canvas')];
  const last = [...el.log.children].filter((item) => !item.hidden).at(-1);
  if (!canvases.length || !last) return;
  const spare = el.log.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom;
  const each = Math.floor(spare / (canvases.length / 2));
  if (each >= 6) {
    const tall = Math.min(104, canvases[0].clientHeight + each) + 'px';
    for (const canvas of canvases) canvas.style.height = tall;
  }
  // Only a picture whose size moved is drawn again.
  for (const canvas of canvases) canvas.redraw?.();
}

function onStoryClick(event) {
  const detail = event.target.closest('[data-detail]');
  if (detail) {
    view.detail = view.detail === detail.dataset.key ? '' : detail.dataset.key;
    view.nowKey = '';
    renderStory();
    return;
  }
  const button = event.target.closest('[data-hear], [data-exact]');
  if (button) {
    const key = button.dataset.key;
    const entry = key === 'away' ? view.now?.left : view.told?.entries.find((item) => item.key === key);
    if (!entry) return;
    if (key !== 'away') view.selected = entry.key;
    void hear(entry, button.dataset.hear || button.dataset.exact, () => { view.nowKey = view.logKey = ''; renderStory(); }, Boolean(button.dataset.exact));
    return;
  }
  const select = event.target.closest('[data-sel]');
  if (select) {
    view.selected = view.selected === select.dataset.key ? '' : select.dataset.key;
    view.logKey = '';
    renderLog();
    applyFocus();
  }
}

function row(id) {
  const meter = h('span', { class: 'fv-meter', 'aria-hidden': 'true' }, h('i'));
  const name = h('span', { class: 'fv-name', title: id, text: id });
  const lane = h('span', { class: 'fv-lane' }, h('canvas', { 'aria-hidden': 'true' }));
  return h('li', { class: 'fv-row', 'data-id': id, 'data-tone': trackTone(id) }, meter, name, lane);
}

function draw() {
  if (!view.on) return;
  const song = state.song?.song;
  setText(el.song, song ? String(song.name || state.songId) : '');
  const ids = song ? trackIds() : [];
  el.empty.hidden = Boolean(song && ids.length && (state.render || view.picture));
  setText(el.empty, !song ? 'No song is loaded yet. Switch to Edit to set one up.' : !ids.length ? 'This song has no tracks yet.' : !state.render ? 'No mix yet. You can still compare saved changes.' : '');
  const names = ids.join('\n');
  if (el.rows.dataset.ids !== names) {
    el.rows.dataset.ids = names;
    clear(el.rows);
    el.rows.append(...ids.map(row));
    view.laneKey = '';
  }
  const seconds = duration() || (song ? song.bars * timing(song).bar : 0);
  clear(el.ruler);
  clear(el.cuts);
  if (song && seconds) {
    const bar = timing(song).bar;
    for (const section of sections()) {
      el.ruler.append(h('span', { style: 'left:' + ((section.from * bar) / seconds) * 100 + '%;width:' + (((section.to - section.from) * bar) / seconds) * 100 + '%', title: section.name, text: section.name }));
      // A faint line through the lanes where a section starts.
      if (section.from > 0) el.cuts.append(h('i', { style: 'left:' + ((section.from * bar) / seconds) * 100 + '%' }));
    }
    if (!el.ruler.firstChild) {
      const bars = Math.ceil(seconds / bar - 0.01);
      const step = bars > 64 ? 16 : bars > 24 ? 8 : 4;
      for (let from = 0; from < bars; from += step) el.ruler.append(h('span', { style: 'left:' + ((from * bar) / seconds) * 100 + '%;width:' + ((Math.min(step, bars - from) * bar) / seconds) * 100 + '%', text: 'Bar ' + (from + 1) }));
    }
  }
  for (const item of el.rows.children) {
    const id = item.dataset.id;
    const track = song?.tracks?.[id];
    drawLane(item.querySelector('canvas'), { id, peaks: state.peaks.get('track:' + id), track: view.picture?.tracks[id] || track, song, seconds });
    item.classList.toggle('muted', Boolean(track?.mute));
  }
  applyFocus();
  paintCloseup();
  frame();
}

function applyFocus() {
  if (!view.on || !state.song) return;
  const { tracks, bars, why } = focus();
  const hit = new Set(tracks);
  for (const item of el.rows.children) {
    const on = hit.has(item.dataset.id);
    item.classList.toggle('on', on);
    item.classList.toggle('dim', hit.size > 0 && !on);
    const name = item.querySelector('.fv-name');
    if (on) name.setAttribute('aria-label', item.dataset.id + ', marked');
    else name.removeAttribute('aria-label');
  }
  const heard = hearing();
  setText(el.viewing, state.playing && heard?.status === 'playing' && heard.side === 'before' ? 'Playing how it was before. The song itself has not changed.' : why);
  const seconds = duration();
  const stage = el.stage.getBoundingClientRect();
  const groups = [];
  for (const item of el.rows.children) {
    if (!hit.has(item.dataset.id)) continue;
    const box = item.getBoundingClientRect();
    const last = groups.at(-1);
    if (last && box.top - stage.top - last.bottom < 8) last.bottom = box.bottom - stage.top;
    else groups.push({ top: box.top - stage.top, bottom: box.bottom - stage.top });
  }
  const bar = timing(state.song.song).bar;
  const from = bars && seconds ? Math.min(100, (((bars[0] - 1) * bar) / seconds) * 100) : 0;
  const to = bars && seconds ? Math.min(100, ((bars[1] * bar) / seconds) * 100) : 100;
  const frames = groups.map((group) => ({ left: from + '%', width: to - from + '%', top: group.top - 1 + 'px', height: group.bottom - group.top + 2 + 'px' }));
  const key = JSON.stringify(frames);
  if (key === el.frames.dataset.key) return;
  el.frames.dataset.key = key;
  clear(el.frames);
  for (const style of frames) {
    const node = h('i', { class: 'fv-frame' });
    Object.assign(node.style, style);
    el.frames.append(node);
  }
}

// Runs from the shared playback loop while the song plays, and once after a seek or a pause: only the
// playhead, the meters and the clock move.
let shown = -1;
let playing = null;
function frame() {
  if (!view.on) return;
  const song = state.song?.song;
  const seconds = position();
  const total = duration();
  const now = engaged();
  if (now !== playing) {
    playing = now;
    el.play.innerHTML = now ? PAUSE : PLAY;
    el.play.setAttribute('aria-label', now ? 'Pause' : 'Play');
  }
  if (song) {
    const t = timing(song);
    const bar = Math.floor(seconds / t.bar + 1e-6) + 1;
    setText(el.pos, 'Bar ' + bar);
    setText(el.sect, sections().find((item) => bar - 1 >= item.from && bar - 1 < item.to)?.name || '');
  }
  const lane = el.rows.querySelector('.fv-lane');
  el.head.hidden = !(total && lane);
  if (total && lane) slide(el.head, sizeOf(el.over, frame).width * Math.min(1, seconds / total));
  markCloseup(seconds);
  const step = total ? Math.round((seconds / total) * 1000) : 0;
  if (Math.abs(step - shown) >= (state.playing ? 3 : 1) && !el.seekbar.matches(':focus-within')) {
    shown = step;
    el.seekbar.value = step;
  }
  for (const item of el.rows.children) {
    const bar = item.firstChild.firstChild;
    const db = state.playing && state.mode === 'live' ? trackMeters.get(item.dataset.id).rms_db : -120;
    const level = Math.round(Math.max(0, Math.min(1, (db + 48) / 42)) * 40) / 40;
    if (bar.dataset.level !== String(level)) {
      bar.dataset.level = String(level);
      bar.style.transform = 'scaleY(' + level + ')';
    }
  }
}

export function mountFollow() {
  if (el) return;
  build();
  hooks.endHearing = () => {
    if (!view.on) return;
    stopHearing(false);
    if (view.now) renderNow(view.now);
    renderLog();
    applyFocus();
  };
  hooks.renderFollow = () => {
    if (!view.on) return;
    if (state.songId !== view.songId) void poll();
    draw();
    if (view.told) tell();
  };
  hooks.following = () => view.on;
  // Says whether this view is up, so the editor's own playhead can rest.
  hooks.followPosition = () => {
    if (view.on) frame();
    return view.on;
  };
  // The editor's shortcuts must not reach it from here.
  window.addEventListener('keydown', (event) => {
    if (!view.on) return;
    const key = event.key.toLowerCase();
    if (((event.ctrlKey || event.metaKey) && (key === 'z' || key === 'y' || key === 's')) || key === 'delete' || key === 'backspace') {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    if (event.code === 'Space' && (event.target === document.body || event.target === document.documentElement)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void togglePlay().then(frame);
    }
  }, true);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      view.hiddenAt = Date.now();
      return;
    }
    if (view.on && view.hiddenAt && Date.now() - view.hiddenAt >= AWAY_MS) {
      view.awayFrom = view.seen;
      view.selected = '';
      view.nowKey = '';
    }
    if (view.on) void poll();
  });
  // Ages in the account go on counting while nothing happens.
  setInterval(() => { if (view.on && document.visibilityState === 'visible') renderStory(); }, 5000);
  if (readChoice('pawmusic_view') === 'follow') return setView('follow');
}

export const followRefused = () => guard.refused;
