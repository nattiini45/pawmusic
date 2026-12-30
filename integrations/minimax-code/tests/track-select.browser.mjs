// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/track-select.browser.mjs
// Picking a track by its name in the Arrangement updates the automation toolbar beside it, so Add lane goes to
// the track the musician just picked, without disturbing what they are typing or where the page is.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const tmp = await tempDir('paw-track-select-');
const dir = join(tmp, 'song');
const failures = [];
const exceptions = [];
let studio;
let browser;

try {
  const synth = { type: 'synth', name: 'saw_lead', preset: null, params: {} };
  const make = (pitch) => [{ beat: 0, dur: 2, pitch, vel: 100, ch: 0, track: 0 }];
  await makeSong({ python: findPython(), root: dir, name: 'Picking Tracks', bpm: 100, bars: 4,
    tracks: [{ id: 'voice', engine: synth, notes: make(60) }, { id: 'keys', engine: synth, notes: make(64), fx: [{ fx: 'Gain', gain_db: -2 }] }, { id: 'pad', engine: synth, notes: make(48) },
      { id: 'bass', engine: synth, notes: make(36) }, { id: 'lead', engine: synth, notes: make(72) }, { id: 'bell', engine: synth, notes: make(84) },
      { id: 'choir', engine: synth, notes: make(55) }, { id: 'strings', engine: synth, notes: make(52) }] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const render = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.ok(render.status < 300, JSON.stringify(render.data));
  for (let i = 0; ; i += 1) {
    const jobs = (await get(studio.base, '/api/jobs')).data.jobs || [];
    if (jobs.length && jobs.every((job) => job.status !== 'running')) break;
    assert.ok(i < 900, 'render did not finish');
    await sleep(200);
  }

  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile'),
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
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
  const run = async (expression) => {
    const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 10000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await run('Boolean(' + expression + ')').catch(() => false)) return;
    throw new Error('never: ' + expression);
  };
  const mouse = (type, x, y, buttons = 0) => cdp('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1 });
  const click = async (selector) => {
    const at = await run('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return null; el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
    assert.ok(at, 'not on screen: ' + selector);
    await mouse('mouseMoved', at.x, at.y);
    await mouse('mousePressed', at.x, at.y, 1);
    await mouse('mouseReleased', at.x, at.y);
  };
  const tool = (selector) => run('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
  const menu = () => run('document.querySelector(\'#timeline select[aria-label="Automation track"]\').value');
  const picked = () => run('[...document.querySelectorAll("#timeline button.track-name")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent).join(",")');
  const lanes = (track) => run('[...document.querySelectorAll("#timeline .auto-lane")].map((l) => l.dataset.track + ":" + l.dataset.lane).filter((k) => k.startsWith(' + JSON.stringify(track + ':') + '))');
  const laneChoices = () => run('[...document.querySelectorAll(\'#timeline select[aria-label="Add automation lane"] option\')].map((o) => o.value).filter(Boolean)');
  const addLane = (key) => run('(() => { const s = document.querySelector(\'#timeline select[aria-label="Add automation lane"]\'); s.value = ' + JSON.stringify(key) + '; s.dispatchEvent(new Event("change", { bubbles: true })); })()');
  const check = async (name, body) => {
    try {
      await body();
      console.log('ok ' + name);
    } catch (error) {
      failures.push(name + ': ' + error.message.split('\n')[0]);
      console.log('FAIL ' + failures.at(-1));
    }
  };

  let addedLane = '';
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: studio.base + '/dashboard' });
  await until('document.querySelector(\'#timeline select[aria-label="Automation track"]\') && document.querySelector("#timeline button.track-name") && !document.querySelector("#play").disabled', 60000);
  await sleep(800);

  await check('the menu starts on the selected track', async () => {
    assert.equal(await picked(), 'voice');
    assert.equal(await menu(), 'voice');
  });

  // Clicking a track's name picks it, and the Track menu follows at once.
  await check('clicking a track name moves the Track menu with it', async () => {
    await click('#timeline button.track-name[title="Select keys"]');
    await until('document.querySelector(\'#timeline button.track-name[title="Select keys"]\').getAttribute("aria-pressed") === "true"');
    assert.equal(await picked(), 'keys');
    assert.equal(await menu(), 'keys', 'the Track menu still shows ' + (await menu()) + ' while keys is selected');
  });

  // The Gain dB and Pan lanes belong to the selected track, as when a track is chosen in the menu or the Mixer.
  await check('the automation lanes shown move to the picked track', async () => {
    const layout = await run('(() => { const rows = [...document.querySelectorAll("#timeline > .lane")]; const i = rows.findIndex((r) => r.dataset.key === "track:keys"); return { all: rows.filter((r) => r.classList.contains("auto-lane")).map((r) => r.dataset.track + ":" + r.dataset.lane).sort(), around: rows.slice(i, i + 3).map((r) => r.dataset.key || "auto:" + r.dataset.track + ":" + r.dataset.lane) }; })()');
    assert.deepEqual(layout.all, ['keys:gain_db', 'keys:pan'], 'lanes shown: ' + layout.all.join(', '));
    assert.equal(layout.around[0], 'track:keys');
    assert.ok(layout.around.slice(1, 3).every((key) => key.startsWith('auto:keys:')), 'the lanes under keys are ' + layout.around.join(', '));
  });

  // Add lane puts the lane on the track named in the menu, not on the one selected before.
  await check('Add lane goes to the track that was just picked', async () => {
    assert.equal(await picked(), 'keys');
    const choices = await laneChoices();
    const pick = choices.find((key) => key.startsWith('send:'));
    assert.ok(pick, 'the lane menu offers ' + choices.join(', '));
    addedLane = pick;
    await addLane(pick);
    await sleep(500);
    const landed = await run('[...document.querySelectorAll("#timeline .auto-lane")].filter((l) => l.dataset.lane === ' + JSON.stringify(pick) + ').map((l) => l.dataset.track)');
    assert.deepEqual(landed, ['keys'], 'the lane landed on ' + landed.join(', '));
    // keys carries a Gain stage of its own; voice has none.
    assert.ok(choices.some((key) => key.startsWith('fx:0:')), 'the lane menu lacks the tool on keys, it offers ' + choices.join(', '));
  });

  // A value being typed in the toolbar stays, and so does the focus, through a pick. The picked row stays where it
  // is on screen, or the page goes back as far as it can.
  await check('a pick keeps the typed value, the focus and the scroll', async () => {
    const draft = '(() => { const input = document.querySelector(\'input[aria-label="Loop start bar"]\'); input.scrollIntoView({ block: "center" }); input.focus(); input.value = "3"; window.scrollBy(0, 30); return { value: input.value, scrollY: scrollY, row: document.querySelector(\'#timeline .lane[data-key="track:pad"]\').getBoundingClientRect().top }; })()';
    const before = await run(draft);
    await run('document.querySelector(\'#timeline button.track-name[title="Select pad"]\').click()');
    await until('document.querySelector(\'#timeline button.track-name[title="Select pad"]\').getAttribute("aria-pressed") === "true"');
    const after = await run('(() => { const input = document.querySelector(\'input[aria-label="Loop start bar"]\'); return { value: input ? input.value : null, focused: document.activeElement === input, scrollY: scrollY, row: document.querySelector(\'#timeline .lane[data-key="track:pad"]\').getBoundingClientRect().top }; })()');
    assert.equal(await picked(), 'pad');
    assert.equal(await menu(), 'pad');
    const offered = await laneChoices();
    assert.ok(offered.length && offered.every((key) => !key.startsWith('fx:')), 'the lane menu was not refreshed for pad: ' + offered.join(', '));
    assert.equal(after.value, before.value, 'the typed value was lost');
    assert.equal(after.focused, true, 'focus left the field being typed in');
    assert.ok(Math.abs(after.row - before.row) <= 1 || after.scrollY === 0, 'the picked row moved by ' + Math.round(after.row - before.row) + ' px, scroll ' + before.scrollY + ' to ' + after.scrollY);
  });

  // Choosing another track in the menu itself still works and keeps what it does today.
  await check('choosing a track in the menu picks it and keeps the lanes', async () => {
    await run('(() => { const s = document.querySelector(\'#timeline select[aria-label="Automation track"]\'); s.value = "voice"; s.dispatchEvent(new Event("change", { bubbles: true })); })()');
    await until('document.querySelector(\'#timeline button.track-name[title="Select voice"]\').getAttribute("aria-pressed") === "true"');
    assert.equal(await picked(), 'voice');
    assert.equal(await menu(), 'voice');
    const all = await run('[...document.querySelectorAll("#timeline .auto-lane")].map((l) => l.dataset.track + ":" + l.dataset.lane)');
    assert.ok(all.includes('keys:' + addedLane), 'the lane on keys went away; lanes now: ' + all.join(', '));
  });

  // The lanes leave the old track above, so the page scrolls by as much: the next click hits the same track. The
  // browser's own scroll anchoring does this only while those lanes are off screen, so they start in view here.
  for (const [where, width, height, mobile] of [['desktop', 1440, 900, false], ['phone', 390, 844, true]]) {
    await check(where + ': a clicked track below the lanes stays under the pointer', async () => {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
      await cdp('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 });
      await cdp('Page.navigate', { url: studio.base + '/dashboard' });
      await until('document.querySelector("#timeline button.track-name[title=\\"Select keys\\"]") && !document.querySelector("#play").disabled', 60000);
      await sleep(800);
      const name = 'document.querySelector("#timeline button.track-name[title=\\"Select keys\\"]")';
      const settle = () => run('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');
      assert.equal(await picked(), 'voice', 'the lanes start on the track above');
      await run('window.scrollTo({ top: document.querySelector(\'#timeline .lane[data-key="track:voice"]\').getBoundingClientRect().top + scrollY - 8, behavior: "instant" })');
      await settle();
      const look = () => run('(() => { const r = ' + name + '.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, top: r.top, scrollY }; })()');
      const before = await look();
      assert.ok(before.scrollY > 200 && before.y < height - 20, 'the row is on screen with room to scroll back, y ' + before.y + ', scrollY ' + before.scrollY);
      if (mobile) {
        await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: before.x, y: before.y }] });
        await sleep(60);
        await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await mouse('mouseMoved', before.x, before.y);
        await mouse('mousePressed', before.x, before.y, 1);
        await mouse('mouseReleased', before.x, before.y);
      }
      await until(name + '.getAttribute("aria-pressed") === "true"');
      await sleep(600);
      const after = await look();
      assert.ok(Math.abs(after.top - before.top) <= 1, 'the clicked row moved by ' + Math.round(after.top - before.top) + ' px');
      if (mobile) {
        await run('document.querySelector(".paw-sheet[data-open] [aria-label^=\\"Close\\"]").click()');
        await until('!document.querySelector(".paw-sheet[data-open]")');
        await sleep(600);
        const closed = await look();
        assert.ok(Math.abs(closed.top - before.top) <= 1, 'after closing the sheet the row is ' + Math.round(closed.top - before.top) + ' px away');
      } else {
        assert.equal(await run('document.elementFromPoint(' + before.x + ', ' + before.y + ') === ' + name), true, 'a second click would hit something else');
      }
    });
  }

  assert.deepEqual(exceptions, []);
  if (failures.length) {
    console.log(failures.length + ' check(s) failed:\n' + failures.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('PASS track select');
  }
} finally {
  browser?.kill();
  await studio?.close();
  await cleanup(tmp).catch(() => {});
}
