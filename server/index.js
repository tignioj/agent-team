// Must evaluate before app.js or any module that opens the application DB.
import './service-lock.js';
import { databasePath } from './database-path.js';
import { startIndexing } from './indexing.js';
import express from 'express';
import { Worker } from 'node:worker_threads';
import { basename, dirname, resolve } from 'node:path';
import { createApp } from './app.js';
import { startSourceSync } from './connectors.js';
import { processNextJob } from './resources.js';
import { queued, startQueue } from './job-queue.js';
import { startSandboxCleanup } from './sandbox.js';
import { recoverInterruptedRuns } from './agent-activity.js';
import { expireToolCalls } from './tools.js';

const app = createApp();
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3100);
let vite;
if (process.argv.includes('--dev')) {
  const { createServer } = await import('vite');
  vite = await createServer({
    root: resolve('client'),
    server: {
      middlewareMode: true,
      fs: { allow: [resolve('client'), resolve('shared'), resolve('node_modules')] },
    },
  });
  app.use(vite.middlewares);
} else {
  const assets = resolve('dist/assets');
  app.use(express.static('dist', {
    setHeaders(res, file) {
      // Only Vite's fingerprinted, data-free assets survive a release.
      // Revalidate HTML so the next navigation discovers the new filenames.
      const versioned = dirname(file) === assets && /-[a-zA-Z0-9_-]{8}\.(css|m?js)$/.test(basename(file));
      res.set('Cache-Control', versioned ? 'public, max-age=31536000, immutable' : 'no-cache');
      res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    },
  }));
}

const timers = [];
let stopping = false, worker, restart, indexQueue, exportQueue;

function wakeIndex() {
  if (worker) worker.postMessage('wake');
  else indexQueue?.wake();
}

function startWorker() {
  worker = new Worker(new URL('./index-worker.js', import.meta.url));
  worker.on('error', err => console.error('知识库后台线程异常', err));
  worker.once('exit', () => {
    worker = null;
    if (!stopping) restart = setTimeout(startWorker, 3000).unref();
  });
  worker.unref();
}

const server = app.listen(port, host, error => {
  if (error) throw error;
  if (stopping) return;
  recoverInterruptedRuns();
  expireToolCalls();
  timers.push(setInterval(() => {
    try { expireToolCalls(); } catch (error) { console.error('清理过期工具请求失败', error); }
  }, 60000).unref(), startSandboxCleanup(), startSourceSync());
  exportQueue = startQueue(processNextJob, '导出任务失败');
  queued.on('export', exportQueue.wake);
  // An in-memory database is process-local. Only the file-backed service
  // starts an indexing worker with its own connection.
  if (databasePath === ':memory:') indexQueue = startIndexing();
  else startWorker();
  queued.on('index', wakeIndex);
  console.log('同域已启动 http://' + host + ':' + server.address().port);
});

function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  timers.forEach(clearInterval);
  clearTimeout(restart);
  queued.off('index', wakeIndex);
  if (exportQueue) queued.off('export', exportQueue.wake);
  exportQueue?.stop();
  indexQueue?.stop();
  if (worker) {
    worker.ref();
    worker.postMessage('stop');
  }
  vite?.close().catch(error => console.warn('开发服务关闭失败', error));
  // The event loop exits naturally after active HTTP requests and workers
  // finish. Keep the instance lock until then, including on timeout.
  setTimeout(() => {
    console.error('等待服务停止超时，未完成的任务将在下次启动时恢复');
    process.exit(1);
  }, 10000).unref();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
