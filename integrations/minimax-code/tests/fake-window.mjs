#!/usr/bin/env node
// A tiny stand-in for the desktop window used by tests. It follows the two
// command shapes in specs/open-in-window.md and reads how to answer from
// <data-dir>/fake-window.json.
import { spawn } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const command = args[0];
const dataAt = args.indexOf('--data-dir');
const dataDir = dataAt >= 0 ? args[dataAt + 1] : '';
const songAt = args.indexOf('--song');
const song = songAt >= 0 ? args[songAt + 1] : undefined;

if (dataDir) await appendFile(join(dataDir, 'fake-window-calls.jsonl'), JSON.stringify({ command, args, song }) + '\n').catch(() => {});

let config = {};
try {
  config = JSON.parse(await readFile(join(dataDir, 'fake-window.json'), 'utf8'));
} catch { /* default answers */ }
const spec = (config && typeof config === 'object' && config[command]) || {};

if (spec.pidFile) writeFileSync(join(dataDir, spec.pidFile), String(process.pid));
if (spec.grandchildPidFile) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ' + (spec.grandchildMs || 4000) + ')'], { stdio: 'ignore' });
  child.unref();
  writeFileSync(join(dataDir, spec.grandchildPidFile), String(child.pid));
}
if (spec.keepStdoutOpenMs) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ' + spec.keepStdoutOpenMs + ')'], { stdio: ['ignore', 'inherit', 'inherit'] });
  child.unref();
}
if (spec.hangMs) await new Promise((resolve) => setTimeout(resolve, spec.hangMs));
if (spec.stderr) process.stderr.write(spec.stderr);

const hasAnswer = spec.json !== undefined || spec.garbage !== undefined || spec.oversized !== undefined;
if (spec.garbage !== undefined) process.stdout.write(spec.garbage);
else if (spec.oversized !== undefined) {
  const json = spec.json ?? (command === 'check'
    ? { ok: true, protocol: 1, version: '0.1.0' }
    : { ok: true, window: 'opened', port: 12345 });
  json.pad = 'x'.repeat(spec.oversized);
  process.stdout.write(JSON.stringify(json) + '\n');
} else if (spec.json !== undefined) process.stdout.write(JSON.stringify(spec.json) + '\n');
else if (!hasAnswer && spec.exit === undefined && !spec.hangMs) {
  const json = command === 'check'
    ? { ok: true, protocol: 1, version: '0.1.0' }
    : { ok: true, window: 'opened', port: 12345 };
  process.stdout.write(JSON.stringify(json) + '\n');
}
process.exitCode = spec.exit ?? 0;
