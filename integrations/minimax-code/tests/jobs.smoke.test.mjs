// DOM-stub smoke test for the job poller (jobs.js): a range or audition render
// must not trigger the finished-render reload that a full render does.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (typeof specifier === 'string' && specifier.startsWith('/') && specifier.endsWith('.js')) {
      return { url: pathToFileURL(join(here, specifier.slice(1))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const docListeners = [];
const nodes = new Map();
function nodeFor(id) {
  if (!nodes.has(id)) {
    nodes.set(id, {
      id,
      textContent: '',
      hidden: false,
      disabled: false,
      className: '',
      value: '',
      style: {},
      dataset: {},
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      append() {},
      appendChild() {},
    });
  }
  return nodes.get(id);
}

globalThis.document = {
  visibilityState: 'visible',
  getElementById: (id) => nodeFor(id),
  createElement: (tag) => ({
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    className: '',
    textContent: '',
    style: {},
    dataset: {},
    setAttribute() {},
    append() {},
    appendChild() {},
    addEventListener() {},
  }),
  createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  addEventListener(type, fn, capture) { docListeners.push({ type, fn, capture: Boolean(capture) }); },
  removeEventListener() {},
  querySelector: () => null,
};
globalThis.window = { addEventListener() {}, removeEventListener() {} };

const calls = [];
let jobsReply = { jobs: [], changed: [] };
let tagsReply = { tags: [{ tag: 'studio', mtime: 2, seconds: 18 }] };
let tagsHold = null;
let renderReply = { job: { id: 'job-none', kind: 'render_song', songId: 'demo', status: 'running' } };

globalThis.fetch = async (url, init) => {
  const method = (init && init.method) || 'GET';
  const target = String(url);
  calls.push({ method, url: target });
  const path = target.split('?')[0];
  if (method === 'GET' && path === '/api/jobs') return { ok: true, status: 200, json: async () => jobsReply };
  if (method === 'GET' && path === '/api/tags') {
    if (tagsHold) { const hold = tagsHold; tagsHold = null; hold.started(); await hold.release; }
    return { ok: true, status: 200, json: async () => ({ tags: tagsReply.tags }) };
  }
  if (method === 'POST' && path === '/api/render') return { ok: true, status: 200, json: async () => renderReply };
  return { ok: false, status: 404, json: async () => ({ error: { code: 'not_found', message: 'Unknown route ' + path } }) };
};

const { state } = await import(pathToFileURL(join(here, 'state.js')).href);
const { hooks } = await import(pathToFileURL(join(here, 'hooks.js')).href);
const jobs = await import(pathToFileURL(join(here, 'jobs.js')).href);
const edits = await import(pathToFileURL(join(here, 'edits.js')).href);

const loaded = [];
hooks.loadRender = async (tag) => {
  loaded.push(tag);
  state.tag = tag;
  return null;
};

const settle = async () => {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function reset() {
  edits.cancelDrafts('demo');
  edits.cancelDrafts('other');
  state.songId = 'demo';
  state.tag = 'studio';
  state.tags = [];
  state.jobs = [];
  state.rendering = false;
  state.renderingSong = '';
  state.renderAgain = null;
  state.pane = 'inspector';
  calls.length = 0;
  loaded.length = 0;
  tagsHold = null;
}

const tagListRequested = () => calls.some((call) => call.method === 'GET' && call.url.startsWith('/api/tags'));

test('an audition range render that finished does not call the finished-render reload', async () => {
  reset();
  jobsReply = {
    jobs: [{
      id: 'job-range-1',
      kind: 'render_song',
      songId: 'demo',
      status: 'done',
      result: { tag: 'audition', receipt: { tag: 'audition', range: { start_bar: 1, end_bar: 4, trimmed: true } } },
      error: null,
    }],
    changed: ['job-range-1'],
  };
  await jobs.pollJobs();
  await settle();
  assert.equal(taggedLoad('audition'), false, 'the audition range render was not loaded as the main render');
  assert.deepEqual(loaded, [], 'a range render does not call afterRender');
  assert.equal(tagListRequested(), false, 'a range render does not reload the tag list');
  assert.equal(state.jobs.length, 1, 'the finished range job is still recorded in state.jobs');
});

test('a trimmed range receipt under a non-audition tag also skips the reload', async () => {
  reset();
  jobsReply = {
    jobs: [{
      id: 'job-range-2',
      kind: 'render_song',
      songId: 'demo',
      status: 'done',
      result: { tag: 'studio', receipt: { tag: 'studio', range: { start_bar: 0, end_bar: 2, trimmed: true } } },
      error: null,
    }],
    changed: ['job-range-2'],
  };
  await jobs.pollJobs();
  await settle();
  assert.deepEqual(loaded, [], 'a trimmed range receipt does not call afterRender');
  assert.equal(tagListRequested(), false, 'a trimmed range receipt does not reload the tag list');
});

test('a full render still reloads its tags and render', async () => {
  reset();
  jobsReply = {
    jobs: [{
      id: 'job-full-1',
      kind: 'render_song',
      songId: 'demo',
      status: 'done',
      result: { tag: 'studio', receipt: { tag: 'studio', range: { start_bar: null, end_bar: null, trimmed: false } } },
      error: null,
    }],
    changed: ['job-full-1'],
  };
  await jobs.pollJobs();
  await settle();
  assert.equal(tagListRequested(), true, 'a full render reloads the tag list');
  assert.deepEqual(loaded, ['studio'], 'a full render loads the finished render');
});

function taggedLoad(tag) {
  return loaded.includes(tag);
}

// Every Studio page and the command line share one /api/jobs flag per job: the
// first client to poll after a render finishes takes it. The page that started
// a render loads it once whoever took the flag; any other page still acts only
// on the flag, as before.
let pageSeq = 0;
const freshPage = () => import(pathToFileURL(join(here, 'jobs.js')).href + '?page=' + (pageSeq += 1));
const tagRequests = () => calls.filter((call) => call.method === 'GET' && call.url.startsWith('/api/tags')).length;
const renderJob = (id, status, songId = 'demo') => ({
  id,
  kind: 'render_song',
  songId,
  status,
  result: status === 'done' ? { tag: 'studio', receipt: { tag: 'studio', range: null } } : null,
  error: null,
});

async function startOwnRender(page, id) {
  renderReply = { job: renderJob(id, 'running') };
  jobsReply = { jobs: [renderJob(id, 'running')], changed: [] };
  await page.startRender(false);
  await settle();
}

test('a render this page started loads once when another client already took the change flag', async () => {
  reset();
  const page = await freshPage();
  await startOwnRender(page, 'job-own-1');
  jobsReply = { jobs: [renderJob('job-own-1', 'done')], changed: [] };
  await page.pollJobs();
  await settle();
  assert.deepEqual(loaded, ['studio'], 'the finished render was loaded');
  assert.equal(nodeFor('status').textContent, 'Render ready: studio.');
  assert.equal(state.rendering, false);
  await page.pollJobs();
  await settle();
  assert.deepEqual(loaded, ['studio'], 'a later poll does not load it again');
  assert.equal(tagRequests(), 1, 'the tag list was read once');
});

test('a render this page started that finished before its next poll is loaded once', async () => {
  reset();
  const page = await freshPage();
  renderReply = { job: renderJob('job-own-2', 'running') };
  jobsReply = { jobs: [renderJob('job-own-2', 'done')], changed: [] };
  await page.startRender(false);
  await settle();
  await page.pollJobs();
  await settle();
  assert.deepEqual(loaded, ['studio']);
  assert.equal(tagRequests(), 1);
});

test('the change flag and this page finding its own render finished in the same poll load once', async () => {
  reset();
  const page = await freshPage();
  await startOwnRender(page, 'job-both-1');
  jobsReply = { jobs: [renderJob('job-both-1', 'done')], changed: ['job-both-1'] };
  await page.pollJobs();
  jobsReply = { jobs: [renderJob('job-both-1', 'done')], changed: [] };
  await page.pollJobs();
  await settle();
  assert.deepEqual(loaded, ['studio']);
  assert.equal(tagRequests(), 1);
});

test('a render another page started does not reload this page without the change flag', async () => {
  reset();
  const page = await freshPage();
  jobsReply = { jobs: [renderJob('job-theirs-1', 'running')], changed: [] };
  await page.pollJobs();
  jobsReply = { jobs: [renderJob('job-theirs-1', 'done'), renderJob('job-theirs-2', 'done')], changed: [] };
  await page.pollJobs();
  await settle();
  assert.deepEqual(loaded, [], 'a render this page only watched, or never saw, leaves its view alone');
  assert.equal(tagRequests(), 0);
});

test('two renders of this song that finished since the last poll reload the newest render once', async () => {
  reset();
  const page = await freshPage();
  jobsReply = { jobs: [renderJob('job-two-a', 'running'), renderJob('job-two-b', 'running')], changed: [] };
  await page.pollJobs();
  jobsReply = { jobs: [renderJob('job-two-b', 'done'), renderJob('job-two-a', 'done')], changed: ['job-two-a', 'job-two-b'] };
  await page.pollJobs();
  await settle();
  assert.deepEqual(loaded, ['studio']);
  assert.equal(tagRequests(), 1);
});

test('a render this page started for a song it has left does not reload the song it shows now', async () => {
  reset();
  const page = await freshPage();
  await startOwnRender(page, 'job-left-1');
  state.songId = 'other';
  jobsReply = { jobs: [renderJob('job-left-1', 'done')], changed: [] };
  await page.pollJobs();
  await settle();
  assert.deepEqual(loaded, []);
  assert.equal(tagRequests(), 0);
});

test('a finished generate job still acts only on the change flag, so one page starts its render', async () => {
  reset();
  const page = await freshPage();
  const songLoads = [];
  const loadSong = hooks.loadSong;
  hooks.loadSong = async (id) => { songLoads.push(id); };
  try {
    const job = (status) => ({ id: 'job-gen-1', kind: 'generate', songId: 'demo', summary: 'lead', status, result: null, error: null });
    jobsReply = { jobs: [job('running')], changed: [] };
    await page.pollJobs();
    jobsReply = { jobs: [job('done')], changed: [] };
    await page.pollJobs();
    await settle();
    assert.deepEqual(songLoads, []);
    assert.equal(calls.some((call) => call.method === 'POST'), false, 'no render was started');
  } finally {
    hooks.loadSong = loadSong;
  }
});

// A control held in the hand. Loading a finished render repaints the page, so
// this page's own finished render waits for the hold to end and then loads once.
// Typing holds nothing: the repaint goes around the field.
const fireDoc = (type, target) => { for (const entry of [...docListeners]) if (entry.type === type) entry.fn({ type, target }); };
const control = (tagName, extra = {}) => ({ tagName, disabled: false, readOnly: false, ...extra });
const settleEdit = async () => {
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await settle();
};

test('a field being typed in does not hold this page own finished render', async () => {
  for (const [tagName, type] of [['INPUT', 'text'], ['INPUT', 'number'], ['TEXTAREA', 'textarea']]) {
    reset();
    const page = await freshPage();
    await startOwnRender(page, 'job-edit-' + type);
    const field = control(tagName, { type, value: '12' });
    fireDoc('input', field);
    jobsReply = { jobs: [renderJob('job-edit-' + type, 'done')], changed: [] };
    await page.pollJobs();
    await settleEdit();
    assert.deepEqual(loaded, ['studio'], type + ': the render loads while the field holds uncommitted text');
    assert.equal(nodeFor('status').textContent, 'Render ready: studio.', type);
    fireDoc('change', field);
    fireDoc('focusout', field);
    await page.pollJobs();
    await settleEdit();
    assert.deepEqual(loaded, ['studio'], type + ': committing the field does not load it again');
    assert.equal(tagRequests(), 1);
  }
});

test('a held slider defers the render to the end of the drag, and a drag abandoned without a change still releases it', async () => {
  reset();
  const page = await freshPage();
  await startOwnRender(page, 'job-edit-slider');
  const slider = control('INPUT', { type: 'range' });
  fireDoc('input', slider);
  jobsReply = { jobs: [renderJob('job-edit-slider', 'done')], changed: [] };
  await page.pollJobs();
  await settleEdit();
  assert.deepEqual(loaded, [], 'the render waits while the slider is held');
  fireDoc('focusout', slider);
  await settleEdit();
  assert.deepEqual(loaded, ['studio'], 'leaving the control releases the render');
  assert.equal(tagRequests(), 1);
});

test('focus alone does not hold back the finished render', async () => {
  reset();
  const page = await freshPage();
  await startOwnRender(page, 'job-focus-only');
  fireDoc('focusin', control('INPUT'));
  jobsReply = { jobs: [renderJob('job-focus-only', 'done')], changed: [] };
  await page.pollJobs();
  await settleEdit();
  assert.deepEqual(loaded, ['studio'], 'a focused control that was not changed does not wait');
  assert.equal(tagRequests(), 1);
  assert.equal(nodeFor('status').textContent, 'Render ready: studio.');
});

test('a render another page started still follows the flag while a field is being edited', async () => {
  reset();
  const page = await freshPage();
  fireDoc('input', control('INPUT'));
  jobsReply = { jobs: [renderJob('job-theirs-edit', 'done')], changed: ['job-theirs-edit'] };
  await page.pollJobs();
  await settleEdit();
  assert.deepEqual(loaded, ['studio'], 'a flagged render this page did not start reloads as before');
});

test('a held render for a song this page has left does not load the song it shows now', async () => {
  reset();
  const page = await freshPage();
  await startOwnRender(page, 'job-left-edit');
  const field = control('INPUT', { type: 'range' });
  fireDoc('input', field);
  jobsReply = { jobs: [renderJob('job-left-edit', 'done')], changed: [] };
  await page.pollJobs();
  await settleEdit();
  assert.deepEqual(loaded, [], 'the render is still waiting when the page changes song');
  state.songId = 'other';
  fireDoc('change', field);
  await settleEdit();
  assert.deepEqual(loaded, [], 'the waiting render is dropped with the song it belonged to');
  assert.equal(tagRequests(), 0);
});

test('a range drag released on its original value, with no change event, still releases the held render', async () => {
  reset();
  const page = await freshPage();
  await startOwnRender(page, 'job-orig-range');
  const slider = control('INPUT', { type: 'range' });
  fireDoc('input', slider);
  jobsReply = { jobs: [renderJob('job-orig-range', 'done')], changed: [] };
  await page.pollJobs();
  await settleEdit();
  assert.deepEqual(loaded, [], 'the render waits while the slider is held');
  fireDoc('pointerup', slider);
  await settleEdit();
  assert.deepEqual(loaded, ['studio'], 'releasing the pointer ends the drag even when the browser fires no change');
  assert.equal(tagRequests(), 1);
  assert.equal(nodeFor('status').textContent, 'Render ready: studio.');
});

test('a pointer up inside a text field does not end a slider drag, and a pointer up after a change does not reload again', async () => {
  reset();
  const page = await freshPage();
  await startOwnRender(page, 'job-text-pointer');
  const slider = control('INPUT', { type: 'range' });
  fireDoc('input', slider);
  jobsReply = { jobs: [renderJob('job-text-pointer', 'done')], changed: [] };
  await page.pollJobs();
  await settleEdit();
  assert.deepEqual(loaded, [], 'the render waits while the slider is held');
  fireDoc('pointerup', control('INPUT', { type: 'text' }));
  await settleEdit();
  assert.deepEqual(loaded, [], 'a pointer up in a text field leaves the drag open');
  fireDoc('change', slider);
  await settleEdit();
  assert.deepEqual(loaded, ['studio'], 'the render loads once the drag is committed');
  assert.equal(tagRequests(), 1);
  fireDoc('pointerup', control('INPUT', { type: 'range' }));
  await settleEdit();
  assert.deepEqual(loaded, ['studio'], 'a later pointer up does not load the render again');
  assert.equal(tagRequests(), 1);
});

test('a second live edit started while the held render is reloading keeps it waiting until that edit ends', async () => {
  reset();
  const page = await freshPage();
  await startOwnRender(page, 'job-second-edit');
  const first = control('INPUT', { type: 'range' });
  fireDoc('input', first);
  jobsReply = { jobs: [renderJob('job-second-edit', 'done')], changed: [] };
  await page.pollJobs();
  await settleEdit();
  assert.deepEqual(loaded, [], 'the render waits for the first edit');
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });
  let releaseTags;
  const release = new Promise((resolve) => { releaseTags = resolve; });
  tagsHold = { started: startedResolve, release };
  fireDoc('change', first);
  await started;
  const second = control('INPUT', { type: 'range' });
  fireDoc('input', second);
  releaseTags();
  await settleEdit();
  assert.deepEqual(loaded, [], 'the reload waits rather than repainting under the second edit');
  assert.equal(nodeFor('status').textContent, 'Render ready: studio. It loads when this edit is saved.');
  fireDoc('change', second);
  await settleEdit();
  assert.deepEqual(loaded, ['studio'], 'the render loads once after the second edit ends');
  assert.equal(nodeFor('status').textContent, 'Render ready: studio.');
});

// A render this page did not start, such as an agent's, is listed by id with the journal. Following it
// makes it this page's own: it loads once when it finishes, however late the first poll comes.
test('a followed render that finished before the first poll loads once, and following it again does nothing', async () => {
  reset();
  const page = await freshPage();
  jobsReply = { jobs: [renderJob('job-agent-1', 'done')], changed: [] };
  page.followRender('job-agent-1');
  assert.equal(page.renderComing(), true, 'not on screen yet');
  page.followRender('job-agent-1');
  await settleEdit();
  assert.deepEqual(loaded, ['studio']);
  assert.equal(nodeFor('status').textContent, 'Render ready: studio.');
  assert.equal(page.renderComing(), false);
  page.followRender('job-agent-1');
  await settleEdit();
  assert.deepEqual(loaded, ['studio']);
  assert.equal(tagRequests(), 1);
});

test('a render that was finished when the song loaded is not followed', async () => {
  reset();
  const page = await freshPage();
  jobsReply = { jobs: [renderJob('job-agent-old', 'done')], changed: [] };
  page.noteRenders(['job-agent-old']);
  page.followRender('job-agent-old');
  assert.equal(page.renderComing(), false);
  await page.pollJobs();
  await settleEdit();
  assert.deepEqual(loaded, []);
});

test('a followed render waits for a held control like this page\'s own', async () => {
  reset();
  const page = await freshPage();
  const slider = control('INPUT', { type: 'range' });
  fireDoc('input', slider);
  jobsReply = { jobs: [renderJob('job-agent-held', 'done')], changed: [] };
  page.followRender('job-agent-held');
  await settleEdit();
  assert.deepEqual(loaded, [], 'the render waits while the slider is held');
  assert.equal(page.renderComing(), true);
  fireDoc('focusout', slider);
  await settleEdit();
  assert.deepEqual(loaded, ['studio']);
  assert.equal(page.renderComing(), false);
});
