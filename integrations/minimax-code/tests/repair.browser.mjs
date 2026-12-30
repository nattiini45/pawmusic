// Run explicitly with Node 22+ and Chrome or Edge. Uses an isolated profile and made-up sound.
// Drives the Repair tab with real pointer events and checks what was saved, what
// Live holds against what the export renders, one Undo per step, and a locked track.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const shots = process.env.REPAIR_SHOTS;
const tmp = await tempDir('paw-repair-');
const dir = join(tmp, 'song');

// A sung line with clicks on it, and drums that leak into a second microphone.
execFileSync(findPython(), ['-c', `
import sys, numpy as np, soundfile as sf
from pathlib import Path
sys.path.insert(0, sys.argv[2] + "/tests")
sys.path.insert(0, sys.argv[2] + "/Tools")
import project, repair_material as m
S = 48000
root = Path(sys.argv[1])
project.init_song(root, bpm=120.0, bars=2)
x, _ = m.add_clicks(m.voice(4), 6)
sf.write(root / "stems" / "take.wav", m.stereo(x), S, subtype="FLOAT")
sf.write(root / "stems" / "drums.wav", m.stereo(m.drums(4)), S, subtype="FLOAT")
sf.write(root / "stems" / "loud.wav", np.clip(m.stereo(m.band(5), 0.9 * m.band(5)), -0.15, 0.15), S, subtype="FLOAT")
project.add_track(root, "Vocal", "stem", "stems/take.wav")
project.add_track(root, "Drums", "stem", "stems/drums.wav")
project.add_track(root, "Loud", "stem", "stems/loud.wav")
hiss = np.concatenate([np.zeros(S), m.voice(3)])
hiss = m.add_clicks(hiss + 0.003 * np.random.default_rng(1).standard_normal(len(hiss)), 3)[0]
sf.write(root / "stems" / "hiss.wav", m.stereo(hiss), S, subtype="FLOAT")
project.add_track(root, "Hiss", "stem", "stems/hiss.wav")
`, dir, repoRoot]);
const saved = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8')).tracks.Vocal;
const steps = async () => (await saved()).clips?.[0].repair ?? [];

let studio;
let browser;
try {
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  async function renderSong() {
    const res = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    for (let i = 0; i < 300; i += 1) {
      const jobs = (await get(studio.base, '/api/jobs?id=demo')).data.jobs;
      const job = jobs.find((item) => item.id === res.data.job.id);
      if (job.status !== 'running') return assert.equal(job.status, 'done', JSON.stringify(job));
      await sleep(200);
    }
    throw new Error('The render did not finish.');
  }
  await renderSong();
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking', '--autoplay-policy=no-user-gesture-required',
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
  if (process.env.REPAIR_THEME) await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: process.env.REPAIR_THEME }] });
  await page('Page.navigate', { url: studio.base + '/dashboard' + '' });
  async function evaluate(expression) {
    const res = await page('Runtime.evaluate', { expression, userGesture: true, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  async function until(check, label) {
    for (let i = 0; i < 250; i += 1) {
      if (await check()) return;
      await sleep(100);
    }
    throw new Error((label || String(check)) + ' timed out. ' + await evaluate('document.querySelector("#clip-view")?.innerText ?? document.body.innerText.slice(-800)') + JSON.stringify(exceptions));
  }
  const idle = () => until(async () => !(await evaluate('document.querySelector("#clip-view").hasAttribute("aria-busy") || /Listening|Reading|Repairing|Preparing/.test(document.querySelector(".clip-note").textContent) || /Looking through/.test(document.querySelector(".clip-tools").textContent)')), 'idle');
  async function shot(name) {
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    await evaluate('document.querySelector("#clip-view").scrollIntoView({ block: "start" }); window.scrollBy(0, -90)');
    await sleep(300);
    const { data } = await page('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(shots, name + '.png'), Buffer.from(data, 'base64'));
  }
  async function geometry() {
    await evaluate('document.querySelector(".clip-canvas").scrollIntoView({ block: "center" })');
    return evaluate('(() => { const r = document.querySelector(".clip-canvas").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()');
  }
  const mouse = (type, x, y, extra = {}) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
  async function drag(from, to) {
    await mouse('mouseMoved', ...from, { buttons: 0 });
    await mouse('mousePressed', ...from);
    for (let i = 1; i <= 8; i += 1) await mouse('mouseMoved', from[0] + ((to[0] - from[0]) * i) / 8, from[1] + ((to[1] - from[1]) * i) / 8);
    await mouse('mouseReleased', ...to);
  }
  async function doubleClick(at) {
    for (const clickCount of [1, 2]) {
      await mouse('mousePressed', ...at, { clickCount });
      await mouse('mouseReleased', ...at, { clickCount });
    }
  }
  const press = async (selector) => {
    const [x, y] = await evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()');
    await mouse('mouseMoved', x, y, { buttons: 0 });
    await mouse('mousePressed', x, y);
    await mouse('mouseReleased', x, y);
  };
  const journal = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries;
  const q = JSON.stringify;
  const exists = (selector) => evaluate(`Boolean(document.querySelector(${q(selector)}))`);
  const button = (name) => `#clip-view button[aria-label=${q(name)}]`;
  const disabled = (selector) => evaluate(`document.querySelector(${q(selector)})?.disabled === true`);
  // A button by its name, else by its words.
  const click = async (name) => {
    if (await exists(button(name))) return press(button(name));
    const found = await evaluate(`(() => { const b = [...document.querySelectorAll('#clip-view button')].find((x) => x.textContent === ${q(name)}); b?.setAttribute('data-test', 'it'); return Boolean(b); })()`);
    assert.ok(found, 'no button ' + name);
    await press('#clip-view button[data-test]');
    await evaluate('document.querySelector("#clip-view button[data-test]")?.removeAttribute("data-test")');
  };
  const tab = (name) => press(`#clip-view ui-segmented-control-item[value="${name}"]`);
  const text = () => evaluate('document.querySelector("#clip-view").innerText');
  const said = () => evaluate('document.querySelector(".clip-note").textContent');
  const key = async (name, code) => {
    for (const type of ['keyDown', 'keyUp']) await page('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, text: name === 'Enter' && type === 'keyDown' ? '\r' : undefined });
  };

  await until(() => evaluate('Boolean(document.querySelector("#open-clips") && !document.querySelector("#open-clips").hidden && document.querySelector(".lane canvas"))'));
  await evaluate('document.querySelector("#open-clips").click()');
  await until(() => exists('#clip-view [data-row="Fades"]'));
  await tab('repair');
  await until(() => exists(button('Repair this, problem 1')), 'problems listed');
  await idle();
  await sleep(1000);
  await shot('repair-found');

  // Each problem says where it is in the song and how sure it is, and All controls chooses what to look for.
  assert.match(await text(), /bar \d+ beat \d+[^\n]* (sure|likely|unsure)\b/);

  // A problem chosen in the list is chosen in the picture, and the other way round. The
  // marks' numbers stand under the bar numbers; the pointer turns to a hand over one.
  const name = '#clip-view .repair-item[data-problem="0"] .repair-name';
  const chosen = () => evaluate(`document.querySelector(${q(name)}).getAttribute('aria-pressed') === 'true'`);
  async function mark() {
    const g = await geometry();
    for (let x = g.x + 40; x < g.x + g.w; x += 4) {
      await mouse('mouseMoved', x, g.y + 25, { buttons: 0 });
      if (await evaluate('document.querySelector(".clip-canvas").style.cursor === "pointer"')) return [x, g.y + 25];
    }
    return null;
  }
  assert.equal(await chosen(), false);
  let at = await mark();
  assert.ok(at, 'no number in the lane');
  await mouse('mousePressed', ...at);
  await mouse('mouseReleased', ...at);
  await until(chosen, 'chosen from the picture');
  const head = () => evaluate('document.querySelector("#clip-view .clip-playhead").style.transform');
  const headWas = await head();
  await press(name);
  await until(async () => (await head()) !== headWas, 'the picture moved to the problem chosen in the list');
  assert.ok(await chosen());
  await shot('repair-chosen');
  await press('#clip-view .clip-zoom button:nth-child(2)');
  await press('#clip-view .ch-foot button[aria-pressed]');
  const clicksToo = '#clip-view ui-checkbox[aria-label="Look for Clicks"]';
  await until(() => exists(clicksToo), 'choices');
  await press(clicksToo);
  await until(async () => !(await exists(button('Repair this, problem 1'))) && /Nothing found/.test(await text()), 'clicks not looked for');
  await press(clicksToo);
  await until(() => exists(button('Repair this, problem 1')), 'clicks looked for again');
  await press('#clip-view .ch-foot button[aria-pressed]');
  await until(async () => !(await exists(clicksToo)), 'numbers put away');
  await idle();

  // Hearing a proposed repair changes nothing.
  await click('Hear what goes, problem 1');
  await until(async () => /only what is taken out/.test(await said()), 'difference');
  assert.deepEqual(await steps(), []);
  assert.equal((await journal()).length, 0);

  // Keep it: one step on the clip, one line in the journal.
  await click('Repair this, problem 1');
  await until(async () => (await steps()).length === 1, 'kept');
  await idle();
  assert.equal((await steps())[0].tool, 'clicks');
  assert.equal((await journal()).length, 1);

  async function laidAgainstExport() {
    await renderSong();
    return evaluate(`(async () => {
      const { live } = await import('/live.js');
      const { laidStem } = await import('/clip/live.js');
      await live.ensure();
      await live.load();
      const laid = laidStem('Vocal');
      const res = await fetch('/api/audio?id=demo&tag=studio&kind=raw&name=Vocal&fresh=1');
      const { floatWav } = await import('/clip/core.js');
      const file = floatWav(await res.arrayBuffer());
      const take = floatWav(await (await fetch('/api/audio?id=demo&tag=studio&kind=raw&name=Drums&fresh=1')).arrayBuffer());
      let worst = 0;
      let other = 0;
      for (let c = 0; c < 2; c += 1) {
        const x = laid.getChannelData(c);
        for (let i = 0; i < x.length; i += 1) {
          worst = Math.max(worst, Math.abs(x[i] - file[2 * i + c]));
          other = Math.max(other, Math.abs(x[i] - take[2 * i + c]));
        }
      }
      return { worst, other };
    })()`);
  }
  const same = await laidAgainstExport();
  assert.equal(same.worst, 0, 'Live against export, worst sample ' + same.worst);
  assert.ok(same.other > 0.05, 'the planted fake passed');

  // Paint: drag a box on the spectrum, then fill it.
  let g = await geometry();
  await drag([g.x + g.w * 0.3, g.y + g.h * 0.3], [g.x + g.w * 0.36, g.y + g.h * 0.55]);
  await until(async () => /Hz/.test(await evaluate('document.querySelector("#clip-view [data-row=\\"Paint out\\"]").innerText')), 'box chosen');
  await shot('repair-box');
  await click('Fill from around');
  await until(async () => (await steps()).length === 2, 'painted');
  await idle();
  const paint = (await steps())[1];
  assert.equal(paint.tool, 'paint');
  const [region] = paint.params.regions;
  assert.ok(region.t1 > region.t0 && region.hi_hz > region.lo_hz, JSON.stringify(region));
  assert.equal((await laidAgainstExport()).worst, 0, 'Live against export with a painted area');

  // Another track leaking in.
  await press('#clip-view [data-row="Add a repair"] ui-menu-trigger button');
  await until(() => exists('ui-menu-item[value="bleed:Drums"]'), 'repair menu');
  await press('ui-menu-item[value="bleed:Drums"]');
  await until(async () => (await steps()).length === 3, 'bleed added');
  await idle();
  assert.equal((await steps())[2].from, 'Drums');
  assert.equal((await laidAgainstExport()).worst, 0, 'Live against export with another track leaking in');
  await sleep(800);
  await shot('repair-steps');

  // Switch one off, change a setting, remove one; each is one Undo step.
  const before = (await journal()).length;
  await click('Repair r2, on or off');
  await until(async () => (await steps())[1].on === false, 'switched off');
  await idle();
  assert.ok(!(await exists('#clip-view .all-block')), 'numbers showed before All controls');
  await press('#clip-view .ch-foot button[aria-pressed]');
  const field = '#clip-view ui-number-input input[aria-label="Sensitivity of r1"]';
  await until(() => exists(field), 'all controls');
  await shot('repair-all-controls');
  await evaluate(`(() => { const i = document.querySelector(${q(field)}); i.scrollIntoView({ block: 'center' }); i.focus(); i.select(); })()`);
  await page('Input.insertText', { text: '7' });
  await key('Enter', 13);
  await until(async () => (await steps())[0].params.sensitivity === 7, 'a typed setting');
  await idle();
  await click('Remove r3');
  await until(async () => (await steps()).length === 2, 'removed');
  await idle();
  assert.equal((await journal()).length, before + 3);
  await evaluate('document.querySelector("#session-undo").click()');
  await until(async () => (await steps()).length === 3, 'undo');
  await sleep(1500);
  await idle();

  // A locked track: repairs can be heard, nothing can be changed.
  assert.equal((await post(studio.base, '/api/track/lock', { id: 'demo', track: 'Vocal', locked: true })).status, 200);
  await until(() => disabled(button('Remove r1')), 'lock shown');
  await idle();
  assert.ok(await disabled(button('Repair r1, on or off')));
  await click('Hear what goes, r1');
  await until(async () => /taken out/.test(await said()), 'heard while locked');
  await post(studio.base, '/api/track/lock', { id: 'demo', track: 'Vocal', locked: false });
  await until(async () => !(await disabled(button('Remove r1'))), 'unlock shown');

  // A slow repair prints beside everything else: Live keeps the last version and other reads answer.
  const loud = async (change, seen) => {
    const res = await post(studio.base, '/api/clip/edit', { id: 'demo', track: 'Loud', ops: [{ op: 'repair', clip: 'c1', ...change }] });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    await until(() => evaluate(`import('/state.js').then(({ state }) => { const steps = state.song.song.tracks.Loud.clips?.[0].repair ?? []; return ${seen}; })`), 'the page has the edit');
  };
  // Live's copy of the track after a load, beside the one held before.
  const heard = () => evaluate(`(async () => {
    const { live } = await import('/live.js');
    const { laidStem } = await import('/clip/live.js');
    await live.ensure();
    const began = performance.now();
    await live.load();
    const laid = laidStem('Loud');
    const seconds = (performance.now() - began) / 1000;
    if (!laid) return { seconds, note: live.clipNote, moved: null };
    const x = laid.getChannelData(0);
    let moved = 0;
    for (let i = 0; window.held && i < x.length; i += 1) moved = Math.max(moved, Math.abs(x[i] - window.held[i]));
    if (!window.held) window.held = x.slice();
    return { seconds, note: live.clipNote, moved };
  })()`);
  await loud({ add: { tool: 'clicks' } }, 'steps.length === 1');
  await until(async () => { const now = await heard(); return now.moved !== null && !/repairing Loud/.test(now.note); }, 'the first repair printed');
  async function printsBehind(change, seen, label) {
    await evaluate('window.held = null');
    await heard();
    await loud(change, seen);
    const began = Date.now();
    const meanwhile = await heard();
    assert.match(meanwhile.note, /Still repairing Loud/);
    assert.equal(meanwhile.moved, 0, label + ': the last version was not kept while it printed');
    assert.ok(meanwhile.seconds < 4, label + ': loading waited ' + meanwhile.seconds + ' s for the print');
    const asked = Date.now();
    assert.equal((await get(studio.base, '/api/clip?id=demo&track=Vocal')).status, 200);
    assert.ok(Date.now() - asked < 3000, label + ': another read waited ' + (Date.now() - asked) + ' ms for the print');
    for (;;) {
      const now = await heard();
      if (!/repairing Loud/.test(now.note)) {
        assert.ok(now.moved > 0.001, label + ': the printed repair was not heard: ' + now.moved);
        break;
      }
      assert.equal(now.moved, 0, label + ': something else was played before the repair was ready');
      assert.ok(Date.now() - began < 120000, label + ': the print did not finish');
      await sleep(500);
    }
    console.log(label + ' printed in ' + ((Date.now() - began) / 1000).toFixed(1) + ' s while Live played on');
  }
  await printsBehind({ add: { tool: 'declip' } }, 'steps.length === 2', 'declip');
  // With a setting changed, the last version is the one with the old setting, not the recording without the step.
  await printsBehind({ id: 'r2', set: { params: { strength: 0.5 } } }, 'steps[1]?.params.strength === 0.5', 'declip at half strength');
  await renderSong();
  const worst = await evaluate(`(async () => {
    const { live } = await import('/live.js');
    const { laidStem } = await import('/clip/live.js');
    await live.load();
    const { floatWav } = await import('/clip/core.js');
    const res = await fetch('/api/audio?id=demo&tag=studio&kind=raw&name=Loud&fresh=1');
    const file = floatWav(await res.arrayBuffer());
    const laid = laidStem('Loud');
    let worst = 0;
    for (let c = 0; c < 2; c += 1) {
      const x = laid.getChannelData(c);
      for (let i = 0; i < x.length; i += 1) worst = Math.max(worst, Math.abs(x[i] - file[2 * i + c]));
    }
    return worst;
  })()`);
  assert.equal(worst, 0, 'Live against export after a background print, worst sample ' + worst);

  // The other tabs still work, and a narrow screen holds the rows.
  await tab('wave');
  await sleep(500);
  await idle();
  await shot('wave-with-problems');
  await tab('repair');
  await viewport(390, 844, true);
  await sleep(1000);
  await idle();
  const overflow = await evaluate('(() => { const v = document.querySelector("#clip-view"); return v.scrollWidth - v.clientWidth; })()');
  assert.ok(overflow <= 1, 'the view is wider than a phone by ' + overflow);
  // Opened on a phone, Repair is the same full-height sheet as the rest of the clip view.
  await press(button('Back to the arrangement'));
  await until(async () => !(await evaluate('Boolean(document.querySelector("#clip-view:not([hidden])"))')), 'closed');
  await evaluate('document.querySelector("#open-clips").click()');
  await until(() => evaluate('Boolean(document.querySelector(".clip-sheet #clip-view .clip-canvas"))'), 'sheet');
  await sleep(1000);
  await idle();
  const top = await evaluate('document.querySelector("#clip-view .clip-picture").getBoundingClientRect().top');
  assert.ok(top < 844 / 3, 'the picture starts ' + top + ' px down the phone');
  await shot('phone-repair');

  // With a noise repair on the clip, the noise row says what is left, below the real problems.
  await press(button('Back to the arrangement'));
  await viewport(1440, 1000);
  await evaluate('import("/hooks.js").then(({ hooks }) => hooks.selectTrack("Hiss"))');
  await sleep(500);
  await evaluate('document.querySelector("#open-clips").click()');
  await until(() => exists('#clip-view ui-segmented-control-item[value="repair"]'), 'Hiss open');
  await tab('repair');
  const rows = () => evaluate('[...document.querySelectorAll("#clip-view .repair-item")].map((row) => row.querySelector(".repair-words").innerText.replace(/\\n/g, " | "))');
  await until(async () => (await rows()).some((row) => /^Steady noise/.test(row)), 'noise listed');
  await idle();
  const found = await rows();
  const noise = found.findIndex((row) => /^Steady noise/.test(row));
  assert.match(found[noise], /(sure|likely|unsure)$/);
  await click('Repair this, problem ' + (noise + 1));
  await until(async () => (await rows()).some((row) => /^Noise left after repair/.test(row)), 'what is left');
  await idle();
  const left = await rows();
  assert.match(left.at(-1), /^Noise left after repair \| \d+ dB below full scale$/);
  assert.ok(!left.some((row) => /^Steady noise/.test(row)));
  assert.ok((await text()).includes(left.length === 1 ? 'No other problems' : left.length - 1 + (left.length === 2 ? ' problem' : ' problems')), 'what is left is counted as a problem');
  assert.ok(await exists(button('Repair this, problem ' + left.length)), 'what is left can still be repaired');
  await shot('noise-left');

  // On a phone each repair step's remove key sits on its title line at the right, 44 px square and named.
  await viewport(390, 844, true);
  await sleep(800);
  await idle();
  const stepsSeen = await evaluate(`[...document.querySelectorAll('#clip-view .tool[data-row^="Repair "]')].map((row) => {
    const round = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const remove = [...row.querySelectorAll('.clip-auto button')].find((b) => /^Remove /.test(b.getAttribute('aria-label') || ''));
    return { row: row.getAttribute('data-row'), name: remove ? remove.getAttribute('aria-label') : '', btn: remove ? round(remove) : null, title: round(row.querySelector('.th-title')), head: round(row.querySelector('.tool-head.clip-row')), main: round(row.querySelector('.clip-main')) };
  })`);
  assert.ok(stepsSeen.length >= 1, 'no repair step was on screen');
  for (const seen of stepsSeen) {
    const middle = (box) => (box.top + box.bottom) / 2;
    assert.ok(seen.name, seen.row + ': the remove key has no name for screen readers');
    assert.ok(seen.btn.width >= 44 && seen.btn.height >= 44, seen.row + ': the remove key is ' + Math.round(seen.btn.width) + ' x ' + Math.round(seen.btn.height) + ' px');
    assert.ok(Math.abs(middle(seen.btn) - middle(seen.title)) <= 2, seen.row + ': the remove key is ' + Math.round(middle(seen.btn) - middle(seen.title)) + ' px off the title line');
    assert.ok(seen.btn.right >= seen.head.right - 2, seen.row + ': the remove key is ' + Math.round(seen.head.right - seen.btn.right) + ' px short of the right edge');
    assert.ok(seen.btn.left > seen.title.right, seen.row + ': the remove key overlaps the title');
    assert.ok(seen.main.top >= seen.title.bottom, seen.row + ': the buttons are not below the title line');
  }
  assert.deepEqual(exceptions, []);
  console.log('PASS repair tab');
} finally {
  browser?.kill();
  await studio?.close();
  await cleanup(tmp).catch(() => {});
}
