// Run explicitly with Node 22+ and Chrome or Edge. Uses an isolated profile and made-up sound.
// Drives the "Many files" dialog with real pointer events: a folder, a saved channel and a
// repair, checked against the files written; stopping and carrying on; a failed file.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const shots = process.env.BATCH_SHOTS;
const tmp = await tempDir('paw-batch-ui-');
const dir = join(tmp, 'song');
const folder = join(tmp, 'takes');
const data = join(tmp, 'data');

execFileSync(findPython(), ['-c', `
import sys, numpy as np, soundfile as sf
from pathlib import Path
sys.path.insert(0, sys.argv[3] + "/Tools")
import project
root, folder = Path(sys.argv[1]), Path(sys.argv[2])
project.init_song(root, bpm=120.0, bars=2)
folder.mkdir()
t = np.arange(48000 * 4) / 48000
sf.write(root / "stems" / "take.wav", np.zeros((48000, 2)), 48000)
project.add_track(root, "Vocal", "stem", "stems/take.wav")
for n in range(1, 7):
    x = 0.4 * np.sin(2 * np.pi * 220 * t)
    x[48000::24000] += 0.5
    sf.write(folder / f"take{n}.wav", x, 48000, subtype="PCM_24")
`, dir, folder, repoRoot]);
await mkdir(join(data, 'settings'), { recursive: true });
await writeFile(join(data, 'settings', 's00000000000b.json'), JSON.stringify({ format: 1, id: 's00000000000b', what: 'channel', name: 'Quieter', folder: '', notes: '', tags: [],
  stages: [{ fx: 'paw:trim', id: 't', v: 1, params: { gain_db: -6 } }] }));

let studio;
let browser;
try {
  studio = await startStudio({ dataDir: data, engine: repoRoot, songs: [{ id: 'demo', dir }] });
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--disable-extensions', '--no-default-browser-check',
    '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const exceptions = [];
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    const lines = (buffer + chunk).split('\0');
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
  const viewport = (width, height, mobile = false) => page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  await viewport(1440, 1000);
  if (process.env.BATCH_THEME) await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: process.env.BATCH_THEME }] });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  async function evaluate(expression) {
    const res = await page('Runtime.evaluate', { expression, userGesture: true, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  const status = () => evaluate('document.querySelector("#batch-status")?.textContent ?? ""');
  async function until(check, label, attempts = 600) {
    for (let i = 0; i < attempts; i += 1) {
      if (await check()) return;
      await sleep(100);
    }
    throw new Error(label + ' timed out. ' + await status() + JSON.stringify(exceptions));
  }
  async function shot(name) {
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    await sleep(300);
    const { data: png } = await page('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(shots, name + '.png'), Buffer.from(png, 'base64'));
  }
  const press = async (selector) => {
    const [x, y] = await evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return [r.x + Math.min(r.width / 2, 40), r.y + r.height / 2]; })()');
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  };
  const type = async (selector, text) => {
    await press(selector);
    await evaluate('document.querySelector(' + JSON.stringify(selector) + ').select()');
    await page('Input.insertText', { text });
  };
  const written = async () => (await readdir(join(folder, 'processed')).catch(() => [])).filter((name) => name.endsWith('.wav')).sort();

  await until(() => evaluate('Boolean(document.querySelector("#batch-open") && document.querySelector(".lane canvas"))'), 'studio');
  await press('#batch-open');
  await until(() => evaluate('document.querySelector("#batch-setting").options.length > 1 && Boolean(document.querySelector("#batch-on-clicks"))'), 'dialog');
  await shot('batch-first-view');

  // Start waits for a folder that can be done. The song's own folder is one press.
  const startable = () => evaluate('!document.querySelector("#batch-run").disabled');
  assert.equal(await startable(), false, 'Start before a folder');
  await until(() => evaluate('/stems.*this song . 1 file/s.test(document.querySelector("#batch-folders").innerText)'), 'the song\'s folder');
  await type('#batch-folder', join(folder, 'nowhere'));
  await until(async () => /full path of a folder/.test(await status()), 'a folder that is not there');
  assert.equal(await startable(), false, 'Start on a folder that is not there');
  await press('#batch-folders label');
  await until(startable, 'the song\'s folder chosen');
  assert.equal(await evaluate('document.querySelector("#batch-folder").value'), join(dir, 'stems'));
  await type('#batch-folder', folder);
  await until(startable, 'a typed folder');
  // Leaving the path field by pressing a button must not take the button away from under the pointer.
  await press('#batch-check');
  await until(async () => /6 files: 6 to do/.test(await status()), 'check straight from the path field');
  await evaluate('(() => { const s = document.querySelector("#batch-setting"); s.value = "s00000000000b"; s.dispatchEvent(new Event("change", { bubbles: true })); })()');
  await press('#batch-more summary');
  await press('#batch-on-clicks');
  await press('#batch-check');
  await until(async () => /6 files: 6 to do/.test(await status()), 'check');
  assert.deepEqual(await written(), []);

  // Stop after the file in hand, then carry on.
  await press('#batch-run');
  await until(async () => /Working/.test(await status()), 'started');
  await press('#batch-run');
  await until(async () => /Start again to carry on/.test(await status()), 'stopped');
  const some = await written();
  assert.ok(some.length >= 1 && some.length < 6, 'stopped after ' + some.length);
  await shot('batch-stopped');
  await press('#batch-run');
  // Six independent audio jobs can exceed a minute on shared CI runners.
  await until(async () => /All 6 files are done/.test(await status()), 'finished', 2400);
  assert.equal((await written()).length, 6);
  const [peak, left] = execFileSync(findPython(), ['-c', `
import sys, numpy as np, soundfile as sf
t = np.arange(48000 * 4) / 48000
x = sf.read(sys.argv[1])[0]
print(np.abs(x).max(), np.abs(x - 10 ** (-6 / 20) * 0.4 * np.sin(2 * np.pi * 220 * t)).max())
`, join(folder, 'processed', 'take1.wav')]).toString().trim().split(' ').map(Number);
  assert.ok(Math.abs(peak - 0.4 * 10 ** (-6 / 20)) < 0.02 && left < 0.03, 'clicks and saved channel: peak ' + peak + ', left ' + left);

  // A file that can't be read is named, and the report says the set is not done.
  await writeFile(join(folder, 'take7.wav'), 'not sound');
  await press('#batch-run');
  await until(async () => /1 of 7 files failed/.test(await status()), 'failed file');
  assert.match(await evaluate('document.querySelector("#batch-files li[data-status=failed]").innerText'), /take7\.wav[\s\S]*could not be read/);
  await shot('batch-failed');
  // A folder used before is offered again.
  await press('#batch-close');
  await press('#batch-open');
  await until(() => evaluate(`[...document.querySelectorAll('#batch-folders input')].some((input) => input.value === ${JSON.stringify(folder)})`), 'the recent folder');
  await viewport(390, 844, true);
  await sleep(500);
  const overflow = await evaluate('(() => { const d = document.querySelector("#batch-dialog"); return d.scrollWidth - d.clientWidth; })()');
  assert.ok(overflow <= 1, 'the dialog is wider than a phone by ' + overflow);
  await shot('batch-phone');
  assert.deepEqual(exceptions, []);
  console.log('PASS many files');
} finally {
  browser?.kill();
  await studio?.close();
  await cleanup(tmp).catch(() => {});
}
