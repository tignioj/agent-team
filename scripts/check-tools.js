import { parseTools } from '../server/tool-definitions.js';

const { tools, errors } = parseTools(process.env.AGENT_TOOLS || '[]');
for (const { entry, index } of tools) {
  if (entry.token_env && !process.env[entry.token_env]) errors.push('第 ' + (index + 1) + ' 项 · 缺少指定的工具凭据');
}
if (errors.length) {
  for (const error of errors) console.error(error);
  process.exitCode = 1;
} else {
  const reads = tools.filter(t => t.entry.mode === 'read').length;
  console.log('工具配置校验通过 · 读取 ' + reads + ' 项 · 写入 ' + (tools.length - reads) + ' 项');
}
