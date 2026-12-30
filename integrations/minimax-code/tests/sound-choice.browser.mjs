// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/sound-choice.browser.mjs [picture folder]
// Every choice between sounds is on the card with a name and a line: on a new song's tools, on an old
// song's (which shows Earlier until another is picked), and for the master's own ceiling. Synthetic MIDI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const synth = { type: 'synth', name: 'pluck', preset: null, params: {} };
const notes = [{ beat: 0, dur: 2, pitch: 48, vel: 100, ch: 0, track: 0 }];
const TOOLS = [['paw:tape', 'tape-1', 'Detail', 'detail', ['clean', 'finest', 'earlier']],
  ['paw:filter', 'filter-1', 'Detail', 'detail', ['smooth', 'earlier']],
  ['paw:reverb', 'reverb-1', 'Tail', 'tail', ['in_tune', 'drifting', 'open_start', 'earlier']],
  ['paw:limit', 'limit-1', 'Low notes', 'low_end', ['kick_rounded', 'kick_whole', 'bass_apart', 'earlier']]];
const tmp = await tempDir('paw-sound-choice-');
const dirs = { old: join(tmp, 'old'), new: join(tmp, 'new') };
const pictures = process.argv[2];
let studio;
let browser;

try {
  for (const [name, dir] of Object.entries(dirs)) {
    await makeSong({ python: findPython(), root: dir, name: name === 'old' ? 'Made Before' : 'Made Today', bpm: 100, bars: 2,
      tracks: [{ id: 'keys', engine: synth, notes, fx: TOOLS.map(([fx, id]) => ({ fx, id })) }] });
  }
  const read = async (dir) => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
  const old = await read(dirs.old);
  delete old.sound;
  await writeFile(join(dirs.old, 'song.json'), JSON.stringify(old, null, 2) + '\n');
  const fresh = await read(dirs.new);
  // The core runs this mix, and so the ceiling, because a return has a built-in tool: master.mix is not set.
  fresh.returns.hall = { chain: [{ fx: 'paw:reverb', id: 'hall-1', params: { dry: false } }], gain_db: 0 };
  await writeFile(join(dirs.new, 'song.json'), JSON.stringify(fresh, null, 2) + '\n');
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
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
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
  const shown = (selector) => '[...document.querySelectorAll(' + JSON.stringify(selector) + ')].find((e) => e.getClientRects().length)';
  const click = async (expression) => {
    const at = await run('(() => { const el = ' + expression + '; if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
    assert.ok(at, 'not on screen: ' + expression);
    for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
  };
  const card = (id) => '#pane-inspector [data-tool="' + id + '"]';
  const chosen = (id, value) => 'document.querySelector(' + JSON.stringify(card(id) + ' .sound-choice ui-segmented-control-item[value="' + value + '"]') + ')?.getAttribute("aria-checked") === "true"';
  const line = (id) => run('document.querySelector(' + JSON.stringify(card(id) + ' .sound-choice p') + ')?.textContent');
  const saved = async (dir, id) => (await read(dir)).tracks.keys.fx.find((stage) => stage.id === id);
  const picture = async (name) => {
    if (!pictures) return;
    await mkdir(pictures, { recursive: true });
    await sleep(500);
    await writeFile(join(pictures, name), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  };
  const select = async () => {
    await run('import("/hooks.js").then(({ hooks }) => hooks.selectTrack("keys"))');
    await until(shown(card('tape-1') + ' .sound-choice'), 30000);
  };

  await cdp('Page.navigate', { url: studio.base + '/dashboard' });
  await until(loaded('Made Before'), 30000);
  await select();
  for (const [, id, label, name, values] of TOOLS) {
    assert.equal(await run('document.querySelector(' + JSON.stringify(card(id) + ' .sound-choice .ctl-label') + ').textContent'), label);
    assert.ok(await run(chosen(id, 'earlier')), id + ' of an old song shows Earlier');
    assert.ok(await line(id), id + ' says what is heard');
  }
  await picture('old-song.png');
  const before = await saved(dirs.old, 'reverb-1');
  await click(shown(card('reverb-1') + ' .sound-choice ui-segmented-control-item[value="drifting"]'));
  await until(chosen('reverb-1', 'drifting'));
  for (const end = Date.now() + 8000; (await saved(dirs.old, 'reverb-1')).params?.tail !== 'drifting'; await sleep(100)) assert.ok(Date.now() < end, 'the tail was not saved');
  assert.equal((await saved(dirs.old, 'reverb-1')).sound, 3, 'the tool moved to the sound that has the choice');
  assert.equal((await read(dirs.old)).sound, undefined, 'the rest of the old song keeps its sound');
  assert.equal((await saved(dirs.old, 'tape-1')).sound, undefined);
  assert.ok(before.params?.tail === undefined);

  await run('(() => { const pick = document.getElementById("song"); pick.value = "new"; pick.dispatchEvent(new Event("change", { bubbles: true })); })()');
  await until(loaded('Made Today'), 30000);
  await select();
  for (const [, id, , name, values] of TOOLS) {
    assert.ok(await run(chosen(id, values[0])), id + ' of a new song shows its own sound');
    for (const value of [...values.slice(1), values[0]]) {
      const was = await line(id);
      await click(shown(card(id) + ' .sound-choice ui-segmented-control-item[value="' + value + '"]'));
      for (const end = Date.now() + 8000; (await saved(dirs.new, id)).params?.[name] !== value; await sleep(100)) assert.ok(Date.now() < end, id + ' ' + value + ' was not saved');
      await until(chosen(id, value));
      await until('document.querySelector(' + JSON.stringify(card(id) + ' .sound-choice p') + ').textContent !== ' + JSON.stringify(was));
    }
  }
  await click(shown(card('limit-1') + ' .sound-choice ui-segmented-control-item[value="bass_apart"]'));
  await until(chosen('limit-1', 'bass_apart'));
  await picture('new-song.png');

  await run('import("/hooks.js").then(({ hooks }) => hooks.showPane?.("master"))');
  await click('document.querySelector("#tab-master")');
  await until(shown('#master-low-end'), 30000);
  assert.equal(await run('document.querySelector("#master-low-end").value'), 'kick_rounded');
  await run('(() => { const pick = document.querySelector("#master-low-end"); pick.value = "earlier"; pick.dispatchEvent(new Event("change", { bubbles: true })); })()');
  for (const end = Date.now() + 8000; (await read(dirs.new)).master.low_end !== 'earlier'; await sleep(100)) assert.ok(Date.now() < end, 'the master ceiling choice was not saved');
  await until('document.querySelector("#master-low-end")?.value === "earlier"');
  assert.equal((await read(dirs.new)).master.mix, undefined, 'the choice leaves the mix where it runs');
  await run('document.querySelector("#master-low-end").scrollIntoView({ block: "center" })');
  await picture('master.png');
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
console.log('PASS: every sound choice is named, shown, saved and heard as said, on old and new songs');
