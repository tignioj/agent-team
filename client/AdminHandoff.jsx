import React, { useState } from 'react';
import { api, Confirm, Form, formatTime, Modal } from './ui.jsx';

const terms = '接受后原管理员转为企业普通成员，原管理员发出的未使用邀请失效。继任者其他设备需要重新登录。双方的空间角色保持不变。';

export default function AdminHandoff({ data, refresh, notify }) {
  const [open, setOpen] = useState(false);
  const [accept, setAccept] = useState(false);
  const { user, users, admin_handoff: pending } = data;
  const choices = users.filter(u => u.active && !u.is_admin);
  const recipient = pending?.to_user_id === user.id;
  const other = pending && users.find(u => u.id === (recipient ? pending.from_user_id : pending.to_user_id));
  if (!pending && (!user.is_admin || !choices.length)) return null;
  async function nominate(values) {
    const candidate = choices.find(u => u.id === values.to_user_id);
    await api('/admin-handoffs', { method: 'POST',
      body: { ...values, version: user.version, to_version: candidate?.version } });
    setOpen(false);
    await refresh();
    notify('已发起交接，等待继任者接受');
  }
  async function decide(decision) {
    await api('/admin-handoffs/' + pending.id + '/' + decision, { method: 'POST' });
    setAccept(false);
    await refresh();
    notify(decision === 'accept' ? '已接任企业管理员' : '企业交接已结束');
  }
  return <div className="panel list-item row between">
    <div><strong>企业管理员交接</strong>
      <div className="muted small-text">{pending ? (recipient ? '由 ' : '交给 ') + other?.name + ' · ' +
        formatTime(pending.expires_at) + ' 到期' : '由另一位在用成员接任，仅交接企业管理权限。'}</div>
      {pending && <p>{pending.reason}</p>}
    </div>
    {pending ? (recipient ? <div className="gov-actions">
      <button className="btn small" onClick={() => decide('reject').catch(err => notify(err.message, 'error'))}>拒绝</button>
      <button className="btn small primary" onClick={() => setAccept(true)}>接受企业交接</button>
    </div> : <button className="btn small" onClick={() => decide('cancel').catch(err => notify(err.message, 'error'))}>撤销企业交接</button>)
      : <button className="btn small" onClick={() => setOpen(true)}>交接管理员</button>}
    {open && !pending && <Modal title="交接企业管理员" onClose={() => setOpen(false)}>
      <Form onSave={nominate} onCancel={() => setOpen(false)} submitLabel="发起企业交接">
        <label className="field">继任成员<select name="to_user_id" required defaultValue="">
          <option value="" disabled>请选择继任者</option>
          {choices.map(u => <option key={u.id} value={u.id}>{u.name} · {u.email}</option>)}
        </select></label>
        <label className="field">交接原因<textarea name="reason" required maxLength="200" rows={3}
          placeholder="对方和企业审计可见" /></label>
        <p>{terms}邀请接任有效期为七天。</p>
        <label className="row"><input type="checkbox" required />我已确认交接人及权限变化</label>
      </Form>
    </Modal>}
    {accept && recipient && <Confirm title="接受企业管理员交接" message={terms} confirmLabel="确认接任"
      onClose={() => setAccept(false)} onConfirm={() => decide('accept')} />}
  </div>;
}
