import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fail } from './core.js';

const worker = readFileSync(new URL('./runtime/report.cjs', import.meta.url), 'utf8') + '\nmodule.exports.start();';
// The container has only loopback. Docker exec transports JSON on stdin/stdout
// so neither the data nor the query appears in arguments, logs or a host file.
const client = `
  let body = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) body += chunk;
  const response = await fetch('http://127.0.0.1:8080/', {
    method: 'POST', body, signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) process.exit(1);
  process.stdout.write(await response.text());
`;

function docker(args, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFile('docker', args, { timeout: 12000, maxBuffer: 1024 * 1024 },
      (err, output) => err ? reject(err) : resolve(output.trim()));
    child.stdin.on('error', reject);
    child.stdin.end(input);
  });
}

const name = id => 'team-app-' + id;

async function queryApp(id, input) {
  try {
    const response = await docker([
      'exec', '-i', name(id), '/usr/local/bin/node', '--input-type=module', '-e', client,
    ], JSON.stringify(input));
    return JSON.parse(response);
  } catch {
    fail(424, '应用未响应，请联系来源空间所有者检查 Docker 或重新部署');
  }
}

async function startApp(id, hash) {
  const ref = process.env.APP_IMAGE || 'node:24-bookworm-slim';
  if (ref !== 'node:24-bookworm-slim' && !/^(node@)?sha256:[a-f0-9]{64}$/.test(ref)) {
    fail(424, 'APP_IMAGE 须为已核验的 Node 镜像摘要');
  }
  try {
    const image = await docker(['image', 'inspect', '--format={{.Id}}', ref]);
    if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw Error();
    const env = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'FTP_PROXY']
      .flatMap(key => ['--env', key + '=', '--env', key.toLowerCase() + '=']);
    await docker([
      'run', '-d', '--rm', '--pull=never', '--name', name(id), '--label', 'team.app=' + id,
      '--network=none', '--ipc=none', '--read-only', '--cap-drop=ALL', '--user=65532:65532',
      '--security-opt=no-new-privileges', '--memory=128m', '--memory-swap=128m',
      '--cpus=0.5', '--pids-limit=48', '--log-driver=none', '--no-healthcheck',
      ...env, '--entrypoint=/usr/local/bin/node', image, '-e', worker, '--', hash,
    ]);
    // An engine can acknowledge a detached start before Node is listening.
    const health = await queryApp(id, { health: true }).catch(async () => {
      await delay(300);
      return queryApp(id, { health: true });
    });
    if (health.hash !== hash) throw Error();
    return image;
  } catch {
    fail(424, '启动失败，请检查 Docker 引擎、Node 镜像和资源配额。原部署保持不变');
  }
}

async function removeApp(id) {
  try {
    await docker(['rm', '--force', name(id)]);
  } catch (error) {
    if (!error.message.includes('No such container')) throw error;
  }
}

export default { start: startApp, remove: removeApp, query: queryApp };
