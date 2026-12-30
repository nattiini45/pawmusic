import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pluginRoot, repoRoot } from './_harness.mjs';

test('Codex and the bundled Studio skill can find every production guide', async () => {
  const index = '.agents/skills/pawmusic-workflow/SKILL.md';
  const file = join(repoRoot, index);
  const guide = await readFile(file, 'utf8');
  assert.match(guide, /^---\r?\nname: pawmusic-workflow\r?\ndescription: .+/);
  const entry = join(pluginRoot, 'skills/pawmusic-studio/SKILL.md');
  assert.ok((await readFile(entry, 'utf8')).includes(index), `Missing skill index in ${entry}`);
  const linked = [...guide.matchAll(/\]\(([^)]+\/SKILL\.md)\)/g)]
    .map(([, path]) => resolve(dirname(file), path));
  const skills = join(repoRoot, 'skills');
  const expected = [];
  for (const folder of await readdir(skills, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const path = join(skills, folder.name);
    if ((await readdir(path)).includes('SKILL.md')) expected.push(join(path, 'SKILL.md'));
  }
  assert.ok(expected.length);
  assert.deepEqual(linked.sort(), expected.sort(), 'Update the index when a production skill changes');
});
