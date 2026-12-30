// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/heard.browser.mjs
// What is heard follows what is set, without Render. On a synthetic song with one sine per track it records
// what leaves Studio while it plays: Engine master plays the render file until something differs, then
// the current mix at the same place and level, and the file again once nothing differs. Uses an isolated
// profile; nothing is written to disk except the temporary song.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

// One pitch per track, far enough apart to be told apart in 20 ms.
const TONES = { low: { pitch: 57, hz: 220 }, high: { pitch: 93, hz: 1760 } };

const RECORDER = 'class PawEar extends AudioWorkletProcessor {' +
  'constructor() { super(); this.buf = new Float32Array(4096); this.n = 0; this.at = 0; }' +
  'process(inputs) { const c = inputs[0] || []; const l = c[0]; const r = c[1] || l;' +
  'for (let i = 0; i < 128; i += 1) { if (this.n === 0) this.at = currentFrame + i; this.buf[this.n++] = l ? (l[i] + r[i]) / 2 : 0;' +
  'if (this.n === 4096) { this.port.postMessage({ at: this.at, data: this.buf }, [this.buf.buffer]); this.buf = new Float32Array(4096); this.n = 0; } }' +
  'return true; } } registerProcessor("paw-ear", PawEar);';

const PAGE = String.raw`
window.__ear = {
  async setup(code) {
    const { live } = await import('/live.js');
    const ctx = live.ctx;
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    const node = new AudioWorkletNode(ctx, 'paw-ear', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit' });
    this.chunks = [];
    node.port.onmessage = (event) => this.chunks.push(event.data);
    live.out.connect(node);
    const sink = ctx.createGain();
    sink.gain.value = 0;
    node.connect(sink);
    sink.connect(ctx.destination);
    this.ctx = ctx;
    return true;
  },
  // The level of one tone in each 20 ms since context frame 'from', in dB.
  levels(hz, from, window = 0.02) {
    const rate = this.ctx.sampleRate;
    const size = Math.round(rate * window);
    const all = [];
    let first = null;
    for (const c of this.chunks) {
      for (let i = 0; i < c.data.length; i += 1) if (c.at + i >= from) { if (first === null) first = c.at + i; all.push(c.data[i]); }
    }
    const out = [];
    const step = 2 * Math.PI * hz / rate;
    for (let at = 0; at + size <= all.length; at += size) {
      let re = 0; let im = 0;
      for (let i = 0; i < size; i += 1) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size); re += all[at + i] * w * Math.cos(step * (at + i)); im += all[at + i] * w * Math.sin(step * (at + i)); }
      out.push(Math.round(200 * Math.log10(Math.max(4 * Math.hypot(re, im) / size, 1e-6))) / 10);
    }
    return { start: first, db: out };
  },
  frame() { return Math.round(this.ctx.currentTime * this.ctx.sampleRate); },
};
true;
`;

const tmp = await tempDir('paw-heard-');
const dir = join(tmp, 'song');
const results = { checks: [], measures: {} };
const check = (name, ok, detail) => results.checks.push({ name, ok: Boolean(ok), detail });
let studio;
let browser;
try {
  await makeSong({ python: findPython(), root: dir, bars: 30, tracks: Object.entries(TONES).map(([id, tone]) => ({
    id, engine: { type: 'synth', name: 'sine', preset: null, params: {} }, gain_db: -14,
    notes: [{ beat: 0, dur: 119, pitch: tone.pitch, vel: 100, ch: 0, track: 0 }],
  })) });
  const file = join(dir, 'song.json');
  const song = JSON.parse(await readFile(file, 'utf8'));
  // An older effect, printed into the stem: its change needs a new print.
  song.tracks.high.fx = [{ fx: 'Gain', gain_db: -6 }];
  song.tracks.high.gain_db = -8;
  // A flat lane at the pan it already has: nothing to hear, and a dot that shows where the song is.
  song.tracks.low.automation = { pan: [[0, 0]] };
  // An older effect on the master, which the live mix has to run as well or it comes out 6 dB louder.
  Object.assign(song.master, { gain_db: 0, normalize: true, loudness_target_lufs: -12, fx: [{ fx: 'Gain', gain_db: -6 }] });
  await writeFile(file, JSON.stringify(song, null, 2) + '\n');
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const started = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  for (let i = 0; ; i += 1) {
    const jobs = ((await get(studio.base, '/api/jobs')).data.jobs || []).filter((item) => item.kind === 'render_song');
    if (jobs.length && jobs.every((job) => job.status === 'done')) break;
    if (jobs.some((job) => job.status === 'failed') || i > 400) throw new Error('Render failed: ' + JSON.stringify(jobs));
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
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 60000);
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
  const evaluate = async (expression) => {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, limit = 200) => {
    for (let i = 0; i < limit; i += 1) {
      if (await evaluate(expression)) return true;
      await sleep(100);
    }
    throw new Error(expression + ' timed out. ' + await evaluate("document.querySelector('#status').textContent") + ' ' + exceptions.join(' '));
  };
  const press = (selector) => evaluate('(() => { document.querySelector(' + JSON.stringify(selector) + ').click(); return true; })()');

  await page('Page.navigate', { url: studio.base + '/dashboard' });
  await sleep(500);
  await until("document.querySelector('#play:enabled') !== null && import('/state.js').then(({ state }) => Boolean(state.render && state.raw && state.liveOk))");
  await until("(document.querySelector('#view-mixer').click(), document.querySelector('#mixer-view .tog.mute') !== null)");
  await press('#mode-master');
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Pause'");
  await evaluate(PAGE);
  await evaluate('__ear.setup(' + JSON.stringify(RECORDER) + ')');

  const player = () => evaluate("Promise.all([import('/live.js'), import('/state.js')]).then(([{ live }, { audio }]) => ({ file: !audio.paused, graph: live.running, at: audio.paused ? live.time() : audio.currentTime }))");
  const hear = async (from) => ({ low: await evaluate('__ear.levels(220, ' + from + ')'), high: await evaluate('__ear.levels(1760, ' + from + ')') });
  const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];
  const steady = async () => {
    const from = await evaluate('__ear.frame()');
    await sleep(800);
    const got = await hear(from);
    return { low: median(got.low.db), high: median(got.high.db) };
  };
  // Presses a control and reports when the tones had reached where they stay, and the lowest the other tone went.
  const change = async (name, act, expect) => {
    const before = await player();
    const from = await evaluate('__ear.frame()');
    const clock = Date.now();
    await act();
    await sleep(2500);
    const got = await hear(from);
    const after = await player();
    const wall = (Date.now() - clock) / 1000;
    const report = { before, after };
    for (const tone of ['low', 'high']) {
      const want = expect[tone];
      const db = got[tone].db;
      const near = (v) => (want === null ? v < -70 : Math.abs(v - want) < 0.7);
      let settled = db.length;
      while (settled > 0 && near(db[settled - 1])) settled -= 1;
      report[tone] = { want, end: median(db.slice(-20)), after_ms: settled === db.length ? null : Math.round((got[tone].start - from) / 48 + settled * 20), lowest: Math.min(...db), highest: Math.max(...db) };
    }
    results.measures[name] = report;
    check(name + ': heard as set', report.low.after_ms !== null && report.high.after_ms !== null, report);
    if (!name.startsWith('jump')) check(name + ': the song kept its place', Math.abs(after.at - before.at - wall) < 0.35, { before: before.at, after: after.at, wall });
    return report;
  };
  const toggle = (kind, id) => () => press('#mixer-view .tog.' + kind + '[title="' + (kind === 'mute' ? 'Mute ' : 'Solo ') + id + '"]');

  await sleep(1500);
  const file_level = await steady();
  results.measures.file = file_level;
  let who = await player();
  check('unchanged: the render file plays', who.file && !who.graph, who);

  const muted = await change('mute low', toggle('mute', 'low'), { low: null, high: file_level.high });
  who = await player();
  check('mute: the current mix plays instead of the file', who.graph && !who.file, who);
  check('mute: the other track never drops out on the way', muted.high.lowest > file_level.high - 3, muted.high);
  const asked = await evaluate("(() => { const b = document.querySelector('#render-stale'); return (b && !b.hidden ? b.textContent : '') + ' | ' + document.querySelector('#status').textContent + ' | ' + document.querySelector('#mode-note').textContent; })()");
  check('mute: nothing asks for a render, and the note says what plays', !/re-?render|out of date/i.test(asked) && /current mix/.test(asked), asked);

  // What is drawn and what the loop box does go by what is playing, not by the listening mode.
  const dotAt = () => evaluate("(() => { const n = [...document.querySelectorAll('.auto-lane[data-track=low] .auto-dot')].find((item) => !item.hidden); return n ? parseFloat(n.style.translate) : null; })()");
  await press('#view-arrangement');
  await sleep(300);
  const first = await dotAt();
  await sleep(1000);
  const second = await dotAt();
  check('under the stand-in the automation dot moves with the song', first !== null && second !== null && second > first, { first, second });
  await evaluate("import('/playback.js').then((p) => { p.seek(57); return true; })");
  await press('#loop');
  await sleep(5000);
  who = await player();
  check('under the stand-in the loop box takes effect while playing: the song goes round', who.graph && who.at < 10 && await evaluate("document.querySelector('#play').textContent === 'Pause'"), who);
  await press('#loop');
  if (!await evaluate("document.querySelector('#play').textContent === 'Pause'")) { await press('#play'); await until("document.querySelector('#play').textContent === 'Pause'"); }
  await evaluate("import('/playback.js').then((p) => { p.seek(8); return true; })");
  await press('#view-mixer');
  await sleep(500);
  const back = await change('unmute low', toggle('mute', 'low'), { low: file_level.low, high: file_level.high });
  who = await player();
  check('unmute: the live mix goes on, without a second switch', who.graph && !who.file, who);
  const jumped = await change('jump with nothing changed', () => evaluate('import("/playback.js").then((p) => { p.seek(2); return true; })'), { low: file_level.low, high: file_level.high });
  who = await player();
  check('a jump with nothing changed: the render file plays again, from there', who.file && !who.graph && who.at > 2 && who.at < 6, { who, jumped: jumped.after });
  check('unmute: no dropout on the way', back.high.lowest > file_level.high - 3, back.high);
  await change('solo low', toggle('solo', 'low'), { low: file_level.low, high: null });
  await change('unsolo low', toggle('solo', 'low'), { low: file_level.low, high: file_level.high });
  await change('fader down', () => evaluate('(() => { const f = document.querySelector(\'#mixer-view input[aria-label="high fader in decibels"]\'); f.value = "-14"; f.dispatchEvent(new Event("input", { bubbles: true })); f.dispatchEvent(new Event("change", { bubbles: true })); return true; })()'), { low: file_level.low, high: file_level.high - 6 });
  who = await player();
  check('fader: the current mix plays', who.graph && !who.file, who);
  await change('fader back', () => evaluate('(() => { const f = document.querySelector(\'#mixer-view input[aria-label="high fader in decibels"]\'); f.value = "-8"; f.dispatchEvent(new Event("input", { bubbles: true })); f.dispatchEvent(new Event("change", { bubbles: true })); return true; })()'), { low: file_level.low, high: file_level.high });
  await evaluate('import("/playback.js").then((p) => { p.seek(2); return true; })');
  await sleep(1200);
  who = await player();
  check('fader back where it was rendered, then a jump: the render file plays', who.file && !who.graph, who);
  const master = (value) => () => evaluate('(() => { const f = document.querySelector(\'#mixer-view input[aria-label="Master fader in decibels"]\'); f.value = "' + value + '"; f.dispatchEvent(new Event("input", { bubbles: true })); f.dispatchEvent(new Event("change", { bubbles: true })); return true; })()');
  // With Normalize on, the export is brought to its target whatever the master fader says.
  await change('master fader down, normalised', master(-6), { low: file_level.low, high: file_level.high });
  await change('master fader back', master(0), { low: file_level.low, high: file_level.high });
  const masterEffect = () => press('#mixer-view .strip.master button.fx-power');
  await change('older master effect off', masterEffect, { low: file_level.low + 6, high: file_level.high + 6 });
  await change('older master effect on again', masterEffect, { low: file_level.low, high: file_level.high });
  // An older effect switched off from the strip: the track prints itself and takes its place.
  const effect = () => press('#mixer-view .mixer-rail button[aria-label="high effect 1 Gain on"]');
  const louder = await change('older effect off', effect, { low: file_level.low, high: file_level.high + 6 });
  check('older effect: the other track never drops out', louder.low.lowest > file_level.low - 3, louder.low);
  await change('older effect on again', effect, { low: file_level.low, high: file_level.high });
  await evaluate('import("/playback.js").then((p) => { p.seek(2); return true; })');
  await sleep(1200);
  who = await player();
  check('older effect back as rendered, then a jump: the render file plays', who.file && !who.graph, who);
  // A change saved by someone else, an agent or another window, while the song plays.
  const outside = (mute) => async () => {
    const res = await post(studio.base, '/api/track/update', { id: 'demo', track: 'low', mute });
    assert.equal(res.status, 200, JSON.stringify(res.data));
  };
  await change('mute saved outside the page', outside(true), { low: null, high: file_level.high });
  await change('unmute saved outside the page', outside(false), { low: file_level.low, high: file_level.high });
  await evaluate('import("/playback.js").then((p) => { p.seek(2); return true; })');
  await sleep(1200);
  // An older effect's setting is heard while it is moved, before anything is saved.
  await press('#mixer-view .mixer-rail button[aria-label="Open high effect 1: Gain"]');
  await until('document.querySelector(\'[data-effect-panel="track:high/0"] [data-control="gain_db"]\') !== null');
  await sleep(2500);
  const thumb = await evaluate('(() => { const c = document.querySelector(\'[data-effect-panel="track:high/0"] [data-control="gain_db"]\'); const el = c.querySelector("ui-slider-thumb, [role=slider], input[type=range]"); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); const all = c.querySelector("ui-slider") || el; const a = all.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, left: a.x, width: a.width }; })()');
  const mouse = (type, x, y, buttons) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
  const savedGain = async () => JSON.parse(await readFile(file, 'utf8')).tracks.high.fx[0].gain_db;
  await mouse('mouseMoved', thumb.x, thumb.y, 0);
  await mouse('mousePressed', thumb.x, thumb.y, 1);
  await sleep(300);
  const held = await evaluate('__ear.frame()');
  await sleep(200);
  const still = median((await evaluate('__ear.levels(1760, ' + held + ', 0.005)')).db);
  const before = await evaluate('__ear.frame()');
  await mouse('mouseMoved', thumb.left + 2, thumb.y, 1);
  await sleep(600);
  const moving = await evaluate('__ear.levels(1760, ' + before + ', 0.005)');
  const changed = moving.db.findIndex((v) => Math.abs(v - still) > 3);
  const heard_ms = changed < 0 ? null : Math.round((moving.start - before) / 48 + (changed + 1) * 5);
  // Later in the same drag the mix is already the one playing.
  const low_end = median(moving.db.slice(-20));
  const again = await evaluate('__ear.frame()');
  await mouse('mouseMoved', thumb.x, thumb.y, 1);
  await sleep(600);
  const later = await evaluate('__ear.levels(1760, ' + again + ', 0.005)');
  const back_at = later.db.findIndex((v) => Math.abs(v - low_end) > 3);
  const next_ms = back_at < 0 ? null : Math.round((later.start - again) / 48 + (back_at + 1) * 5);
  await mouse('mouseMoved', thumb.left + 2, thumb.y, 1);
  await sleep(600);
  const settled = await evaluate('__ear.frame()');
  await sleep(300);
  // Longer windows than above: a level this low moves with what the other tone leaks into a short one.
  results.measures.knob = { heard_ms, next_ms, was: still, end: median((await evaluate('__ear.levels(1760, ' + settled + ')')).db), saved: await savedGain() };
  check('older effect knob: heard while the hand is still on it, within 200 ms from the render file', Math.abs(still - file_level.high) < 0.7 && heard_ms !== null && heard_ms <= 200, results.measures.knob);
  check('older effect knob: a later move of the same drag is heard within 50 ms', next_ms !== null && next_ms <= 50, results.measures.knob);
  check('older effect knob: nothing saved yet', results.measures.knob.saved === -6, results.measures.knob);
  const held_level = results.measures.knob.end;
  const let_go = await evaluate('__ear.frame()');
  await mouse('mouseReleased', thumb.left + 2, thumb.y, 0);
  await sleep(3000);
  const after_release = await evaluate('__ear.levels(1760, ' + let_go + ')');
  const printed = await evaluate("Promise.all([import('/live.js'), import('/state.js')]).then(([{ live }, { state }]) => ({ inserts: live.inserts.size, file: state.raw.tracks.high.raw }))");
  results.measures.knob.released = { end: median(after_release.db.slice(-20)), highest: Math.max(...after_release.db), lowest: Math.min(...after_release.db), printed, saved: await savedGain() };
  check('older effect knob: the print takes over at the same level', printed.inserts === 0 && results.measures.knob.released.saved !== -6 && Math.abs(results.measures.knob.released.end - held_level) < 0.7, results.measures.knob.released);
  // Paused, changed and started again: the current mix, from the same place.
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Play'");
  const paused = await player();
  await toggle('mute', 'low')();
  await sleep(800);
  await press('#play');
  await until("document.querySelector('#play').textContent === 'Pause'");
  await sleep(400);
  const resumed = await player();
  check('play after a change made while paused: the current mix, from the same place', resumed.graph && !resumed.file && Math.abs(resumed.at - paused.at - 0.4) < 0.4, { paused, resumed });
  await press('#mode-live');
  await sleep(300);
  if (await evaluate("document.querySelector('#play').textContent === 'Play'")) await press('#play');
  await until("document.querySelector('#play').textContent === 'Pause'");
  await sleep(1500);
  const live_level = await steady();
  await change('Live mix: master fader down', master(-6), { low: null, high: live_level.high - 6 });
  await change('Live mix: master fader back', master(0), { low: null, high: live_level.high });

  // A second render of the song makes the first one an older one: picked by name, it plays as it is.
  await press('#play');
  await post(studio.base, '/api/track/update', { id: 'demo', track: 'low', mute: false });
  assert.equal((await post(studio.base, '/api/render', { id: 'demo', tag: 'newer', final: false })).status, 200);
  for (let i = 0; ; i += 1) {
    const jobs = ((await get(studio.base, '/api/jobs')).data.jobs || []).filter((item) => item.kind === 'render_song');
    if (jobs.every((job) => job.status === 'done')) break;
    if (jobs.some((job) => job.status === 'failed') || i > 400) throw new Error('Render failed: ' + JSON.stringify(jobs));
    await sleep(200);
  }
  for (let i = 0; (await get(studio.base, '/api/tags?id=demo&fresh=1')).data.tags.length < 2; i += 1) {
    if (i > 100) throw new Error('The newer render is not listed.');
    await sleep(100);
  }
  await page('Page.navigate', { url: 'about:blank' });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  await sleep(500);
  const loaded = (tag) => "import('/state.js').then(({ state }) => Boolean(state.tag === '" + tag + "' && state.render && state.raw && state.liveOk && state.tags.length > 1))";
  // The page comes back with the render it showed.
  await until("document.querySelector('#play:enabled') !== null && " + loaded('studio'));
  await until("(document.querySelector('#view-mixer').click(), document.querySelector('#mixer-view .tog.mute') !== null)");
  await sleep(1500);
  const pick = async (tag) => {
    await evaluate('(() => { const s = document.querySelector("#tag"); s.value = "' + tag + '"; s.dispatchEvent(new Event("change", { bubbles: true })); return true; })()');
    await until(loaded(tag));
    await until("document.querySelector('#play:enabled') !== null");
    await sleep(1500);
  };
  const start = async () => {
    if (await evaluate("document.querySelector('#play').textContent === 'Play'")) await press('#play');
    await until("document.querySelector('#play').textContent === 'Pause'").catch(async (error) => {
      throw new Error(error.message + await evaluate("import('/state.js').then(({ state, audio }) => JSON.stringify({ tag: state.tag, mode: state.mode, playing: state.playing, button: document.querySelector('#play').textContent, disabled: document.querySelector('#play').disabled, src: audio.src, ready: audio.readyState, error: audio.error?.message, note: document.querySelector('#mode-note').textContent }))"));
    });
    await sleep(1500);
  };
  const playing = () => evaluate("Promise.all([import('/live.js'), import('/state.js')]).then(([{ live }, { state, audio }]) => ({ file: !audio.paused, graph: live.running, tag: audio.src ? new URL(audio.src).searchParams.get('tag') : '', note: document.querySelector('#mode-note').textContent, playing: state.playing }))");
  await press('#mode-master');
  await pick('studio');
  await start();
  await evaluate(PAGE);
  await evaluate('__ear.setup(' + JSON.stringify(RECORDER) + ')');
  await sleep(500);
  const asItIs = await steady();
  let now = await playing();
  check('an older render picked by name plays its own file', now.file && !now.graph && now.tag === 'studio' && Math.abs(asItIs.high - file_level.high) < 0.7, { now, asItIs, file_level });
  check('the older render: the note says it plays as it is', /render studio as it is/.test(now.note), now.note);
  await toggle('mute', 'low')();
  await sleep(2000);
  const afterChange = await steady();
  now = await playing();
  check('the older render goes on as it is after a change', now.file && !now.graph && Math.abs(afterChange.low - asItIs.low) < 0.7 && Math.abs(afterChange.high - asItIs.high) < 0.7, { now, afterChange });
  await pick('newer');
  await start();
  now = await playing();
  const current = await steady();
  check('the newest render picked while playing: the current mix stands in for it', now.graph && !now.file && current.low < -70 && /current mix/.test(now.note), { now, current });
  await pick('studio');
  await start();
  now = await playing();
  const replayed = await steady();
  check('back to the older render while the current mix plays: its file again', now.file && !now.graph && now.tag === 'studio' && Math.abs(replayed.high - asItIs.high) < 0.7 && Math.abs(replayed.low - asItIs.low) < 0.7, { now, replayed });
  await evaluate("(Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }), document.dispatchEvent(new Event('visibilitychange')), true)");
  await page('Page.navigate', { url: 'about:blank' });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  await sleep(500);
  await until("document.querySelector('#play:enabled') !== null && " + loaded('studio'));
  await press('#mode-master');
  await start();
  now = await playing();
  check('after a reload the older render picked by name still plays as it is', now.file && !now.graph && /render studio as it is/.test(now.note), now);

  // The graph stood in and the song came back to the render: a jump to the start plays the file from there.
  const mute = (value) => post(studio.base, '/api/track/update', { id: 'demo', track: 'low', mute: value });
  const currentTime = () => evaluate("import('/state.js').then(({ audio }) => audio.currentTime)");
  const graphSounds = "import('/live.js').then(({ live }) => import('/state.js').then(({ audio }) => live.running && audio.paused))";
  await mute(false);
  await pick('newer');
  await start();
  await evaluate(PAGE);
  await evaluate('__ear.setup(' + JSON.stringify(RECORDER) + ')');
  await sleep(3000);
  await mute(true);
  await until(graphSounds);
  await mute(false);
  await until("/matches this render again/.test(document.querySelector('#mode-note').textContent)");
  await evaluate("import('/playback.js').then((p) => { p.seek(0); return true; })");
  await sleep(700);
  now = await playing();
  const from_start = await currentTime();
  check('a jump to the start, back on the file: it plays from the start', now.file && !now.graph && from_start < 2, { now, from_start });

  // A comparison and a print that fail are asked for again.
  await evaluate("(() => { window.__failed = { same: 0, print: 0 }; const real = window.fetch; const until = performance.now() + 4000; window.fetch = (url, options) => { const kind = Object.keys(window.__failed).find((name) => String(url).includes('/api/live/' + name + '?')); if (!kind || performance.now() > until) return real(url, options); window.__failed[kind] += 1; return Promise.reject(new TypeError('offline')); }; return true; })()");
  assert.equal((await post(studio.base, '/api/track/fx', { id: 'demo', track: 'high', fx: [{ fx: 'Gain', gain_db: -3 }] })).status, 200);
  // Effects the agent changed load the song again, which stops the transport.
  await sleep(9000);
  await start();
  await evaluate(PAGE);
  await evaluate('__ear.setup(' + JSON.stringify(RECORDER) + ')');
  await sleep(500);
  now = await playing();
  const retried = await steady();
  const failed_asks = await evaluate('window.__failed');
  check('a failed comparison and a failed print are tried again', failed_asks.same > 0 && failed_asks.print > 0 && now.graph && !now.file && Math.abs(retried.high - retried.low - 3) < 0.7, { now, retried, failed_asks });

  // The output stage fails while the current mix stands in: the render file takes over.
  await evaluate("import('/live.js').then(({ live }) => { live.monitorFailed(); return true; })");
  await sleep(1500);
  now = await playing();
  const at = await currentTime();
  await sleep(700);
  const later_at = await currentTime();
  check('the output stage fails under the stand-in: the render file plays on', now.file && now.playing && later_at > at + 0.4, { now, at, later_at });

  check('no page errors', !exceptions.length, exceptions);
} finally {
  if (browser) browser.kill();
  await studio?.close();
  await cleanup(tmp);
}
const failed = results.checks.filter((c) => !c.ok);
console.log(JSON.stringify(results.measures));
for (const c of results.checks) console.log((c.ok ? 'ok   ' : 'FAIL ') + c.name + (c.ok ? '' : ' ' + JSON.stringify(c.detail).slice(0, 500)));
assert.equal(failed.length, 0, failed.length + ' checks failed');
console.log('PASS');
