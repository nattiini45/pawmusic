// A Studio with a made-up song and a headless Chromium on it, for the browser tests that drive the page with
// real input, hold its requests back and record what Live puts out.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

// Stamps every block with the context frame it was heard at, so a gap or a repeat in the output shows.
const RECORDER = 'registerProcessor("paw-tap", class extends AudioWorkletProcessor {'
  + 'constructor() { super(); this.buf = new Float32Array(4096); this.n = 0; this.at = 0; }'
  + 'process(inputs) { const l = inputs[0][0]; for (let i = 0; i < 128; i += 1) { if (!this.n) this.at = currentFrame + i;'
  + 'this.buf[this.n++] = l ? l[i] : 0; if (this.n === 4096) { this.port.postMessage({ at: this.at, data: this.buf }, [this.buf.buffer]); this.buf = new Float32Array(4096); this.n = 0; } } return true; } });';

const PAGE = String.raw`
window.__tap = {
  async start() {
    const { live } = await import('/live.js');
    await live.ensure();
    if (!this.node || this.ctx !== live.ctx) {
      this.ctx = live.ctx;
      await live.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([${JSON.stringify(RECORDER)}], { type: 'text/javascript' })));
      this.node = new AudioWorkletNode(live.ctx, 'paw-tap', { numberOfInputs: 1, numberOfOutputs: 1 });
      this.node.port.onmessage = (event) => this.chunks.push(event.data);
      const sink = live.ctx.createGain();
      sink.gain.value = 0;
      live.out.connect(this.node);
      this.node.connect(sink).connect(live.ctx.destination);
    }
    this.chunks = [];
    this.from = Math.round(live.ctx.currentTime * live.ctx.sampleRate);
  },
  // The longest stretch of silence since start(), in seconds, and whether anything sounded at all.
  report() {
    const rate = this.ctx.sampleRate;
    let longest = 0; let run = 0; let next = null; let loud = 0;
    for (const { at, data } of this.chunks) {
      if (next !== null && at > next) run += at - next;
      for (let i = 0; i < data.length; i += 1) {
        if (at + i < this.from) continue;
        if (Math.abs(data[i]) < 1e-4) { run += 1; if (run > longest) longest = run; }
        else { run = 0; loud += 1; }
      }
      next = at + data.length;
    }
    return { gap: longest / rate, loud: loud / rate };
  },
};
window.__frames = { worst: 0 };
(() => { let last = 0; const f = (t) => { if (last) window.__frames.worst = Math.max(window.__frames.worst, t - last); last = t; requestAnimationFrame(f); }; requestAnimationFrame(f); })();
`;

export { sleep };

export async function studioPage({ name, bars = 8, bpm = 120, tracks, size = [1440, 900], prepare }) {
  const tmp = await tempDir('paw-' + name + '-');
  const dir = join(tmp, 'song');
  await makeSong({ python: findPython(), root: dir, name, bpm, bars, tracks });
  if (prepare) await prepare(dir);
  const studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const render = async () => {
    const started = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
    assert.ok(started.status < 300, JSON.stringify(started.data));
    for (let i = 0; ; i += 1) {
      const jobs = (await get(studio.base, '/api/jobs')).data.jobs || [];
      if (jobs.length && jobs.every((job) => job.status !== 'running')) {
        assert.ok(jobs.every((job) => job.status === 'done'), JSON.stringify(jobs).slice(0, 600));
        break;
      }
      assert.ok(i < 1500, 'render did not finish');
      await sleep(200);
    }
    await get(studio.base, '/api/tags?id=demo&fresh=1');
  };

  const browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile'),
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const errors = [];
  const requests = [];
  // url part -> milliseconds its requests are held back.
  const held = new Map();
  let buffer = '';
  let next = 0;
  let paused = () => {};
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const text of lines) {
      const item = JSON.parse(text);
      if (item.method === 'Runtime.exceptionThrown') errors.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
      if (item.method === 'Fetch.requestPaused') paused(item.params);
      if (item.method === 'Network.requestWillBeSent') requests.push(item.params.request.url.replace(studio.base, ''));
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 120000);
    pending.set(id, (item) => { clearTimeout(timeout); pending.delete(id); if (item.error) reject(new Error(method + ' ' + item.error.message)); else resolve(item.result); });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  for (const domain of ['Runtime', 'Page', 'Network']) await cdp(domain + '.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: PAGE });
  await cdp('Emulation.setDeviceMetricsOverride', { width: size[0], height: size[1], deviceScaleFactor: 1, mobile: false });

  const run = async (expression) => {
    const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 30000) => {
    const started = Date.now();
    while (Date.now() - started < ms) {
      if (await run(expression).catch(() => false)) return Date.now() - started;
      await sleep(30);
    }
    throw new Error('never: ' + expression + ' | ' + await run("document.querySelector('#status')?.textContent + ' ' + document.querySelector('#alert')?.textContent"));
  };
  const mouse = (type, x, y, buttons = type === 'mousePressed' ? 1 : 0) => cdp('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1 });
  const box = (selector) => run('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return null; el.scrollIntoView({ block: "nearest" }); const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()');
  const click = async (selector) => {
    const at = await box(selector);
    assert.ok(at, 'not on screen: ' + selector);
    await mouse('mouseMoved', at.cx, at.cy);
    await mouse('mousePressed', at.cx, at.cy);
    await mouse('mouseReleased', at.cx, at.cy);
  };
  const key = async (value, code, vk) => {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: value, code, windowsVirtualKeyCode: vk, ...(value.length === 1 ? { text: value } : {}) });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: value, code, windowsVirtualKeyCode: vk });
  };
  const open = async () => {
    await cdp('Page.navigate', { url: studio.base + '/dashboard' });
    await until("document.querySelector('#status')?.textContent.startsWith('Loaded')", 120000);
  };
  const hold = async (part, ms) => {
    held.set(part, ms);
    paused = ({ requestId, request }) => {
      const wait = [...held].find(([text]) => request.url.includes(text))?.[1] || 0;
      setTimeout(() => void cdp('Fetch.continueRequest', { requestId }).catch(() => {}), wait);
    };
    await cdp('Fetch.enable', { patterns: [...held.keys()].map((text) => ({ urlPattern: '*' + text.replaceAll('?', '\\?') + '*' })) });
  };
  const release = async () => {
    held.clear();
    await cdp('Fetch.disable');
  };
  const close = async () => {
    await Promise.race([send('Browser.close').catch(() => {}), sleep(5000)]);
    browser.kill('SIGKILL');
    await studio.close();
    await sleep(300);
    await cleanup(tmp).catch(() => {});
  };
  return {
    studio, dir, errors, requests, cdp, run, until, mouse, box, click, key, open, hold, release, render, close,
    get: (path) => get(studio.base, path),
    // As the agent sends it: a request with the server's own token is journalled as the agent's.
    agent: async (path, body) => {
      const res = await post(studio.base, path, { id: 'demo', ...body });
      assert.ok(res.status < 300, path + ' ' + JSON.stringify(res.data).slice(0, 300));
      return res.data;
    },
  };
}
