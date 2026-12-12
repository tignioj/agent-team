import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A real, disposable single-instance service. Never inherit deployment
// credentials, configured connectors, an existing database or a fixed port.
export async function instance(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-team-test-'));
  let child;
  async function stop(signal = 'SIGTERM') {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'exit');
    child.kill(signal);
    return await closed;
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const path = join(dir, 'team.sqlite');
  async function start(options = {}) {
    await stop();
    child = spawn(process.execPath, ['server/index.js'], {
      env: { ...options, DB_PATH: path, HOST: '127.0.0.1', PORT: '0' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const [data] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) });
    return data.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  }
  return Object.assign(start, { path, stop });
}
