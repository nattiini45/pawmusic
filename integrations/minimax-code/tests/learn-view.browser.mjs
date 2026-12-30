// Run explicitly with Node 22+ and Chrome or Edge: node tests/learn-view.browser.mjs
// The musician's view while Learn follows. Back to my view must bring back the same selected track, roll
// track, view, zoom, pan and exactly the highlighted notes after Learn followed the agent elsewhere, and
// get.context must report them as the live selection again. A track or notes the musician picks after
// Learn showed a step must stay picked until the agent does something new. Synthetic MIDI only.
// LEARN_VIEW=desktop|phone.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const VIEW = process.env.LEARN_VIEW === 'phone' ? 'phone' : 'desktop';
const size = VIEW === 'phone' ? { width: 390, height: 844, deviceScaleFactor: 3, mobile: true } : { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false };
const notes = (pitch, beats) => beats.map((beat) => ({ beat, dur: 1.5, pitch, vel: 90, ch: 0, track: 0 }));
const tmp = await tempDir('paw-learn-view-');
const dir = join(tmp, 'song');
let studio;
let browser;
let mcp;
try {
  await makeSong({ python: findPython(), root: dir, name: 'View Sketch', bpm: 100, bars: 4, tracks: [
    { id: 'bass', engine: { type: 'synth', name: 'sub_bass', preset: null, params: {} }, gain_db: -7, notes: notes(36, [0, 4, 8, 12]) },
    { id: 'keys', engine: { type: 'synth', name: 'pluck', preset: null, params: {} }, gain_db: -8, notes: [...notes(60, [0, 4, 8, 12]), ...notes(67, [2, 6, 10, 14])] },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'learn-view-check', version: '1' } });
  const act = async (action, args) => {
    const response = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args } });
    const text = response.result?.content?.[0]?.text || '';
    assert.equal(Boolean(response.result?.isError), false, action + ': ' + text);
    return JSON.parse(text);
  };

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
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
      if (item.error) reject(new Error(item.error.message));
      else resolve(item.result);
    });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Runtime.enable');
  await page('Page.enable');
  await page('Emulation.setDeviceMetricsOverride', size);
  if (VIEW === 'phone') await page('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  const evaluate = async (expression) => {
    const res = await page('Runtime.evaluate', { expression, userGesture: true, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const inPage = (body) => evaluate("(async () => { const { state } = await import('/state.js'); const { roll } = await import('/midi.js'); const { learnForTests: L } = await import('/learn.js'); " + body + ' })()');
  const view = () => inPage("const z = roll.getZoom(); return { selected: state.selected, roll: state.midiTrack, view: state.view === 'mixer' ? 'mixer' : 'arrangement', pane: state.pane || '', zoom: z.zoom, scrollBeat: Math.round(z.scrollBeat * 100) / 100, y: Math.round(scrollY), notes: roll.getSelected().map((n) => [n.beat, n.dur, n.pitch]) };");
  const until = async (body, label, ms = 30000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await inPage(body).catch(() => false)) return;
      await sleep(100);
    }
    throw new Error(label + ' timed out: ' + JSON.stringify(await view()) + ' ' + JSON.stringify(exceptions));
  };
  const touch = async (x, y, modifiers = 0) => {
    if (VIEW === 'phone') {
      await page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }], modifiers });
      await page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], modifiers });
    } else {
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
      await page('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, modifiers });
      await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, modifiers });
    }
  };
  // Scroll until the point really lands on the target, as a person would: Learn's card and the sticky
  // transport cover parts of the page, and a tap on them would test nothing.
  const reach = async (target, point) => {
    const seen = [];
    // Learn may scroll its mark back into view until the musician acts. The press does that for a person;
    // this check scrolls to its target from script first, so it says so before aiming.
    await inPage("if (!(" + target + ")?.closest('.learn')) L.userMoved = true; return true;");
    // A reload can take the target away for a moment: look again before giving up.
    for (let round = 0; round < 10; round++) {
      for (const block of ['center', 'start', 'end', 'nearest']) {
        const [x, y, hit, what] = await inPage("const el = " + target + "; if (!el) return [0, 0, false, 'not on the page']; el.scrollIntoView({ block: '" + block + "', inline: 'nearest' }); await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))); const r = el.getBoundingClientRect(); const [x, y] = " + point + "; const top = document.elementFromPoint(x, y); const box = (n) => n ? [n.left, n.top, n.width, n.height].map(Math.round).join(',') : 'none'; const card = document.querySelector('.learn-explain'); return [x, y, Boolean(top) && (top === el || el.contains(top)), [Math.round(x), Math.round(y), top?.tagName + '.' + top?.className + ' in ' + (top?.closest('section, .learn-layer, header, .transport')?.className ?? '-'), 'target ' + box(r), 'card ' + box(card?.getBoundingClientRect()) + (card?.hasAttribute('data-anchored') ? ' anchored' : ''), 'y=' + Math.round(scrollY), 'view=' + state.view, 'roll=' + state.midiTrack + ' midi=' + Boolean(state.midi)].join(' | ')];");
        if (hit) return [x, y];
        seen.push(block + ': ' + what);
      }
      await sleep(300);
    }
    throw new Error('Nothing but the page covers ' + target + '\n' + seen.slice(-4).join('\n'));
  };
  const tap = async (expression) => {
    const [x, y] = await reach(expression, '[r.left + r.width / 2, r.top + r.height / 2]');
    await touch(x, y);
  };
  const tapNote = async (beat, pitch, modifiers) => {
    const [x, y] = await reach("document.getElementById('roll')", "(() => { const ps = roll.getNotes().map((n) => n.pitch); let low = Math.min(...ps) - 3, high = Math.max(...ps) + 3; if (high - low < 23) { const pad = Math.ceil((24 - (high - low)) / 2); low -= pad; high += pad; } low = Math.max(0, low); high = Math.min(127, high); const z = roll.getZoom(); return [r.left + (" + beat + " + 0.6 - z.scrollBeat) * z.pxPerBeat, r.top + (high - " + pitch + " + 0.5) * (el.clientHeight / (high - low + 1))]; })()");
    await touch(x, y, modifiers);
    await sleep(400);
  };
  const trackName = (id) => "document.querySelector('.track[data-track=\"" + id + "\"] .track-name')";
  // On a phone, picking a track brings its Channel up as a sheet over the page: the musician closes it
  // before going on to anything behind it.
  const closeSheet = async () => {
    if (VIEW !== 'phone') return;
    await until("return Boolean(document.querySelector('.paw-sheet:not([hidden])'));", 'the track sheet');
    await sleep(600);
    await tap("document.querySelector('.paw-sheet:not([hidden]) .sheet-close button')");
    await until("return !document.querySelector('.paw-sheet:not([hidden])');", 'the track sheet closed');
  };
  const live = async () => (await act('get.context', { id: 'demo' })).live;
  const stepsFor = (track) => "return L.follow.following && !L.waiting && state.selected === '" + track + "' && document.querySelectorAll('.learn-layer > :not([hidden])').length > 0;";
  const back = async () => {
    if (VIEW === 'phone') await tap("[...document.querySelectorAll('.learn-btn')].find((el) => el.textContent.trim() === 'Back to my view')");
    else for (const type of ['rawKeyDown', 'keyUp']) await page('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(2500);
  };
  const same = (now, mine, label) => {
    for (const key of ['selected', 'roll', 'view', 'pane', 'zoom', 'scrollBeat']) assert.equal(now[key], mine[key], label + ': ' + key + ' ' + JSON.stringify({ mine, now }));
    assert.ok(Math.abs(now.y - mine.y) <= 2, label + ': page scroll ' + JSON.stringify({ mine, now }));
    assert.deepEqual(now.notes, mine.notes, label + ': highlighted notes');
  };

  await until("return document.querySelectorAll('.lane canvas').length >= 2 && Boolean(document.querySelector('.learn-switch'));", 'loaded', 90000);
  await sleep(600);
  await tap("document.querySelector('.learn-switch button')");
  await until("return document.documentElement.hasAttribute('data-learn');", 'Learn on');
  await sleep(600);
  assert.equal((await view()).selected, 'bass', 'Studio starts on the first track');

  // Learn shows the musician the keys; they then work there.
  await act('track.update', { id: 'demo', track: 'keys', gain_db: -11 });
  await until(stepsFor('keys'), 'Learn follows to keys');
  await sleep(1500);

  // 1. A tap on the track Learn already selected is still the musician's pick.
  await tap(trackName('keys'));
  await closeSheet();
  await sleep(1200);
  const picked = await view();
  assert.equal(picked.selected, 'keys');
  await act('track.update', { id: 'demo', track: 'bass', gain_db: -10 });
  await until(stepsFor('bass'), 'Learn follows to bass');
  await back();
  assert.equal((await view()).selected, 'keys', 'Back to my view returns to the track the musician tapped');
  console.log('ok 1 the tapped track comes back');

  // 2. Highlighted notes, zoom and pan come back exactly and are live again.
  await tap("document.getElementById('roll-zoom-in')");
  await sleep(400);
  await tapNote(4, 60, 0);
  await tapNote(6, 67, 8);
  const mine = await view();
  assert.deepEqual(mine.notes, [[4, 1.5, 60], [6, 1.5, 67]], 'the musician highlighted two notes: ' + JSON.stringify(mine));
  const before = await live();
  assert.ok(before, 'the highlight is live');
  assert.equal(before.track, 'keys');
  await act('track.update', { id: 'demo', track: 'bass', gain_db: -9 });
  await until(stepsFor('bass'), 'Learn follows to bass again');
  assert.equal((await view()).roll, 'bass', 'the roll follows the agent');
  assert.equal(await live(), null, 'while the roll shows the agent track nothing is selected');
  await back();
  same(await view(), mine, 'after following another track');
  const after = await live();
  assert.ok(after, 'get.context reports the highlight live again');
  assert.equal(after.track, 'keys');
  assert.deepEqual(after.notes, before.notes, 'the same notes are live');
  console.log('ok 2 track, roll, zoom, pan and the highlighted notes come back and are live');

  // 3. The same when Learn took the musician to another view.
  await act('track.sends', { id: 'demo', track: 'bass', sends: { room: -12 } });
  await until("return state.view === 'mixer' && !L.waiting;", 'Learn opens the Mixer');
  await sleep(1500);
  await back();
  same(await view(), mine, 'after following into the Mixer');
  const again = await live();
  assert.ok(again, 'live after the Mixer');
  assert.deepEqual(again.notes, before.notes);
  console.log('ok 3 the arrangement view and the highlight come back from the Mixer');

  // 4. A pick made after Learn showed a step stays: Learn does not take the view back when the tap ends.
  const holds = async (label, expected) => {
    await sleep(2500);
    const now = await view();
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(now[key], value, label + ': ' + key + ' ' + JSON.stringify(now));
  };
  await act('track.update', { id: 'demo', track: 'keys', gain_db: -12 });
  await until(stepsFor('keys'), 'Learn follows to keys for the picks');
  await sleep(2000);
  await tap(trackName('bass'));
  await closeSheet();
  await holds('a track tapped in the arrangement', { selected: 'bass', roll: 'bass' });
  console.log('ok 4 a tapped track stays picked');

  // 5. The same for a Mixer strip name.
  await act('track.update', { id: 'demo', track: 'keys', gain_db: -13 });
  await until(stepsFor('keys'), 'Learn follows to keys before the Mixer pick');
  await sleep(2000);
  await tap("document.getElementById('view-mixer')");
  await until("return state.view === 'mixer' && document.querySelectorAll('.strip-name').length >= 2;", 'Mixer');
  await sleep(1000);
  await tap("[...document.querySelectorAll('.strip-name')].find((el) => el.textContent.trim() === 'bass')");
  await holds('a track tapped in the Mixer', { selected: 'bass', view: 'mixer' });
  await tap("[...document.querySelectorAll('#mixer-view .seg')].find((el) => el.textContent.trim() === 'Arrangement')");
  await until("return state.view !== 'mixer';", 'back to the arrangement');
  await sleep(600);
  console.log('ok 5 a tapped Mixer strip stays picked');

  // 6. Notes highlighted on another track than the one the agent just rewrote stay highlighted and live.
  const bass = (await act('get.midi', { id: 'demo', track: 'bass' })).to_json;
  await act('midi', { id: 'demo', track: 'bass', beforeNotes: bass.notes.length, ticks_per_beat: bass.ticks_per_beat, cc: bass.cc, wheel: bass.wheel,
    notes: bass.notes.map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.start_beat === 4 ? n.pitch + 2 : n.pitch, vel: n.velocity, ch: n.channel, track: n.track })) });
  await until("return !L.waiting && state.midiTrack === 'bass' && document.querySelectorAll('.learn-layer > :not([hidden])').length > 0;", 'Learn marks the bass notes');
  await sleep(2000);
  await tap(trackName('keys'));
  await closeSheet();
  await until("return state.midiTrack === 'keys' && Boolean(state.midi);", 'keys roll');
  await sleep(1500);
  await tapNote(4, 60, 0);
  await tapNote(6, 67, 8);
  await holds('notes highlighted while Learn shows a bass edit', { selected: 'keys', roll: 'keys', notes: [[4, 1.5, 60], [6, 1.5, 67]] });
  const held = await live();
  assert.ok(held && held.track === 'keys' && held.notes.length === 2, 'the highlight is live: ' + JSON.stringify(held));
  console.log('ok 6 highlighted notes stay and are live');

  // 7. A new agent step is still followed.
  await act('track.update', { id: 'demo', track: 'bass', gain_db: -8 });
  await until(stepsFor('bass'), 'Learn follows the next step');
  console.log('ok 7 the next agent step is followed');

  // 8. Working in the roll Learn opened does not turn Learn's track into the musician's pick.
  await sleep(2000);
  await tap("document.getElementById('roll-zoom-in')");
  await sleep(600);
  await back();
  assert.equal((await view()).selected, 'keys', 'a roll zoom does not make the track Learn selected the musician’s pick');
  await act('track.update', { id: 'demo', track: 'bass', gain_db: -7 });
  await until(stepsFor('bass'), 'Learn follows to bass before the keyboard pan');
  await sleep(2000);
  // Zoomed from script so there is something to pan: the arrow key is then the only gesture.
  await inPage("L.userMoved = true; roll.setZoom(4); document.getElementById('roll-scroll').focus(); return true;");
  const unpanned = (await view()).scrollBeat;
  for (const type of ['rawKeyDown', 'keyUp']) await page('Input.dispatchKeyEvent', { type, key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await sleep(600);
  assert.ok((await view()).scrollBeat > unpanned, 'the arrow panned the roll');
  await back();
  assert.equal((await view()).selected, 'keys', 'a keyboard roll pan does not make the track Learn selected the musician’s pick');
  console.log('ok 8 working in the roll Learn opened keeps the musician’s track');

  // 9. With Learn off a Mixer pick stays, as before.
  await tap("document.querySelector('.learn-switch button')");
  await until("return !document.documentElement.hasAttribute('data-learn');", 'Learn off');
  await sleep(1500);
  await tap("document.getElementById('view-mixer')");
  await until("return state.view === 'mixer' && document.querySelectorAll('.strip-name').length >= 2;", 'Mixer with Learn off');
  await sleep(600);
  await tap("[...document.querySelectorAll('.strip-name')].find((el) => el.textContent.trim() === 'keys')");
  await holds('a track tapped in the Mixer with Learn off', { selected: 'keys', view: 'mixer' });
  console.log('ok 9 with Learn off a tapped Mixer strip stays picked');

  assert.equal(exceptions.length, 0, JSON.stringify(exceptions));
  await send('Browser.close');
  console.log('PASS Back to my view restores the track, view and highlighted notes (' + VIEW + ')');
} finally {
  await mcp?.close?.();
  if (browser && browser.exitCode === null) {
    const gone = new Promise((resolve) => browser.once('exit', resolve));
    browser.kill();
    await gone;
  }
  if (studio) await studio.close();
  await cleanup(tmp).catch(() => {});
}
