import React, { useEffect, useState } from 'react';
import { ScrollText } from 'lucide-react';
import { api, Empty, formatTime, PageHeader, roleNames } from './ui.jsx';
import Operations from './Operations.jsx';

const operations = {
  'chat.create': '创建群聊', 'chat.update': '编辑群聊', 'chat.access': '调整群内 Agent 权限', 'chat.message': '发送群消息',
  'sandbox.configure': '配置空间沙箱', 'sandbox.execute': '执行沙箱脚本', 'sandbox.save': '保存沙箱产物',
  'database.restore': '从备份恢复数据库',
  'admin.nominate': '发起企业管理交接', 'admin.cancel': '撤销企业管理交接',
  'admin.reject': '拒绝企业管理交接', 'admin.accept': '接受企业管理交接',
  'oidc.provision': '单点登录加入企业', 'oidc.link': '绑定企业身份',
  'skill.create': '创建技能', 'skill.update': '更新技能', 'skill.enable': '启用技能', 'skill.disable': '停用技能',
  'model.create': '添加模型', 'model.update': '编辑模型', 'model.enable': '启用模型',
  'model.disable': '停用模型', 'model.delete': '删除模型',
  'agent.model': '调用模型', 'agent.start': '启动 Agent', 'agent.complete': '完成 Agent 任务', 'agent.failed': 'Agent 任务失败',
  'agent.rebind': '更新知识库绑定',
  'agent.stop': '停止 Agent 任务', 'agent.interrupted': '服务重启中断任务',
  'memory.change': '维护记忆', 'conversation.create': '创建对话', 'conversation.delete': '删除对话',
  'chat.task': '更新群任务', 'chat.task.export': '导出群任务试点汇总', 'chat.transfer': '移交群主',
  'skill.share': '分享技能', 'skill.offer': '处理技能邀请',
  'tool.call': '外部工具调用', 'tool.configure': '调整工具状态',
  'tool.reconcile': '核对外部写入',
  'agent.policy': '调整运行策略', 'app.deploy': '部署应用', 'app.rollback': '回滚应用',
  'app.stop': '停止应用', 'app.query': '查询应用', 'source.create': '绑定数据源', 'source.start': '开始同步',
  'source.register': '接入空间数据源', 'source.credential': '更新数据源凭据', 'source.remove': '删除空间数据源',
  'source.schedule': '设置定时同步', 'source.unschedule': '停止定时同步', 'agent.limits': '调整 Agent 能力上限',
  'source.sync': '同步资料', 'source.failed': '同步失败', 'source.disconnect': '断开数据源',
  'source.requirement': '调整来源必需性', 'source.list': '查看空间数据源', 'source.services': '查看知识库同步与服务',
  'mcp.create': '创建 MCP 服务', 'mcp.stop': '停用 MCP 服务', 'mcp.issue': '签发 MCP 令牌',
  'mcp.revoke': '撤销 MCP 令牌', 'mcp.call': '调用 MCP 工具',
  'tenant.create': '创建企业', 'session.login': '账号登录', 'session.logout': '退出登录',
  'invite.create': '邀请企业成员', 'invite.revoke': '撤销邀请', 'invite.accept': '加入企业',
  'user.enable': '启用成员', 'user.disable': '停用成员',
  'space.create': '创建空间', 'space.rename': '重命名空间', 'member.add': '添加空间成员',
  'member.role': '调整成员角色', 'member.remove': '移除成员', 'member.leave': '退出空间',
  'transfer.request': '发起转让', 'transfer.accept': '接受转让', 'transfer.reject': '拒绝转让',
  'transfer.cancel': '取消转让', 'transfer.recovery': '发起应急交接',
  'hub.create': '创建共享空间', 'hub.dissolve': '解散共享空间',
  'hub.apply': '申请加入', 'hub.invite': '邀请空间', 'hub.approve': '批准加入', 'hub.reject': '拒绝加入',
  'hub.accept': '接受空间邀请', 'hub.decline': '拒绝空间邀请', 'hub.cancel': '撤销申请或邀请',
  'hub.leave': '退出共享空间', 'hub.remove': '移除参与空间', 'resource.create': '创建资源',
  'resource.list': '查询资源目录', 'resource.read': '查看资源', 'resource.update': '更新资源',
  'resource.download': '下载资源', 'resource.acl': '调整成员资源权限', 'grant.create': '发布共享授权',
  'grant.update': '修改共享授权', 'grant.revoke': '撤回共享授权', 'draft.submit': '提交修订', 'draft.compare': '对照修订',
  'draft.approve': '通过修订', 'draft.reject': '拒绝修订', 'export.queue': '提交导出',
  'export.ready': '完成导出', 'export.cancel': '取消导出', 'export.download': '下载导出文件',
  'kb.delete': '删除知识库', 'document.create': '新增文档', 'document.update': '更新文档',
  'document.remove': '移除文档', 'document.submit': '提交文档修订', 'document.list': '查看文档列表',
  'document.search': '检索文档', 'document.read': '读取文档原文', 'document.download': '下载文档',
  'document.retry': '重试文档索引', 'document.index': '完成文档索引', 'document.failed': '文档索引失败',
};

const terms = {
  ...roleNames, run: '运行', allow: '允许运行', deny: '禁止运行', all: '全部', none: '禁止访问', inherit: '跟随角色', read: '只读', write: '读写',
  download: '下载', new: '未加入', pending: '待审批', invited: '已邀请', active: '已加入',
  left: '已退出', rejected: '已结束', search: '检索片段', original: '读取原文',
};

const requests = {
  'GET /api/spaces/:spaceId/sources': '查看空间数据源与 MCP 服务', 'POST /api/spaces/:spaceId/sources': '接入空间数据源',
  'PUT /api/spaces/:spaceId/sources/:sourceId': '更新数据源凭据', 'DELETE /api/spaces/:spaceId/sources/:sourceId': '删除空间数据源',
  'POST /api/resources/:id/connectors': '绑定数据源', 'DELETE /api/resources/:id/connectors/:connectionId': '断开数据源',
  'POST /api/resources/:id/mcp': '创建 MCP 服务', 'DELETE /api/resources/:id/mcp/:endpointId': '停用 MCP 服务',
  'GET /api/spaces/:spaceId/sandbox': '查看沙箱配置', 'PUT /api/spaces/:spaceId/sandbox': '修改沙箱配置',
  'GET /api/spaces/:spaceId/chats': '查看群聊列表', 'POST /api/spaces/:spaceId/chats': '创建群聊',
  'GET /api/spaces/:spaceId/chats/options': '查看群聊候选成员',
  'GET /api/spaces/:spaceId/chats/:chatId': '查看群聊', 'PUT /api/spaces/:spaceId/chats/:chatId': '修改群聊',
  'PUT /api/spaces/:spaceId/chats/:chatId/access': '调整群内 Agent 权限',
  'POST /api/spaces/:spaceId/chats/:chatId/messages': '发送群消息',
  'POST /api/spaces/:spaceId/chats/:chatId/tasks/comparison/export': '导出群任务试点汇总',
  'POST /api/resources/:id/runs': '运行 Agent', 'GET /api/resources/:id/runs': '查看运行记录',
  'PUT /api/spaces/:spaceId/agent-policy': '修改 Agent 运行策略',
  'GET /api/spaces/:spaceId/agent-activity': '查看空间运行情况',
  'POST /api/spaces/:spaceId/agent-activity/:runId/stop': '停止空间任务',
  'POST /api/resources/:id/deployment': '部署应用', 'POST /api/resources/:id/app-query': '查询应用',
  'GET /api/resources': '查询资源目录', 'GET /api/resources/:id': '查看资源',
  'GET /api/resources/:id/download': '下载资源', 'POST /api/resources/:id/exports': '提交导出',
  'GET /api/exports/:id/download': '下载导出文件', 'PUT /api/resources/:id': '修改资源',
  'POST /api/resources/:id/grants': '发布共享授权', 'PUT /api/grants/:id': '修改共享授权',
  'DELETE /api/grants/:id': '撤回共享授权', 'POST /api/drafts/:id/review': '审核修订',
  'DELETE /api/resources/:id': '删除知识库',
  'GET /api/resources/:id/documents': '查看文档列表', 'POST /api/resources/:id/documents': '新增文档',
  'GET /api/resources/:id/documents/search': '检索文档',
  'GET /api/resources/:id/documents/:docId': '读取文档原文',
  'PUT /api/resources/:id/documents/:docId': '更新文档',
  'DELETE /api/resources/:id/documents/:docId': '移除文档',
  'POST /api/resources/:id/documents/:docId/retry': '重试文档索引',
  'GET /api/resources/:id/documents/:docId/download': '下载文档',
  'GET /api/audit': '查看审计记录',
};

function actionName(action) {
  if (action.startsWith('POST /api/hubs/:hubId/spaces/:spaceId/')) {
    return operations['hub.' + action.split('/').at(-1)] || action;
  }
  return operations[action] || requests[action] || action;
}

function operationDetail(event, directory) {
  if (!event.detail || event.action === 'resource.create') return '';
  if (!/^(member|hub|grant)\.|^resource\.acl$/.test(event.action)) return event.detail;
  return event.detail.split(' ').map(word => Object.hasOwn(terms, word)
    ? terms[word] : directory.find(space => space.id === word)?.name || word).join(' ');
}

export default function AuditPage({ data, space }) {
  const [all, setAll] = useState(!!data.user.is_admin);
  const [result, setResult] = useState('');
  const [history, setHistory] = useState(null);
  const [error, setError] = useState('');
  const [page, setPage] = useState([]);
  const canManage = space && ['owner', 'admin'].includes(space.role);
  const query = new URLSearchParams();
  if (!all && space) query.set('space_id', space.id);
  if (result) query.set('result', result);
  if (page.length) query.set('before', page.at(-1));
  const path = '/audit?' + query;
  useEffect(() => {
    let active = true;
    setError('');
    setHistory(null);
    api(path).then(response => {
      if (active) setHistory(response);
    }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [path, data]);

  return <>
    <PageHeader title="审计日志" description="按时间查看成员操作、授权结果和资源访问路径。" />
    {(all || canManage) && <Operations key={all ? 'tenant' : space.id} tenant={all} {...{ space, data }} />}
    <div className="panel">
      <div className="toolbar">
        {!!data.user.is_admin && space && <select aria-label="审计范围" value={all ? 'tenant' : 'space'}
          onChange={event => { setPage([]); setAll(event.target.value === 'tenant'); }}>
          <option value="tenant">整个企业</option>
          <option value="space">{space.name}</option>
        </select>}
        {!data.user.is_admin && canManage && <strong>{space.name}</strong>}
        <select aria-label="授权结果" value={result} onChange={event => { setPage([]); setResult(event.target.value); }}>
          <option value="">全部结果</option><option value="allowed">允许</option><option value="denied">拒绝</option>
        </select>
      </div>
      {error && <div className="error">{error}</div>}
      {history && (history.events.length ? <div className="table-wrap"><table className="audit-table">
        <thead><tr><th>时间</th><th>操作人</th><th>操作</th><th>范围与对象</th><th>结果</th></tr></thead>
        <tbody>{history.events.map(event => {
          const pathLabel = [event.space_name, event.shared_name, event.resource_name, event.target_name]
            .filter(Boolean).join(' / ');
          return <tr key={event.id}>
            <td className="muted" title={event.created_at}>{formatTime(event.created_at)}</td>
            <td>{event.actor_name || '未认证'}{event.executor === 'worker' && ' · 后台任务'}</td>
            <td className="audit-action" title={event.action}>{actionName(event.action)}</td>
            <td className="audit-path">{pathLabel || data.tenant.name}
              {event.version != null && <span className="muted"> · v{event.version}</span>}
              {event.detail && <div className="muted small-text">{operationDetail(event, data.directory)}</div>}
            </td>
            <td>{event.result === 'denied' ? <span className="badge red">拒绝</span> : <span className="badge green">允许</span>}</td>
          </tr>;
        })}</tbody>
      </table></div> : <Empty title="暂无匹配的审计记录" icon={ScrollText} />)}
      {history && (page.length > 0 || history.more) && <div className="toolbar">
        <button className="btn small" disabled={!page.length} onClick={() => setPage(page.slice(0, -1))}>上一页</button>
        <button className="btn small" disabled={!history.more} onClick={() => setPage([...page, history.events.at(-1).id])}>下一页</button>
      </div>}
    </div>
  </>;
}
