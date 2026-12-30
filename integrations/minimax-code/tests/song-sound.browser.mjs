// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/song-sound.browser.mjs [picture.png]
// A song made before the current sound says so, one button moves it over, Undo brings it back, and a new song
// says nothing. Uses synthetic MIDI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const synth = { type: 'synth', name: 'pluck', preset: null, params: {} };
const notes = [{ beat: 0, dur: 2, pitch: 48, vel: 100, ch: 0, track: 0 }];
const tmp = await tempDir('paw-song-sound-');
const dirs = { old: join(tmp, 'old'), new: join(tmp, 'new') };
let studio;
let browser;

try {
  for (const [name, dir] of Object.entries(dirs)) {
    await makeSong({ python: findPython(), root: dir, name: name === 'old' ? 'Made Before' : 'Made Today', bpm: 100, bars: 2,
      tracks: [{ id: 'keys', engine: synth, notes, fx: [{ fx: 'paw:comp', id: 'comp-1' }] }] });
  }
  const read = async (dir) => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
  const old = await read(dirs.old);
  delete old.sound;
  await writeFile(join(dirs.old, 'song.json'), JSON.stringify(old, null, 2) + '\n');
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'old', dir: dirs.old }, { id: 'new', dir: dirs.new }] });

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile'),
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const exceptions = [];
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const text of lines) {
      const item = JSON.parse(text);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 60000);
    pending.set(id, (item) => { clearTimeout(timeout); pending.delete(id); if (item.error) reject(new Error(method + ' ' + item.error.message)); else resolve(item.result); });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  const run = async (expression) => {
    const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 10000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await run('Boolean(' + expression + ')').catch(() => false)) return;
    throw new Error('never: ' + expression);
  };
  const shown = 'document.getElementById("song-sound") && !document.getElementById("song-sound").hidden';
  const loaded = (name) => '(document.getElementById("song-line")?.textContent || "").startsWith(' + JSON.stringify(name) + ')';
  const press = async (selector) => {
    const at = await run('(() => { const r = document.querySelector(' + JSON.stringify(selector) + ').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
    for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
  };
  const sound = async () => (await read(dirs.old)).sound;

  await cdp('Page.navigate', { url: studio.base + '/dashboard' });
  await until(loaded('Made Before'));
  await until(shown);
  if (process.argv[2]) {
    await sleep(800);
    await writeFile(process.argv[2], Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  }
  const before = await readFile(join(dirs.old, 'song.json'), 'utf8');
  await press('#song-sound-move');
  await until('document.getElementById("song-sound").hidden');
  assert.equal(await sound(), (await read(dirs.new)).sound, 'the button moved the song over, to the sound a new song has');
  // Studio's Undo for the song is Ctrl+Z.
  await run('document.activeElement?.blur()');
  for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 });
  await until(shown);
  assert.equal(await readFile(join(dirs.old, 'song.json'), 'utf8'), before, 'Undo brought the file back');

  await run('(() => { const pick = document.getElementById("song"); pick.value = "new"; pick.dispatchEvent(new Event("change", { bubbles: true })); })()');
  await until(loaded('Made Today'));
  await sleep(500);
  assert.equal(await run('Boolean(' + shown + ')'), false, 'a new song says nothing');
  assert.deepEqual(exceptions, []);
  await send('Browser.close');
} finally {
  if (browser && browser.exitCode === null) {
    await Promise.race([new Promise((resolve) => browser.once('exit', resolve)), sleep(1000)]);
    if (browser.exitCode === null) browser.kill();
  }
  await studio?.close();
  for (let i = 0; i < 10; i += 1) {
    try { await cleanup(tmp); break; } catch (error) { if (i === 9) throw error; await sleep(350); }
  }
}
console.log('PASS: an old song says it plays an earlier sound, moves over with one button, and Undo brings it back');
