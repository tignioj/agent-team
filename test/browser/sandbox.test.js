import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { unzipSync, strFromU8 } from 'fflate';
import { fixture, button } from './fixture.js';

test('浏览器上传 CSV，在独立 Docker 沙箱执行，预览图表、保存为报告并导出 Excel',
  { skip: process.env.SANDBOX_DOCKER_TEST !== '1', timeout: 90000 }, async t => {
    const { restart, owner, root, local, api, post } = await fixture(t);
    const { tenant } = await api(owner, 'GET', '/session');
    const { PATH, HOME, USER, TMPDIR } = process.env;
    const base = await restart({ SANDBOX_DOCKER: '1', SANDBOX_TENANT_ID: tenant.id, PATH, HOME, USER, TMPDIR,
      SANDBOX_DOCKER_SOCKET: process.env.SANDBOX_DOCKER_SOCKET || '/var/run/docker.sock' });
    await api(owner, 'PUT', root + '/sandbox', { version: 0, provider: 'docker', idle_minutes: 1 });
    await post(owner, '/resources', { ...local, kind: 'agent', name: '沙箱分析', content: '', agent: { sources: [], outputs: ['file'] } });
    await owner.goto(base);
    await button(owner, '查看 沙箱分析').click();
    await owner.getByLabel(/独立文件分析/).check();
    await owner.getByRole('combobox', { name: '输入文件' }).selectOption('upload');
    await owner.getByLabel('选择分析文件').setInputFiles({ name: '数量.csv', mimeType: 'text/csv', buffer: Buffer.from('站点,订单\n上海,50\n北京,20\n杭州,35\n') });
    await owner.getByText('脚本读取 input.csv', { exact: true }).waitFor();
    await owner.getByLabel('Python 脚本').fill(`import csv
print("站点,总额")
for code, n in list(csv.reader(open("input.csv", encoding="utf-8")))[1:]:
    print(code, int(n)*5, sep=",")`);
    await owner.getByLabel(/同意在所接入的沙箱/).check();
    await button(owner, '在沙箱执行').click();
    await owner.getByRole('figure').getByText('250', { exact: true }).waitFor({ timeout: 45000 });
    await button(owner, '保存为产物').click();
    const modal = owner.getByRole('dialog');
    await modal.getByLabel('产物名称').fill('每日总额');
    await modal.getByRole('checkbox').check();
    await button(modal, '创建产物').click();
    await owner.getByRole('heading', { name: '每日总额' }).waitFor();
    if (process.env.BROWSER_SCREENS) await owner.screenshot({ path: 'output/playwright/table-output.png' });
    const event = owner.waitForEvent('download');
    await owner.getByRole('link', { name: '导出 Excel' }).click();
    const download = await event;
    const bytes = await readFile(await download.path());
    assert.match(strFromU8(unzipSync(bytes)['xl/worksheets/sheet1.xml']), /<v>250<\/v>/);
  });
