import React, { useEffect, useState } from 'react';
import { Box, Download, Gauge, History, LockKeyhole, Pencil, Plus, Puzzle, RotateCcw, ShieldCheck, Wrench } from 'lucide-react';
import { api, Confirm, Empty, Form, formatTime, Modal, PageHeader } from './ui.jsx';
import AgentActivity from './AgentActivity.jsx';
import Sandbox from './Sandbox.jsx';
import Changes from './Changes.jsx';
import { SkillTrial } from './SkillBindings.jsx';
import SkillOffers from './SkillOffers.jsx';
import { ToolSettings } from './Tools.jsx';
import './agents.css';
import './skill-versions.css';

const formats = { extract: '分段摘录', table: '对照表格', checklist: '检查清单' };
const switches = { enabled: '允许运行 Agent', allow_file: '允许生成静态产物', allow_app: '允许生成动态应用', allow_model: '允许模型处理空间资料' };
const limits = {
  daily: ['每日总次数', 10000], per_member: ['每人每日次数', 10000],
  concurrent: ['最大并发数', 16], max_results: ['单次最多引用', 12],
  daily_model_calls: ['每日模型调用上限', 20000],
};

function Policy({ policy, usage, owner, save, path, notify }) {
  return <div className="stack">
    <AgentActivity {...{ path, owner, usage, policy, notify }} />
    <section className="panel">
      <div className="panel-title row between"><h3 className="row"><ShieldCheck size={17} />运行策略</h3>
        <span className={'badge ' + (policy.enabled ? 'green' : 'orange')}>{policy.enabled ? '已开放' : '已暂停'}</span>
      </div>
      <div className="list-item">
        <Form key={policy.version} submitLabel="保存策略" onSave={values => {
          const next = { version: policy.version };
          for (const key in switches) next[key] = values[key] === 'on';
          for (const key in limits) next[key] = Number(values[key]);
          return save(next);
        }}>
          <fieldset className="agent-grid" disabled={!owner}>
            {Object.entries(switches).map(([key, label]) => <label className="row" key={key}>
              <input type="checkbox" name={key} defaultChecked={policy[key]} />{label}</label>)}
            {Object.entries(limits).map(([key, [label, max]]) => <label className="field" key={key}>{label}
              <input type="number" name={key} min={1} max={max} step={1} required defaultValue={policy[key] ?? max} /></label>)}
          </fieldset>
          <p className="muted small-text">每天 UTC 00:00 重置。已启动的任务计入调用和来源两个空间，包括失败任务。一次任务可能多次调用模型，每次请求分别计数。模型会收到任务、技能指令和授权资料，涉及的各空间均须允许。</p>
        </Form>
      </div>
    </section>
  </div>;
}

function SkillForm({ item, close, save }) {
  const [instructions, setInstructions] = useState(item?.instructions ?? '');
  const [format, setFormat] = useState(item?.format ?? 'extract');
  const [error, setError] = useState('');
  async function importFile(event) {
    const file = event.target.files[0];
    if (!file) return;
    try {
      if (!/\.md$/i.test(file.name) || file.size > 32000) throw new Error('请选择 8,000 字以内的 Markdown 文件');
      const value = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (!value.trim() || value.length > 8000 || value.includes('\0')) throw new Error('技能文件内容无效或过长');
      setInstructions(value);
      setError('');
    } catch (err) { setError(err.message); }
  }
  return <Modal title={item ? '更新技能 · ' + item.name : '新建技能'} wide onClose={close}>
    <Form submitLabel={item ? '保存新版本' : '创建技能'} onCancel={close} onSave={save}>
      {!item && <label className="field">技能名称<input name="name" maxLength={48} placeholder="例如，售后政策对照" required autoFocus /></label>}
      <label className="field">输出格式<select name="format" value={format} onChange={e => setFormat(e.target.value)}>
        {Object.entries(formats).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label className="field">导入 SKILL.md（可选）<input type="file" accept=".md" onChange={importFile} /></label>
      {error && <p className="error">{error}</p>}
      <label className="field">技能说明与模型指令<textarea name="instructions" rows={7} required maxLength={8000}
        placeholder="例如，提取保修期限、适用范围和例外情况，逐项注明来源。"
        value={instructions} onChange={e => setInstructions(e.target.value)} /></label>
      <p className="muted small-text">用 {'{{产品}}'} 一类占位符声明参数，最多 8 个，绑定 Agent 时填写。模型引擎读取指令，本地引擎只应用格式。请勿填写密钥。</p>
      <SkillTrial text={instructions} format={format} />
    </Form>
  </Modal>;
}

function HistoryDialog({ item, path, close, manage, restore }) {
  const [versions, setVersions] = useState(null);
  const [selected, setSelected] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  const url = path + '/skills/' + item.id + '/versions';
  useEffect(() => {
    let active = true;
    api(url).then(rows => { if (active) setVersions(rows); })
      .catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [url]);
  const latest = versions?.[0];
  const version = versions?.find(v => v.revision === selected) || latest;

  async function download() {
    setDownloading(true);
    setError('');
    try {
      // Recheck membership when exporting, even if this dialog has been open for a while.
      const rows = await api(url);
      const snapshot = rows.find(v => v.revision === version.revision);
      if (!snapshot) throw new Error('该版本已不可用');
      const link = document.createElement('a');
      link.download = 'SKILL.md';
      link.href = URL.createObjectURL(new Blob([snapshot.instructions], { type: 'text/markdown;charset=utf-8' }));
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (err) {
      if ([401, 403, 404].includes(err.status)) setVersions([]);
      setError(err.message);
    } finally {
      setDownloading(false);
    }
  }

  return <Modal title={item.name + ' · 版本记录'} wide onClose={close}>
    {error && <p className="error" role="alert">{error}</p>}
    {!versions && !error && <p className="muted" role="status">正在加载版本…</p>}
    {version && <>
      <div className="skill-versions">
        <div className="skill-versions-menu" role="group" aria-label="选择技能版本">
          {versions.map(v => <button type="button" key={v.revision} aria-pressed={v === version}
            onClick={() => setSelected(v.revision)}>
            <strong>v{v.revision}</strong>{v === latest && <span>当前版本</span>}
            <small>{formatTime(v.created_at)}</small>
          </button>)}
        </div>
        <div className="skill-version-detail">
          <div className="row"><strong>v{version.revision} · {formats[version.format]}</strong>
            {!manage && <span className="badge">只读</span>}
            {!item.enabled && <span className="badge orange">已停用</span>}
          </div>
          <p className="muted small-text">{version.author} · {formatTime(version.created_at)}</p>
          <pre key={version.revision}>{version.instructions}</pre>
          {version !== latest && <details open>
            <summary>对比 v{version.revision} → v{latest.revision} · {formats[version.format]} → {formats[latest.format]}</summary>
            <Changes before={version.instructions} after={latest.instructions} />
          </details>}
          <SkillTrial key={'trial-' + version.revision} text={version.instructions} format={version.format} />
        </div>
      </div>
      <p className="muted small-text">导出文件仅包含技能说明与模型指令。重新导入时，请单独选择输出格式。</p>
      {manage && latest.revision !== item.revision && <p className="error">技能已有新版本，请刷新页面后再恢复。</p>}
      <div className="modal-actions skill-version-actions">
        <button type="button" className="btn" disabled={downloading} onClick={download}>
          <Download />{downloading ? '正在导出…' : '导出 SKILL.md'}
        </button>
        {manage && version !== latest && latest.revision === item.revision &&
          <button type="button" className="btn primary" disabled={downloading} onClick={() => setConfirming(true)}>
            <RotateCcw />恢复为新版本
          </button>}
      </div>
      {confirming && manage && <Confirm title={'从 v' + version.revision + ' 恢复技能'}
        message={'将复制此版本的说明和格式，生成 v' + (item.revision + 1) +
          '。历史版本和已有 Agent 的绑定保持不变。' + (item.enabled ? '' : '技能仍将保持停用。')}
        confirmLabel="确认恢复" onClose={() => setConfirming(false)} onConfirm={() => restore(version)} />}
    </>}
  </Modal>;
}

export default function Skills({ space, notify, data, initialTab }) {
  const [items, setItems] = useState([]);
  const [settings, setSettings] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [tab, setTab] = useState(initialTab === 'tools' && space.role !== 'viewer' ? 'tools' : 'skills');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const path = '/spaces/' + space.id;
  const owner = space.role === 'owner';
  const manage = owner || space.role === 'admin';
  const readOnly = tab === 'tools' ? false : tab === 'skills' ? !manage : !owner;
  const description = tab === 'tools' ? '管理本空间可用的工具、外部写入审批和调用记录。'
    : tab === 'sandbox' ? '为本空间的 Agent 设置脚本执行环境和空闲清理时间。' : tab === 'policy'
    ? (owner ? '管理本空间的运行任务、执行权限和用量上限。' : '可停止自己在本空间发起的任务。运行策略由空间所有者设置。')
    : manage ? '管理技能版本，供本空间的 Agent 按需绑定。'
      : space.role === 'viewer' ? '访客可以查看技能名称、输出格式和启停状态。'
        : '可查看版本记录、导出技能说明。仅所有者和管理员可以修改技能。';
  const close = () => setDialog(null);
  useEffect(() => {
    let active = true;
    Promise.all([api(path + '/skills'), api(path + '/agent-policy')]).then(([skills, result]) => {
      if (active) { setItems(skills); setSettings(result); setError(''); }
    }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [path, data, revision]);
  async function save(url, method, body, message) {
    await api(path + url, { method, body });
    close();
    setRevision(n => n + 1);
    notify(message);
  }
  const item = dialog?.item;
  return <>
    <PageHeader title="技能与配额" description={description}>
      {readOnly && <span className="badge skill-readonly"><LockKeyhole size={13} />{tab === 'policy' ? '策略只读' : '只读'}</span>}
      {manage && tab === 'skills' && <button className="btn" onClick={() => setDialog({ type: 'offers' })}>跨空间分享</button>}
      {manage && tab === 'skills' && <button className="btn primary" onClick={() => setDialog({ type: 'edit' })}><Plus />新建技能</button>}
    </PageHeader>
    <div className="tabs">
      <button className={tab === 'skills' ? 'active' : ''} onClick={() => setTab('skills')}><Puzzle size={16} /> 技能库</button>
      <button className={tab === 'policy' ? 'active' : ''} onClick={() => setTab('policy')}><Gauge size={16} /> 资源控制</button>
      <button className={tab === 'sandbox' ? 'active' : ''} onClick={() => setTab('sandbox')}><Box size={16} /> 沙箱</button>
      {space.role !== 'viewer' && <button className={tab === 'tools' ? 'active' : ''} onClick={() => setTab('tools')}><Wrench size={16} /> 工具与审批</button>}
    </div>
    {tab === 'tools' && space.role !== 'viewer' ? <ToolSettings {...{ path, space, notify }} />
      : tab === 'sandbox' ? <Sandbox {...{ path, data, notify }} /> : error ? <p className="error">{error}</p> : settings && (tab === 'policy'
      ? <div className={owner ? '' : 'policy-view'}><Policy key={space.id + space.role} {...settings} {...{ owner, path, notify }}
          save={body => save('/agent-policy', 'PUT', body, '运行策略已更新')} /></div>
      : <div className="panel">
        {!items.length && <Empty icon={Puzzle} title="还没有自定义技能"
          description="可直接使用 Agent 的默认摘录格式，或由所有者、管理员创建技能。"/>}
        {items.map(item => <div className="list-item row between skill-row" key={item.id}>
          <div><div className="row"><strong>{item.name}</strong><span className="badge">v{item.revision}</span>
            <span className={'badge ' + (item.enabled ? 'green' : 'orange')}>{item.enabled ? '已启用' : '已停用'}</span></div>
            <p className="muted small-text">{formats[item.format]} · {item.author} · {formatTime(item.created_at)}</p></div>
          <div className="row">
            {space.role !== 'viewer' && <button className="btn small" onClick={() => setDialog({ type: 'history', item })}><History />版本</button>}
            {manage && <><button className="btn small" onClick={() => setDialog({ type: 'edit', item })}><Pencil />编辑</button>
              <button className="btn small" onClick={() => setDialog({ type: 'toggle', item })}>{item.enabled ? '停用' : '启用'}</button></>}
          </div>
        </div>)}
      </div>)}
    {dialog?.type === 'offers' && manage && <SkillOffers {...{ path, items, owner, close }}
      imported={() => { close(); setRevision(n => n + 1); notify('已导入副本，请核对后启用'); }} />}
    {dialog?.type === 'edit' && manage && <SkillForm {...{ item, close }} save={values =>
      save('/skills' + (item ? '/' + item.id : ''), item ? 'PUT' : 'POST', { ...values, version: item?.version }, '技能已保存')} />}
    {dialog?.type === 'history' && space.role !== 'viewer' && <HistoryDialog {...{ item, close, path, manage }}
      restore={({ format, instructions, revision }) => save('/skills/' + item.id, 'PUT',
        { version: item.version, format, instructions }, '已将 v' + revision + ' 恢复为 v' + (item.revision + 1))} />}
    {dialog?.type === 'toggle' && manage && <Confirm title={(item.enabled ? '停用' : '启用') + '技能'}
      message={item.enabled ? '绑定此技能任一版本的 Agent 将暂停运行。' : '已绑定此技能的 Agent 将恢复使用原有版本。'}
      onClose={close} onConfirm={() => save('/skills/' + item.id, 'PATCH',
        { enabled: !item.enabled, version: item.version }, '技能状态已更新')} />}
  </>;
}
