# 知识库数据源和只读 MCP 服务

本文只介绍资料同步与对外只读查询。要由成员手动调用外部 API 或 MCP 工具，请另行配置[工具与审批](tools.md)。两者使用独立的授权和调用入口。

## 接入数据源

1. 在「资源库 → 本空间」打开最新版本的知识库，选择「数据源与 MCP」。未配置数据源时，空间所有者可以在这里复制空间 ID。
2. 部署管理员按空间登记固定的数据源和凭据。把下例中的空间 ID、地址换成实际值，通过部署环境提供 `PRODUCTS_TOKEN`。每个数据源使用只读凭据，只应提供允许本空间保存和索引的资料。
3. 重启服务。空间所有者点击「接入数据源」，选中来源并确认，再点「立即同步」或配置「定时同步」。成功后回到「文档」查看索引状态。同步文档由上游维护，在平台内只读。
4. 需要跨空间共享时，部署配置须允许共享，空间所有者还须在接入时勾选允许共享，并在「授权管理」发布包含这些文档的知识库版本。上游限定本空间的文档始终不会进入共享版本。

```sh
export CONNECTOR_SOURCES='[
  {
    "id": "products",
    "name": "产品手册",
    "space_id": "替换为实际空间ID",
    "kind": "api",
    "url": "https://data.example.org/kb/products",
    "token_env": "PRODUCTS_TOKEN",
    "allow_share": true,
    "ttl_minutes": 1440
  },
  {
    "id": "catalog",
    "name": "文档目录",
    "space_id": "替换为实际空间ID",
    "kind": "mcp",
    "url": "https://mcp.example.org/catalog"
  }
]'
npm start
```

`id` 在同一空间内唯一，限 1 至 64 个英文字母、数字、点、短横线或下划线。`name`、`token_env`、`allow_share` 和 `ttl_minutes` 可省略。凭据引用是提供 Bearer 令牌的环境变量名，只随服务端请求发送。来源固定为 HTTPS 地址，本机回环地址允许 HTTP，禁止重定向。页面只列出本空间可用的来源名称和类型。变更地址、凭据引用、时效或共享政策后，需要断开原连接再接入。

### API 格式

平台发送 GET，请返回 UTF-8 的 `application/json`。可直接返回文档数组，或按下例返回分页结果。下一页将向同一地址追加经编码的 `cursor` 参数，最后一页省略 `nextCursor`。各页合起来必须是完整快照。

```json
{
  "documents": [
    { "id": "faq-1", "name": "售后政策.md", "content": "保修期为两年。" },
    { "id": "faq-2", "name": "内部说明.txt", "content": "售后联系人列表", "scope": "local" }
  ],
  "nextCursor": "page-2"
}
```

记录的 `id` 是稳定且唯一的字符串，文件名以 `.txt`、`.md` 或 `.markdown` 结尾。`scope` 可省略，也可指定 `local` 或 `shared`。同一知识库不接受重名或正文相同的文档。每条记录只接受这四种字段，以免遗漏其他权限字段。

### MCP 资源格式

远程服务器需要支持 [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 和 [Resources](https://modelcontextprotocol.io/specification/2025-11-25/server/resources)。支持 2025-11-25、2025-06-18 和 2025-03-26 三个协议版本。客户端完成初始化后，分页请求 `resources/list`，按 URI 调用 `resources/read`。每次读取需要返回与请求 URI 一致的一份文本资源。资源名称缺少文本扩展名时追加 `.txt`。URI 仅用于同一 MCP 服务内的读取请求，平台不会将它当作独立网络地址访问。当前不调用上游工具，也不处理二进制或模板资源。

### 定时同步

新接入和升级前已有的来源默认只手动同步。空间所有者可为单条连接选择「定时同步」，填写 5 至 10080 分钟的同步间隔并保存。计划从保存时起计时，经过一个间隔后执行首次同步。若需要马上获取资料，可先点「立即同步」。建议间隔短于来源时效，为上游响应、排队和重试留出时间。

计划存放在 SQLite。服务每 5 秒领取一项到期任务，重启后继续处理，错过的多次同步合并成一次。每个空间最多 10 条计划。手动和定时任务共享 4 个并发名额，同一知识库同时只运行一个任务。进程中断后，未完成任务的占用在领取后 30 秒失效。任一次成功同步都会重置失败次数，并将下次任务排在一个间隔之后。

定时任务使用创建计划的所有者身份，用户退出登录后继续执行。每次向上游请求以及提交前，服务复查账号、所有权、计划、来源配置、连接状态和知识库版本。发生网络、格式或版本冲突错误时，定时任务按原间隔的 2 倍、4 倍、8 倍依次退避，上限为 24 小时和原间隔的较大值。页面显示连续失败次数和下次重试时间。

要停止任务，在「调整计划」取消勾选「启用定时同步」并保存。已发出的上游请求可能完成，旧计划不能继续分页或写入。停止计划后可手动同步，仍有效的快照保留到过期。转移所有权、禁用计划所有者、删除知识库、断开连接或移除部署白名单都会取消计划。重新开放后需要当前所有者重新设置。

### 同步、撤权与时效

- 单次同步最多 8 页、32 份文档，累计响应上限 4 MiB，单篇正文上限 512 KiB，网络超时 15 秒。手动同步在访问上游前和提交时复查发起人的会话、所有权、知识库版本及连接状态。
- 每次拉取完整快照，仅给变化的文档写入新修订。整批变更原子生成一个知识库版本。相同快照只更新时效。缺失记录视作上游移除，**空列表会移除该来源的所有文档**。移除后历史、共享、检索和 MCP 入口也会隐藏这些文档。断开连接同样隐藏该来源的所有历史文档。数据库仍保留历史记录。
- 开始同步后暂时隐藏旧文档，失败时保持隐藏，成功后按时效重新开放。默认 24 小时，可用 `ttl_minutes` 设置 1 至 10080 分钟。过期后暂停访问，直至下次成功同步。同步之间不会主动检测上游变化。收紧共享范围并同步后，已发布旧版本也会隐藏对应文档。
- 只接入允许此空间统一访问的固定范围。尚未实现上游逐用户 ACL 映射。需要即时同步权限变更、上游不允许保留副本的资料请勿导入。

## 将知识库发布为 MCP Server

1. 来源空间所有者在「数据源与 MCP」新建 MCP 服务。可为本空间和每个已授权的共享空间各建一个服务。共享服务须先在「授权管理」发布知识库。
2. 获授权成员从所在空间进入本地或共享知识库，在「MCP 服务」生成个人令牌，按需勾选检索片段、读取原文。将显示的端点地址和 `Authorization` 请求头保存在可信的 MCP 客户端中。只显示一次，令牌有效期为 12 小时。生产环境请使用 HTTPS。
3. 客户端通过 Streamable HTTP 发送 JSON-RPC 请求。端点为 `/api/mcp/<服务ID>`，使用 `Authorization: Bearer <个人令牌>`。以下命令假定已在当前环境提供 `MCP_URL` 和 `MCP_TOKEN`。

```sh
mcp_request() {
  curl --silent --show-error --fail-with-body "$MCP_URL" \
    -H "Authorization: Bearer $MCP_TOKEN" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2025-11-25' \
    --data "$1"
}
mcp_request '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"example","version":"1"}}}'
mcp_request '{"jsonrpc":"2.0","method":"notifications/initialized"}'
mcp_request '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
mcp_request '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search","arguments":{"q":"保修"}}}'
```

[工具调用](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)支持 `search` 和 `get_document`，后者以 `{"id":"文档ID"}` 为参数。具备读取原文权限的令牌还支持 `resources/list` 和 `resources/read`。每次请求根据个人令牌范围、当前成员关系、知识库和文档权限判定。本空间服务读取最新快照，共享服务读取当前授权发布的版本。

撤销或重置令牌、停用服务、撤回共享授权后，旧令牌无法继续使用。停用后重新创建会生成新地址。令牌在数据库只保存摘要，浏览器会话不能直接调用 MCP。实现采用无状态 HTTP POST 和 JSON 响应，暂未提供企业 OAuth 发现和授权流程、服务端主动推送或写入工具。
