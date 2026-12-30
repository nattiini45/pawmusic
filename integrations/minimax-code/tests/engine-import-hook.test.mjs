import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { findPython, repoRoot } from './_harness.mjs';

test('the engine import hook keeps engines apart and survives imports inside Path()', () => {
  const run = spawnSync(
    findPython(),
    ['-B', '-m', 'unittest', '-v', '-k', 'Engines', 'integrations/minimax-code/tests/bridge_hardening.py'],
    { cwd: repoRoot, encoding: 'utf8', timeout: 60000, windowsHide: true },
  );
  assert.equal(run.error, undefined, String(run.error));
  const report = run.stderr + run.stdout;
  assert.equal(run.status, 0, report.slice(-3000));
  assert.match(report, /test_import_inside_path_does_not_reenter_the_hook \S+ \.\.\. ok/);
  assert.match(report, /test_engine_modules_still_import_through_the_hook_after_a_path_import \S+ \.\.\. ok/);
  assert.match(report, /test_missing_module_is_not_borrowed_from_another_engine \S+ \.\.\. ok/);
  assert.match(report, /\nOK\s*$/);
});
