import React, { useEffect, useState } from 'react';
import { Box, Cloud, Container, PowerOff, Server } from 'lucide-react';
import { api, Confirm } from './ui.jsx';
import './sandbox.css';

const choices = [
  ['', '不接入', PowerOff, '关闭本空间的脚本执行能力。'],
  ['docker', '本地 Docker', Container, '在部署同域的主机上启动临时容器。'],
  ['remote-docker', '远程 Docker', Server, '通过 SSH 在独立主机上启动临时容器。'],
  ['cubesandbox', 'CubeSandbox', Cloud, '按部署方指定的模板创建临时环境。'],
];

export function providerName(provider) {
  return choices.find(([key]) => key === provider)?.[1];
}

function Settings({ path, current, saved }) {
  const [provider, setProvider] = useState(current.provider ?? '');
  const [minutes, setMinutes] = useState(current.idle_minutes);
  const [confirm, setConfirm] = useState(false);
  const changed = provider !== (current.provider ?? '') || (!!provider && minutes !== current.idle_minutes);
  const ready = !provider || current.providers?.includes(provider);
  return <section className="panel">
    <div className="panel-title row between">
      <h3 className="row"><Box size={17} />脚本执行环境</h3>
      <span className={'badge ' + (current.enabled ? 'green' : current.provider ? 'orange' : '')}>
        {current.enabled ? providerName(current.provider) + ' · 已启用' : current.provider ? '服务未配置' : '未接入'}
      </span>
    </div>
    <div className="list-item stack">
      {current.providers ? <>
        <div className="sandbox-options" role="radiogroup" aria-label="沙箱服务">
          {choices.map(([key, name, Icon, text]) => {
            const disabled = !!key && !current.providers.includes(key);
            return <label key={key} className={'sandbox-choice' + (disabled ? ' unavailable' : '')}>
              <input type="radio" name="sandbox" value={key} checked={provider === key} disabled={disabled}
                onChange={() => setProvider(key)} />
              <span><strong className="row"><Icon size={17} />{name}</strong>
                <small className="muted">{disabled ? '部署方未配置' : text}</small>
              </span>
            </label>;
          })}
        </div>
        {!current.providers.length && <p className="muted">请联系部署方为本企业配置沙箱服务。连接地址、模板和凭据由服务端管理。</p>}
      </> : <p>由空间所有者管理。{current.enabled ? '沙箱空闲 ' + current.idle_minutes + ' 分钟后自动清理。' : '当前空间无法执行脚本。'}</p>}
      <form className="stack" onSubmit={event => { event.preventDefault(); setConfirm(true); }}>
        {current.providers && provider && <label className="sandbox-time row">空闲
          <input type="number" min={1} max={60} required step={1} value={minutes || ''}
            onChange={e => setMinutes(Number(e.target.value))} />分钟后自动清理（1–60）
        </label>}
        <div className="sandbox-notes">
          <strong>临时执行 Python 3 脚本</strong>
          <p>有运行权限的成员可在本空间 Agent 和群聊中选择沙箱执行。可在单个 Agent 的「授权管理」中关闭此能力。</p>
          <p>临时文件按会话、成员和 Agent 隔离。空闲清理后文件无法恢复，群聊中已发送的消息和输出仍会保留。</p>
        </div>
        {current.providers && <div className="row sandbox-actions">
          <button className="btn primary" disabled={!changed || !ready}>{!provider && current.provider ? '断开沙箱' : '保存沙箱设置'}</button>
        </div>}
      </form>
    </div>
    {confirm && <Confirm title={provider ? '保存沙箱设置' : '断开沙箱'} confirmLabel={provider ? '确认保存' : '确认断开'}
      message={(provider ? '将为本空间启用 ' + providerName(provider) + '，空闲 ' + minutes + ' 分钟后自动清理。' : '本空间 Agent 将无法执行脚本。') +
        (current.provider ? '保存后会停止现有沙箱任务并清理临时文件。' : '成员可以通过获授权的 Agent 执行脚本。')}
      onClose={() => setConfirm(false)} onConfirm={async () => saved(await api(path, { method: 'PUT', body: {
        version: current.version, provider: provider || null, idle_minutes: provider ? minutes : current.idle_minutes,
      } }))} />}
  </section>;
}

export default function Sandbox({ path, data, notify }) {
  const url = path + '/sandbox';
  const [current, setCurrent] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api(url).then(result => { if (active) { setCurrent(result); setError(''); } })
      .catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [url, data]);
  if (error) return <p className="error">{error}</p>;
  return current && <Settings key={current.version} current={current} path={url} saved={value => {
    setCurrent(value);
    notify(value.provider ? '沙箱设置已更新' : '已断开沙箱');
  }} />;
}
