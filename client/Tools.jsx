import React, { useEffect, useState } from 'react';
import { RefreshCw, Wrench } from 'lucide-react';
import { api, Confirm, Form, formatTime, Modal, roleNames } from './ui.jsx';

const states = { pending: '待审批', running: '调用中', completed: '已完成', rejected: '已拒绝', cancelled: '已撤回',
  expired: '已过期', failed: '失败', uncertain: '外部结果待核实', applied: '已核对 · 已写入', absent: '已核对 · 未写入' };

function Label({ item }) {
  return <span>{item.name} · {item.kind.toUpperCase()} · {item.mode === 'write' ? '写入需审批' : '读取'}</span>;
}

export function ToolBindings({ tools, selected = [], change }) {
  if (!tools?.length && !selected.length) return null;
  const has = ref => tools?.find(t => t.id === ref.id && t.definition === ref.definition);
  const remove = item => change({ tools: selected.filter(s => s.id !== item.id) });
  return <section className="source-picker">
    <strong>本空间工具 · {selected.length} / 6</strong>
    <small className="muted">由运行者明确发起。工具不会随 Agent 共享到其他空间。</small>
    {selected.filter(s => !has(s)).map(s => <div key={s.id} className="row between">
      <span>原工具不可用或定义已变化</span><button type="button" className="text-btn" onClick={() => remove(s)}>移除</button>
    </div>)}
    {tools?.map(t => {
      const entry = selected.find(s => s.id === t.id);
      const checked = entry?.definition === t.definition;
      return <label key={t.id} className="row">
        <input type="checkbox" disabled={!checked && selected.length >= 6 && !entry} checked={checked} onChange={() =>
          checked ? remove(t) : change({ tools: [...selected.filter(s => s.id !== t.id), { id: t.id, definition: t.definition }] })} />
        <Label item={t} />
      </label>;
    })}
  </section>;
}

function Arguments({ values }) {
  return <dl className="tool-arguments">
    {Object.entries(values).map(([key, value]) => <div className="row" key={key}>
      <dt>{key}</dt><dd>{String(value)}</dd>
    </div>)}
    {!Object.keys(values).length && <span>无参数</span>}
  </dl>;
}

export function ToolSettings({ path, space, notify }) {
  const url = path + '/agent-tools';
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [action, setAction] = useState(null);
  const [filter, setFilter] = useState('all');
  const [pages, setPages] = useState([]);
  const page = url + '?' + new URLSearchParams({ filter, limit: 20, ...(pages.length && { after: pages.at(-1) }) });
  const move = next => { setData(null); setPages(next); };
  const refresh = () => setRevision(n => n + 1);
  useEffect(() => {
    let active = true;
    api(page).then(result => {
      if (!active) return;
      setData(result); setError('');
      setAction(previous => {
        if (!previous?.call) return previous;
        const call = result.calls.find(c => c.id === previous.call.id);
        if (previous.decision === 'reconcile') return call?.can_reconcile ? previous : null;
        return call?.status === 'pending' && (call.mine || call.reviewable) ? previous : null;
      });
    }).catch(err => {
      if (!active) return;
      setAction(null); setData(null);
      if (err.status === 409 && pages.length) {
        setPages([]); notify('调用记录或权限已更新，已返回首页');
      } else setError(err.message);
    });
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 30000);
    window.addEventListener('focus', refresh);
    return () => { active = false; clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [page, revision, space.role, pages.length, notify]);
  async function decide() {
    const { tool, call, decision } = action;
    try {
      if (tool) {
        await api(url + '/' + tool.id, { method: 'PUT', body: {
          version: tool.version, definition: tool.definition, enabled: !tool.enabled } });
        notify(tool.enabled ? '工具已停用' : '工具已启用，可在 Agent 配置中绑定');
      } else {
        const result = await api(url + '/calls/' + call.id, { method: 'POST', body: { action: decision, confirm: true } });
        notify(states[result.status]);
      }
    } catch (err) {
      // A dispatched write is no longer pending. The refresh will close
      // its approval dialog, so keep the error visible outside the modal.
      if (decision === 'approve') notify(err.message, 'error');
      throw err;
    } finally { refresh(); }
  }
  return <div className="stack tool-settings">
    {error && <p className="error">{error}</p>}
    <section className="panel">
      <div className="panel-title row between"><h3>工具目录</h3>
        <button className="btn small" aria-label="刷新工具与审批" onClick={refresh}><RefreshCw />刷新</button></div>
      <div className="list-item muted">每人每天最多 50 次，空间每天最多 200 次，按 UTC 统计。只允许手动调用已绑定的本空间工具。
        {space.role === 'owner' && <div className="small-text">空间 ID　<code>{space.id}</code></div>}
      </div>
      {data && !data.tools.length && <p className="list-item muted">暂无可用工具。部署方可通过 AGENT_TOOLS 配置固定范围的 API 或 MCP 服务。</p>}
      {data?.tools.map(t => <div className="list-item row between" key={t.id}>
        <div><strong><Label item={t} /></strong>
          <p className="muted small-text">{t.roles.map(r => roleNames[r]).join('、')} · {t.parameters.length} 个参数
            {t.mode === 'read' && (t.allow_model ? ' · 可用于模型预览' : ' · 不可用于模型预览')}</p>
          <small className="muted">定义 {t.id} / {t.definition.slice(0, 8)}</small>
        </div>
        {space.role === 'owner' && <button className="btn small" onClick={() => setAction({ tool: t })}>{t.enabled ? '停用工具' : '启用工具'}</button>}
      </div>)}
    </section>
    <section className="panel">
      <div className="panel-title row between">
        <h3>写入审批与调用记录</h3>
        <select aria-label="筛选工具记录" value={filter} onChange={e => { setFilter(e.target.value); move([]); }}>
          <option value="all">全部记录</option>
          <option value="mine">我发起的</option>
          <option value="pending">待审批</option>
          <option value="uncertain">待核对</option>
        </select>
      </div>
      <p className="list-item muted">写入申请 15 分钟内有效，由另一位有权限的所有者或管理员审批。待核实的写入请先在外部系统确认结果。</p>
      {data && !data.calls.length && <p className="list-item muted">暂无匹配的调用记录。</p>}
      {data?.calls.map(call => <div className="list-item" key={call.id}>
        <div className="row between"><strong>{call.tool} · {call.requester}</strong>
          <span className={'badge' + (call.status === 'uncertain' && !call.outcome ? ' orange' : '')}>{states[call.outcome || call.status]}</span></div>
        <small className="muted">{formatTime(call.created_at)} · {call.mode === 'write' ? '写入' : '读取'} · {call.id}</small>
        {call.arguments && <Arguments values={call.arguments} />}
        {call.can_reconcile && <div><button className="btn small" onClick={() => setAction({ call, decision: 'reconcile' })}>
          记录核对结果</button></div>}
        {call.status === 'pending' && <div className="row">
          {call.mine ? <button className="text-btn" onClick={() => setAction({ call, decision: 'cancel' })}>撤回申请</button>
            : call.reviewable ? <>
              <button className="btn small primary" onClick={() => setAction({ call, decision: 'approve' })}>审批写入</button>
              <button className="btn small" onClick={() => setAction({ call, decision: 'reject' })}>拒绝</button>
            </> : <span className="muted">当前权限或工具定义不符合审批条件</span>}
        </div>}
      </div>)}
      {(!!pages.length || data?.next) && <div className="row list-item">
        <button className="btn small" disabled={!pages.length} onClick={() => move(pages.slice(0,-1))}>上一页</button>
        <span className="muted">第 {pages.length + 1} 页</span>
        <button className="btn small" disabled={!data?.next} onClick={() => move([...pages, data.next])}>下一页</button>
      </div>}
    </section>
    {action?.decision === 'reconcile' ? <Modal title="核对外部写入" onClose={() => setAction(null)}>
      <Form onCancel={() => setAction(null)} submitLabel="记录核对结果" onSave={async values => {
        const result = await api(url + '/calls/' + action.call.id + '/reconcile', {
          method: 'POST', body: { outcome: values.outcome, confirm: true },
        });
        setAction(null); refresh(); notify(states[result.outcome]);
      }}>
        <p>{action.call.tool} · {action.call.requester}</p>
        <code>{action.call.id}</code>
        <p className="muted">请用上述请求 ID 在外部系统核对。这里仅记录结果，不会再次调用工具。</p>
        <label className="field">外部结果<select name="outcome" defaultValue="" required>
          <option disabled value="">请选择核对结果</option><option value="applied">已写入</option><option value="absent">未写入</option>
        </select></label>
        <label className="row"><input type="checkbox" required />已核对外部记录，确认结果准确</label>
      </Form>
    </Modal> : action && <Confirm title={action.tool ? '变更工具状态' : '确认处理申请'} onClose={() => setAction(null)} onConfirm={decide}
      message={action.tool ? (action.tool.enabled ? '停用后将撤销尚未执行的申请。' : '启用后，指定角色可在本空间 Agent 上绑定和调用此工具。')
        : action.decision === 'approve' ? <><p>将立即向「{action.call.tool}」发送以下内容，操作可能无法撤销。</p>
          <Arguments values={action.call.arguments} /></> : '将结束此申请，不会执行写入。'}
      confirmLabel={action.decision === 'approve' ? '同意并执行写入' : '确认'} />}
  </div>;
}

function Parameter({ param: p }) {
  const props = { name: p.name, required: !p.optional };
  return <label className="field">{p.label ?? p.name}{p.optional && '（可选）'}
    {p.type === 'choice' || p.type === 'boolean' ? <select {...props} defaultValue="">
      <option value="">请选择</option>
      {(p.choices ?? ['true','false']).map(v => <option value={v} key={v}>{v}</option>)}
    </select> : p.type === 'number' ? <input {...props} type="number" step="any" min={p.min} max={p.max} />
      : <input {...props} maxLength={p.limit ?? 200} />}
  </label>;
}

function Call({ tool, resource, context, close, useResult }) {
  const [requestKey] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, "0")).join(""));
  const [result, setResult] = useState(null);
  const write = tool.mode === 'write';
  async function run(form) {
    const args = {};
    for (const p of tool.parameters) {
      const value = form[p.name];
      if (p.optional && !value) continue;
      args[p.name] = p.type === 'number' ? Number(value) : p.type === 'boolean' ? value === 'true' : value;
    }
    setResult(await api('/resources/' + resource.id + '/tool-calls', { method: 'POST', body: { ...context,
      tool_id: tool.id, tool_version: tool.version, definition: tool.definition, version: resource.version,
      arguments: args, request_key: requestKey, confirm: true } }));
  }
  return <Modal title={tool.name} onClose={close}>
    {result ? write ? <p>申请已提交。可在「技能与配额 → 工具与审批」查看进度。</p>
      : <div className="stack">
        <pre className="agent-text">{result.result || '未返回文本'}</pre>
        {result.reusable && useResult && (resource.agent.engine === 'local' || tool.allow_model) &&
          <button className="btn primary" onClick={() => { useResult({ id: result.id, name: tool.name }); close(); }}>用于临时问答 · 5 分钟内有效</button>}
      </div> : <Form onCancel={close} onSave={run} submitLabel={write ? '申请写入' : '读取结果'}>
      <p><Label item={tool} /></p>
      {tool.parameters.map(p => <Parameter key={p.name} param={p} />)}
      <label className="row"><input type="checkbox" required />{write ? '同意将参数交给管理者审批，通过后发送至外部系统。' : '同意将这些参数发送至配置的工具服务。'}</label>
      <small className="muted">不要填写密钥或超出授权范围的数据。不会自动发送问答、附件或知识库内容。</small>
    </Form>}
  </Modal>;
}

export function AgentTools({ resource, context, busy, useResult }) {
  const [chosen, setChosen] = useState(null);
  const tools = resource.agent.tools;
  const tool = tools?.find(t => chosen?.definition === t.definition && chosen.version === t.version);
  if (!tools?.length) return null;
  return <div className="row agent-abilities">
    <strong>可用工具</strong>
    {tools.map(item => <button key={item.id} className="btn small" disabled={busy} onClick={() => setChosen(item)}>
      <Wrench /><Label item={item} /></button>)}
    {tool && <Call {...{ tool, resource, context, useResult }} close={() => setChosen(null)} />}
  </div>;
}
