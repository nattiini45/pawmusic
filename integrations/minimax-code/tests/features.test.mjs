import assert from 'node:assert/strict';
import test from 'node:test';
import { mountFeatures } from '../miniapp/client/features.js';

test('panel failures remain visible while healthy panels finish mounting', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const alert = { hidden: true };
  const mounted = [];
  await mountFeatures(alert, async (path) => {
    if (path === '/mixer.js') throw new Error('fixture import');
    if (path === '/master.js') return { mount: async () => { throw new Error('fixture mount'); } };
    if (path === '/automation.js') return {};
    return { mount: () => mounted.push(path) };
  });
  assert.equal(warn.mock.callCount(), 3);
  assert.deepEqual(mounted, ['/fx.js', '/clip/view.js', '/batch.js', '/shelf.js', '/find.js', '/note-check.js', '/storage.js']);
  assert.equal(alert.hidden, false);
  for (const word of ['Mixer', 'Master', 'Automation', 'Reload']) assert.ok(alert.textContent.includes(word));
  assert.doesNotMatch(alert.textContent, /fixture|Effects/);
});

test('working panels require no optional worker or model', async () => {
  const alert = { hidden: true };
  await mountFeatures(alert, async () => ({ mount() {} }));
  assert.equal(alert.hidden, true);
});
