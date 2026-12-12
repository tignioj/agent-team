import React, { useEffect, useState } from 'react';
import { api, Confirm, Form, Modal } from './ui.jsx';

export function Handoffs({ data, refresh, notify }) {
  const [choice, setChoice] = useState(null);
  const invitations = data.transfers.filter(t => t.recovery_by && t.to_user_id === data.user.id);
  return <>
    {invitations.map(item => {
      const name = data.directory.find(s => s.id === item.space_id)?.name;
      return <div className="gov-notice" key={item.space_id}>
        <div className="gov-name">企业管理员邀请你接管「{name}」
          <div className="small-text">原所有者已停用。接管后请核对共享授权，按需重新设置定时同步。</div>
        </div>
        <div className="row">
          <button className="btn small" onClick={() => setChoice({ item, name, accept: false })}>拒绝</button>
          <button className="btn small primary" onClick={() => setChoice({ item, name, accept: true })}>接受交接</button>
        </div>
      </div>;
    })}
    {choice && <Confirm title={choice.accept ? '接受应急交接' : '拒绝应急交接'}
      message={choice.accept ? '你将成为「' + choice.name + '」的所有者，并接管它发起的共享空间。' : '拒绝接管「' + choice.name + '」？'}
      onClose={() => setChoice(null)} onConfirm={async () => {
        const { item, accept } = choice;
        await api('/spaces/' + item.space_id + '/transfer/' + (accept ? 'accept' : 'reject'),
          { method: 'POST', body: { version: item.version } });
        await refresh();
        notify(accept ? '已接管空间' : '已拒绝交接');
      }} />}
  </>;
}

export default function Ownership({ member, data, onClose, refresh, notify }) {
  const [summary, setSummary] = useState(null);
  const [selection, setSelection] = useState('');
  const [error, setError] = useState('');
  const path = '/users/' + member.id;
  useEffect(() => {
    let live = true;
    api(path + '/ownership').then(result => {
      if (live) setSummary(result);
    }).catch(err => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [path, data]);

  const title = member.active ? '停用企业成员' : '空间交接 · ' + member.name;
  if (!summary || error) return <Modal title={title} onClose={onClose}>
    <p className={error ? 'error' : 'muted'}>{error || '正在核对空间及共享授权…'}</p>
  </Modal>;
  const { spaces, owner } = summary;
  if (member.version !== owner.version) return <Modal title={title} onClose={onClose}>
    <p className="error">账号状态已变更，请刷新后重试。</p>
  </Modal>;
  if (owner.active) return <Confirm title={title} confirmLabel="停用" onClose={onClose} message={<div className="stack">
    <p>停用「{member.name}」后，登录会话和个人令牌立即失效，该成员待处理的导出、修订和定时同步计划将取消。</p>
    {spaces.length > 0 && <>
      <p>这位成员拥有 {spaces.length} 个空间。现有共享授权将保留，停用后可在「企业成员」发起应急交接。交接完成时，空间内其余同步计划也会取消。</p>
      <div className="panel">{spaces.map(s => <div className="list-item gov-participant" key={s.id}>
        <strong className="gov-name">{s.name}</strong><small>{s.grants} 条共享授权 · {s.schedules} 个同步计划</small>
      </div>)}</div>
    </>}
  </div>} onConfirm={async () => {
    await api(path, { method: 'PATCH', body: { active: false, version: owner.version } });
    await refresh();
    notify(spaces.length ? '成员已停用，请安排空间交接' : '成员已停用');
  }} />;

  const space = spaces.find(s => s.id === selection) || spaces[0];
  const nominees = space && data.users.filter(u => u.active && (!space.candidates.length || space.candidates.includes(u.id)));
  async function submit(values) {
    const cancel = !!space.pending_owner_id;
    await api('/spaces/' + space.id + (cancel ? '/transfer/cancel' : '/recovery'), {
      method: 'POST', body: { ...values, version: space.version, owner_id: owner.id, owner_version: owner.version },
    });
    await refresh();
    notify(cancel ? '已撤销交接' : '已发起交接，等待继任者确认');
    onClose();
  }
  return <Modal title={title} onClose={onClose}>
    {!space ? <p>这位成员没有待交接的空间。</p> :
      <Form key={space.id + space.version} onSave={submit} onCancel={onClose}
        submitLabel={space.pending_owner_id ? '撤销交接' : '发起交接'}>
        <label className="field">待交接空间
          <select value={space.id} onChange={e => setSelection(e.target.value)}>
            {spaces.map(s => <option key={s.id} value={s.id}>{s.name} · {s.grants} 条共享授权</option>)}
          </select>
        </label>
        {space.pending_owner_id ? <p>正在等待「{data.users.find(u => u.id === space.pending_owner_id)?.name}」确认。撤销后可重新指定继任者。</p>
          : <>
            <p className="muted">{space.candidates.length ? '请在现有空间成员中选择。' : '空间内已无有效成员，可从本企业指定继任者。'}
              对方在「企业成员」接受后才会接管，原定时同步计划需要重新设置。</p>
            <label className="field">继任者<select name="to_user_id" required defaultValue="">
              <option value="" disabled>选择继任者</option>
              {nominees.map(u => <option key={u.id} value={u.id}>{u.name} · {u.email}</option>)}
            </select></label>
            <label className="field">交接原因<textarea rows={3} name="reason" required maxLength={200}
              placeholder="原因将写入空间与企业审计日志" /></label>
          </>}
      </Form>}
  </Modal>;
}
