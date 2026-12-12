import React from 'react';
import { Check } from 'lucide-react';
import './knowledge.css';

const steps = ['新建知识库', '添加文档', '创建问答 Agent', '试问并核对引用'];

export default function FirstAnswer({ step, children }) {
  return <section className="first-answer" aria-label="首次问答引导">
    <ol>{steps.map((name, i) => <li key={name} aria-current={step === i ? 'step' : undefined}
      className={step > i ? 'finished' : ''}>
      <span aria-hidden="true">{step > i ? <Check size={14} /> : i + 1}</span>{name}
    </li>)}</ol>
    <div className="first-answer-body">{children}</div>
  </section>;
}
