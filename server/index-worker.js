import { parentPort } from 'node:worker_threads';
import { startIndexing } from './indexing.js';

const stop = startIndexing();
parentPort.once('message', stop);
