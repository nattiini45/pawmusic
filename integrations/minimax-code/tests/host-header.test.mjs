import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { connect } from 'node:net';
import { after, before, test } from 'node:test';
import { cleanup, repoRoot, startStudio, tempDir } from './_harness.mjs';

let studio;
let dataDir;

before(async () => {
  dataDir = await tempDir('studio-host-');
  studio = await startStudio({ dataDir, engine: repoRoot });
});

after(async () => {
  if (studio) await studio.close();
  if (dataDir) await cleanup(dataDir);
});

// A raw socket, so the header lines arrive exactly as written.
function send(path, lines, version = '1.1') {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = connect(studio.port, '127.0.0.1', () => {
      socket.write(['GET ' + path + ' HTTP/' + version, ...lines, 'Connection: close', '', ''].join('\r\n'));
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => resolve(Number(Buffer.concat(chunks).toString('latin1').split(' ')[1])));
  });
}

const local = () => '127.0.0.1:' + studio.port;

test('one Host line naming this listener is accepted, however its name is spelled', async () => {
  for (const line of ['Host: ' + local(), 'host: ' + local(), 'HOST: localhost:' + studio.port]) {
    assert.equal(await send('/dashboard', [line]), 200, line);
  }
  assert.equal(await send('/api/config', ['Host: ' + local()]), 401);
});

test('a repeated Host line is refused, even with the same value or another spelling', async () => {
  const cases = [
    ['Host: ' + local(), 'Host: other.invalid'],
    ['Host: other.invalid', 'Host: ' + local()],
    ['Host: ' + local(), 'Host: ' + local()],
    ['Host: ' + local(), 'hOST: ' + local()],
    ['host: ' + local(), 'HOST: other.invalid'],
  ];
  for (const lines of cases) {
    assert.equal(await send('/dashboard', lines), 403, lines.join(' | '));
  }
});

test('a foreign, portless or wrong-port Host is refused', async () => {
  for (const host of ['other.invalid', 'other.invalid:' + studio.port, '127.0.0.1', 'localhost:3']) {
    assert.equal(await send('/dashboard', ['Host: ' + host]), 403, host);
  }
});

test('a request without Host is refused', async () => {
  // Node answers this itself on HTTP/1.1; HTTP/1.0 reaches Studio's own check.
  assert.equal(await send('/dashboard', []), 400);
  assert.equal(await send('/dashboard', [], '1.0'), 403);
});

// Some app runtimes that embed Node leave its private header counter ahead of
// rawHeaders, so reading headersDistinct throws there. Reproduce that state by
// building headers first and then dropping one unrelated line.
test('pages load and the Host check holds when headersDistinct throws', async (t) => {
  const emit = Server.prototype.emit;
  const failures = [];
  t.mock.method(Server.prototype, 'emit', function (name, ...args) {
    if (name === 'request') {
      const [request] = args;
      void request.headers;
      const spare = request.rawHeaders.indexOf('X-Spare');
      if (spare >= 0) request.rawHeaders.splice(spare, 2);
      try {
        void request.headersDistinct;
      } catch (error) {
        failures.push(error.message);
      }
      // The getter keeps what it built before throwing; clear it so Studio reads it fresh.
      request.headersDistinct = undefined;
    }
    return emit.call(this, name, ...args);
  });
  const spare = 'X-Spare: 1';
  assert.equal(await send('/dashboard', ['Host: ' + local(), spare]), 200);
  assert.equal(await send('/api/config', ['Host: ' + local(), spare]), 401);
  assert.equal(await send('/dashboard', ['Host: ' + local(), 'host: ' + local(), spare]), 403);
  assert.equal(await send('/dashboard', ['Host: other.invalid', spare]), 403);
  assert.equal(failures.length, 4, 'headersDistinct must throw on every request above');
  for (const message of failures) assert.match(message, /reading 'toLowerCase'/);
});
