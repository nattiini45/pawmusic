// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/timeline-scroll.browser.mjs
// A tap on a track's M or S rebuilds the arrangement. The page must stay where the musician is: the tapped
// control keeps its place in the viewport, a second tap on the same spot undoes the first, and the banner
// that the edit raises above the lanes does not push the control away. Phone (touch) and desktop (mouse).
// Uses an isolated profile and synthetic MIDI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const beats = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });
const tmp = await tempDir('paw-tap-scroll-');
const dir = join(tmp, 'song');
let studio;
let browser;
const failures = [];
try {
  await makeSong({ python: findPython(), root: dir, name: 'Tap Lanes', bpm: 100, bars: 4, tracks: [
    { id: 'drums', engine: synth('kit'), notes: beats(32, (i) => ({ beat: i / 2, dur: 0.25, pitch: i % 4 ? 42 : 36, vel: 100, ch: 9, track: 0 })) },
    { id: 'bass', engine: synth('sub_bass'), notes: beats(8, (i) => ({ beat: i * 2, dur: 1.6, pitch: 36 + (i % 2) * 5, vel: 100, ch: 0, track: 0 })) },
    { id: 'keys', engine: synth('pluck'), notes: beats(32, (i) => ({ beat: i / 2, dur: 0.4, pitch: [60, 64, 67, 72][i % 4], vel: 90, ch: 0, track: 0 })) },
    { id: 'pad', engine: synth('pad'), notes: beats(2, (i) => ({ beat: i * 8, dur: 7.5, pitch: [48, 53][i], vel: 80, ch: 0, track: 0 })) },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const render = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.ok(render.status < 300, JSON.stringify(render.data));
  for (let i = 0; ; i++) {
    const jobs = (await get(studio.base, '/api/jobs')).data.jobs || [];
    if (jobs.length && jobs.every((job) => job.status !== 'running')) {
      assert.ok(jobs.every((job) => job.status === 'done'), JSON.stringify(jobs).slice(0, 600));
      break;
    }
    assert.ok(i < 600, 'render did not finish');
    await sleep(200);
  }
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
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
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 15000);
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
  async function evaluate(expression) {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  async function until(expression) {
    for (let i = 0; i < 250; i++) {
      if (await evaluate(expression)) return;
      await sleep(200);
    }
    throw new Error(expression + ' timed out. ' + JSON.stringify(exceptions));
  }
  const settle = () => evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');
  const look = (selector) => evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + ');' +
    ' const box = el.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2, top: box.top,' +
    ' scrollY, pressed: el.getAttribute("aria-pressed"), focused: document.activeElement === el }; })()');
  const hit = (x, y, selector) => evaluate('document.elementFromPoint(' + x + ', ' + y + ') === document.querySelector(' + JSON.stringify(selector) + ')');

  const views = [
    { name: 'phone', metrics: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true } },
    { name: 'desktop', metrics: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false } },
  ];
  for (const view of views) {
    const phone = view.metrics.mobile;
    await page('Emulation.setDeviceMetricsOverride', view.metrics);
    await page('Emulation.setTouchEmulationEnabled', { enabled: phone, maxTouchPoints: phone ? 5 : 1 });
    const press = async (x, y) => {
      if (phone) {
        await page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await sleep(60);
        await page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await page('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      }
    };
    // Each control is brought to about the same height in the viewport with the page scrolled, then tapped twice on the same spot.
    for (const selector of ['#timeline [aria-label="Mute keys"]', '#timeline [aria-label="Solo bass"]', '#timeline [aria-label="Mute pad"]']) {
      await page('Page.navigate', { url: studio.base + '/dashboard' });
      await until("document.querySelector('#play:enabled') && document.querySelector(" + JSON.stringify(selector) + ')');
      await sleep(300);
      await evaluate('(() => { const top = document.querySelector(' + JSON.stringify(selector) + ').getBoundingClientRect().top + scrollY;' +
        ' window.scrollTo(0, top - Math.min(Math.round(innerHeight * 0.55), top - 40)); })()');
      await settle();
      const start = await look(selector);
      for (const tap of [1, 2]) {
        const before = await look(selector);
        await press(start.x, start.y);
        await settle();
        const first = await look(selector);
        await sleep(1200);
        await settle();
        const after = await look(selector);
        const label = view.name + ' ' + selector + ' tap ' + tap;
        const want = before.pressed === 'true' ? 'false' : 'true';
        if (after.pressed !== want) failures.push(label + ': aria-pressed ' + after.pressed + ', expected ' + want);
        for (const [when, seen] of [['first frame', first], ['after the save', after]]) {
          if (Math.abs(seen.top - before.top) > 2) failures.push(label + ': control moved from ' + before.top.toFixed(1) + ' to ' + seen.top.toFixed(1) + ' px in the viewport on the ' + when + ' (scrollY ' + before.scrollY + ' -> ' + seen.scrollY + ')');
        }
        if (!(await hit(start.x, start.y, selector))) failures.push(label + ': the tapped spot no longer holds the control');
        if (!after.focused) failures.push(label + ': focus left the control');
      }
    }
  }
  assert.equal(exceptions.length, 0, JSON.stringify(exceptions));
  await send('Browser.close');
} finally {
  if (browser && browser.exitCode === null) {
    await Promise.race([new Promise((resolve) => browser.once('exit', resolve)), sleep(1000)]);
    if (browser.exitCode === null) browser.kill();
  }
  await studio?.close();
  for (let i = 0; i < 10; i++) {
    try { await cleanup(tmp); break; }
    catch (error) { if (i === 9) throw error; await sleep(350); }
  }
}
assert.deepEqual(failures, []);
console.log('PASS: track taps keep the page and the control in place');
