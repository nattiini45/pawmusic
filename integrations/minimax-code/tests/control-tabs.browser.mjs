// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/control-tabs.browser.mjs
// Two real Studio tabs poll as separate page clients: the one connected last answers before
// either is used, real pointer and key input makes a tab the one used last, and an agent's
// play does not count as the person using that tab.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, '/usr/local/bin/chromium', '/usr/bin/chromium', '/usr/bin/google-chrome',
  '/usr/local/bin/google-chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const tmp = await tempDir('paw-control-tabs-');
const dir = join(tmp, 'song');
let studio;
let browser;
const log = [];
try {
  const synth = { type: 'synth', name: 'pluck', preset: null, params: {} };
  await makeSong({ python: findPython(), root: dir, name: 'Tabs', bars: 2, tracks: [
    { id: 'keys', engine: synth, notes: [{ beat: 0, dur: 1, pitch: 60, vel: 100 }] },
    { id: 'bass', engine: synth, notes: [{ beat: 0, dur: 2, pitch: 36, vel: 100 }] },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const agent = async (path, body) => {
    const res = await studio.fetch(studio.base + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  const choose = async (pane, tab, other) => {
    const result = await agent('/api/transport', { action: 'select', pane });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.ok(await tab.until("import('/state.js').then(({ state }) => state.pane === " + JSON.stringify(pane) + ")", 10000), 'the chosen tab shows ' + pane);
    await sleep(350);
    const otherPane = await other.evaluate("import('/state.js').then(({ state }) => state.pane)");
    assert.notEqual(otherPane, pane, 'only the chosen tab changed pane');
  };

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const exceptions = [];
  const polls = new Map();
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
      if (item.method === 'Network.requestWillBeSent' && item.params?.request?.url?.includes('/api/session/next')) {
        const list = polls.get(item.sessionId);
        if (list) list.push(item.params.request.url);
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
    polls.set(sessionId, []);
    const page = (method, params) => send(method, params, sessionId);
    await page('Runtime.enable');
    await page('Network.enable');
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
    const urls = () => polls.get(sessionId) || [];
    const paramsOf = (url) => new URL(url).searchParams;
    const click = async (selector) => {
      const point = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({ block: 'center' }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await page('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
      }
    };
    const pressShift = async () => {
      const key = { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16 };
      await page('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
      await page('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    };
    const markPolls = () => urls().length;
    const waitIdlePoll = async (mark, label) => {
      let found = null;
      await waitUntil(() => {
        const after = urls().slice(mark);
        const url = after.find((item) => paramsOf(item).has('idle'));
        if (url) found = url;
        return Boolean(found);
      }, label);
      return { url: found, params: paramsOf(found), idle: Number(paramsOf(found).get('idle')) };
    };
    return { targetId, sessionId, page, evaluate, until, waitUntil, urls, paramsOf, click, pressShift, markPolls, waitIdlePoll };
  };

  const tab1 = await open();
  assert.ok(await tab1.until("document.querySelector('#song-line')?.textContent.includes('BPM')", 90000), 'tab 1 loaded');
  await tab1.waitUntil(() => tab1.urls().length > 0, 'tab 1 polls');
  const first = tab1.paramsOf(tab1.urls()[0]);
  const client1 = first.get('client');
  assert.match(client1 || '', /^[A-Za-z0-9-]{8,64}$/, 'tab 1 sends a client id: ' + tab1.urls()[0]);
  assert.equal(first.get('kind'), 'page');
  assert.equal(first.has('idle'), false, 'idle is left out until the page has been used');
  await sleep(500);
  assert.ok([...tab1.urls()].every((url) => !tab1.paramsOf(url).has('idle')), 'tab 1 still sends no idle before use');

  const tab2 = await open({ newWindow: true });
  assert.ok(await tab2.until("document.querySelector('#song-line')?.textContent.includes('BPM')", 90000), 'tab 2 loaded');
  await tab2.waitUntil(() => tab2.urls().length > 0, 'tab 2 polls');
  const second = tab2.paramsOf(tab2.urls()[0]);
  const client2 = second.get('client');
  assert.match(client2 || '', /^[A-Za-z0-9-]{8,64}$/, 'tab 2 sends a client id: ' + tab2.urls()[0]);
  assert.equal(second.get('kind'), 'page');
  assert.equal(second.has('idle'), false);
  assert.notEqual(client1, client2, 'each tab has its own client id');
  log.push('two tabs poll with distinct page client ids and no idle until used');

  // Neither has been used: the tab connected last (tab 2) gets the request.
  await choose('generate', tab2, tab1);
  log.push('neither used: the later-connected tab got the request');

  // A real pointer press in tab 1 makes tab 1 the one used last.
  const clickMark = tab1.markPolls();
  await tab1.click('#position');
  const clicked = await tab1.waitIdlePoll(clickMark, 'tab 1 idle after a real click');
  assert.ok(clicked.idle >= 0 && clicked.idle < 5000, 'click idle is small: ' + clicked.idle);
  const growMark = tab1.markPolls();
  await sleep(800);
  const grown = await tab1.waitIdlePoll(growMark, 'tab 1 idle grows');
  assert.ok(grown.idle > clicked.idle, 'idle grows since the click: ' + clicked.idle + ' -> ' + grown.idle);
  await choose('journal', tab1, tab2);
  log.push('real pointer input made tab 1 the one used last');

  // A real key press in tab 2 makes tab 2 the one used last.
  const keyMark = tab2.markPolls();
  await tab2.pressShift();
  const keyed = await tab2.waitIdlePoll(keyMark, 'tab 2 idle after a real key');
  assert.ok(keyed.idle >= 0 && keyed.idle < 5000, 'key idle is small: ' + keyed.idle);
  await choose('master', tab2, tab1);
  log.push('real key input made tab 2 the one used last');

  // An agent's play must not count as the person using the page it was sent to.
  let beforePlay = null;
  await tab2.waitUntil(() => {
    const urls = tab2.urls();
    const params = urls.length ? tab2.paramsOf(urls.at(-1)) : null;
    if (params?.has('idle')) beforePlay = Number(params.get('idle'));
    return beforePlay !== null && beforePlay > 600;
  }, 'tab 2 idle before the agent play');
  const playMark = tab2.markPolls();
  const played = await agent('/api/transport', { action: 'play' });
  assert.equal(played.status, 409, 'the play was refused because the page has not been let make sound: ' + JSON.stringify(played.data));
  assert.match(played.data.error.message, /has not let Studio make sound yet/);
  const afterPlay = await tab2.waitIdlePoll(playMark, 'tab 2 idle after the agent play');
  assert.ok(afterPlay.idle > beforePlay, 'the agent\'s play did not reset idle: ' + beforePlay + ' -> ' + afterPlay.idle);
  log.push('agent play did not count as the person using the page');

  // After a longer idle, real input resets it again.
  const resetMark = tab2.markPolls();
  await tab2.click('#position');
  const reset = await tab2.waitIdlePoll(resetMark, 'tab 2 idle after a later click');
  assert.ok(reset.idle < afterPlay.idle, 'a later click reset idle: ' + afterPlay.idle + ' -> ' + reset.idle);

  // Compare pause reaches both tabs: the tab that is not comparing stays quiet, and the comparing tab answers.
  await tab1.click('#snapshot-open');
  assert.ok(await tab1.until("Boolean(document.querySelector('#snapshot-dialog[open] .cmp-root')) && document.querySelector('#snapshot-dialog .muted')?.textContent !== 'Reading snapshots…'", 15000), 'tab 1 comparison dialog opened');
  assert.equal(await tab2.evaluate("Boolean(document.querySelector('#snapshot-dialog')?.open)"), false, 'tab 2 starts without a comparison dialog');
  const compareUseMark = tab2.markPolls();
  await tab2.pressShift();
  await tab2.waitIdlePoll(compareUseMark, 'tab 2 used last before the compare pause');
  const paused = await agent('/api/compare', { id: 'demo', action: 'pause' });
  assert.equal(paused.status, 200, JSON.stringify(paused.data));
  assert.equal(paused.data.open, true, 'the comparing tab gives the answer');
  assert.equal(await tab2.evaluate("Boolean(document.querySelector('#snapshot-dialog')?.open)"), false, 'the tab that is not comparing stays without a dialog');
  assert.equal(await tab1.evaluate("Boolean(document.querySelector('#snapshot-dialog')?.open)"), true, 'the comparing tab stays open');
  log.push('compare pause left the non-comparing tab quiet and answered from the comparing tab');

  assert.deepEqual(exceptions, []);
  console.log(log.join('\n'));
  console.log('control-tabs browser check passed');
} finally {
  browser?.kill();
  await studio?.close();
  await sleep(300);
  await cleanup(tmp).catch(() => {});
}
