import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { Writable } from 'node:stream';
import test from 'node:test';

process.env.DB_PATH = ':memory:';
const { availableProviders, createSandbox, runScript, destroySandbox } = await import('../server/sandbox-providers.js');

function configure(t, values = {}) {
  const original = process.env;
  t.after(() => { process.env = original; });
  const clean = Object.entries(original).filter(([key]) => !/^(SANDBOX_|CUBE_)/.test(key));
  process.env = { ...Object.fromEntries(clean), ...values };
}

test('accepts deployment-selected providers only, excluding insecure remote destinations', async t => {
  configure(t, { SANDBOX_DOCKER_HOST: 'tcp://host:2375', CUBE_TEMPLATE_ID: 'py',
    CUBE_API_URL: 'http://remote', CUBE_PROXY_URL: 'https://proxy' });
  assert.deepEqual(availableProviders(), []);
  await assert.rejects(createSandbox('docker', randomUUID(), 300), { status: 424 });
  await assert.rejects(createSandbox('unknown', randomUUID(), 300), { status: 424 });
  Object.assign(process.env, { SANDBOX_DOCKER: '1', SANDBOX_DOCKER_HOST: 'ssh://svc@host:22', CUBE_API_URL: 'https://api' });
  assert.deepEqual(availableProviders(), ['docker', 'remote-docker', 'cubesandbox']);
  Object.assign(process.env, { SANDBOX_IMAGE: 'busybox', CUBE_PROXY_URL: 'https://u:p@proxy' });
  assert.deepEqual(availableProviders(), []);
});

test('Docker uses fixed target, limits, stdin and a separate watchdog user for local and remote', async t => {
  configure(t, { SANDBOX_DOCKER: '1', SANDBOX_DOCKER_HOST: 'ssh://svc@host:22', CUBE_API_KEY: 'secret',
    DOCKER_HOST: 'tcp://other:2375', DOCKER_CONTEXT: 'unexpected' });
  const calls = [];
  const id = 'sha256:' + 'f'.repeat(64);
  let volume = 'null';
  let missing = false;
  t.mock.method(childProcess, 'execFile', (cmd, args, options, done) => {
    const call = { cmd, args, options, input: '' };
    calls.push(call);
    return { stdin: new Writable({
      write(chunk, _, next) { call.input += chunk; next(); },
      final(next) {
        if (args[1] === 'image') done(null, id + ' ' + volume);
        else if (args[1] === 'exec') done(null, '{"stdout":"ok","stderr":"","exitCode":0}');
        else if (args[1] === 'rm' && missing) done(new Error(), '', 'No such container');
        else done(null, 'ok');
        next();
      },
    }) };
  });
  for (const provider of ['docker', 'remote-docker']) {
    calls.length = 0;
    const key = randomUUID();
    const code = 'print("payload")';
    const handle = await createSandbox(provider, key, 60);
    assert.equal(handle, key);
    assert.deepEqual(await runScript(provider, handle, code), { stdout: 'ok', stderr: '', exitCode: 0 });
    await destroySandbox(provider, handle);
    assert.deepEqual(calls.map(c => c.args[1]), ['image', 'run', 'exec', 'kill', 'rm']);
    for (const call of calls) {
      assert.equal(call.cmd, 'docker');
      assert.equal(call.args[0], provider === 'docker' ? '--host=unix:///var/run/docker.sock' : '--host=ssh://svc@host:22');
      assert(!call.args.join(' ').includes(code));
      assert(!call.options.env.CUBE_API_KEY && !call.options.env.DOCKER_HOST && !call.options.env.DOCKER_CONTEXT);
      assert(call.options.signal instanceof AbortSignal);
    }
    const args = calls[1].args;
    for (const flag of [id, '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--pids-limit=48', '--user=65531:65531', '--rm', '--memory=256m', '--cpus=0.5', '--log-driver=none']) assert(args.includes(flag));
    assert(args.some(a => a.startsWith('--tmpfs=/tmp:')));
    assert(!args.some(a => /^--(mount|volume)/.test(a)));
    assert(calls[2].args.includes('--user=65532:65532'));
    assert.equal(calls[2].input, code);
    assert(calls[3].args.includes('--signal=USR1'));
    missing = true;
    await destroySandbox(provider, handle);
  }
  calls.length = 0;
  volume = '{"/data":{}}';
  await assert.rejects(createSandbox('docker', randomUUID(), 60), { status: 424 });
  assert(!calls.some(c => c.args[1] === 'run'));
  await assert.rejects(runScript('docker', 'other-container', 'pass'), { status: 424 });
  await assert.rejects(destroySandbox('docker', '--all'), { status: 424 });
});

async function mockCube(t) {
  const calls = [];
  const mock = { created: { sandboxID: 'abc-01', trafficAccessToken: 'restricted' },
    output: '{"type":"stdout","text":"hello"}\n{"type":"result","text":"42"}\n{"type":"number_of_executions","execution_count":1}\n' };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, method: req.method, headers: req.headers, body: body && JSON.parse(body) });
    if (req.url === '/api/sandboxes') return res.end(JSON.stringify(mock.created));
    if (req.url === '/proxy/execute') {
      if (mock.redirect) res.writeHead(307, { Location: mock.redirect });
      return res.end(mock.output);
    }
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  configure(t, { CUBE_API_URL: base + '/api/', CUBE_PROXY_URL: base + '/proxy',
    CUBE_TEMPLATE_ID: 'python', CUBE_API_KEY: 'deployer-key', CUBE_SANDBOX_DOMAIN: 'cube.test' });
  return { mock, calls, base };
}

test('CubeSandbox uses a disposable private VM, distinct control and proxy routes, and bounded NDJSON', async t => {
  const { mock, calls, base } = await mockCube(t);
  const key = randomUUID();
  const handle = await createSandbox('cubesandbox', key, 120);
  assert.equal(handle, 'abc-01');
  assert.equal(calls[0].headers['x-api-key'], 'deployer-key');
  assert.equal(calls[0].path, '/api/sandboxes');
  assert.deepEqual(calls[0].body, { templateID: 'python', timeout: 180, metadata: { session: key },
    lifecycle: { onTimeout: 'kill' }, allow_internet_access: false, network: { allowPublicTraffic: false } });
  const run = signal => runScript('cubesandbox', handle, 'print("hello")', signal);
  assert.deepEqual(await run(), { stdout: 'hello42', stderr: '', exitCode: 0 });
  assert.equal(calls[1].path, '/proxy/execute');
  assert.equal(calls[1].headers['x-api-key'], undefined);
  assert(!JSON.stringify(calls[1]).includes('deployer-key'));
  assert.equal(calls[1].headers.host, '49999-abc-01.cube.test');
  assert.equal(calls[1].headers['e2b-traffic-access-token'], 'restricted');
  assert.deepEqual(calls[1].body, { language: 'python', code: 'print("hello")' });
  mock.output = '{"type":"stderr","text":"log: "}\n{"type":"error","name":"ValueError","value":"bad"}';
  assert.deepEqual(await run(), { stdout: '', stderr: 'log: ValueError: bad', exitCode: 1 });
  for (const output of ['', 'invalid', JSON.stringify({ type: 'stdout', text: 'x'.repeat(32769) }), 'x'.repeat(524289)]) {
    mock.output = output;
    await assert.rejects(run(), { status: 424 });
  }
  mock.redirect = base + '/other';
  await assert.rejects(run(), { status: 424 });
  assert(!calls.some(c => c.path === '/other'));
  const count = calls.length;
  await assert.rejects(run(AbortSignal.abort()), { status: 424 });
  assert.equal(calls.length, count);
  await destroySandbox('cubesandbox', handle);
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.equal(calls.at(-1).path, '/api/sandboxes/abc-01');
  assert.equal(calls.at(-1).headers['x-api-key'], 'deployer-key');
  assert.equal(calls.at(-1).headers['e2b-traffic-access-token'], undefined);
  await assert.rejects(run(), { status: 424 });
  assert.equal(calls.length, count + 1);
});

test('CubeSandbox fails closed when private traffic is unavailable or handle is unsafe', async t => {
  const { mock, calls } = await mockCube(t);
  const create = () => createSandbox('cubesandbox', randomUUID(), 120);
  delete mock.created.trafficAccessToken;
  await assert.rejects(create(), { status: 424 });
  assert.equal(calls.at(-1).method, 'DELETE');
  mock.created.sandboxID = '../bad';
  await assert.rejects(create(), { status: 424 });
  assert.equal(calls.length, 3);
});

test('Docker on Linux keeps files local to one disposable session and reports Python errors',
  { skip: process.env.SANDBOX_DOCKER_TEST !== '1' }, async t => {
    configure(t, { SANDBOX_DOCKER: '1', SANDBOX_DOCKER_SOCKET: process.env.SANDBOX_DOCKER_SOCKET || '/var/run/docker.sock' });
    const first = await createSandbox('docker', randomUUID(), 60);
    t.after(() => destroySandbox('docker', first));
    const second = await createSandbox('docker', randomUUID(), 60);
    t.after(() => destroySandbox('docker', second));
    const result = await runScript('docker', first, `
import os, pathlib, socket
assert os.getuid() == 65532
assert not os.access('/', os.W_OK)
assert {n for i,n in socket.if_nameindex() if int(open('/sys/class/net/' + n + '/flags').read(), 16) & 1} == {'lo'}
pathlib.Path('temporary').write_text('ok')
print('准备完成')
`);
    assert.deepEqual(result, { stdout: '准备完成\n', stderr: '', exitCode: 0 });
    const read = "print(open('temporary').read())";
    assert.equal((await runScript('docker', first, read)).stdout, 'ok\n');
    const spawned = await runScript('docker', first, `
import subprocess, sys
for detach in (False, True):
    p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], start_new_session=detach)
    print(p.pid)
`);
    assert.match(spawned.stdout, /^\d+\n\d+\n$/);
    const check = "import os; print(any(os.path.exists('/proc/' + pid) for pid in " + JSON.stringify(spawned.stdout.trim().split('\n')) + "))";
    assert.equal((await runScript('docker', first, check)).stdout, 'False\n');
    const other = await runScript('docker', second, read);
    assert.equal(other.exitCode, 1);
    assert.match(other.stderr, /FileNotFoundError/);
    await destroySandbox('docker', first);
    await assert.rejects(runScript('docker', first, read), { status: 424 });
  });
