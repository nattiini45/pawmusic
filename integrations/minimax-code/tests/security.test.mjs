import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { actions } from '../miniapp/client/actions.mjs';
import { dashboard } from '../miniapp/node/control.mjs';
import { isNetworkSharePath } from '../miniapp/node/server.mjs';
import { cleanup, findPython, makeSong, makeStubSong, post, rawRequest, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const run = promisify(execFile);
const windows = process.platform === 'win32';

async function dashboardCookie(port) {
  const nav = await rawRequest(port, 'GET', '/dashboard', {
    'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
  });
  return nav.headers['set-cookie'][0].split(';')[0];
}

async function postAs(port, headers, path, body) {
  const response = await fetch('http://127.0.0.1:' + port + path, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

test('a model runtime is one absolute executable path, set only from the dashboard', async () => {
  const temp = await tempDir('studio-program-');
  const dataDir = join(temp, 'data');
  const runtime = join(temp, windows ? 'acemusic.exe' : 'acemusic');
  const batch = join(temp, 'run.bat');
  const notes = join(temp, 'notes.txt');
  const folder = join(temp, 'folder.exe');
  if (windows) {
    await copyFile(process.execPath, runtime);
    await copyFile(process.execPath, batch);
    await copyFile(process.execPath, join(temp, 'run.CMD'));
    await writeFile(join(temp, 'script.exe'), 'inert');
  } else {
    await writeFile(runtime, '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(batch, 'inert', { mode: 0o755 });
  }
  await writeFile(notes, 'inert', 'utf8');
  await mkdir(folder);
  const python = findPython();
  const system32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const shell = windows ? join(system32, 'cmd.exe') : '/bin/sh';
  const app = await startStudio({ dataDir, engine: repoRoot });
  try {
    const model = 'ace-music-v1-flash';
    const cookie = await dashboardCookie(app.port);
    const browser = { cookie, 'sec-fetch-site': 'same-origin' };
    const plant = (command, extra = {}) => postAs(app.port, browser, '/api/models/command', { model, command, ...extra });
    const refused = (result, code) => {
      assert.equal(result.status, 400, JSON.stringify(result.data));
      assert.equal(result.data.error.code, code, JSON.stringify(result.data));
    };
    const agent = await post(app.base, '/api/models/command', { model, command: runtime, confirm: 'COMMAND' });
    assert.equal(agent.status, 403, JSON.stringify(agent.data));
    assert.equal(agent.data.error.code, 'dashboard_required');
    refused(await plant(runtime), 'confirm_required');
    const confirmed = { confirm: 'COMMAND' };
    const cases = [
      'acemusic run {prompt} -o {output}',
      runtime + ' run {prompt} -o {output}',
      runtime + ' -cprint(12345)',
      python + ' -cprint(12345)',
      python + ' {prompt}',
      python + ' -m pip --version',
      python + ' --eval print(1)',
      python + ' -EncodedCommand ZWNobyBwcw==',
      process.execPath + ' --require mod.js',
      python + '\\',
      runtime + ' run\ncalc',
      shell + ' /c calc',
      join(temp, 'missing.exe'),
      notes,
      folder,
      notes + ':evil.exe',
      '\\\\server\\share\\acemusic.exe',
      '/Windows/System32/hostname.exe',
    ];
    if (windows) cases.push(batch, join(temp, 'run.CMD'), join(temp, 'script.exe'));
    for (const command of cases) refused(await plant(command, confirmed), 'invalid_value');
    // The operator's choice of program is the trust boundary: an interpreter is
    // accepted, because no request value can reach its arguments or its
    // environment.
    for (const program of windows ? [runtime, python, shell] : [runtime, python, shell, batch]) {
      const saved = await plant(program, confirmed);
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
      assert.equal(saved.data.runtime.env.PAWMUSIC_ACE_FLASH_CMD, program);
    }
    assert.ok(!actions.some((entry) => entry.name === 'models.command'), 'the agent catalog must not reach the model runtime route');
  } finally {
    await app.close();
    await cleanup(temp);
  }
});

test('Windows network shares are not local plug-in folders', () => {
  for (const dir of [
    '\\\\server\\share\\plugins',
    '\\\\server\\share',
    '//server/share/plugins',
    '\\\\?\\UNC\\server\\share\\plugins',
  ]) {
    assert.equal(isNetworkSharePath(dir), true, dir);
  }
  for (const dir of ['C:\\VST3\\plugins', '/opt/vst3']) {
    assert.equal(isNetworkSharePath(dir), false, dir);
  }
});

test('a new plug-in trust root needs the dashboard session, an explicit confirmation and a real folder', async () => {
  const temp = await tempDir('studio-trust-');
  const dataDir = join(temp, 'data');
  const trusted = join(temp, 'trusted');
  const elsewhere = join(temp, 'elsewhere');
  await mkdir(trusted);
  await mkdir(elsewhere);
  await mkdir(join(elsewhere, 'sub'));
  const link = join(temp, 'linked');
  await symlink(elsewhere, link, windows ? 'junction' : 'dir');
  const app = await startStudio({ dataDir, engine: repoRoot });
  try {
    const settings = (plugins) => ({ engine: repoRoot, songs: [], plugins });
    const cookie = await dashboardCookie(app.port);
    const browser = { cookie, 'sec-fetch-site': 'same-origin' };
    const agent = await post(app.base, '/api/config', { ...settings([trusted]), confirm: 'TRUST' });
    assert.equal(agent.status, 403, JSON.stringify(agent.data));
    const unconfirmed = await postAs(app.port, browser, '/api/config', settings([trusted]));
    assert.equal(unconfirmed.status, 400, JSON.stringify(unconfirmed.data));
    assert.equal(unconfirmed.data.error.code, 'confirm_required');
    const throughLink = await postAs(app.port, browser, '/api/config', { ...settings([link]), confirm: 'TRUST' });
    assert.equal(throughLink.status, 400, JSON.stringify(throughLink.data));
    assert.equal(throughLink.data.error.code, 'plugin_dir_link');
    assert.ok(throughLink.data.error.message.toLowerCase().includes(elsewhere.toLowerCase()), throughLink.data.error.message);
    // A folder reached through a redirected parent is still the folder named.
    const belowLink = await postAs(app.port, browser, '/api/config', { ...settings([join(link, 'sub')]), confirm: 'TRUST' });
    assert.equal(belowLink.status, 200, JSON.stringify(belowLink.data));
    assert.equal(belowLink.data.plugins.length, 1);
    for (const dir of [join(temp, 'missing'), 'C:\\', '\\\\server\\share']) {
      const bad = await postAs(app.port, browser, '/api/config', { ...settings([dir]), confirm: 'TRUST' });
      assert.equal(bad.status, 400, JSON.stringify(bad.data));
    }
    assert.equal(belowLink.data.plugins[0].toLowerCase(), join(elsewhere, 'sub').toLowerCase());
    const kept = await postAs(app.port, browser, '/api/config', settings(belowLink.data.plugins));
    assert.equal(kept.status, 200, JSON.stringify(kept.data));
    const removed = await postAs(app.port, browser, '/api/config', settings([]));
    assert.equal(removed.status, 200, JSON.stringify(removed.data));
  } finally {
    await app.close();
    await cleanup(temp);
  }
});

test('adding a song folder needs the dashboard session and is out of the agent catalog', async () => {
  const temp = await tempDir('studio-songs-');
  const dataDir = join(temp, 'data');
  const song = join(temp, 'song');
  await makeStubSong(song);
  const app = await startStudio({ dataDir, engine: repoRoot });
  try {
    const cookie = await dashboardCookie(app.port);
    const browser = { cookie, 'sec-fetch-site': 'same-origin' };
    const settings = { engine: repoRoot, songs: [song], plugins: [] };
    const agent = await post(app.base, '/api/config', settings);
    assert.equal(agent.status, 403, JSON.stringify(agent.data));
    assert.equal(agent.data.error.code, 'dashboard_required');
    const added = await postAs(app.port, browser, '/api/config', settings);
    assert.equal(added.status, 200, JSON.stringify(added.data));
    assert.equal(added.data.songs.length, 1);
    assert.ok(!actions.some((entry) => entry.name === 'config'), 'the agent catalog must not reach the config route');
  } finally {
    await app.close();
    await cleanup(temp);
  }
});

test('the journal actor follows the credential, never a client header', async () => {
  const temp = await tempDir('studio-actor-');
  const dataDir = join(temp, 'data');
  const root = join(temp, 'song');
  await makeSong({ python: findPython(), root, bars: 2, tracks: [{ id: 'keys', notes: [{ beat: 0, dur: 1, pitch: 60, vel: 100 }] }] });
  const app = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: root }] });
  try {
    const cookie = await dashboardCookie(app.port);
    const claimed = await postAs(app.port, { cookie, 'sec-fetch-site': 'same-origin', 'x-pawmusic-actor': 'agent' }, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -3 });
    assert.equal(claimed.status, 200, JSON.stringify(claimed.data));
    assert.equal(claimed.data.journal.actor, 'user');
    const connector = await post(app.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -6 });
    assert.equal(connector.status, 200, JSON.stringify(connector.data));
    assert.equal(connector.data.journal.actor, 'agent');
    const token = JSON.parse(await readFile(join(dataDir, 'session.json'), 'utf8')).token;
    const entries = (await (await fetch(app.base + '/api/journal?id=demo', { headers: { authorization: 'Bearer ' + token } })).json()).entries;
    assert.deepEqual(entries.map((entry) => entry.actor), ['user', 'agent']);
  } finally {
    await app.close();
    await cleanup(temp);
  }
});

test('the tool list does not promise read-only access it cannot enforce', async () => {
  const mcpData = await tempDir('paw-tools-');
  const mcp = startMcp({ mcpData });
  try {
    const { result } = await mcp.request('tools/list', {});
    const tools = new Map(result.tools.map((tool) => [tool.name, tool.description]));
    const action = tools.get('studio_action');
    assert.match(action, /billed/i);
    assert.match(action, /writes|write/i);
    assert.doesNotMatch(action, /every route the dashboard does|including model setup|plug-in folders/i);
    assert.match(action, /dashboard-only/i);
    for (const [name, description] of tools) {
      if (!/Read-only/i.test(description)) continue;
      assert.match(description, /studio_action/, name + ' claims read-only without naming the tool that is not');
    }
  } finally {
    await mcp.close();
    await cleanup(mcpData);
  }
});

test('the Windows session token is written only after the temporary file is restricted', async () => {
  const source = await readFile(join(repoRoot, 'integrations', 'minimax-code', 'miniapp', 'node', 'control.mjs'), 'utf8');
  const createEmpty = source.indexOf("await writeFile(tmp, '',");
  const restrict = source.indexOf('await restrictToCurrentUser(tmp)');
  const writeToken = source.indexOf('await writeFile(tmp, JSON.stringify');
  assert.notEqual(createEmpty, -1, 'publish must create an empty temporary file before restricting it');
  assert.notEqual(restrict, -1, 'publish must restrict the temporary file');
  assert.notEqual(writeToken, -1, 'publish must write the session token');
  assert.ok(createEmpty < restrict && restrict < writeToken, 'the token must not exist before the ACL is applied');
});

test('the session file is readable only by the current user on Windows', { skip: !windows }, async () => {
  const dataDir = await tempDir('studio-acl-');
  try {
    const live = dashboard(dataDir);
    await live.publish(4321);
    const file = join(dataDir, 'session.json');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).port, 4321);
    const quote = file.replace(/'/g, "''");
    const acl = "Get-Acl -LiteralPath '" + quote + "' | Select-Object -ExpandProperty Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }";
    const sids = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', acl], { windowsHide: true });
    const me = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { windowsHide: true });
    const granted = [...new Set(sids.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
    assert.deepEqual(granted, [me.stdout.trim()]);
  } finally {
    await cleanup(dataDir);
  }
});

// Runs the step that only Windows takes, on any system.
async function asWindows(env, work) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const saved = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  Object.assign(process.env, env);
  try {
    return await work();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function publishAsWindows(temp, env) {
  const dataDir = join(temp, 'data');
  await mkdir(dataDir, { recursive: true });
  const warnings = [];
  const token = 'a'.repeat(64);
  await asWindows(env, () => dashboard(dataDir, token, { warn: (message, fields) => warnings.push({ message, fields }) }).publish(4321));
  assert.equal(JSON.parse(await readFile(join(dataDir, 'session.json'), 'utf8')).port, 4321);
  assert.doesNotMatch(JSON.stringify(warnings), new RegExp(token + '|fixture-person|studio-acl'));
  assert.deepEqual((await readdir(dataDir)).sort(), ['session.json', 'window.json'], 'nothing is left beside them');
  return warnings;
}

test('a missing whoami or icacls warns instead of blocking the session', async () => {
  const temp = await tempDir('studio-acl-fallback-');
  const system32 = join(temp, 'windows', 'System32');
  try {
    await mkdir(system32, { recursive: true });
    for (const name of ['whoami.exe', 'icacls.exe']) await writeFile(join(system32, name), 'inert');
    const warnings = await publishAsWindows(temp, { SystemRoot: join(temp, 'windows') });
    assert.deepEqual(warnings.map((entry) => entry.message), ['studio.session.acl_not_applied', 'studio.session.acl_not_applied']);
    assert.deepEqual(warnings.map((entry) => entry.fields.step), ['whoami', 'whoami']);
  } finally {
    await cleanup(temp);
  }
});

// Stand-ins for the two Windows programs, as shell scripts, so these run everywhere but on Windows itself.
const SID = 'S-1-5-21-1111111111-222222222-333333333-1001';
async function standIns(temp, { acl = 'D:PAI(A;;FA;;;' + SID + ')', whoami, grant = 'exit 0' } = {}) {
  const system32 = join(temp, 'windows', 'System32');
  const first = join(temp, 'first');
  await mkdir(system32, { recursive: true });
  await mkdir(first, { recursive: true });
  const script = (folder, name, body) => writeFile(join(folder, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  await script(system32, 'whoami.exe', whoami || "echo '\"host\\fixture-person\",\"" + SID + "\"'");
  await script(system32, 'icacls.exe',
    'if [ "$2" = /save ]; then printf \'%s\\n%s\\n\' session.json \'' + acl + '\' > "$3"; else ' + grant + '; fi');
  // What Git Bash puts first: a whoami that knows nothing of /user.
  await script(first, 'whoami', "echo \"whoami: extra operand '/user'\" >&2; exit 1");
  await script(first, 'icacls', 'exit 1');
  return { SystemRoot: join(temp, 'windows'), PATH: first + delimiter + process.env.PATH };
}

test('the Windows system tools are run by full path, never the first of that name on PATH', { skip: windows }, async () => {
  const temp = await tempDir('studio-acl-path-');
  try {
    assert.deepEqual(await publishAsWindows(temp, await standIns(temp)), []);
  } finally {
    await cleanup(temp);
  }
});

test('the session file restriction is read back, and the step that failed is named', { skip: windows }, async () => {
  const cases = [
    ['verify', { acl: 'D:PAI(A;;FA;;;' + SID + ')(A;;FA;;;SY)' }],
    ['verify', { acl: 'D:AI(A;ID;FA;;;' + SID + ')' }],
    ['verify', { acl: 'D:PAI(A;;FA;;;S-1-5-21-9-9-9-1002)' }],
    ['verify', { acl: 'D:PAI' }],
    ['icacls', { grant: 'exit 5' }],
    ['whoami', { whoami: 'echo nobody' }],
  ];
  for (const [step, options] of cases) {
    const temp = await tempDir('studio-acl-read-');
    try {
      const warnings = await publishAsWindows(temp, await standIns(temp, options));
      assert.deepEqual(warnings.map((entry) => entry.fields.step), [step, step], JSON.stringify(options));
    } finally {
      await cleanup(temp);
    }
  }
});
