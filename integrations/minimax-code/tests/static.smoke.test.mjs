// Static checks for the studio shell and stylesheets: no favicon request and no
// deprecated slider-vertical appearance.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
const read = (name) => readFileSync(join(here, name), 'utf8');

test('index.html declares an inline favicon so the browser never requests /favicon.ico', () => {
  const html = read('index.html');
  assert.match(html, /<link\s+rel="icon"\s+href="data:,"\s*\/?>/, 'the head declares an inline data: icon');
  assert.equal(html.includes('favicon.ico'), false, 'index.html never points at favicon.ico');
  const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'));
  assert.ok(head.includes('rel="icon"'), 'the icon link is inside the head');
});

test('no client stylesheet uses the deprecated slider-vertical appearance', () => {
  const sheets = readdirSync(here).filter((name) => name.endsWith('.css'));
  assert.ok(sheets.includes('mixer.css'), 'mixer.css is present');
  for (const name of sheets) {
    assert.equal(/slider-vertical/.test(read(name)), false, name + ' must not use slider-vertical');
  }
  const fader = /\.strip-fader\s*\{([^}]*)\}/.exec(read('mixer.css'));
  assert.ok(fader, 'the .strip-fader rule exists');
  assert.match(fader[1], /writing-mode:\s*vertical-lr/, 'the fader uses writing-mode: vertical-lr');
  assert.match(fader[1], /direction:\s*rtl/, 'the fader uses direction: rtl for an upward range');
});
