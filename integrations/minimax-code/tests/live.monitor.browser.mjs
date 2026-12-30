// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/live.monitor.browser.mjs
// Drives the real Studio with real pointer events on a synthetic song whose Live
// sum goes far over full scale, and records the Web Audio graph. Checks that the
// Live mix reaches the output only through the monitoring stage (6 dB of headroom
// into a -1 dBTP true-peak limiter), that what plays is exactly that stage applied
// to the track sum, that roll auditions take the same route, and that the stage
// module is served by the Studio host. Uses an isolated profile; nothing is
// written to disk except the temporary song.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { cleanup, findPython, get, makeSong, pluginRoot, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const RECORDER = 'class PawRecorder extends AudioWorkletProcessor {' +
  'constructor() { super(); this.size = 4096; this.buf = new Float32Array(this.size * 2); this.n = 0; this.at = 0; }' +
  'process(inputs) { const input = inputs[0] || []; const l = input[0]; const r = input[1] || l;' +
  'const frames = l ? l.length : 128; for (let i = 0; i < frames; i += 1) { if (this.n === 0) this.at = currentFrame + i;' +
  'this.buf[2 * this.n] = l ? l[i] : 0; this.buf[2 * this.n + 1] = r ? r[i] : 0; this.n += 1;' +
  'if (this.n === this.size) { this.port.postMessage({ at: this.at, data: this.buf }, [this.buf.buffer]); this.buf = new Float32Array(this.size * 2); this.n = 0; } }' +
  'return true; } } registerProcessor("paw-recorder", PawRecorder);';

// Two recorders on the same clock: 'out' is what the page sends to the speakers,
// 'pre' is the sum of every Live track strip before the monitoring stage.
const PAGE = String.raw`
window.__mon = {
  async setup(code) {
    const { live } = await import('/live.js');
    this.live = live;
    await live.ensure();
    await live.monitoring;
    const ctx = live.ctx;
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    const make = () => {
      const node = new AudioWorkletNode(ctx, 'paw-recorder', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit' });
      const rec = { node, chunks: [] };
      node.port.onmessage = (event) => rec.chunks.push(event.data);
      node.connect(sink);
      return rec;
    };
    this.rec = { out: make(), pre: make() };
    live.out.connect(this.rec.out.node);
    const sum = ctx.createChannelMerger(2);
    sum.connect(this.rec.pre.node);
    const strip = live.strip;
    live.strip = function (id, at) {
      const voice = strip.call(this, id, at);
      voice.left.connect(sum, 0, 0);
      voice.right.connect(sum, 0, 1);
      return voice;
    };
    return { rate: ctx.sampleRate, stage: Boolean(live.monitor) };
  },
  cut(on) {
    if (on) this.live.monitor.disconnect();
    else this.live.monitor.connect(this.live.out);
    return true;
  },
  now() { return this.live.ctx.currentTime; },
  take(name) {
    const chunks = this.rec[name].chunks.splice(0);
    let gaps = 0;
    for (let i = 1; i < chunks.length; i += 1) if (chunks[i].at !== chunks[i - 1].at + chunks[i - 1].data.length / 2) gaps += 1;
    const total = chunks.reduce((sum, c) => sum + c.data.length, 0);
    const all = new Float32Array(total);
    let o = 0;
    for (const c of chunks) { all.set(c.data, o); o += c.data.length; }
    const bytes = new Uint8Array(all.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    return { at: chunks.length ? chunks[0].at : 0, gaps, data: btoa(bin) };
  },
};
true;
`;

const CEILING = Math.pow(10, -1 / 20);
const TARGET = CEILING * Math.pow(10, -0.4 / 20);
const db = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);
const decode = (rec, rate) => ({ at: rec.at, gaps: rec.gaps, rate, data: new Float32Array(Buffer.from(rec.data, 'base64').buffer.slice(0)) });
const peakOf = (rec) => rec.data.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

// 16x oversampled reconstruction with a 128-tap Kaiser-windowed sinc per phase, on loud frames only.
function truePeak(x, stride) {
  const OS = 16;
  const HALF = 64;
  const i0 = (v) => { let s = 1; let t = 1; for (let k = 1; k < 60; k += 1) { t *= (v / (2 * k)) ** 2; s += t; } return s; };
  const rows = [];
  for (let p = 0; p < OS; p += 1) {
    const row = new Float64Array(2 * HALF);
    for (let k = 0; k < 2 * HALF; k += 1) {
      const d = k - (HALF - 1) - p / OS;
      const u = d / (HALF + 1);
      row[k] = (d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d)) * (Math.abs(u) <= 1 ? i0(12 * Math.sqrt(1 - u * u)) / i0(12) : 0);
    }
    rows.push(row);
  }
  let peak = 0;
  for (let ch = 0; ch < stride; ch += 1) {
    const n = x.length / stride;
    const at = (i) => x[i * stride + ch];
    const floor = 0.5;
    for (let c = HALF; c < n - HALF; c += 1) {
      if (Math.abs(at(c)) < floor && Math.abs(at(c + 1)) < floor) continue;
      for (const row of rows) {
        let a = 0;
        for (let k = 0; k < 2 * HALF; k += 1) a += row[k] * at(c - (HALF - 1) + k);
        peak = Math.max(peak, Math.abs(a));
      }
    }
  }
  return peak;
}

const tmp = await tempDir('paw-monitor-');
const dir = join(tmp, 'song');
const results = { checks: [], measures: {} };
const check = (name, ok, detail) => results.checks.push({ name, ok: Boolean(ok), detail });
let studio;
let browser;
try {
  const kit = Array.from({ length: 16 }, (_, i) => ({ beat: i / 2, dur: 0.25, pitch: i % 4 === 0 ? 36 : i % 4 === 2 ? 38 : 42, vel: 127, ch: 9, track: 0 }));
  await makeSong({ python: findPython(), root: dir, bars: 2, tracks: [
    { id: 'drums', engine: { type: 'synth', name: 'kit', preset: null, params: {} }, gain_db: 9, notes: kit },
    { id: 'bass', engine: { type: 'synth', name: 'sub_bass', preset: null, params: {} }, notes: [{ beat: 0, dur: 7.5, pitch: 36, vel: 110, ch: 0, track: 0 }] },
    { id: 'lead', engine: { type: 'synth', name: 'sine', preset: null, params: {} }, notes: [{ beat: 0, dur: 1, pitch: 69, vel: 100, ch: 0, track: 0 }] },
  ] });
  // The output stage alone: the song's own ceiling, which Live also plays there, is checked in live.ceiling.browser.mjs.
  const written = JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
  written.master.ceiling_db = null;
  await writeFile(join(dir, 'song.json'), JSON.stringify(written, null, 2) + '\n');
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });

  const served = await fetch(studio.base + '/live-limiter.js');
  const body = await served.text();
  check('the Studio host serves the stage module as JavaScript', served.status === 200 && /^text\/javascript/.test(served.headers.get('content-type') || '') && body.includes("registerProcessor(LIVE_LIMITER"), { status: served.status, type: served.headers.get('content-type') });

  const started = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  for (let i = 0; ; i += 1) {
    const job = ((await get(studio.base, '/api/jobs')).data.jobs || []).find((item) => item.kind === 'render_song');
    if (job && job.status === 'done') break;
    if ((job && job.status === 'failed') || i > 300) throw new Error('Render failed: ' + JSON.stringify(job));
    await sleep(200);
  }

  browser = spawn(exe, ['--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions', '--autoplay-policy=no-user-gesture-required',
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
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  async function evaluate(expression) {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  async function until(expression, limit = 250) {
    for (let i = 0; i < limit; i++) {
      if (await evaluate(expression)) return;
      await sleep(100);
    }
    throw new Error(expression + ' timed out. Status: ' + await evaluate("document.querySelector('#status').textContent") + ' ' + JSON.stringify(exceptions));
  }
  const mouse = (type, x, y) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  const tap = async (pt) => { await mouse('mouseMoved', pt.x, pt.y); await mouse('mousePressed', pt.x, pt.y); await mouse('mouseReleased', pt.x, pt.y); };
  const press = async (selector) => tap(await evaluate('(() => { const e = document.querySelector(' + JSON.stringify(selector) + "); e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()"));
  const playing = () => evaluate("document.querySelector('#play').textContent === 'Pause'");

  await until("document.querySelector('#mode-live[aria-pressed=true]') && document.querySelector('#play:enabled')");
  await until("import('/state.js').then(({ state }) => Boolean(state.render && state.raw && state.liveOk))");
  // Boot may still reload the render once; a press in that moment only asks for a render.
  await sleep(1500);
  await evaluate(PAGE);
  // The first Play is the user gesture that creates the audio context and loads the stage.
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Pause'");
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Play'");
  const audio = await evaluate('__mon.setup(' + JSON.stringify(RECORDER) + ')');
  results.measures.context = audio;
  const fetched = await evaluate("performance.getEntriesByType('resource').filter((e) => e.name.endsWith('/live-limiter.js')).length");
  check('the page loaded the stage module from the host and built the stage', fetched >= 1 && audio.stage, { fetched, stage: audio.stage });
  // Let the stage release fully (100 ms time constant) so the offline replay starts from the same state.
  await sleep(2500);
  await evaluate("__mon.take('out'), __mon.take('pre'), true");

  // 1. Uninterrupted Live Play of the whole song.
  await evaluate("import('/playback.js').then((p) => p.seek(0))");
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Pause'");
  for (let i = 0; i < 120 && await playing(); i += 1) await sleep(100);
  await sleep(600);
  const out = decode(await evaluate("__mon.take('out')"), audio.rate);
  const pre = decode(await evaluate("__mon.take('pre')"), audio.rate);
  results.measures.play = { out_at: out.at, pre_at: pre.at, frames: [out.data.length / 2, pre.data.length / 2], gaps: [out.gaps, pre.gaps], pre_peak_dbfs: db(peakOf(pre)), out_peak_dbfs: db(peakOf(out)) };
  check('the recorders ran without gaps on one clock', out.gaps === 0 && pre.gaps === 0 && out.at === pre.at && out.data.length > 0, results.measures.play);
  check('the Live track sum really goes over full scale', peakOf(pre) > 1.2, results.measures.play);
  const tp = truePeak(out.data, 2);
  results.measures.play.out_true_peak_dbtp = db(tp);
  check('every output sample stays at or under -1.4 dBFS and the true peak at or under -1 dBTP', peakOf(out) <= TARGET + 1e-7 && tp <= CEILING, results.measures.play);

  // What plays is the stage applied to the track sum, sample for sample.
  globalThis.registerProcessor = () => {};
  globalThis.sampleRate = audio.rate;
  const { LiveLimiter } = await import(pathToFileURL(join(pluginRoot, 'miniapp', 'client', 'live-limiter.js')).href);
  const stage = new LiveLimiter();
  const frames = Math.min(pre.data.length, out.data.length) / 2;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) { left[i] = pre.data[2 * i]; right[i] = pre.data[2 * i + 1]; }
  const expL = new Float32Array(frames);
  const expR = new Float32Array(frames);
  for (let a = 0; a < frames; a += 128) {
    const b = Math.min(frames, a + 128);
    stage.process([[left.subarray(a, b), right.subarray(a, b)]], [[expL.subarray(a, b), expR.subarray(a, b)]]);
  }
  let worst = 0;
  for (let i = 0; i < frames; i += 1) worst = Math.max(worst, Math.abs(out.data[2 * i] - expL[i]), Math.abs(out.data[2 * i + 1] - expR[i]));
  results.measures.play.max_diff_vs_offline_stage = worst;
  results.measures.play.compared_frames = frames;
  check('the output equals the stage run offline on the recorded track sum (within float rounding of the sum)', worst <= 2e-7, results.measures.play);

  // 2. With the stage cut off from the output, Live Play and an audition are both silent: there is no second route.
  await evaluate('__mon.cut(true)');
  await evaluate("import('/playback.js').then((p) => p.seek(0))");
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Pause'");
  await sleep(1500);
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Play'");
  await evaluate("(() => { const s = document.querySelector('#midi-track'); s.value = 'lead'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
  await until("document.querySelector('#notes-summary').textContent.startsWith('lead ·')");
  const cell = await evaluate("(() => { const c = document.querySelector('#roll'); c.scrollIntoView({ block: 'center' }); const r = c.getBoundingClientRect(); return { x: r.left + r.width * 0.6, y: r.top + r.height * 0.5 }; })()");
  await sleep(300);
  await tap(cell);
  await sleep(1200);
  const cutOut = decode(await evaluate("__mon.take('out')"), audio.rate);
  const cutPre = decode(await evaluate("__mon.take('pre')"), audio.rate);
  results.measures.cut = { out_peak_dbfs: db(peakOf(cutOut)), pre_peak_dbfs: db(peakOf(cutPre)) };
  check('with the stage cut off, nothing reaches the output although the tracks play', peakOf(cutOut) === 0 && peakOf(cutPre) > 0.1, results.measures.cut);

  // 3. Reconnected, the audition is heard through the stage at its headroom.
  await evaluate('__mon.cut(false)');
  await sleep(300);
  await tap(cell);
  await sleep(1200);
  const aud = decode(await evaluate("__mon.take('out')"), audio.rate);
  await evaluate("__mon.take('pre'), true");
  results.measures.audition = { out_peak_dbfs: db(peakOf(aud)) };
  check('an audition is heard through the stage', peakOf(aud) > 0.01 && peakOf(aud) <= TARGET + 1e-7, results.measures.audition);
  check('no page exceptions', exceptions.length === 0, exceptions);
  await send('Browser.close');
} finally {
  for (const item of results.checks) console.log((item.ok ? 'ok   ' : 'FAIL ') + item.name + (item.ok ? '' : ' ' + JSON.stringify(item.detail)));
  console.log(JSON.stringify(results.measures));
  if (browser && browser.exitCode === null) {
    await Promise.race([new Promise((resolve) => browser.once('exit', resolve)), sleep(1000)]);
    if (browser.exitCode === null) browser.kill();
  }
  await studio?.close();
  for (let i = 0; i < 10; i++) {
    try { await cleanup(tmp); break; } catch (error) { if (i === 9) throw error; await sleep(350); }
  }
}
assert.equal(results.checks.length, 9, 'Every check ran: ' + results.checks.length);
assert.ok(results.checks.every((item) => item.ok), 'Live monitor checks failed');
console.log('PASS Live plays only through 6 dB of headroom into the -1 dBTP limiter, auditions too, and the host serves the stage');
