// Run explicitly with Node 22+ and Chrome or Edge. Uses an isolated profile and synthetic MIDI.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');
const tmp = await tempDir('paw-compare-');
const dir = join(tmp, 'song');
let studio;
let browser;
try {
  await makeSong({ python: findPython(), root: dir, bars: 4, tracks: [{ id: 'keys',
    notes: Array.from({ length: 16 }, (_, beat) => ({ beat, dur: 0.6, pitch: 60 + beat % 3, vel: 100, ch: 0, track: 0 })) }] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const first = await post(studio.base, '/api/snapshot', { id: 'demo', message: 'First take' });
  assert.match(first.data.audio, /^[a-f0-9]{64}$/, JSON.stringify(first.data));
  const removed = await post(studio.base, '/api/compare', { id: 'demo', action: 'unpin', ref: first.data.commit });
  assert.deepEqual(removed.data.pins, []);
  const edit = await post(studio.base, '/api/song/set', { id: 'demo', bpm: 90 });
  assert.equal(edit.status, 200);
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
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails);
      pending.get(item.id)?.(item);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    const timeout = setTimeout(() => reject(new Error('Timeout ' + method)), 15000);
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
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  async function evaluate(expression) {
    const res = await page('Runtime.evaluate', { expression, userGesture: true, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  }
  async function until(expression) {
    for (let i = 0; i < 250; i++) {
      if (await evaluate(expression)) return;
      await sleep(200);
    }
    throw new Error(expression + ' timed out. ' + await evaluate('document.body.innerText.slice(-1200)') + JSON.stringify(exceptions));
  }
  const click = (selector) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const pointAt = (selector) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({ block: 'nearest' }); const box = el.getBoundingClientRect(); return [box.x + box.width / 2, box.y + box.height / 2]; })()`);
  async function pointer(selector) {
    const [x, y] = await pointAt(selector);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    await sleep(150);
  }
  async function tap([x, y]) {
    await page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await sleep(40);
    await page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(250);
  }
  const keys = { Enter: ['Enter', 13, '\r'], Escape: ['Escape', 27], ' ': ['Space', 32, ' '], 3: ['Digit3', 51, '3'] };
  async function press(key) {
    const [code, keyCode, text] = keys[key];
    await page('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, text });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode });
    await sleep(150);
  }
  const cli = async (name, args) => JSON.parse((await promisify(execFile)(findPython(), [
    join(repoRoot, 'Tools/paw.py'), 'session', name, JSON.stringify({ id: 'demo', ...args }),
  ], { env: { ...process.env, PAWMUSIC_STUDIO_DATA: studio.dataDir }, timeout: 30000, windowsHide: true })).stdout);
  await until("document.querySelector('#snapshot-open:enabled') && document.querySelector('#song-line').textContent.includes('90 BPM')");
  await click('#commands-open');
  await until("document.querySelector('#command-choice option[value=\"project.status\"]')");
  const formCoverage = await evaluate(`(async () => {
    const registry = await (await fetch('/api/commands')).json();
    const picker = document.querySelector('#command-choice');
    const count = { public: [0, 0], takes: [0, 0] };
    for (const [name, schema] of Object.entries(registry)) {
      picker.value = name;
      picker.dispatchEvent(new Event('change'));
      const inputs = [...document.querySelectorAll('#command-fields [name]')].map((node) => node.name);
      if (name.startsWith('remote.') && (inputs.includes('token') || !inputs.includes('state-file'))) {
        throw new Error('Remote actions must use private worker state');
      }
      if (JSON.stringify(inputs) !== JSON.stringify(Object.keys(schema.properties))) throw new Error('Form mismatch ' + name);
      const side = count[name.startsWith('takes.') ? 'takes' : 'public'];
      side[0] += 1;
      side[1] += inputs.length;
      if (name === 'takes.propose' && inputs.includes('recipe-file')) throw new Error('A take recipe must not be read from a caller path');
    }
    return count;
  })()`);
  // Every native command and field has its form; the private take operations appear only when this engine ships them.
  const privateTakes = existsSync(join(repoRoot, 'Tools', 'range_takes.py'));
  assert.deepEqual(formCoverage, { public: [71, 270], takes: privateTakes ? [7, 23] : [0, 0] }, 'form coverage with private takes ' + privateTakes);
  await evaluate("const picker = document.querySelector('#command-choice'); picker.value='project.status'; picker.dispatchEvent(new Event('change'))");
  await click('#command-submit');
  await until("document.querySelector('#command-result').textContent.includes('project.status')");
  await click('#commands-close');
  assert.equal((await cli('transport', { action: 'select', track: 'keys', pane: 'engine' })).track, 'keys');
  await click('#pane-engine .group select[aria-label="Project format"] ~ button');
  await until("document.querySelector('#status').textContent.includes('song.dawproject')");
  assert.ok(existsSync(join(dir, 'renders/studio/song.dawproject')));
  await click('#snapshot');
  await until("document.querySelector('#confirm-dialog[open]')");
  await evaluate("document.querySelector('#confirm-input').value='Slower take'");
  await click('#confirm-ok');
  await until("document.querySelector('#status').textContent.includes('Saved ')");
  await click('#snapshot-open');
  const enabled = "document.querySelectorAll('.cmp-seg button:not([aria-disabled=true])').length";
  await until(enabled + ' === 2');
  await click('[aria-label="Compare snapshot ' + first.data.commit + '"]');
  await until(enabled + ' === 3');
  const status = () => evaluate("import('/history.js').then((m) => m.controlVersions({ action: 'status' }))");
  const heads = "[...document.querySelectorAll('.cmp-pane')].map((pane) => pane.querySelector('.cmp-head-line')?.style.translate)";
  await evaluate("import('/history.js').then((m) => m.controlVersions({ action: 'seek', seconds: 4 }))");
  await click('.cmp-seg ui-toggle:nth-child(3) > button');
  assert.ok(Math.abs((await status()).seconds - 3) < 0.01);
  const aligned = await evaluate(heads);
  assert.ok(aligned.every((x) => x === aligned[0]), 'every column shows the same bar: ' + aligned);
  assert.equal(await evaluate("document.querySelectorAll('.cmp-pane.on').length"), 1);
  await evaluate("const mode = document.querySelector('.cmp-transport select'); mode.value = 'seconds'; mode.dispatchEvent(new Event('change'))");
  await click('.cmp-seg ui-toggle:first-child > button');
  assert.equal((await status()).seconds, 3);
  assert.equal(await evaluate("document.querySelector('.cmp-transport input[type=checkbox]').checked"), true);
  await click('.cmp-transport input[type=checkbox]');
  await click('.cmp-play');
  await until("document.querySelector('.cmp-play').dataset.state === 'playing'");
  await click('.cmp-seg ui-toggle:nth-child(2) > button');
  await until("import('/history.js').then((m) => m.controlVersions({ action: 'status' })).then((s) => s.seconds > 3.2)");
  const selected = await cli('compare', { action: 'switch', ref: first.data.commit, mode: 'beats', matched: true });
  assert.equal(selected.ref, first.data.commit);
  assert.equal(selected.matched, true);
  assert.equal(selected.playing, true);
  assert.match(await evaluate("document.querySelector('.cmp-pane.on .cmp-pick ui-select-value').textContent"), /First take/);
  assert.equal(await evaluate("document.querySelector('.cmp-seg button[aria-pressed=true]').textContent"), 'C3');
  await click('.cmp-play');
  const songSnapshots = (await get(studio.base, '/api/snapshots?id=demo&fresh=1')).data.snapshots.length;
  await click('.cmp-head .btn');
  await evaluate("const form = document.querySelector('.cmp-snapform'); form.querySelector('input[type=text][required]').value = 'Brighter keys'; form.requestSubmit()");
  await until("[...document.querySelectorAll('.cmp-pick ui-select-item')].some((option) => option.textContent.trim().startsWith('keys · r1'))");
  const line = await cli('get.versions.list', {});
  const track = line.snapshots.find((entry) => entry.scope === 'tracks');
  assert.deepEqual([track.revision, track.tracks], [1, ['keys']]);
  const placed = await cli('compare', { action: 'assign', slot: 'C', ref: track.ref, context: 'mix' });
  assert.equal(placed.panes.C.ref, track.ref);
  await until("document.querySelector('.cmp-pane[data-slot=C]').dataset.state === 'ready' && document.querySelector('.cmp-pane[data-slot=C] .cmp-tag')?.textContent === 'SNAP'");
  const named = await evaluate("JSON.stringify([[...document.querySelectorAll('.cmp-pane[data-slot=C] .cmp-pick-trigger ui-select-value span')].map((part) => part.textContent), document.querySelector('.cmp-pane[data-slot=C] .cmp-facts').textContent])").then(JSON.parse);
  assert.deepEqual(named[0], ['Brighter keys', 'keys r1'], 'a track snapshot is titled by its message, then its line and revision');
  assert.doesNotMatch(named[1], /Brighter keys/, 'the facts line does not repeat the title');
  assert.equal((await get(studio.base, '/api/snapshots?id=demo&fresh=1')).data.snapshots.length, songSnapshots, 'a track snapshot is not a song snapshot');
  assert.equal(await evaluate("document.querySelector('.cmp-pane[data-slot=A] .cmp-pick').value"), 'current', 'saving a track snapshot keeps the current song in A');
  const afterRender = await cli('compare', { action: 'switch', ref: first.data.commit, mode: 'beats' });
  assert.equal(afterRender.open, true, 'a CLI switch right after a long render reaches the open comparison: ' + JSON.stringify(afterRender).slice(0, 160));
  assert.equal(await evaluate("document.querySelector('.cmp-pane.on .cmp-pick').value"), first.data.commit);
  await click('.cmp-pane[data-slot=B] .cmp-pick-trigger');
  await until("document.querySelector('.cmp-pane[data-slot=B] .cmp-pick-list[data-open]')");
  await click('.cmp-pane[data-slot=B] ui-select-item[value=' + JSON.stringify(first.data.commit) + ']');
  await until("document.querySelector('.cmp-pane[data-slot=B]').dataset.state === 'ready' && !document.querySelector('.cmp-pick-list[data-open]')");
  // While a version list is open, its keys stay in the list: 3 neither switches nor plays, Space picks, Escape closes only the list.
  const before = await status();
  await evaluate("document.querySelector('.cmp-pane[data-slot=B] .cmp-pick-trigger').focus()");
  await press('Enter');
  await until("document.querySelector('.cmp-pane[data-slot=B] .cmp-pick-list[data-open]') && document.activeElement.matches('ui-select-item')");
  await press('3');
  assert.equal((await status()).ref, before.ref, '3 in an open list does not switch');
  assert.equal(await evaluate("!!document.querySelector('.cmp-pane[data-slot=B] .cmp-pick-list[data-open]') && document.querySelector('.cmp-play').dataset.state"), 'paused', '3 in an open list neither closes it nor plays');
  await press(' ');
  await until("!document.querySelector('.cmp-pick-list[data-open]')");
  assert.equal(await evaluate("document.activeElement.matches('.cmp-pane[data-slot=B] .cmp-pick-trigger')"), true, 'focus returns to the picker');
  assert.equal(await evaluate("document.querySelector('.cmp-pane[data-slot=B] .cmp-pick').value"), first.data.commit);
  assert.equal(await evaluate("document.querySelector('.cmp-play').dataset.state"), 'paused');
  await press('Enter');
  await until("document.querySelector('.cmp-pick-list[data-open]')");
  await press('Escape');
  await until("!document.querySelector('.cmp-pick-list[data-open]')");
  assert.equal(await evaluate("document.querySelector('#snapshot-dialog').open"), true, 'Escape closes the list before the dialog');
  assert.equal((await status()).ref, before.ref);
  await click('.cmp-seg ui-toggle:nth-child(2) > button');
  await evaluate("import('/history.js').then((m) => m.controlVersions({ action: 'seek', seconds: 2.5 }))");
  const held = await status();
  await evaluate("document.querySelector('#snapshot-dialog').close()");
  await click('#snapshot-open');
  await until(enabled + ' === 3');
  const reopened = await status();
  assert.equal(reopened.ref, held.ref);
  assert.ok(Math.abs(reopened.seconds - held.seconds) < 0.01, 'reopening keeps the bar and beat: ' + held.seconds + ' -> ' + reopened.seconds);
  const routed = await cli('compare', { action: 'switch', ref: 'current', mode: 'beats' });
  assert.equal(routed.open, true, 'the CLI switch after reopening reaches the open comparison: ' + JSON.stringify(routed).slice(0, 200));
  assert.equal(routed.slot, 'A');
  assert.equal(await evaluate("document.querySelector('.cmp-pane.on').dataset.slot"), 'A');
  assert.equal((await status()).audio, routed.panes.A.audio, 'the audible mix is the selected column');
  const together = await cli('compare', { action: 'settings', listen: 'together', muted: ['C'] });
  assert.equal(together.listen, 'together');
  assert.deepEqual(Object.fromEntries(Object.entries(together.panes).map(([slot, pane]) => [slot, [pane.heard, pane.ears.join('+')]])),
    { A: [true, 'left'], B: [true, 'left+right'], C: [false, 'right'] });
  await click('.cmp-seg ui-toggle:nth-child(3) > button');
  assert.deepEqual((await status()).muted, [], 'pressing C unmutes it');
  assert.equal(await evaluate("document.querySelectorAll('.cmp-pane.heard').length"), 3);
  assert.equal(await evaluate("document.querySelector('.cmp-pane[data-slot=C] .cmp-audible').textContent"), 'Right ear');
  const alone = await cli('compare', { action: 'settings', listen: 'switch' });
  assert.deepEqual(Object.values(alone.panes).map((pane) => pane.ears.join('+')), ['stereo', '', ''], 'one at a time plays only A, in stereo');
  assert.equal(alone.replay, false, 'replay stays off until chosen');
  await click('.cmp-replay-btn');
  await until("document.querySelector('.cmp-root').dataset.replay === 'on' && !document.querySelector('.cmp-replay-options').hidden");
  const marked = await cli('compare', { action: 'settings', passage: [2, 3] });
  assert.deepEqual([marked.replay, marked.passage], [true, [2, 3]]);
  await until("document.querySelector('.cmp-passage-text').textContent.includes('2.1') && document.querySelector('.cmp-passage-text').textContent.includes('3.1')");
  const bands = await evaluate("[...document.querySelectorAll('.cmp-pane')].map((pane) => pane.querySelectorAll('.cmp-lane.mix .cmp-band:not([hidden])').length)");
  assert.deepEqual(bands, [1, 1, 1], 'the passage is marked on every column');
  await page('Emulation.setDeviceMetricsOverride', { width: 375, height: 667, deviceScaleFactor: 2, mobile: true });
  await sleep(500);
  const hidden = await evaluate(`JSON.stringify((() => {
    document.querySelector('#snapshot-dialog').scrollTop = 0;
    const top = document.querySelector('.cmp-transport').getBoundingClientRect().top;
    return [...document.querySelectorAll('.cmp-bed')].filter((bed) => bed.checkVisibility() && bed.getBoundingClientRect().bottom > top).length;
  })())`);
  assert.equal(JSON.parse(hidden), 0, 'on a 375 × 667 phone at rest the transport covers no waveform');
  // Lanes hidden on a phone are drawn again, at their full size, once their pane is the one heard.
  const painted = (slot) => evaluate(`JSON.stringify([...document.querySelectorAll('.cmp-pane[data-slot=${slot}] .cmp-lane canvas')].map((canvas) => {
    const box = canvas.getBoundingClientRect();
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let inked = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) inked++;
    return box.width > 50 && Math.abs(canvas.width - Math.round(box.width * devicePixelRatio)) <= 1 && inked > canvas.width;
  }))`).then(JSON.parse);
  await cli('compare', { action: 'switch', slot: 'B' });
  await until("document.querySelector('.cmp-pane.on')?.dataset.slot === 'B'");
  const chosen = await painted('B');
  assert.ok(chosen.length > 1 && chosen.every(Boolean), 'a pane chosen on a phone draws every lane at full size ' + JSON.stringify(chosen));
  await cli('compare', { action: 'switch', slot: 'A' });
  await cli('compare', { action: 'play' });
  await until("document.querySelector('.cmp-pane.on')?.dataset.slot === 'C'");
  await cli('compare', { action: 'pause' });
  const reached = await painted('C');
  assert.ok(reached.length > 1 && reached.every(Boolean), 'a pane reached by replay on a phone draws every lane at full size ' + JSON.stringify(reached));
  await cli('compare', { action: 'switch', slot: 'A' });
  // On a phone the transport stays under the finger: switching between whole-song panes (A current, B First take) and the
  // track snapshot in C, by touch or by replay, in either direction, moves none of its controls.
  await page('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await evaluate("document.querySelector('#snapshot-dialog').scrollTop = 0");
  await sleep(300);
  const controls = () => evaluate(`JSON.stringify((() => {
    const at = (el) => { const box = el.getBoundingClientRect(); return [box.x, box.y, box.width, box.height].map(Math.round); };
    return { play: at(document.querySelector('.cmp-play')), slots: [...document.querySelectorAll('.cmp-seg ui-toggle > button')].map(at), replay: at(document.querySelector('.cmp-replay-btn')), mode: at(document.querySelector('.cmp-transport select')) };
  })())`).then(JSON.parse);
  const under = ([x, y]) => evaluate(`[...document.querySelectorAll('.cmp-seg ui-toggle > button')].indexOf(document.elementFromPoint(${x}, ${y})?.closest('button'))`);
  const rest = await controls();
  const spots = rest.slots.map(([x, y, w, h]) => [x + w / 2, y + h / 2]);
  assert.ok(spots.every(([, y]) => y > 0 && y < 667), 'the A, B and C buttons are in view at rest ' + JSON.stringify(rest.slots));
  const steps = [];
  for (const slot of ['C', 'C', 'A', 'A', 'B', 'C', 'B', 'A']) {
    const index = 'ABC'.indexOf(slot);
    const hit = await under(spots[index]);
    await tap(spots[index]);
    let lit;
    for (let i = 0; i < 15 && lit !== slot; i++) { await sleep(100); lit = await evaluate("document.querySelector('.cmp-pane.on')?.dataset.slot"); }
    steps.push({ slot, hit: hit === index, lit, still: JSON.stringify(await controls()) === JSON.stringify(rest) });
  }
  assert.deepEqual(steps.filter((step) => !step.hit || step.lit !== step.slot || !step.still), [], 'on a phone, taps at the same spot keep landing on A, B and C, and no transport control moves ' + JSON.stringify(steps));
  await cli('compare', { action: 'play' });
  const cycled = [];
  const drift = [];
  for (let i = 0; i < 200 && cycled.length < 4; i++) {
    const lit = await evaluate("document.querySelector('.cmp-pane.on')?.dataset.slot");
    if (lit !== cycled.at(-1)) cycled.push(lit);
    const now = await controls();
    if (JSON.stringify(now) !== JSON.stringify(rest)) drift.push({ lit, now });
    await sleep(100);
  }
  await cli('compare', { action: 'pause' });
  assert.deepEqual(cycled, ['A', 'B', 'C', 'A'], 'replay goes A, B, C and back to A');
  assert.equal(drift.length, 0, 'on a phone, replay moving between whole-song and track panes moves no transport control ' + JSON.stringify({ rest, drift: drift.slice(0, 2) }));
  await page('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cli('compare', { action: 'switch', slot: 'A' });
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  // One line beside the clock names the bars, the order and the alignment; the sentence and the key hints stay for assistive tech.
  await until("document.querySelector('.cmp-summary')?.textContent === 'Replay 2.1\\u20133.1 \\u00b7 A\\u202f\\u2192\\u202fB\\u202f\\u2192\\u202fC \\u00b7 own tempo'");
  const hint = await evaluate("JSON.stringify((() => { const line = document.querySelector('.cmp-status'); return [line.textContent.startsWith('Replay: '), line.getBoundingClientRect().width]; })())").then(JSON.parse);
  assert.deepEqual(hint, [true, 1], 'the replay sentence is kept for assistive tech, out of the reading path');
  await cli('compare', { action: 'play' });
  const heard = [];
  for (let i = 0; i < 100 && heard.length < 3; i++) {
    const now = await status();
    const lit = await evaluate("document.querySelector('.cmp-pane.on')?.dataset.slot");
    if (now.slot !== heard.at(-1) && now.slot === lit) heard.push(now.slot);
    await sleep(100);
  }
  assert.deepEqual(heard, ['A', 'B', 'C'], 'replay plays A, then B, then C, and lights the one being heard');
  assert.equal(await evaluate("document.querySelectorAll('.cmp-seg button[aria-pressed=true]').length"), 1, 'one version at a time');
  await click('.cmp-seg ui-toggle:first-child > button');
  const jumped = await status();
  assert.deepEqual([jumped.slot, jumped.replay, jumped.playing], ['A', true, true], 'a pane picked by hand joins the cycle');
  await cli('compare', { action: 'pause' });
  const blocked = await cli('compare', { action: 'settings', listen: 'together' });
  assert.deepEqual([blocked.listen, blocked.replay, blocked.passage], ['together', false, [2, 3]], 'Together turns replay off and keeps the passage');
  assert.ok(await evaluate("document.querySelector('.cmp-status').getBoundingClientRect().width > 100"), 'Together still says which ear hears which column');
  assert.equal(await evaluate("document.querySelector('.cmp-replay-toggle').disabled"), true);
  await cli('compare', { action: 'settings', listen: 'switch' });
  const saved = (await get(studio.base, '/api/compare?id=demo')).data;
  assert.deepEqual([saved.replay, saved.passage], [false, [2, 3]]);
  await click('[data-material=solo]');
  await until("import('/history.js').then((m) => m.controlVersions({ action: 'status' })).then((s) => JSON.stringify(s.solo) === '[\"keys\"]' && Object.values(s.panes).every((pane) => pane.ready && pane.context === 'solo'))");
  await click('[data-material=mix]');
  await until("import('/history.js').then((m) => m.controlVersions({ action: 'status' })).then((s) => s.solo === null && Object.values(s.panes).every((pane) => pane.ready))");
  if (process.argv[2]) await writeFile(process.argv[2], Buffer.from((await page('Page.captureScreenshot')).data, 'base64'));
  await click('[aria-label="Branch from snapshot ' + first.data.commit + '"]');
  await click('#confirm-ok');
  await until("!document.querySelector('#snapshot-dialog').open && document.querySelector('#song-line').textContent.includes('version-')");
  const history = await get(studio.base, '/api/snapshots?id=demo&fresh=1');
  assert.ok(history.data.snapshots.some((entry) => entry.subject === 'Slower take'));
  // Solo offers only tracks every pane holds: an older song snapshot keeps its own track list while it plays Solo and after reopening.
  assert.equal((await post(studio.base, '/api/track/add', { id: 'demo', track: 'bass', synth: 'sub_bass' })).status, 200);
  await post(studio.base, '/api/midi', { id: 'demo', track: 'bass', notes: [{ beat: 0, dur: 2, pitch: 36, vel: 100, ch: 0, track: 0 }] });
  const control = (command) => evaluate("import('/history.js').then((m) => m.controlVersions(" + JSON.stringify(command) + ")).then((s) => JSON.stringify(s))").then(JSON.parse);
  const offered = () => evaluate("JSON.stringify([...document.querySelectorAll('.cmp-solo ui-select-item')].filter((item) => !item.hasAttribute('disabled')).map((item) => item.getAttribute('value')))").then(JSON.parse);
  const reopen = async () => {
    await page('Page.navigate', { url: studio.base + '/dashboard' });
    await until("document.querySelector('#snapshot-open:enabled') && document.querySelector('#song-line').textContent.includes('BPM')");
    await click('#snapshot-open');
    await until("document.querySelector('#snapshot-dialog').open && document.querySelectorAll('.cmp-pane').length === 3 && [...document.querySelectorAll('.cmp-pane')].every((pane) => ['ready', 'empty', 'failed'].includes(pane.dataset.state)) && document.querySelector('.cmp-pane[data-state=ready]')");
  };
  await reopen();
  await control({ action: 'settings', listen: 'switch', replay: true });
  await control({ action: 'assign', slot: 'A', ref: 'current', context: 'mix' });
  await control({ action: 'assign', slot: 'B', ref: first.data.commit, context: 'mix' });
  await control({ action: 'assign', slot: 'C', ref: first.data.commit, context: 'mix' });
  const order = () => evaluate("JSON.stringify([document.querySelector('.cmp-status').textContent, document.querySelector('.cmp-replay-btn small').textContent])").then(JSON.parse);
  assert.match((await order())[0], /in A, then B, then C, one at a time/);
  assert.equal((await order())[1], 'A \u2192 B \u2192 C');
  // Emptying a pane takes it out of the replay, and the words and the order beside Replay say so.
  await control({ action: 'assign', slot: 'C', ref: null });
  const [said, shown] = await order();
  assert.match(said, /in A, then B, one at a time/, said);
  assert.equal(shown, 'A \u2192 B');
  await control({ action: 'switch', slot: 'A' });
  await control({ action: 'play' });
  const cycle = [];
  for (let i = 0; i < 200 && cycle.length < 3; i++) {
    const now = await status();
    if (now.slot !== cycle.at(-1)) cycle.push(now.slot);
    await sleep(100);
  }
  await control({ action: 'pause' });
  assert.deepEqual(cycle, ['A', 'B', 'A'], 'the replay heard skips the empty pane');
  assert.deepEqual(await offered(), ['keys'], 'First take holds keys only');
  await click('[data-material=solo]');
  await until("import('/history.js').then((m) => m.controlVersions({ action: 'status' })).then((s) => JSON.stringify(s.solo) === '[\"keys\"]' && s.panes.A.ready && s.panes.B.ready)");
  assert.deepEqual(await offered(), ['keys'], 'a song snapshot playing Solo still holds only its own tracks');
  await reopen();
  await until("import('/history.js').then((m) => m.controlVersions({ action: 'status' })).then((s) => JSON.stringify(s.solo) === '[\"keys\"]' && s.panes.A.ready && s.panes.B.ready)");
  assert.deepEqual(await offered(), ['keys'], 'reopened in Solo, the older snapshot still holds only keys');
  await click('[data-material=mix]');
  await until("import('/history.js').then((m) => m.controlVersions({ action: 'status' })).then((s) => s.solo === null && s.panes.A.ready && s.panes.B.ready)");
  // Columns holding different numbers of tracks (the current song with keys and bass, First take with keys only, and the keys
  // snapshot played solo) also keep the phone transport still: the column being heard keeps room for the most lanes.
  await control({ action: 'assign', slot: 'C', ref: track.ref, context: 'solo' });
  await until("document.querySelectorAll('.cmp-pane[data-state=ready]').length === 3");
  await page('Emulation.setDeviceMetricsOverride', { width: 375, height: 667, deviceScaleFactor: 2, mobile: true });
  await page('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await control({ action: 'switch', slot: 'A' });
  await evaluate("document.querySelector('#snapshot-dialog').scrollTop = 0");
  await sleep(400);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.cmp-pane')].map((pane) => pane.querySelectorAll('.cmp-lane').length)"), [3, 2, 2]);
  const still = await controls();
  const marks = still.slots.map(([x, y, w, h]) => [x + w / 2, y + h / 2]);
  const fewer = [];
  for (const slot of ['B', 'C', 'A', 'C', 'B', 'A']) {
    const index = 'ABC'.indexOf(slot);
    const hit = await under(marks[index]);
    await tap(marks[index]);
    let lit;
    for (let i = 0; i < 15 && lit !== slot; i++) { await sleep(100); lit = await evaluate("document.querySelector('.cmp-pane.on')?.dataset.slot"); }
    fewer.push({ slot, hit: hit === index, lit, still: JSON.stringify(await controls()) === JSON.stringify(still) });
  }
  assert.deepEqual(fewer.filter((step) => !step.hit || step.lit !== step.slot || !step.still), [], 'on a phone, columns with fewer lanes move no transport control ' + JSON.stringify(fewer));
  await page('Emulation.setTouchEmulationEnabled', { enabled: false });
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  // Restore keys from its track snapshot through the dialog: the words give the order that works (Ctrl+Z is ignored while
  // Compare is open), and Undo, by button or by Ctrl+Z, takes the restore back once Compare is closed.
  const keysFile = async () => createHash('sha256').update(await readFile(join(dir, 'midi/keys.mid'))).digest('hex');
  assert.equal((await post(studio.base, '/api/midi', { id: 'demo', track: 'keys', notes: [{ beat: 0, dur: 4, pitch: 48, vel: 90, ch: 0, track: 0 }] })).status, 200);
  const edited = await keysFile();
  await control({ action: 'assign', slot: 'C', ref: track.ref, context: 'mix' });
  await until("document.querySelector('.cmp-pane[data-slot=C]').dataset.state === 'ready' && !document.querySelector('.cmp-pane[data-slot=C] .cmp-meta .btn').hidden");
  const ctrlZ = async () => {
    await page('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 });
  };
  const settle = async (want) => { for (let i = 0; i < 50 && await keysFile() !== want; i++) await sleep(200); return keysFile(); };
  const restoreKeys = async () => {
    await pointer('.cmp-pane[data-slot=C] .cmp-meta .btn');
    await until("document.querySelector('#confirm-dialog[open]')");
    const asked = await evaluate("document.querySelector('#confirm-text').textContent");
    await pointer('#confirm-ok');
    await until("/^Restore keys|^Could not/.test(document.querySelector('.cmp-status').textContent)");
    return [asked, await evaluate("document.querySelector('.cmp-status').textContent")];
  };
  const [asked, told] = await restoreKeys();
  assert.match(asked, /To take it back, close Compare, then use Undo \(Ctrl\+Z\)\./, 'the restore question says to close Compare before Undo: ' + asked);
  assert.match(told, /^Restore keys from .+\. To take it back, close Compare, then use Undo \(Ctrl\+Z\)\.$/, 'the status after a restore gives the same order: ' + told);
  const restored = await keysFile();
  assert.notEqual(restored, edited, 'the restore brings back the snapshot keys');
  await ctrlZ();
  await sleep(800);
  assert.equal(await keysFile(), restored, 'Ctrl+Z inside Compare leaves the song alone, as the words say');
  await pointer('.cmp-head .btn:last-child');
  await until("!document.querySelector('#snapshot-dialog').open");
  await pointer('#session-undo');
  assert.equal(await settle(edited), edited, 'Undo after closing Compare takes the restore back');
  await until("document.querySelector('#snapshot-open:enabled') && !document.querySelector('#status').textContent.startsWith('Loading')");
  await pointer('#snapshot-open');
  await until("document.querySelector('#snapshot-dialog').open && document.querySelector('.cmp-pane[data-slot=C]')?.dataset.state === 'ready' && document.querySelector('.cmp-pane[data-slot=C] .cmp-meta .btn')?.hidden === false");
  await restoreKeys();
  assert.equal(await settle(restored), restored);
  await pointer('.cmp-head .btn:last-child');
  await until("!document.querySelector('#snapshot-dialog').open");
  await evaluate('document.activeElement?.blur?.()');
  await ctrlZ();
  assert.equal(await settle(edited), edited, 'Ctrl+Z after closing Compare takes the restore back');
  assert.equal(await evaluate("document.querySelector('#feature-errors').hidden"), true);
  assert.equal(exceptions.length, 0, JSON.stringify(exceptions));
  await send('Browser.close');
  console.log('PASS browser save, pin, beat and time alignment, Web Audio switch, branch and history');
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
