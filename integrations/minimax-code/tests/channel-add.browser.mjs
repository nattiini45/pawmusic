// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/channel-add.browser.mjs
// Adding tools from the Channel in the real Studio, on synthetic MIDI: every built-in tool can be reached on an
// empty channel, a section that has a tool can take another, and Automate shows its lane on a narrow window.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const tmp = await tempDir('paw-add-');
const dir = join(tmp, 'song');
const failures = [];
const exceptions = [];
let studio;
let browser;

try {
  const notes = [{ beat: 0, dur: 2, pitch: 48, vel: 100, ch: 0, track: 0 }];
  const synth = { type: 'synth', name: 'saw_lead', preset: null, params: {} };
  await makeSong({ python: findPython(), root: dir, name: 'Adding Tools', bpm: 100, bars: 2,
    tracks: ['desk', 'phone', 'empty'].map((id) => ({ id, engine: synth, notes })) });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const returns = await post(studio.base, '/api/song/returns', { id: 'demo', returns: { plain: { chain: [], gain_db: 0 }, printed: { chain: 'builtin:room', gain_db: 0 } } });
  assert.equal(returns.status, 200, 'the two return fixtures must be saved');
  const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
  const chain = async (track) => ((await song()).tracks[track].fx || []).map((stage) => stage.fx.slice(4));
  const ready = (await get(studio.base, '/api/tools?id=demo')).data.tools.filter((tool) => tool.status === 'ready').map((tool) => tool.kind);
  assert.ok(ready.length, 'the tools list must be populated');
  const render = await post(studio.base, '/api/render', { id: 'demo', tag: 'studio', final: false });
  assert.ok(render.status < 300, JSON.stringify(render.data));
  for (let i = 0; ; i++) {
    const jobs = (await get(studio.base, '/api/jobs')).data.jobs || [];
    const job = jobs.find((item) => item.id === render.data.job.id);
    if (job && job.status !== 'running') {
      assert.equal(job.status, 'done', 'the synthetic render must finish before testing the channel');
      break;
    }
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
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await run('Promise.resolve(' + expression + ').then(Boolean)').catch(() => false)) return;
    throw new Error('never: ' + expression);
  };
  const mouse = (type, x, y, buttons = 0) => cdp('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1 });
  // Wait for the panel to finish moving and for its actual hit target. A disk write
  // can finish before the UI reload, when Undo and the tool triggers are still busy.
  const click = async (expression) => {
    const point = '(() => { const el = ' + expression + '; '
      + 'if (!el || el.disabled || el.closest("[inert]")) return null; '
      + 'const list = el.closest("ui-menu-content"); if (list) { '
      + 'const off = el.getBoundingClientRect().top - list.getBoundingClientRect().top; '
      + 'if (off < 0 || off + el.offsetHeight > list.clientHeight) list.scrollTop += off; '
      + '} else el.scrollIntoView({ block: "center", behavior: "instant" }); '
      + 'const r = el.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2; '
      + 'const hit = document.elementFromPoint(x, y); return hit && el.contains(hit) ? { x, y } : null; })()';
    let at;
    for (const end = Date.now() + 30000; Date.now() < end; await sleep(100)) {
      const first = await run(point);
      if (!first) continue;
      await sleep(100);
      const next = await run(point);
      if (next && Math.abs(first.x - next.x) < 1 && Math.abs(first.y - next.y) < 1) {
        at = next;
        break;
      }
    }
    assert.ok(at, 'no stable clickable target: ' + expression);
    await mouse('mouseMoved', at.x, at.y);
    await mouse('mousePressed', at.x, at.y, 1);
    await mouse('mouseReleased', at.x, at.y);
  };
  const open = async (width, height, mobile) => {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    const previous = await run('performance.timeOrigin');
    await cdp('Page.navigate', { url: studio.base + '/dashboard' });
    await until('performance.timeOrigin !== ' + previous + ' && document.readyState === "complete"', 90000);
    await until('document.querySelector("button.track-name") && !document.querySelector("#play").disabled', 90000);
    // Initial painting precedes the asynchronous tool table and can still show the previous document.
    await until('import("/tools/store.js").then(async (m) => Boolean(m.holder("return:plain") && m.holder("return:printed") && await m.loadTable()))', 60000);
  };
  // With a sheet open the pane behind it has the same names, so the sheet is looked in alone.
  const shown = (selector) => '[...(document.querySelector(".paw-sheet[data-open]") || document).querySelectorAll(' + JSON.stringify(selector) + ')].find((e) => e.getClientRects().length)';
  const label = (text) => shown('[aria-label="' + text + '"]');
  const add = async (track, section, kind) => {
    const before = (await chain(track)).length;
    const trigger = label(track + ' › Add a ' + section + ' tool');
    await until(trigger, 15000);
    await click(trigger);
    await until(shown('ui-menu-item[value="paw:' + kind + '"]'), 15000);
    await sleep(250);
    await click(shown('ui-menu-item[value="paw:' + kind + '"]'));
    for (const end = Date.now() + 30000; (await chain(track)).length === before; await sleep(100)) assert.ok(Date.now() < end, kind + ' was not added');
    await until('import("/tools/store.js").then((m) => (m.holder(' + JSON.stringify('track:' + track) + ')?.fx || []).length === ' + (before + 1) + ')', 30000);
  };
  const check = async (name, body) => {
    try {
      await body();
      console.log('ok ' + name);
    } catch (error) {
      failures.push(name + ': ' + error.message.split('\n')[0]);
      console.log('FAIL ' + failures.at(-1));
      await run('document.body.click()').catch(() => {});
    }
  };

  for (const [where, width, height, mobile] of [['desktop', 1440, 900, false], ['phone', 390, 844, true]]) {
    await open(width, height, mobile);
    for (const target of ['track:empty', 'return:plain', 'return:printed', 'master']) {
      await check(where + ': every tool can be reached on the empty ' + target, async () => {
        const offered = await run('import("/tools/channel.js").then(async (m) => { await (await import("/tools/store.js")).loadTable(); '
          + 'return [...m.channelPanel(' + JSON.stringify(target) + ').querySelectorAll(".mini-add ui-menu-item")].map((e) => e.getAttribute("value")); })');
        // The finishing tools belong to the master.
        const wanted = ready.filter((kind) => target === 'master' || !['paw:limit', 'paw:dither'].includes(kind));
        assert.deepEqual(wanted.filter((kind) => !offered.includes(kind)), [], 'no menu offers these');
      });
    }
  }

  await open(1440, 900, false);
  await run('import("/hooks.js").then(({ hooks }) => hooks.selectTrack("desk"))');
  await sleep(600);
  await check('desktop: Playing filter is the first tool of an empty track', async () => {
    await add('desk', 'tone', 'filter');
    assert.deepEqual(await chain('desk'), ['filter']);
  });
  await check('desktop: a section with a tool takes another, in the order added', async () => {
    await add('desk', 'tone', 'eq');
    await add('desk', 'colour', 'drive');
    await add('desk', 'colour', 'chorus');
    await add('desk', 'tone', 'eq');
    assert.deepEqual(await chain('desk'), ['filter', 'eq', 'drive', 'chorus', 'eq']);
    const eqs = (await song()).tracks.desk.fx.filter((stage) => stage.fx === 'paw:eq').map((stage) => stage.id);
    assert.equal(new Set(eqs).size, 2, 'two EQs need two names: ' + eqs);
    assert.ok(await run('Boolean(' + label('desk › EQ 1') + ' && ' + label('desk › EQ 2') + ')'), 'both EQs are shown');
    assert.match(await run(shown('#pane-inspector .chain-line') + '?.textContent || ""'), /EQ 1.*Saturation.*Chorus.*EQ 2/);
  });
  await check('desktop: the second EQ keeps its own A to D, and Undo takes one step at a time', async () => {
    const before = (await song()).tracks.desk;
    const [first, second] = before.fx.filter((stage) => stage.fx === 'paw:eq').map((stage) => stage.id);
    await click(shown('#pane-inspector [data-tool="' + second + '"] ui-segmented-control.quick ui-segmented-control-item[value="B"]'));
    for (const end = Date.now() + 30000; (await song()).tracks.desk.quick_states?.[second]?.now !== 'B'; await sleep(100)) assert.ok(Date.now() < end, 'B was not taken');
    assert.notEqual((await song()).tracks.desk.quick_states?.[first]?.now, 'B');
    await sleep(700);
    await click('document.querySelector("#session-undo")');
    for (const end = Date.now() + 30000; (await song()).tracks.desk.quick_states?.[second]?.now === 'B'; await sleep(100)) assert.ok(Date.now() < end, 'Undo did not leave B');
    await until('!document.querySelector("#session-undo").disabled', 30000);
    await click('document.querySelector("#session-undo")');
    for (const end = Date.now() + 30000; (await chain('desk')).length !== 4; await sleep(100)) assert.ok(Date.now() < end, 'Undo did not take the second EQ back');
    assert.deepEqual(await chain('desk'), ['filter', 'eq', 'drive', 'chorus']);
  });

  await open(390, 844, true);
  await click(shown('button.track-name[title="Select phone"]'));
  await sleep(900);
  await check('phone: two Colour tools from the sheet', async () => {
    await add('phone', 'colour', 'chorus');
    await add('phone', 'colour', 'drive');
    assert.deepEqual(await chain('phone'), ['chorus', 'drive']);
  });
  const lane = '(() => { const c = [...document.querySelectorAll("canvas.auto-canvas")].find((e) => e.getClientRects().length); if (!c) return false; const r = c.getBoundingClientRect(); return r.width > 100 && r.top < innerHeight && r.bottom > 0; })()';
  await check('phone: Automate shows the lane it opens', async () => {
    await click(label('phone › Chorus › Automation'));
    await until(lane, 5000);
  });
  await check('a window without the Mixer detail: Automate shows the lane too', async () => {
    await open(1000, 800, false);
    await click(shown('button.track-name[title="Select phone"]'));
    await sleep(900);
    await click(label('phone › Saturation › Automation'));
    await until(lane, 5000);
  });
  assert.deepEqual(exceptions, [], 'the page threw');
} finally {
  browser?.kill();
  await sleep(2000);
  await studio?.close();
  await cleanup(tmp).catch(() => {});
}
assert.equal(failures.length, 0, failures.length + ' checks failed');
