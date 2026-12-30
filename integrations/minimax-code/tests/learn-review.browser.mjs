// Run explicitly with Node 22+ and Chrome or Edge: node tests/learn-review.browser.mjs [stills-folder]
// Real browser, real Studio and a real MCP agent: a refused MIDI save opens the note review while Learn
// Mode follows. Checks a pending save, an agent edit under the review, a held gesture, the read-only
// midi.review action, selection and focus, Escape/Back restoration, and disk and journal effects.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const VIEW = process.env.REVIEW_VIEW === 'phone' ? 'phone' : 'desktop';
const THEME = process.env.REVIEW_THEME === 'light' ? 'light' : 'dark';
const vp = VIEW === 'phone' ? { width: 390, height: 844, deviceScaleFactor: 2, mobile: true } : { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false };
const stills = process.argv[2] || '';
if (stills) await mkdir(stills, { recursive: true });
const python = findPython();
const tmp = await tempDir('paw-learn-review-');
const dir = join(tmp, 'song');
let studio;
let mcp;
let browser;
const report = { view: VIEW, theme: THEME, checks: {}, exceptions: [] };

const keysNotes = Array.from({ length: 8 }, (_, i) => ({ beat: i * 4, dur: 1, pitch: 69, vel: 100, ch: 0, track: 0 }));
const padNotes = Array.from({ length: 8 }, (_, i) => [60, 64, 67].map((pitch) => ({ beat: i * 4, dur: 4, pitch, vel: 72, ch: 0, track: 0 }))).flat();
const noteAt = (notes, beat) => notes.find((note) => Math.abs(note.beat - beat) < 1e-6);
const noteJson = (note) => ({ beat: note.start_beat, dur: note.dur_beat, pitch: note.pitch, vel: note.velocity, ch: note.channel, track: note.track });

try {
  await makeSong({ python, root: dir, name: 'Review Sketch', bpm: 112, bars: 8, tracks: [
    { id: 'pad', engine: { type: 'synth', name: 'pad', preset: null, params: {} }, gain_db: -12, notes: padNotes },
    { id: 'keys', engine: { type: 'synth', name: 'pluck', preset: null, params: {} }, gain_db: -8, notes: keysNotes },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'glass', dir }] });
  mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'learn-review', version: '1' } });
  const tool = async (name, args) => {
    const response = await mcp.request('tools/call', { name, arguments: args });
    const text = response.result?.content?.[0]?.text || '';
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    assert.equal(Boolean(response.result?.isError), false, name + ': ' + text);
    return data;
  };
  const action = (name, args, why) => tool('studio_action', { action: name, args, ...(why ? { why } : {}) });
  const rendered = await tool('studio_render', { songId: 'glass', tag: 'mix', loudness: false });
  const jobId = rendered.job?.id || rendered.id;
  for (let i = 0; ; i++) {
    const list = await tool('studio_jobs', {});
    const jobs = Array.isArray(list) ? list : list.jobs || [];
    const found = jobs.find((job) => job.id === jobId);
    if (found?.status === 'done') break;
    assert.ok(!['failed', 'lost'].includes(found?.status), 'render: ' + JSON.stringify(found));
    assert.ok(i < 300, 'render timed out');
    await sleep(300);
  }
  const disk = async () => {
    const hash = createHash('sha256').update(await readFile(join(dir, 'song.json')));
    const names = (await readdir(join(dir, 'midi'))).sort();
    for (const name of names) hash.update(name).update(await readFile(join(dir, 'midi', name)));
    return { hash: hash.digest('hex').slice(0, 16), files: names };
  };
  const savedKeys = async () => (await studio.fetch(studio.base + '/api/midi?id=glass&track=keys&fresh=1')).json();
  const journal = async () => (await studio.fetch(studio.base + '/api/journal?id=glass')).json();
  const read0 = await action('get.midi', { id: 'glass', track: 'keys' });
  assert.equal(read0.inspect.note_count, 8);

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--no-sandbox', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const exceptions = [];
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails);
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 30000);
    pending.set(id, (item) => {
      clearTimeout(timeout);
      pending.delete(id);
      if (item.error) reject(new Error(item.error.message)); else resolve(item.result);
    });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Runtime.enable');
  await page('Page.enable');
  await page('Emulation.setDeviceMetricsOverride', vp);
  await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: THEME }, { name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  const evaluate = async (expression) => {
    const res = await page('Runtime.evaluate', { expression, userGesture: true, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 30000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await evaluate(expression).catch(() => false)) return;
      await sleep(50);
    }
    throw new Error(expression + ' timed out. ' + JSON.stringify(exceptions.slice(-2)));
  };
  const mouse = (type, x, y, extra = {}) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'mouse', ...extra });
  const clickAt = async (x, y) => {
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await mouse('mousePressed', x, y);
    await mouse('mouseReleased', x, y);
  };
  const centre = (expression) => evaluate('(() => { const el = ' + expression + '; el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()');
  const click = async (expression) => { const [x, y] = await centre(expression); await clickAt(x, y); };
  const shot = async (name) => {
    if (!stills) return;
    const { data } = await page('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(stills, VIEW + '-' + THEME + '-' + name + '.png'), Buffer.from(data, 'base64'));
  };
  const key = async (name) => {
    const code = { Escape: 27 }[name];
    await page('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, code: name, windowsVirtualKeyCode: code });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code });
  };
  const learnEval = (body) => evaluate("(async () => { const { learnForTests: L } = await import('/learn.js'); const { state } = await import('/state.js'); const M = await import('/midi.js'); const roll = M.roll; " + body + ' })()');
  const inspect = () => learnEval(`const layer = document.querySelector('.learn-layer'); const rev = document.getElementById('midi-review');
    const notes = roll.getNotes(); const ghost = roll.getGhost() || []; return {
      cursor: L.follow.cursor, waiting: L.waiting || null, rollTrack: state.midiTrack, loaded: Boolean(state.midi), saveFailed: Boolean(state.saveFailed),
      pending: Boolean(M.pendingSave), review: Boolean(state.midiReview), reviewHidden: rev.hidden, reviewText: rev.textContent,
      keepSavedDisabled: document.getElementById('keep-saved').disabled, keepMineDisabled: document.getElementById('keep-mine').disabled,
      draft: notes, ghost, selected: roll.getSelected(), active: document.activeElement ? (document.activeElement.id || document.activeElement.className || document.activeElement.tagName) : null,
      marks: layer ? [...layer.children].filter((el) => !el.hidden).length : 0, found: (L.lastFound || []).map((item) => item.target.kind + ':' + item.status),
      alert: document.getElementById('alert').hidden ? '' : document.getElementById('alert').textContent, status: document.getElementById('status').textContent,
      mine: L.mineView ? JSON.parse(JSON.stringify(L.mineView)) : null, zoom: roll.getZoom(), editing: roll.editing(),
      stored: JSON.parse(localStorage.getItem('pawmusic-studio-midi-review') || '[]'),
    };`);
  const pitchAt = (list, beat) => { const note = noteAt(list, beat); return note ? (note.pitch ?? null) : null; };
  const notePoint = async (beat, pitch) => {
    await evaluate("document.getElementById('roll').scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); true");
    await sleep(80);
    for (let i = 0; i < 6; i++) {
      const point = await evaluate(`(async () => { const M = await import('/midi.js'); const roll = M.roll; const c = document.getElementById('roll'); const r = c.getBoundingClientRect();
        const notes = roll.getNotes().concat(roll.getGhost() || []); const ps = notes.map((n) => n.pitch); let low = Math.min(...ps) - 3, high = Math.max(...ps) + 3;
        if (high - low < 23) { const pad = Math.ceil((24 - (high - low)) / 2); low -= pad; high += pad; }
        const rows = Math.max(1, high - low + 1); const rh = c.clientHeight / rows; const z = roll.getZoom();
        const x = r.x + (${beat} - z.scrollBeat) * z.pxPerBeat + Math.min(8, z.pxPerBeat * 0.4); const y = r.y + (high - ${pitch} + 0.5) * rh;
        const panel = document.querySelector('section.learn'); const top = panel && !panel.hidden ? panel.getBoundingClientRect().top : innerHeight;
        return { x, y, rh, top, height: innerHeight, hit: document.elementFromPoint(x, y)?.id || document.elementFromPoint(x, y)?.tagName || null }; })()`);
      if (point.hit === 'roll' && point.y > 70 && point.y < point.top - 20) return point;
      const shift = point.y >= point.top - 20 ? point.y - (point.top - 70) : point.y - 120;
      await evaluate('window.scrollBy(0, ' + shift + '); true');
      await sleep(80);
    }
    throw new Error('Could not place the note above the Learn panel for ' + beat + ':' + pitch);
  };
  const drag = async (beat, pitch, toPitch, { hold = false } = {}) => {
    const start = await notePoint(beat, pitch);
    const endY = start.y - (toPitch - pitch) * start.rh;
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x, y: start.y });
    await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x + 1, y: endY, button: 'left', buttons: 1, pointerType: 'mouse' });
    if (!hold) await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: start.x + 1, y: endY, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
    return { x: start.x + 1, y: endY };
  };

  await until("document.querySelectorAll('.lane canvas').length >= 2 && document.querySelector('.learn-switch button') && document.getElementById('midi-track')?.value");
  await sleep(500);
  // The musician's own view: the pad track, its roll, a selected note and the roll scrollbar focused.
  await click("[...document.querySelectorAll('.track-name')].find((el) => el.textContent.trim() === 'pad')");
  await until("(async () => { const { state } = await import('/state.js'); return state.selected === 'pad'; })()");
  // On a phone, picking a track brings its Channel up as a sheet over the page: the musician closes it
  // before going on to anything behind it.
  if (VIEW === 'phone') {
    await until("Boolean(document.querySelector('.paw-sheet:not([hidden])'))");
    await sleep(600);
    await click("document.querySelector('.paw-sheet:not([hidden]) .sheet-close button')");
    await until("!document.querySelector('.paw-sheet:not([hidden])')");
  }
  await evaluate("(() => { const sel = document.getElementById('midi-track'); sel.value = 'pad'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
  await until("(async () => { const { state } = await import('/state.js'); return state.midiTrack === 'pad' && Boolean(state.midi); })()");
  await evaluate("(async () => { const { roll } = await import('/midi.js'); roll.setZoom(2); roll.setScroll(2); roll.selectNotes([roll.getNotes()[0]]); document.getElementById('roll-scroll').focus(); return true; })()");
  await sleep(200);

  // Learn on, from the musician's pad view.
  await click("document.querySelector('.learn-switch button')");
  await until("document.documentElement.hasAttribute('data-learn') && (async () => (await import('/learn.js')).learnForTests.enabled)()");
  await sleep(300);
  const padView = await learnEval('return L.mineView ? JSON.parse(JSON.stringify(L.mineView)) : null;');
  assert.equal(padView?.selected, 'pad');
  assert.equal(padView?.midiTrack, 'pad');

  const edit1Notes = read0.to_json.notes.map((note) => { const out = noteJson(note); if (out.beat === 0) out.pitch = 70; return out; });
  const edit1 = await action('midi', { id: 'glass', track: 'keys', notes: edit1Notes, cc: read0.to_json.cc, wheel: read0.to_json.wheel, ticks_per_beat: read0.to_json.ticks_per_beat, beforeNotes: read0.inspect.note_count, base: read0.file_sha }, 'Lift the opening keys note so it leans into the pad.');
  assert.equal(edit1.written, true);
  assert.match(edit1.file_sha, /^[0-9a-f]{64}$/);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); const { state } = await import('/state.js'); const layer = document.querySelector('.learn-layer'); const last = L.steps.at(-1); return Boolean(last) && last.action === 'midi' && last.outcome === 'applied' && state.midiTrack === 'keys' && state.selected === 'keys' && Boolean(state.midi) && !L.waiting && (L.lastFound || []).some((item) => item.target.kind === 'notes' && item.status === 'visible') && Boolean(layer) && [...layer.children].some((el) => !el.hidden); })()", 20000);
  await sleep(500);
  const afterStep = await inspect();
  assert.equal(afterStep.rollTrack, 'keys', 'Learn opens the edited roll track');
  assert.equal(afterStep.mine?.selected, 'pad', 'Learn own move leaves the musician saved view on pad');
  assert.equal(afterStep.mine?.midiTrack, 'pad');

  // The musician sets a zoomed, scrolled keys roll and drags a note two semitones up. The pending save
  // meets a real agent edit of the same note; its refusal opens the review.
  // The script stands in for the musician's hand here. A hand on the roll stops Learn moving it; without
  // saying so, a settling look at the step could pan the roll back to its note under the drags below.
  await learnEval('L.userMoved = true; roll.setZoom(2); roll.setScroll(4); roll.clearSelection(); return true;');
  const drag8 = await drag(8, 69, 71, { hold: true });
  await sleep(100);
  const heldDraft = await inspect();
  assert.equal(heldDraft.editing, true, 'the first note drag is held');
  assert.equal(pitchAt(heldDraft.draft, 8), 71);
  assert.equal(heldDraft.pending, false, 'a held drag is not a pending save yet');
  const edit2Notes = edit1Notes.map((note) => ({ ...note, ...(note.beat === 8 ? { pitch: 70 } : {}) }));
  const edit2 = await action('midi', { id: 'glass', track: 'keys', notes: edit2Notes, cc: edit1.cc || read0.to_json.cc, wheel: edit1.wheel || read0.to_json.wheel, ticks_per_beat: read0.to_json.ticks_per_beat, beforeNotes: 8, base: edit1.file_sha }, 'Lift the bar 3 keys note to meet the pad.');
  assert.equal(edit2.written, true);
  // The edit is read from the save Studio sends, not from its pending save: a song reload that waited for
  // the held note sends it the moment the note is released, so it may no longer be pending when read.
  await evaluate("(() => { const send = window.fetch; window.__noteSaves = []; window.fetch = (url, init) => { if (url === '/api/midi' && init?.method === 'POST') window.__noteSaves.push(JSON.parse(init.body)); return send(url, init); }; return true; })()");
  assert.equal((await inspect()).pending, false, 'a held drag stays unsaved while the agent edit arrives');
  await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: drag8.x, y: drag8.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
  await until('window.__noteSaves.length > 0', 10000);
  const sent = await evaluate('window.__noteSaves[0]');
  assert.equal(noteAt(sent.notes, 8)?.pitch, 71, 'the released drag is a note edit that Studio sends: ' + JSON.stringify(sent));
  assert.equal(sent.notes.length, 8);
  assert.equal(sent.base, edit1.file_sha, 'the sent edit names the version it was edited from');
  await until("(async () => { const { state } = await import('/state.js'); return Boolean(state.midiReview); })()", 12000);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); const last = L.steps.at(-1); return Boolean(last) && last.action === 'midi' && last.outcome === 'applied' && L.follow.cursor === last.key; })()", 12000);
  await sleep(900);
  report.checks.conflict = await inspect();
  await shot('1-conflict');
  const c = report.checks.conflict;
  assert.equal(c.review, true);
  assert.equal(c.reviewHidden, false);
  assert.equal(c.pending, false);
  assert.equal(pitchAt(c.draft, 8), 71, 'the draft stays in the roll');
  assert.equal(pitchAt(c.ghost, 8), 70, 'the saved agent note is dashed under it');
  assert.equal(c.selected.length, 1);
  assert.equal(c.selected[0].pitch, 71, 'the dragged note stays selected');
  assert.equal(c.active, 'roll', 'focus stays on the roll, not stolen by Learn or the review');
  assert.match(c.alert, /Not saved:.*choose which to keep below the roll/);
  assert.match(c.reviewText, /Keep my (edit|bar 3)/);
  assert.equal(c.keepSavedDisabled, false);
  assert.equal(c.keepMineDisabled, false);
  assert.equal(c.marks, 0, 'Learn does not mark or reveal under an unresolved review: ' + JSON.stringify(c));
  assert.doesNotMatch(c.status, /Reloading|Loading the song/);
  assert.equal(c.stored.length, 1);
  assert.equal(pitchAt(c.stored[0].notes, 8), 71, 'the refused draft is kept for the review, not sent again');
  const diskConflict = await disk();
  const journalConflict = await journal();
  report.checks.conflictDisk = { disk: diskConflict, midiEdits: journalConflict.entries.filter((entry) => entry.kind === 'midi_edit').map((entry) => ({ actor: entry.actor, target: entry.target })), savedPitch: pitchAt(edit2Notes, 8) };
  assert.equal(report.checks.conflictDisk.midiEdits.length, 2);
  assert.ok(report.checks.conflictDisk.midiEdits.every((entry) => entry.actor === 'agent'));
  assert.equal(pitchAt((await savedKeys()).to_json.notes.map((n) => ({ beat: n.start_beat, pitch: n.pitch })), 8), 70);

  // The agent asks for the read-only review of its notes and the draft: Learn lists it as a read, writes nothing.
  const reviewArgs = { id: 'glass', track: 'keys', notes: (await savedKeys()).to_json.notes.map(noteJson), base: edit2.file_sha };
  const reviewRead = await action('midi.review', reviewArgs, 'Check which notes either choice would keep.');
  assert.equal(reviewRead.base_found, true);
  assert.equal('written' in reviewRead, false, 'the review is read-only');
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); const last = L.steps.at(-1); return Boolean(last) && last.action === 'midi.review' && L.follow.cursor === last.key && last.outcome === 'read'; })()", 12000);
  await sleep(600);
  report.checks.readReview = await learnEval("const last = L.steps.at(-1); return { title: last.title, outcome: last.outcome, readOnly: last.readOnly, family: last.family, changes: last.changes.length, what: last.what, heading: document.querySelector('.learn-heading')?.textContent || '', cardWhat: document.querySelector('.learn-what')?.textContent || '', outcomeText: document.querySelector('.learn-outcome')?.textContent || '', marks: document.querySelectorAll('.learn-layer > :not([hidden])').length, reviewHidden: document.getElementById('midi-review').hidden, review: Boolean(state.midiReview), draft: roll.getNotes(), disclaimer: last.why?.kind };");
  const rr = report.checks.readReview;
  assert.equal(rr.outcome, 'read');
  assert.equal(rr.readOnly, true);
  assert.equal(rr.title, 'Read review of notes for keys');
  assert.equal(rr.changes, 0);
  assert.equal(rr.what, 'Nothing changed. Reading leaves the song as it is.');
  assert.match(rr.heading, /Read only/);
  assert.match(rr.heading, /Read review of notes for keys/);
  assert.match(rr.cardWhat, /Nothing changed\. Reading leaves the song as it is\./);
  assert.equal(rr.reviewHidden, false);
  assert.equal(rr.review, true);
  assert.equal(pitchAt(rr.draft, 8), 71);
  assert.equal((await disk()).hash, diskConflict.hash, 'the review action leaves every song file untouched');
  assert.equal((await journal()).entries.length, journalConflict.entries.length, 'the review action writes no journal entry');

  // A new agent note edit on the reviewed track lands while the review is open: the review takes it in
  // place, the draft stays, Learn keeps waiting and the song is not reloaded under the musician.
  await evaluate(`(() => { window.__reviewWatch = { status: [], hidden: [] }; const st = document.getElementById('status'); const rev = document.getElementById('midi-review');
    new MutationObserver(() => window.__reviewWatch.status.push(st.textContent)).observe(st, { childList: true, characterData: true, subtree: true });
    new MutationObserver(() => window.__reviewWatch.hidden.push(rev.hidden)).observe(rev, { attributeFilter: ['hidden'] }); return true; })()`);
  const edit3Notes = edit2Notes.map((note) => ({ ...note, ...(note.beat === 12 ? { pitch: 72 } : {}) }));
  const edit3 = await action('midi', { id: 'glass', track: 'keys', notes: edit3Notes, cc: read0.to_json.cc, wheel: read0.to_json.wheel, ticks_per_beat: read0.to_json.ticks_per_beat, beforeNotes: 8, base: edit2.file_sha }, 'Lift the bar 4 keys note for the answer phrase.');
  assert.equal(edit3.written, true);
  await until("(async () => { const { learnForTests: L } = await import('/learn.js'); const last = L.steps.at(-1); return Boolean(last) && last.action === 'midi' && L.follow.cursor === last.key; })()", 15000);
  await until("(async () => { const { roll } = await import('/midi.js'); return (roll.getGhost() || []).some((note) => note.beat === 12 && note.pitch === 72); })()", 12000);
  await sleep(1000);
  report.checks.agentEdit = await inspect();
  report.checks.agentEdit.watch = await evaluate('window.__reviewWatch');
  await shot('2-agent-edit');
  const a = report.checks.agentEdit;
  assert.equal(a.review, true);
  assert.equal(a.reviewHidden, false);
  assert.equal(pitchAt(a.draft, 8), 71, 'the draft edit is kept in the solid notes');
  assert.equal(pitchAt(a.draft, 12), 72, 'the separate agent edit rolls into the solid notes as a kept edit');
  assert.equal(pitchAt(a.stored[0].notes, 12), 69, 'the stored draft keeps only the musician edit');
  assert.equal(pitchAt(a.ghost, 12), 72, 'the dashed saved notes follow the newest file');
  assert.equal(a.selected.length, 1);
  assert.equal(a.selected[0].pitch, 71);
  assert.ok(a.marks > 0, 'the separate applied edit is marked on the review roll: ' + JSON.stringify({ marks: a.marks, found: a.found }));
  assert.ok(a.found.includes('notes:visible'));
  assert.equal(a.active, 'roll', 'the mark takes no focus from the review roll');
  assert.equal(a.watch.hidden.includes(true), false, 'the review stayed open while the agent edit arrived');
  assert.ok(!a.watch.status.some((text) => /Reloading|Loading the song/.test(text)), 'the song did not reload under the review: ' + JSON.stringify(a.watch.status));
  const diskAfterAgent = await disk();
  assert.notEqual(diskAfterAgent.hash, diskConflict.hash);
  const journalAfterAgent = await journal();
  assert.equal(journalAfterAgent.entries.filter((entry) => entry.kind === 'midi_edit' && entry.actor === 'agent').length, 3);
  assert.equal(journalAfterAgent.entries.filter((entry) => entry.kind === 'midi_edit' && entry.actor !== 'agent').length, 0);

  // A gesture held while another agent edit arrives: the review updates its dashed notes but leaves the
  // held draft alone; on release the musician's moved note stays selected and the saved edits roll in.
  const held = await drag(16, 69, 70, { hold: true });
  await sleep(120);
  const during = await inspect();
  assert.equal(during.editing, true, 'the note drag is held');
  assert.equal(pitchAt(during.draft, 16), 70);
  const edit4Notes = edit3Notes.map((note) => ({ ...note, ...(note.beat === 20 ? { pitch: 73 } : {}) }));
  const edit4 = await action('midi', { id: 'glass', track: 'keys', notes: edit4Notes, cc: read0.to_json.cc, wheel: read0.to_json.wheel, ticks_per_beat: read0.to_json.ticks_per_beat, beforeNotes: 8, base: edit3.file_sha }, 'Lift the bar 6 keys note while the musician drags.');
  assert.equal(edit4.written, true);
  await until("(async () => { const { roll } = await import('/midi.js'); return (roll.getGhost() || []).some((note) => note.beat === 20 && note.pitch === 73); })()", 12000);
  await sleep(700);
  report.checks.held = await inspect();
  await shot('3-held');
  const h = report.checks.held;
  assert.equal(h.editing, true);
  assert.equal(h.review, true);
  assert.equal(h.reviewHidden, false);
  assert.equal(pitchAt(h.draft, 16), 70, 'the held draft is not replaced or rolled in yet');
  assert.equal(pitchAt(h.draft, 20), 69, 'the new saved edit waits for the gesture to finish');
  assert.equal(pitchAt(h.ghost, 20), 73, 'the dashed saved notes still show the agent edit at once');
  assert.equal(h.stored[0].notes.find((note) => note.beat === 16).pitch, 69, 'the uncommitted drag is not stored as a draft yet');
  assert.equal(h.marks, 0);
  assert.doesNotMatch(h.status, /Reloading|Loading the song/);
  await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: held.x, y: held.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
  await until("(async () => { const { roll } = await import('/midi.js'); const notes = roll.getNotes(); const saved = localStorage.getItem('pawmusic-studio-midi-review') || '[]'; const stored = JSON.parse(saved); return !roll.editing() && notes.some((note) => note.beat === 16 && note.pitch === 70) && notes.some((note) => note.beat === 20 && note.pitch === 73) && stored.length === 1 && stored[0].notes.some((note) => note.beat === 16 && note.pitch === 70); })()", 12000);
  await sleep(700);
  report.checks.released = await inspect();
  await shot('4-released');
  const r = report.checks.released;
  assert.equal(r.review, true);
  assert.equal(r.reviewHidden, false);
  assert.equal(r.editing, false);
  assert.equal(pitchAt(r.draft, 8), 71);
  assert.equal(pitchAt(r.draft, 12), 72, 'the agent saved edit rolls into the review draft');
  assert.equal(pitchAt(r.draft, 16), 70, 'the gesture edit is kept');
  assert.equal(pitchAt(r.draft, 20), 73);
  assert.deepEqual(r.selected.map((note) => [note.beat, note.pitch]), [[16, 70]], 'the selected note survives the review roll-in');
  assert.equal(r.active, 'roll', 'focus stays on the roll');
  assert.equal(pitchAt(r.stored[0].notes, 16), 70);
  assert.equal(r.marks, 0);
  const diskReleased = await disk();
  const savedReleased = (await savedKeys()).to_json.notes.map(noteJson);
  report.checks.releasedDisk = { hash: diskReleased.hash, notes: savedReleased.map((note) => ({ beat: note.beat, pitch: note.pitch })), journal: (await journal()).entries.filter((entry) => entry.kind === 'midi_edit').map((entry) => ({ actor: entry.actor, target: entry.target })) };
  assert.equal(pitchAt(savedReleased, 8), 70, 'the pending draft is not on disk');
  assert.equal(pitchAt(savedReleased, 12), 72);
  assert.equal(pitchAt(savedReleased, 16), 69, 'the released gesture is only a draft, not written');
  assert.equal(pitchAt(savedReleased, 20), 73);
  assert.equal(report.checks.releasedDisk.journal.length, 4);
  assert.ok(report.checks.releasedDisk.journal.every((entry) => entry.actor === 'agent'));

  // Unresolved review, selection and focus, and Escape/Back restoration: Learn returns the musician's
  // view without closing the review, replacing the draft or touching disk or journal.
  const expected = await learnEval("return JSON.parse(JSON.stringify(L.mineView));");
  assert.equal(expected.midiTrack, 'keys');
  assert.ok(expected.selectedNotes.some((note) => note.beat === 16 && note.pitch === 70), 'the saved view keeps the selected moved note');
  const reviewText = r.reviewText;
  const perturb = async () => evaluate("(async () => { const { roll } = await import('/midi.js'); roll.setZoom(1); roll.setScroll(0); roll.selectNotes([roll.getNotes().find((note) => note.beat === 0)]); document.getElementById('roll-scroll').focus(); window.scrollTo(0, 0); return true; })()");
  await perturb();
  await sleep(200);
  const beforeEscape = await inspect();
  assert.notEqual(beforeEscape.zoom.zoom, expected.zoom);
  assert.ok(Math.abs(beforeEscape.zoom.scrollBeat - expected.roll) > 0.1 || beforeEscape.selected[0]?.beat !== 16);
  await key('Escape');
  await sleep(900);
  const escaped = await inspect();
  report.checks.escape = { expected, now: escaped };
  await shot('5-escape');
  assert.equal(escaped.review, true, 'Escape (Back to my view) leaves the unresolved review open');
  assert.equal(escaped.reviewHidden, false);
  assert.equal(escaped.reviewText, reviewText);
  assert.equal(escaped.zoom.zoom, expected.zoom, 'Escape restores the roll zoom');
  assert.ok(Math.abs(escaped.zoom.scrollBeat - expected.roll) < 0.05, 'Escape restores the roll pan');
  assert.deepEqual(escaped.selected.map((note) => [note.beat, note.pitch]), expected.selectedNotes.map((note) => [note.beat, note.pitch]), 'Escape restores the note selection');
  assert.equal(escaped.active, expected.focus?.id || null, 'Escape restores focus');
  assert.equal(Math.round(escaped.mine?.y ?? 0), Math.round(expected.y));
  assert.equal(pitchAt(escaped.stored[0].notes, 16), 70);
  assert.equal(escaped.marks, 0);
  assert.equal((await disk()).hash, diskReleased.hash, 'Escape writes no song file');
  const journalEscape = await journal();
  assert.equal(journalEscape.entries.filter((entry) => entry.kind === 'midi_edit').length, 4);
  await perturb();
  await sleep(200);
  const backButton = await centre("[...document.querySelectorAll('.learn-tools button')].find((el) => el.textContent.trim() === 'Back to my view')");
  await clickAt(backButton[0], backButton[1]);
  await sleep(900);
  const backed = await inspect();
  report.checks.back = { expected, now: backed };
  await shot('6-back');
  assert.equal(backed.review, true, 'Back to my view leaves the unresolved review open');
  assert.equal(backed.reviewHidden, false);
  assert.equal(backed.zoom.zoom, expected.zoom);
  assert.ok(Math.abs(backed.zoom.scrollBeat - expected.roll) < 0.05);
  assert.deepEqual(backed.selected.map((note) => [note.beat, note.pitch]), expected.selectedNotes.map((note) => [note.beat, note.pitch]));
  assert.equal(backed.active, expected.focus?.id || null);
  assert.equal(pitchAt(backed.stored[0].notes, 16), 70);
  assert.equal((await disk()).hash, diskReleased.hash, 'Back writes no song file');
  assert.equal((await journal()).entries.filter((entry) => entry.kind === 'midi_edit').length, 4);

  report.exceptions = exceptions.map((item) => item.exception?.description || item.text);
  if (stills) await writeFile(join(stills, VIEW + '-' + THEME + '-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.checks, null, 1));
  assert.deepEqual(report.exceptions, [], 'the page threw no exceptions');
  console.log('PASS Learn alongside real MIDI review: pending save conflict, read-only review step, agent edit, held gesture, selection/focus, Escape/Back, disk and journal');
} catch (error) {
  process.exitCode = 1;
  console.error(error);
} finally {
  await mcp?.close?.();
  if (browser && browser.exitCode === null) {
    const gone = new Promise((resolve) => browser.once('exit', resolve));
    browser.kill();
    await Promise.race([gone, sleep(2000)]);
  }
  await studio?.close?.();
  await cleanup(tmp).catch(() => {});
}
