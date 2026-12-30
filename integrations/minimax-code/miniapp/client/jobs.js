import { state, enc, setStatus } from '/state.js';
import { getJson, postJson } from '/api.js';
import { hooks } from '/hooks.js';
import * as edits from '/edits.js';

export let pollTimer = null;

// The server's changed list is one flag per job for every client polling
// /api/jobs, so another page or the command line can take it first. A render
// this page started or follows is acted on once when it finishes, flagged or
// not; every other job still follows the flag.
const ownRenders = new Map();
// Every render id this page has started, followed or found finished at song load.
const knownRenders = new Set();
let loading = 0;

export function noteRenders(ids) {
  for (const id of ids || []) knownRenders.add(id);
}

// A render listed with the open song's journal that this page did not start,
// such as an agent's, becomes this page's own.
export function followRender(id) {
  if (!knownRenders.has(id)) {
    knownRenders.add(id);
    ownRenders.set(id, state.songId);
  }
  if (ownRenders.has(id) && !pollTimer) pollTimer = setTimeout(pollJobs, 0);
}

// A render of this song is not on screen yet: its completion loads it.
export function renderComing(songId = state.songId) {
  return loading > 0 || waiting?.song === songId || [...ownRenders.values()].includes(songId);
}

// Loading a finished render repaints the page, which would end a drag under the
// pointer. This page's own finished render therefore waits while a control is
// held or an edit is still saving. Typing holds nothing: the repaint goes around
// the field.
let waiting = null;
let editWaitArmed = false;
let editWaitSong = '';

function editsBusy(songId = state.songId) {
  return edits.isDrafting(songId) || edits.hasPending(songId) || edits.hasBlockingFailure(songId);
}

function armEditWait(songId) {
  if (!editsBusy(songId)) return;
  if (editWaitArmed && editWaitSong === songId) return;
  editWaitArmed = true;
  editWaitSong = songId;
  edits.waitForSaved(songId).then((ok) => {
    editWaitArmed = false;
    editWaitSong = '';
    if (!ok) return;
    if (waiting && waiting.song === state.songId) void deliverWaiting();
  });
}

async function deliverWaiting() {
  const pending = waiting;
  waiting = null;
  if (!pending || state.songId !== pending.song) return;
  if (editsBusy(state.songId)) {
    waiting = pending;
    if (!edits.hasBlockingFailure(state.songId)) setStatus('Render ready: ' + (pending.tag || 'studio') + '. It loads when this edit is saved.', false);
    armEditWait(state.songId);
    return;
  }
  await afterRender({ holdForEdit: true, partial: pending.partial });
  if (pending.partial && state.songId === pending.song && waiting === null && !edits.hasBlockingFailure(state.songId)) setStatus(pending.partial, true);
}

function changedHere(list, flagged) {
  const changed = new Map();
  for (const job of list) {
    const terminal = job.status !== 'running';
    const own = terminal && ownRenders.has(job.id);
    if (flagged.has(job.id) || own) {
      changed.set(job.id, own);
      ownRenders.delete(job.id);
    }
  }
  return changed;
}

const renderingHere = () => state.jobs.filter((job) => job.kind === 'render_song' && job.songId === state.songId && job.status === 'running');

// Offered while a render of this song runs or waits for its turn.
function showCancel() {
  const button = document.getElementById('render-cancel');
  if (button) button.hidden = !renderingHere().length;
}

export async function cancelJob(jobId) {
  try {
    await postJson('/api/jobs/cancel', { jobId });
  } catch (error) {
    setStatus(error.message, true);
  }
  await pollJobs();
}

export async function cancelRender() {
  // Nothing waiting behind it starts either.
  state.renderAgain = null;
  for (const job of renderingHere()) await cancelJob(job.id);
}

export async function startRender(final) {
  // Only a render of this song blocks a new one; a render of another song must not.
  if ((state.rendering && state.renderingSong === state.songId) || state.jobs.some((job) => job.kind === 'render_song' && job.songId === state.songId && job.status === 'running')) {
    state.renderAgain = final;
    setStatus('A render is already running; another will start when it finishes.', false);
    if (!pollTimer) pollTimer = setTimeout(pollJobs, 0);
    return;
  }
  const songId = state.songId;
  state.rendering = true;
  state.renderingSong = songId;
  try {
    const res = await postJson('/api/render', { id: songId, tag: 'studio', final });
    if (res && res.job && res.job.id) {
      knownRenders.add(res.job.id);
      ownRenders.set(res.job.id, songId);
    }
    setStatus(final ? 'Audio export started…' : 'Render started…', false);
    pollJobs();
  } catch (error) {
    state.rendering = false;
    setStatus(error.message, true);
  }
}

export async function afterRender(options) {
  const id = state.songId;
  loading += 1;
  try {
    const tags = (await getJson('/api/tags?id=' + enc(id) + '&fresh=1')).tags;
    if (state.songId !== id) return;
    const next = tags.some((item) => item.tag === 'studio') ? 'studio' : tags[0] ? tags[0].tag : '';
    if (options && options.holdForEdit) {
      if (editsBusy(id)) {
        waiting = { song: id, tag: next || 'studio', partial: options.partial || '' };
        if (!edits.hasBlockingFailure(id)) setStatus('Render ready: ' + (next || 'studio') + '. It loads when this edit is saved.', false);
        armEditWait(id);
        return;
      }
    }
    state.tags = tags;
    await hooks.loadRender(next, true);
    if (state.songId !== id) return;
    // Another's render is on screen now; only this page's own waits for an edit that began while it loaded.
    if (options && options.holdForEdit && editsBusy(id)) {
      waiting = { song: id, tag: next || 'studio', partial: options && options.partial ? options.partial : '' };
      if (!edits.hasBlockingFailure(id)) setStatus('Render ready: ' + (next || 'studio') + '. It loads when this edit is saved.', false);
      armEditWait(id);
      return;
    }
    if (state.tag === next && !edits.hasBlockingFailure(id)) setStatus('Render ready: ' + next + '.', false);
  } catch (error) {
    if (state.songId === id) setStatus('The new render could not be loaded: ' + error.message, true);
  } finally {
    loading -= 1;
  }
}

export async function pollJobs() {
  clearTimeout(pollTimer);
  pollTimer = null;
  let res;
  try {
    res = await getJson('/api/jobs');
  } catch {
    if ((state.rendering || state.jobs.some((job) => job.status === 'running')) && document.visibilityState === 'visible') pollTimer = setTimeout(pollJobs, 5000);
    return;
  }
  state.jobs = res.jobs;
  const changed = changedHere(res.jobs, new Set(res.changed));
  let reloaded = false;
  state.rendering = state.jobs.some((job) => job.kind === 'render_song' && job.songId === state.songId && job.status === 'running');
  state.renderingSong = state.songId;
  showCancel();
  for (const job of res.jobs) {
    if (!changed.has(job.id)) continue;
    if (job.songId && job.songId !== state.songId) continue;
    const own = changed.get(job.id) === true;
    const failed = job.status === 'failed' || job.status === 'lost';
    // A replaced render needs no message: the newer one is what the page follows.
    if (job.status === 'cancelled' && job.error?.code !== 'job_replaced') setStatus((job.summary || job.kind) + ' cancelled.', false);
    if (failed) setStatus((job.summary || job.kind) + ' failed: ' + ((job.error && job.error.message) || 'unknown error'), true);
    if (job.kind === 'render_song' && (job.status === 'done' || failed)) {
      if (job.status === 'done') {
        const result = job.result || {};
        const receipt = result.receipt || {};
        const rangeOnly = result.tag === 'audition' || Boolean(receipt.range && receipt.range.trimmed);
        const partial = receipt.partial ? 'Partial preview · Missing ' + Object.keys(receipt.track_errors || {}).join(', ') : '';
        let heldNow = false;
        if (!rangeOnly && !reloaded) {
          reloaded = true;
          if (own && editsBusy(state.songId)) {
            const tag = result.tag || 'studio';
            waiting = { song: state.songId, tag, partial };
            heldNow = true;
            if (!edits.hasBlockingFailure(state.songId)) setStatus('Render ready: ' + tag + '. It loads when this edit is saved.', false);
            armEditWait(state.songId);
          } else {
            await afterRender();
          }
        }
        if (partial && !heldNow && !edits.hasBlockingFailure(state.songId)) setStatus(partial, true);
      }
      if (state.renderAgain !== null) {
        const again = state.renderAgain;
        state.renderAgain = null;
        await startRender(again);
      }
      continue;
    }
    if (job.status !== 'done') continue;
    if (job.kind === 'generate') {
      setStatus('Generated ' + job.summary + '.', false);
      await hooks.loadSong(state.songId, { keepTag: true });
      await hooks.refreshJournal();
      setStatus('Generated ' + job.summary + ' and loaded the song. Rendering…', false);
      await startRender(false);
    }
    if (job.kind === 'colab_start' || job.kind === 'colab_stop') await hooks.refreshWorker();
    if (job.kind === 'model_install') {
      setStatus('Model setup finished. Start the local worker to use it.', false);
      await hooks.refreshModels();
      await hooks.refreshWorker();
    }
  }
  // A render that was waiting for another one starts as soon as nothing is running any more.
  if (!state.rendering && state.renderAgain !== null) {
    const again = state.renderAgain;
    state.renderAgain = null;
    await startRender(again);
  }
  if (state.pane === 'generate') hooks.renderJobsList();
  if ((state.rendering || res.jobs.some((job) => job.status === 'running')) && document.visibilityState === 'visible') pollTimer = setTimeout(pollJobs, 1500);
}
