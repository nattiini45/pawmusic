// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/maximizer.browser.mjs
// Songs whose master ends in the maximizer keep their level when Engine master leaves the render file, and
// songs with something Live cannot play (ducking, a reference match, a whole-song turn-down) stay on the file until the next render.
// Records what leaves Studio on synthetic songs with one sine per track. Uses an isolated profile; nothing is
// written to disk except the temporary songs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

// A key that hits on every beat, and two held tones beside it.
const TONES = { key: { pitch: 45, hz: 110 }, bass: { pitch: 69, hz: 440 }, pad: { pitch: 93, hz: 1760 } };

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

const results = [];
const check = (name, ok, detail) => results.push({ name, ok: Boolean(ok), detail });
const round = (value) => Math.round(value * 10) / 10;

async function onSong(master, gainDb, work) {
  const tmp = await tempDir('paw-maximizer-');
  const dir = join(tmp, 'song');
  let studio;
  let browser;
  try {
    await makeSong({ python: findPython(), root: dir, bars: 8, tracks: Object.entries(TONES).map(([id, tone]) => ({
      id, engine: { type: 'synth', name: 'sine', preset: null, params: {} }, gain_db: gainDb,
      notes: id === 'key' ? Array.from({ length: 32 }, (_, i) => ({ beat: i, dur: 0.4, pitch: tone.pitch, vel: 110, ch: 0, track: 0 }))
        : [{ beat: 0, dur: 31, pitch: tone.pitch, vel: 100, ch: 0, track: 0 }],
    })) });
    const file = join(dir, 'song.json');
    const song = JSON.parse(await readFile(file, 'utf8'));
    for (const key of ['mix', 'limiter', 'ceiling_db', 'true_peak_ceiling_dbtp', 'normalize', 'loudness_target_lufs', 'sidechain', 'reference']) delete song.master[key];
    Object.assign(song.master, { gain_db: 0, fx: [] }, master);
    if (master.reference) await copyFile(await tone(tmp), join(dir, master.reference.path));
    await writeFile(file, JSON.stringify(song, null, 2) + '\n');
    studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
    const render = async (tag) => {
      assert.equal((await post(studio.base, '/api/render', { id: 'demo', tag, final: false })).status, 200);
      for (let i = 0; ; i += 1) {
        const jobs = ((await get(studio.base, '/api/jobs')).data.jobs || []).filter((item) => item.kind === 'render_song');
        if (jobs.length && jobs.every((job) => job.status === 'done') && (await get(studio.base, '/api/tags?id=demo&fresh=1')).data.tags.some((item) => item.tag === tag)) break;
        if (jobs.some((job) => job.status === 'failed') || i > 400) throw new Error('Render failed: ' + JSON.stringify(jobs));
        await sleep(200);
      }
    };
    await render('studio');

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
    const open = async () => {
      await page('Page.navigate', { url: 'about:blank' });
      await page('Page.navigate', { url: studio.base + '/dashboard' });
      await sleep(500);
      await until("document.querySelector('#play:enabled') !== null && import('/state.js').then(({ state }) => Boolean(state.render && state.raw && state.liveOk))", 900);
      await press('#mode-master');
      await press('#play');
      await until("document.querySelector('#play').textContent === 'Pause'");
      await evaluate(PAGE);
      await evaluate('__ear.setup(' + JSON.stringify(RECORDER) + ')');
      await sleep(800);
    };
    // The level of each tone over four whole beats, so that where the reading starts does not move its middle.
    const measure = async () => {
      await evaluate("import('/playback.js').then((p) => { p.seek(1.5); return true; })");
      await sleep(800);
      const from = await evaluate('__ear.frame()');
      await sleep(2600);
      const out = {};
      for (const [id, { hz }] of Object.entries(TONES)) {
        const db = (await evaluate('__ear.levels(' + hz + ', ' + from + ')')).db.slice(0, 100).sort((a, b) => a - b);
        out[id] = { low: db[Math.floor(db.length * 0.03)], mid: db[db.length >> 1], high: db[Math.floor(db.length * 0.97)] };
      }
      return out;
    };
    const player = () => evaluate("Promise.all([import('/live.js'), import('/state.js')]).then(([{ live }, { audio }]) => ({ file: !audio.paused, graph: live.running, note: document.querySelector('#mode-note').textContent }))");
    const set = async (track, values) => assert.equal((await post(studio.base, '/api/track/update', { id: 'demo', track, ...values })).status, 200);
    await open();
    await work({ evaluate, until, press, open, measure, player, set, render, studio, dir });
    assert.deepEqual(exceptions, [], 'page errors');
  } finally {
    browser?.kill();
    await studio?.close();
    await sleep(300);
    await cleanup(tmp).catch(() => {});
  }
}

// Two seconds of a tone, for a reference match to aim at.
async function tone(dir) {
  const frames = 96000;
  const data = Buffer.alloc(44 + frames * 4);
  data.write('RIFF', 0); data.writeUInt32LE(36 + frames * 4, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(2, 22); data.writeUInt32LE(48000, 24);
  data.writeUInt32LE(192000, 28); data.writeUInt16LE(4, 32); data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i += 1) for (let c = 0; c < 2; c += 1) data.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 1000 * i / 48000)), 44 + i * 4 + c * 2);
  const path = join(dir, 'aim.wav');
  await writeFile(path, data);
  return path;
}

// The short hits are read at their loudest; a held tone at its middle, or under ducking at its loudest too.
const apart = (a, b, pad = 'mid') => Object.fromEntries(Object.entries({ key: 'high', bass: 'mid', pad }).map(([id, at]) => [id, round(b[id][at] - a[id][at])]));
const within = (steps, expected = {}) => Object.entries(steps).every(([id, step]) => round(Math.abs(step - (expected[id] || 0))) <= 0.2);

for (const [name, master] of [
  ['ceiling -1', { ceiling_db: -1 }],
  ['ceiling -0.1', { ceiling_db: -0.1 }],
  // Loud enough that the export turns the whole song down to hold the ceiling.
  ['ceiling -1, turned down for its peaks', { ceiling_db: -1, gain_db: 6 }],
  ['ceiling -1, normalised', { ceiling_db: -1, normalize: true, loudness_target_lufs: -14 }],
  ['ceiling -0.1, normalised', { ceiling_db: -0.1, normalize: true, loudness_target_lufs: -14 }],
]) {
  await onSong(master, -8, async ({ measure, player, set, render, open, until, press, evaluate, studio }) => {
    const filed = await measure();
    let who = await player();
    check(name + ': the render file plays', who.file && !who.graph, who);
    await set('key', { gain_db: -8.3 });
    await until("import('/live.js').then(({ live }) => live.running)");
    await sleep(1500);
    const mixed = await measure();
    who = await player();
    const step = apart(filed, mixed);
    check(name + ': crossing to the current mix, only the change is heard', who.graph && !who.file && within(step, { key: -0.3 }), { step, who });
    // The master fader is ahead of the maximizer, as in the export.
    if (!master.normalize) assert.equal((await post(studio.base, '/api/song/master', { id: 'demo', master: { gain_db: (master.gain_db || 0) + 4 } })).status, 200);
    await sleep(3000);
    const faded = master.normalize ? mixed : await measure();
    // What an export of the whole song turns itself down by for its peaks is that export's own.
    const turned = async (tag) => (await get(studio.base, '/api/render?id=demo&tag=' + tag + '&fresh=1')).data.receipt.master.peak_gain_db;
    // The export of the song as it is now.
    await render('after');
    await open();
    await until("import('/state.js').then(({ state }) => state.tag === 'after' || (document.querySelector('#tag').value = 'after', document.querySelector('#tag').dispatchEvent(new Event('change', { bubbles: true })), false))");
    await until("document.querySelector('#play:enabled') !== null && import('/state.js').then(({ state }) => Boolean(state.render && state.raw && state.liveOk))", 900);
    await sleep(1000);
    if (await evaluate("document.querySelector('#play').textContent === 'Play'")) await press('#play');
    await sleep(800);
    const exported = await measure();
    who = await player();
    const own = round((await turned('studio')) - (await turned('after')));
    const each = { key: own, bass: own, pad: own };
    check(name + ': the current mix is the export of the same song', who.file && within(apart(exported, faded), each), { apart: apart(exported, faded), own, who });
    // Live mix does not bring a song to its loudness target, with or without a maximizer.
    if (master.normalize) return;
    await press('#mode-live');
    await sleep(500);
    if (await evaluate("document.querySelector('#play').textContent === 'Play'")) await press('#play');
    await sleep(800);
    const live = await measure();
    check(name + ': Live mix is the export, 6 dB down', within(apart(exported, live), { key: -6, bass: -6, pad: -6 }), { apart: apart(exported, live), own, up: apart(mixed, faded) });
  });
}

for (const [name, master, says] of [
  ['ducking', { sidechain: { key_track: 'key', targets: { pad: 0.5 }, attack_ms: 5, release_ms: 120 } }, /ducking/],
  ['reference match', { reference: { path: 'aim.wav', match: ['rms'], amount: 0.5 } }, /reference match/],
  // A target so loud that the export limits the song a second time.
  ['loudness limiting', { ceiling_db: -1, normalize: true, loudness_target_lufs: -3 }, /loudness limiting/],
  // One gain over the whole song, worked out from its highest peak: Live does not have it.
  ['whole-song turn-down', { limiter: 'fixed_gain', ceiling_db: -24 }, /whole-song turn-down/],
]) {
  await onSong(master, -14, async ({ measure, player, set, studio, dir }) => {
    const same = async () => (await get(studio.base, '/api/live/same?id=demo&tag=studio')).data.same;
    const filed = await measure();
    await set('key', { gain_db: -14.3 });
    await sleep(3000);
    const after = await measure();
    const who = await player();
    const swing = (levels) => round(levels.pad.high - levels.pad.low);
    check(name + ': the file plays on after a change, unchanged', who.file && !who.graph && within(apart(filed, after, 'high')) && Math.abs(swing(after) - swing(filed)) <= 0.5, { step: apart(filed, after, 'high'), swing: [swing(filed), swing(after)], who });
    if (name === 'ducking') check('ducking: it is heard in the file', swing(filed) > 4, swing(filed));
    check(name + ': the mode note says it waits for the next render', says.test(who.note) && /heard after the next render/.test(who.note), who.note);
    if (!master.reference) return;
    // Another recording under the reference's name: the render no longer holds what an export would use.
    await set('key', { gain_db: -14 });
    const before = await same();
    const path = join(dir, master.reference.path);
    const data = await readFile(path);
    data.writeInt16LE(0, 44);
    data.writeInt16LE(12000, 48);
    await writeFile(path, data);
    check(name + ': another file under its name is not the same song', before === true && await same() === false, { before });
  });
}

for (const item of results) console.log((item.ok ? 'ok   ' : 'FAIL ') + item.name + (item.ok ? '' : ' ' + JSON.stringify(item.detail)));
assert.equal(results.filter((item) => !item.ok).length, 0, 'checks failed');
console.log('PASS');
