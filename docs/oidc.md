# 企业单点登录

同域支持将一个 OIDC 发行方绑定到一个已有企业。绑定后，多位成员可以用各自的企业账号登录。成员在同域内拥有的企业角色、空间和资源授权仍由同域管理。

## 配置发行方

1. 先按 [启动说明](../README.md#启动) 创建企业，使用与企业账号一致的邮箱。在「企业成员」页底部复制企业 ID。
2. 在企业身份提供方注册机密 Web 客户端，启用授权码、PKCE S256 和 `client_secret_basic`，注册精确回调地址 `https://team.example.com/api/oidc/callback`。身份提供方需要支持 OIDC 发现、JWKS 和签名 ID Token，允许 `openid email profile`，在 ID Token 中提供 `sub`、`email` 和布尔值 `email_verified: true`。可选的 `name` 用作新成员的姓名。
3. 由部署平台向服务端进程注入下列环境变量，再执行 `npm start`。示例中的域名、企业 ID 和客户端信息均须替换。请将客户端密钥存入部署平台的密钥管理服务，避免写入前端或提交到仓库。

```sh
export OIDC_ISSUER=https://id.example.com/realms/company
export OIDC_TENANT_ID=00000000-0000-0000-0000-000000000000
export OIDC_CLIENT_ID=agent-team
export OIDC_REDIRECT_URI=https://team.example.com/api/oidc/callback
export SECURE_COOKIE=1
# OIDC_CLIENT_SECRET 由部署平台注入
npm start
```

`OIDC_ISSUER` 填写发行方地址，服务会自动请求发现文档。线上使用 HTTPS，反向代理需保留原始 Host 和回调查询参数，避免在代理日志中收集回调参数。仅本机开发可使用 HTTP 回环地址，例如 `http://127.0.0.1:3100/api/oidc/callback`，此时须取消 `SECURE_COOKIE=1`。系统默认保留本地登录。完全不配置这些 OIDC 变量时，界面只显示本地登录。

## 成员如何加入

- **已有账号**先用本地密码登录，在「企业成员」中选择「绑定企业账号」，完成身份提供方的登录。绑定时同域会再次验证发起绑定的原会话，两个账号的已验证邮箱须匹配。企业管理员也使用此流程。
- **新增成员**由管理员创建邮箱邀请，再从一次性邀请链接选择「使用企业单点登录加入」。回调时会重新确认邀请的企业、邮箱、有效期和撤销状态。新成员没有本地密码或管理员权限，可自行创建空间，或由空间管理员添加为成员。
- **后续登录**直接选择「企业单点登录」。同域通过发行方和主体标识 `(iss, sub)` 查找绑定的账号，核对企业、已验证邮箱和启用状态。同邮箱的其他主体无法接管该账号。邮箱变更、重新分配或主体迁移需要管理员先核实身份，当前没有自动换绑功能。

在所有必需账号都绑定并验证成功后，单企业部署可选择 `OIDC_ONLY=1`，重启后会在**整个实例**禁用密码登录、本地企业注册和本地邀请注册。其他企业的本地账号届时也无法重新登录。已有会话仍按原到期时间失效。

## 验证与限制

- `GET /api/oidc` 返回是否已配置单点登录及是否允许本地登录。配置完整后才会显示单点登录按钮。连接发行方时校验发行方标识、签名、受众、有效期、nonce 和一次性 state。浏览器发起的登录尝试有效期为 5 分钟，同时打开多个登录页时请完成最后一次尝试。协议细节见 [OpenID Connect Core](https://openid.net/specs/openid-connect-core-1_0.html#CodeFlowAuth) 和 [openid-client](https://github.com/panva/openid-client)。
- 同域不保存发行方的访问令牌、刷新令牌或 ID Token。登录成功后签发 12 小时的同域会话。退出仅注销同域会话。管理员在「企业成员」中停用账号会立即使其所有同域会话失效。身份提供方处的停用和退出不会自动注销同域会话。
- `node --test test/oidc.test.js test/accounts.test.js` 使用本地 HTTP 身份提供方、临时 RSA 密钥和内存数据库，覆盖邀请、显式绑定、签名及声明校验、重放、撤销和停用。接入实际发行方后，请另用两个测试账号验证登录、邀请、建空间和停用。
