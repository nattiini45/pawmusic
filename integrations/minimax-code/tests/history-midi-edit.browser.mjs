// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/history-midi-edit.browser.mjs
// An outstanding MIDI draft coexists with a queued Studio edit, a real render completion and agent freshness.
// Undo flushes the MIDI draft first (the original order), refuses to step over a refused MIDI save, and then
// works while the review stays open. A render completion or agent reload waits for a pending Studio edit instead
// of repainting or losing it; the open review and its draft stay in place. Rejections are injected with the
// DevTools Fetch domain; everything else is the real Studio and real MCP agent on synthetic MIDI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const notes = (pitch, lane = 0) => Array.from({ length: 4 }, (_, i) => ({ beat: i * 4, dur: 1, pitch, vel: 100, ch: lane, track: 0 }));
const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });
const tmp = await tempDir('paw-history-midi-');
const dir = join(tmp, 'song');
let studio;
let mcp;
let browser;
const failures = [];
const check = (ok, message, detail) => { if (process.env.TRACE) console.error('CHECK', ok, message); if (!ok) failures.push(message + (detail ? ' ' + JSON.stringify(detail) : '')); };
const step = (message) => { if (process.env.TRACE) console.error('STEP', message); };

try {
  await makeSong({ python: findPython(), root: dir, name: 'History Midi', bpm: 100, bars: 8, tracks: [
    { id: 'drums', engine: synth('kit'), notes: notes(36, 9) },
    { id: 'bass', engine: synth('sub_bass'), notes: notes(36) },
    { id: 'keys', engine: synth('pluck'), notes: notes(60) },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'history-midi-test', version: '1' } });
  const tool = async (name, args) => {
    const res = await mcp.request('tools/call', { name, arguments: args });
    assert.equal(res.result.isError, false, res.result.content[0].text);
    return JSON.parse(res.result.content[0].text);
  };
  const agent = (action, args) => tool('studio_action', { action, args });
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const exceptions = [];
  const actions = { '/api/midi': [], '/api/track/update': [], '/api/journal': [] };
  const held = [];
  let buffer = '';
  let next = 0;
  let send;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails);
      if (item.method === 'Fetch.requestPaused') {
        const path = new URL(item.params.request.url).pathname;
        const action = (actions[path] && actions[path].shift()) || 'pass';
        const request = { requestId: item.params.requestId, sessionId: item.sessionId, path };
        if (action === 'hold') held.push(request);
        else void answer(request, action);
      }
      pending.get(item.id)?.(item);
    }
  });
  send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 30000);
    pending.set(id, (item) => {
      clearTimeout(timeout);
      pending.delete(id);
      if (item.error) reject(new Error(item.error.message));
      else resolve(item.result);
    });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const answer = ({ requestId, sessionId }, action) => {
    if (action === 'pass') return send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
    if (action && action.conflict) {
      return send('Fetch.fulfillRequest', { requestId, responseCode: 409, responseHeaders: [{ name: 'content-type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify({ error: { code: 'midi_conflict', message: 'The saved notes changed since this view was read.' } })).toString('base64') }, sessionId).catch(() => {});
    }
    return send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
  };
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Runtime.enable');
  await page('Page.enable');
  async function evaluate(expression) {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  async function until(expression, ms = 12000) {
    for (let i = 0; i < Math.ceil(ms / 100); i++) {
      if (await evaluate(expression).catch(() => false)) return true;
      await sleep(100);
    }
    return false;
  }
  async function waitNode(pred, ms = 12000) {
    for (let i = 0; i < Math.ceil(ms / 100); i++) {
      if (pred()) return true;
      await sleep(100);
    }
    return false;
  }
  const idle = async () => {
    await until('window.__paw && window.__paw.inflight === 0', 10000);
    await sleep(350);
    await evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');
  };
  async function clickExpr(expr) {
    const pt = await evaluate(`(() => { const el = ${expr}; if (!el) return null; let b = el.getBoundingClientRect(); const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); if (b.top < 0 || b.bottom > innerHeight || b.left < 0 || b.right > innerWidth || !(top === el || el.contains(top))) { el.scrollIntoView({ block: 'center', inline: 'center' }); b = el.getBoundingClientRect(); } return { x: b.x + b.width / 2, y: b.y + b.height / 2, disabled: Boolean(el.disabled), visible: b.width > 0 && b.height > 0 }; })()`);
    if (!pt || !pt.visible || pt.disabled) throw new Error('Cannot click ' + expr + ': ' + JSON.stringify(pt));
    await evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
    await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await sleep(120);
  }
  const click = (selector) => clickExpr('document.querySelector(' + JSON.stringify(selector) + ')');
  const key = async (name) => {
    const code = { ArrowDown: 40, ArrowUp: 38, ArrowRight: 39, ArrowLeft: 37 }[name];
    await page('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
  };
  const ui = () => evaluate(`(() => ({
    status: document.querySelector('#status').textContent,
    alert: document.querySelector('#alert').hidden ? '' : document.querySelector('#alert').textContent,
    drumsPressed: document.querySelector('#timeline [aria-label="Mute drums"]')?.getAttribute('aria-pressed'),
    bassPressed: document.querySelector('#timeline [aria-label="Mute bass"]')?.getAttribute('aria-pressed'),
    reviewOpen: Boolean(document.querySelector('#midi-review') && !document.querySelector('#midi-review').hidden),
    undoDisabled: document.querySelector('#session-undo')?.disabled,
    keys: document.querySelector('#roll') ? null : null,
    counts: window.__paw ? window.__paw.counts : {}
  }))()`);
  const rollState = () => evaluate("import('/midi.js').then(async (m) => { const { state } = await import('/state.js'); return { notes: m.roll.getNotes().map((n) => ({ beat: n.beat, pitch: n.pitch })), pending: Boolean(m.pendingSave), review: Boolean(state.midiReview), track: state.midiTrack, loaded: state.midi ? true : false, renderTag: state.tag, render: Boolean(state.render) }; })");
  const saved = async () => (await get(studio.base, '/api/song?id=demo&fresh=1')).data.song.tracks;

  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await page('Emulation.setTouchEmulationEnabled', { enabled: false, maxTouchPoints: 1 });
  await page('Fetch.enable', { patterns: [{ urlPattern: '*/api/midi' }, { urlPattern: '*/api/track/update' }, { urlPattern: '*/api/journal*' }] });
  await page('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__paw = { inflight: 0, counts: {} };
    const f = window.fetch;
    window.fetch = async (...a) => {
      const url = String(a[0] && a[0].url || a[0]);
      let path = url;
      try { const parsed = new URL(url, location.href); path = parsed.pathname; } catch {}
      const watched = /\\/api\\/(track|song|undo|redo|snapshot|midi|render|journal)/.test(path);
      if (watched) window.__paw.inflight += 1;
      try { return await f(...a); } finally {
        if (watched) { window.__paw.inflight -= 1; window.__paw.counts[path] = (window.__paw.counts[path] || 0) + 1; }
      }
    };
  ` });
  step("await page('Page.navigate'");
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  await until("document.querySelector('#timeline [aria-label=\"Mute keys\"]') && document.querySelector('#song-line').textContent.includes('BPM')");
  await idle();

  // Earlier edit so Undo has a target.
  step('await click(\'#timeline [aria-label="Mute drums"]\')');
  await click('#timeline [aria-label="Mute drums"]');
  await idle();
  check((await saved()).drums.mute === true, 'earlier drums mute saved');

  // Outstanding MIDI draft: select keys, move one note down through the real roll, hold its save.
  step('await click(\'button.track-name[title="Select keys"]\')');
  await click('button.track-name[title="Select keys"]');
  await until("import('/midi.js').then(async (m) => { const { state } = await import('/state.js'); return state.midiTrack === 'keys' && m.roll.getNotes().length === 4; })");
  await idle();
  await evaluate("document.querySelector('.roll-head')?.scrollIntoView({ block: 'start', behavior: 'instant' })");
  const notePoint = await evaluate("(async () => { const M = await import('/midi.js'); const c = document.getElementById('roll'); const r = c.getBoundingClientRect(); const ns = M.roll.getNotes(); const ps = ns.map((n) => n.pitch); let low = Math.min(...ps) - 3, high = Math.max(...ps) + 3; if (high - low < 23) { const pad = Math.ceil((24 - (high - low)) / 2); low -= pad; high += pad; } const rows = high - low + 1; const z = M.roll.getZoom(); return { x: r.x + (0 - z.scrollBeat) * z.pxPerBeat + Math.min(6, z.pxPerBeat / 2), y: r.y + (high - 60 + 0.5) * (c.clientHeight / rows) }; })()");
  actions['/api/midi'].push('hold');
  await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: notePoint.x, y: notePoint.y, button: 'left', buttons: 1, clickCount: 1 });
  await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: notePoint.x, y: notePoint.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(150);
  await evaluate("document.getElementById('roll').focus()");
  step("await key('ArrowDown')");
  await key('ArrowDown');
  check(await waitNode(() => held.some((r) => r.path === '/api/midi'), 5000), 'held the MIDI draft save');
  const draftAfterEdit = await rollState();
  check(held.some((r) => r.path === '/api/midi'), 'the MIDI draft is held in its save request', draftAfterEdit);
  check(draftAfterEdit.notes.some((n) => n.pitch === 59), 'the MIDI note shows the draft pitch 59', draftAfterEdit);

  // User edit in the shared queue: hold bass mute save too.
  actions['/api/track/update'].push('hold');
  step('await click(\'#timeline [aria-label="Mute bass"]\')');
  await click('#timeline [aria-label="Mute bass"]');
  check(await waitNode(() => held.some((r) => r.path === '/api/track/update'), 5000), 'held the bass mute save');

  // Start a real render. Its completion must wait for the pending edit and not erase the MIDI draft.
  step("await click('#tab-engine')");
  await click('#tab-engine');
  await until("Boolean([...document.querySelectorAll('#pane-engine button')].find((b) => b.textContent === 'Render preview'))");
  await clickExpr("[...document.querySelectorAll('#pane-engine button')].find((b) => b.textContent === 'Render preview')");
  await until("window.__paw && (window.__paw.counts['/api/render'] || 0) > 0");
  const renderHeld = await until("document.querySelector('#status').textContent.includes('Render ready: studio. It loads when this edit is saved.')", 30000);
  let now = await ui();
  check(renderHeld, 'render completion is held for the pending Studio edit while MIDI save is also pending', { now, held: held.map((r) => r.path) });
  check(now.bassPressed === 'true', 'the pending bass mute stays shown optimistically', now);

  // Header Undo must flush the MIDI draft first; it must not call /api/undo while that save is held.
  step("await click('#session-undo')");
  await click('#session-undo');
  await sleep(500);
  now = await ui();
  check((now.counts['/api/undo'] || 0) === 0, 'Undo waits for the pending MIDI save before touching history', now);
  check(now.undoDisabled === true, 'Undo shows busy while the MIDI flush is held', now);

  // Refuse the MIDI save: the review opens, Undo stops, the earlier edit is untouched.
  const midiHeld = held.find((r) => r.path === '/api/midi');
  check(Boolean(midiHeld), 'MIDI save request is still held');
  step('if (midiHeld) {');
  if (midiHeld) {
    held.splice(held.indexOf(midiHeld), 1);
    await answer(midiHeld, { conflict: true });
  }
  const reviewShown = await until("Boolean(document.querySelector('#midi-review') && !document.querySelector('#midi-review').hidden)", 10000);
  await sleep(500);
  now = await ui();
  const afterConflictState = await rollState();
  check(reviewShown && afterConflictState.review, 'a refused MIDI save opens the review while the Studio edit is pending', { afterConflictState, now });
  check((now.counts['/api/undo'] || 0) === 0, 'the refused MIDI save stops Undo before it reaches history', now);
  check((await saved()).drums.mute === true, 'the earlier drums edit is still saved after the MIDI refusal');
  check(held.some((r) => r.path === '/api/track/update'), 'the pending Studio edit request remains held', held.map((r) => r.path));
  check(afterConflictState.notes.some((n) => n.pitch === 59), 'the review keeps the musician draft pitch 59', afterConflictState);

  // Release the user edit: it saves, the render completion loads, and the review stays open with its draft.
  const trackHeld = held.find((r) => r.path === '/api/track/update');
  step('if (trackHeld) {');
  if (trackHeld) {
    held.splice(held.indexOf(trackHeld), 1);
    await answer(trackHeld, 'pass');
  }
  const ready = await until("document.querySelector('#status').textContent.includes('Render ready: studio.')", 12000);
  await idle();
  now = await ui();
  const afterRenderState = await rollState();
  check((await saved()).bass.mute === true, 'the released bass mute saved');
  check(ready && afterRenderState.render === true, 'render completion loads after the edit saves', { afterRenderState, now });
  check(now.reviewOpen && afterRenderState.review, 'render completion leaves the MIDI review open', { afterRenderState, now });
  check(afterRenderState.notes.some((n) => n.pitch === 59), 'render completion keeps the MIDI draft pitch 59', afterRenderState);

  // History works while the review stays open: Undo reverses bass mute, leaves drums and the review/draft.
  await click('#session-undo');
  await until("(window.__paw.counts['/api/undo'] || 0) === 1", 8000);
  await idle();
  now = await ui();
  const afterUndoReview = await rollState();
  check((now.counts['/api/undo'] || 0) === 1, 'Undo reaches history when the MIDI review is open with nothing pending', now);
  check((await saved()).bass.mute === false && (await saved()).drums.mute === true, 'Undo reverses the bass edit and keeps the earlier drums edit');
  check(now.reviewOpen && afterUndoReview.review && afterUndoReview.notes.some((n) => n.pitch === 59), 'Undo keeps the open MIDI review and its draft', afterUndoReview);

  // Agent freshness on another track while a user edit is pending and the review is open. The agent's write
  // waits for every page to save first, so it is made before the next edit and the page is kept from
  // reading the journal until that edit is pending.
  actions['/api/journal'].push('hold');
  check(await waitNode(() => held.some((r) => r.path === '/api/journal'), 8000), 'held the journal read');
  const beforeAgent = await rollState();
  step("const read = await agent('get.midi'");
  const read = await agent('get.midi', { id: 'demo', track: 'drums' });
  step("await tool('studio_write_midi'");
  await tool('studio_write_midi', { songId: 'demo', track: 'drums', base: read.file_sha, notes: read.to_json.notes.map((n, i) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: i === 0 ? n.pitch + 1 : n.pitch, vel: n.velocity, ch: n.channel })) });
  actions['/api/track/update'].push('hold');
  await click('#timeline [aria-label="Mute bass"]');
  check(await waitNode(() => held.some((r) => r.path === '/api/track/update'), 5000), 'held the second bass mute save');
  const journalHeld = held.find((r) => r.path === '/api/journal');
  if (journalHeld) {
    held.splice(held.indexOf(journalHeld), 1);
    await answer(journalHeld, 'pass');
  }
  const agentNoticed = await until("document.querySelector('#status').textContent.includes('Reading the agent\\'s change')", 7000);
  await sleep(600);
  now = await ui();
  const duringAgent = await rollState();
  check(agentNoticed, 'the agent freshness notification is visible while the user edit is pending', { now, beforeAgent });
  check(now.bassPressed === 'true', 'agent freshness does not repaint the pending bass mute back to the old value', now);
  check(now.reviewOpen && duringAgent.review && duringAgent.notes.some((n) => n.pitch === 59), 'agent freshness keeps the open MIDI review and draft while reload waits', duringAgent);
  step('const heldTrack = held.find');
  const heldTrack = held.find((r) => r.path === '/api/track/update');
  if (heldTrack) {
    held.splice(held.indexOf(heldTrack), 1);
    await answer(heldTrack, 'pass');
  }
  const lastSeq = (await get(studio.base, '/api/journal?id=demo')).data.entries.at(-1).seq;
  const seen = await until("import('/state.js').then(({ state }) => state.journalSeq >= " + lastSeq + ")", 12000);
  await idle();
  now = await ui();
  check(seen, 'the agent change reaches the page once the edit is saved', now);
  const afterAgent = await rollState();
  const drums = await get(studio.base, '/api/midi?id=demo&track=drums&fresh=1');
  check((await saved()).bass.mute === true, 'the user edit saves before the agent reload loads the song');
  check(drums.data.to_json.notes[0].pitch === 37, 'the agent edit is on disk');
  check(now.bassPressed === 'true', 'the saved bass mute stays shown after the agent reload', now);
  check(now.reviewOpen && afterAgent.review && afterAgent.notes.some((n) => n.pitch === 59), 'the agent reload keeps the open MIDI review and its draft', afterAgent);
  check(exceptions.length === 0, 'no page exceptions', exceptions.slice(0, 3));
} finally {
  try { await browser?.kill('SIGKILL'); } catch {}
  try { await mcp?.close?.(); } catch {}
  try { await studio?.close(); } catch {}
  try { await cleanup(tmp); } catch {}
}
assert.deepEqual(failures, [], 'history and user edit with render or agent freshness and an outstanding MIDI draft');
console.log('history-midi-edit browser: history, user edit, render and agent freshness coexist with a MIDI draft');
