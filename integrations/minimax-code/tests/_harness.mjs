import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const pluginRoot = resolve(here, '..');
export const repoRoot = resolve(pluginRoot, '..', '..');

export function findPython() {
  const candidates = [
    process.env.PAWMUSIC_TEST_PYTHON,
    join(repoRoot, '.venv', 'Scripts', 'python.exe'),
    join(repoRoot, '.venv', 'bin', 'python'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('No Python interpreter for the engine was found. Set PAWMUSIC_TEST_PYTHON.');
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

const credentials = new Map();
export async function startStudio({ pluginRoot: root = pluginRoot, dataDir, engine, songs = [], python = findPython(), plugins = [] }) {
  await mkdir(dataDir, { recursive: true });
  const config = { engine, python, songs, plugins };
  await writeFile(join(dataDir, 'config.json'), JSON.stringify(config, null, 2) + '\n', 'utf8');
  const port = await freePort();
  const controller = new AbortController();
  const entries = [];
  const logger = {
    info: (message, fields) => entries.push({ level: 'info', message, fields }),
    warn: (message, fields) => entries.push({ level: 'warn', message, fields }),
    error: (message, fields) => entries.push({ level: 'error', message, fields }),
  };
  const { start } = await import('../miniapp/node/server.mjs');
  const runtime = await start({
    pluginRoot: root,
    dataDir,
    listen: { port, host: '127.0.0.1' },
    logger,
    signal: controller.signal,
  });
  const base = 'http://127.0.0.1:' + port;
  const { token } = JSON.parse(await readFile(join(dataDir, 'session.json'), 'utf8'));
  credentials.set(base, token);
  return {
    base,
    fetch: (url, options = {}) => {
      assert.equal(new URL(url).origin, base);
      return fetch(url, { ...options, redirect: 'error', headers: { ...options.headers, authorization: 'Bearer ' + token } });
    },
    port,
    dataDir,
    entries,
    async close() {
      credentials.delete(base);
      await runtime.dispose();
      controller.abort();
    },
  };
}

export async function api(base, path, options = {}) {
  const method = options.method ?? (options.body !== undefined ? 'POST' : 'GET');
  const init = { method, headers: { authorization: 'Bearer ' + credentials.get(base) } };
  if (method === 'POST') {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body ?? {});
  }
  const response = await fetch(base + path, init);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data, headers: response.headers };
}

export const get = (base, path) => api(base, path);
export const post = (base, path, body) => api(base, path, { method: 'POST', body });

export async function dashboardCookie(port) {
  const nav = await rawRequest(port, 'GET', '/dashboard', {
    'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
  });
  return nav.headers['set-cookie'][0].split(';')[0];
}

export async function browserPost(port, path, body) {
  const cookie = await dashboardCookie(port);
  const response = await fetch('http://127.0.0.1:' + port + path, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', cookie, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null, headers: response.headers };
}

export async function rawRequest(port, method, rawPath, headers = {}) {
  return new Promise((resolveRequest, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, method, path: rawPath, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolveRequest({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: response.headers }));
    });
    request.on('error', reject);
    request.end();
  });
}

export async function tempDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function cleanup(dir) {
  await rm(dir, { recursive: true, force: true, maxRetries: 10 });
}

const MAKE_SONG = String.raw`
import json, sys
from pathlib import Path
root = Path(sys.argv[1])
sys.path.insert(0, sys.argv[2])
import project, midi_ops
project.init_song(root, name=sys.argv[3], bpm=float(sys.argv[4]), bars=int(sys.argv[5]))
tracks = json.load(sys.stdin)
for t in tracks:
    tid = t['id']
    rel = 'midi/' + tid + '.mid'
    midi_ops.from_json(
        {'bpm': float(sys.argv[4]), 'time_signature': [4, 4], 'unit': 'beats', 'notes': t.get('notes', [])},
        root / rel,
    )
    project.add_track(
        root,
        track_id=tid,
        kind='midi',
        source=rel,
        engine=t.get('engine', {'type': 'synth', 'name': 'pluck', 'preset': None, 'params': {}}),
        gain_db=float(t.get('gain_db', 0.0)),
        pan=float(t.get('pan', 0.0)),
        fx=t.get('fx') or [],
        sends=t.get('sends') or {},
    )
print(json.dumps({'ok': True}))
`;

export async function makeSong({ python, root, name = 'demo', bpm = 120, bars = 8, tracks = [] }) {
  execFileSync(
    python,
    ['-B', '-c', MAKE_SONG, root, join(repoRoot, 'Tools'), name, String(bpm), String(bars)],
    { encoding: 'utf8', input: JSON.stringify(tracks), timeout: 60000, windowsHide: true },
  );
  return root;
}

const STUB_PROJECT = [
  'import json',
  'from pathlib import Path',
  '',
  'def load_song(song_dir):',
  '    path = Path(song_dir) / "song.json"',
  '    if not path.is_file():',
  '        raise FileNotFoundError(str(path))',
  '    return json.loads(path.read_text(encoding="utf-8"))',
  '',
  'def save_song(song_dir, data):',
  '    path = Path(song_dir) / "song.json"',
  '    path.write_text(json.dumps(data, indent=2) + "\\n", encoding="utf-8", newline="\\n")',
  '',
  'def resolve_song_asset(song_dir, rel_path):',
  '    base = Path(song_dir).resolve()',
  '    target = (base / rel_path).resolve()',
  '    if not target.is_relative_to(base):',
  '        raise ValueError("escape")',
  '    return target',
  '',
  'def get_track(song, track_id):',
  '    if track_id not in song.get("tracks", {}):',
  '        raise KeyError(track_id)',
  '    return song["tracks"][track_id]',
  '',
  'def assert_unlocked(song_dir, track_id):',
  '    return load_song(song_dir)',
  '',
  'def set_sections(song_dir, sections):',
  '    if not isinstance(sections, list):',
  '        raise ValueError("sections must be a list")',
  '    clean = []',
  '    seen = set()',
  '    for item in sections:',
  '        if not isinstance(item, dict) or not item.get("id") or item["id"] in seen:',
  '            raise ValueError("invalid section")',
  '        seen.add(item["id"])',
  '        clean.append({"id": str(item["id"]), "name": str(item.get("name", item["id"])), "start_bar": float(item["start_bar"]), "end_bar": float(item["end_bar"]), "color": item.get("color")})',
  '    clean.sort(key=lambda s: s["start_bar"])',
  '    song = load_song(song_dir)',
  '    song["sections"] = clean',
  '    save_song(song_dir, song)',
  '    return clean',
  '',
  'def undo(song_dir):',
  '    return {"action": "undo", "song": load_song(song_dir)}',
  '',
  'def redo(song_dir):',
  '    return {"action": "redo", "song": load_song(song_dir)}',
  '',
  'def restore_snapshot(song_dir, ref):',
  '    return {"commit": "stub-" + ref, "ref": ref}',
  '',
  'def git_log(song_dir, limit=15):',
  '    return ["stub-main Stub snapshot"]',
  '',
  'def current_branch(song_dir):',
  '    return "main"',
  '',
].join('\n');

const STUB_DAW = [
  'def render_song(song_dir, tag="latest", use_cache=True, encode_flac=True, measure_loudness=True, start_bar=None, end_bar=None, preroll_s=0.0):',
  '    return {',
  '        "tag": tag,',
  '        "use_cache": bool(use_cache),',
  '        "encode_flac": bool(encode_flac),',
  '        "measure_loudness": bool(measure_loudness),',
  '        "start_bar": start_bar,',
  '        "end_bar": end_bar,',
  '        "preroll_s": preroll_s,',
  '        "range": {"start_bar": start_bar, "end_bar": end_bar, "preroll_s": preroll_s},',
  '        "loudness": {"integrated_lufs": -14.0, "lra": 3.0, "true_peak_dbtp": -1.0} if measure_loudness else None,',
  '    }',
  '',
].join('\n');

export async function makeStubEngine(root) {
  const tools = join(root, 'Tools');
  await mkdir(tools, { recursive: true });
  await writeFile(join(tools, 'paw.py'), '# stub engine\n', 'utf8');
  await writeFile(join(tools, 'midi_ops.py'), '# stub midi_ops\n', 'utf8');
  await writeFile(join(tools, 'project.py'), STUB_PROJECT, 'utf8');
  await writeFile(join(tools, 'daw.py'), STUB_DAW, 'utf8');
  return root;
}

export async function makeStubSong(root, extra = {}) {
  await mkdir(root, { recursive: true });
  const song = {
    schema_version: 1,
    name: 'stub',
    bpm: 120.0,
    time_signature: [4, 4],
    key: 'C',
    bars: 8,
    loop: { enabled: false, start_bar: 0, end_bar: null, tail_wrap_s: 2.0 },
    sections: [],
    returns: { room: { chain: 'builtin:room', gain_db: 0.0 } },
    master: { gain_db: 0.0, ceiling_db: -1.0, tail_pad_s: 2.0, sidechain: null },
    tracks: {},
    ...extra,
  };
  await writeFile(join(root, 'song.json'), JSON.stringify(song, null, 2) + '\n', 'utf8');
  return root;
}

export function startMcp({ mcpData, env, args }) {
  const script = join(pluginRoot, 'miniapp', 'node', 'pawmusic-mcp.mjs');
  const child = spawn(process.execPath, args ?? [script], {
    env: { ...process.env, PAWMUSIC_STUDIO_DATA: mcpData, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = pending.get(message.id);
      if (entry) {
        pending.delete(message.id);
        entry.resolve(message);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', () => {});
  return {
    request(method, params) {
      const id = nextId++;
      // Studio routes these mix actions to its 30-minute render worker in server.mjs.
      // An earlier client timeout leaves that worker running through the following test.
      const rendering = method === 'tools/call' && params?.name === 'studio_action'
        && ['tools.masters', 'tools.measure', 'get.tools.measure', 'tools.try', 'tools.suggest'].includes(params.arguments?.action);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('MCP request timed out: ' + method));
        }, rendering ? 1860000 : 120000);
        pending.set(id, {
          resolve: (message) => {
            clearTimeout(timer);
            resolve(message);
          },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    async close() {
      child.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            /* already gone */
          }
          resolve();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

export async function dashboard(port) {
  const cookie = await dashboardCookie(port);
  const call = async (method, path, body, extra = {}) => {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method, redirect: 'error',
      headers: { cookie, 'sec-fetch-site': 'same-origin', ...(body ? { 'content-type': 'application/json' } : {}), ...extra },
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.json();
  };
  let stop = false;
  let answer = () => ({});
  const seen = [];
  const loop = (async () => {
    while (!stop) {
      const request = await call('GET', '/api/session/next');
      if (request.id) {
        seen.push({ type: request.type, body: request.body });
        await call('POST', '/api/session/reply', { id: request.id, result: answer(request) });
      } else await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  await call('GET', '/api/session/next');
  return { seen, call, answer: (fn) => { answer = fn; }, close: async () => { stop = true; await loop; } };
}
