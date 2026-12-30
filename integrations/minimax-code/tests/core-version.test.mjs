import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Core, MISMATCH } from '../miniapp/client/core-host.js';
import { CORE_INTERFACE } from '../miniapp/client/core-version.js';

const engine = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'engine');
const wasm = readFileSync(join(engine, 'paw-core.wasm'));

// The core with one name changed to another of the same length, as another version's would differ.
function renamed(from, to) {
  const copy = Buffer.from(wasm);
  let at = copy.indexOf(from);
  assert.notEqual(at, -1, from);
  for (; at !== -1; at = copy.indexOf(from, at + 1)) copy.write(to, at);
  return copy;
}

test('the page takes the core it was written with', () => {
  assert.equal(readFileSync(join(engine, 'interface.txt'), 'ascii').trim(), CORE_INTERFACE);
  assert.ok(new Core(wasm));
});

test('a core from another version is refused at start with what to do', () => {
  // A function the page calls is missing, or the table of tools differs; paw_abi says 1 either way.
  for (const other of [renamed('paw_errors', 'paw_errorz'), renamed('paw:tape', 'paw:tapf')]) {
    assert.throws(() => new Core(other), { message: MISMATCH });
  }
  assert.match(MISMATCH, /Reload the page.*setup\.cmd/);
});
