import { $, state, setStatus, holdStatus } from '/state.js';
import { hooks } from '/hooks.js';
import { getJson, bootstrapSession } from '/api.js';
import { replayStashedSave } from '/midi.js';
import { loadSong } from '/song.js';
import { renderAll } from '/panels.js';
import { renderInspector } from '/tracks.js';
import { watchAgent } from '/journal.js';
import { applyAccent } from '/accent.js';
import { coreProblem } from '/core-check.js';

export let bootSeq = 0;

function songFromAddress() {
  try {
    return new URL(window.location.href).searchParams.get('song') || '';
  } catch {
    return '';
  }
}

function clearSongFromAddress() {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('song')) return;
    url.searchParams.delete('song');
    const next = url.pathname + url.search + url.hash;
    if (window.history && typeof window.history.replaceState === 'function') window.history.replaceState(null, '', next);
    else window.location.replace(next);
  } catch { /* an address without URL support keeps its query */ }
}

export async function boot(fresh, preferredId) {
  const seq = ++bootSeq;
  const fromAddress = songFromAddress();
  clearSongFromAddress();
  const suffix = fresh ? '?fresh=1' : '';
  setStatus('Loading the studio…', false);
  try {
    const [config, songs, doctor] = await Promise.all([getJson('/api/config'), getJson('/api/songs' + suffix), getJson('/api/doctor' + suffix)]);
    if (seq !== bootSeq) return;
    state.config = config;
    applyAccent(config.accent);
    state.songs = songs.songs;
    state.doctor = doctor;
    coreProblem().then((problem) => {
      if (problem && seq === bootSeq) setStatus(problem, true);
    });
    hooks.reloadShelf?.();
    getJson('/api/plugins')
      .then((res) => {
        state.plugins = res.plugins || [];
        if (state.pane === 'inspector') renderInspector();
      })
      .catch(() => {});
    getJson('/api/instruments' + suffix)
      .then((res) => {
        state.instruments = res.instruments || [];
        state.strings = res.strings || null;
        state.variants = res.variants || [];
        if (state.pane === 'inspector') renderInspector();
      })
      .catch(() => {});
    $('engine').value = config.engine;
    $('song-dirs').value = config.songs.map((song) => song.dir).join('\n');
    $('plugin-dirs').value = (config.plugins || []).join('\n');
    const licence = config.licence || {};
    $('licence-policy').value = licence.allow_noncommercial ? 'all' : licence.allow_conditional ? 'conditional' : 'commercial';
    const first = state.songs.find((song) => song.ok);
    if (!first) {
      state.songId = '';
      state.song = null;
      state.tags = [];
      state.render = null;
      renderAll();
      setStatus(state.songs.length ? 'No configured song could be read.' : 'No songs configured yet. Open Settings to add one.', state.songs.length > 0);
      return;
    }
    let saved = null;
    try {
      saved = JSON.parse(sessionStorage.getItem('pawmusic-studio') || 'null');
    } catch {
      saved = null;
    }
    const remembered = saved?.songId;
    const requested = preferredId || fromAddress || remembered;
    let chosen = state.songs.find((song) => song.id === requested && song.ok);
    const unknownAddress = Boolean(fromAddress && !preferredId && !chosen);
    if (unknownAddress) chosen = state.songs.find((song) => song.id === remembered && song.ok);
    const wanted = chosen ? chosen.id : first.id;
    try {
      state.toldSeq = Number(sessionStorage.getItem('pawmusic-studio-told')) || 0;
    } catch {
      state.toldSeq = 0;
    }
    state.picked = saved?.picked || '';
    await loadSong(wanted, { tag: saved && saved.songId === wanted ? saved.tag : '' });
    await replayStashedSave();
    if (unknownAddress) holdStatus('No song "' + fromAddress + '" in this data folder. Opened ' + wanted + '.');
    watchAgent();
  } catch (error) {
    if (seq !== bootSeq) return;
    // A page opened outside /dashboard has no session cookie: bounce it there.
    if (bootstrapSession(error)) return;
    const hint = error && error.status === 401 ? ' Open the Studio dashboard to start a session.' : '';
    setStatus('The studio could not load: ' + error.message + hint, true);
  }
}
