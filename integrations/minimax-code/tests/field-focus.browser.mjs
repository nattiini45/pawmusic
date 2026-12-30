// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/field-focus.browser.mjs
// Typing never delays an agent change. It lands while the field stays the same element with its uncommitted
// text, focus, caret, selection, in-field undo and input-method composition, and the text still saves afterwards.
// Only a press or key physically down delays the repaint, until it is released. Checked through the full reload
// (no render yet) and the in-place refresh (with a render), on the real Studio and real MCP agent with a
// synthetic song.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanup, findPython, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const exe = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && existsSync(p));
assert.ok(exe, 'Set CHROME_PATH to a Chromium browser executable.');

const notes = (pitch, lane = 0) => Array.from({ length: 4 }, (_, i) => ({ beat: i * 4, dur: 1, pitch, vel: 100, ch: lane, track: 0 }));
const synth = (name) => ({ type: 'synth', name, preset: null, params: {} });
const tmp = await tempDir('paw-field-focus-');
const dir = join(tmp, 'song');
let studio;
let mcp;
let browser;
const failures = [];
const exceptions = [];
const check = (ok, message, detail) => { if (process.env.TRACE) console.error('CHECK', ok, message); if (!ok) failures.push(message + (detail ? ' ' + JSON.stringify(detail) : '')); };

try {
  await makeSong({ python: findPython(), root: dir, name: 'Field Focus', bpm: 100, bars: 4, tracks: [
    { id: 'drums', engine: synth('kit'), notes: notes(36, 9) },
    { id: 'keys', engine: synth('pluck'), notes: notes(60) },
  ] });
  studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'field-focus-test', version: '1' } });
  const agent = async (action, args) => {
    const res = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args } });
    assert.equal(res.result.isError, false, res.result.content[0].text);
  };
  await agent('song.returns', { id: 'demo', returns: { room: { chain: 'builtin:room', gain_db: 0 } } });
  browser = spawn(exe, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-background-networking',
    '--disable-extensions', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-pipe', '--user-data-dir=' + join(tmp, 'profile')],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const pending = new Map();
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
  await page('Page.enable');
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const evaluate = async (expression) => {
    const res = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const until = async (expression, ms = 10000) => {
    for (let i = 0; i < Math.ceil(ms / 100); i++) {
      if (await evaluate(expression).catch(() => false)) return true;
      await sleep(100);
    }
    return false;
  };
  const q = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const clickExpr = async (expression) => {
    await until('Boolean(' + expression + ')');
    const point = await evaluate('(() => { const el = ' + expression + '; el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()');
    await evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
    await sleep(100);
  };
  const click = (selector) => clickExpr(q(selector));
  const button = (scope, text) => clickExpr('[...document.querySelectorAll(' + JSON.stringify(scope) + ')].find((b) => b.textContent.trim() === ' + JSON.stringify(text) + ')');
  const CODES = { Tab: 9, Enter: 13, Escape: 27, Backspace: 8 };
  const key = async (name, shift = false) => {
    const base = { key: name, code: name, windowsVirtualKeyCode: CODES[name], nativeVirtualKeyCode: CODES[name], modifiers: shift ? 8 : 0 };
    await page('Input.dispatchKeyEvent', name === 'Enter' ? { type: 'keyDown', text: '\r', ...base } : { type: 'rawKeyDown', ...base });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  };
  const type = (text) => page('Input.insertText', { text });

  await page('Page.navigate', { url: studio.base + '/dashboard' });
  assert.ok(await until('document.querySelector("#song-line")?.textContent.includes("BPM")', 15000), 'the song opens');
  // Every POST the page sends from here on.
  await evaluate('window.sent ??= (() => { const sent = []; const real = window.fetch; window.fetch = (url, options) => { if (options?.method === "POST") sent.push({ url: String(url), body: String(options.body) }); return real(url, options); }; return sent; })(); true');
  // A number field hides its selection from scripts; the page's own selection moves through it instead.
  await evaluate(`window.place = (el, a, b) => { if (typeof el.selectionStart === 'number') return el.setSelectionRange(a, b); const s = getSelection(); s.modify('move', 'backward', 'lineboundary'); for (let i = 0; i < a; i++) s.modify('move', 'forward', 'character'); for (let i = a; i < b; i++) s.modify('extend', 'forward', 'character'); };
    window.caret = (el) => { if (typeof el.selectionStart === 'number') return [el.selectionStart, el.selectionEnd]; const s = getSelection(); const n = s.toString().length; if (n) s.collapseToEnd(); s.modify('extend', 'backward', 'lineboundary'); const end = s.toString().length; window.place(el, end - n, end); return [end - n, end]; }; true`);

  let gain = -1;
  const gainIs = (value) => 'import("/state.js").then(({ state }) => state.song?.song?.tracks?.drums?.gain_db === ' + value + ')';
  const agentChange = async () => {
    gain -= 0.5;
    await agent('track.update', { id: 'demo', track: 'drums', gain_db: gain });
    return gain;
  };
  const read = (selector) => evaluate('(() => { const el = ' + q(selector) + '; if (!el) return null; const focused = document.activeElement === el; return { focused, value: el.value, caret: focused ? window.caret(el) : null }; })()');
  const applies = async (value) => {
    const ok = await until(gainIs(value), 6000);
    await sleep(700);
    return ok;
  };

  const arrangement = async () => {
    if (await evaluate('document.querySelector("#workspace").hidden')) await button('#mixer-view .seg', 'Arrangement');
  };
  const FIELDS = [
    { name: 'routing send level', selector: '#mixer-view input.routing-cell[aria-label="keys send to room in decibels"]', text: '-2.5', add: '1',
      open: async () => { await click('#view-mixer'); await button('#mixer-view .seg', 'Routing'); } },
    { name: 'master pre-roll', selector: '#master-range-preroll', text: '2.5', add: '1', open: async () => { await arrangement(); await click('#tab-master'); } },
    { name: 'export path', selector: '#pane-engine input[aria-label="Export path"]', text: 'mix.dawproject', add: 'q', open: () => click('#tab-engine') },
    { name: 'generator prompt', selector: '#gen-prompt', text: 'warm bass', add: 'q', lines: true, open: () => click('#tab-generate') },
  ];

  // A reload that drops an unsaved section draft must not put the dropped name back into the field.
  await click('details.auto-sections > summary');
  await button('details.auto-sections button', 'Add section');
  await button('details.auto-sections button', 'Save sections');
  await sleep(1500);
  const sectionName = '.auto-section-row input[type="text"]';
  const songNow = async () => (await (await studio.fetch(studio.base + '/api/song?id=demo&fresh=1')).json()).song;
  const mark = () => evaluate('window.held = document.activeElement, true');
  const same = () => evaluate('window.held === document.activeElement && window.held.isConnected');
  await click(sectionName);
  await type('q');
  const typedName = (await read(sectionName)).value;
  await mark();
  const renamed = await agentChange();
  check(await applies(renamed), 'section name: the change lands while typing');
  let shown = await read(sectionName);
  check((await same()) && shown.value === typedName, 'section name: the same field keeps the typed name through the reload', { typedName, shown });
  // The agent adds a section under the typing: the list shows it and the typed name is still the draft.
  const sectionRows = () => evaluate('document.querySelectorAll(".auto-section-row").length');
  const added = (await songNow()).sections.map((section) => ({ ...section, end_bar: 3 })).concat({ id: 'agent-outro', name: 'Outro', start_bar: 3, end_bar: 3.5, color: '#888888' });
  await mcp.request('tools/call', { name: 'studio_sections', arguments: { songId: 'demo', sections: added } });
  check(await until('document.querySelectorAll(".auto-section-row").length === 2', 8000), 'section name: a section the agent adds appears while typing', { rows: await sectionRows() });
  shown = await read(sectionName);
  check((await same()) && shown.value === typedName, 'section name: and the typed name stays', { typedName, shown });
  await button('details.auto-sections button', 'Add section');
  check(await until('document.querySelectorAll(".auto-section-row").length === 3', 4000), 'section name: the list the reload kept still takes a new section', { rows: await sectionRows() });
  await button('details.auto-sections button', 'Save sections');
  await sleep(1500);
  const sectionsSaved = (await songNow()).sections.map((section) => section.name);
  check(sectionsSaved.includes(typedName) && sectionsSaved.includes('Outro'), 'section name: the typed name saves afterwards, beside the agent section', { sectionsSaved, typedName });
  check((await songNow()).sections[0].end_bar === 3, 'section name: and the bar the agent changed stays changed');

  // A press straight from a changed field onto a button: the waiting change lands after the press, not under
  // it, so the button is not replaced before its click and the action reads what was typed. The press is held
  // long enough for an early refresh to have landed.
  const holdClick = async (expression, ms) => {
    await until('Boolean(' + expression + ')');
    const point = await evaluate('(() => { const el = ' + expression + '; el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()');
    await evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');
    for (const event of ['mouseMoved', 'mousePressed']) await page('Input.dispatchMouseEvent', { type: event, x: point.x, y: point.y, button: event === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
    await sleep(ms);
    await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    await sleep(700);
  };
  const byText = (scope, text) => '[...document.querySelectorAll(' + JSON.stringify(scope) + ')].find((b) => b.textContent.trim() === ' + JSON.stringify(text) + ')';
  const exportPath = '#pane-engine input[aria-label="Export path"]';
  const busField = '#mixer-view input.return-name';
  let buses = 0;
  const openExport = async () => {
    await arrangement();
    await click('#tab-engine');
    return exportPath;
  };
  const openBus = async () => {
    await click('#view-mixer');
    await button('#mixer-view .seg', 'Routing');
    return busField;
  };
  const exported = () => evaluate('window.sent.filter((post) => post.url.includes("/api/export")).map((post) => JSON.parse(post.body).output)');
  const PRESSES = [
    { name: 'Export DAW project', open: openExport, text: () => 'press.dawproject', target: byText('#pane-engine button', 'Export DAW project'),
      done: async (typed) => (await exported()).join() === typed },
    { name: 'Add return', open: openBus, text: () => 'press' + (++buses), target: byText('#mixer-view .return-add button', 'Add return'),
      done: async (typed) => Object.keys((await songNow()).returns).includes(typed) },
    { name: 'Mute', open: openExport, text: () => 'mute.dawproject', target: q('[aria-label="Mute keys"]'),
      done: async () => (await songNow()).tracks.keys.mute === true },
  ];
  const presses = async (mode, cases = PRESSES, change = agentChange, changed = gainIs) => {
    for (const press of cases) {
      const label = mode + ', press on ' + press.name;
      await agent('track.update', { id: 'demo', track: 'keys', mute: false });
      await sleep(4000);
      const field = await press.open();
      await click(field);
      await evaluate(q(field) + '.select()');
      const typed = press.text();
      await type(typed);
      await mark();
      const target = await change();
      check(await lands(target, changed), label + ': the change lands while typing');
      const shownText = await read(field);
      check((await same()) && shownText.value === typed, label + ': the same field keeps the text', { typed, shownText });
      await evaluate('window.sent.length = 0');
      await holdClick(press.target, press.hold ?? 1500);
      check(await press.done(typed), label + ': the click lands', { typed, status: await evaluate('document.querySelector("#status").textContent') });
      await sleep(1500);
      if (press.after) check(await press.after(), label + ': still so once the change has landed', { status: await evaluate('document.querySelector("#status").textContent') });
    }
  };

  // Export and Add return read their text and choice only when pressed: leaving the text for the choice
  // beside it lands the waiting change, and both are still there for the press.
  const choice = (selector) => evaluate(q(selector) + '.value');
  const SIDES = [
    { name: 'format then Export DAW project', open: openExport, choice: '#pane-engine select[aria-label="Project format"]', pick: () => 'mmp', back: true,
      text: () => 'side.mmp', target: byText('#pane-engine button', 'Export DAW project'),
      done: async (typed) => {
        // This relative name is refused about a second after the press. Wait for the red line, which moves the
        // page down, so that it cannot arrive under the next click.
        await until('!document.querySelector("#alert").hidden', 5000);
        return (await evaluate('window.sent.filter((post) => post.url.includes("/api/export")).map((post) => JSON.parse(post.body))')).map((body) => body.format + ' ' + body.output).join() === 'mmp ' + typed;
      } },
    { name: 'chain then Add return', open: openBus, choice: '#mixer-view select[aria-label="New return chain"]', back: false,
      pick: () => evaluate(q('#mixer-view select[aria-label="New return chain"]') + '.options[1].value'),
      text: () => 'side' + (++buses), target: byText('#mixer-view .return-add button', 'Add return'),
      done: async (typed, picked) => (await songNow()).returns[typed]?.chain === picked },
  ];
  const sides = async (mode, change = agentChange, changed = gainIs) => {
    for (const side of SIDES) {
      const label = mode + ', ' + side.name;
      const field = await side.open();
      const picked = await side.pick();
      await evaluate(q(side.choice) + '.value = ' + JSON.stringify(picked));
      await click(field);
      await evaluate(q(field) + '.select()');
      const typed = side.text();
      await type(typed);
      const target = await change();
      check(await lands(target, changed), label + ': the change lands while typing');
      await evaluate('window.sent.length = 0');
      await key('Tab', side.back);
      await sleep(1500);
      const shown = { text: (await read(field))?.value, choice: await choice(side.choice) };
      check(shown.text === typed && shown.choice === picked, label + ': the text and the choice stay', { typed, picked, shown });
      await holdClick(side.target, 100);
      check(await side.done(typed, picked), label + ': the action reads them', { typed, picked });
    }
  };

  // Tab from a changed field to the button, then Enter or Space: the action is not lost to the repaint the
  // Tab releases, whether the key comes at once, is held across it, or comes after it.
  const stroke = (name, type) => {
    const space = name === 'Space';
    const base = { key: space ? ' ' : name, code: name, windowsVirtualKeyCode: space ? 32 : 13, nativeVirtualKeyCode: space ? 32 : 13 };
    return page('Input.dispatchKeyEvent', type === 'down' ? { type: 'keyDown', text: space ? ' ' : '\r', ...base } : { type: 'keyUp', ...base });
  };
  const focused = () => evaluate('(() => { const el = document.activeElement; return el === document.body ? "" : el.getAttribute("aria-label") || el.textContent.trim().slice(0, 40); })()');
  const typeThenWait = async (press, change, changed, label) => {
    const field = await press.open();
    await click(field);
    await evaluate(q(field) + '.select()');
    const typed = press.text();
    await type(typed);
    const target = await change();
    check(await lands(target, changed), label + ': the change lands while typing');
    await evaluate('window.sent.length = 0');
    return { typed, target };
  };
  const lands = async (target, changed) => {
    const ok = await until(changed(target), 8000);
    await sleep(1500);
    return ok;
  };
  const KEYED = [{ ...PRESSES[0], button: 'Export DAW project', tabs: 1 }, { ...PRESSES[1], button: 'Add return', tabs: 2 }];
  const WAYS = [['Enter', 'at once'], ['Enter', 'after it landed'], ['Enter', 'after a pause between the Tabs'],
    ['Enter', '80 ms later'], ['Enter', '200 ms later'], ['Enter', '400 ms later'],
    ['Space', 'at once'], ['Space', 'held across it'], ['Space', 'after it landed']];
  // `rebuilds`: the change replaces the controls, so a mouse click's focus is gone with them.
  const keys = async (mode, change = agentChange, changed = gainIs, rebuilds = false) => {
    for (const press of KEYED) {
      for (const [name, when] of WAYS) {
        if (when === 'after a pause between the Tabs' && press.tabs < 2) continue;
        const label = mode + ', Tab to ' + press.button + ', ' + name + ' ' + when;
        const { typed, target } = await typeThenWait(press, change, changed, label);
        await key('Tab');
        if (when === 'after a pause between the Tabs') check(await lands(target, changed), label + ': the change lands after one Tab');
        for (let i = 1; i < press.tabs; i++) await key('Tab');
        if (when === 'after it landed') check(await lands(target, changed), label + ': the change lands after Tab');
        if (when === 'after it landed' || when === 'after a pause between the Tabs') check((await focused()) === press.button, label + ': focus is on the button', { focused: await focused() });
        if (when.endsWith('ms later')) await sleep(parseInt(when, 10));
        await stroke(name, 'down');
        if (when === 'held across it') await sleep(2500);
        await stroke(name, 'up');
        await sleep(700);
        check(await press.done(typed), label + ': the action happens', { typed, focused: await focused() });
        check(await lands(target, changed), label + ': the change applies');
      }
    }
    // A musician who has moved on is not pulled back.
    let label = mode + ', Tab twice';
    let { target } = await typeThenWait(PRESSES[0], change, changed, label);
    await key('Tab');
    await key('Tab');
    const next = await focused();
    check(next && next !== 'Export DAW project', label + ': focus is past Export DAW project', { next });
    check(await lands(target, changed), label + ': the change lands');
    check((await focused()) === next, label + ': focus stays on the control the second Tab reached', { next, focused: await focused() });
    label = mode + ', Tab then a click elsewhere';
    ({ target } = await typeThenWait(PRESSES[0], change, changed, label));
    await key('Tab');
    await click('#position');
    check(await lands(target, changed), label + ': the change lands');
    check((await focused()) === '', label + ': focus is not put back on the button', { focused: await focused() });
    if (!rebuilds) return;
    // A mouse click leaves no keyboard focus to restore: Space goes on playing and pausing after a repaint.
    label = mode + ', a mouse click on Mute';
    await arrangement();
    await click('[aria-label="Mute keys"]');
    target = await change();
    check(await lands(target, changed), label + ': the change lands');
    check((await focused()) === '', label + ': focus is not restored for a mouse click', { focused: await focused() });
    await agent('track.update', { id: 'demo', track: 'keys', mute: false });
    await sleep(4000);
  };

  // A press or Space already down when the change arrives: the repaint waits for the release, so the click or
  // the key still lands, and the change shows afterwards.
  const pressedThrough = async (mode, change = agentChange, changed = gainIs) => {
    for (const press of PRESSES) {
      const label = mode + ', ' + press.name + ' held while the change arrives';
      await agent('track.update', { id: 'demo', track: 'keys', mute: false });
      await sleep(4000);
      const field = await press.open();
      await click(field);
      await evaluate(q(field) + '.select()');
      const typed = press.text();
      await type(typed);
      await evaluate('window.sent.length = 0');
      const point = await evaluate('(() => { const el = ' + press.target + '; el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()');
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none' });
      await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      await evaluate('window.pressed = ' + press.target + ', true');
      const target = await change();
      check(await until(changed(target), 6000), label + ': the change is read under the press');
      await sleep(700);
      check(await evaluate('window.pressed.isConnected'), label + ': the pressed control stays until release');
      await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
      await sleep(1500);
      check(await press.done(typed), label + ': the click lands', { typed });
    }
    const label = mode + ', Space held on Export DAW project while the change arrives';
    const { typed, target } = await (async () => {
      const field = await openExport();
      await click(field);
      await evaluate(q(field) + '.select()');
      await type('space.dawproject');
      await key('Tab');
      await evaluate('window.sent.length = 0');
      await stroke('Space', 'down');
      return { typed: 'space.dawproject', target: await change() };
    })();
    check(await until(changed(target), 6000), label + ': the change is read under the key');
    await sleep(700);
    await stroke('Space', 'up');
    await sleep(1500);
    check((await exported()).join() === typed, label + ': the action happens', { exported: await exported() });
  };

  // In-field selection and undo survive the change, and so does typing that goes on through several changes,
  // with the caret moved back into the middle, and an input-method composition in progress.
  const undo = async () => {
    for (const type of ['rawKeyDown', 'keyUp']) await page('Input.dispatchKeyEvent', { type, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2, commands: type === 'rawKeyDown' ? ['Undo'] : [] });
  };
  const typingThrough = async (mode, change = agentChange, changed = gainIs) => {
    let field = await openExport();
    await click(field);
    await evaluate(q(field) + '.select()');
    await type('a');
    await key('Backspace');
    await mark();
    let expected = '';
    const targets = [];
    const text = 'take-one_final.mix.dawproject';
    for (let i = 0; i < text.length; i++) {
      await type(text[i]);
      expected += text[i];
      if (i % 6 === 2) targets.push(await change());
      if (i === 12) {
        await evaluate('window.place(document.activeElement, 4, 4)');
        for (const extra of ['X', 'Y']) await type(extra);
        expected = expected.slice(0, 4) + 'XY' + expected.slice(4);
        await evaluate('window.place(document.activeElement, ' + expected.length + ', ' + expected.length + ')');
      }
      await sleep(450);
    }
    check(await lands(targets.at(-1), changed), mode + ', typing through ' + targets.length + ' changes: they all land');
    let shown = await read(field);
    check((await same()) && shown.value === expected && String(shown.caret) === expected.length + ',' + expected.length, mode + ', typing through changes: no character is lost or moved', { expected, shown });
    await evaluate('window.sent.length = 0');
    await clickExpr(byText('#pane-engine button', 'Export DAW project'));
    await sleep(1000);
    check((await exported()).join() === expected, mode + ', typing through changes: Export reads all of it', { exported: await exported(), expected });

    field = await openExport();
    await click(field);
    await evaluate(q(field) + '.select()');
    await type('kept');
    await evaluate('window.place(document.activeElement, 1, 3)');
    await mark();
    let target = await change();
    check(await lands(target, changed), mode + ', selection: the change lands');
    shown = await read(field);
    check((await same()) && shown.value === 'kept' && String(shown.caret) === '1,3', mode + ', selection: it stays', { shown });
    await undo();
    check((await read(field)).value !== 'kept', mode + ', in-field undo still works after the change', { shown: await read(field) });

    await click('#tab-generate');
    field = '#gen-prompt';
    await click(field);
    await evaluate(q(field) + '.select()');
    await key('Backspace');
    await evaluate('window.countComposed ??= () => { window.composed += 1; }; window.composed = 0; document.addEventListener("compositionend", window.countComposed, true); true');
    await page('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
    await mark();
    target = await change();
    check(await lands(target, changed), mode + ', composition: the change lands');
    check((await same()) && await evaluate('window.composed') === 0, mode + ', composition: it goes on in the same field', { composed: await evaluate('window.composed') });
    await page('Input.imeSetComposition', { text: 'にほん', selectionStart: 3, selectionEnd: 3 });
    await type('日本');
    shown = await read(field);
    check(shown.value === '日本' && await evaluate('window.composed') === 1, mode + ', composition: it completes once', { shown, composed: await evaluate('window.composed') });
    // The repainted pane still works with the field it kept: the role choice hides and shows its fields.
    const nameHidden = (role) => evaluate('(() => { const select = document.querySelector("#gen-role"); select.value = ' + JSON.stringify(role) + '; select.dispatchEvent(new Event("change", { bubbles: true })); return document.querySelector("#gen-name").closest("label").hidden; })()');
    check(await nameHidden('repaint') === true && await nameHidden('generate') === false, mode + ', the generator still follows its role choice');
  };

  // The agent changes the very value being typed, or removes the thing the field belongs to.
  const sendCell = (track, bus) => '#mixer-view input.routing-cell[aria-label="' + track + ' send to ' + bus + ' in decibels"]';
  const routing = async () => {
    await click('#view-mixer');
    await button('#mixer-view .seg', 'Routing');
  };
  const sendPosts = () => evaluate('window.sent.filter((post) => post.url.includes("/api/track/sends")).map((post) => JSON.parse(post.body))');
  const agentSend = async (level) => {
    await agent('track.sends', { id: 'demo', track: 'keys', sends: { room: level } });
    check(await until('import("/state.js").then(({ state }) => state.song?.song?.tracks?.keys?.sends?.room === ' + level + ')', 6000), 'the agent send of ' + level + ' is read');
    await sleep(700);
  };
  let spares = 0;
  const conflicts = async (mode) => {
    const spare = 'spare' + (++spares);
    await routing();
    const cell = sendCell('keys', 'room');
    for (const [release, mine, theirs] of [['Tab', '-4', -9], ['Enter', '-5', -10], ['Escape', '-7', -11]]) {
      const label = mode + ', the agent changes the send being typed, then ' + release;
      await click(cell);
      await evaluate(q(cell) + '.select()');
      await type(mine);
      await mark();
      await evaluate('window.sent.length = 0');
      await agentSend(theirs);
      check((await same()) && (await read(cell)).value === mine && !(await sendPosts()).length, label + ': my text stays and nothing is saved', { shown: await read(cell), posts: await sendPosts() });
      await key(release);
      await sleep(1500);
      const kept = release === 'Escape' ? theirs : Number(mine);
      check((await songNow()).tracks.keys.sends.room === kept, label + ': the send is ' + kept, { sends: (await songNow()).tracks.keys.sends });
      if (release === 'Escape') {
        check((await read(cell)).value === String(theirs), label + ': the field shows the agent value', { shown: await read(cell) });
        await key('Tab');
        await sleep(1000);
        check((await songNow()).tracks.keys.sends.room === theirs, label + ': leaving saves nothing of mine');
      }
    }
    const sends = async () => Object.fromEntries(Object.entries((await songNow()).tracks).map(([id, track]) => [id, track.sends || {}]));
    for (const gone of ['return bus', 'track']) {
      const label = mode + ', the agent removes the ' + gone + ' being typed for';
      if (gone === 'track') await agent('track.add', { id: 'demo', track: spare, synth: 'pluck' });
      else await agent('song.returns', { id: 'demo', returns: { temp: { chain: 'builtin:room', gain_db: 0 } } });
      const selector = gone === 'track' ? sendCell(spare, 'room') : sendCell('keys', 'temp');
      await routing();
      assert.ok(await until('Boolean(' + q(selector) + ')', 8000), label + ': the field is shown');
      await sleep(1000);
      await click(selector);
      await type('-3');
      const before = await sends();
      delete before[spare];
      await evaluate('window.sent.length = 0');
      if (gone === 'track') await agent('track.remove', { id: 'demo', track: spare });
      else await agent('song.returns', { id: 'demo', returns: { temp: null } });
      check(await until('!' + q(selector), 8000), label + ': the field goes');
      check(await until('/not saved/.test(document.querySelector("#status").textContent)', 4000), label + ': the status says the text was not saved', { status: await evaluate('document.querySelector("#status").textContent') });
      await sleep(1500);
      check(!(await sendPosts()).length, label + ': it is saved nowhere', { posts: await sendPosts() });
      check(JSON.stringify(await sends()) === JSON.stringify(before), label + ": no send changed", { after: await sends(), before });
    }
  };

  const playing = () => evaluate('import("/state.js").then(({ state }) => state.playing)');
  // Live keeps playing and plays the agent's level while the field is being typed in.
  const heard = async () => {
    await arrangement();
    await click('#mode-live');
    await click('#play');
    check(await until('import("/state.js").then(({ state }) => state.playing)', 8000), 'Live plays');
    const field = await openExport();
    await click(field);
    await type('heard');
    await mark();
    const target = await agentChange();
    const level = 'import("/live.js").then(({ live }) => { const voice = live.voices.find((v) => v.id === "drums"); return voice ? [voice.left.gain.value, live.levels("drums", false, 0)[0], Math.pow(10, ' + target + ' / 20)] : null; })';
    check(await lands(target, gainIs), 'Live, typing: the change lands');
    const [playingAt, wanted] = await evaluate(level);
    check(Math.abs(playingAt - wanted) < 0.01, 'Live, typing: the playing voice has the agent level', { playingAt, wanted });
    check(await playing() && (await same()) && (await read(field)).value.includes('heard'), 'Live, typing: it keeps playing and the field keeps the text');
    await click('#stop');
  };

  for (const mode of ['full reload', 'in-place refresh']) {
    if (mode === 'in-place refresh') {
      await arrangement();
      await click('#tab-engine');
      await button('#pane-engine button', 'Render preview');
      assert.ok(await until('import("/state.js").then(({ state }) => Boolean(state.render && state.raw && state.tag))', 60000), 'the render loads');
      await sleep(1500);
    }
    for (const field of FIELDS) {
      const label = mode + ', ' + field.name;
      await field.open();
      assert.ok(await until('Boolean(' + q(field.selector) + ')'), label + ': the field is shown');
      // Commit a value and leave, so what the field shows when it is focused again is its saved value.
      const commit = async () => {
        await click(field.selector);
        await evaluate(q(field.selector) + '.select()');
        await type(field.text);
        await key('Tab');
        await sleep(900);
      };
      await commit();
      await click(field.selector);
      await evaluate('window.place(document.activeElement, 2, 2)');
      const before = await read(field.selector);
      assert.equal(before.value, field.text, label + ': the committed value shows');

      let target = await agentChange();
      check(await applies(target), label + ': an unchanged focused field does not hold the change');
      let after = await read(field.selector);
      check(after?.focused && after.value === before.value && String(after.caret) === String(before.caret), label + ': an unchanged field keeps focus, text and caret', { before, after });

      await click(field.selector);
      await evaluate('window.place(document.activeElement, 2, 2)');
      await type(field.add);
      await key('Backspace');
      target = await agentChange();
      check(await applies(target), label + ': a change put back does not hold');
      after = await read(field.selector);
      check(after?.focused && after.value === field.text && String(after.caret) === '2,2', label + ': a put back field keeps focus, text and caret', { after });

      for (const release of ['Enter', 'Escape', 'Tab']) {
        await commit();
        await click(field.selector);
        await evaluate('window.place(document.activeElement, 2, 2)');
        await type(field.add);
        const typed = (await read(field.selector)).value;
        await mark();
        target = await agentChange();
        check(await applies(target), label + ': the change lands while typing (' + release + ')');
        check((await same()) && (await read(field.selector)).value === typed, label + ': the same field keeps the uncommitted text (' + release + ')');
        await key(release);
        await sleep(900);
        after = await read(field.selector);
        if (release === 'Tab') continue;
        // The agent changed another value, so Escape keeps what was typed.
        const kept = release === 'Enter' && field.lines ? typed.slice(0, 3) + '\n' + typed.slice(3) : typed;
        check(after?.focused && after.value === kept, label + ': ' + release + ' keeps focus and the text', { typed, after });
      }
    }
    await presses(mode);
    await sides(mode);
    await pressedThrough(mode);
    await typingThrough(mode);
    if (mode === 'in-place refresh') {
      await keys(mode);
      await heard();
    }
    await conflicts(mode);
  }
  // A change that reloads the song stops playback; a Play clicked straight from the field still plays. Play
  // is not rebuilt by a repaint, so its press is a quick one: the reload comes after the click.
  // The loop is what changes here: a return's level applies in place now, so it would not reload.
  let end = 3;
  const reloadChange = async () => {
    end = end === 2 ? 3 : 2;
    await agent('song.loop', { id: 'demo', loop: { end_bar: end } });
    return end;
  };
  const reloaded = (value) => 'import("/state.js").then(({ state }) => state.song?.song?.loop?.end_bar === ' + value + ' && Boolean(state.render))';
  const PLAY = { name: 'Play', hold: 0, open: openExport, text: () => 'play.dawproject', target: q('#play'), done: async () => true, after: playing };
  await presses('full reload of a rendered song', [...PRESSES, PLAY], reloadChange, reloaded);
  await sides('full reload of a rendered song', reloadChange, reloaded);
  await keys('full reload of a rendered song', reloadChange, reloaded, true);
  await pressedThrough('full reload of a rendered song', reloadChange, reloaded);
  await typingThrough('full reload of a rendered song', reloadChange, reloaded);
  await click('#stop');
  // A finished render repaints the page too: the focused field stays where it was.
  await arrangement();
  await click('#tab-generate');
  await click('#gen-prompt');
  await evaluate('window.place(document.activeElement, 2, 2)');
  const beforeRender = await read('#gen-prompt');
  await evaluate('document.querySelector("#status").textContent = ""');
  await evaluate('import("/jobs.js").then((jobs) => jobs.startRender(false))');
  check(await until('document.querySelector("#status").textContent === "Render ready: studio."', 60000), 'the render loads under a focused field');
  await sleep(700);
  const afterRender = await read('#gen-prompt');
  check(afterRender?.focused && afterRender.value === beforeRender.value && String(afterRender.caret) === '2,2', 'a finished render keeps focus, text and caret', { beforeRender, afterRender });
  // Text not committed yet does not hold this page's own render back either.
  await page('Input.insertText', { text: 'warm ' });
  const beforeTyped = await read('#gen-prompt');
  await evaluate('window.typedField = document.activeElement; document.querySelector("#status").textContent = ""');
  await evaluate('import("/jobs.js").then((jobs) => jobs.startRender(false))');
  check(await until('document.querySelector("#status").textContent === "Render ready: studio."', 60000), 'the render loads under a field being typed in');
  await sleep(700);
  const afterTyped = await read('#gen-prompt');
  check(await evaluate('window.typedField === document.querySelector("#gen-prompt")') && afterTyped?.focused && afterTyped.value === beforeTyped.value && String(afterTyped.caret) === String(beforeTyped.caret), 'the same field keeps the typed text, focus and caret', { beforeTyped, afterTyped });
  check(!exceptions.length, 'no page exceptions', exceptions.slice(0, 3));
} finally {
  browser?.kill();
  try { await mcp?.close?.(); } catch {}
  try { await studio?.close(); } catch {}
  try { await cleanup(tmp); } catch {}
}
assert.deepEqual(failures, [], 'an agent change and a focused text or number field');
console.log('field-focus browser: agent changes land while typing; the field, its text, caret and undo are kept');
