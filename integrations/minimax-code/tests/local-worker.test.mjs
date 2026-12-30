// A local generation must reach the local worker and nothing else, also with a running Colab session
// on file. A stand-in plays the Colab worker, and ssh, colab and gdrive are recorded and never started.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { delimiter, join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import { execute } from '../miniapp/node/session.mjs';
import { cleanup, findPython, get, makeStubSong, pluginRoot, post, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const COLAB = 'colab-stand-in-credential';
const BLOCK_CHILDREN = `
import os, subprocess
_init = subprocess.Popen.__init__
def _guarded(self, args, *rest, **kwargs):
    name = os.path.splitext(os.path.basename(str(args if isinstance(args, str) else args[0])))[0].lower()
    if name in ("ssh", "ssh-keygen", "colab", "gdrive"):
        with open(os.environ["PAW_TEST_CHILDREN"], "a", encoding="utf-8") as log:
            log.write(name + " " + " ".join(map(str, args[1:])) + "\\n")
        raise OSError(name + " is not available in this test")
    _init(self, args, *rest, **kwargs)
subprocess.Popen.__init__ = _guarded
`;

const saved = { ...process.env };
let temp;
let engine;
let studio;
let colab;
let colabUrl;
let colabSeen = [];
let childLog;
let takes = 0;

const stateFile = () => join(engine, 'work', 'worker_state.json');
const colabState = async (extra = { session: 'pawmusic', colab_bin: 'colab', ssh_key: join(temp, 'ssh_key') }) => {
  await writeFile(stateFile(), JSON.stringify({ status: 'running', url: colabUrl, token: COLAB, ...extra }), 'utf8');
};
const children = () => readFile(childLog, 'utf8').catch(() => '');
const generate = (extra = {}) => post(studio.base, '/api/generate', { id: 'demo', track: 'take' + ++takes, role: 'generate', engine: 'test-stub', prompt: 'a part', duration: 1, ...extra });

async function settle(job) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const { data } = await get(studio.base, '/api/jobs');
    const found = (data.jobs ?? data).find((entry) => entry.id === job.id);
    if (found && found.status !== 'running') return found;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error('The job did not finish: ' + job.id);
}

async function untouched() {
  assert.deepEqual(colabSeen, [], 'the Colab worker must not be asked');
  assert.equal(await children(), '', 'no tunnel, Colab or Drive program may start');
}

before(async () => {
  temp = await tempDir('paw-local-');
  engine = join(temp, 'engine');
  for (const folder of ['Tools', 'colab', 'plugins']) await cp(join(repoRoot, folder), join(engine, folder), { recursive: true });
  await mkdir(join(engine, 'work'), { recursive: true });
  await writeFile(join(temp, 'ssh_key'), 'not a real key', 'utf8');
  const guard = join(temp, 'guard');
  await mkdir(guard);
  await writeFile(join(guard, 'sitecustomize.py'), BLOCK_CHILDREN, 'utf8');
  childLog = join(temp, 'children.log');
  colab = createServer((request, response) => {
    colabSeen.push([request.method, request.url, request.headers.authorization]);
    request.resume();
    const health = request.url === '/health';
    const stop = request.url === '/shutdown';
    response.writeHead(health || stop ? 200 : 500, { 'content-type': 'application/json' });
    response.end(JSON.stringify(health ? { status: 'running', policy: 'commercial' } : stop ? { status: 'shutting_down' } : { error: 'stand-in' }));
  });
  await new Promise((done) => colab.listen(0, '127.0.0.1', done));
  colabUrl = 'http://127.0.0.1:' + colab.address().port;
  for (const key of Object.keys(process.env)) if (key.startsWith('PAWMUSIC_') && key !== 'PAWMUSIC_TEST_PYTHON') delete process.env[key];
  Object.assign(process.env, { PAWMUSIC_ENABLE_TEST_ENGINE: '1', PAW_TEST_CHILDREN: childLog, PYTHONPATH: [guard, saved.PYTHONPATH].filter(Boolean).join(delimiter) });
  const song = await makeStubSong(join(temp, 'song'));
  studio = await startStudio({ dataDir: join(temp, 'data'), engine, songs: [{ id: 'demo', dir: song }] });
});

after(async () => {
  if (studio) {
    await post(studio.base, '/api/worker/local/stop', {});
    await studio.close();
  }
  colab?.close();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  if (temp) await cleanup(temp);
});

beforeEach(async () => {
  delete process.env.PAWMUSIC_REMOTE_URL;
  delete process.env.PAWMUSIC_REMOTE_TOKEN;
  delete process.env.PAWMUSIC_WORKER_STATE;
  colabSeen = [];
  await rm(childLog, { force: true });
  await colabState();
});

test('a local generation runs on the local worker while a Colab session is on file', async () => {
  const started = await post(studio.base, '/api/worker/local/start', {});
  assert.equal(started.status, 200, JSON.stringify(started.data));
  for (const where of [{}, { where: 'local' }]) {
    const { status, data } = await generate(where);
    assert.equal(status, 200, JSON.stringify(data));
    const job = await settle(data.job);
    assert.equal(job.status, 'done', JSON.stringify(job.error));
    await untouched();
  }
});

test('the local worker wins over an address or a state file in the environment', async () => {
  await post(studio.base, '/api/worker/local/start', {});
  for (const env of [{ PAWMUSIC_REMOTE_URL: colabUrl, PAWMUSIC_REMOTE_TOKEN: COLAB }, { PAWMUSIC_WORKER_STATE: stateFile() }]) {
    Object.assign(process.env, env);
    const { data } = await generate();
    const job = await settle(data.job);
    for (const key of Object.keys(env)) delete process.env[key];
    assert.equal(job.status, 'done', JSON.stringify(job.error));
    await untouched();
  }
});

test('a connector generation goes the same way as the page', async () => {
  await post(studio.base, '/api/worker/local/start', {});
  const context = { pluginRoot, dataDir: studio.dataDir, logger: { info() {}, warn() {}, error() {} } };
  const { job } = await execute(context, 'generate', { id: 'demo', track: 'connector', role: 'generate', engine: 'test-stub', prompt: 'a part', duration: 1 });
  const done = await settle(job);
  assert.equal(done.status, 'done', JSON.stringify(done.error));
  await untouched();
});

test('the helper sends nothing when the local address or token is missing or the worker is gone', async () => {
  const script = join(pluginRoot, 'miniapp', 'node', 'pawmusic_helper.py');
  const gone = createServer();
  await new Promise((done) => gone.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + gone.address().port;
  await new Promise((done) => gone.close(done));
  const base = { engine, data_dir: studio.dataDir, song: join(temp, 'song'), track: 'none', role: 'generate', model: 'test-stub', prompt: 'a part', duration: 1 };
  for (const [args, token, code] of [[{ url }, '', 'worker_stopped'], [{}, 'local-credential', 'worker_stopped'], [{}, '', 'worker_stopped'], [{ url }, 'local-credential', 'job_failed']]) {
    const request = join(temp, 'request.json');
    const result = join(temp, 'result.json');
    await writeFile(request, JSON.stringify({ cmd: 'generate', args: { ...base, ...args }, result }), 'utf8');
    await promisify(execFile)(findPython(), ['-B', script, '--job', request], { env: { ...process.env, PAWMUSIC_WORKER_TOKEN: token } }).catch(() => {});
    const answer = JSON.parse(await readFile(result, 'utf8'));
    assert.equal(answer.error?.code, code, JSON.stringify({ args, token: Boolean(token), answer }));
    await untouched();
  }
});

test('with the local worker stopped a local generation is refused', async () => {
  await post(studio.base, '/api/worker/local/stop', {});
  const { status, data } = await generate();
  assert.equal(status, 409, JSON.stringify(data));
  assert.equal(data.error.code, 'worker_stopped');
  await untouched();
});

test('a Colab generation still needs START and still uses its state', async () => {
  const refused = await generate({ where: 'colab' });
  assert.equal(refused.status, 400, JSON.stringify(refused.data));
  assert.equal(refused.data.error.code, 'confirm_required');
  await untouched();
  await colabState({});
  // A token left in the Studio's environment belongs to no Colab worker and must not get in the way.
  process.env.PAWMUSIC_WORKER_TOKEN = 'left-over';
  const sent = await generate({ where: 'colab', confirm: 'START' });
  await settle(sent.data.job);
  delete process.env.PAWMUSIC_WORKER_TOKEN;
  assert.deepEqual(colabSeen.slice(0, 2), [['GET', '/health', 'Bearer ' + COLAB], ['POST', '/jobs', 'Bearer ' + COLAB]]);
  await colabState();
  const tunnelled = await generate({ where: 'colab', confirm: 'START' });
  await settle(tunnelled.data.job);
  assert.match(await children(), /^ssh .*root@colab$/m);
});

test('stopping the Colab GPU from Studio still tells the worker to shut down', async () => {
  await colabState({});
  const { data } = await post(studio.base, '/api/worker/colab/stop', {});
  const job = await settle(data.job);
  assert.equal(job.status, 'done', JSON.stringify(job.error));
  assert.deepEqual(colabSeen, [['POST', '/shutdown', 'Bearer ' + COLAB]]);
  assert.equal(JSON.parse(await readFile(stateFile(), 'utf8')).status, 'stopped');
});

// The command route runs the command line, which finds a Colab worker on file by itself.
const PAID = {
  'remote.load': { engine: 'test-stub' },
  'remote.generate': { track: 'c1', engine: 'test-stub', prompt: 'a part' },
  'remote.midi-gen': { track: 'c2', prompt: 'a part' },
  'remote.lego': { track: 'c3', instrument: 'drums', prompt: 'a part' },
  'remote.repaint': { track: 'c4', 'start-s': 0, 'end-s': 1, prompt: 'a part' },
  'remote.transcribe': { track: 'c5', input_audio: 'hum.wav' },
};
const FREE = { 'remote.status': ['GET', '/health'], 'remote.models': ['GET', '/models'], 'remote.unload': ['POST', '/models/unload'], 'remote.stop': ['POST', '/shutdown'] };
const command = (operation, fields, extra = {}) => post(studio.base, '/api/command', { operation, fields: { ...fields }, id: fields.track ? 'demo' : undefined, ...extra });
const localState = () => join(studio.dataDir, 'worker', 'local_state.json');

test('every remote command is either free or needs START', async () => {
  const { data } = await get(studio.base, '/api/commands');
  const listed = Object.keys(data).filter((name) => name.startsWith('remote.')).sort();
  assert.deepEqual(listed, [...Object.keys(PAID), ...Object.keys(FREE), 'remote.start', 'remote.push-notebook'].sort());
});

test('a command that makes a Colab worker work is refused without START, before anything is sent', async () => {
  await colabState({});
  for (const [operation, fields] of Object.entries(PAID)) {
    for (const extra of [{}, { confirm: true }, { confirm: 'start' }]) {
      const { status, data } = await command(operation, fields, extra);
      assert.equal(status, 400, operation + ' ' + JSON.stringify(data));
      assert.deepEqual(data.error, { ...data.error, code: 'confirm_required', message: 'Type START to confirm a billed Colab GPU.' });
      await untouched();
    }
  }
});

test('with START those commands reach the Colab worker', async () => {
  await colabState({});
  for (const [operation, path] of [['remote.load', '/models/load'], ['remote.generate', '/jobs']]) {
    colabSeen = [];
    await command(operation, PAID[operation], { confirm: 'START' });
    assert.deepEqual(colabSeen[0], ['POST', path, 'Bearer ' + COLAB], operation);
  }
});

test('looking, unloading and stopping a Colab worker need no START', async () => {
  for (const [operation, [method, path]] of Object.entries(FREE)) {
    await colabState({});
    colabSeen = [];
    const { data } = await command(operation, operation === 'remote.unload' ? { engine: 'test-stub' } : {});
    assert.notEqual(data.error?.code, 'confirm_required', operation);
    assert.deepEqual(colabSeen, [[method, path, 'Bearer ' + COLAB]], operation);
  }
});

test('a command for the local worker needs no START, and only for that worker', async () => {
  await post(studio.base, '/api/worker/local/start', {});
  for (const operation of ['remote.load', 'remote.generate']) {
    const { status, data } = await command(operation, { ...PAID[operation], 'state-file': localState() });
    assert.equal(status, 200, operation + ' ' + JSON.stringify(data));
  }
  await untouched();
  Object.assign(process.env, { PAWMUSIC_REMOTE_URL: colabUrl, PAWMUSIC_REMOTE_TOKEN: COLAB });
  const overridden = await command('remote.load', { ...PAID['remote.load'], 'state-file': localState() });
  assert.equal(overridden.data.error?.code, 'confirm_required', 'an address in the environment wins over the state file');
  delete process.env.PAWMUSIC_REMOTE_URL;
  delete process.env.PAWMUSIC_REMOTE_TOKEN;
  const other = await command('remote.load', { ...PAID['remote.load'], 'state-file': stateFile() });
  assert.equal(other.data.error?.code, 'confirm_required');
  const start = await command('remote.start', { 'state-file': localState() });
  assert.equal(start.data.error?.code, 'confirm_required');
  await untouched();
});

test('the connector is refused the same way and its tool text names the commands', async () => {
  await colabState({});
  const context = { pluginRoot, dataDir: studio.dataDir, logger: { info() {}, warn() {}, error() {} } };
  await assert.rejects(execute(context, 'command', { operation: 'remote.load', fields: PAID['remote.load'] }), { code: 'confirm_required' });
  await untouched();
  const mcp = startMcp({ mcpData: studio.dataDir });
  try {
    const { result } = await mcp.request('tools/list', {});
    const text = result.tools.find((tool) => tool.name === 'studio_action').description;
    for (const operation of ['remote.start', ...Object.keys(PAID)]) assert.ok(text.includes(operation), 'the tool text names ' + operation);
  } finally {
    await mcp.close();
  }
});
