// Does a song's upkeep while nobody is waiting for it: once the song has settled after an open or a change,
// in a process of its own at the lowest priority, and only while nothing renders or plays. A further change
// drops the work and that process with it.
import { constants, setPriority } from 'node:os';

export function idleRunner({ stamp, busy, worker, run, logger, settleMs = 3000, tickMs = 500 }) {
  const done = new Map();
  let song = null;
  let seen;
  let since = 0;
  let job = null;
  let timer = null;
  let checking = false;
  let closed = false;

  const drop = (why) => {
    if (!job) return;
    const dropped = job;
    job = null;
    dropped.worker.dispose();
    logger?.info('studio.idle.dropped', { songId: dropped.songId, why });
  };

  async function start(target, at) {
    const mine = { worker: worker(), songId: target.id };
    job = mine;
    try {
      await mine.worker.ensure();
      if (job !== mine) return;
      const { pid } = mine.worker.child;
      try {
        setPriority(pid, constants.priority.PRIORITY_LOW);
      } catch (error) {
        logger?.warn('studio.idle.priority_unchanged', { code: error.code });
      }
      logger?.info('studio.idle.started', { songId: target.id, pid });
      await run(mine.worker, target);
      if (job !== mine) return;
      done.set(target.id, at);
      logger?.info('studio.idle.done', { songId: target.id });
    } catch (error) {
      if (job !== mine) return;
      // A song that cannot be tidied is left until it changes.
      done.set(target.id, at);
      logger?.warn('studio.idle.failed', { songId: target.id, code: error.code });
    } finally {
      if (job === mine) job = null;
      mine.worker.dispose();
    }
  }

  async function tick() {
    const target = song;
    const now = await stamp(target);
    if (closed || target !== song) return;
    if (now !== seen) {
      seen = now;
      since = Date.now();
      drop('changed');
      return;
    }
    if (checking || (!job && (done.get(target.id) === now || Date.now() - since < settleMs))) return;
    checking = true;
    try {
      if (await busy()) {
        drop('busy');
        since = Date.now();
      } else if (!job && !closed && target === song && now === seen) void start(target, now);
    } finally {
      checking = false;
    }
  }

  return {
    drop,
    note(next) {
      if (closed) return;
      if (song?.id !== next.id || song.dir !== next.dir) {
        drop('another song');
        song = next;
        seen = undefined;
      }
      if (timer) return;
      timer = setInterval(() => void tick().catch((error) => logger?.warn('studio.idle.failed', { code: error.code })), tickMs);
      timer.unref();
    },
    dispose() {
      closed = true;
      clearInterval(timer);
      drop('closing');
    },
  };
}
