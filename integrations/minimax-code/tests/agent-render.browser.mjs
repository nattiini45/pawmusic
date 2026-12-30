// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/agent-render.browser.mjs
// An open Studio plays what an agent just rendered: no page reload, no pause, no jump of the playhead and no
// Changes entry for the render. Covers an instrument switch followed by a render, and its Undo followed by a
// render, on the real Studio and real MCP agent with a synthetic song.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const notes = Array.from({ length: 128 }, (_, i) => ({ beat: i, dur: 0.9, pitch: 60 + (i % 5), vel: 100, ch: 0, track: 0 }));
const tmp = await tempDir('paw-agent-render-');
const dir = join(tmp, 'song');
let studio;
let mcp;
let browser;
const failures = [];
const exceptions = [];
const check = (ok, message, detail) => { if (process.env.TRACE) console.error('CHECK', ok, message, JSON.stringify(detail ?? '')); if (!ok) failures.push(message + (detail ? ' ' + JSON.stringify(detail) : '')); };

try {
  await makeSong({ python: findPython(), root: dir, name: 'Agent Render', bpm: 120, bars: 48, tracks: [
    { id: 'keys', engine: { type: 'synth', name: 'pluck', preset: null, params: {} }, notes },
  ] });
  // A slow host can spend more than the length of the song on two renders. Keep
  // the entire performance playing continuously, including natural wraps.
  execFileSync(findPython(), ['-B', '-c', `
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import project
root = Path(sys.argv[2])
song = project.load_song(root)
song["loop"] = {"enabled": True, "start_bar": 0, "end_bar": song["bars"]}
project.save_song(root, song)
`, join(repoRoot, 'Tools'), dir], { timeout: 60000, windowsHide: true });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'agent-render-test', version: '1' } });
  const tool = async (name, args) => {
    const res = await mcp.request('tools/call', { name, arguments: args });
    assert.ok(!res.error && !res.result.isError, JSON.stringify(res));
    return JSON.parse(res.result.content[0].text);
  };
  const finished = async (id) => {
    for (const end = Date.now() + 600000; Date.now() < end;) {
      const job = ((await get(studio.base, '/api/jobs')).data.jobs || []).find((item) => item.id === id);
      if (job && job.status !== 'running') return job;
      await sleep(150);
    }
    throw new Error('render job did not finish in time');
  };
  const agentRender = async () => {
    const began = Date.now();
    const job = await finished((await tool('studio_render', { songId: 'demo' })).id);
    if (process.env.TRACE) console.error('Render took', Date.now() - began);
    assert.equal(job.status, 'done', JSON.stringify(job.error));
  };
  await agentRender();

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
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 60000);
    pending.set(id, (item) => { clearTimeout(timeout); pending.delete(id); if (item.error) reject(new Error(item.error.message)); else resolve(item.result); });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Runtime.enable');
  await page('Page.enable');
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const evaluate = async (expression) => {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 30000) => {
    for (let i = 0; i < Math.ceil(ms / 100); i++) {
      if (await evaluate(expression).catch(() => false)) return true;
      await sleep(100);
    }
    return false;
  };
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  assert.ok(await until("document.querySelector('#play:enabled') && import('/state.js').then(({ state }) => Boolean(state.render && state.mode === 'live'))"), 'the song opens in Live');
  const point = await evaluate("(() => { const b = document.querySelector('#play').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()");
  for (const type of ['mousePressed', 'mouseReleased']) await page('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  assert.ok(await until("import('/state.js').then(({ state }) => state.playing)"), 'Live plays');
  await sleep(500);
  // Compare the playhead with the audio clock while the agent works. Both reads
  // must refer to the same render quantum, even on an oversubscribed host.
  assert.ok(await until("import('/live.js').then(({ live }) => live.running && !live.priming && live.bounds && live.bounds.end - live.bounds.start === 96)"), 'full song loop is running');
  await evaluate(`Promise.all([import('/state.js'), import('/live.js')]).then(([{ state }, { live }]) => {
    window.__opened = 1;
    window.__live = live;
    window.__state = state;
    const t = window.__trace = { paused: 0, unreadable: 0, count: 0, wraps: 0, min: Infinity, max: -Infinity };
    let previous = 0;
    setInterval(() => {
      if (!state.playing || !live.running) { t.paused += 1; return; }
      for (let attempt = 0; attempt < 4; attempt++) {
        const clock = live.ctx.currentTime;
        const heard = live.time();
        if (clock !== live.ctx.currentTime) continue;
        if (previous > 48 && heard < 48) t.wraps++;
        previous = heard;
        const d = heard + 96 * t.wraps - clock;
        t.count++;
        t.min = Math.min(t.min, d);
        t.max = Math.max(t.max, d);
        return;
      }
      t.unreadable++;
    }, 20);
  })`);
  const trace = () => evaluate('({ ...window.__trace, same: window.__opened === 1 })');
  // What Live plays on keys, against what the server's render holds now.
  const playsDisk = () => evaluate(`(async () => {
    const live = window.__live;
    const res = await fetch('/api/audio?id=demo&tag=studio&kind=raw&name=keys&fresh=1');
    const disk = await live.ctx.decodeAudioData(await res.arrayBuffer());
    const voice = live.voices.find((v) => v.id === 'keys' && !v.ending && !v.preview);
    if (!voice) return false;
    const a = voice.source.buffer.getChannelData(0);
    const b = disk.getChannelData(0);
    return a.length === b.length && a.every((value, i) => value === b[i]);
  })()`);
  const rows = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries;
  const step = async (name, change, engineName) => {
    const before = (await rows()).length;
    // Compare the same 96,000 samples in the page. A string round trip over
    // the debugging pipe can itself stall the page during the playback test.
    assert.equal(await evaluate("window.__old = window.__live.buffers.get('keys').getChannelData(0).slice(0, 96000); window.__old.length"), 96000);
    await change();
    await agentRender();
    const swapped = await until(`window.__live.voices.some((v) =>
      v.id === 'keys' && !v.ending && !v.preview &&
      v.source.buffer.getChannelData(0).subarray(0, 96000).some((value, i) => value !== window.__old[i]))`, 20000);
    check(swapped, name + ': Live plays the new render');
    check(swapped && await playsDisk(), name + ': what Live plays is the render on disk');
    await sleep(3500);
    const t = await trace();
    check(t.same, name + ': the page was not reloaded', t);
    check(t.unreadable === 0 && t.count > 0, name + ': observed the audio clock', t);
    check(t.paused === 0, name + ': Live never paused', t);
    check(t.max - t.min < 0.005, name + ': the playhead never jumped', t);
    check(await evaluate("window.__state.song.song.tracks.keys.engine.name") === engineName, name + ': Studio shows the instrument ' + engineName);
    const added = (await rows()).slice(before).map((entry) => entry.kind);
    check(added.length === 1, name + ': the only new Changes entry is the change itself, none for the render', added);
  };
  await step('switch and render', () => tool('studio_set_engine', { songId: 'demo', track: 'keys', type: 'synth', name: 'saw' }), 'saw');
  await step('undo and render', () => tool('studio_undo', { songId: 'demo' }), 'pluck');
  check(!exceptions.length, 'no page errors', exceptions);
} finally {
  browser?.kill();
  if (mcp) await mcp.close();
  if (studio) await studio.close();
  await cleanup(tmp);
}

assert.deepEqual(failures, []);
console.log('agent-render.browser.mjs: ok');
