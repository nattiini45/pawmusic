// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/song-param.browser.mjs
// /dashboard?song=<id> opens that song ahead of the remembered one, an unknown
// id opens the page as usual and says so, and the address drops the parameter
// so a reload keeps the song the musician chose afterwards.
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

const tmp = await tempDir('paw-song-param-');
const python = findPython();
const synth = { type: 'synth', name: 'pluck', preset: null, params: {} };
const notes = (pitch) => [{ beat: 0, dur: 1, pitch, vel: 90 }];
let studio;
let browser;
try {
  const alpha = join(tmp, 'alpha');
  const beta = join(tmp, 'beta');
  await makeSong({ python, root: alpha, name: 'Alpha', bars: 2, tracks: [{ id: 'keys', engine: synth, notes: notes(60) }] });
  await makeSong({ python, root: beta, name: 'Beta', bars: 2, tracks: [{ id: 'keys', engine: synth, notes: notes(64) }] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'alpha', dir: alpha }, { id: 'beta', dir: beta }] });

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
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
  const evaluate = async (expression) => {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 15000) => {
    for (let i = 0; i < Math.ceil(ms / 100); i++) {
      try { if (await evaluate(expression)) return true; } catch { /* page still loading */ }
      await sleep(100);
    }
    return false;
  };
  const currentSong = () => evaluate("import('/state.js').then(({ state }) => state.songId)");
  const waitSong = async (id) => {
    assert.ok(await until("import('/state.js').then(({ state }) => state.songId === " + JSON.stringify(id) + ')'), 'expected ' + id + ', saw ' + await currentSong());
  };
  const addressHasSong = () => evaluate('new URLSearchParams(location.search).has("song")');
  const remember = (id) => evaluate('sessionStorage.setItem("pawmusic-studio", JSON.stringify({ songId: ' + JSON.stringify(id) + ', tag: "" })); true');

  await page('Page.navigate', { url: studio.base + '/dashboard?song=alpha' });
  await waitSong('alpha');
  await remember('alpha');

  await page('Page.navigate', { url: studio.base + '/dashboard?song=beta' });
  await waitSong('beta');
  assert.equal(await addressHasSong(), false, 'the song parameter is removed after opening');
  assert.equal(await evaluate('location.pathname'), '/dashboard');

  await remember('beta');
  await page('Page.navigate', { url: studio.base + '/dashboard?song=missing-one' });
  await waitSong('beta');
  assert.ok(await until('document.querySelector("#status")?.textContent.includes("missing-one")'), 'the page says the song was not found: ' + await evaluate('document.querySelector("#status")?.textContent'));
  assert.equal(await addressHasSong(), false, 'an unknown song parameter is removed too');

  await page('Page.navigate', { url: studio.base + '/dashboard?song=alpha' });
  await waitSong('alpha');
  assert.equal(await addressHasSong(), false);
  await evaluate('(() => { const select = document.querySelector("#song"); select.value = "beta"; select.dispatchEvent(new Event("change")); return true; })()');
  await waitSong('beta');
  await page('Page.reload');
  await waitSong('beta');
  assert.equal(await addressHasSong(), false, 'reload has no stale song parameter');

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
console.log('PASS: dashboard?song selects the song and leaves the address clean');
