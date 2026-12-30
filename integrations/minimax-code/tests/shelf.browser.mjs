// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/shelf.browser.mjs
// Everything on the shelf goes on the song the way a person asks for it: double-click, Enter, drag, the search
// box and a tap on a phone, where the Channel sheet has its own way to the shelf. Checked on the real Studio with a synthetic song, against what was saved.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const notes = (pitch) => Array.from({ length: 4 }, (_, i) => ({ beat: i * 4, dur: 1, pitch, vel: 100 }));
const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });
const tmp = await tempDir('paw-shelf-ui-');
const dir = join(tmp, 'song');
let studio;
let mcp;
let browser;
const failures = [];
const exceptions = [];
const check = (ok, message, detail) => { if (process.env.TRACE) console.error('CHECK', ok, message); if (!ok) failures.push(message + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); };
const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const tools = async (track) => ((await song()).tracks[track]?.fx || []).map((stage) => stage.fx + (stage.params?.mode ? ':' + stage.params.mode : ''));
const saved = async (read, want, ms = 8000) => {
  let got;
  for (let i = 0; i < ms / 100; i++) {
    got = await read().catch((error) => error.message);
    if (JSON.stringify(got) === JSON.stringify(want)) return [true, got];
    await sleep(100);
  }
  return [false, got];
};
const expect = async (message, read, want) => { const [ok, got] = await saved(read, want); check(ok, message, { want, got }); };

try {
  await makeSong({ python: findPython(), root: dir, name: 'Shelf Check', bpm: 100, bars: 4, tracks: [
    { id: 'drums', engine: synth('kit'), notes: notes(36) },
    { id: 'keys', engine: synth('pluck'), notes: notes(60) },
    { id: 'lead', engine: synth('saw'), notes: notes(72) },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
  const drags = [];
  let buffer = '';
  let next = 0;
  browser.stdio[4].setEncoding('utf8').on('data', (data) => {
    const lines = (buffer + data).split('\0');
    buffer = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.method === 'Runtime.exceptionThrown') exceptions.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
      if (item.method === 'Input.dragIntercepted') drags.push(item.params.data);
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
  await page('Page.enable');
  const screen = (width, height, mobile) => Promise.all([
    page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }),
    page('Emulation.setTouchEmulationEnabled', { enabled: mobile }),
  ]);
  const evaluate = async (expression) => {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 15000) => {
    for (let i = 0; i < ms / 100; i++) {
      if (await evaluate('Boolean(' + expression + ')').catch(() => false)) return true;
      await sleep(100);
    }
    throw new Error('Never true: ' + expression + ' ' + exceptions.join(' | ').slice(0, 400));
  };
  const point = async (selector) => {
    await until('[...document.querySelectorAll(' + JSON.stringify(selector) + ')].some((n) => n.getClientRects().length)');
    return evaluate('(() => { const el = [...document.querySelectorAll(' + JSON.stringify(selector) + ')].find((n) => n.getClientRects().length); el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()');
  };
  const mouse = (type, x, y, extra) => page('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
  const click = async (selector, count = 1) => {
    const { x, y } = await point(selector);
    await mouse('mouseMoved', x, y, { button: 'none' });
    for (let n = 1; n <= count; n++) {
      await mouse('mousePressed', x, y, { clickCount: n });
      await mouse('mouseReleased', x, y, { clickCount: n });
    }
    await sleep(250);
  };
  const tap = async (selector) => {
    await sleep(300);
    const { x, y } = await point(selector);
    await page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(300);
  };
  const drag = async (from, to) => {
    await page('Input.setInterceptDrags', { enabled: true });
    const a = await point(from);
    drags.length = 0;
    await mouse('mouseMoved', a.x, a.y, { button: 'none' });
    await mouse('mousePressed', a.x, a.y, { clickCount: 1 });
    await mouse('mouseMoved', a.x + 12, a.y + 8, { buttons: 1 });
    for (let i = 0; i < 20 && !drags.length; i++) await sleep(50);
    assert.ok(drags.length, 'a drag starts from ' + from);
    const b = await evaluate('(() => { const r = document.querySelector(' + JSON.stringify(to) + ').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
    for (const type of ['dragEnter', 'dragOver', 'drop']) await page('Input.dispatchDragEvent', { type, x: b.x, y: b.y, data: drags[0] });
    await mouse('mouseReleased', b.x, b.y, { clickCount: 1 });
    await page('Input.setInterceptDrags', { enabled: false });
    await sleep(300);
  };
  const press = async (key, code, text) => {
    await page('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, windowsVirtualKeyCode: code, text });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code });
    await sleep(150);
  };
  const entry = (id) => '#shelf [data-entry="' + id + '"]';
  const tab = (id) => '#shelf ui-tabs-tab[value="' + id + '"] button';
  const lane = (id) => '.lane[data-key="track:' + id + '"]';
  const select = (id) => click(lane(id) + ' button[aria-pressed]');
  const status = () => evaluate('document.querySelector("#status").textContent');

  await screen(1280, 800, false);
  await page('Page.navigate', { url: studio.base + '/dashboard' });
  await until('document.querySelector(' + JSON.stringify(entry('vibrance')) + ') && document.querySelector("[data-channel]")');
  await sleep(500);

  for (const width of [1181, 1280]) {
    await screen(width, 800, false);
    await sleep(400);
    await expect('the branch and commit stay readable at ' + width + ' px', () => evaluate('(() => { const v = document.querySelector("#song-version"); return v.textContent.length > 0 && v.clientWidth >= v.scrollWidth; })()'), true);
    await expect('a long song name ends before the render picker at ' + width + ' px', () => evaluate('(() => { const s = document.querySelector("#song"), was = s.options[s.selectedIndex].text; s.options[s.selectedIndex].text = "A song with a rather long working title · demo"; const clear = s.getBoundingClientRect().right <= document.querySelector("#tag").getBoundingClientRect().left; s.options[s.selectedIndex].text = was; return clear; })()'), true);
  }
  await select('keys');
  await click(entry('vibrance'), 2);
  await expect('a double-click puts Vibrance on the selected track', async () => (await song()).tracks.keys.machines?.map((m) => m.machine), ['vibrance']);
  await until('document.querySelector("[data-machine]")');
  const built = await tools('keys');
  check(await evaluate('!document.querySelector("#pane-inspector .chain-line")'), 'the Channel does not list the machine\'s tools above its block');
  await click(entry('vibrance'), 2);
  await sleep(800);
  check((await song()).tracks.keys.machines.length === 1 && (await tools('keys')).length === built.length, 'a second double-click adds no second Vibrance', await tools('keys'));

  await select('lead');
  await click(tab('effects'));
  await click(entry('eq'));
  check(await evaluate('document.querySelector(' + JSON.stringify(entry('eq')) + ').getAttribute("aria-expanded")') === 'true', 'one click opens what an entry can do');
  await click(entry('compressor'), 2);
  await expect('a double-click below an open entry adds the one that was clicked', () => tools('lead'), ['paw:comp']);

  await evaluate('document.querySelector(' + JSON.stringify(entry('phaser')) + ').focus()');
  await press('Enter', 13, '\r');
  await expect('Enter adds the focused effect', () => tools('lead'), ['paw:comp', 'paw:chorus:phaser']);

  await drag(entry('gate'), lane('drums'));
  await expect('a drag puts the effect on the track it is dropped on', () => tools('drums'), ['paw:gate']);

  await click(tab('instruments'));
  await click(entry('piano'), 2);
  await sleep(600);
  check(Object.keys((await song()).tracks).length === 3 || (await evaluate('document.querySelector(' + JSON.stringify(entry('piano')) + ').classList.contains("missing")')) === false, 'an instrument that is not installed adds no track', Object.keys((await song()).tracks));
  await drag(entry('pad'), '#drop-new');
  await expect('an instrument dropped on empty space makes a track that plays it', async () => Object.entries((await song()).tracks).slice(3).map(([id, t]) => [id, t.engine.name]), [['Pad', 'pad']]);

  await select('drums');
  await evaluate('document.activeElement?.blur()');
  await press('/', 191, '/');
  await until('document.activeElement?.closest(".find-dialog")');
  await page('Input.insertText', { text: 'flanger' });
  await sleep(300);
  await press('Enter', 13, '\r');
  await expect('the search adds what is chosen to the selected track', () => tools('drums'), ['paw:gate', 'paw:chorus:flanger']);
  check(await evaluate('!document.querySelector(".find-dialog")?.getClientRects().length'), 'the search closes after a choice');

  await click('#shelf .shelf-fold');
  await page('Page.reload');
  await until('document.querySelector("#shelf .shelf-unfold")?.getClientRects().length && document.querySelector("[data-channel]")');
  check(true, 'a folded shelf stays folded');
  await click('#shelf .shelf-unfold');
  check(await evaluate('Boolean(document.querySelector("#shelf .shelf-search")?.getClientRects().length)'), 'the shelf opens again');

  mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'shelf-test', version: '1' } });
  const agent = async (action, args) => {
    const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id: 'demo', ...args } } });
    assert.equal(res.result.isError, false, res.result.content[0].text);
    return JSON.parse(res.result.content[0].text);
  };
  await select('lead');
  await agent('shelf.add', { entry: 'Vibrance', target: 'lead', character: 'warm' });
  check(await until('document.querySelector("#pane-inspector [data-machine]")'), 'what the agent adds appears in the open Studio');

  const eq = (await song()).tracks.lead.machines[0].tools.brilliance;
  await agent('tools.edit', { ops: [{ op: 'remove', target: 'track:lead', tool: eq }], base: (await agent('get.tools')).base });
  const part = '#pane-inspector [data-machine] [data-control="brilliance"]';
  await expect('a part whose tool was taken out says so', () => evaluate('document.querySelector(' + JSON.stringify(part + ' .ctl-value') + ')?.textContent'), 'Taken out');
  await click(part + ' ui-slider-control');
  await expect('moving that part brings its tool back', async () => (await tools('lead')).filter((fx) => fx === 'paw:eq').length, 1);
  await expect('and shows its share again', () => evaluate('document.querySelector(' + JSON.stringify(part + ' .ctl-value') + ')?.textContent.endsWith("%")'), true);
  await click('#pane-inspector [data-machine] button[aria-label$="› Remove"]');
  await expect('Remove takes the machine and its tools off', async () => (await song()).tracks.lead.machines ?? null, null);
  await click('#session-undo');
  await expect('Undo brings the machine back', async () => (await song()).tracks.lead.machines?.map((m) => m.machine), ['vibrance']);

  const choose = async (words) => {
    await evaluate('document.activeElement?.blur()');
    await press('/', 191, '/');
    await until('document.activeElement?.closest(".find-dialog")');
    await page('Input.insertText', { text: words });
    await sleep(300);
    await press('Enter', 13, '\r');
  };
  await choose('automate a control');
  await expect('the search opens the place to automate a control', () => evaluate('document.activeElement?.getAttribute("aria-label")'), 'Add automation lane');
  await choose('many files');
  await expect('the search opens Many files', () => evaluate('[...document.querySelectorAll("dialog[open], ui-dialog-content")].some((n) => n.getClientRects().length)'), true);
  await press('Escape', 27);
  await sleep(300);
  await choose('wrong notes');
  await expect('the search opens the note check', () => evaluate('document.querySelector("#tab-check").getAttribute("aria-selected") === "true" && !document.querySelector("#pane-check").hidden'), true);
  await evaluate('document.querySelector("#tab-inspector").click()');
  await choose('free disk space');
  await expect('the search opens the song folder window', () => evaluate('[...document.querySelectorAll("dialog[open], ui-dialog-content")].some((n) => n.getClientRects().length && /folder/i.test(n.textContent))'), true);
  await press('Escape', 27);
  await sleep(300);
  await choose('follow what the agent does');
  await expect('the search turns Follow on', () => evaluate('document.querySelector(".fv-switch button[data-view=follow]").matches("[aria-checked=true], [aria-pressed=true]")'), true);
  await click('.fv-switch button[data-view="edit"]');
  check(await evaluate('Boolean(document.querySelector("#shelf .shelf-search")?.getClientRects().length)'), 'the shelf is there again after Follow');

  await click('#view-mixer');
  const slot = '#mixer-view [aria-label^="Open keys effect"]';
  const dot = '#mixer-view [aria-label="keys effect 1 Vibrance on"]';
  const bypassed = async () => (await song()).tracks.keys.fx.map((stage) => Boolean(stage.bypass));
  await expect('a machine is one slot on its Mixer strip', () => evaluate('[...document.querySelectorAll(' + JSON.stringify(slot) + ')].map((n) => n.getAttribute("aria-label"))'), ['Open keys effect 1: Vibrance']);
  await expect('and counts as one insert', () => evaluate('document.querySelector(' + JSON.stringify(slot) + ')?.closest(".inserts").querySelector(".micro").textContent'), '1');
  if (await evaluate('Boolean(document.querySelector(' + JSON.stringify(dot) + '))')) {
    const parts = (await bypassed()).length;
    await click(dot);
    await expect('the dot on the slot switches the whole machine off', bypassed, Array(parts).fill(true));
    await click(dot);
    await expect('and on again', bypassed, Array(parts).fill(false));
    await click('#mixer-view [aria-label="Open keys effect 1: Vibrance"]');
    await expect('opening the slot shows the machine with its one control', () => evaluate('Boolean(document.querySelector(".paw-sheet:not([hidden]) [data-machine] .machine-big"))'), true);
    const power = '.paw-sheet:not([hidden]) [data-machine] ui-toggle.power button';
    // The sheet slides up; a click before it rests lands beside the key.
    await sleep(900);
    const height = () => evaluate('Math.round(document.querySelector(' + JSON.stringify(power) + ').getBoundingClientRect().y)');
    const rest = await height();
    await click(power);
    await expect('the machine says when it is off', () => evaluate('document.querySelector(".paw-sheet:not([hidden]) [data-machine] .off-note") !== null'), true);
    await sleep(900);
    check(Math.abs(await height() - rest) <= 2, 'and its switch stays where it was', [rest, await height()]);
    await click(power);
    await expect('and its own switch turns it on again', bypassed, Array(parts).fill(false));
    await press('Escape', 27);
    await sleep(300);
  }
  await evaluate('[...document.querySelectorAll("#mixer-view button.seg")].find((n) => n.textContent === "Arrangement").click()');
  await sleep(300);

  await screen(390, 844, true);
  await page('Page.reload');
  await until('document.querySelector("[data-channel]") && document.querySelector("#shelf-phone-add")?.textContent.includes("Add to")');
  await sleep(500);
  await tap(lane('keys') + ' button[aria-pressed]');
  await tap('ui-drawer-content button[aria-label="keys › Add from the shelf"]');
  await tap('.shelf-sheet ui-tabs-tab[value="effects"] button');
  await tap('.shelf-sheet [data-entry="delay"]');
  await expect('a tap on a phone adds the effect to the track', async () => (await tools('keys')).at(-1), 'paw:delay');
  await expect('the shelf sheet closes after a tap', () => evaluate('[...document.querySelectorAll(".shelf-sheet")].some((n) => n.getClientRects().length)'), false);
  check(await evaluate('document.documentElement.scrollWidth <= 390'), 'nothing is wider than the phone', await evaluate('document.documentElement.scrollWidth'));
  check(!exceptions.length, 'no page exceptions', exceptions.slice(0, 3));
  if (process.env.TRACE) console.error('last status', await status());
} finally {
  browser?.kill();
  try { await mcp?.close?.(); } catch {}
  try { await studio?.close(); } catch {}
  try { await cleanup(tmp); } catch {}
}
assert.deepEqual(failures, [], 'the shelf and the search put sounds on the song');
console.log('shelf browser: double-click, Enter, drag, search and a phone tap all add from the shelf');
