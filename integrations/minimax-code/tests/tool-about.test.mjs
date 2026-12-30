// An agent chooses a built-in tool from one line about each, so every tool needs its own.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { findPython, pluginRoot, repoRoot } from './_harness.mjs';

test('every built tool says what it is for', async () => {
  const about = JSON.parse(execFileSync(findPython(), ['-B', '-c',
    'import ast, json, sys\n'
    + 'tree = ast.parse(open(sys.argv[1], encoding="utf-8").read())\n'
    + 'print(json.dumps(next(ast.literal_eval(n.value) for n in tree.body if isinstance(n, ast.Assign) and n.targets[0].id == "ABOUT")))',
    join(pluginRoot, 'miniapp/node/mix_tools.py')], { encoding: 'utf8' }));
  const table = JSON.parse(await readFile(join(repoRoot, 'engine', 'tools.json'), 'utf8'));
  const built = [...new Set(table.tools.filter((tool) => tool.status !== 'stub').map((tool) => tool.kind))];
  assert.deepEqual(built.filter((kind) => !(about[kind]?.length > 30)), []);
  // The production skills send an agent to the same lines, word for word.
  const guide = await readFile(join(repoRoot, 'skills/pawmusic-mix-check/references/built-in-tools.md'), 'utf8');
  assert.deepEqual(built.filter((kind) => !guide.includes(`- \`${kind}\`: ${about[kind]}`)), []);
  for (const skill of ['pawmusic-mix-check', 'pawmusic-producer', 'pawmusic-studio']) {
    assert.match(await readFile(join(repoRoot, 'skills', skill, 'SKILL.md'), 'utf8'), /built-in-tools\.md/, skill);
  }
});
