import React, { useEffect, useState } from 'react';
import { api, Form, Modal } from './ui.jsx';
import { extractText } from './files.js';
import { lazyPanel } from './Section.jsx';

const TableInsight = lazyPanel(() => import('./TableInsight.jsx'), '表格');

const labels = { file: '静态产物', app: '动态应用' };

export function useSandboxFiles({ context, resource, sandbox, busy }) {
  const [single, setSingle] = useState(false);
  const [choice, setChoice] = useState('');
  const [file, setFile] = useState(null);
  const [options, setOptions] = useState([]);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const [output, setOutput] = useState('stdout');
  const path = '/resources/' + resource.id + '/sandbox-inputs?' + new URLSearchParams(context);
  useEffect(() => {
    if (!single || !sandbox) {
      setOptions([]); setFile(null); setChoice(''); setError(''); setSingle(false);
      return;
    }
    const controller = new AbortController();
    api(path, { signal: controller.signal }).then(rows => { if (!controller.signal.aborted) setOptions(rows); })
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [path, single, !!sandbox]);
  async function read(event) {
    const input = event.target.files[0];
    if (!input) return;
    event.target.value = '';
    setReading(true); setError(''); setFile(null);
    try {
      const format = input.name.toLowerCase().split('.').at(-1);
      if (!['txt','md','csv','tsv'].includes(format)) throw new Error('请选择 CSV、TSV、TXT 或 Markdown 文件');
      const { content } = await extractText(input, 65536);
      setFile({ kind: 'text', format, content });
    } catch (err) { setError(err.message); }
    finally { setReading(false); }
  }
  const doc = options.find(d => d.document_id === choice);
  const input = doc ? { kind: 'document', kb_id: doc.kb_id, version: doc.version, document_id: doc.document_id, revision: doc.revision }
    : choice === 'upload' ? file : null;
  const filename = file && choice === 'upload' ? 'input.' + file.format : doc
    ? 'input.' + (doc.name.toLowerCase().match(/\.(csv|tsv|md)(?:\.txt)?$/)?.[1] ?? 'txt') : '';
  const panel = <>
    <label className="row"><input type="checkbox" disabled={busy || reading} checked={single}
      onChange={e => setSingle(e.target.checked)} />独立文件分析 · 可预览并保存输出</label>
    {single && <>
      <div className="form-grid">
        <label className="field">输入文件<select disabled={busy || reading} value={choice} onChange={e => {
          setChoice(e.target.value); setFile(null); setError('');
        }}>
          <option value="">不传文件</option><option value="upload">本机文件</option>
          {options.map(d => <option key={d.document_id} value={d.document_id}>{d.name} · 知识库 v{d.version}</option>)}
        </select></label>
        <label className="field">收集输出<select value={output} disabled={busy} onChange={e => setOutput(e.target.value)}>
          <option value="stdout">标准输出 · print</option>
          {['result.csv','result.tsv','result.txt','result.md'].map(name => <option key={name}>{name}</option>)}
        </select></label>
      </div>
      {choice === 'upload' && <input type="file" aria-label="选择分析文件" accept=".csv,.tsv,.txt,.md"
        disabled={busy || reading} onChange={read} />}
      {filename && <strong>脚本读取 {filename}</strong>}
      <small className="muted">每次使用全新环境，结束后清理。输入限 64 KB 的 UTF-8 文本。仅列出已绑定且可读取和下载的本空间文档。
        {output === 'stdout' ? '标准输出上限 32 KB。' : '请将结果写入 ' + output + '，文件上限 20 KB。'}</small>
      {error && <p className="error">{error}</p>}
      <label className="row"><input type="checkbox" key={choice + output + filename} name="file_confirm" required disabled={busy} />
        同意在所接入的沙箱中处理所选文件并取回输出</label>
    </>}
  </>;
  return { panel, single, disabled: reading || !!(choice && !input), spec: { input, output } };
}

export function SandboxOutput({ result, context, resource, space, openArtifact }) {
  const [show, setShow] = useState(false);
  const [targets, setTargets] = useState([]);
  const [output, setOutput] = useState(resource.agent.outputs[0]);
  const [target, setTarget] = useState('');
  const [error, setError] = useState('');
  const path = '/resources/' + resource.id + '/runs/' + result.id + '/artifacts';
  async function open() {
    try {
      setError('');
      setTargets(await api(path + '?' + new URLSearchParams(context)));
      setShow(true);
    } catch (err) { setError(err.message); }
  }
  async function save(values) {
    const existing = targets.find(t => t.id === target);
    const artifact = await api(path, { method: 'POST', body: { ...context, version: resource.version, name: values.name,
      output, target_id: existing?.id, target_version: existing?.version, confirm_save: true } });
    setShow(false); openArtifact(artifact.id);
  }
  return <>
    <div className="row between"><strong>{result.file.name === 'stdout' ? '标准输出' : result.file.name}</strong>
      {space.role !== 'viewer' && output && <button className="btn" onClick={open}>保存为产物</button>}</div>
    <TableInsight table={result.file.table} />
    <details open={!result.file.table}><summary>输出原文</summary><pre className="sandbox-output">{result.file.content}</pre></details>
    {result.file.name !== 'stdout' && <details><summary>运行日志</summary><pre className="sandbox-output">{result.answer}</pre></details>}
    <p className="muted small-text">临时结果最多保留 10 分钟。{!output && '此 Agent 未开启产物保存。'}</p>
    {error && <p className="error">{error}</p>}
    {show && <Modal title="保存沙箱产物" onClose={() => setShow(false)}>
      <Form onSave={save} onCancel={() => setShow(false)} submitLabel={target ? '保存为新版本' : '创建产物'}>
        <label className="field">产物类型<select value={output} onChange={e => { setOutput(e.target.value); setTarget(''); }}>
          {resource.agent.outputs.map(o => <option key={o} value={o}>{labels[o]}</option>)}
        </select></label>
        <label className="field">保存位置<select value={target} onChange={e => setTarget(e.target.value)}>
          <option value="">新建产物</option>{targets.filter(t => t.kind === output).map(t =>
            <option key={t.id} value={t.id}>{t.name} · v{t.version} → v{t.version + 1}</option>)}
        </select></label>
        {!target && <label className="field">产物名称<input name="name" required maxLength={80} /></label>}
        <label className="row"><input type="checkbox" required />同意将输出正文保存到「{space.name}」，供有权成员访问</label>
        <small className="muted">不会保存脚本或原始输入文件。使用知识库的结果持续受原文权限约束。已有应用仍需所有者部署新版本。</small>
      </Form>
    </Modal>}
  </>;
}
