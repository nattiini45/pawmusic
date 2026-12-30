// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/loop-end.browser.mjs [picture-1280.png picture-390.png]
// Beside the loop bars, "At the loop end" says what a loop export does there, saves the choice, and one Undo
// takes it back. A loop saved without the choice rings over; a new song's loop stops. Uses synthetic MIDI.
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
const tmp = await tempDir('paw-loop-end-');
const dirs = { old: join(tmp, 'old'), new: join(tmp, 'new') };
let studio;
let browser;

try {
  for (const [name, dir] of Object.entries(dirs)) {
    await makeSong({ python: findPython(), root: dir, name: name === 'old' ? 'Made Before' : 'Made Today', bpm: 100, bars: 4,
      tracks: [{ id: 'keys', engine: synth, notes }] });
  }
  const read = async (dir) => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
  const old = await read(dirs.old);
  delete old.loop.past_end;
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
  const loaded = (name) => '(document.getElementById("song-line")?.textContent || "").startsWith(' + JSON.stringify(name) + ')';
  const field = 'document.querySelector("select[aria-label=\\"At the loop end\\"]")';
  const shows = () => run(field + '.selectedOptions[0].textContent');
  const choose = (value) => run('(() => { const pick = ' + field + '; pick.value = ' + JSON.stringify(value) + '; pick.dispatchEvent(new Event("change", { bubbles: true })); })()');
  const saved = async (dir, value) => {
    for (const end = Date.now() + 10000; Date.now() < end; await sleep(100)) if ((await read(dir)).loop.past_end === value) return;
    assert.equal((await read(dir)).loop.past_end, value);
  };
  const picture = async (path) => {
    if (!path) return;
    await run(field + '.scrollIntoView({ block: "center" })');
    await sleep(800);
    await writeFile(path, Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  };
  const open = async (id, name) => {
    await run('(() => { const pick = document.getElementById("song"); pick.value = ' + JSON.stringify(id) + '; pick.dispatchEvent(new Event("change", { bubbles: true })); })()');
    await until(loaded(name), 90000);
    await until(field);
  };

  await cdp('Page.navigate', { url: studio.base + '/dashboard' });
  await until(loaded('Made Before'), 90000);
  await until(field);
  assert.equal(await shows(), 'Ring over into the start', 'a loop saved without the choice rings, and says so');
  const before = await readFile(join(dirs.old, 'song.json'), 'utf8');
  await choose('cut');
  await saved(dirs.old, 'cut');
  await sleep(500);
  assert.equal(await shows(), 'Stop there');
  await picture(process.argv[2]);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await picture(process.argv[3]);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  // Studio's Undo for the song is Ctrl+Z.
  await run('document.activeElement?.blur()');
  for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 });
  await until(field + '.value === "ring"');
  assert.equal(await readFile(join(dirs.old, 'song.json'), 'utf8'), before, 'one Undo brought the file back');

  await open('new', 'Made Today');
  assert.equal(await shows(), 'Stop there', 'a new song stops at its loop end');
  await choose('ring');
  await saved(dirs.new, 'ring');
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
console.log('PASS: "At the loop end" shows the choice, saves it, and one Undo takes it back');
