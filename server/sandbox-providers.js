import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { fail } from './core.js';

const imageTag = 'python:3.13-slim-bookworm';
const outputBytes = 32 * 1024;
const validKey = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const validCubeId = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,56}$/;
const cubeTokens = new Map();

function dockerHost(provider) {
  if (provider === 'docker') {
    const socket = process.env.SANDBOX_DOCKER_SOCKET || '/var/run/docker.sock';
    if (socket.startsWith('/')) return 'unix://' + socket;
  }
  if (provider === 'remote-docker') {
    const host = process.env.SANDBOX_DOCKER_HOST;
    if (/^ssh:\/\/(?:[\w.][\w.-]*@)?[a-zA-Z0-9][a-zA-Z0-9.-]*(?::\d{1,5})?$/.test(host) && URL.parse(host)) return host;
  }
}

function endpoint(value) {
  const url = URL.parse(value ?? '');
  if (!url || url.username || url.password || url.search || url.hash) return;
  if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    return url.href.replace(/\/$/, '');
  }
}

function domain() {
  return process.env.CUBE_SANDBOX_DOMAIN || 'cube.app';
}

export function availableProviders() {
  const enabled = [];
  const image = process.env.SANDBOX_IMAGE || imageTag;
  if (image === imageTag || /^(python@)?sha256:[a-f0-9]{64}$/.test(image)) {
    if (process.env.SANDBOX_DOCKER === '1' && dockerHost('docker')) enabled.push('docker');
    if (dockerHost('remote-docker')) enabled.push('remote-docker');
  }
  if (endpoint(process.env.CUBE_API_URL) && endpoint(process.env.CUBE_PROXY_URL) &&
      process.env.CUBE_TEMPLATE_ID?.trim() && /^[a-zA-Z0-9.-]+$/.test(domain())) enabled.push('cubesandbox');
  return enabled;
}

function docker(provider, args, signal, input = '') {
  const host = dockerHost(provider);
  if (!host) fail(424, '请检查 Docker 沙箱配置');
  // Never inherit a different Docker context, daemon, proxy or application credentials.
  const { PATH, HOME, USER, SSH_AUTH_SOCK, TMPDIR } = process.env;
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile('docker', ['--host=' + host, ...args], {
      env: { PATH, HOME, USER, SSH_AUTH_SOCK, TMPDIR }, signal,
      killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
    }, (err, stdout, stderr) => {
      if (err && !(args[0] === 'rm' && /No such container/.test(stderr))) reject(err);
      else resolve(stdout.trim());
    });
    child.stdin.on('error', reject);
    child.stdin.end(input);
  });
}

// PID 1 runs under a different UID from the script. Even if the server dies,
// the watchdog exits and --rm disposes of the container and its tmpfs.
const watchdog = `
import os, signal, sys
signal.signal(signal.SIGCHLD, signal.SIG_IGN)
signal.signal(signal.SIGALRM, lambda *_: os._exit(0))
signal.signal(signal.SIGUSR1, lambda *_: signal.alarm(int(sys.argv[1])))
signal.alarm(int(sys.argv[1]))
while True:
    signal.pause()
`;

// Separate Python output from Docker/SSH diagnostics. Only the fixed launcher
// appears in argv. The payload is piped to the interpreter inside the container.
// The lease serializes runs and Docker isolates /proc. Clean up even processes
// that started a new session. If cleanup fails, the server retires the lease.
const launcher = `
import json, os, signal, subprocess, sys, tempfile, time
def stop_workers():
    for _ in range(20):
        remaining = False
        for pid in os.listdir('/proc'):
            if not pid.isdigit() or int(pid) in (1, os.getpid()):
                continue
            try:
                if os.stat('/proc/' + pid).st_uid != os.getuid():
                    raise RuntimeError('unexpected worker')
                os.kill(int(pid), signal.SIGKILL)
                remaining = True
            except (ProcessLookupError, FileNotFoundError):
                pass
        if not remaining:
            return
        time.sleep(0.01)
    raise RuntimeError('worker cleanup failed')

def read(stream):
    stream.seek(0)
    return stream.read(${outputBytes} + 1).decode('utf-8', errors='replace')
with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
    p = subprocess.run([sys.executable, '-I', '-u', '-'], stdout=out, stderr=err, timeout=15)
    stop_workers()
    print(json.dumps(dict(stdout=read(out), stderr=read(err), exitCode=p.returncode)))
`;

function container(key) {
  if (!validKey.test(key)) fail(424, '沙箱标识无效');
  return 'team-sandbox-' + key;
}

async function createDocker(provider, key, timeout, signal) {
  const name = container(key);
  const image = await docker(provider, ['image', 'inspect', '--format={{.Id}} {{json (index .Config "Volumes")}}',
    process.env.SANDBOX_IMAGE || imageTag], signal);
  if (!/^sha256:[a-f0-9]{64} (null|\{\})$/.test(image)) fail(424, '沙箱镜像无效或带有持久卷');
  const clearProxy = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'FTP_PROXY']
    .flatMap(k => ['--env', k + '=', '--env', k.toLowerCase() + '=']);
  await docker(provider, [
    'run', '-d', '--rm', '--pull=never', '--name', name, '--label', 'team.sandbox=' + key,
    '--network=none', '--ipc=none', '--read-only', '--cap-drop=ALL', '--user=65531:65531',
    '--security-opt=no-new-privileges', '--memory=256m', '--memory-swap=256m', '--cpus=0.5',
    '--pids-limit=48', '--ulimit=core=0:0', '--log-driver=none', '--no-healthcheck',
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777', '--workdir=/tmp',
    ...clearProxy, '--entrypoint=/usr/local/bin/python3', image.split(' ')[0], '-I', '-c', watchdog, String(timeout),
  ], signal);
  return key;
}

// Use node:http to route a fixed CubeProxy endpoint with a virtual Host header.
// No redirects, URLs from the create response or caller-selected destinations.
async function cube(method, path, signal, payload, handle) {
  const base = endpoint(handle ? process.env.CUBE_PROXY_URL : process.env.CUBE_API_URL);
  if (!base) fail(424, '请检查 CubeSandbox 配置');
  const headers = { 'Content-Type': 'application/json' };
  // The proxy can forward request headers into the guest. Never send the
  // control plane credential (or any shared API key) down that route.
  if (handle) {
    if (!cubeTokens.has(handle)) fail(424, '沙箱已失效');
    headers.Host = '49999-' + handle + '.' + domain();
    headers['e2b-traffic-access-token'] = cubeTokens.get(handle);
  } else if (process.env.CUBE_API_KEY) {
    headers['X-API-Key'] = process.env.CUBE_API_KEY;
  }
  const url = new URL(base + path);
  const transport = url.protocol === 'https:' ? https : http;
  const response = await new Promise((resolve, reject) => {
    const request = transport.request(url, { method, signal, headers, servername: url.hostname }, resolve);
    request.on('error', reject);
    request.end(payload && JSON.stringify(payload));
  });
  if (method === 'DELETE' && response.statusCode === 404) {
    response.destroy();
    return;
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.destroy();
    fail(424, 'CubeSandbox 服务请求失败');
  }
  const parts = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 512 * 1024) fail(424, '沙箱响应过大');
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString('utf8');
}

async function createCube(key, timeout, signal) {
  const data = JSON.parse(await cube('POST', '/sandboxes', signal, {
    templateID: process.env.CUBE_TEMPLATE_ID, timeout, metadata: { session: key },
    lifecycle: { onTimeout: 'kill' }, allow_internet_access: false, network: { allowPublicTraffic: false },
  }));
  const handle = data.sandboxID;
  if (typeof handle !== 'string' || !validCubeId.test(handle) || cubeTokens.has(handle)) fail(424, '沙箱标识无效');
  if (typeof data.trafficAccessToken !== 'string' || !data.trafficAccessToken) {
    await destroySandbox('cubesandbox', handle).catch(() => {});
    fail(424, 'CubeSandbox 未返回访问令牌');
  }
  cubeTokens.set(handle, data.trafficAccessToken);
  return handle;
}

async function runCube(handle, script, signal) {
  // Cube renews idle timeout on inbound traffic forwarded to mapped ports,
  // including Jupyter's port 49999. Control plane reads alone do not renew it.
  const raw = await cube('POST', '/execute', signal, { language: 'python', code: script }, handle);
  const result = { stdout: '', stderr: '', exitCode: 0 };
  let received = false;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === 'stdout' || event.type === 'stderr' || event.type === 'result') {
      if (typeof event.text !== 'string') fail(424, '沙箱输出格式无效');
      result[event.type === 'stderr' ? 'stderr' : 'stdout'] += event.text;
    } else if (event.type === 'error') {
      result.stderr += [event.name, event.value].filter(Boolean).join(': ');
      result.exitCode = 1;
    } else if (event.type !== 'number_of_executions') continue;
    received = true;
  }
  if (!received) fail(424, '沙箱响应无效');
  return result;
}

function deadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function createSandbox(provider, key, idleSeconds, signal) {
  if (!availableProviders().includes(provider) || !validKey.test(key) ||
      !Number.isSafeInteger(idleSeconds) || idleSeconds < 1) fail(424, '沙箱未配置或参数无效');
  // A lease can be claimed just before idle expiry. Allow for model generation
  // (30 s) plus execution (20 s) while the server excludes busy leases from cleanup.
  const ttl = idleSeconds + 60;
  const limit = deadline(signal, 25_000);
  try {
    limit.throwIfAborted();
    if (provider === 'cubesandbox') return await createCube(key, ttl, limit);
    return await createDocker(provider, key, ttl, limit);
  } catch {
    if (provider !== 'cubesandbox') await destroySandbox(provider, key).catch(() => {});
    fail(424, '创建沙箱失败，请检查服务连接、镜像或模板');
  }
}

export async function runScript(provider, handle, script, signal) {
  if (!availableProviders().includes(provider)) fail(424, '沙箱服务不可用');
  const limit = deadline(signal, 20_000);
  try {
    limit.throwIfAborted();
    let output;
    if (provider === 'cubesandbox') {
      output = await runCube(handle, script, limit);
    } else {
      const name = container(handle);
      output = JSON.parse(await docker(provider, ['exec', '-i', '--user=65532:65532', name,
        '/usr/local/bin/python3', '-I', '-c', launcher], limit, script));
      await docker(provider, ['kill', '--signal=USR1', name], limit);
    }
    const { stdout, stderr, exitCode } = output;
    if (!Number.isInteger(exitCode) || typeof stdout !== 'string' || typeof stderr !== 'string' ||
        Buffer.byteLength(stdout) > outputBytes || Buffer.byteLength(stderr) > outputBytes) fail(424, '脚本输出过大');
    return { stdout, stderr, exitCode };
  } catch {
    fail(424, '沙箱执行失败，请检查执行时长、输出大小和服务状态');
  }
}

export async function destroySandbox(provider, handle) {
  const limit = AbortSignal.timeout(8_000);
  try {
    if (provider === 'cubesandbox') {
      if (typeof handle !== 'string' || !validCubeId.test(handle)) fail(424, '沙箱标识无效');
      cubeTokens.delete(handle);
      await cube('DELETE', '/sandboxes/' + handle, limit);
    } else {
      await docker(provider, ['rm', '--force', container(handle)], limit);
    }
  } catch {
    fail(424, '清理沙箱失败');
  }
}

export default { availableProviders, createSandbox, runScript, destroySandbox };
