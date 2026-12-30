// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/loop.browser.mjs
// A loop at a tempo whose bar lines fall between two samples, from a later bar: every pass is the first one,
// sample for sample, and the position, Pause and Play, the two modes and Loop off agree about where the song
// is, whether the render holds only the loop or the loop was saved after it. Uses an isolated profile;
// nothing is written to disk except the temporary songs.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const BPM = 137;
const BAR = 240 / BPM;
const LOOP = { enabled: true, start_bar: 4, end_bar: 6 };
// The loop's ends and length in frames: a bar is 84087.59 of them.
const FROM = Math.round(LOOP.start_bar * BAR * 48000);
const TO = Math.round(LOOP.end_bar * BAR * 48000);
const PERIOD = TO - FROM;

// White noise, where a player that reads between two samples loses the top of the band.
const SONG = String.raw`
import sys
from pathlib import Path
import numpy as np, soundfile as sf
sys.path.insert(0, sys.argv[1])
import project
root = Path(sys.argv[2])
project.init_song(root, name='Loop', bpm=float(sys.argv[3]), bars=8)
x = (0.1 * np.random.default_rng(1).standard_normal(int(8 * 240 / float(sys.argv[3]) * 48000))).astype(np.float32)
sf.write(str(root / 'stems/noise.wav'), np.stack([x, x], axis=1), 48000, subtype='PCM_24')
project.add_track(root, 'noise', 'stem', 'stems/noise.wav')
song = project.load_song(root)
if sys.argv[4] == 'loop':
    song['loop'] = {'enabled': True, 'start_bar': 4, 'end_bar': 6}
project.save_song(root, song)
`;

const RECORDER = 'class PawEar extends AudioWorkletProcessor {' +
  // Blocks are counted: Chrome can report a block's frame late, and two would be written on one place.
  'process(inputs) { const l = inputs[0]?.[0] || new Float32Array(128); this.now = this.now === undefined || currentFrame > this.now + 128 ? currentFrame : this.now + 128; this.port.postMessage({ at: this.now, data: l.slice() }); return true; } } registerProcessor("paw-ear", PawEar);';

const python = findPython();
const tmp = await tempDir('paw-loop-');
const results = { checks: [], measures: {} };
const check = (name, ok, detail) => results.checks.push({ name, ok: Boolean(ok), detail });
let studio;
let browser;
try {
  const songs = [];
  for (const [id, kind] of [['looped', 'loop'], ['full', 'plain']]) {
    const dir = join(tmp, id);
    await mkdir(dir, { recursive: true });
    execFileSync(python, ['-B', '-c', SONG, join(repoRoot, 'Tools'), dir, String(BPM), kind], { stdio: ['ignore', 'ignore', 'inherit'] });
    songs.push({ id, dir });
  }
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs });
  for (const { id } of songs) {
    const started = await post(studio.base, '/api/render', { id, tag: 'studio', final: false });
    assert.equal(started.status, 200, JSON.stringify(started.data));
  }
  for (let i = 0; ; i += 1) {
    const jobs = ((await get(studio.base, '/api/jobs')).data.jobs || []).filter((item) => item.kind === 'render_song');
    if (jobs.length === 2 && jobs.every((job) => job.status === 'done')) break;
    if (jobs.some((job) => job.status === 'failed') || i > 400) throw new Error('Render failed: ' + JSON.stringify(jobs));
    await sleep(200);
  }
  // The second song's loop is saved after its render, which therefore holds the whole song.
  const saved = await post(studio.base, '/api/song/loop', { id: 'full', loop: LOOP });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));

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


  const player = () => evaluate("Promise.all([import('/playback.js'), import('/live.js'), import('/state.js')]).then(([p, { live }, { state, audio }]) => ({ mode: state.mode, playing: state.playing, at: p.position(), graph: live.running, file: !audio.paused }))");
  const run = (body) => evaluate("Promise.all([import('/playback.js'), import('/state.js')]).then(async ([p, { state, $ }]) => { " + body + "; return true; })");
  const playing = () => until("document.querySelector('#play').textContent === 'Pause'");
  const inLoop = (at) => at >= LOOP.start_bar * BAR - 0.05 && at <= LOOP.end_bar * BAR + 0.05;
  const stays = async (name) => {
    const seen = [];
    for (let i = 0; i < 6; i += 1) {
      await sleep(900);
      seen.push(await player());
    }
    check(name + ': the song stays in the loop', seen.every((s) => s.playing && inLoop(s.at)), seen.map((s) => s.at));
    return seen.at(-1);
  };

  for (const { id } of songs) {
    await page('Page.navigate', { url: studio.base + '/dashboard?song=' + id });
    await sleep(500);
    await until("document.querySelector('#play:enabled') !== null && import('/state.js').then(({ state }) => state.songId === '" + id + "' && Boolean(state.render && state.raw && state.liveOk))");
    await run("if (!$('loop').checked) $('loop').click(); p.setMode('live'); p.seek(" + (FROM / 48000) + "); void p.playFrom(" + (FROM / 48000) + ")");
    await playing();
    await evaluate("import('/live.js').then(async ({ live }) => { const ctx = live.ctx; await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([" + JSON.stringify(RECORDER) + "], { type: 'text/javascript' }))); const node = new AudioWorkletNode(ctx, 'paw-ear'); window.__rec = []; node.port.onmessage = (e) => window.__rec.push(e.data); live.out.connect(node); node.connect(ctx.destination); return true; })");
    // Again from the start of the loop, now that it is recorded.
    await run("p.seek(" + (FROM / 48000) + ")");
    const startedAt = await evaluate("import('/live.js').then(({ live }) => Math.round(live.startedAt * 48000))");
    await sleep(Math.ceil((4 * PERIOD) / 48) + 500);
    const passes = await evaluate("(() => { const all = window.__rec; const base = all[0].at; const x = new Float32Array(all.at(-1).at + 128 - base); for (const c of all) x.set(c.data, c.at - base); const from = " + startedAt + " - base + 2000; const worst = []; for (let k = 1; k < 4; k += 1) { let d = 0; let top = 0; for (let i = from; i < from + " + PERIOD + " - 4000; i += 1) { d = Math.max(d, Math.abs(x[i + k * " + PERIOD + "] - x[i])); top = Math.max(top, Math.abs(x[i])); } worst.push([d, top]); } return worst; })()");
    check(id + ': passes 2 to 4 of the loop are pass 1, sample for sample', passes.every(([d, top]) => top > 0.05 && d < 1e-6), passes);

    let now = await player();
    check(id + ', Live: the position is in the loop', inLoop(now.at), now);
    // The lanes show the whole song, eight bars and the full render's two seconds of tail.
    const whole = 8 * BAR + (id === 'full' ? 2 : 0);
    const head = await evaluate("(() => { const h = document.querySelector('#timeline .playhead'); const a = h.getBoundingClientRect(), b = h.parentElement.getBoundingClientRect(); return (a.left - b.left) / b.width; })()");
    check(id + ', Live: the playhead is drawn in the loop', head > (LOOP.start_bar * BAR) / whole - 0.02 && head < (LOOP.end_bar * BAR) / whole + 0.02, head);
    await run('p.pause()');
    const paused = await player();
    await run('void p.togglePlay()');
    await playing();
    await sleep(300);
    now = await player();
    check(id + ', Live: Play after Pause goes on from there', inLoop(now.at) && (now.at - paused.at + PERIOD / 48000) % (PERIOD / 48000) < 0.8, { paused: paused.at, now: now.at });

    await run('p.pause()');
    const before = await player();
    await run("p.setMode('master')");
    const after = await player();
    check(id + ': a switch to Engine master keeps the place', Math.abs(after.at - before.at) < 0.06, { before: before.at, after: after.at });
    await run('void p.togglePlay()');
    await playing();
    now = await stays(id + ', Engine master');
    check(id + ', Engine master: ' + (id === 'looped' ? 'the render file plays' : 'the current mix plays'), id === 'looped' ? now.file && !now.graph : now.graph && !now.file, now);
    const left = await player();
    await run("p.setMode('live'); void p.togglePlay()");
    await playing();
    await sleep(300);
    now = await player();
    check(id + ': a switch back to Live keeps the place', inLoop(now.at) && (now.at - left.at + PERIOD / 48000) % (PERIOD / 48000) < 0.9, { left: left.at, now: now.at });

    await run("p.pause(); $('loop').click(); p.seek(" + (LOOP.end_bar * BAR - 1) + "); void p.togglePlay()");
    await playing();
    await sleep(2000);
    now = await player();
    check(id + ', Loop off: Live goes on past the loop', now.playing && now.at > LOOP.end_bar * BAR + 0.5, now);
    await run('p.pause()');
  }
  check('no page errors', !exceptions.length, exceptions);
} finally {
  if (browser) browser.kill();
  await studio?.close();
  await cleanup(tmp);
}
const failed = results.checks.filter((c) => !c.ok);
for (const c of results.checks) console.log((c.ok ? 'ok   ' : 'FAIL ') + c.name + (c.ok ? '' : ' ' + JSON.stringify(c.detail).slice(0, 500)));
assert.equal(failed.length, 0, failed.length + ' checks failed');
console.log('PASS');
