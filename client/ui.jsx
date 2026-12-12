import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Layers2, X } from 'lucide-react';

const providers = new Map([['', '不接入'], ['docker', '本地 Docker'], ['remote-docker', '远程 Docker'], ['cubesandbox', 'CubeSandbox']]);
export const providerName = key => providers.get(key);

export const roleNames = { owner: '所有者', admin: '管理员', editor: '协作者', viewer: '访客' };

let actingUser;

export function setActingUser(userId) {
  actingUser = userId;
}

export async function api(path, { body, method = 'GET', view, ...options } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const actor = actingUser;
  if (actor && path !== '/session') headers['X-Acting-User'] = actor;
  const previous = view?.current;
  if (method === 'GET' && previous?.actor === actor && previous?.path === path) {
    headers['If-None-Match'] = previous.tag;
  }
  const response = await fetch('/api' + path, {
    ...options, method,
    headers,
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const tag = response.headers.get('ETag');
  if (response.status === 304 && tag && headers['If-None-Match'] === tag) {
    // Some browsers expose an empty stream for a manually validated GET.
    // Drain it so a completed refresh is not reported as an aborted request.
    await response.text();
    return previous.data;
  }
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== '/login') {
      window.dispatchEvent(new Event('session-expired'));
    }
    throw Object.assign(new Error(result.error || '操作失败'), { status: response.status });
  }
  if (view && tag && method === 'GET' && !options.signal?.aborted && actingUser === actor) {
    view.current = { path, actor, tag, data: result };
  }
  return result;
}

export function formatTime(value) {
  const iso = typeof value === 'string' && value.includes(' ') ? value.replace(' ', 'T') + 'Z' : value;
  return new Date(iso).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export function Logo() {
  return <div className="logo"><span><Layers2 size={21} strokeWidth={2.3} /></span>同域</div>;
}

export function Avatar({ name }) {
  return <span className="avatar">{Array.from(name || '?')[0].toUpperCase()}</span>;
}

export function PageHeader({ title, description, children }) {
  return <div className="page-header">
    <div><h1>{title}</h1>{description && <p className="muted">{description}</p>}</div>
    {children && <div className="row">{children}</div>}
  </div>;
}

export function Empty({ icon: Icon, title, description, children }) {
  return <div className="empty">
    {Icon && <span className="empty-icon"><Icon size={27} /></span>}
    <h3>{title}</h3>
    {description && <p className="muted">{description}</p>}
    {children}
  </div>;
}

export function Modal({ title, wide, onClose, children }) {
  const dialog = useRef(null);
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);
  return createPortal(<dialog className={wide ? 'modal wide' : 'modal'} ref={dialog}
    aria-label={title} onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="modal-header row between">
      <h2>{title}</h2>
      <button type="button" aria-label="关闭" className="icon-btn" onClick={onClose}><X size={19} /></button>
    </div>
    <div className="modal-body">{children}</div>
  </dialog>, document.body);
}

export function Confirm({ title, message, onClose, onConfirm, confirmLabel = '确认' }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    setBusy(true);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }
  return <Modal title={title} onClose={() => !busy && onClose()}>
    <div>{message}</div>
    {error && <p className="error">{error}</p>}
    <div className="modal-actions">
      <button className="btn" disabled={busy} onClick={onClose}>取消</button>
      <button className="btn danger" disabled={busy} onClick={submit}>{confirmLabel}</button>
    </div>
  </Modal>;
}

export function Form({ onSave, submitLabel, onCancel, children, disabled = false }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event) {
    event.preventDefault();
    if (busy || disabled) return;
    setBusy(true);
    setError('');
    try {
      await onSave(Object.fromEntries(new FormData(event.currentTarget)));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  return <form onSubmit={submit}>
    <div className="stack">
      {children}
      {error && <div className="error" role="alert">{error}</div>}
    </div>
    <div className="modal-actions">
      {onCancel && <button className="btn" type="button" onClick={onCancel}>取消</button>}
      <button className="btn primary" disabled={busy || disabled}>{busy ? '正在提交…' : submitLabel}</button>
    </div>
  </form>;
}
