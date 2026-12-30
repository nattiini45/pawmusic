// Run explicitly with Node 22+ and Chrome or Edge: node tests/context.browser.mjs
// A real dashboard and a real MCP agent: the agent reads what the musician has highlighted, makes one
// in-scope edit through the normal journaled route, and the musician's Undo in Studio reverts exactly it.
// Stale, missing and ambiguous targets are refused instead of guessed. Synthetic MIDI only.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const tmp = await tempDir('paw-context-browser-');
const dir = join(tmp, 'song');
const keys = Array.from({ length: 16 }, (_, beat) => ({ beat, dur: 0.5, pitch: 60 + (beat % 4) * 2, vel: 96, ch: 0, track: 0 }));
let studio;
let mcp;
let browser;
const log = [];
try {
  await makeSong({ python: findPython(), root: dir, bars: 4, tracks: [
    { id: 'bass', notes: [{ beat: 0, dur: 4, pitch: 36, vel: 100, ch: 0, track: 0 }] },
    { id: 'keys', notes: keys },
  ] });
  await makeSong({ python: findPython(), root: join(tmp, 'other'), bars: 2, tracks: [{ id: 'bass', notes: [{ beat: 0, dur: 2, pitch: 40, vel: 90, ch: 0, track: 0 }] }] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }, { id: 'other', dir: join(tmp, 'other') }] });
  mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'context-test', version: '1' } });
  const agent = async (action, args = {}) => {
    const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args } });
    assert.equal(res.result.isError, false, res.result.content[0].text);
    return JSON.parse(res.result.content[0].text);
  };
  const attempt = async (action, args = {}) => {
    const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args } });
    return { isError: res.result.isError, text: res.result.content[0].text };
  };
  const bind = (c) => ({ tab: c.tab.tab, songId: c.passage.songId, track: c.passage.track, startBeat: c.passage.startBeat, endBeat: c.passage.endBeat, notes: c.notes.selected, revision: c.passage.revision });
  const journalCount = async () => JSON.stringify(await agent('get.journal', { id: 'demo' })).split('midi_edit').length - 1;
  const diskNotes = async () => (await agent('get.midi', { id: 'demo', track: 'keys' })).to_json.notes
    .map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity }))
    .sort((a, b) => a.beat - b.beat || a.pitch - b.pitch);

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--no-sandbox', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const connected = new Set();
  const exceptions = [];
  const journalPolls = [];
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
      if (item.method === 'Network.requestWillBeSent' && item.params.request.url.includes('/api/journal?id=demo&since=')) journalPolls.push(Date.now());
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
  const open = async ({ newWindow, sibling } = {}) => {
    let targetId;
    if (sibling) {
      // Headless Chromium can put createTarget into a separate window even with newWindow: false.
      // Open an actual sibling tab, then assert the visibility state seen by both documents.
      const current = new Set((await send('Target.getTargets')).targetInfos.map((t) => t.targetId));
      await sibling.page('Runtime.evaluate', { expression: "void window.open('about:blank', '_blank', 'noopener')", userGesture: true });
      for (let i = 0; i < 100 && !targetId; i++) {
        const pages = (await send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page' && !current.has(t.targetId));
        assert.ok(pages.length <= 1, 'one new Studio tab');
        targetId = pages[0]?.targetId;
        if (!targetId) await sleep(100);
      }
      assert.ok(targetId, 'opened a second tab in the current window');
      await send('Target.activateTarget', { targetId });
    } else {
      ({ targetId } = await send('Target.createTarget', { url: 'about:blank', newWindow }));
    }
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
    const mouse = async (type, x, y, extra = {}) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'mouse', ...extra });
    const clickAt = async (x, y) => {
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await mouse('mousePressed', x, y);
      await mouse('mouseReleased', x, y);
    };
    const center = (selector) => evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()');
    const click = async (selector) => { const [x, y] = await center(selector); await clickAt(x, y); };
    return { page, evaluate, until, mouse, clickAt, center, click, targetId };
  };

  const tab = await open();
  const loaded = "document.querySelector('#song-line')?.textContent.includes('BPM') && document.querySelectorAll('.lane canvas').length >= 2";
  await tab.until(loaded, 'ready Studio project', 900);
  await sleep(600);

  // 1. Nothing chosen yet: Studio shows the first track by default, which is not the musician's focus.
  let ctx = await agent('get.context', { id: 'demo' });
  assert.equal(ctx.connected, true);
  assert.equal(ctx.song.id, 'demo');
  assert.match(ctx.disk.revision, /^[0-9a-f]{16}$/);
  const firstRevision = ctx.disk.revision;
  assert.deepEqual(ctx.track, { id: 'bass', chosenBy: 'default' });
  assert.equal(ctx.passage, null, 'nothing is highlighted, so there is no passage');
  assert.deepEqual(ctx.ambiguity, []);
  log.push('missing target: no passage, first track reported as a default, not a choice');

  // 2. The musician picks keys and drags a marquee over bar 3 in the piano roll.
  await tab.click('.track[data-track="keys"] .track-name');
  await tab.until("document.querySelector('#midi-track')?.value === 'keys' || document.querySelector('#notes-summary')?.textContent.startsWith('keys')", 'keys roll');
  await sleep(500);
  const marquee = async (from, to) => {
    const box = await tab.evaluate(`(async () => {
      const { roll } = await import('/midi.js');
      const canvas = document.getElementById('roll');
      canvas.scrollIntoView({ block: 'center' });
      const r = canvas.getBoundingClientRect();
      const z = roll.getZoom();
      return { left: r.left, top: r.top, width: r.width, height: r.height, px: z.pxPerBeat, first: z.scrollBeat };
    })()`);
    const xAt = (beat) => box.left + (beat - box.first) * box.px;
    await tab.page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: xAt(from), y: box.top + 3 });
    await tab.mouse('mousePressed', xAt(from), box.top + 3);
    for (let i = 1; i <= 6; i++) await tab.mouse('mouseMoved', xAt(from + ((to - from) * i) / 6), box.top + 3 + ((box.height - 6) * i) / 6);
    await tab.mouse('mouseReleased', xAt(to), box.top + box.height - 3);
  };
  await marquee(7.8, 11.8);
  await sleep(300);

  ctx = await agent('get.context', { id: 'demo' });
  assert.equal(ctx.track.id, 'keys');
  assert.equal(ctx.track.chosenBy, 'you');
  assert.equal(ctx.passage.source, 'notes');
  assert.equal(ctx.passage.track, 'keys');
  assert.deepEqual([ctx.passage.startBeat, ctx.passage.endBeat], [8, 11.5]);
  assert.deepEqual([ctx.passage.startBar, ctx.passage.endBar], [2, 2.875], 'zero-based fractional bars, end exclusive: ruler bar 3 is [2, 3)');
  assert.deepEqual(ctx.song.timeSignature, [4, 4]);
  assert.equal(ctx.notes.count, 4);
  assert.deepEqual(ctx.notes.selected.map((n) => n.beat), [8, 9, 10, 11]);
  assert.equal(ctx.notes.label, 'bar 3 beat 1 to bar 3 beat 4.5');
  assert.deepEqual(ctx.ambiguity, []);
  log.push('real selection: keys, bar 3, 4 notes, chosen by the musician');

  // 3. One in-scope edit: raise exactly the highlighted notes a whole step, through the normal MIDI route.
  const before = await diskNotes();
  const plan = (current, context) => {
    const wanted = context.notes.selected;
    const hits = wanted.map((w) => current.findIndex((n) => n.beat === w.beat && n.pitch === w.pitch && n.dur === w.dur && n.vel === w.vel));
    if (hits.some((i) => i < 0)) return { refused: 'stale: a highlighted note is no longer on disk as shown' };
    return { notes: current.map((n, i) => (hits.includes(i) ? { ...n, pitch: n.pitch + 2 } : n)) };
  };
  const fresh = await agent('get.context', { id: 'demo' });
  assert.equal(fresh.disk.revision, ctx.disk.revision, 'nothing changed between read and write');
  assert.equal(fresh.passage.revision, fresh.disk.revision, 'the view the agent read is the song on disk');
  assert.deepEqual(fresh.ambiguity, []);
  const edit = plan(before, fresh);
  assert.ok(edit.notes, edit.refused);
  const midi = await agent('get.midi', { id: 'demo', track: 'keys' });
  const midiArgs = (notes, c) => ({ id: 'demo', track: 'keys', beforeNotes: before.length, ticks_per_beat: midi.to_json.ticks_per_beat, cc: midi.to_json.cc, wheel: midi.to_json.wheel,
    notes: notes.map((n) => ({ beat: n.beat, dur: n.dur, pitch: n.pitch, vel: n.vel, ch: 0, track: 0 })), live: bind(c) });
  await agent('midi', midiArgs(edit.notes, fresh));
  const after = await diskNotes();
  const changed = after.filter((n, i) => n.pitch !== before[i].pitch || n.beat !== before[i].beat || n.dur !== before[i].dur || n.vel !== before[i].vel);
  assert.deepEqual(changed.map((n) => [n.beat, n.pitch]), [[8, 62], [9, 64], [10, 66], [11, 68]], 'only the highlighted notes moved, each by +2');
  log.push('edit: 4 highlighted notes +2 semitones, the other 12 keys notes and bass untouched');

  // 4. The view follows the song. Undo in Studio is the musician's own, so the agent's edit is taken back
  // with its button in the Journal, and the old notes come back exactly.
  for (let i = 0; i < 100; i++) {
    const c = await agent('get.context', { id: 'demo' });
    if (c.notes === null && !c.pending.loading && c.song) break;
    await sleep(150);
  }
  ctx = await agent('get.context', { id: 'demo' });
  assert.equal(ctx.passage, null, 'the highlighted notes changed, so the reload does not highlight other notes in their place');
  assert.deepEqual(ctx.track, { id: 'keys', chosenBy: 'you' }, 'the track the musician picked stays picked through the agent\'s edit');
  const journal = await agent('get.journal', { id: 'demo' });
  assert.equal(JSON.stringify(journal).split('midi_edit').length - 1, 1, 'one journal entry for one edit');
  await tab.click('#session-undo');
  await sleep(1500);
  assert.deepEqual(await diskNotes(), after, "Undo in Studio leaves the agent's edit");
  await tab.click('#tab-journal');
  await tab.until("document.querySelector('#pane-journal li button')?.textContent === 'Take back'", 'the Take back button');
  await tab.click('#pane-journal li button');
  for (let i = 0; i < 100 && JSON.stringify(await diskNotes()) !== JSON.stringify(before); i++) await sleep(150);
  assert.deepEqual(await diskNotes(), before, 'Take back restores every keys note exactly');
  const undoneRevision = (await agent('get.context', { id: 'demo' })).disk.revision;
  assert.equal(undoneRevision, firstRevision, 'after Undo the song is byte-for-byte the state the agent first read');
  const shown = JSON.stringify(before.map((n) => [n.beat, n.pitch]));
  for (let i = 0; i < 100; i++) {
    const c = await agent('get.context', { id: 'demo' });
    if (c.song && !c.pending.loading && c.disk.revision === firstRevision) break;
    await sleep(150);
  }
  await sleep(400);
  await tab.click('.track[data-track="keys"] .track-name');
  await tab.until(`(async () => { const { roll } = await import('/midi.js'); const { state } = await import('/state.js'); return state.midiTrack === 'keys' && JSON.stringify(roll.getNotes().map((n) => [n.beat, n.pitch]).sort((a, b) => a[0] - b[0] || a[1] - b[1])) === ${JSON.stringify(shown)}; })()`, 'Studio shows the restored keys notes');
  log.push('Take back in the Journal (real click) restored all 16 keys notes exactly');

  // 5. Stale: the musician edits after the agent read; the agent's check refuses.
  for (let i = 0; i < 100; i++) {
    const c = await agent('get.context', { id: 'demo' });
    if (c.song && !c.pending.loading && c.track && c.notes === null && c.disk.revision === undoneRevision) break;
    await sleep(150);
  }
  await tab.until(loaded, 'ready Studio project', 900);
  await sleep(400);
  await tab.click('.track[data-track="keys"] .track-name');
  await sleep(500);
  await marquee(7.8, 11.8);
  await sleep(300);
  const read = await agent('get.context', { id: 'demo' });
  assert.equal(read.notes.count, 4);
  await tab.evaluate("document.getElementById('roll').focus()");
  await tab.page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  await tab.page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  for (let i = 0; i < 60 && JSON.stringify(await diskNotes()) === JSON.stringify(before); i++) await sleep(150);
  const now = await diskNotes();
  assert.notDeepEqual(now, before, 'the musician\'s own nudge saved');
  const journalBefore = await journalCount();
  const refused = await attempt('midi', midiArgs(before.map((n) => ({ ...n, pitch: n.pitch + 2 })), read));
  assert.equal(refused.isError, true, 'the server refuses an edit bound to a selection that has since changed');
  assert.match(refused.text, /changed the selection|song changed|reloaded the song|ambiguous/, refused.text);
  assert.deepEqual(await diskNotes(), now, 'nothing was written over the musician\'s nudge');
  assert.equal(await journalCount(), journalBefore, 'no journal entry for the refused edit');
  log.push('stale: musician nudged the selection after the read; the bound edit was refused by the server (' + refused.text + '), nothing written');

  // 5b. The caller re-reads, then the musician changes the selection before the write lands.
  for (let i = 0; i < 100; i++) {
    const c = await agent('get.context', { id: 'demo' });
    if (c.song && !c.pending.loading && c.notes && !c.ambiguity.includes('view-behind-disk') && !c.pending.unsavedNotes) break;
    await sleep(150);
  }
  const current = await agent('get.context', { id: 'demo' });
  assert.ok(current.notes, JSON.stringify(current.ambiguity));
  assert.equal(current.passage.revision, current.disk.revision, 'a fresh re-read before the write');
  await marquee(3.8, 5.8);
  await sleep(300);
  const onDisk = await diskNotes();
  const late = await attempt('midi', midiArgs(onDisk.map((n) => ({ ...n, pitch: n.pitch + 2 })), current));
  assert.equal(late.isError, true);
  assert.match(late.text, /changed the selection/, late.text);
  assert.deepEqual(await diskNotes(), onDisk, 'a selection change after the caller re-read still stops the write');
  assert.equal(await journalCount(), journalBefore);
  log.push('selection changed after the caller re-read: refused at the write (' + late.text + ')');

  // 6. Ambiguous: the loop is set to bars 1-2 while bar 3 notes are highlighted.
  await tab.evaluate("(() => { const box = document.getElementById('loop'); if (!box.checked) box.click(); })()");
  await tab.click('input[aria-label="Loop end bar"]');
  await tab.page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
  await tab.page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
  await tab.page('Input.insertText', { text: '2' });
  await tab.page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await tab.page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  let amb;
  for (let i = 0; i < 60; i++) {
    amb = await agent('get.context', { id: 'demo' });
    if (amb.loop && amb.loop.endBeat === 8) break;
    await sleep(150);
  }
  assert.deepEqual(amb.loop, { enabled: true, startBeat: 0, endBeat: 8, label: 'bars 1–2' });
  await marquee(7.8, 11.8);
  await sleep(300);
  amb = await agent('get.context', { id: 'demo' });
  assert.equal(amb.passage.source, 'notes');
  assert.ok(amb.ambiguity.includes('selected-notes-outside-loop'), JSON.stringify(amb.ambiguity));
  log.push('notes in bar 3 with the loop on bars 1-2: ' + JSON.stringify(amb.ambiguity));

  const second = await open({ sibling: tab });
  await second.until(loaded, 'ready Studio project', 900);
  await tab.until('document.hidden', 'the original tab is hidden');
  await second.until('!document.hidden', 'the sibling is in front');
  await sleep(500);
  amb = await agent('get.context', { id: 'demo' });
  assert.deepEqual(amb.ambiguity, ['track-not-chosen'], JSON.stringify(amb));
  assert.equal(amb.passage.source, 'loop', 'the tab in front has no notes highlighted, so the hidden tab\'s note selection is not used');
  assert.deepEqual([amb.passage.startBar, amb.passage.endBar, amb.passage.track], [0, 2, null], 'a loop alone names no track: Studio\'s default pick is not the musician\'s');
  assert.equal(amb.tab.visible, true);
  log.push('second tab in front: context comes from the visible tab (' + (amb.answeredBy || 'itself') + '), hidden tab ignored');
  const third = await open({ newWindow: true });
  await third.until(loaded, 'ready Studio project', 900);
  await sleep(500);
  amb = await agent('get.context', { id: 'demo' });
  log.push('two visible windows: ' + JSON.stringify(amb.ambiguity) + ' ' + JSON.stringify(amb.otherTabs));
  assert.ok(amb.ambiguity.includes('another-studio-tab'), JSON.stringify([amb.ambiguity, amb.tab, amb.otherTabs]));
  const twoWindows = await attempt('midi', midiArgs(await diskNotes(), { ...amb, passage: { ...(amb.passage || {}), songId: 'demo', track: 'keys', startBeat: 0, endBeat: 1, revision: amb.disk.revision }, notes: { selected: [] } }));
  assert.equal(twoWindows.isError, true);
  assert.match(twoWindows.text, /ambiguous/, twoWindows.text);
  log.push('two visible windows: a bound edit is refused as ambiguous');
  await send('Target.closeTarget', { targetId: third.targetId });
  await send('Target.closeTarget', { targetId: second.targetId });
  await sleep(1500);
  amb = await agent('get.context', { id: 'demo' });
  assert.deepEqual(amb.ambiguity.filter((item) => item.endsWith('tab')), [], 'closing the extra tabs clears it');

  // 7. A pick is the musician's only when they make it: it survives the agent's edits while it still
  // exists, and a later pick, a cleared selection, a removed track or another song is never replaced
  // by the old one. Studio's default first track is never a pick until the musician picks it.
  const settled = async (test, label) => {
    for (let i = 0; i < 120; i++) {
      const c = await agent('get.context', { id: 'demo' });
      if (c.song && !c.pending.loading && test(c)) return c;
      await sleep(150);
    }
    throw new Error(label + ': ' + JSON.stringify(await agent('get.context', { id: 'demo' })));
  };
  await tab.click('.track[data-track="keys"] .track-name');
  await sleep(500);
  await marquee(7.8, 11.8);
  await sleep(300);
  let picked = await settled((c) => c.notes?.count === 4, 'keys notes highlighted');
  assert.deepEqual(picked.track, { id: 'keys', chosenBy: 'you' });
  const highlighted = picked.notes.selected;
  await agent('track.update', { id: 'demo', track: 'bass', gain_db: -2 });
  picked = await settled((c) => c.song.revision === c.disk.revision && c.song.revision !== picked.song.revision && c.notes !== null, 'reload after the agent\'s bass edit');
  assert.deepEqual(picked.track, { id: 'keys', chosenBy: 'you' }, 'an edit elsewhere keeps the musician\'s track');
  assert.deepEqual(picked.notes?.selected, highlighted, 'and the same highlighted notes, which are unchanged');
  log.push('agent edit on bass: keys and its 4 highlighted notes stay picked through the reload');

  // 7b. The agent rewrites keys from the connector's own process (studio_write_midi) right after reading the
  // track through Studio, so Studio's read cache still holds the old notes. The reload shows the saved file:
  // a change outside the highlight keeps it, a change to a highlighted note clears it, and live never
  // binds a note the saved file does not have. The saved MIDI bytes are read with mido, not through Studio.
  await tab.evaluate("(() => { const box = document.getElementById('loop'); if (box.checked) box.click(); })()");
  await settled((c) => c.notes?.count === 4 && !c.ambiguity.length && c.live, 'loop off, keys notes bound');
  const READ = 'import json,sys,mido\nm=mido.MidiFile(sys.argv[1]);out=[]\nfor t in m.tracks:\n tick=0\n for e in t:\n  tick+=e.time\n  if e.type=="note_on" and e.velocity>0: out.append([round(tick/m.ticks_per_beat,6),e.note,e.velocity])\nprint(json.dumps(sorted(out)))';
  const saved = () => JSON.parse(execFileSync(findPython(), ['-I', '-c', READ, join(dir, 'midi', 'keys.mid')], { encoding: 'utf8', windowsHide: true }));
  const key = (n) => JSON.stringify([Math.round(n.beat * 1e6) / 1e6, n.pitch, n.vel]);
  const rolled = async () => (await tab.evaluate("import('/midi.js').then(({ roll }) => roll.getNotes().map((n) => [n.beat, n.pitch, n.vel]))")).map(([beat, pitch, vel]) => key({ beat, pitch, vel })).sort();
  const rewrite = async (beat, done) => {
    const current = (await agent('get.midi', { id: 'demo', track: 'keys' })).to_json.notes;
    const notes = current.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.start_beat === beat ? n.pitch + 5 : n.pitch, vel: n.velocity, ch: n.channel }));
    const res = await mcp.request('tools/call', { name: 'studio_write_midi', arguments: { songId: 'demo', track: 'keys', notes } });
    assert.equal(res.result.isError, false, res.result.content[0].text);
    const file = saved();
    const want = JSON.stringify(file.map(([b, p, v]) => key({ beat: b, pitch: p, vel: v })).sort());
    for (let i = 0; i < 150; i++) {
      const c = await agent('get.context', { id: 'demo' });
      if (c.live) {
        const onFile = new Set(file.map(([b, p, v]) => key({ beat: b, pitch: p, vel: v })));
        assert.ok(c.live.revision !== c.disk.revision || c.live.notes.every((n) => onFile.has(key(n))),
          'live binds notes the saved file does not have: ' + JSON.stringify(c.live.notes.map((n) => [n.beat, n.pitch])) + ' vs ' + JSON.stringify(file));
      }
      if (c.song && !c.pending.loading && c.song.revision === c.disk.revision && done(c) && JSON.stringify(await rolled()) === want) return { context: c, file };
      await sleep(100);
    }
    throw new Error('Studio still shows ' + JSON.stringify(await rolled()) + ' after the agent saved ' + want);
  };
  const outside = await rewrite(1, (c) => c.notes !== null);
  assert.deepEqual(outside.context.notes?.selected, highlighted, 'a change outside the highlight keeps the same highlighted notes');
  assert.ok(outside.context.live, JSON.stringify(outside.context.liveUnavailable));
  assert.equal(outside.context.live.revision, outside.context.disk.revision);
  log.push('agent studio_write_midi outside the highlight, Studio cache warm: the reload shows the saved notes, the 4 highlighted notes stay highlighted and bound');
  const oldBinding = outside.context.live;
  const inside = await rewrite(highlighted[1].beat, (c) => c.notes === null);
  await sleep(600);
  inside.context = await agent('get.context', { id: 'demo' });
  assert.equal(inside.context.notes, null, 'a highlighted note changed, so the reload clears the highlight');
  assert.equal(inside.context.live, null);
  assert.ok(inside.context.liveUnavailable.includes('nothing-selected'), JSON.stringify(inside.context.liveUnavailable));
  const midiNow = await agent('get.midi', { id: 'demo', track: 'keys' });
  const late7 = await attempt('midi', { id: 'demo', track: 'keys', beforeNotes: midiNow.to_json.notes.length, ticks_per_beat: midiNow.to_json.ticks_per_beat, cc: midiNow.to_json.cc, wheel: midiNow.to_json.wheel,
    notes: midiNow.to_json.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch + 1, vel: n.velocity, ch: n.channel, track: n.track })), live: oldBinding });
  assert.equal(late7.isError, true, 'the binding from before the agent\'s rewrite is refused');
  assert.deepEqual(saved(), inside.file, 'nothing was written');
  log.push('agent studio_write_midi on a highlighted note, Studio cache warm: the reload shows the saved notes, the highlight is cleared, live is null and the old binding is refused (' + late7.text + ')');
  await marquee(7.8, 11.8);
  await sleep(300);

  // 7c. The musician opens the mixer just after the agent's rewrite, before Studio has noticed it: the mixer
  // re-reads the song in place but the roll keeps the notes it loaded, so live must not bind them to the new revision.
  picked = await settled((c) => c.notes?.count === 4 && c.live, 'keys notes highlighted and bound');
  await tab.page('Network.enable');
  const polls = journalPolls.length;
  for (let i = 0; i < 60 && journalPolls.length === polls; i++) await sleep(50);
  assert.ok(journalPolls.length > polls, 'Studio polls the journal');
  const before7c = saved();
  const current7c = (await agent('get.midi', { id: 'demo', track: 'keys' })).to_json.notes;
  const res7c = await mcp.request('tools/call', { name: 'studio_write_midi', arguments: { songId: 'demo', track: 'keys',
    notes: current7c.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.start_beat === highlighted[2].beat ? n.pitch + 5 : n.pitch, vel: n.velocity, ch: n.channel })) } });
  assert.equal(res7c.result.isError, false, res7c.result.content[0].text);
  const file7c = saved();
  assert.notDeepEqual(file7c, before7c);
  const refresh = "[...document.querySelectorAll('#mixer-view button')].find((b) => b.textContent === 'Refresh song')";
  await tab.click('#view-mixer');
  await tab.until(refresh, 'mixer open');
  const [rx, ry] = await tab.evaluate('(() => { const b = ' + refresh + '; b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()');
  await tab.clickAt(rx, ry);
  const onFile7c = new Set(file7c.map(([b, p, v]) => key({ beat: b, pitch: p, vel: v })));
  for (let i = 0; i < 120; i++) {
    const c = await agent('get.context', { id: 'demo' });
    if (c.live) {
      assert.ok(c.live.revision !== c.disk.revision || c.live.notes.every((n) => onFile7c.has(key(n))),
        'after the mixer re-read, live binds notes the saved file does not have: ' + JSON.stringify(c.live.notes.map((n) => [n.beat, n.pitch])) + ' @' + c.live.revision);
    }
    if (c.song && !c.pending.loading && c.song.revision === c.disk.revision && c.notes === null) break;
    await sleep(50);
  }
  picked = await settled((c) => c.song.revision === c.disk.revision && c.notes === null && c.live === null, 'reload after the rewrite clears the changed highlight');
  const want7c = JSON.stringify(file7c.map(([b, p, v]) => key({ beat: b, pitch: p, vel: v })).sort());
  for (let i = 0; i < 100 && JSON.stringify(await rolled()) !== want7c; i++) await sleep(100);
  assert.equal(JSON.stringify(await rolled()), want7c, 'the reloaded roll shows the saved notes');
  await tab.evaluate("import('/panels.js').then(({ showView }) => showView('arrangement'))");
  await tab.until("!document.getElementById('workspace').hidden", 'arrangement view');
  await sleep(300);
  log.push('agent studio_write_midi on a highlighted note, musician opens the mixer and presses Refresh song before Studio reloads: live never binds the old notes to the new revision; the reload shows the saved notes and clears the highlight');
  await marquee(7.8, 11.8);
  await sleep(300);
  await tab.evaluate("(() => { const box = document.getElementById('loop'); if (!box.checked) box.click(); })()");
  picked = await settled((c) => c.notes?.count === 4 && c.loop?.enabled, 'keys notes highlighted again, loop back on');

  const box = await tab.evaluate("(() => { const r = document.getElementById('roll').getBoundingClientRect(); return { x: r.left + r.width * 0.8, y: r.top + 4 }; })()");
  await tab.page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await tab.mouse('mousePressed', box.x, box.y);
  await tab.mouse('mouseMoved', box.x + 12, box.y + 6);
  await tab.mouse('mouseReleased', box.x + 12, box.y + 6);
  picked = await settled((c) => c.notes === null, 'cleared note selection');
  await agent('track.update', { id: 'demo', track: 'bass', gain_db: -3 });
  picked = await settled((c) => c.song.revision === c.disk.revision && c.song.revision !== picked.song.revision, 'reload after a cleared selection');
  assert.equal(picked.notes, null, 'a selection the musician cleared is not brought back by a reload');
  log.push('cleared note selection stays cleared through an agent reload');

  await tab.click('.track[data-track="bass"] .track-name');
  picked = await settled((c) => c.track?.id === 'bass', 'bass picked');
  assert.deepEqual(picked.track, { id: 'bass', chosenBy: 'you' }, 'the first track picked on purpose is a pick, not the default');
  await agent('track.update', { id: 'demo', track: 'keys', gain_db: -1 });
  picked = await settled((c) => c.song.revision === c.disk.revision && c.song.revision !== picked.song.revision, 'reload after the keys edit');
  assert.deepEqual(picked.track, { id: 'bass', chosenBy: 'you' }, 'a later pick is kept, not replaced by the earlier keys pick');
  log.push('musician picks bass (the first track) on purpose: reported as their pick and kept through a reload');

  await tab.click('.track[data-track="keys"] .track-name');
  picked = await settled((c) => c.track?.id === 'keys' && c.track.chosenBy === 'you', 'keys picked again');

  // 8. A draft inside the loop's bars is not a ready loop binding, even when the kept pending-save flag cannot be written; saving the note restores the binding.
  let loopCtx = await settled((c) => c.song.revision === c.disk.revision && c.passage?.source === 'loop' && c.passage.track === 'keys' && c.live, 'loop passage bound on keys');
  assert.equal(loopCtx.live.source, 'loop');
  assert.deepEqual(loopCtx.live.notes, []);
  await tab.evaluate("Storage.prototype.setItem = function () { throw new Error('full'); }");
  await marquee(0.2, 1.5);
  await sleep(250);
  await tab.evaluate("document.getElementById('roll').focus()");
  await tab.page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  await tab.page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
  await sleep(120);
  await tab.evaluate("import('/midi.js').then((m) => clearTimeout(m.saveTimer))");
  const empty = await tab.evaluate("(() => { const r = document.getElementById('roll').getBoundingClientRect(); return { x: r.left + r.width * 0.85, y: r.top + 4 }; })()");
  await tab.page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: empty.x, y: empty.y });
  await tab.mouse('mousePressed', empty.x, empty.y);
  await tab.mouse('mouseMoved', empty.x + 10, empty.y + 5);
  await tab.mouse('mouseReleased', empty.x + 10, empty.y + 5);
  let draftCtx;
  for (let i = 0; i < 60; i++) {
    draftCtx = await agent('get.context', { id: 'demo' });
    if (draftCtx.passage?.source === 'loop') break;
    await sleep(100);
  }
  assert.equal(draftCtx.passage.source, 'loop');
  assert.equal(draftCtx.pending.unsavedNotes, false, 'the pending-save flag was not kept in storage');
  assert.equal(draftCtx.live, null, 'a draft inside the loop bars is not a ready loop binding: ' + JSON.stringify(draftCtx.live));
  assert.ok(draftCtx.liveUnavailable.includes('unsaved-notes'), JSON.stringify(draftCtx.liveUnavailable));
  assert.ok(draftCtx.ambiguity.includes('unsaved-notes'), JSON.stringify(draftCtx.ambiguity));
  const beforeDraftSave = draftCtx.disk.revision;
  await tab.evaluate("import('/midi.js').then((m) => m.flushSave())");
  for (let i = 0; i < 100; i++) { const c = await agent('get.context', { id: 'demo' }); if (c.disk.revision !== beforeDraftSave && c.live) { loopCtx = c; break; } await sleep(100); }
  assert.ok(loopCtx.live, 'the loop binds again once the draft is saved');
  assert.equal(loopCtx.live.source, 'loop');
  assert.deepEqual(loopCtx.live.notes, []);
  assert.equal(loopCtx.ambiguity.includes('unsaved-notes'), false);
  log.push('draft inside the loop bars with no kept pending-save flag: live is null (unsaved-notes), and the loop binds again after the note saves');
  const oldLoop = { tab: loopCtx.tab.tab, songId: 'demo', track: 'keys', startBeat: 0, endBeat: 8, startBar: 0, endBar: 2, notes: [], revision: loopCtx.disk.revision };
  await agent('track.remove', { id: 'demo', track: 'keys' });
  picked = await settled((c) => c.song.revision === c.disk.revision && c.track?.id !== 'keys', 'reload after keys was removed');
  assert.deepEqual(picked.track, { id: 'bass', chosenBy: 'studio' }, 'a removed track falls back to Studio\'s pick, which is not the musician\'s');
  assert.equal(picked.passage.track, null);
  assert.ok(picked.ambiguity.includes('track-not-chosen'), JSON.stringify(picked.ambiguity));
  const gone = await attempt('midi', { id: 'demo', track: 'keys', notes: [], live: oldLoop });
  assert.equal(gone.isError, true, 'a binding to the removed track is refused');
  log.push('keys removed by the agent: Studio falls back to bass as its own pick, the loop names no track, the old binding is refused (' + gone.text + ')');

  await tab.evaluate("(() => { const s = document.getElementById('song'); s.value = 'other'; s.dispatchEvent(new Event('change')); })()");
  for (let i = 0; i < 100; i++) {
    const c = await agent('get.context', { id: 'other' });
    if (c.song?.id === 'other' && !c.pending.loading) break;
    await sleep(150);
  }
  const switched = await agent('get.context', { id: 'other' });
  assert.equal(switched.song.id, 'other');
  assert.deepEqual(switched.track, { id: 'bass', chosenBy: 'default' }, 'a pick never carries over to another song, even to a track of the same name');
  log.push('another song opened: its first track is a default, not the old pick');

  assert.equal(exceptions.length, 0, JSON.stringify(exceptions));
  await send('Browser.close');
  console.log(log.join('\n'));
  console.log('PASS live context, one highlighted edit, Take back, stale, missing and ambiguous targets');
} finally {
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
