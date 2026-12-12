import { parentPort } from 'node:worker_threads';
import { startIndexing } from './indexing.js';
import { db } from './core.js';

// Retry short writer gaps in the background, without blocking shutdown on
// SQLite's long default backoff. The HTTP connection keeps its own timeout.
db.exec('PRAGMA busy_timeout=3');
const queue = startIndexing();
parentPort.on('message', command => {
  if (command === 'wake') queue.wake();
  if (command === 'stop') {
    queue.stop();
    parentPort.close();
  }
});
