// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/live.late.browser.mjs
// Audio that comes too late to start may be lost, but what follows it is never out of place: in a real browser
// the page is held up while Live schedules, and every sample heard is compared with the one due at its frame.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, pluginRoot, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const RATE = 48000;
const FRAMES = 12 * RATE;
// A float stereo WAV whose sample says which frame it is.
const stem = Buffer.alloc(44 + FRAMES * 8);
stem.write('RIFF', 0); stem.writeUInt32LE(36 + FRAMES * 8, 4); stem.write('WAVEfmt ', 8); stem.writeUInt32LE(16, 16);
stem.writeUInt16LE(3, 20); stem.writeUInt16LE(2, 22); stem.writeUInt32LE(RATE, 24); stem.writeUInt32LE(RATE * 8, 28);
stem.writeUInt16LE(8, 32); stem.writeUInt16LE(32, 34); stem.write('data', 36); stem.writeUInt32LE(FRAMES * 8, 40);
for (let i = 0; i < FRAMES; i += 1) {
  stem.writeFloatLE((i + 1) / 16777216, 44 + i * 8);
  stem.writeFloatLE((i + 1) / 16777216, 48 + i * 8);
}

// Counts its own frames as the core's processor does: Chrome can report a block late, never early.
const RECORDER = `registerProcessor('paw-late-recorder', class extends AudioWorkletProcessor {
  process(inputs) {
    this.frame = this.frame === undefined || currentFrame > this.frame + 128 ? currentFrame : this.frame + 128;
    const x = inputs[0][0];
    if (x) this.port.postMessage([this.frame, x.slice()]);
    return true;
  }
});`;

const server = createServer((request, response) => {
  const path = request.url.split('?')[0];
  if (path === '/stem') {
    const [from, to] = request.headers.range.slice(6).split('-').map(Number);
    response.statusCode = 206;
    return response.end(stem.subarray(from, to + 1));
  }
  const javascript = /\.m?js$/.test(path);
  response.setHeader('content-type', javascript ? 'text/javascript' : 'text/html');
  if (path === '/recorder.js') return response.end(RECORDER);
  if (!javascript) return response.end('<!doctype html><title>late</title>');
  try {
    return response.end(readFileSync(join(pluginRoot, 'miniapp', 'client', path)));
  } catch {
    response.statusCode = 404;
    return response.end();
  }
});

async function page() {
  const { Stem, StreamVoice } = await import('/stream.js');
  const { live } = await import('/live.js');
  const RATE = 48000;
  const ctx = new AudioContext({ sampleRate: RATE });
  await ctx.resume();
  await ctx.audioWorklet.addModule('/recorder.js');
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const hold = (ms) => { const until = performance.now() + ms; while (performance.now() < until); };
  // Holds the page up once, at the next call of ctx[name].
  const holdAt = (name, ms) => {
    ctx[name] = (...args) => {
      delete ctx[name];
      const made = ctx[name](...args);
      hold(ms);
      return made;
    };
  };
  const record = () => {
    const node = new AudioWorkletNode(ctx, 'paw-late-recorder', { numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    const blocks = [];
    node.port.onmessage = (event) => blocks.push(event.data);
    node.connect(ctx.destination);
    return { node, blocks };
  };
  const soon = () => Math.ceil(((ctx.currentTime + 0.05) * RATE) / 128) * 128;
  const compare = (blocks, start, due, since) => {
    const out = { heard: 0, heardSince: 0, wrong: 0, firstWrong: null };
    for (const [frame, block] of blocks) {
      for (let i = 0; i < block.length; i += 1) {
        if (block[i] === 0) continue;
        const at = frame + i - start;
        const index = Math.round(block[i] * 16777216) - 1;
        out.heard += 1;
        if (frame + i >= since) out.heardSince += 1;
        if (index !== due(at)) { out.wrong += 1; out.firstWrong ??= { at, index }; }
      }
    }
    return out;
  };
  const result = {};

  {
    const piece = await Stem.open('/stem', 'a', RATE);
    await piece.ready(0);
    const out = record();
    let lost = 0;
    const voice = new StreamVoice(ctx, piece, (seconds) => { lost += seconds; });
    voice.connect(out.node);
    const start = soon();
    holdAt('createBuffer', 150);
    voice.start(start / RATE, 0);
    const timer = setInterval(() => voice.pump(), 100);
    await wait(1000);
    // Long enough for every piece already scheduled to run out, then again while the next one is made.
    hold(5000);
    const resumed = Math.round(ctx.currentTime * RATE);
    holdAt('createBuffer', 150);
    voice.pump();
    await wait(1500);
    clearInterval(timer);
    voice.stop();
    result.pieces = { ...compare(out.blocks, start, (at) => at, resumed), lost };
  }

  for (const [name, bounds] of [['whole', null], ['looped', { start: 1, end: 1.5 }]]) {
    const buffer = ctx.createBuffer(2, 8 * RATE, RATE);
    for (let c = 0; c < 2; c += 1) buffer.getChannelData(c).forEach((_, i, data) => { data[i] = (i + 1) / 16777216; });
    const out = record();
    let lost = 0;
    Object.assign(live, { ctx, bounds, late: (seconds) => { lost += seconds; } });
    const start = soon();
    const from = bounds ? RATE + 4800 : 0;
    holdAt('createBufferSource', 700);
    const { source } = live.startWhole(buffer, out.node, start / RATE, from / RATE);
    await wait(1500);
    source.stop();
    const due = (at) => (bounds ? RATE + ((from - RATE + at) % (RATE / 2)) : from + at);
    result[name] = { ...compare(out.blocks, start, due, start), lost };
  }

  {
    const buffer = ctx.createBuffer(1, RATE, RATE);
    buffer.getChannelData(0).forEach((_, i, data) => { data[i] = (i + 1) / 16777216; });
    const out = record();
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(out.node);
    const start = soon();
    hold(150);
    source.start(start / RATE);
    await wait(500);
    source.stop();
    result.unguarded = compare(out.blocks, start, (at) => at, start);
  }
  return result;
}

const tmp = await tempDir('paw-late-');
let browser;
let result;
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 60000);
    pending.set(id, (item) => { clearTimeout(timeout); pending.delete(id); if (item.error) reject(new Error(item.error.message)); else resolve(item.result); });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'http://127.0.0.1:' + server.address().port + '/' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await sleep(1000);
  const answer = await send('Runtime.evaluate', { expression: '(' + page + ')()', returnByValue: true, awaitPromise: true }, sessionId);
  assert.ok(!answer.exceptionDetails, answer.exceptionDetails?.exception?.description);
  result = answer.result.value;
} finally {
  browser?.kill();
  server.close();
  await cleanup(tmp);
}

let failed = 0;
const check = (name, ok, detail) => {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + ' ' + JSON.stringify(detail));
  if (!ok) failed += 1;
};
check('late pieces are lost, and every sample after them is where it belongs', result.pieces.wrong === 0 && result.pieces.lost > 0.1 && result.pieces.heardSince > RATE / 2, result.pieces);
check('a whole stem that starts late starts in step', result.whole.wrong === 0 && result.whole.lost > 0.5 && result.whole.heard > RATE / 2, result.whole);
check('a looped stem that starts late starts in step', result.looped.wrong === 0 && result.looped.lost > 0.5 && result.looped.heard > RATE / 2, result.looped);
check('the comparison can fail: a plain late start is shifted', result.unguarded.wrong > 1000, result.unguarded);
assert.equal(failed, 0, 'A check failed.');
