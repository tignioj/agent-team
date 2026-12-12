import React, { useEffect, useState } from 'react';
import { api, Form, Modal, formatTime } from './ui.jsx';

export default function SkillOffers({ path, items, owner, close, imported }) {
  const url = path + '/skill-offers';
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let active = true;
    api(url).then(result => { if (active) { setData(result); setError(''); } })
      .catch(err => { if (active) { setData(null); setError(err.message); } });
    return () => { active = false; };
  }, [url, tick]);
  const enabled = items.filter(item => item.enabled);
  async function decide(row, action, name) {
    try {
      await api(url + '/' + row.id, { method: 'POST', body: { action, name } });
      if (action === 'accept') imported();
      else setTick(n => n + 1);
    } catch (err) { setError(err.message); }
  }
  return <Modal title="跨空间分享技能" wide onClose={close}>
    <div className="stack">
      <p className="muted">仅分享当前版本的说明、参数模板与输出格式。邀请 7 天内有效。接收方得到独立副本，后续撤回或更新不影响已有副本。</p>
      {error && <p className="error">{error}</p>}
      {!data ? null : <>
        {owner && (data.targets.length && enabled.length ? <Form onSave={async values => {
          const skill = enabled.find(row => row.id === values.skill_id);
          const { target_id, hub_id } = data.targets[Number(values.destination)];
          await api(url, { method: 'POST', body: { skill_id: skill.id, version: skill.version, target_id, hub_id } });
          setTick(n => n + 1);
        }} submitLabel="发出分享邀请">
          <div className="form-grid">
            <label className="field">选择技能<select name="skill_id" required>
              {enabled.map(row => <option value={row.id} key={row.id}>{row.name} · v{row.revision}</option>)}
            </select></label>
            <label className="field">接收空间<select required name="destination" defaultValue="">
              <option value="" disabled>请选择</option>
              {data.targets.map((row, i) => <option key={i} value={i}>{row.hub} / {row.target}</option>)}
            </select></label>
          </div>
        </Form> : <p className="muted">请先启用技能，并与其他团队加入同一共享空间。</p>)}
        {data.outgoing.map(row => <div className="row between" key={row.id}>
          <span>{row.name} · v{row.revision} → {row.target} · 待接收</span>
          {owner && <button className="text-btn" onClick={() => decide(row, 'cancel')}>撤回邀请</button>}
        </div>)}
        <h3>收到的邀请 · {data.incoming.length}</h3>
        {data.incoming.map(row => <details key={row.id}>
          <summary>{row.source} · {row.name} · v{row.revision} · {formatTime(row.expires_at)} 到期</summary>
          <pre className="agent-text">{row.instructions}</pre>
          <Form submitLabel="导入为停用副本" onSave={values => decide(row, 'accept', values.name)}>
            <label className="field">副本名称<input name="name" required defaultValue={row.name} maxLength={48} /></label>
            <button type="button" className="text-btn" onClick={() => decide(row, 'decline')}>拒绝邀请</button>
          </Form>
        </details>)}
      </>}
    </div>
  </Modal>;
}
