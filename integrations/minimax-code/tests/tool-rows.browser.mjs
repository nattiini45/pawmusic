// Run explicitly with Node 22+ and Chrome or Edge:
//   node integrations/minimax-code/tests/tool-rows.browser.mjs
// Every built tool in the Inspector with the shelf open, at laptop widths, first view and All controls: no name runs
// into its value, nothing is cut off and nothing reaches past the column.
import assert from 'node:assert/strict';
import { post } from './_harness.mjs';
import { sleep, studioPage } from './_studio-page.mjs';

const note = (beat, pitch, ch = 0) => ({ beat, dur: 1, pitch, vel: 100, ch, track: 0 });
const page = await studioPage({ name: 'rows', bars: 2, size: [1280, 720], tracks: [
  { id: 'Vocal', engine: { type: 'synth', name: 'saw_lead', preset: null, params: {} }, notes: [note(0, 69)] },
  { id: 'Key', engine: { type: 'synth', name: 'kit', preset: null, params: {} }, notes: [note(0, 36, 9)] },
] });
const info = async () => (await page.get('/api/tools?id=demo')).data;
const api = async (ops) => {
  const res = await post(page.studio.base, '/api/tools/edit', { id: 'demo', target: 'track:Vocal', ops, base: (await info()).channels['track:Vocal'].base });
  assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 300));
};
// Every line of text in the column, clipped to what its own boxes let through, against every other.
const MEASURE = `(() => {
  const root = document.querySelector('#pane-inspector');
  const items = [];
  const shown = (el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden' && !el.closest('[hidden]') && ![...ancestors(el)].some((a) => getComputedStyle(a).opacity === '0');
  function* ancestors(el) { for (let n = el; n && n !== document.body; n = n.parentElement) yield n; }
  const clip = (el, r) => { let { left, right, top, bottom } = r; for (const a of ancestors(el)) { const s = getComputedStyle(a); if (s.overflowX !== 'visible') { const b = a.getBoundingClientRect(); left = Math.max(left, b.left); right = Math.min(right, b.right); } if (s.overflowY !== 'visible' && a !== root && !a.classList.contains('panel')) { const b = a.getBoundingClientRect(); top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom); } } return right - left > 0.5 && bottom - top > 0.5 ? { left, right, top, bottom } : null; };
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const el = n.parentElement;
    if (!n.textContent.trim() || !shown(el) || el.closest('option, .sr-only, .visually-hidden')) continue;
    const det = el.closest('details:not([open])'); if (det && !el.closest('summary')) continue;
    const range = document.createRange(); range.selectNodeContents(n);
    for (const r of range.getClientRects()) { const c = clip(el, r); if (c) items.push({ el, text: n.textContent.trim(), ...c }); }
  }
  for (const el of root.querySelectorAll('input:not([type=hidden]):not([type=range]):not([type=checkbox])')) if (shown(el) && el.value) { const c = clip(el, el.getBoundingClientRect()); if (c) items.push({ el, text: '[' + el.value + ']', ...c }); }
  const where = (el) => (el.closest('[data-tool]') ? '' : 'outside tool: ') + (el.closest('[data-control]')?.dataset.control || el.closest('[class]')?.className || el.tagName);
  const out = [];
  for (let i = 0; i < items.length; i += 1) for (let j = i + 1; j < items.length; j += 1) {
    const a = items[i], b = items[j];
    if (a.el === b.el || Boolean(a.el.closest('.ch-foot')) !== Boolean(b.el.closest('.ch-foot'))) continue;
    const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    if (w > 1 && h > 3) out.push('OVERLAP ' + Math.round(w) + 'px "' + a.text + '" x "' + b.text + '" (' + where(a.el) + ')');
  }
  for (const el of root.querySelectorAll('*')) {
    if (!el.firstChild || el.firstChild.nodeType !== 3 || !el.textContent.trim() || !shown(el)) continue;
    const s = getComputedStyle(el);
    if (s.overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1) out.push('CUT ' + (el.scrollWidth - el.clientWidth) + 'px "' + el.textContent.trim() + '" (' + where(el) + ')');
  }
  const edge = root.getBoundingClientRect().right;
  for (const item of items) if (item.right > edge + 0.5) out.push('PAST "' + item.text + '"');
  return [...new Set(out)];
})()`;
const failures = [];
try {
  const kinds = (await info()).tools.filter((tool) => tool.status !== 'stub');
  assert.ok(kinds.length, 'no built tools');
  await page.render();
  await page.open();
  await page.run('import("/hooks.js").then(({ hooks }) => hooks.selectTrack("Vocal"))');
  for (const [width, height] of [[1280, 720], [1440, 900]]) {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    for (const tool of kinds) {
      const old = (await page.get('/api/song?id=demo&fresh=1')).data.song.tracks.Vocal.fx || [];
      if (old.length) await api(old.map((stage) => ({ op: 'remove', tool: stage.id })));
      await page.until('document.querySelector("#pane-inspector [data-tool=probe]") === null');
      await api([{ op: 'add', tool: tool.kind, id: 'probe', ...(tool.kind === 'paw:room' ? { key: { track: 'Key' } } : {}) }]);
      for (const group of tool.groups || []) await api([{ op: 'set', tool: 'probe', params: { [group.name]: [{ id: 'i1' }] } }]).catch(() => {});
      await page.until('document.querySelector("#pane-inspector [data-tool=probe]") !== null');
      for (const all of [false, true]) {
        await page.run('(() => { const b = document.querySelector(\'#pane-inspector [aria-label="Vocal › All controls"]\'); if ((b.getAttribute("aria-pressed") === "true") !== ' + all + ') b.click(); })()');
        await sleep(400);
        for (const line of await page.run(MEASURE)) failures.push(width + ' px, ' + tool.kind + (all ? ', All controls' : '') + ': ' + line);
      }
    }
    console.log(width + ' px: ' + kinds.length + ' tools looked at, ' + failures.length + ' faults so far');
  }
  assert.deepEqual(page.errors, []);
} finally {
  await page.close();
}
assert.deepEqual(failures, [], 'a tool row collides, is cut off or reaches past the Inspector');
console.log('tool-rows browser check passed');
