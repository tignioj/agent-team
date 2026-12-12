import express from 'express';
import { Worker } from 'node:worker_threads';
import { resolve } from 'node:path';
import { createApp } from './app.js';
import { startSourceSync } from './connectors.js';
import { processNextJob } from './resources.js';
import { startSandboxCleanup } from './sandbox.js';
import { recoverInterruptedRuns } from './agent-activity.js';
import { expireToolCalls } from './tools.js';

const app = createApp();
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3100);
if (process.argv.includes('--dev')) {
  const { createServer } = await import('vite');
  const vite = await createServer({
    root: resolve('client'),
    server: {
      middlewareMode: true,
      fs: { allow: [resolve('client'), resolve('shared'), resolve('node_modules')] },
    },
  });
  app.use(vite.middlewares);
} else {
  app.use(express.static('dist', {
    setHeaders(res) {
      res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    },
  }));
}

const server = app.listen(port, host, () => {
  recoverInterruptedRuns();
  expireToolCalls();
  setInterval(() => {
    try { expireToolCalls(); } catch (error) { console.error('清理过期工具请求失败', error); }
  }, 60000).unref();
  startSandboxCleanup();
  startSourceSync();
  console.log('同域已启动 http://' + host + ':' + server.address().port);
});
// A worker owns a separate connection to the same SQLite file. An in-memory
// database is process-local, so keep its development queue on this connection.
if (process.env.DB_PATH === ':memory:') {
  const { startIndexing } = await import('./indexing.js');
  startIndexing();
} else {
  function startWorker() {
    const worker = new Worker(new URL('./index-worker.js', import.meta.url));
    worker.on('error', err => console.error('知识库后台线程异常', err));
    worker.once('exit', () => setTimeout(startWorker, 3000).unref());
    worker.unref();
  }
  startWorker();
}
setInterval(() => {
  try {
    processNextJob();
  } catch (error) {
    console.error('导出任务失败', error);
  }
}, 1000).unref();
