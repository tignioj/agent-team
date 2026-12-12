import { EventEmitter } from 'node:events';

// Hints only. SQLite owns the queue, including after a rollback, a crash
// or a worker restart. Notify after the synchronous transaction has ended.
export const queued = new EventEmitter();
const pending = new Set();
export function wakeQueue(name) {
  if (!queued.listenerCount(name) || pending.has(name)) return;
  pending.add(name);
  queueMicrotask(() => {
    pending.delete(name);
    queued.emit(name);
  });
}

export function isSqliteBusy(error) {
  return error.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 255);
}

// One transaction per turn. A burst may wake an idle queue but must not
// bypass the pause between jobs or turn lock contention into a spin loop.
export function startQueue(next, label, idle = 1000) {
  let timer, waiting = false, stopped = false, retries = 0;
  function poll() {
    if (stopped) return;
    let delay = idle;
    waiting = false;
    try {
      if (next()) delay = 10;
      else waiting = true;
      retries = 0;
    } catch (error) {
      // A few milliseconds is enough to catch gaps between interactive
      // transactions. Slow down if a long-running writer keeps the lock.
      if (isSqliteBusy(error)) delay = ++retries < 100 ? 4 : 100;
      else console.error(label, error);
    }
    if (!stopped) timer = setTimeout(poll, delay).unref();
  }
  timer = setTimeout(poll, 0).unref();
  return {
    wake() {
      if (!waiting || stopped) return;
      waiting = false;
      clearTimeout(timer);
      timer = setTimeout(poll, 0).unref();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
