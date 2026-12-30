import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cliMeta, learnHeaders, traceTool, withIntent } from '../miniapp/node/learn-mcp.mjs';
import { cleanup, startMcp, tempDir } from './_harness.mjs';

const TOOLS = [{ name: 'studio_snapshot', inputSchema: { type: 'object', properties: { songId: { type: 'string' }, message: { type: 'string' } } } }];

test('a traced call hands the tool the very arguments object the client sent, with or without why', async () => {
  for (const args of [{ songId: 'demo', message: 'keep', why: 'Mark the take we kept' }, { songId: 'demo', message: 'keep' }]) {
    let seen = null;
    let meta = null;
    const result = await traceTool({ dataDir: '', name: 'studio_snapshot', args, tools: TOOLS }, (received, given) => {
      seen = received;
      meta = given;
      return { commit: 'abc' };
    });
    assert.equal(seen, args, 'the tool must receive the same object, so per-call identity (#42) holds');
    assert.deepEqual(result, { commit: 'abc' });
    assert.equal(meta.intent, args.why ? 'Mark the take we kept' : '');
  }
});

test('the stated reason never travels to Studio in the arguments Learn reports, only as the intent', async () => {
  const temp = await tempDir('pawmusic-learn-mcp-');
  try {
    const reports = [];
    const server = await import('node:http').then(({ createServer }) => createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        if (request.url === '/api/session') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ session: 's1' }));
          return;
        }
        reports.push(JSON.parse(body));
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"enabled":true}');
      });
    }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await mkdir(join(temp, 'learn'), { recursive: true });
    await writeFile(join(temp, 'learn', 'on'), '{}');
    await writeFile(join(temp, 'session.json'), JSON.stringify({ port: server.address().port, session: 's1', token: 'a'.repeat(64) }));
    const args = { songId: 'demo', message: 'keep', why: 'Mark the take we kept' };
    await traceTool({ dataDir: temp, name: 'studio_snapshot', args, tools: TOOLS }, () => ({ commit: 'abc' }));
    server.close();
    assert.equal(reports.length, 2);
    assert.equal(reports[0].phase, 'started');
    assert.equal(reports[0].intent, 'Mark the take we kept');
    assert.equal(Object.hasOwn(reports[0].args, 'why'), false);
    assert.equal(reports[0].txn, reports[1].txn);
    assert.equal(reports[1].ok, true);
  } finally {
    await cleanup(temp);
  }
});

test('why is offered only on tools that change the song and never replaces a tool\'s own field', () => {
  const listed = withIntent([...TOOLS, { name: 'studio_song', inputSchema: { type: 'object', properties: { songId: { type: 'string' } } } }]);
  assert.ok(listed[0].inputSchema.properties.why);
  assert.equal(listed[1].inputSchema.properties.why, undefined);
  assert.deepEqual(learnHeaders({ intent: 'x', trace: 'not-a-uuid', surface: 'shell' }), { 'x-pawmusic-intent': 'x' });
  assert.deepEqual(cliMeta(['--why', 'Level the keys']), { intent: 'Level the keys', surface: 'cli' });
});

test('studio_action accepts a declared why and still refuses misplaced live or other stray fields', async () => {
  const temp = await tempDir('pawmusic-learn-action-');
  const mcp = startMcp({ mcpData: temp });
  try {
    await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'learn-check', version: '1' } });
    const call = async (args) => {
      const response = await mcp.request('tools/call', { name: 'studio_action', arguments: args });
      return { isError: Boolean(response.result?.isError), text: response.result?.content?.[0]?.text || '', code: response.result?.structuredContent?.error?.code || null };
    };
    const why = await call({ action: 'list', why: 'Check the available actions.' });
    assert.equal(why.isError, false, why.text);
    assert.match(why.text, /get\.song/);
    const live = await call({ action: 'list', live: { track: 'keys' } });
    assert.equal(live.isError, true);
    assert.equal(live.code, 'live_binding_misplaced');
    assert.match(live.text, /studio_action takes action, args and why; live would be ignored/);
    assert.match(live.text, /Put live inside args/);
    assert.match(live.text, /Nothing was run/);
    const extra = await call({ action: 'list', extra: 1 });
    assert.equal(extra.isError, true);
    assert.equal(extra.code, 'invalid_value');
    assert.match(extra.text, /studio_action takes action, args and why; extra would be ignored/);
  } finally {
    await mcp.close?.();
    await cleanup(temp);
  }
});

test('a Learn flag left by a Studio that ended without turning Learn off is cleared when Studio starts', async () => {
  const { learnMode } = await import('../miniapp/node/learn.mjs');
  const { access } = await import('node:fs/promises');
  const temp = await tempDir('pawmusic-learn-flag-');
  try {
    await mkdir(join(temp, 'learn'), { recursive: true });
    await writeFile(join(temp, 'learn', 'on'), '{}');
    const mode = learnMode({ dataDir: temp, songs: () => [] });
    await mode.ready;
    assert.equal(mode.enabled, false);
    await assert.rejects(access(join(temp, 'learn', 'on')));
    await mode.close();
  } finally {
    await cleanup(temp);
  }
});
