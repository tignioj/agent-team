import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseTools } from '../server/tool-definitions.js';

const base = { tenant_id: 'tenant', space_id: 'team', kind: 'api', id: 'read', mode: 'read', url: 'https://example.test/tool' };

test('工具配置中拼错的角色、未声明的字段和重复 ID 均不可调用，其他空间独立', () => {
  const bad = [
    { role: ['owner'] }, { roles: null }, { roles: ['owner', 'viewer'] }, { roles: ['editor', 'editor'] },
    { roles: [] }, { operation: 'a' }, { token_env: 1 }, { name: false }, { allow_model: 'false' },
    { allow_model: true, mode: 'write' }, { kind: 'mcp' }, { url: 'https://example.test/?id=1' },
  ];
  for (const change of bad) {
    const result = parseTools(JSON.stringify([{ ...base, ...change }]));
    assert.equal(result.tools.length, 0);
    assert.equal(result.errors.length, 1);
  }
  const result = parseTools(JSON.stringify([base, { ...base, role: 'admin' }, { ...base, space_id: 'other' }]));
  assert.deepEqual(result.tools.map(t => t.entry.space_id), ['other']);
  assert.equal(result.errors.length, 2);
  assert.equal(parseTools('invalid').tools.length, 0);
});

test('文档配置可离线校验，缺少凭据和非法定义均使命令失败且不回显输入', () => {
  const run = env => spawnSync(process.execPath, ['scripts/check-tools.js'], { encoding: 'utf8', env });
  const json = readFileSync('docs/tools.md', 'utf8').split('```json')[1].split('```')[0];
  const config = { AGENT_TOOLS: json, PILOT_READ_TOKEN: 'fixture-a', PILOT_WRITE_TOKEN: 'fixture-b' };
  const ok = run(config);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /读取 1 项 · 写入 1 项/);
  assert.doesNotMatch(ok.stdout + ok.stderr, /fixture|TOKEN|example\.org/);
  for (const AGENT_TOOLS of [json, 'fixture-malformed', JSON.stringify([{ ...base, 'fixture-secret': 1 }])]) {
    const failure = run({ AGENT_TOOLS });
    assert.equal(failure.status, 1);
    assert.doesNotMatch(failure.stderr, /fixture|TOKEN|example\.org/);
  }
});
