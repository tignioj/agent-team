# 工具与审批

工具由部署方登记，空间所有者启用，编辑者绑定到本空间 Agent。只有具备相应角色、Agent 运行权及工具使用权的成员能手动发起。模型无法决定发起调用、选择服务、替换参数或批准写入。工具不会随 Agent 的共享授权传播。导入资料请使用[知识库数据源](connectors.md)。

## 登记固定操作

企业管理员在「企业成员」确认企业 ID，空间所有者可在「技能与配额 → 工具与审批」核对空间 ID。将下例的标识、地址替换成获准使用的值，作为 JSON 数组传入 `AGENT_TOOLS`。凭据由部署环境以独立环境变量注入。需要认证时配置 `token_env`，平台会附加 Bearer 凭据。不要在配置、技能、前端表单或版本库中放置实际密钥。

```json
[
  {
    "id": "order_status",
    "name": "查询试点订单进度",
    "tenant_id": "TENANT_ID",
    "space_id": "SPACE_ID",
    "kind": "api",
    "mode": "read",
    "url": "https://tools.example.org/pilot/status",
    "token_env": "PILOT_READ_TOKEN",
    "roles": ["owner", "admin", "editor"],
    "allow_model": false,
    "parameters": [
      { "name": "order", "label": "试点单号", "type": "text", "limit": 40 }
    ]
  },
  {
    "id": "create_followup",
    "name": "创建售后跟进单",
    "tenant_id": "TENANT_ID",
    "space_id": "SPACE_ID",
    "kind": "mcp",
    "operation": "create_followup",
    "mode": "write",
    "url": "https://tools.example.org/pilot/mcp",
    "token_env": "PILOT_WRITE_TOKEN",
    "roles": ["owner", "admin", "editor"],
    "parameters": [
      { "name": "order", "type": "text", "label": "试点单号", "limit": 40 },
      { "name": "priority", "type": "choice", "choices": ["一般", "加急"] },
      { "name": "days", "type": "number", "min": 1, "max": 7 },
      { "name": "callback", "type": "boolean", "optional": true }
    ]
  }
]
```

将配置和凭据注入部署环境后，先执行 `npm run tools:check`。它离线检查定义和凭据是否存在，只输出条目位置与错误类别，不访问数据库或外部系统。有效条目数为零时请检查当前进程是否拿到了配置。检查不会验证业务账号、网络可达性或真实权限。

- 平台从进程环境读取，不主动加载 `.env`。每项对应一个固定的 HTTPS 地址，回环地址可使用 HTTP。地址不含用户信息、查询串或片段，不跟随重定向。最多登记 256 项，同一企业及空间内的工具 ID 应唯一。工具 ID 与 MCP 操作名以英文字母开头，最长 64 字符，可包含数字、下划线、点和连字符。含未知字段或不合法角色的定义不会启用，冲突的同名 ID 均不可用。
- 一个操作最多声明 12 个不同参数，默认必填。`text` 限单行，默认 200 字、最高 1,000 字。`number` 必须指定上下界，允许小数。`choice` 最多 50 个不重复选项。`boolean` 接收布尔值。服务端再次验证参数，额外字段会被拒绝。实现见[工具契约](../shared/tool-contracts.ts)。
- `api` 发送 POST，正文示例为 `{"arguments":{"order":"A-17"}}`，成功响应为 JSON，如 `{"result":{"status":"已发货"}}`。写入成功也可返回 HTTP 204。`mcp` 使用 Streamable HTTP 完成初始化，再调用固定的 `tools/call`，只接受文本内容。调用链限时 12 秒，响应读取预算 64 KiB，结果文本最多 32 KiB。
- 仅接入使用固定服务凭据且整个授权角色都可访问的业务范围。上游必须保证读操作无副作用，并按业务对象检查范围。平台没有上游逐用户身份映射。读写分开配置，写入服务应记录并去重 `Idempotency-Key`，其值是平台调用记录的请求 ID。

## 启用与验证

1. 重启服务后，空间所有者在「技能与配额 → 工具与审批」核对工具并启用。在 Agent 编辑页绑定最多 6 个工具，保存新版本。部署定义改变后旧绑定停止生效，应重新审核、启用并更新 Agent 版本。
2. 在本空间 Agent 运行页填写参数并确认发送。读取结果只返回发起人。最多 16 KiB 的结果可在 5 分钟内由同一人在同一 Agent 版本下加入一次临时问答。与保存的对话、附件、记忆、产物分开使用。模型处理还需定义启用 `allow_model`、相关空间允许模型并由用户单次确认。
3. 写入先生成待审批申请，15 分钟内有效。申请人可撤回，另一位同样有权运行此 Agent 和工具的空间所有者或管理员核对参数后可拒绝或确认执行。审批方不能修改参数。若空间只有一位管理者，请让另一位有权限的成员发起申请。
4. 在「写入审批与调用记录」按本人发起、待审批、待核对筛选，逐页查看。待审批期间服务器保存参数，审批、撤销、拒绝或过期清理后清空。调用日志保留请求 ID、工具、发起与审批身份、时间及状态。工具响应不会进入持久化记录。每人每天最多 50 次申请或读取，每空间 200 次，按 UTC 统计，最多 3 次并发调用。
5. 若状态为「外部结果待核实」，不要直接重发。由申请人以外的所有者或管理员通过请求 ID 检查外部记录，再点「记录核对结果」。标记“已写入”或“未写入”只记账，不再次执行。服务重启不会自动重放可能已经发出的写入。

本地回归使用临时 API 和 MCP 服务，不连接真实工单系统。

```sh
node --test test/tools.test.js
npm run build
node --test test/browser/skills.test.js
```
