// Run explicitly with Node 22+ and Chrome or Edge: node tests/window-refresh.browser.mjs
// A real dashboard with two other writers: the person's other window and an agent. The open page shows
// what they change, names its revision when it replaces a list, and is refused over a change it has not
// shown yet. Synthetic MIDI only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/local/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const tmp = await tempDir('paw-window-browser-');
const dir = join(tmp, 'song');
let studio;
let mcp;
let browser;
const log = [];
try {
  await makeSong({ python: findPython(), root: dir, bars: 4, tracks: [
    { id: 'bass', notes: [{ beat: 0, dur: 4, pitch: 36, vel: 100, ch: 0, track: 0 }], fx: [{ fx: 'Gain', gain_db: -1 }] },
    { id: 'keys', notes: [{ beat: 0, dur: 1, pitch: 60, vel: 96, ch: 0, track: 0 }], fx: [{ fx: 'Gain', gain_db: -2 }] },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'window-test', version: '1' } });
  const key = JSON.parse(await readFile(join(studio.dataDir, 'window.json'), 'utf8')).key;
  const window = async (path, body) => {
    const res = await fetch(studio.base + path, { method: 'POST', headers: { authorization: 'Window ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'demo', ...body }) });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  };
  const saved = async () => (await get(studio.base, '/api/song?id=demo&fresh=1')).data;

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--no-sandbox', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const exceptions = [];
  const sent = [];
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails);
      if (item.method === 'Network.requestWillBeSent' && item.params.request.method === 'POST') sent.push({ path: new URL(item.params.request.url).pathname, body: item.params.request.postData });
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
  await page('Network.enable');
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  const evaluate = async (expression) => {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, label = expression) => {
    for (let i = 0; i < 150; i++) {
      if (await evaluate(expression).catch(() => false)) return;
      await sleep(100);
    }
    throw new Error(label + ' timed out. ' + JSON.stringify(exceptions));
  };
  const shown = (path) => `(async () => { const { state } = await import('/state.js'); return JSON.stringify(state.song?.song.${path} ?? null); })()`;
  const shows = (path, value) => until(`(async () => (await ${shown(path)}) === ${JSON.stringify(JSON.stringify(value))})()`, path + ' = ' + JSON.stringify(value));
  const status = () => evaluate("document.querySelector('#status')?.textContent + ' | ' + (document.querySelector('#status')?.title || '')");
  const writeFx = (track, gain) => evaluate(`(async () => { const { writeTrackFx } = await import('/fx.js'); const done = await writeTrackFx('${track}', [{ fx: 'Gain', gain_db: ${gain} }]); return Boolean(done); })()`);
  await until("document.querySelector('#song-line')?.textContent.includes('BPM')");
  await sleep(1000);

  // 1. The other window's fader move shows on the open page without a reload by hand.
  await window('/api/track/update', { track: 'keys', gain_db: -7 });
  await shows('tracks.keys.gain_db', -7);
  await sleep(500);
  log.push('other window: fader move shown; status "' + await status() + '"');
  assert.doesNotMatch(await status(), /agent/i, 'the status does not blame the agent');

  // 2. The page replaces a chain twice; each names the revision it shows.
  assert.equal(await writeFx('bass', -3), true, await status());
  assert.equal(await writeFx('bass', -4), true, await status());
  const bodies = sent.filter((item) => item.path === '/api/track/fx').map((item) => JSON.parse(item.body));
  assert.equal(bodies.length, 2);
  for (const body of bodies) assert.match(body.expect_revision, /^[0-9a-f]{16}$/);
  assert.equal((await saved()).song.tracks.bass.fx[0].gain_db, -4);
  log.push('page: two chain replacements sent expect_revision and both landed');

  // 3. The other window changes a chain and the page writes over it before it has read the change.
  const before = sent.length;
  await window('/api/track/fx', { track: 'keys', fx: [{ fx: 'Gain', gain_db: -9 }], expect_revision: (await saved()).revision });
  const landed = await writeFx('keys', -5);
  if (landed) assert.equal(await evaluate(shown('tracks.keys.fx')).then((text) => JSON.parse(text)[0].gain_db), -9, 'only a page that had already read the change may replace it');
  else {
    assert.equal((await saved()).song.tracks.keys.fx[0].gain_db, -9, 'the other window kept its chain');
    const alert = await evaluate("document.querySelector('#alert').textContent");
    assert.match(alert, /Changed since you read the song: keys's effect/, 'the refusal says what changed');
    log.push('page: stale chain refused, "' + alert + '"');
  }
  assert.ok(sent.length > before);
  await shows('tracks.keys.fx', (await saved()).song.tracks.keys.fx);

  // 4. After reading the change the page may replace it.
  assert.equal(await writeFx('keys', -6), true, await status());
  assert.equal((await saved()).song.tracks.keys.fx[0].gain_db, -6);
  log.push('page: after showing the change, its replacement landed');

  // 5. ABC shown before the other window rewrote the track: Apply is refused, the typed text stays, and
  // only a second Apply replaces the newer notes.
  const typed = 'X:1\nL:1/4\nK:C\nG G G G|';
  await evaluate(`(async () => { const midi = await import('/midi.js'); await midi.loadMidi('keys'); await midi.showAbc(); document.getElementById('abc-text').value = ${JSON.stringify(typed)}; })()`);
  await window('/api/abc', { track: 'keys', abc: 'X:1\nL:1/4\nK:C\nE E|', expect_revision: (await saved()).revision });
  await sleep(4500);
  const apply = () => evaluate("(async () => { const midi = await import('/midi.js'); await midi.applyAbc(); return [document.getElementById('abc-note').textContent, document.getElementById('abc-text').value]; })()");
  const notes = async () => (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json.notes.length;
  await evaluate("(async () => { const midi = await import('/midi.js'); await midi.loadMidi('keys'); })()");
  const [note, text] = await apply();
  assert.match(note, /notes changed.*Apply again/, note);
  assert.equal(text, typed, 'the typed text is still there');
  assert.equal(await notes(), 2, 'nothing was written');
  const [applied] = await apply();
  assert.match(applied, /Applied 4 notes/, applied);
  assert.equal(await notes(), 4);
  log.push('page: ABC typed over an older read was refused and kept, then applied on the second press');

  // 6. An agent change still shows as before.
  const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action: 'track.update', args: { id: 'demo', track: 'bass', gain_db: -11 } } });
  assert.equal(res.result.isError, false, res.result.content[0].text);
  await shows('tracks.bass.gain_db', -11);
  log.push('agent: fader move still shown');

  // 7. The other window, minimised after use: it says nothing about that with its requests and answers that it
  // is not on screen. The page is, so the page is asked and the agent's change goes through.
  let minimised = true;
  const otherWindow = (async () => {
    const headers = { authorization: 'Window ' + key };
    while (minimised) {
      const asked = await (await fetch(studio.base + '/api/session/next?client=window-min-0001&kind=window&idle=0', { headers })).json().catch(() => ({}));
      if (asked.id) {
        await fetch(studio.base + '/api/session/reply', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ id: asked.id, client: 'window-min-0001', result: asked.type === 'context' ? { tab: { tab: 'window', visible: false }, ambiguity: ['no-visible-studio-tab'] } : { saved: true } }) });
      }
      await sleep(100);
    }
  })();
  const call = async (action, args) => {
    const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args } });
    assert.equal(reply.result.isError, false, reply.result.content[0].text);
    return JSON.parse(reply.result.content[0].text);
  };
  try {
    await sleep(500);
    assert.equal((await call('get.context', { id: 'demo' })).tab.visible, true, 'the page on screen answers');
    await call('track.update', { id: 'demo', track: 'bass', gain_db: -12 });
    await shows('tracks.bass.gain_db', -12);
    log.push('minimised window used last: the visible page answered and the agent edit landed');

    // 8. A project the agent creates joins the song list, and the open page can switch to it.
    const made = await call('command', { operation: 'project.init', fields: { song_dir: join(tmp, 'second'), name: 'Second', bars: 2 } });
    assert.equal(made.id, 'second');
    await call('transport', { action: 'select', id: 'second' });
    await until("(async () => (await import('/state.js')).state.song?.song.name === 'Second')()", 'the page shows the new project');
    log.push('new project: listed, and the open page switched to it');
  } finally {
    minimised = false;
    await otherWindow;
  }

  assert.deepEqual(exceptions, []);
  console.log(log.join('\n'));
  console.log('window-refresh browser check passed');
} finally {
  browser?.kill();
  mcp?.close?.();
  await studio?.close();
  await sleep(300);
  await cleanup(tmp).catch(() => {});
}
