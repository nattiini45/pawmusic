import './vendor/ui-sdk/browser/web/popover.js';
import { listen, goodbye } from '/control.js';
import { mountCommands } from '/commands.js';
import { $, audio, state, trackIds, setStatus, loopBounds } from '/state.js';
import { postJson } from '/api.js';
import { flushEdits, editStopNotice } from '/edits.js';
import { hooks } from '/hooks.js';
import { live } from '/live.js';
import { askDialog } from '/dialogs.js';
import { roll, showAbc, applyAbc, loadMidi, scheduleSave, flushSave, pendingSave, stashPendingSave, refreshOpenReview } from '/midi.js';
import { togglePlay, stopAll, setCompare, setMode, renderCompare } from '/playback.js';
import '/prints.js';
import { startRender, pollJobs, cancelRender } from '/jobs.js';
import { refreshJournal, refreshReviewJournal, watchAgent } from '/journal.js';
import { renderInspector, selectTrack, reloadSongQuiet, setEngine } from '/tracks.js';
import { renderTimeline } from '/arrangement.js';
import { loadSong, loadRender } from '/song.js';
import { renderAll, showPane, showView } from '/panels.js';
import { refreshWorker, refreshModels, renderJobsList } from '/generate.js';
import { boot } from '/boot.js';
import { useInstrument } from '/place.js';
import { mountFeatures } from '/features.js';
import { mountHistory } from '/history.js';
import { mountAccent } from '/accent.js';
import { keepClearOf } from '/controls.js';
import { mountLearn } from '/learn.js';

let themeSubscription = null;

hooks.renderInspector = renderInspector;
hooks.setEngine = setEngine;
hooks.selectTrack = selectTrack;
hooks.useInstrument = useInstrument;
hooks.refreshJournal = refreshJournal;
// A saved change, the musician's or another's: a printed return may no longer match it.
hooks.journalRead = () => live.rack.refresh();
// The fader, the ceiling and what it does with low notes are heard while the song plays.
hooks.masterSaved = () => { if (live.ctx) void live.load(); };
hooks.refreshOpenReview = refreshOpenReview;
hooks.refreshReviewJournal = refreshReviewJournal;
hooks.startRender = startRender;
hooks.renderTimeline = renderTimeline;
hooks.loadSong = loadSong;
hooks.showPane = showPane;
hooks.loadRender = loadRender;
hooks.renderAll = renderAll;
hooks.refreshWorker = refreshWorker;
hooks.refreshModels = refreshModels;
hooks.renderJobsList = renderJobsList;
hooks.showView = showView;

// Session undo/redo and version compare must work even when a panel fails to load.
mountHistory();

// A panel failure must remain visible after boot without blocking the other panels.
void mountFeatures($('feature-errors'));

$('play').addEventListener('click', () => void togglePlay());
// playback.js names the play key Play or Pause; its glyph and tooltip follow that name.
const playKey = $('play');
const syncPlayKey = () => {
  const name = String(playKey.textContent || '').trim();
  playKey.setAttribute('data-icon', /pause/i.test(name) ? 'pause' : 'play');
  playKey.setAttribute('title', name);
};
syncPlayKey();
if (typeof MutationObserver === 'function') new MutationObserver(syncPlayKey).observe(playKey, { childList: true, characterData: true, subtree: true });
$('abc-show').addEventListener('click', () => void showAbc());
$('abc-apply').addEventListener('click', () => void applyAbc());
$('stop').addEventListener('click', stopAll);
$('render-cancel').addEventListener('click', () => void cancelRender());
$('loop').addEventListener('change', () => {
  if (state.playing && live.running) live.seek(live.time());
  if (state.mode === 'master') {
    const bounds = loopBounds();
    audio.loop = Boolean(bounds);
    if (bounds) {
      audio.loopStart = bounds.start;
      audio.loopEnd = bounds.end;
    }
  }
});
$('mode-live').addEventListener('click', () => {
  if (state.compareOn) setCompare(false);
  setMode('live');
});
$('mode-master').addEventListener('click', () => setMode('master'));
$('compare').addEventListener('change', (event) => {
  state.compareTag = event.target.value;
  if (state.compareOn) setCompare(true);
  else renderCompare();
});
$('ab').addEventListener('click', () => setCompare(!state.compareOn));
$('view-arrangement').addEventListener('click', () => showView('arrangement'));
$('view-mixer').addEventListener('click', () => {
  showView('mixer');
  document.querySelector('.mixer-head .view-switch [aria-pressed="true"]')?.focus();
});
$('session-undo').addEventListener('click', () => hooks.sessionUndo?.());
$('session-redo').addEventListener('click', () => hooks.sessionRedo?.());

$('song').addEventListener('change', (event) => void loadSong(event.target.value));
$('tag').addEventListener('change', (event) => {
  // A render picked by name is heard as it is.
  state.picked = state.songId + '|' + event.target.value;
  void loadRender(event.target.value, false);
});
$('refresh-jobs')?.addEventListener('click', () => void pollJobs());

$('midi-track').addEventListener('change', (event) => void loadMidi(event.target.value));
$('snap').addEventListener('change', (event) => roll.setSnap(Number(event.target.value)));
$('tool-draw').addEventListener('click', () => {
  roll.setTool('draw');
  $('tool-draw').setAttribute('aria-pressed', 'true');
  $('tool-erase').setAttribute('aria-pressed', 'false');
});
$('tool-erase').addEventListener('click', () => {
  roll.setTool('erase');
  $('tool-erase').setAttribute('aria-pressed', 'true');
  $('tool-draw').setAttribute('aria-pressed', 'false');
});
$('undo').addEventListener('click', () => roll.undo());
$('retry-save').addEventListener('click', () => {
  if (!state.midi || !state.midiTrack) return;
  state.saveFailed = false;
  scheduleSave();
});
$('redo').addEventListener('click', () => roll.redo());

$('add-track').addEventListener('click', async () => {
  const ok = await askDialog({ title: 'Add a MIDI track', text: 'A new empty track that plays through the pluck synth. You can change the instrument in the Inspector.', confirmLabel: 'Add track' });
  if (!ok) return;
  const base = 'track' + (trackIds().length + 1);
  try {
    await postJson('/api/track/add', { id: state.songId, track: base, synth: 'pluck' });
    await refreshJournal();
    await loadSong(state.songId, { keepTag: true });
    selectTrack(base);
  } catch (error) {
    setStatus(error.message, true);
  }
});

$('snapshot').addEventListener('click', async () => {
  const id = state.songId;
  const message = await askDialog({ title: 'Save a snapshot', text: 'Keep editable sources and a lossless mix. This version will be pinned for comparison.',
    label: 'Version name', initial: 'Studio snapshot ' + new Date().toLocaleString(), confirmLabel: 'Save snapshot' });
  if (!message || !(await flushSave()) || state.songId !== id) return;
  if (!(await flushEdits(id))) {
    if (state.songId === id) {
      const notice = editStopNotice('save a snapshot', id);
      setStatus(notice.message, notice.failed);
    }
    return;
  }
  if (state.songId !== id) return;
  $('snapshot').disabled = true;
  try {
    setStatus('Saving version and preparing mix…', false);
    const saved = await postJson('/api/snapshot', { id, message });
    if (state.songId !== id) return;
    await reloadSongQuiet();
    await refreshJournal();
    setStatus(saved.warning || 'Saved ' + saved.commit + '. Open Compare versions to listen.', Boolean(saved.warning));
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    $('snapshot').disabled = !state.song;
  }
});

for (const name of ['inspector', 'generate', 'journal', 'engine', 'master', 'check']) {
  $('tab-' + name).addEventListener('click', () => showPane(name));
}

document.querySelector('.tabs').addEventListener('keydown', (event) => {
  const names = ['inspector', 'generate', 'journal', 'engine', 'master', 'check'];
  const index = names.indexOf(state.pane);
  let next = null;
  if (event.key === 'ArrowRight') next = names[(index + 1) % names.length];
  else if (event.key === 'ArrowLeft') next = names[(index + names.length - 1) % names.length];
  else if (event.key === 'Home') next = names[0];
  else if (event.key === 'End') next = names[names.length - 1];
  if (next === null) return;
  $('tab-' + next).focus();
  $('tab-' + next).click();
  event.preventDefault();
});

const recovery = $('recover-dialog');
$('recover-open').addEventListener('click', () => {
  $('recover-status').textContent = '';
  recovery.showModal();
});
$('recover-cancel').addEventListener('click', () => recovery.close());
recovery.addEventListener('cancel', (event) => {
  if ($('recover-submit').disabled) event.preventDefault();
});
$('recover').addEventListener('submit', async (event) => {
  event.preventDefault();
  if ($('recover-submit').disabled || !(await flushSave())) return;
  const status = $('recover-status');
  const controls = [...event.target.elements];
  controls.forEach((element) => { element.disabled = true; });
  try {
    status.textContent = 'Separating locally and saving the original mix. This can take several minutes…';
    const result = await postJson('/api/recover', {
      source: $('recover-source').value.trim(), destination: $('recover-destination').value.trim(),
      bpm: Number($('recover-bpm').value),
    });
    recovery.close();
    await boot(true, result.id);
    if (state.songId === result.id) {
      setStatus('Recovered five stems. Open Compare versions to listen against the original.', false);
      await startRender(false);
    }
  } catch (error) {
    status.textContent = error.message;
  } finally {
    controls.forEach((element) => { element.disabled = false; });
  }
});

function openSettings() {
  $('settings-status').textContent = '';
  $('settings-dialog').showModal();
}
$('settings-open').addEventListener('click', openSettings);
$('welcome-settings').addEventListener('click', openSettings);
$('settings-cancel').addEventListener('click', () => $('settings-dialog').close());
$('settings').addEventListener('submit', async (event) => {
  event.preventDefault();
  const status = $('settings-status');
  status.textContent = '';
  try {
    const songs = $('song-dirs').value.split('\n').map((line) => line.trim()).filter(Boolean);
    const plugins = $('plugin-dirs').value.split('\n').map((line) => line.trim()).filter(Boolean);
    const policy = $('licence-policy').value;
    const licence = { policy, allow_conditional: policy !== 'commercial', allow_noncommercial: policy === 'all' };
    const settings = { engine: $('engine').value.trim(), songs, plugins, licence };
    const known = state.config?.plugins || [];
    const added = plugins.filter((dir) => !known.includes(dir));
    if (added.length) {
      settings.confirm = await askDialog({
        title: 'Trust new plug-in folders?',
        text: 'Studio can load native code from these folders: ' + added.join(', '),
        word: 'TRUST',
        confirmLabel: 'Trust and save',
      });
      if (!settings.confirm) return;
    }
    status.textContent = 'Saving…';
    await postJson('/api/config', settings);
    $('settings-dialog').close();
    await boot(true);
  } catch (error) {
    status.textContent = error.message;
  }
});

document.addEventListener('keydown', (event) => {
  const tag = event.target && event.target.tagName;
  if (event.code === 'Space' && (tag === 'BODY' || tag === 'CANVAS')) {
    event.preventDefault();
    void togglePlay();
  }
});

window.addEventListener('resize', () => {
  renderTimeline();
  roll.draw();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    try {
      sessionStorage.setItem('pawmusic-studio', JSON.stringify({ songId: state.songId, tag: state.tag, picked: state.picked }));
    } catch (error) {
      console.debug('Session storage unavailable.', error.name);
    }
    return;
  }
  if (state.jobs.some((job) => job.status === 'running')) void pollJobs();
  watchAgent();
});

window.addEventListener('pagehide', () => {
  // A save cannot be awaited while the page closes, and a large body loses
  // keepalive, so keep the payload for the next session as well.
  stashPendingSave();
  if (pendingSave) void flushSave();
  goodbye();
  if (themeSubscription) themeSubscription.dispose();
});

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
  if (state.song) renderTimeline();
  if (typeof roll !== 'undefined') roll.draw();
}

function initTheme() {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  applyTheme(media.matches ? 'dark' : 'light');
  media.addEventListener('change', (event) => {
    if (!state.hostTheme) applyTheme(event.matches ? 'dark' : 'light');
  });
  const ui = window.miniapp && window.miniapp.host && window.miniapp.host.ui;
  if (ui && typeof ui.getState === 'function') {
    ui.getState()
      .then((value) => {
        if (value && value.theme) {
          state.hostTheme = true;
          applyTheme(value.theme);
        }
      })
      .catch(() => {});
    if (typeof ui.subscribe === 'function') {
      themeSubscription = ui.subscribe(
        (value) => {
          if (value && value.theme) {
            state.hostTheme = true;
            applyTheme(value.theme);
          }
        },
        { onError: () => {} },
      );
    }
  }
}

initTheme();
// Every canvas reads the tokens when it draws, so a new accent redraws the whole studio.
mountAccent(() => {
  renderAll();
  roll.draw();
});
mountCommands();
setMode('live');
keepClearOf(document.querySelector('.transport'));
mountLearn();
// Studio opens where it was left: when that was the follow view, the editor is not shown first.
const opened = () => document.documentElement.classList.remove('follow-opening');
if (/(^|; )pawmusic_view=follow(;|$)/.test(document.cookie)) {
  document.documentElement.classList.add('follow-opening');
  setTimeout(opened, 15000);
}
void boot(false).then(() => {
  listen();
  // Loaded on its own, so a fault in it leaves the editor working.
  return import('/follow.js').then((follow) => follow.mountFollow()).catch((error) => {
    console.warn('Studio feature unavailable', '/follow.js', error);
    setStatus('The follow view is unavailable. Reload Studio.', true);
  });
}).finally(opened);
void pollJobs();
