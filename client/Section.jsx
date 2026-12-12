import React, { lazy, Suspense } from 'react';
import { CircleAlert } from 'lucide-react';
import { Empty } from './ui.jsx';

export default class Section extends React.Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    const { label = '页面', children } = this.props;
    if (this.state.failed) return <div className="panel" role="alert">
      <Empty icon={CircleAlert} title={label + '加载失败'}
        description={this.props.inline ? '请先复制未保存的内容，检查连接后重新加载页面。' : '请检查连接后重新加载页面。'}>
        {!this.props.inline && <button className="btn" type="button" onClick={() => location.reload()}>重新加载</button>}
      </Empty>
    </div>;
    return <Suspense fallback={<p role="status" className="muted">正在加载{this.props.inline && ' · '}{label}…</p>}>{children}</Suspense>;
  }
}

// Isolate a delayed or failed import from the enclosing form, resource
// tabs and navigation. Keep already typed fields and the close button live.
export function lazyPanel(load, label, name = 'default') {
  const Panel = lazy(async () => ({ default: (await load())[name] }));
  return function LazyPanel(props) {
    return <Section label={label} inline><Panel {...props} /></Section>;
  };
}
