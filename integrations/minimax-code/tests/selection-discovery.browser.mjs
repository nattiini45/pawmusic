// Run explicitly with Node 22+ and Chrome or Edge: node tests/selection-discovery.browser.mjs
// A fresh agent that knows nothing but what the connected pawmusic connector advertises edits exactly the
// notes the musician highlighted in the open Studio, checks the saved MIDI and Undo, and is refused, with
// nothing written, for every malformed, misplaced, stale, moved, ambiguous or unavailable target.
// Synthetic MIDI only. Set PAWMUSIC_WIRE_LOG to a file to keep the redacted JSON-RPC wire and disk record.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const tmp = await tempDir('paw-selection-discovery-');
const dir = join(tmp, 'song');
const keys = [
  ...Array.from({ length: 16 }, (_, beat) => ({ beat, dur: 0.5, pitch: 60 + (beat % 4) * 2, vel: 96, ch: 0, track: 0 })),
  { beat: 13, dur: 0.5, pitch: 72, vel: 80, ch: 1, track: 0 },
];
const wire = [];
const record = [];
let studio;
let mcp;
let browser;
const redact = (value) => JSON.parse(JSON.stringify(value ?? null).split(tmp).join('<tmp>').replace(/"[^"]*paw-selection-discovery-[^"]*"/g, '"<tmp>"')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<tab>').replace(/"[0-9a-f]{8}-\d+"/g, '"<load>"'));
try {
  await makeSong({ python: findPython(), root: dir, bars: 4, tracks: [
    { id: 'bass', notes: [{ beat: 0, dur: 4, pitch: 36, vel: 100, ch: 0, track: 0 }, { beat: 8, dur: 4, pitch: 38, vel: 100, ch: 0, track: 0 }] },
    { id: 'keys', notes: keys },
    { id: 'tgt', notes: Array.from({ length: 8 }, (_, i) => ({ beat: i * 4, dur: 3.9, pitch: 69, vel: 100, ch: 0, track: 0 })) },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  mcp = startMcp({ mcpData: studio.dataDir });
  const rpc = async (method, params) => {
    const res = await mcp.request(method, params);
    wire.push({ method, params: redact(params), response: redact(res.result ?? res.error) });
    return res;
  };
  const tool = async (name, args) => {
    const res = await rpc('tools/call', { name, arguments: args });
    const text = res.result.content[0].text;
    let data = null;
    try { data = JSON.parse(text); } catch { /* an error message */ }
    return { isError: res.result.isError, text, data, code: res.result.structuredContent?.error?.code };
  };

  const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fresh-agent', version: '1' } });
  // Setup, not discovery: give keys controllers and bends inside and outside bar 3 with an explicit write.
  const seed = await tool('studio_action', { action: 'midi', args: { id: 'demo', track: 'keys', beforeNotes: keys.length, ticks_per_beat: 960, notes: keys,
    cc: [{ beat: 2, ch: 0, track: 0, control: 1, value: 40 }, { beat: 9.5, ch: 0, track: 0, control: 1, value: 70 }, { beat: 14, ch: 0, track: 0, control: 11, value: 100 }],
    wheel: [{ beat: 3, ch: 0, track: 0, pitch: 1200 }, { beat: 10.25, ch: 0, track: 0, pitch: -2000 }] } });
  assert.equal(seed.isError, false, seed.text);

  // 1. Discovery: only what the connector advertises.
  const instructions = init.result.instructions || '';
  assert.match(instructions, /get\.context/, 'the server instructions name the selection read');
  assert.match(instructions, /\blive\b/, 'the server instructions name the binding');
  const tools = (await rpc('tools/list', {})).result.tools;
  const actionTool = tools.find((t) => t.name === 'studio_action');
  assert.match(actionTool.description, /get\.context/, 'studio_action advertises the selection read');
  const wholeTrack = tools.find((t) => t.name === 'studio_write_midi');
  assert.match(wholeTrack.description, /never bound|not bound/i, 'studio_write_midi says it is not selection-scoped');
  const listed = await tool('studio_action', { action: 'list' });
  const guide = listed.data.selection;
  assert.ok(guide && typeof guide === 'object', 'list advertises how to edit the selection: ' + listed.text.slice(0, 300));
  for (const key of ['read', 'binding', 'unavailable', 'edit', 'undo', 'commands', 'refusals', 'steps']) assert.ok(guide[key], 'selection guide names ' + key);
  const act = (action, args) => tool('studio_action', { action, args });
  const read = (id) => act(guide.read, { id });
  const record_ = (label, extra) => record.push({ label, ...redact(extra) });

  const midiOf = async (track) => (await act(guide.edit.read, { id: 'demo', track })).data.to_json;
  const snapshot = async () => ({
    revision: (await act('get.song', { id: 'demo' })).data.revision,
    keys: await midiOf('keys'),
    bass: await midiOf('bass'),
    journal: (await act('get.journal', { id: 'demo' })).data.entries.length,
  });
  const unchanged = async (before, label) => {
    const now = await snapshot();
    assert.equal(now.revision, before.revision, label + ': song on disk unchanged');
    assert.deepEqual(now.keys, before.keys, label + ': keys MIDI unchanged');
    assert.deepEqual(now.bass, before.bass, label + ': bass MIDI unchanged');
    assert.equal(now.journal, before.journal, label + ': no journal entry');
    record_(label, { revision: now.revision, journal: now.journal });
  };
  // Build the complete edit from the guide alone: every event kept, only the selected notes changed.
  const toPayload = (note) => Object.fromEntries(Object.entries(guide.edit.noteFields).map(([to, from]) => [to, note[from]]));
  const inScope = (live) => (note) => (live.notes.length
    ? live.notes.some((want) => Object.keys(guide.edit.noteFields).every((key) => want[key] === note[key]))
    : note.beat >= live.startBeat && note.beat < live.endBeat);
  const editArgs = (midi, live, change) => {
    const notes = midi.notes.map(toPayload);
    const hit = inScope(live);
    const args = { id: 'demo', track: live.track, notes: notes.map((n) => (hit(n) ? change(n) : n)) };
    for (const [to, from] of Object.entries(guide.edit.keep)) args[to] = midi[from];
    args[guide.edit.count] = midi.notes.length;
    args[guide.binding] = live;
    return args;
  };

  // 2. Unavailable: Studio is not open, so there is no binding and a write with none is refused.
  const closed = (await read('demo')).data;
  assert.equal(closed[guide.binding], null, 'no binding while Studio is closed');
  assert.ok(closed[guide.unavailable]?.length, 'the read says why: ' + JSON.stringify(closed));
  const start = await snapshot();
  const noBinding = await act(guide.edit.action, { ...editArgs(start.keys, { track: 'keys', notes: [], startBeat: 0, endBeat: 0 }, (n) => n), [guide.binding]: closed[guide.binding] });
  assert.equal(noBinding.isError, true, 'a null binding is refused, never written unbound');
  await unchanged(start, 'unavailable: Studio closed, live null');

  // 3. The musician opens Studio, picks keys and highlights notes in bar 3.
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--no-sandbox', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const connected = new Set();
  const exceptions = [];
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.method === 'Network.responseReceived' && item.params.response.status === 200
          && item.params.response.url.startsWith(studio.base + '/api/session/next?')) connected.add(item.sessionId);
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
      if (item.error) reject(new Error(item.error.message));
      else resolve(item.result);
    });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  // Omitting the option lets Chromium create the first window (and reopen the last one).
  const open = async ({ newWindow } = {}) => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', newWindow });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    await page('Runtime.enable');
    await page('Network.enable', { maxPostDataSize: 0 });
    await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await page('Page.navigate', { url: studio.base + '/dashboard' });
    // Rendering the song header and registering with the session broker are independent.
    // Wait for this specific window to finish its first successful control poll.
    for (let i = 0; i < 900 && !connected.has(sessionId); i++) await sleep(100);
    assert.ok(connected.has(sessionId), 'Studio control poll before reading the live selection');
    const evaluate = async (expression) => {
      const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
      return res.result.value;
    };
    const until = async (expression, label = expression, attempts = 250) => {
      for (let i = 0; i < attempts; i++) {
        if (await evaluate(expression).catch(() => false)) return;
        await sleep(100);
      }
      throw new Error(label + ' timed out. ' + JSON.stringify(exceptions));
    };
    const mouse = async (type, x, y) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'mouse' });
    const click = async (selector) => {
      const [x, y] = await evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()');
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await mouse('mousePressed', x, y);
      await mouse('mouseReleased', x, y);
    };
    return { page, evaluate, until, mouse, click, targetId };
  };
  const tab = await open();
  const loaded = "document.querySelector('#song-line')?.textContent.includes('BPM') && document.querySelectorAll('.lane canvas').length >= 2";
  await tab.until(loaded, 'ready Studio project', 900);
  await sleep(600);
  await tab.click('.track[data-track="keys"] .track-name');
  await tab.until("document.querySelector('#midi-track')?.value === 'keys'", 'keys roll');
  await sleep(500);
  const marquee = async (from, to) => {
    const box = await tab.evaluate('(async () => { const { roll } = await import("/midi.js"); const c = document.getElementById("roll"); c.scrollIntoView({ block: "center" }); const r = c.getBoundingClientRect(); const z = roll.getZoom(); return { left: r.left, top: r.top, height: r.height, px: z.pxPerBeat, first: z.scrollBeat }; })()');
    const xAt = (beat) => box.left + (beat - box.first) * box.px;
    await tab.page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: xAt(from), y: box.top + 3 });
    await tab.mouse('mousePressed', xAt(from), box.top + 3);
    for (let i = 1; i <= 6; i++) await tab.mouse('mouseMoved', xAt(from + ((to - from) * i) / 6), box.top + 3 + ((box.height - 6) * i) / 6);
    await tab.mouse('mouseReleased', xAt(to), box.top + box.height - 3);
    await sleep(400);
  };
  await marquee(7.8, 11.8);

  // 4. Read the selection and use the advertised binding as is.
  let ctx = (await read('demo')).data;
  const live = ctx[guide.binding];
  assert.ok(live && typeof live === 'object', 'a usable selection comes with a ready binding: ' + JSON.stringify(ctx[guide.unavailable]));
  assert.equal(live.track, 'keys');
  assert.equal(live.notes.length, 4, 'the four highlighted notes are bound');
  record_('binding read from get.context', { live: { ...live, tab: '<tab>' } });

  // 5. Commands: bound only where get.commands offers the advertised fields; this build offers none.
  const operations = (await act('get.commands', {})).data;
  const list = Object.entries(operations).map(([name, schema]) => ({ name, ...schema }));
  assert.ok(list.length, 'get.commands lists operations: ' + JSON.stringify(Object.keys(operations)));
  const bindable = list.filter((op) => guide.commands.requires.every((field) => Object.hasOwn(op.properties || {}, field)));
  record_('bindable commands on this build', { bindable: bindable.map((op) => op.name) });
  const before = await snapshot();
  if (!bindable.length) {
    const render = list.find((op) => Object.hasOwn(op.properties || {}, 'start-bar'));
    const refused = await act('command', { operation: render.name, id: 'demo', fields: { 'start-bar': live.startBar, 'end-bar': live.endBar }, [guide.binding]: live });
    assert.equal(refused.isError, true, 'an operation the guide does not list as bindable is refused, not run');
    assert.equal(refused.code, 'live_unsupported', refused.text);
    await unchanged(before, 'unsupported bound command: ' + render.name);
  }

  // 6. Malformed and misplaced bindings never write, and never blame the musician.
  const notesBefore = before.keys;
  const raise = (n) => ({ ...n, pitch: n.pitch + 2 });
  const good = editArgs(notesBefore, live, raise);
  const { tab: _t, notes: _n, ...partial } = live;
  for (const [label, call, code] of [
    ['malformed: the passage without tab or notes', () => act(guide.edit.action, { ...good, [guide.binding]: { ...partial } }), 'live_binding_invalid'],
    ['malformed: binding names another track', () => act(guide.edit.action, { ...good, track: 'bass', [guide.binding]: live }), 'live_binding_invalid'],
    ['malformed: binding is true', () => act(guide.edit.action, { ...good, [guide.binding]: true }), 'live_binding_invalid'],
    ['malformed: binding is null', () => act(guide.edit.action, { ...good, [guide.binding]: null }), 'live_binding_invalid'],
    ['misplaced: binding spread into the arguments', () => { const { [guide.binding]: _l, ...rest } = good; return act(guide.edit.action, { ...rest, ...live, notes: rest.notes }); }, 'live_binding_misplaced'],
    ['misplaced: binding under another name', () => { const { [guide.binding]: _l, ...rest } = good; return act(guide.edit.action, { ...rest, binding: live }); }, 'live_binding_misplaced'],
    ['misplaced: binding beside args', () => { const { [guide.binding]: _l, ...rest } = good; return tool('studio_action', { action: guide.edit.action, args: rest, [guide.binding]: live }); }, 'live_binding_misplaced'],
    ['misplaced: binding on the whole-track tool', () => tool('studio_write_midi', { songId: 'demo', track: 'keys', notes: good.notes.map(({ track: _x, ...n }) => n), [guide.binding]: live }), 'live_unsupported'],
  ]) {
    const res = await call();
    assert.equal(res.isError, true, label + ' must be refused: ' + res.text);
    assert.equal(res.code, code, label + ': ' + res.text);
    assert.doesNotMatch(res.text, /musician changed/i, label + ' is the caller\'s mistake, not the musician\'s: ' + res.text);
    assert.ok(guide.refusals[code], 'the guide says what to do about ' + code);
    await unchanged(before, label);
  }

  // 7. One selected edit, then the saved MIDI and Undo.
  const done = await act(guide.edit.action, good);
  assert.equal(done.isError, false, done.text);
  const after = await snapshot();
  const was = notesBefore.notes.map(toPayload);
  const now = after.keys.notes.map(toPayload);
  const moved = now.filter((n, i) => JSON.stringify(n) !== JSON.stringify(was[i]));
  assert.deepEqual(moved.map((n) => [n.beat, n.pitch, n.ch]), [[8, 62, 0], [9, 64, 0], [10, 66, 0], [11, 68, 0]], 'exactly the highlighted notes moved');
  assert.equal(now.length, was.length, 'no note was deleted');
  assert.deepEqual(after.keys.cc, notesBefore.cc, 'controllers kept');
  assert.deepEqual(after.keys.wheel, notesBefore.wheel, 'bends kept');
  assert.deepEqual(after.bass, before.bass, 'the other track is untouched');
  assert.equal(after.journal, before.journal + 1, 'one journal entry');
  record_('selected edit saved', { revisionBefore: before.revision, revisionAfter: after.revision, changed: moved });
  // Studio shows the edit, so the changed notes are no longer highlighted; Undo brings the four back highlighted.
  const highlighted = async (label) => {
    const newest = Math.max(...(await act('get.journal', { id: 'demo' })).data.entries.map((entry) => entry.seq));
    await tab.until("import('/state.js').then(({ state }) => state.journalSeq >= " + newest + ' && !state.reading)', 'Studio takes journal entry ' + newest);
    await sleep(600);
    const notes = await tab.evaluate("import('/midi.js').then(({ roll }) => roll.getSelected().map((n) => [n.beat, n.pitch]).sort((a, b) => a[0] - b[0]))");
    record_(label, { highlighted: notes });
    return notes;
  };
  assert.deepEqual(await highlighted('shown after the edit'), [], 'a changed note is not highlighted in place of the one picked');
  const undone = await act(guide.undo, { id: 'demo' });
  assert.equal(undone.isError, false, undone.text);
  const back = await snapshot();
  assert.equal(back.revision, before.revision, 'Undo restores the song exactly');
  assert.deepEqual(back.keys, before.keys);
  record_('undo', { revision: back.revision });
  assert.deepEqual(await highlighted('shown after Undo'), [[8, 60], [9, 62], [10, 64], [11, 66]], 'the notes picked before the edit are highlighted again after its Undo');

  // 8. Stale, moved and ambiguous targets never write.
  // Studio asks for changes every three seconds: wait, at most twenty, until it has taken the newest
  // journal entry and offers the selection again.
  const refreshed = async () => {
    const newest = Math.max(...(await act('get.journal', { id: 'demo' })).data.entries.map((entry) => entry.seq));
    await tab.until("import('/state.js').then(({ state }) => state.journalSeq >= " + newest + ')', 'Studio takes journal entry ' + newest);
    const end = Date.now() + 20000;
    for (;;) {
      const view = (await read('demo')).data;
      if (view[guide.binding] || Date.now() > end) return view;
      await sleep(200);
    }
  };
  ctx = await refreshed();
  const fresh = ctx[guide.binding];
  assert.ok(fresh, 'the selection survives the edit and its Undo: ' + JSON.stringify(ctx[guide.unavailable]));
  const gain = await act('track.update', { id: 'demo', track: 'bass', gain_db: -3 });
  assert.equal(gain.isError, false, 'an explicit edit without a binding still works: ' + gain.text);
  await refreshed();
  let base = await snapshot();
  const stale = await act(guide.edit.action, editArgs(base.keys, fresh, raise));
  assert.equal(stale.isError, true, 'a binding read before another edit is stale');
  assert.ok(['stale_context', 'live_selection_changed'].includes(stale.code), stale.code + ' ' + stale.text);
  assert.ok(guide.refusals[stale.code]);
  await unchanged(base, 'stale: song changed after the read (' + stale.code + ')');

  ctx = (await read('demo')).data;
  const current = ctx[guide.binding];
  assert.ok(current, JSON.stringify(ctx[guide.unavailable]));
  await marquee(11.8, 14.8);
  base = await snapshot();
  const movedSel = await act(guide.edit.action, editArgs(base.keys, current, raise));
  assert.equal(movedSel.code, 'live_selection_changed', movedSel.text);
  assert.ok(guide.refusals[movedSel.code]);
  await unchanged(base, 'moved: the musician highlighted other notes after the read');

  ctx = (await read('demo')).data;
  const beforeSecond = ctx[guide.binding];
  assert.ok(beforeSecond, JSON.stringify(ctx[guide.unavailable]));
  const second = await open({ newWindow: true });
  await second.until(loaded, 'ready Studio project', 900);
  await sleep(800);
  ctx = (await read('demo')).data;
  assert.equal(ctx[guide.binding], null, 'two visible Studio windows: no binding');
  assert.ok(ctx[guide.unavailable].length, JSON.stringify(ctx));
  base = await snapshot();
  const amb = await act(guide.edit.action, editArgs(base.keys, beforeSecond, raise));
  assert.equal(amb.code, 'live_context_ambiguous', amb.text);
  assert.ok(guide.refusals[amb.code]);
  await unchanged(base, 'ambiguous: two visible Studio windows (' + ctx[guide.unavailable].join(', ') + ')');
  await send('Target.closeTarget', { targetId: second.targetId });

  // 9. An explicit whole-track edit without a binding behaves as before.
  base = await snapshot();
  const explicit = await tool('studio_write_midi', { songId: 'demo', track: 'bass', notes: [{ beat: 0, dur: 4, pitch: 36, vel: 100 }] });
  assert.equal(explicit.isError, false, explicit.text);
  assert.equal((await snapshot()).bass.notes.length, 1);
  record_('explicit studio_write_midi without a binding', { notes: 1 });

  // 10. The agent rewrites tgt with the whole-track tool, Studio reloads it, and the musician highlights three of its
  // notes, whose lengths read back from ticks as 3.9, 3.9000000000000004 and 3.8999999999999986. The guide's exact field
  // matching finds every bound note in get.midi; only those three change, the agent's earlier note stays, and one Undo
  // gives back the saved file byte for byte.
  for (let i = 0; i < 100; i++) {
    const c = (await read('demo')).data;
    if (c.song && !c.pending.loading && c.song.revision === c.disk.revision) break;
    await sleep(150);
  }
  await tab.until("[...document.querySelectorAll('.track .track-name')].some((b) => b.textContent.trim() === 'tgt')", 'tgt in the track list');
  const [tx, ty] = await tab.evaluate("(() => { const el = [...document.querySelectorAll('.track .track-name')].find((b) => b.textContent.trim() === 'tgt'); el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()");
  await tab.page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tx, y: ty });
  await tab.mouse('mousePressed', tx, ty);
  await tab.mouse('mouseReleased', tx, ty);
  await tab.until("document.querySelector('#midi-track')?.value === 'tgt'", 'tgt roll');
  const tgtFile = join(dir, 'midi', 'tgt.mid');
  const read0 = await midiOf('tgt');
  const rewrite = await tool('studio_write_midi', { songId: 'demo', track: 'tgt', notes: read0.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.start_beat === 4 ? 71 : n.pitch, vel: n.velocity, ch: n.channel })) });
  assert.equal(rewrite.isError, false, rewrite.text);
  const rewritten = await readFile(tgtFile);
  await tab.until("import('/midi.js').then(({ roll }) => roll.getNotes().some((n) => n.pitch === 71))", 'Studio shows the rewrite');
  await sleep(600);
  for (const [i, beat] of [0, 8, 16].entries()) {
    const [x, y] = await tab.evaluate(`(async () => { const { roll } = await import('/midi.js'); const c = document.getElementById('roll'); c.scrollIntoView({ block: 'center' }); const r = c.getBoundingClientRect();
      const ps = roll.getNotes().map((n) => n.pitch); let low = Math.min(...ps) - 3, high = Math.max(...ps) + 3; if (high - low < 23) { const pad = Math.ceil((24 - (high - low)) / 2); low -= pad; high += pad; }
      low = Math.max(0, low); high = Math.min(127, high); const z = roll.getZoom();
      return [r.left + (${beat} - z.scrollBeat) * z.pxPerBeat + Math.min(12, z.pxPerBeat), r.top + (high - 69 + 0.5) * (c.clientHeight / (high - low + 1))]; })()`);
    const modifiers = i ? 8 : 0;
    await tab.page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
    await tab.page('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1, modifiers });
    await tab.page('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1, modifiers });
    await sleep(250);
  }
  ctx = (await read('demo')).data;
  const tgtLive = ctx[guide.binding];
  assert.ok(tgtLive, JSON.stringify(ctx[guide.unavailable]));
  assert.deepEqual(tgtLive.notes.map((n) => n.beat), [0, 8, 16], 'the three highlighted notes are bound');
  const tgtMidi = await midiOf('tgt');
  const found = tgtMidi.notes.map(toPayload).filter(inScope(tgtLive));
  record_('tgt binding and file', { live: tgtLive.notes, file: tgtMidi.notes });
  assert.equal(found.length, 3, 'every bound note is in get.midi with the same numbers: ' + JSON.stringify({ bound: tgtLive.notes, file: tgtMidi.notes }));
  const raised = await act(guide.edit.action, editArgs(tgtMidi, tgtLive, (n) => ({ ...n, pitch: n.pitch + 1 })));
  assert.equal(raised.isError, false, raised.text);
  assert.deepEqual((await midiOf('tgt')).notes.map((n) => [n.start_beat, n.pitch]),
    [[0, 70], [4, 71], [8, 70], [12, 69], [16, 70], [20, 69], [24, 69], [28, 69]], 'all three highlighted notes raised, the agent\'s 4:71 kept');
  const tgtUndo = await act(guide.undo, { id: 'demo' });
  assert.equal(tgtUndo.isError, false, tgtUndo.text);
  assert.ok((await readFile(tgtFile)).equals(rewritten), 'one Undo restores the saved file byte for byte, 4:71 included');
  record_('tgt bound edit and undo', { raised: 3 });

  // 11. The musician moves the first highlighted note by the 1/4 snap with ArrowRight; Studio saves it at the
  // nearest tick, which reads back as 0.25 and 3.9000000000000004 while the roll keeps 0.25 and 3.9. The binding
  // carries the saved numbers, so the guide's exact matching still finds the note.
  for (let i = 0; i < 100; i++) {
    const c = (await read('demo')).data;
    if (c.song && !c.pending.loading && c.song.revision === c.disk.revision && c.live?.notes.length === 3) break;
    await sleep(150);
  }
  const [nx, ny] = await tab.evaluate(`(async () => { const { roll } = await import('/midi.js'); const c = document.getElementById('roll'); c.scrollIntoView({ block: 'center' }); const r = c.getBoundingClientRect();
    const ps = roll.getNotes().map((n) => n.pitch); let low = Math.min(...ps) - 3, high = Math.max(...ps) + 3; if (high - low < 23) { const pad = Math.ceil((24 - (high - low)) / 2); low -= pad; high += pad; }
    low = Math.max(0, low); high = Math.min(127, high); const z = roll.getZoom();
    return [r.left + (0 - z.scrollBeat) * z.pxPerBeat + Math.min(12, z.pxPerBeat), r.top + (high - 69 + 0.5) * (c.clientHeight / (high - low + 1))]; })()`);
  await tab.page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: nx, y: ny });
  await tab.mouse('mousePressed', nx, ny);
  await tab.mouse('mouseReleased', nx, ny);
  await sleep(250);
  await tab.page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await tab.page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  let movedLive = null;
  for (let i = 0; i < 100; i++) {
    const c = (await read('demo')).data;
    if (c.live?.notes.length === 1 && c.live.notes[0].beat === 0.25) { movedLive = c.live; break; }
    await sleep(150);
  }
  assert.ok(movedLive, 'the moved note is bound once Studio has saved it');
  const movedMidi = await midiOf('tgt');
  assert.equal(movedMidi.notes.map(toPayload).filter(inScope(movedLive)).length, 1, 'the moved note is in get.midi with the bound numbers: ' + JSON.stringify({ bound: movedLive.notes, file: movedMidi.notes.slice(0, 2) }));
  const movedEdit = await act(guide.edit.action, editArgs(movedMidi, movedLive, (n) => ({ ...n, pitch: n.pitch + 1 })));
  assert.equal(movedEdit.isError, false, movedEdit.text);
  assert.deepEqual((await midiOf('tgt')).notes.slice(0, 2).map((n) => [n.start_beat, n.pitch]), [[0.25, 70], [4, 71]]);
  record_('moved note bound by its saved numbers', { live: movedLive.notes });

  // 12. A click in the roll after an edit is the musician's own choice: Undo then highlights nothing.
  assert.deepEqual(await highlighted('before the click'), [], 'the edited note is no longer highlighted');
  const [ex, ey] = await tab.evaluate("(() => { const r = document.getElementById('roll').getBoundingClientRect(); return [r.right - 6, r.top + 4]; })()");
  await tab.page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ex, y: ey });
  await tab.mouse('mousePressed', ex, ey);
  await tab.mouse('mouseReleased', ex, ey);
  await sleep(1500);
  // The click drew a note. It is the musician's own step, which the agent's Undo leaves alone, so the musician takes it back.
  const drawn = async () => (await midiOf('tgt')).notes.filter((n) => n.start_beat === 31.5 && n.pitch === 82).length;
  assert.equal(await drawn(), 1, 'the click drew one note');
  await tab.click('#session-undo');
  for (let i = 0; i < 100 && (await drawn()) !== 0; i++) await sleep(150);
  assert.equal(await drawn(), 0, 'the musician\'s Undo takes back the drawn note');
  await sleep(1500);
  assert.deepEqual(await highlighted('after Undo of a change seen before the click'), [], 'a click in the roll forgets the earlier pick');

  assert.equal(exceptions.length, 0, JSON.stringify(exceptions));
  await send('Browser.close');
  console.log('PASS a fresh agent edits the musician\'s selection from discovery alone; every bad target is refused with nothing written');
} finally {
  if (process.env.PAWMUSIC_WIRE_LOG) await writeFile(process.env.PAWMUSIC_WIRE_LOG, JSON.stringify({ wire, record }, null, 2) + '\n');
  if (browser && browser.exitCode === null) {
    await Promise.race([new Promise((resolve) => browser.once('exit', resolve)), sleep(1000)]);
    if (browser.exitCode === null) browser.kill();
  }
  mcp?.close?.();
  await studio?.close();
  for (let i = 0; i < 10; i++) {
    try { await cleanup(tmp); break; } catch (error) { if (i === 9) throw error; await sleep(350); }
  }
}
