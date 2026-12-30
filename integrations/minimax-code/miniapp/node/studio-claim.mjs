// One Studio per data folder. A published Studio holds a name the operating system gives to one process at a
// time and takes back when that process ends, so nothing is left to clean up after a crash.
import { createHash } from 'node:crypto';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function listen(name) {
  return new Promise((resolve) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', (error) => resolve({ error }));
    server.listen(name, () => resolve({ server }));
  });
}

const answers = (name) => new Promise((resolve) => {
  const socket = connect(name, () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
});

// Returns the release, or nothing when another living Studio holds this data folder.
export async function claimStudio(dataDir, platform = process.platform) {
  await mkdir(dataDir, { recursive: true });
  const folder = await realpath(dataDir);
  const key = createHash('sha256').update(platform === 'win32' ? folder.toLowerCase() : folder).digest('hex').slice(0, 32);
  // Windows pipes and Linux abstract sockets leave no file. Elsewhere a socket file of a dead process stays.
  const name = platform === 'win32' ? '\\\\.\\pipe\\pawmusic-studio-' + key
    : platform === 'linux' ? '\0pawmusic-studio-' + key : join(tmpdir(), 'paw-' + key + '.sock');
  let held = await listen(name);
  if (held.error?.code === 'EADDRINUSE' && platform !== 'win32' && platform !== 'linux' && !(await answers(name))) {
    await rm(name, { force: true });
    held = await listen(name);
  }
  if (held.error?.code === 'EADDRINUSE') return undefined;
  // A system that refuses the name altogether must not keep Studio from opening.
  if (held.error) return () => {};
  held.server.unref();
  return () => held.server.close();
}
