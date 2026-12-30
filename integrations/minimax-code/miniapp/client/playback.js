import { $, audio, state, h, clear, timing, clamp, setStatus, masterUrl, loopBounds, fileStart, fileEnd, songEnd, AI_COMPARE, renderKey, playStarting } from '/state.js';
import { live, meterData } from '/live.js';
import { everyFrame, sizeOf, setText, setAttr, slide } from '/frame.js';
import { roll } from '/midi.js';
import { hooks } from '/hooks.js';
import { differs, fileGainDb, held, older, onHeard, peakDb } from '/heard.js';
import { HEADROOM_DB } from '/live-limiter.js';

let stopTicking = null;

// The page knows when the song plays, and when content has scrolled under the top bar.
const page = () => globalThis.document?.documentElement?.classList;
const setPlaying = (on) => { page()?.toggle('playing', on); };
globalThis.addEventListener?.('scroll', () => { page()?.toggle('under', globalThis.scrollY > 2); }, { passive: true });

export let mediaSource = null;

export let pendingMasterSeek = null;

// Every start is numbered. Pause, Stop and a newer start make an unfinished
// start stale, and a seek moves where it begins, so the last command wins.
let startSeq = 0;
let starting = false;
let startAt = 0;

export function engaged() {
  return state.playing || starting;
}

// For a restart outside playFrom: false once Pause, Stop or a newer start follows.
export function startCheck() {
  const seq = startSeq;
  return () => seq === startSeq;
}

// What is sounding while the song plays: the live graph, or the render file.
let via = 'file';
const FADE_S = 0.01;

// Engine master plays the live graph while the song is no longer the one the newest render holds. A render
// asked for by name, an older one, one to compare with or one that follows a change, is played as it is, and
// so is the render of a song with something Live cannot play.
const standsIn = () => state.mode === 'master' && !state.compareOn && !state.hearUrl && !older() && state.liveOk && ((differs() && !held().length) || !live.throughMaster());
const wanted = () => (state.mode === 'live' || standsIn() ? 'graph' : 'file');
const graphPlays = () => !state.audition && (state.playing ? via : wanted()) === 'graph';

// The Live mix plays 6 dB down. Where neither the core nor the output stage's master runs the master fader,
// it is applied with that.
const faderInStage = () => Boolean(live.faderInChain || live.ceilingLatency);
const faderApplied = () => Boolean(live.core?.whole) || faderInStage();
// Behind a maximizer or the song's ceiling the Live mix is turned down as the render was, or it would stand
// above the export.
const liveDb = () => (live.core?.whole ? null : HEADROOM_DB + (faderInStage() ? peakDb() : Number(state.song?.song?.master?.gain_db) || 0));
const level = () => live.setLevel(state.mode === 'live' ? liveDb() : fileGainDb(faderApplied()));

// The render file's way out is direct, except while it fades out under the live graph.
let fader = null;

function direct() {
  live.fade(1, 1);
  if (!fader) return;
  mediaSource.disconnect();
  mediaSource.connect(live.out);
  fader.disconnect();
  fader = null;
}

// A place in the song as a place in the render's file; one the file does not hold plays from its start.
const inFile = (seconds) => (seconds >= fileStart() && seconds < fileEnd() ? seconds - fileStart() : 0);

export function position() {
  if (state.audition) return state.audition.time();
  if (graphPlays()) return live.time();
  if (audio.readyState >= 1) return fileStart() + (audio.currentTime || 0);
  return pendingMasterSeek !== null ? pendingMasterSeek : 0;
}

export function positionText(seconds) {
  if (!state.song) return 'Bar 1.1 · 0.0 s';
  const t = timing(state.song.song);
  const bar = Math.floor(seconds / t.bar) + 1;
  const beat = Math.floor((seconds % t.bar) / t.beat) + 1;
  return 'Bar ' + bar + '.' + beat + ' · ' + seconds.toFixed(1) + ' s';
}

export function updateMeter() {
  const node = $('meter');
  if (!state.playing || !live.analyser || !meterData) {
    node.style.transform = 'scaleX(0)';
    setAttr(node.parentElement, 'aria-label', 'Output level');
    return;
  }
  live.analyser.getFloatTimeDomainData(meterData);
  let sum = 0;
  for (let i = 0; i < meterData.length; i += 1) sum += meterData[i] * meterData[i];
  const db = 20 * Math.log10(Math.max(Math.sqrt(sum / meterData.length), 1e-6));
  setAttr(node.parentElement, 'aria-label', 'Output level ' + Math.round(db) + ' decibels');
  node.style.transform = 'scaleX(' + clamp((db + 48) / 48, 0, 1).toFixed(3) + ')';
  const colour = db > -1 ? 'var(--mcode-danger)' : db > -9 ? 'var(--mcode-warning)' : 'var(--mcode-meter-ok)';
  if (node.style.background !== colour) node.style.background = colour;
}

export function updatePosition() {
  // Under the follow view the editor is not on screen, so only that view's own playhead moves.
  if (hooks.followPosition?.()) return;
  const seconds = position();
  setText($('position'), positionText(seconds));
  const duration = songEnd();
  const show = duration > 0 && (state.playing || seconds > 0);
  for (const lane of $('timeline').querySelectorAll('.lane')) {
    const head = lane.querySelector('.playhead');
    if (head.hidden === show) head.hidden = !show;
    const body = head.parentElement;
    if (show && body) slide(head, sizeOf(body, updatePosition).width * Math.min(1, seconds / duration));
  }
  roll.setPlayhead(state.playing ? seconds : null);
  updateMeter();
}

function tick() {
  if (!state.playing) return;
  updatePosition();
  // Where the file stands is read while it plays, so that a switch to the graph has it at once.
  if (via === 'file' && !state.audition && live.ctx && !audio.paused && !audio.seeking) live.read(audio);
  if (state.audition) {
    if (state.audition.ended) {
      pause();
      seek(0);
    }
    return;
  }
  // Not before the end: stopping early cut the last milliseconds of the song.
  if (graphPlays() && !live.bounds && state.raw && position() >= songEnd()) {
    pause();
    seek(0);
  }
}

async function startMaster(seq) {
  await live.ensure();
  if (seq !== startSeq) return;
  if (!mediaSource) {
    mediaSource = live.ctx.createMediaElementSource(audio);
    mediaSource.connect(live.out);
  }
  const url = masterUrl();
  if (!url) throw new Error('This render has no master file.');
  if (audio.dataset.url !== url || (state.hearUrl && audio.error)) {
    audio.dataset.url = url;
    audio.src = url;
    audio.load();
  }
  const bounds = loopBounds();
  audio.loop = Boolean(bounds);
  if (bounds) {
    audio.loopStart = bounds.start;
    audio.loopEnd = bounds.end;
  }
  // The paused file can stand anywhere, after the graph took over from it.
  if (startAt > fileStart() || audio.currentTime || pendingMasterSeek !== null) {
    if (audio.readyState >= 1) audio.currentTime = inFile(startAt);
    else pendingMasterSeek = startAt;
  }
  await audio.play();
}

export async function playFrom(seconds, onFailure) {
  const seq = ++startSeq;
  const current = () => seq === startSeq;
  const source = state.songId + '|' + state.tag;
  live.readings = [];
  starting = true;
  startAt = seconds;
  playStarting(true);
  try {
    if (state.audition) {
      state.audition.offset = startAt;
      await live.ensure();
      if (!current()) return;
      await state.audition.play(startAt, current);
    } else if (wanted() === 'graph') {
      live.offset = seconds;
      await live.ensure();
      await live.monitoring;
      if (!current()) return;
      level();
      direct();
      const ok = await live.start(null, current);
      if (!current()) return;
      // A render or song switch replaced the stems: the reload starts this Play again.
      if (!ok && source !== state.songId + '|' + state.tag) return;
      via = 'graph';
      if (ok) level();
      else {
        starting = false;
        setMode('master');
        starting = true;
        via = 'file';
        await startMaster(seq);
      }
    } else {
      via = 'file';
      await live.ensure();
      if (!current()) return;
      direct();
      await startMaster(seq);
      // Loaded beside the file, so that the first change is heard at once.
      if (state.liveOk && !state.compareOn) live.load().catch((error) => console.warn('The live mix could not be prepared:', error.message));
    }
    if (!current()) return;
    starting = false;
    state.playing = true;
    setPlaying(true);
    $('play').textContent = 'Pause';
    stopTicking?.();
    stopTicking = everyFrame(tick);
    tick();
    void follow();
  } catch (error) {
    if (!current()) return;
    starting = false;
    if (onFailure) return onFailure(error);
    if (state.audition) return state.audition.failed(error);
    setStatus('Playback could not start: ' + error.message, true);
  } finally {
    // A newer Play keeps the others waiting; pause() lets them go.
    if (current()) playStarting(false);
  }
}

let following = false;

// Crosses from the render file to the live graph without stopping, at the place the song has reached. Asked
// again whenever that answer may have changed. The way back waits for the next Play or jump: two players
// cannot be held in step closely enough to cross over while the song sounds, and the graph sounds the same.
export async function follow() {
  if (following || !state.playing || state.audition || !live.ctx) return;
  if (via === 'graph') {
    level();
    return;
  }
  if (wanted() !== 'graph') return;
  following = true;
  const seq = startSeq;
  const current = () => seq === startSeq && wanted() === 'graph';
  try {
    const ctx = live.ctx;
    await live.monitoring;
    level();
    // The live graph starts silent and comes up as the file goes down.
    live.fade(0, 0);
    const at = await live.join(audio, current);
    if (at === null || !current()) {
      if (seq === startSeq) {
        live.stop();
        direct();
      }
      return;
    }
    level();
    fader = ctx.createGain();
    mediaSource.disconnect();
    mediaSource.connect(fader);
    fader.connect(live.out);
    fader.gain.setValueAtTime(1, at);
    fader.gain.linearRampToValueAtTime(0, at + FADE_S);
    live.fade(0, 1, at, FADE_S);
    via = 'graph';
    await new Promise((resolve) => setTimeout(resolve, (at + FADE_S - ctx.currentTime) * 1000 + 30));
    if (seq === startSeq) {
      audio.pause();
      direct();
    }
  } catch (error) {
    if (seq === startSeq) direct();
    setStatus('The current mix could not be played: ' + error.message, true);
  } finally {
    following = false;
  }
}

export async function togglePlay() {
  if (state.playing || (state.audition && starting)) {
    pause();
    return;
  }
  if (state.audition) {
    await playFrom(position());
    return;
  }
  if (!state.raw) {
    setStatus('Render the song first so there is audio to play.', true);
    return;
  }
  await playFrom(position() >= songEnd() - 0.05 ? 0 : position());
}

export function compareTags() {
  const tags = state.tags.map((item) => item.tag).filter((tag) => tag !== state.tag);
  if (state.aiComparison?.key === renderKey()) tags.push(AI_COMPARE);
  return tags;
}

export function modeNote() {
  const missing = live.unheard?.() ?? [];
  const list = (names) => (names.length ? ' Heard only once rendered: ' + names.join(', ') + '.' : '');
  const rest = list(missing);
  if (state.mode === 'live') {
    const what = live.core?.whole
      ? 'sends and returns, sidechain and the whole master included.'
      : 'sends and returns included, and the master fader. Sidechain ducking and the master limiter and loudness come only with a render.';
    // The sentence above already says it for side-chain ducking.
    return 'Live mix: the song as it is now, ' + what + ' Plays 6 dB down into a −1 dBTP peak limiter.' + list(missing.filter((name) => name !== 'side-chain ducking'))
      + (live.rack?.prints ? ' Returns with compression, drive or moving effects follow a change once it is saved.' : '');
  }
  if (state.compareOn && state.compareTag) return 'Comparing: playing render ' + state.compareTag + ' instead of ' + state.tag + '.';
  if (older() && !state.hearUrl) {
    if (state.playing && via === 'graph') return 'Engine master: a newer render was made. ' + state.tag + ' itself plays from the next jump or Play.';
    return 'Engine master: render ' + state.tag + ' as it is. Changes made since it was rendered are not in it.';
  }
  if (held().length && !state.compareOn && !state.hearUrl && !standsIn()) {
    const what = 'this song’s ' + held().join(' and ');
    return differs()
      ? 'Engine master: ' + what + ' is heard after the next render, so your changes are too. Render ' + state.tag + ' plays as it is until then.'
      : 'Engine master: exactly what the engine rendered. With ' + what + ', changes are heard here after the next render.';
  }
  if (standsIn()) return 'Engine master: the song has changed since this render, so this is the current mix at the render’s level.' + rest;
  if (state.playing && via === 'graph') return 'Engine master: the song matches this render again. The render file itself plays from the next jump or Play.';
  return state.liveOk ? 'Engine master: exactly what the engine rendered.' : state.liveNote;
}

onHeard(() => {
  if ($('mode-note')) $('mode-note').textContent = modeNote();
  void follow();
});
// "Through the master" turned off is heard from the live mix alone.
live.onThrough = () => {
  if ($('mode-note')) $('mode-note').textContent = modeNote();
  void follow();
};

export function renderCompare() {
  const select = $('compare');
  const button = $('ab');
  if (!select || !button) return;
  const tags = compareTags();
  clear(select);
  if (!tags.length) select.append(h('option', { value: '', text: 'No other render' }));
  for (const tag of tags) select.append(h('option', { value: tag, text: tag }));
  if (tags.indexOf(state.compareTag) < 0) {
    state.compareTag = tags[0] || '';
    state.compareOn = false;
  }
  select.value = state.compareTag;
  select.disabled = !tags.length || state.mode !== 'master';
  button.disabled = !tags.length;
  button.setAttribute('aria-pressed', String(state.compareOn));
  button.textContent = state.compareOn ? 'Back to ' + state.tag : 'A/B to ' + (state.compareTag || '—');
  $('mode-note').textContent = modeNote();
}

export function setCompare(on) {
  const want = Boolean(on) && Boolean(state.compareTag);
  if (want === state.compareOn) return;
  const at = position();
  const was = engaged();
  if (was) pause();
  state.compareOn = want;
  if (want && state.mode !== 'master') setMode('master');
  renderCompare();
  if (was) void playFrom(at);
  else updatePosition();
}

export function pause() {
  startSeq += 1;
  starting = false;
  playStarting(false);
  if (state.audition) state.audition.pause();
  else {
    // Both players are left at the same place, whichever of them was sounding.
    const at = state.playing ? position() : null;
    live.stop();
    audio.pause();
    if (at !== null) {
      live.offset = at;
      if (audio.readyState >= 1) audio.currentTime = inFile(at);
    }
  }
  state.playing = false;
  setPlaying(false);
  $('play').textContent = 'Play';
  stopTicking?.();
  updatePosition();
}

export function stopAll() {
  hooks.endHearing?.();
  if (engaged()) pause();
  seek(0);
}

export function seek(seconds) {
  if (state.audition) {
    const was = engaged();
    if (was) pause();
    state.audition.offset = seconds;
    if (was) void playFrom(seconds);
    updatePosition();
    return;
  }
  if (starting) startAt = seconds;
  // A jump starts over anyway: back to the render file when nothing differs from it any more.
  if (state.playing && via === 'graph' && wanted() === 'file') {
    live.stop();
    live.offset = seconds;
    via = 'file';
    void playFrom(seconds);
    updatePosition();
    return;
  }
  live.seek(seconds);
  if (audio.readyState >= 1) audio.currentTime = inFile(seconds);
  else pendingMasterSeek = seconds;
  updatePosition();
}

// The loop's ends or the tempo changed: a running transport takes them up where it is.
export function followBounds() {
  try {
    // Whichever is playing takes the new ends: under Engine master that may be the current mix.
    if (state.playing && live.running) live.seek(live.time());
    if (state.mode === 'live') return;
    const bounds = loopBounds();
    audio.loop = Boolean(bounds);
    if (bounds) {
      audio.loopStart = bounds.start;
      audio.loopEnd = bounds.end;
    }
  } catch (error) {
    if (error.name !== 'InvalidStateError') throw error;
  }
}

export function setMode(mode) {
  const at = position();
  if (engaged()) pause();
  if (mode === 'live' && !state.liveOk) mode = 'master';
  const previous = state.mode;
  state.mode = mode;
  $('mode-live').setAttribute('aria-pressed', String(mode === 'live'));
  $('mode-master').setAttribute('aria-pressed', String(mode === 'master'));
  $('mode-live').disabled = !state.liveOk;
  // There is no engine master to play until there is a render.
  $('mode-master').disabled = Boolean(state.raw && !state.render);
  $('mode-note').textContent = modeNote();
  renderCompare();
  if (previous !== mode) seek(at);
  else updatePosition();
}

// The Live output stage failed: Live is off for this page, and Live playback
// continues on the engine master from the same place.
live.onMonitorDown = () => {
  if (state.audition) return state.audition.failed(new Error(state.liveNote));
  const was = engaged();
  const at = position();
  if (state.mode !== 'live') {
    $('mode-live').disabled = true;
    renderCompare();
    // The current mix was standing in for the render: its file takes over.
    if (was && via === 'graph') {
      live.stop();
      via = 'file';
      void playFrom(at);
    }
    return;
  }
  setMode('master');
  if (was) void playFrom(at);
};

audio.addEventListener('loadedmetadata', () => {
  if (pendingMasterSeek !== null) {
    audio.currentTime = inFile(pendingMasterSeek);
    pendingMasterSeek = null;
  }
});
audio.addEventListener('ended', () => {
  if (!state.audition && state.mode === 'master') pause();
});
audio.addEventListener('error', () => {
  if (!state.audition && state.mode === 'master' && state.playing) {
    pause();
    setStatus('The master file could not be played.', true);
  }
});
