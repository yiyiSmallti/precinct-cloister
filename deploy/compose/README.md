# 单机部署（docker compose）

一台机器起一整套组织服务端，前面一个 Nginx 当统一入口。成员在客户端里填的服务地址就是这个入口地址（`.env` 里的 `CLOISTER_PUBLIC_URL`），客户端的所有请求都发到这里，再由 Nginx 按路径分到各服务。

| 服务 | 作用 | 默认启动 |
| --- | --- | --- |
| `postgres` | 所有服务共用的数据库 | 是 |
| `migrate` | 启动前跑一次数据库迁移（含云端任务表，没开云端沙盒时其他服务也要读这几张表），跑完退出 | 是 |
| `access` | 加入组织、设备审批、令牌、策略、审计、企微扫码登录 | 是 |
| `sync` | 组织工作区同步、租约、会话 | 是 |
| `project` | 项目、Issue、网页看板（`/board/`） | 是 |
| `bothost` | 日常 bot、企微对话、云端任务入口 | 是 |
| `watchdog` | 盯任务停滞、各服务健康 | 是 |
| `gateway` | Nginx 统一入口，唯一对外端口 | 是 |
| `orchestrator` | 云端沙盒编排，需要 root 和宿主的 containerd | 否，`--profile cloud` |
| `fake-wecom` | 假企微，没有企微自建应用时试用 | 否，`--profile fake-wecom` |

模型网关 Gatehouse 单独部署，见下文「接模型网关」。

## 第一次部署

需要 Docker Compose v2、一个成员电脑能访问的 HTTPS 地址。以下命令在本目录执行。

1. 生成密钥。`secrets/` 和 `.env` 已在 `.gitignore` 里。容器里的服务以 uid 1000 运行，密钥文件要让它能读。

   ```sh
   mkdir -p secrets
   openssl genpkey -algorithm ed25519 -out secrets/signing_key.pem
   openssl pkey -in secrets/signing_key.pem -pubout -out secrets/signing_public.pem
   openssl genpkey -algorithm ed25519 -out secrets/business_key.pem
   openssl pkey -in secrets/business_key.pem -pubout -out secrets/business_public.pem
   ```

   macOS 自带的 LibreSSL 不支持 ed25519，用 Homebrew 的 OpenSSL 3 或在服务器上生成。

2. `cp .env.example .env`，填「必填」一节，其余按需要填。每个值只填一次，compose 会交给每个用到它的服务；哪些变量多个服务要同值、怎么生成，都写在 `.env.example` 的注释里，汇总表见[仓库首页](../../README.md#必填变量总表)。
3. `docker compose up -d --build`。
4. 检查：`curl -fsS https://<入口地址>/v1/health` 返回 `{"status":"ok","version":…}`；`docker compose ps` 里除 `migrate`（已退出，退出码 0）外都是 healthy 或 running。
5. 把 `CLOISTER_PUBLIC_URL` 告诉成员：在客户端里加入组织时填的就是这个地址。

## 入口和路由

成员只需要一个地址。Nginx（[`nginx.conf`](nginx.conf)）按路径前缀转发，前缀以各服务代码里实际挂的路由为准：

| 路径前缀 | 服务 |
| --- | --- |
| `/v1/access/*`、`/v1/health` | access |
| `/v1/sync/*`、`/v1/leases/*`、`/v1/sessions*` | sync |
| `/v1/project/*`、`/v1/projects*`、`/v1/org/*`、`/board/` | project |
| `/v1/bot/*`、`/v1/tasks*`、`/v1/snapshots/*`、`/v1/deliveries*`、`/v1/wecom/callback` | bothost |
| `/v1/admin/*`、`/v1/gateway/*`、`/internal/*`、`/v1/internal/*`、`/cloister/git/*` | 不对外，返回 404 |

管理员接口和 Gatehouse 插件用的 `/v1/gateway/*` 走 access 在本机回环上的端口（默认 `127.0.0.1:18086`，`.env` 的 `CLOISTER_ADMIN_PORT`）：

```sh
# 在服务器上执行，<管理员令牌> 即 .env 里的 CLOISTER_ADMIN_TOKEN
curl -fsS -H "Authorization: Bearer <管理员令牌>" http://127.0.0.1:18086/v1/admin/devices
```

### HTTPS

Nginx 在容器里只听 HTTP（宿主端口 `CLOISTER_HTTP_PORT`）。企微和成员客户端都要 HTTPS，二选一：

- 已有反向代理或负载均衡：在那里终止 TLS，转发到 `CLOISTER_HTTP_PORT`。
- 让这个 Nginx 直接终止 TLS：打开 `nginx.conf` 里注释掉的 `listen 443 ssl` 三行，把证书目录挂到容器的 `/etc/nginx/tls`，并在 `docker-compose.yml` 里给 `gateway` 加上 443 端口映射。

## 接模型网关（Gatehouse）

1. 在 `.env` 生成并填 `CLOISTER_GATEWAY_SECRET`，把同一个值配给 Gatehouse 进程的环境变量 `GATEHOUSE_CLOISTER_SECRET`。
2. Gatehouse 的 Cloister 插件 `--url` 填它能访问到的 access 地址（不带 `/v1`）：Gatehouse 跑在同一台机器上就是 `http://127.0.0.1:18086`；跑在这个 compose 网络里就是 `http://access:8080`。
3. 在 `.env` 填 `CLOISTER_GATEWAY_URL`：成员电脑访问 Gatehouse 的地址。不填的话，成员本机的组织工作区会被拒绝启动。也可以让 Gatehouse 挂在同一个入口下，见 `nginx.conf` 里注释掉的 `/gatehouse/` 一段，此时填 `<入口>/gatehouse`。
4. 可选：`GATEHOUSE_HEALTH_URL` 让 watchdog 一并探测 Gatehouse。

插件参数和限制见 Gatehouse 文档的「接 Cloister」一节。策略里哪些项在网关上暂不生效，见[运维手册](../../docs/operations.md#策略里几项的实际效果)。

## 接企业微信、Gitea

- 企业微信：[接企业微信](../../docs/wecom.md)
- Gitea：[连接自己的 Gitea、配置成员和仓库权限](../../docs/instance-configuration.md)

## 云端沙盒（可选）

`orchestrator` 在每个云端任务里起一个容器，要 root、宿主上的 containerd 和一个沙盒根文件系统（Node、dsh、worker 等，见 [orchestrator 说明](../../services/orchestrator/README.md)）。任务、bot 工作区和令牌目录按宿主上的同一路径挂进容器，因为 containerd 按宿主路径把它们挂进沙盒。

1. 在宿主准备 containerd、`SANDBOX_ROOTFS` 目录，以及 `/var/lib/cloister/tasks`、`/var/lib/cloister/bots`、`/run/cloister/daily`、`/dev/shm/cloister`。
2. `.env` 里填 `GATEHOUSE_URL`（沙盒访问 Gatehouse 的地址），把 `CLOISTER_DISPATCH_CLOUD_ENABLED` 改成 `true`。
3. `docker compose --profile cloud up -d --build`。

不开云端沙盒时，watchdog 对 orchestrator 的健康探测会一直是 down，属正常现象；看板也不提供「派到云端」。这一段按 orchestrator 镜像的要求写成，没有在这份 compose 里实测过真实沙盒。

## 其他可选变量

`.env.example` 只列常用项。各服务还有调时长、限流等可选变量（见各服务 README），需要时写进同目录的 `docker-compose.override.yml`，`docker compose` 会自动合并：

```yaml
services:
  bothost:
    environment:
      WECOM_SILENT_PROACTIVE: "true"
```

注意：有些可选变量「设成空字符串」和「不设」意思不同（例如 `CLOISTER_CLIENT_REDIRECT_ALLOW` 为空会放行任何回跳地址，`GITEA_USER_MAP` 为空会启动失败），只在要用时才加。

## 升级、排查

见[运维手册](../../docs/operations.md)：升级服务端、回滚、排查某个成员。
