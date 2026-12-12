import React, { useEffect, useState } from 'react';
import { Activity, RefreshCw, Square } from 'lucide-react';
import { api, Confirm, formatTime } from './ui.jsx';
import './agent-activity.css';

const directions = { local: '本空间运行', incoming: '其他空间调用', outgoing: '调用共享 Agent' };
const number = value => value.toLocaleString('zh-CN');

function Usage({ policy, usage }) {
  const stats = [['今日运行', usage.total, policy.daily], ['我已运行', usage.mine, policy.per_member],
    ['运行中', usage.running, policy.concurrent]];
  return <div className="usage-grid">{stats.map(([label, value, max]) => <div className="panel" key={label}>
    <span className="muted">{label}</span><div><strong>{value}</strong> / {max}</div>
    <progress value={value} max={max} aria-label={label} />
  </div>)}</div>;
}

function ModelUsage({ today, limit }) {
  const { model_calls, reported_calls, tokens } = today;
  return <div className="activity-totals">
    <div>
      <span>今日空间模型调用</span>
      <div><strong>{number(model_calls)}</strong> / {number(limit)} 次</div>
    </div>
    <div>
      <span>已报告用量</span>
      <div>{model_calls && !reported_calls ? <strong>暂无报告</strong> : <><strong>{number(tokens)}</strong> Token</>}</div>
    </div>
    <p className="small-text muted">{model_calls
      ? '共 ' + number(model_calls) + ' 次请求，其中 ' + number(reported_calls) + ' 次返回用量。仅统计已报告的 Token。'
      : '今日尚未调用模型。'}</p>
  </div>;
}

export default function AgentActivity({ path, policy, usage, owner, notify }) {
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState(null);
  const [revision, setRevision] = useState(0);
  const url = path + '/agent-activity';
  const refresh = () => setRevision(value => value + 1);

  // Poll independently from the editable policy. Never replace the form's
  // optimistic version or its input values when refreshing the counters.
  useEffect(() => {
    let timer, request;
    function cancel() {
      clearTimeout(timer);
      request?.abort();
    }
    async function load() {
      cancel();
      if (document.hidden) {
        setSnapshot(null);
        setTarget(null);
        return;
      }
      request = new AbortController();
      const { signal } = request;
      setBusy(true);
      try {
        const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) };
        const [activity, current] = await Promise.all([
          api(url, options), api(path + '/agent-policy', options),
        ]);
        if (signal.aborted) return;
        setSnapshot({ ...activity, ...current });
        setTarget(id => activity.runs.some(run => run.id === id) ? id : null);
        setError('');
      } catch (err) {
        if (signal.aborted) return;
        setSnapshot(null);
        setTarget(null);
        setError(err.name === 'TimeoutError' ? '任务查询超时，请刷新重试。' : err.message);
      } finally {
        if (!signal.aborted) {
          setBusy(false);
          timer = setTimeout(load, 15000);
        }
      }
    }
    load();
    document.addEventListener('visibilitychange', load);
    return () => {
      cancel();
      document.removeEventListener('visibilitychange', load);
    };
  }, [path, url, revision, policy.version]);

  const selected = snapshot?.runs.find(run => run.id === target);
  async function stop() {
    try {
      await api(url + '/' + selected.id + '/stop', { method: 'POST', body: {} });
      notify('已停止任务');
    } catch (err) {
      if (![403, 404, 409].includes(err.status)) throw err;
      notify(err.message, 'error');
    }
    setSnapshot(null);
    refresh();
  }

  return <>
    {!error && <Usage policy={snapshot?.policy ?? policy} usage={snapshot?.usage ?? usage} />}
    <section className="panel agent-activity">
      <div className="panel-title row between">
        <h3 className="row"><Activity size={17} />任务与用量</h3>
        <button type="button" className="btn small" disabled={busy} onClick={refresh}>
          <RefreshCw className={busy ? 'spin' : ''} />刷新任务
        </button>
      </div>
      {error ? <p className="error" role="alert">{error}</p> : !snapshot
        ? <p className="list-item muted" role="status">正在加载任务…</p> : <>
          <ModelUsage today={snapshot.today} limit={snapshot.policy.daily_model_calls ?? 20000} />
          <div className="activity-title row between">
            <strong>{owner ? '空间进行中的任务' : '我发起的进行中任务'} · {snapshot.runs.length}</strong>
            <small className="muted">每 15 秒刷新</small>
          </div>
          {!snapshot.runs.length && <p className="activity-empty muted">暂无进行中的任务</p>}
          {snapshot.runs.map(run => <div className="list-item row between activity-row" key={run.id}>
            <div>
              <div className="row"><strong>{run.name ?? 'Agent'} · v{run.agent_version}</strong>
                <span className="badge">{directions[run.side]}</span>
                {run.binding_trial && <span className="badge">版本试问</span>}
                {owner && run.own && <span className="badge green">我发起的</span>}
              </div>
              <p className="small-text muted">#{run.id.slice(0, 8)} · {formatTime(run.created_at)} · {run.use_sandbox
                ? '沙箱执行' : run.engine === 'local' ? '本地摘录' : '模型生成'}
                {run.engine === 'model' && ' · 已调用 ' + run.model_calls + ' 次'}</p>
            </div>
            <button type="button" className="btn small red-text" onClick={() => setTarget(run.id)}>
              <Square />停止
            </button>
          </div>)}
          {selected && <Confirm title="停止任务" confirmLabel="确认停止"
            message={'确定停止「' + (selected.name ?? 'Agent') + ' · v' + selected.agent_version +
              '」的任务 #' + selected.id.slice(0, 8) + ' 吗？已发送给模型的数据无法收回。'}
            onConfirm={stop} onClose={() => setTarget(null)} />}
        </>}
    </section>
  </>;
}
