// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/page-goodbye.browser.mjs
// A page tells Studio it is leaving when its tab closes, so another client's save no longer waits
// ten seconds for it; a reload keeps the new page load, a back/forward restore signs on again,
// and unsaved notes on closing still reach disk.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, '/usr/local/bin/chromium', '/usr/bin/chromium', '/usr/bin/google-chrome',
  '/usr/local/bin/google-chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const tmp = await tempDir('paw-page-goodbye-');
const dir = join(tmp, 'song');
let studio;
let browser;
const log = [];
try {
  const synth = { type: 'synth', name: 'pluck', preset: null, params: {} };
  await makeSong({ python: findPython(), root: dir, name: 'Goodbye', bars: 2, tracks: [
    { id: 'keys', engine: synth, notes: [
      { beat: 0, dur: 1, pitch: 60, vel: 100 },
      { beat: 1, dur: 1, pitch: 62, vel: 100 },
      { beat: 2, dur: 1, pitch: 64, vel: 100 },
    ] },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const windowKey = JSON.parse(await readFile(join(studio.dataDir, 'window.json'), 'utf8')).key;

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--no-sandbox', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const sessions = new Map();
  const exceptions = [];
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
      if (item.method === 'Network.requestWillBeSent' && item.params?.request?.url) {
        const list = sessions.get(item.sessionId);
        const url = new URL(item.params.request.url);
        if (list && (url.pathname.startsWith('/api/session/') || url.pathname === '/api/midi')) {
          list.push({ path: url.pathname, url: item.params.request.url, method: item.params.request.method, postData: item.params.request.postData, params: url.searchParams, at: Date.now() });
        }
      }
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
    sessions.set(sessionId, []);
    const page = (method, params) => send(method, params, sessionId);
    await page('Runtime.enable');
    await page('Network.enable', { maxPostDataSize: 1024 * 1024 });
    await page('Page.enable');
    await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await page('Page.navigate', { url: studio.base + '/dashboard' });
    const evaluate = async (expression) => {
      const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
      return res.result.value;
    };
    const until = async (expression, ms = 15000) => {
      for (let i = 0; i < Math.ceil(ms / 100); i += 1) {
        try { if (await evaluate(expression)) return true; } catch { /* still loading */ }
        await sleep(100);
      }
      return false;
    };
    const waitUntil = async (check, label, ms = 10000) => {
      for (let i = 0; i < Math.ceil(ms / 50); i += 1) {
        if (await check()) return;
        await sleep(50);
      }
      throw new Error(label + ' timed out');
    };
    const requests = () => sessions.get(sessionId) || [];
    const polls = () => requests().filter((item) => item.path === '/api/session/next').map((item) => item.url);
    const paramsOf = (url) => new URL(url).searchParams;
    const ready = async (label) => {
      assert.ok(await until("document.querySelector('#song-line')?.textContent.includes('BPM')", 90000), label + ' loaded');
      await waitUntil(() => polls().length > 0, label + ' starts polling');
    };
    const close = () => send('Target.closeTarget', { targetId });
    return { targetId, sessionId, page, evaluate, until, waitUntil, requests, polls, paramsOf, ready, close };
  };
  const windowWrite = async (label) => {
    const started = Date.now();
    const res = await fetch(studio.base + '/api/config', {
      method: 'POST', headers: { authorization: 'Window ' + windowKey, 'content-type': 'application/json' }, body: JSON.stringify({ accent: 'blue' }),
    });
    const text = await res.text();
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200, text);
    log.push(label + ': ' + elapsed + ' ms');
    return elapsed;
  };
  const replyFrom = (tab, clientId) => tab.requests().some((item) => {
    if (item.path !== '/api/session/reply' || typeof item.postData !== 'string') return false;
    try {
      const body = JSON.parse(item.postData);
      return body.client === clientId && body.result?.saved === true;
    } catch {
      return false;
    }
  });

  // 1. Two real tabs; close one, then time the window's save while the other tab is still open.
  const tab1 = await open();
  await tab1.ready('tab 1');
  const tab2 = await open({ newWindow: true });
  await tab2.ready('tab 2');
  const client1 = tab2.paramsOf(tab1.polls()[0]).get('client');
  const client2 = tab2.paramsOf(tab2.polls()[0]).get('client');
  assert.notEqual(client1, client2, 'each tab has its own page client id');
  await sleep(1000);
  await tab1.close();
  const closeElapsed = await windowWrite('window save after tab 1 closed');
  assert.ok(closeElapsed < 5000, 'the save after a closed tab took ' + closeElapsed + ' ms instead of continuing at once');
  // CDP can deliver the request event after the HTTP response is visible to Node.
  await tab2.waitUntil(() => replyFrom(tab2, client2), 'the remaining tab answered the save');
  log.push('closed tab: the window save continued without waiting for it');

  // 2. A reload signs off the old load and leaves the new load signed on; the window save still
  //    reaches the new load and continues at once.
  const reloadMark = tab2.polls().length;
  const repliesBefore = tab2.requests().filter((item) => item.path === '/api/session/reply').length;
  await tab2.page('Page.reload', { ignoreCache: true });
  assert.ok(await tab2.until("document.querySelector('#song-line')?.textContent.includes('BPM')", 90000), 'reloaded tab loaded');
  await tab2.waitUntil(() => {
    const list = tab2.polls().slice(reloadMark);
    return list.length > 0 && tab2.paramsOf(list.at(-1)).get('client') !== client2;
  }, 'reloaded tab polls with a new client id');
  const reloadedClient = tab2.paramsOf(tab2.polls().at(-1)).get('client');
  assert.match(reloadedClient || '', /^[A-Za-z0-9-]{8,64}$/);
  const reloadElapsed = await windowWrite('window save after the tab reloaded');
  assert.ok(reloadElapsed < 5000, 'the save after a reload took ' + reloadElapsed + ' ms');
  await tab2.waitUntil(() => tab2.requests().filter((item) => item.path === '/api/session/reply').length > repliesBefore, 'the new page load answered the save');
  assert.ok(replyFrom(tab2, reloadedClient), 'the new page load, not the old one, answered after the reload');
  log.push('reload: the new page load stayed signed on and answered the save');

  // 3. A page that said goodbye signs on again by itself when restored from the back/forward cache,
  //    with its polling loop held so only the pageshow sign-on can send the poll.
  await tab2.until("document.querySelector('#song-line')?.textContent.includes('BPM')");
  await tab2.evaluate(`(() => {
    const real = window.setTimeout;
    window.__realTimeout = real;
    window.__heldPoll = [];
    window.setTimeout = function (fn, ms, ...rest) {
      if (ms === 350 || ms === 1000) { window.__heldPoll.push(fn); return 0; }
      return real(fn, ms, ...rest);
    };
    return true;
  })()`);
  assert.ok(await tab2.until('window.__heldPoll.length > 0', 5000), 'the poll loop paused');
  const pagehideMark = tab2.requests().length;
  await tab2.evaluate("window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })); true");
  await tab2.waitUntil(() => tab2.requests().slice(pagehideMark).some((item) => item.path === '/api/session/bye'), 'the page sends its goodbye on pagehide');
  const byeRequest = tab2.requests().slice(pagehideMark).find((item) => item.path === '/api/session/bye');
  assert.deepEqual(JSON.parse(byeRequest.postData), { client: reloadedClient }, 'the page signs off only its own client id');
  const byeElapsed = await windowWrite('window save after the page said goodbye');
  assert.ok(byeElapsed < 3000, 'the save after the page said goodbye took ' + byeElapsed + ' ms');
  assert.equal(tab2.requests().slice(pagehideMark).some((item) => item.path === '/api/session/reply'), false, 'the page that said goodbye was not asked to save');
  const pageshowMark = tab2.polls().length;
  await tab2.evaluate("window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); true");
  await tab2.waitUntil(() => tab2.polls().length > pageshowMark, 'the restored page signs on at once');
  assert.equal(tab2.paramsOf(tab2.polls().at(-1)).get('client'), reloadedClient, 'the restored page signs on with its own client id');
  await tab2.evaluate('window.setTimeout = window.__realTimeout; for (const fn of window.__heldPoll.splice(0)) fn(); true');
  const restoreReplies = tab2.requests().filter((item) => item.path === '/api/session/reply').length;
  const restoreElapsed = await windowWrite('window save after the back/forward restore');
  assert.ok(restoreElapsed < 3000, 'the save after the restore took ' + restoreElapsed + ' ms');
  await tab2.waitUntil(() => tab2.requests().filter((item) => item.path === '/api/session/reply').length > restoreReplies, 'the restored page receives work again');
  log.push('back/forward restore: the page signed on again by itself');

  // 4. Unsaved notes edited just before closing still reach disk through the closing save and recovery.
  await tab2.close();
  await sleep(300);
  const tab3 = await open();
  await tab3.ready('tab 3');
  assert.ok(await tab3.until("import('/midi.js').then((m) => m.roll.getNotes().length === 3)", 15000), 'tab 3 roll loaded');
  const edited = await tab3.evaluate(`(async () => {
    const midi = await import('/midi.js');
    midi.roll.selectAll();
    midi.roll.deleteSelected();
    return { roll: midi.roll.getNotes().length, pending: Boolean(midi.pendingSave || midi.inFlightSave), stored: Boolean(localStorage.getItem('pawmusic-studio-pending-save')) };
  })()`);
  assert.equal(edited.roll, 0);
  assert.equal(edited.pending, true, 'the note edit is pending at close');
  assert.equal(edited.stored, true, 'the pending note edit is stashed at once');
  await tab3.close();
  let savedNotes = -1;
  for (let i = 0; i < 80; i += 1) {
    savedNotes = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json.notes.length;
    if (savedNotes === 0) break;
    await sleep(50);
  }
  assert.equal(savedNotes, 0, 'the pending notes reached disk as the tab closed');
  const tab4 = await open();
  await tab4.ready('tab 4');
  assert.ok(await tab4.until("import('/midi.js').then((m) => m.roll.getNotes().length === 0)", 15000), 'reopened roll shows the saved notes');
  assert.ok(await tab4.until("localStorage.getItem('pawmusic-studio-pending-save') === null", 5000), 'the stashed save is cleared after recovery');
  const afterReopen = (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json.notes.length;
  assert.equal(afterReopen, 0, 'the server still has the saved notes after reopen');
  const status = await tab4.evaluate("document.querySelector('#status')?.textContent || ''");
  log.push('unsaved notes on close: saved and recovered (status: ' + status + ')');

  // 5. A tab showing the Follow view, which sends nothing that could write, still says goodbye.
  const tab5 = await open({ newWindow: true });
  await tab5.ready('tab 5');
  assert.ok(await tab5.until("Boolean(document.querySelector('.fv-switch [data-view=follow]'))"), 'tab 5 has the Follow switch');
  await tab5.evaluate("document.querySelector('.fv-switch [data-view=follow]').click()");
  assert.ok(await tab5.until("Boolean(document.querySelector('#follow:not([hidden]) .fv-row'))"), 'tab 5 shows the Follow view');
  await sleep(1000);
  await tab5.close();
  const followElapsed = await windowWrite('window save after a tab in Follow closed');
  assert.ok(followElapsed < 5000, 'the save after a tab in Follow closed took ' + followElapsed + ' ms instead of continuing at once');
  log.push('closed Follow tab: the window save continued without waiting for it');

  assert.deepEqual(exceptions, []);
  console.log(log.join('\n'));
  console.log('page-goodbye browser check passed');
} finally {
  browser?.kill();
  await studio?.close();
  await sleep(300);
  await cleanup(tmp).catch(() => {});
}