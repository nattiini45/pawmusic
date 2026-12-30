import { $, state, enc, h, clear, setStatus, noticesRead } from '/state.js';
import { getJson } from '/api.js';
import { hooks } from '/hooks.js';
import { elsewhere, readBaseline, say, READING } from '/refresh.js';
import { followRender } from '/jobs.js';

// Reads the journal position before the song is read, so the song a load shows is never older than
// the entries it counts as seen.
export async function readJournalFor(id = state.songId) {
  if (!id) return null;
  try {
    const res = await getJson('/api/journal?id=' + enc(id));
    return { id, entries: res.entries || [], renders: res.renders || [] };
  } catch {
    return null;
  }
}

export function loadJournal(read) {
  if (!read || read.id !== state.songId) return;
  state.journal = read.entries;
  state.journalSeq = read.entries.length ? read.entries[read.entries.length - 1].seq : 0;
  if (state.pane === 'journal') renderJournal();
}

export async function refreshJournal() {
  const id = state.songId;
  if (!id) return;
  const read = await readJournalFor(id);
  if (!read || state.songId !== id) return;
  state.journal = read.entries;
  const last = read.entries.length ? read.entries[read.entries.length - 1].seq : 0;
  const unseen = read.entries.find((entry) => elsewhere(entry) && entry.seq > state.journalSeq);
  state.journalSeq = unseen ? unseen.seq - 1 : last;
  if (state.pane === 'journal') renderJournal();
  hooks.journalRead?.();
}

// An agent note edit on one track: the only kind of change an open review of that track can take in
// place from the newest saved file. Whole-song changes and other tracks keep the usual reload.
export const isReviewNoteEntry = (entry, trackId) => Boolean(entry) && elsewhere(entry) && ['midi_edit', 'abc_edit', 'midi_ops'].includes(entry.kind) && entry.target === trackId;

// Read the journal again when a review opens: the agent note edits on the reviewed track are the
// change the review itself shows, so only those count as seen. Any other agent entry in the same
// window stays unseen for the journal poll.
export async function refreshReviewJournal(trackId) {
  const id = state.songId;
  if (!id) return;
  let res;
  try {
    res = await getJson('/api/journal?id=' + enc(id));
  } catch {
    return;
  }
  if (state.songId !== id) return;
  state.journal = res.entries;
  const last = res.entries.length ? res.entries[res.entries.length - 1].seq : 0;
  const unseen = res.entries.find((entry) => elsewhere(entry) && entry.seq > state.journalSeq && !isReviewNoteEntry(entry, trackId));
  state.journalSeq = unseen ? unseen.seq - 1 : last;
  if (state.pane === 'journal') renderJournal();
}

export let agentWatch = null;

export let agentBusy = false;

// The check watchAgent runs, and whether one was asked for while it ran.
let check = null;
let again = false;

// The journal has grown: it is read now.
export function readNow() {
  if (agentBusy) {
    again = true;
    return;
  }
  if (!agentWatch) return;
  clearTimeout(agentWatch);
  agentWatch = setTimeout(check, 0);
}

// New agent entries reach an open note review in place (its own recompute from the newest saved file);
// any other change reloads the song. Returns true when the review took the change itself.
export async function onAgentEntries(id, entries) {
  if (typeof hooks.refreshOpenReview === 'function') {
    let taken = false;
    try {
      taken = await hooks.refreshOpenReview(entries);
    } catch (error) {
      console.debug('Review refresh failed; reloading the song.', error?.message || error);
    }
    if (taken) {
      state.journalSeq = entries[entries.length - 1].seq;
      const seen = new Set(state.journal.map((entry) => entry.seq));
      state.journal = state.journal.concat(entries.filter((entry) => !seen.has(entry.seq)));
      if (state.pane === 'journal') renderJournal();
      return true;
    }
  }
  const made = entries.filter(elsewhere);
  setStatus(say(made, READING), false);
  if ((await hooks.loadSong(id, { keepTag: true, inPlace: true })) === false && state.songId === id && state.saveFailed) {
    setStatus(say(made, 'The agent changed the song. Studio shows the change once your notes are saved: press Retry save, or Undo in the roll.'), true);
  }
  return false;
}

export function watchAgent() {
  if (agentWatch || agentBusy) return;
  const step = async () => {
    agentWatch = null;
    agentBusy = true;
    try {
      if (document.visibilityState === 'visible' && state.songId && state.song) {
        const id = state.songId;
        const res = await getJson('/api/journal?id=' + enc(id) + '&since=' + state.journalSeq);
        if (state.songId === id) noticesRead(res.read_notices);
        // Followed before the entries are applied, so a change and its render never take a full reload.
        if (state.songId === id) (res.renders || []).forEach(followRender);
        if (state.songId === id && res.entries.length) {
          if (res.entries.some(elsewhere)) await onAgentEntries(id, res.entries);
          else {
            state.journalSeq = res.entries[res.entries.length - 1].seq;
            const seen = new Set(state.journal.map((entry) => entry.seq));
            state.journal = state.journal.concat(res.entries.filter((entry) => !seen.has(entry.seq)));
            if (state.pane === 'journal') renderJournal();
          }
        }
        // While the agent is quiet, note what each track holds for the loaded render, so a later agent
        // Undo that names no track can be traced to the tracks it changed.
        if (state.songId === id && !res.entries.some(elsewhere)) await readBaseline();
      }
    } catch (error) {
      console.debug('Journal update delayed.', error.message);
    }
    hooks.journalRead?.();
    agentBusy = false;
    // While the song plays, a change made elsewhere is wanted in the ear soon.
    agentWatch = setTimeout(step, again ? 0 : state.playing ? 1000 : 3000);
    again = false;
  };
  check = step;
  agentWatch = setTimeout(step, 3000);
}

const writerName = (entry) => (entry.actor === 'agent' ? entry.agent || 'Agent' : entry.via === 'window' ? 'You, other window' : 'You');

// Adds the buttons to each listed row whose change still stands. Undo and redo rows are Undo's own business.
async function offerTakeBack(id, rows) {
  if (!rows.length) return;
  let history;
  try {
    history = await getJson('/api/history?id=' + enc(id) + '&limit=1000');
  } catch (error) {
    console.debug('History unavailable.', error.message);
    return;
  }
  const steps = new Map((history.steps || []).map((step) => [step.n, step]));
  for (const [item, entry] of rows) {
    const standing = entry.steps.filter((n) => steps.get(n)?.stands);
    if (!standing.length) {
      if (entry.steps.every((n) => steps.has(n))) item.querySelector('.who').textContent += ' · taken back';
      continue;
    }
    const what = entry.text || entry.kind;
    const buttons = [h('button', { type: 'button', class: 'btn small', text: 'Take back', 'aria-label': 'Take back: ' + what, onclick: () => void hooks.takeBack?.({ steps: standing }) })];
    if (entry.actor === 'agent') {
      const since = steps.get(standing[0]).at;
      const all = 'Take back everything ' + (entry.agent || 'the agent') + ' did since ' + new Date(since).toLocaleTimeString();
      buttons.push(h('button', { type: 'button', class: 'btn small', text: 'Take back all since', title: all, 'aria-label': all, onclick: () => void hooks.takeBack?.({ since, agent: entry.agent || '' }) }));
    }
    item.append(h('div', { class: 'row' }, ...buttons));
  }
}

export function renderJournal() {
  const pane = $('pane-journal');
  clear(pane);
  const list = h('ul', { class: 'list' });
  const made = [];
  if (!state.journal.length) list.append(h('li', null, h('span', { class: 'muted', text: 'No changes recorded yet.' })));
  for (const entry of state.journal.slice().reverse().slice(0, 40)) {
    const item = h('li', null, h('span', { text: entry.text || entry.kind }), h('span', { class: 'who', text: writerName(entry) + ' · ' + new Date(entry.at).toLocaleTimeString() }));
    if (entry.steps?.length && !['undo', 'redo'].includes(entry.kind)) made.push([item, entry]);
    list.append(item);
  }
  void offerTakeBack(state.songId, made);
  const tell = h('button', { type: 'button', class: 'btn primary', text: 'Tell the agent', disabled: !state.journal.length, onclick: () => void tellAgent() });
  pane.append(
    h('div', { class: 'group' }, h('h3', { text: 'Changes' }), list),
    h('div', { class: 'group' }, h('div', { class: 'row' }, tell, h('button', { type: 'button', class: 'btn', text: 'Refresh', onclick: () => void refreshJournal() })), h('p', { class: 'muted', text: 'Adds a summary of your changes to the chat input. Nothing is sent until you press Send there.' })),
  );
}

export async function tellAgent() {
  const fresh = state.journal.filter((entry) => entry.seq > state.toldSeq);
  if (!fresh.length) {
    setStatus('Nothing new to tell.', false);
    return;
  }
  const composer = window.miniapp && window.miniapp.host && window.miniapp.host.composer;
  if (!composer || !composer.append) {
    setStatus('This host cannot add text to the chat input.', true);
    return;
  }
  const name = state.song ? state.song.status.name : state.songId;
  const lines = fresh.map((entry) => '- ' + (entry.text || entry.kind));
  const text = 'I changed "' + name + '" in pawmusic Studio:\n' + lines.join('\n') + '\n(Journal entries ' + fresh[0].seq + '–' + fresh[fresh.length - 1].seq + '.)';
  try {
    await composer.append(text);
    state.toldSeq = fresh[fresh.length - 1].seq;
    try {
      sessionStorage.setItem('pawmusic-studio-told', String(state.toldSeq));
    } catch (error) {
      console.debug('Session storage unavailable.', error.name);
    }
    setStatus('Added to the chat input. Review it there and press Send.', false);
  } catch (error) {
    const code = error && error.code;
    const message = code === 'USER_CANCELLED' ? 'Cancelled. Nothing was added.' : code === 'RESULT_UNKNOWN' ? 'Check the chat input before trying again; the text may already be there.' : 'The chat input could not be changed.';
    setStatus(message, code !== 'USER_CANCELLED');
  }
}
