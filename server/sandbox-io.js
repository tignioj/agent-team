import { fail } from './core.js';
import providers from './sandbox-providers.js';

// File jobs always use a new, non-reusable guest. No caller path is ever
// joined with a host directory or passed in the Docker command line.
export async function runWithFiles(run, script, signal, verify) {
  const { provider } = run.sandbox;
  const { handle } = run.lease;
  const execute = code => {
    signal.throwIfAborted();
    verify();
    return providers.runScript(provider, handle, code, signal);
  };
  if (run.files.input) {
    const data = Buffer.from(run.files.input.content).toString('base64');
    const setup = await execute(`import base64
with open("${run.files.input.name}", "xb") as uploaded:
    uploaded.write(base64.b64decode("${data}"))`);
    if (setup.exitCode) fail(424, '无法在临时沙箱中准备输入文件');
  }
  const result = await execute(script);
  if (result.exitCode) return result;
  if (run.files.output === 'stdout') {
    run.outputText = result.stdout;
  } else {
    const capture = await execute(`import os, stat, base64
fd = os.open("${run.files.output}", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
with os.fdopen(fd, "rb") as f:
    if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
        raise ValueError()
    data = f.read(20481)
    if len(data) > 20480:
        raise ValueError()
    print(base64.b64encode(data).decode("ascii"))`);
    if (capture.exitCode !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(capture.stdout.trim())) {
      fail(424, '未找到指定的输出文件或文件超过 20 KB');
    }
    try {
      const bytes = Buffer.from(capture.stdout.trim(), 'base64');
      if (bytes.length > 20480) throw new Error();
      run.outputText = new TextDecoder('utf8', { fatal: true }).decode(bytes);
    } catch { fail(424, '输出文件必须是 20 KB 以内的 UTF-8 文本'); }
  }
  if (!run.outputText.trim() || /[\0-\x08\x0b\x0c\x0e-\x1f]/.test(run.outputText)) {
    fail(424, '未检测到可保存的文本输出');
  }
  return result;
}
