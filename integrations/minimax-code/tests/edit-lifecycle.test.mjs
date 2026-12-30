// Unit tests for the shared edit-save lifecycle and optimistic song overlays.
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

const nodes = new Map();
function nodeFor(id) {
  if (!nodes.has(id)) nodes.set(id, { id, textContent: '', hidden: false, style: {}, dataset: {}, setAttribute() {}, removeAttribute() {}, addEventListener() {}, append() {}, appendChild() {} });
  return nodes.get(id);
}
const docListeners = [];
globalThis.document = {
  getElementById: (id) => nodeFor(id),
  createElement: () => ({ tagName: 'DIV', nodeType: 1, style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, append() {}, appendChild() {} }),
  createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  addEventListener(type, fn) { docListeners.push({ type, fn }); },
  removeEventListener() {},
  querySelector: () => null,
};
const fireDoc = (type, target, extra = {}) => { for (const entry of [...docListeners]) if (entry.type === type) entry.fn({ type, target, ...extra }); };
globalThis.window = { addEventListener() {}, removeEventListener() {} };

const pendingFetches = [];
let fetchHandler = null;
globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
  const call = { url: String(url), init, resolve, reject, body: init && init.body ? JSON.parse(init.body) : null };
  pendingFetches.push(call);
  if (fetchHandler) fetchHandler(call);
});

const { state, setStatus } = await import(pathToFileURL(join(here, 'state.js')).href);
const edits = await import(pathToFileURL(join(here, 'edits.js')).href);
const songEdits = await import(pathToFileURL(join(here, 'songEdits.js')).href);

const settle = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const reply = (call, data, status = 200) => call.resolve({ ok: status < 300, status, json: async () => data });

function reset() {
  pendingFetches.length = 0;
  fetchHandler = null;
  state.songId = 'demo';
  state.editFailure = false;
  state.journal = [];
  state.song = { status: { name: 'Demo' }, song: {
    master: { gain_db: 0, ceiling_db: -1, limiter: 'true_peak' },
    loop: { enabled: false, start_bar: 0, end_bar: 4 },
    tracks: { keys: { kind: 'midi', gain_db: 0, pan: 0, mute: false, solo: false, fx: [], sends: {} } },
    returns: { room: { chain: 'builtin:room', gain_db: 0 } },
    sections: [],
  } };
  state.mix = new Map([['keys', { gain_db: 0, pan: 0, mute: false, solo: false }]]);
  nodeFor('status').textContent = '';
  nodeFor('alert').textContent = '';
  nodeFor('alert').hidden = true;
  edits.cancelDrafts('demo');
}

test('different master edits save in order and an older reply never reverts a newer pending value', async () => {
  reset();
  const first = songEdits.queueMasterWrite('demo', { gain_db: -47.5 }, { key: 'master:gain_db' });
  const second = songEdits.queueMasterWrite('demo', { ceiling_db: -10 }, { key: 'master:ceiling_db' });
  assert.equal(state.song.song.master.gain_db, -47.5, 'first edit is applied while it saves');
  assert.equal(state.song.song.master.ceiling_db, -10, 'second edit is applied while the first still saves');
  await settle();
  assert.equal(pendingFetches.length, 1, 'the second edit waits for the first save of the song');
  assert.equal(pendingFetches[0].body.master.gain_db, -47.5);
  reply(pendingFetches[0], { master: { gain_db: -47.5, ceiling_db: -1, limiter: 'true_peak' } });
  await settle();
  assert.equal(pendingFetches.length, 2, 'the second save starts after the first saved');
  assert.equal(state.song.song.master.gain_db, -47.5);
  assert.equal(state.song.song.master.ceiling_db, -10, 'the older reply keeps the newer pending ceiling');
  reply(pendingFetches[1], { master: { gain_db: -47.5, ceiling_db: -10, limiter: 'true_peak' } });
  await Promise.all([first.done, second.done]);
  assert.equal(state.song.song.master.gain_db, -47.5);
  assert.equal(state.song.song.master.ceiling_db, -10);
  assert.equal(edits.hasFailure('demo'), false);
  assert.equal(edits.hasPending('demo'), false);
});

test('a newer save of the same control aborts the older one and ignores its late failure', async () => {
  reset();
  const first = songEdits.queueTrackWrite('demo', 'keys', { mute: true }, { key: 'track:keys:mute' });
  await settle();
  assert.equal(pendingFetches.length, 1, 'the first save starts before the second attempt');
  const second = songEdits.queueTrackWrite('demo', 'keys', { mute: false }, { key: 'track:keys:mute' });
  await settle();
  assert.equal(pendingFetches.length, 2, 'the newer save of the same control does not wait for the held one');
  assert.equal(first.aborted, true, 'the older attempt is marked superseded');
  reply(pendingFetches[1], { track: { kind: 'midi', gain_db: 0, pan: 0, mute: false, solo: false, fx: [], sends: {} } });
  await settle();
  assert.equal(state.song.song.tracks.keys.mute, false);
  assert.equal(state.mix.get('keys').mute, false);
  pendingFetches[0].reject(new Error('late rejection'));
  const firstOutcome = await first.done;
  await second.done;
  assert.equal(firstOutcome.aborted, true);
  assert.equal(edits.hasFailure('demo'), false, 'the superseded rejection does not mark the control failed');
  assert.equal(edits.hasBlockingFailure('demo'), false);
  assert.equal(nodeFor('alert').hidden, true);
});

test('a failed save stays visible, blocks render-ready status and clears only when the retry saves', async () => {
  reset();
  const failed = songEdits.queueMasterWrite('demo', { gain_db: -20 }, {
    onError: (error) => setStatus('The master settings could not be saved: ' + error.message, true),
  });
  await settle();
  assert.equal(edits.hasPending('demo'), true);
  let saved = false;
  edits.waitForSaved('demo').then(() => { saved = true; });
  await settle();
  assert.equal(saved, false, 'a pending edit holds render completion');
  pendingFetches[0].reject(new Error('Forced failure.'));
  await failed.done;
  await settle();
  assert.equal(edits.hasBlockingFailure('demo'), true);
  assert.equal(state.editFailure, true);
  assert.equal(nodeFor('alert').textContent, 'The master settings could not be saved: Forced failure.');
  setStatus('Render ready: studio.', false);
  assert.equal(nodeFor('alert').hidden, false, 'render ready does not wipe the failed save');
  assert.equal(state.song.song.master.gain_db, 0, 'the failed value is rolled back');
  const retry = songEdits.queueMasterWrite('demo', { gain_db: -20 }, {
    onError: () => setStatus('failed again', true),
  });
  await settle();
  assert.equal(pendingFetches.length, 2);
  reply(pendingFetches[1], { master: { gain_db: -20, ceiling_db: -1, limiter: 'true_peak' } });
  await retry.done;
  await settle();
  assert.equal(saved, true, 'render completion is released once the retry saves');
  assert.equal(edits.hasBlockingFailure('demo'), false);
  assert.equal(state.editFailure, false);
  assert.equal(nodeFor('alert').hidden, true, 'a successful retry clears the alert');
  assert.equal(nodeFor('status').textContent, 'Saved.');
  assert.equal(state.song.song.master.gain_db, -20);
});

test('flushEdits waits for pending writes and refuses cleanup when a save failed', async () => {
  reset();
  const write = songEdits.queueLoopWrite('demo', { end_bar: 6 });
  await settle();
  let flushed = null;
  const flush = edits.flushEdits('demo').then((ok) => { flushed = ok; });
  await settle();
  assert.equal(flushed, null, 'flush waits for the running save');
  reply(pendingFetches[0], { loop: { enabled: false, start_bar: 0, end_bar: 6 } });
  await write.done;
  await flush;
  assert.equal(flushed, true);
  assert.equal(state.song.song.loop.end_bar, 6);
  const bad = songEdits.queueTrackAutomationWrite('demo', 'keys', { gain_db: [[0, -3]] });
  await settle();
  pendingFetches[1].reject(new Error('rejected'));
  await bad.done;
  assert.equal(await edits.flushEdits('demo'), false, 'a failed save blocks Undo from stepping over it');
  assert.equal(edits.hasBlockingFailure('demo'), true);
});

test('a pending control failure stops a flush but a settled rolled-back one does not lock later history', async () => {
  reset();
  state.songId = 'demo-history';
  const failed = songEdits.queueTrackWrite('demo-history', 'keys', { mute: true }, {}, { key: 'track:keys:mute', blocksRender: false });
  await settle();
  let flushed = null;
  const flushing = edits.flushEdits('demo-history').then((ok) => { flushed = ok; });
  await settle();
  assert.equal(flushed, null, 'flush waits for the pending control save');
  pendingFetches[0].reject(new Error('Mute failed'));
  await failed.done;
  await flushing;
  assert.equal(flushed, false, 'a failure while flushing stops Undo from stepping over it');
  assert.equal(edits.hasFailure('demo-history'), true);
  assert.equal(edits.hasBlockingFailure('demo-history'), false);
  assert.equal(state.editFailure, false);
  assert.equal(await edits.flushEdits('demo-history'), true, 'a settled rolled-back control failure does not lock unrelated history');
  assert.deepEqual(edits.editStopNotice('undo', 'demo-history'), {
    failed: false,
    message: 'Could not undo: the last edit did not save and was rolled back.',
  });
});

test('a superseded write failure that was never recorded does not refuse undo', async () => {
  reset();
  state.songId = 'demo-superseded';
  const first = songEdits.queueReturnsWrite('demo-superseded', { room: { chain: 'builtin:room', gain_db: -3 } });
  const second = songEdits.queueReturnsWrite('demo-superseded', { room: { chain: 'builtin:room', gain_db: -6 } });
  await settle();
  let flushed = null;
  const flushing = edits.flushEdits('demo-superseded').then((ok) => { flushed = ok; });
  await settle();
  assert.equal(flushed, null, 'flush waits for the queued returns writes');
  pendingFetches[0].reject(new Error('superseded rejection'));
  await settle();
  assert.equal(pendingFetches.length, 2, 'the second returns write runs after the superseded one settles');
  reply(pendingFetches[1], { after: { returns: { room: { chain: 'builtin:room', gain_db: -6 } } } });
  await first.done;
  await second.done;
  await flushing;
  assert.equal(flushed, true, 'a superseded failure that was not recorded does not refuse undo');
  assert.equal(edits.hasFailure('demo-superseded'), false);
  assert.equal(await edits.flushEdits('demo-superseded'), true);
});

test('a draft blocks quiet waits until the gesture is released', async () => {
  reset();
  const token = edits.beginDraft(null, 'demo');
  assert.equal(edits.isDrafting('demo'), true);
  let quiet = false;
  edits.waitForQuiet('demo').then(() => { quiet = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(quiet, false);
  edits.endDraft(token);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(quiet, true);
  assert.equal(edits.isDrafting('demo'), false);
});

test('a master reference save never promotes a later pending master gain into the server base', async () => {
  reset();
  const reference = { path: '/synthetic/ref.wav', match: [], amount: 0 };
  const ref = songEdits.queueMasterReferenceWrite('demo', { path: reference.path, match: [], amount: 0 });
  await settle();
  const gain = songEdits.queueMasterWrite('demo', { gain_db: -20 }, { key: 'master:gain_db' });
  await settle();
  assert.equal(state.song.song.master.gain_db, -20, 'the later gain is shown while the reference saves');
  reply(pendingFetches[0], { reference });
  await ref.done;
  await settle();
  assert.equal(state.song.song.master.gain_db, -20);
  assert.deepEqual(state.song.song.master.reference, reference);
  pendingFetches[1].reject(new Error('gain rejected'));
  await gain.done;
  await settle();
  assert.equal(state.song.song.master.gain_db, 0, 'the rejected gain rolls back to the confirmed value');
  assert.deepEqual(state.song.song.master.reference, reference, 'the saved reference stays');
});

test('a cancelled gesture, a left field and a song switch end native drafts and their deferred repaint', async () => {
  reset();
  const range = { tagName: 'INPUT', type: 'range', disabled: false, readOnly: false };
  fireDoc('pointerdown', range);
  assert.equal(edits.isDrafting('demo'), true);
  fireDoc('pointercancel', range);
  await settle();
  assert.equal(edits.isDrafting('demo'), false, 'a cancelled drag releases the render hold');
  const field = { tagName: 'INPUT', type: 'checkbox', disabled: false, readOnly: false };
  let painted = 0;
  fireDoc('input', field);
  assert.equal(edits.deferPaint('master', () => { painted += 1; }), true);
  assert.equal(painted, 0);
  fireDoc('focusout', field);
  await settle();
  assert.equal(edits.isDrafting('demo'), false);
  assert.equal(painted, 1, 'the deferred repaint happens when the control is left');
  const old = { tagName: 'INPUT', type: 'range', disabled: false, readOnly: false };
  fireDoc('pointerdown', old);
  let crossed = null;
  edits.waitForQuiet('demo').then((value) => { crossed = value; });
  await settle();
  state.songId = 'other';
  edits.onSongChange('demo');
  await settle();
  assert.equal(edits.isDrafting('demo'), false, 'the old song draft is cancelled');
  assert.equal(crossed, false, 'the old song quiet wait does not load into the new song');
});

const typeInto = (field, value, inputType = 'insertText') => {
  fireDoc('beforeinput', field);
  field.value = value;
  fireDoc('input', field, { inputType });
};

test('typing never delays a repaint or a refresh', async () => {
  for (const [tagName, type] of [['INPUT', 'text'], ['INPUT', 'number'], ['TEXTAREA', 'textarea']]) {
    reset();
    const field = { tagName, type, disabled: false, readOnly: false, value: '1' };
    typeInto(field, '12');
    assert.equal(edits.isDrafting('demo'), false, type);
    assert.equal(edits.deferPaint('master', () => {}), false, type);
    let quiet = false;
    edits.waitForQuiet('demo').then(() => { quiet = true; });
    await settle();
    assert.equal(quiet, true, type);
    fireDoc('change', field);
  }
});

test('a press or Space held down delays a repaint until it is released', async () => {
  reset();
  const button = { tagName: 'BUTTON' };
  let painted = 0;
  const paint = () => { painted += 1; };
  fireDoc('pointerdown', button, { button: 0, pointerId: 1 });
  assert.equal(edits.deferPaint('master', paint), true);
  assert.equal(edits.isDrafting('demo'), false, 'it holds only the paint: the change is read at once');
  await settle();
  assert.equal(painted, 0);
  fireDoc('pointerup', button, { button: 0, pointerId: 1 });
  assert.equal(painted, 0, 'the click the release dispatches runs first');
  await settle();
  assert.equal(painted, 1);
  fireDoc('keydown', button, { key: ' ', code: 'Space' });
  assert.equal(edits.deferPaint('master', paint), true);
  await settle();
  assert.equal(painted, 1);
  fireDoc('keyup', button, { key: ' ', code: 'Space' });
  await settle();
  assert.equal(painted, 2);
  fireDoc('keydown', { tagName: 'INPUT', type: 'text' }, { key: ' ', code: 'Space' });
  assert.equal(edits.deferPaint('master', paint), false, 'a space typed into a field holds nothing');
});

test('the click a release dispatches repaints at once, after the status held during the press', async () => {
  reset();
  const button = { tagName: 'BUTTON' };
  let painted = 0;
  fireDoc('pointerdown', button, { button: 0, pointerId: 1 });
  setStatus('Held line.', false);
  assert.equal(edits.deferPaint('master', () => { painted += 1; }), true);
  fireDoc('click', button, { isTrusted: false });
  assert.equal(edits.deferPaint('master', () => { painted += 1; }), true, 'a click a script makes does not end the press');
  fireDoc('pointerup', button, { button: 0, pointerId: 1 });
  fireDoc('click', button);
  assert.equal(nodeFor('status').textContent, 'Held line.');
  assert.equal(edits.deferPaint('master', () => {}), false, 'what the click repaints is not held');
  setStatus('From the click.', false);
  assert.equal(nodeFor('status').textContent, 'From the click.');
  await settle();
  assert.equal(nodeFor('status').textContent, 'From the click.', 'an older line does not replace the newer one');
  assert.equal(painted, 1);
});

test('a click ends only its own release: another finger or a held Space keeps the repaint waiting', async () => {
  reset();
  const button = { tagName: 'BUTTON' };
  let painted = 0;
  const paint = () => { painted += 1; };
  fireDoc('pointerdown', button, { button: 0, pointerId: 1 });
  fireDoc('pointerdown', button, { button: 0, pointerId: 2 });
  assert.equal(edits.deferPaint('master', paint), true);
  fireDoc('pointerup', button, { button: 0, pointerId: 2 });
  fireDoc('click', button);
  assert.equal(edits.deferPaint('master', paint), true, 'the first finger is still down');
  await settle();
  assert.equal(painted, 0);
  fireDoc('pointerup', button, { button: 0, pointerId: 1 });
  fireDoc('click', button);
  assert.equal(edits.deferPaint('master', () => {}), false);
  await settle();
  fireDoc('keydown', button, { key: ' ', code: 'Space' });
  fireDoc('pointerdown', button, { button: 0, pointerId: 3 });
  fireDoc('pointerup', button, { button: 0, pointerId: 3 });
  fireDoc('click', button);
  assert.equal(edits.deferPaint('master', paint), true, 'Space is still down');
  fireDoc('keyup', button, { key: ' ', code: 'Space' });
  fireDoc('click', button);
  assert.equal(edits.deferPaint('master', paint), false, 'the click Space dispatches repaints at once');
  await settle();
});
