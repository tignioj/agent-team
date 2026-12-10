import express from 'express';
import { resolve } from 'node:path';
import { createApp } from './app.js';
import { processNextJob } from './resources.js';

const app = createApp();
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3100);
if (process.argv.includes('--dev')) {
  const { createServer } = await import('vite');
  const vite = await createServer({
    root: resolve('client'),
    server: {
      middlewareMode: true,
      fs: { allow: [resolve('client'), resolve('node_modules')] },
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

app.listen(port, host, () => console.log('同域已启动 http://' + host + ':' + port));
setInterval(() => {
  try {
    processNextJob();
  } catch (error) {
    console.error('导出任务失败', error);
  }
}, 1000).unref();
