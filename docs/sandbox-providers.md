# Agent 临时沙箱接入

接入后按[文件分析与产物](agents.md#文件分析与产物)验证 CSV 输入、一次性环境、图表、保存与下载。普通 Python 会话支持复用目录，独立文件分析每次单独创建和清理环境。

部署方先在服务端指定 `SANDBOX_TENANT_ID` 和可用的运行环境，再由该企业的空间所有者在空间内选择一种环境，并设置 1 至 60 分钟的空闲时限。默认不开放沙箱。单独开启动态应用的 `APP_DOCKER` 不会开放脚本能力。

可以同时提供下列三种环境。每种环境由部署方统一指定连接地址、镜像或模板。服务端只在第一次执行时创建实例，因此选项可见只代表已配置。可在接入后执行 `print(2 + 3)` 验证实际连接。

## 本地 Docker

准备可用的 Linux Docker 引擎、Docker CLI 和受信任的 Python 镜像。

```sh
docker --host=unix:///var/run/docker.sock pull python:3.13-slim-bookworm
export SANDBOX_TENANT_ID='<企业 ID>'
SANDBOX_DOCKER=1 npm start
```

本地固定使用 Unix 套接字，默认路径为 `/var/run/docker.sock`。如需切换，以 `SANDBOX_DOCKER_SOCKET` 指定绝对路径。服务忽略环境中的 `DOCKER_HOST` 和 `DOCKER_CONTEXT`。

## 远程 Docker

在目标引擎上预装相同的 Python 镜像，为服务账号配置 SSH 密钥和经过核验的主机密钥，确保可通过 [Docker 的 SSH 连接](https://docs.docker.com/engine/security/protect-access/) 非交互访问引擎。

```sh
export SANDBOX_TENANT_ID='<企业 ID>'
export SANDBOX_DOCKER_HOST='ssh://sandbox@runner.example.com:22'
docker --host="$SANDBOX_DOCKER_HOST" image inspect python:3.13-slim-bookworm
npm start
```

两种 Docker 环境均只使用指定引擎已有的镜像。部署时可用 `SANDBOX_IMAGE=python@sha256:…` 或 `SANDBOX_IMAGE=sha256:…` 固定核验过的摘要。启动前读取本地镜像 ID，拒绝带有卷声明的镜像。请为脚本准备独立引擎，严格限制 Docker 管理权限。容器与宿主共享内核，处理不受信任的多租户代码时应另行评估隔离强度。

- 每个容器限制为 0.5 CPU、256 MiB 内存和 48 个进程或线程。使用独立非特权用户、只读根文件系统、禁用提权、关闭外部网络、禁用容器日志，不映射端口，不挂载宿主目录。
- 脚本从标准输入进入容器，使用独立 Python 进程，限时 15 秒。当前目录为 64 MiB 的 [临时文件系统](https://docs.docker.com/engine/storage/tmpfs/) `/tmp`。同一会话可读写临时文件，跨次执行需要重新定义变量。
- 每个容器串行执行脚本。脚本结束后，启动程序在容器独立的 PID 命名空间内清理仍在运行的子进程，包括已脱离原进程组的任务。请在脚本内等待需要结果的子进程结束。清理失败时废弃整个会话实例。
- 容器主进程使用独立用户并维护空闲定时器。服务异常停止后，计时器仍能使容器退出，由 Docker 自动移除。

## CubeSandbox

使用支持 Python 代码执行、私有访问令牌和空闲销毁的 [腾讯云开源 CubeSandbox](https://github.com/TencentCloud/CubeSandbox)。准备限制 CPU、内存和磁盘的专用模板，移除模板中的持久卷、宿主挂载、凭据、出网白名单和代理放行规则。创建时关闭互联网访问，但[模板中的放行规则会合并到请求中](https://github.com/TencentCloud/CubeSandbox/blob/master/docs/zh/guide/network-policy.md)。

```sh
export SANDBOX_TENANT_ID='<企业 ID>'
export CUBE_API_URL='https://cube-api.example.com'
export CUBE_PROXY_URL='https://cube-proxy.example.com'
export CUBE_TEMPLATE_ID='<Python 模板 ID>'
npm start
```

- 两个地址可包含固定路径前缀。远程地址需使用 HTTPS，本地回环地址支持 HTTP。服务不跟随重定向。
- 通过部署环境的密钥管理功能按需注入 `CUBE_API_KEY`。该密钥仅通过 `X-API-Key` 请求头发送给 CubeAPI。执行请求只向 CubeProxy 发送单个实例的临时令牌。请在 [CubeProxy 的转发配置](https://github.com/TencentCloud/CubeSandbox/blob/master/CubeProxy/nginx.conf) 中设置 `proxy_set_header e2b-traffic-access-token "";`，令代理鉴权后在转发到虚拟机前移除该请求头。
- 参照[官方 SDK](https://github.com/TencentCloud/CubeSandbox/blob/master/sdk/python/cubesandbox/sandbox.py)，通过 CubeAPI 的 `POST /sandboxes` 创建实例，向 CubeProxy 的 `POST /execute` 发送 Python 代码，解析[逐行 JSON 事件](https://github.com/TencentCloud/CubeSandbox/blob/master/sdk/python/cubesandbox/_stream.py)。代理必须保留路由所需的 `Host` 头 `49999-<sandboxID>.cube.app`，自定义后缀可设置 `CUBE_SANDBOX_DOMAIN`。仅连接预设的代理地址。
- 实例需返回独立的 `trafficAccessToken`。令牌只保存在服务进程内存中。缺少令牌时放弃实例并请求清理。[CubeSandbox 的超时策略](https://cubesandbox.com/zh/guide/lifecycle) 将映射端口的入站流量计为活动，因此转发到 49999 端口的执行请求会自动续期。空闲时通过 `DELETE /sandboxes/<sandboxID>` 销毁，服务异常退出时由提供方超时销毁。无需挂载卷、制作快照或暂停实例。
- CubeSandbox 使用模板的 Python 执行服务。服务端只控制单次执行请求的时限和整个实例的生命周期。模板自行管理进程，脚本派生的后台进程有可能持续到该实例被销毁。

## 时限和验证

单次创建最长 25 秒，执行请求最长 20 秒，标准输出和错误输出各限 32 KiB。服务按空间空闲时限回收实例。提供方另设 60 秒宽限，避免模型仍在生成脚本或脚本尚未返回时提前销毁。重启服务后清理旧实例。更换引擎或移除连接配置前，应先在有关空间断开沙箱并确认实例已回收。

```sh
node --test test/sandbox-providers.test.js
SANDBOX_DOCKER_TEST=1 node --test test/sandbox-providers.test.js
```

第一条使用模拟 Docker CLI 和本地模拟 CubeAPI、CubeProxy。第二条额外启动两个本地临时容器，验证会话内复用、跨会话隔离、运行限制、后台子进程清理和容器移除，需要上述默认镜像。
