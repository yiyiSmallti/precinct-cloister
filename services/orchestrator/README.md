# services/orchestrator

Cloister 云沙盒编排（SPEC 3.4，C5 凭据隔离）。Go 写，跑在 containerd 上：每个任务运行一个容器，工作区从 sync 物化，暂停/结束时回写为新 revision 并把租约交回设备。

## 运行

```sh
cd services/orchestrator && go build -o orchestrator ./cmd/orchestrator
DATABASE_URL=postgres://... CLOISTER_SERVICE_TOKEN=... CLOISTER_BIZ_SIGNING_KEY_FILE=biz.pem \
SANDBOX_ROOTFS=/var/lib/cloister/rootfs CLOISTER_SYNC_URL=http://sync:8081 \
GATEHOUSE_URL=http://gatehouse:8787 CLOISTER_API_URL=http://access:8080 ./orchestrator
```

需要 root（创建容器、chown 工作区）和一个 containerd。与 access、sync 共用 Postgres，迁移文件以 `200_` 开头。

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | Postgres |
| `ORCHESTRATOR_MIGRATIONS` | 迁移目录，默认 `migrations` |
| `CLOISTER_SERVICE_TOKEN` | 内部 API 的令牌，也是调 sync 用的服务令牌（sync 需配同一个值） |
| `CLOISTER_BIZ_SIGNING_KEY` / `_FILE` | 签 business_token 的 Ed25519 私钥（PKCS#8 PEM）；Gatehouse 与 Cloister API 用对应公钥校验 |
| `CONTAINERD_ADDRESS` / `CONTAINERD_NAMESPACE` | 默认 `/run/containerd/containerd.sock` / `cloister` |
| `SANDBOX_ROOTFS` | 沙盒根文件系统目录（Node + dsh + bundle + runner），只读挂载 |
| `SANDBOX_CMD` | 沙盒入口，默认 `/usr/local/bin/node /opt/cloister/runner.js` |
| `SANDBOX_UID` / `SANDBOX_GID` | 沙盒用户，默认 1000 |
| `CLOISTER_TASK_DIR` | 任务工作区与 home 的宿主目录，默认 `/var/lib/cloister/tasks` |
| `CLOISTER_SECRETS_ROOT` | 令牌文件目录，须在 tmpfs 上，默认 `/dev/shm/cloister` |
| `GATEHOUSE_URL` / `CLOISTER_API_URL` | 出口网关转发的两个上游 |
| `CLOISTER_SYNC_URL` | sync 服务 |
| `SANDBOX_DAILY_CMD` | daily 回合进程入口，默认 `/usr/local/bin/dsh --profile daily` |
| `CLOISTER_BOT_DIR` | 每用户 bot 工作区与 dsh home 的宿主目录（跨次保留），默认 `/var/lib/cloister/bots` |
| `CLOISTER_DAILY_RUN_DIR` | daily 回合进程的 socket 目录（按 runner id 分，路径短，不受用户 id 长度影响），默认 `/run/cloister/daily` |
| `BOTHOST_DAILY_ADDR` | bothost 的 daily 宿主端口，默认 `bothost:8084` |
| `HOST` / `PORT` | 默认 `0.0.0.0:8082` |

## 内部 API（Cloister 服务之间，`Authorization: Bearer $CLOISTER_SERVICE_TOKEN`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/internal/v1/tasks` | `{spec: TaskSpec, return_to: device_id}`；调用前租约须已转给任务（holder kind `task`） |
| GET | `/internal/v1/tasks/{id}` | `task_state` |
| GET | `/internal/v1/tasks/{id}/events?after=<seq>` | 事件，按 seq 升序 |
| POST | `/internal/v1/tasks/{id}/pause` | 停沙盒、回写、记快照、交还租约。可带 `{expected_run: n}`：任务已不在第 n 次运行则 409 `run_changed`（watchdog 用） |
| POST | `/internal/v1/tasks/{id}/resume` | `{snapshot_id, lease_token}`，从快照起新沙盒，同一 session |
| POST | `/internal/v1/tasks/{id}/cancel` | 停沙盒，不回写，交还租约 |
| POST | `/internal/v1/tasks/{id}/input` | 一行 JSON 写到沙盒 stdin |
| GET | `/internal/v1/snapshots/{id}` | 快照 |
| POST | `/internal/v1/daily/{user}` | `{org_id, dsh_version, lease_token?}`；起该用户的 daily 回合进程，已在跑则原样返回（`started: false`） |
| GET | `/internal/v1/daily/{user}` | `{state: running\|stopped, runner_id?}` |
| DELETE | `/internal/v1/daily/{user}` | 停掉（bot 切到设备时）。带 `?purge=1`：成员退出组织，停掉后删除他的 bot 工作区目录 |
| GET | `/internal/v1/daily/{user}/export` | 该用户 bot 工作区（引擎 SQLite 与 dsh home）的 gzip tar，退出组织前导出用；没有则 404 |
| GET | `/internal/v1/health` | 健康 |

对外的 `/v1/tasks`（contracts v1 api.md "云端任务"）由 bothost 用 org_token 鉴权后转到这里。

## 沙盒约束

- 只读根文件系统，`/tmp` 是 tmpfs；可写的只有 `/workspace`（工作区副本）和 `/home/dsh`（dsh home，含 session）。
- 无网络：容器只有 loopback。出口是 `/run/cloister/gw/api.sock`，只转发 `/gatehouse/…` 和 `/cloister/…`，加 `X-Cloister-Task` 头，不加任何凭据；其余路径 403。
- 凭据：`/run/cloister/secrets` 是宿主 tmpfs 的只读挂载，`business/<scope>.token` 与 `gateway.token` 是最长 1 小时的 JWT，TTL 过 80% 时轮换；env 只有白名单变量，不含令牌。
- uid/gid 1000，no_new_privs，无 capability，cgroup 内存/CPU/pids 按档位（daily、standard、large）限制。
- 事件协议：沙盒 stdout 每行一个 JSON 事件（`progress`、`waiting`、`blocked` 等）；生命周期事件（started、paused、finished…）只由编排器产生。

## daily 回合进程

每用户最多一个，daily 档位（512 MiB）。cwd 是 `CLOISTER_BOT_DIR/<user>/workspace`（引擎 SQLite 所在，跨次保留），HOME 是同目录的 `home`。沙盒没有网络：`DAILY_TOOLS_HOST=/run/cloister/gw/daily.sock`，编排器把每条连接原样转到 bothost 的 daily 宿主端口；`DAILY_TOOLS_HOST_TOKEN` 是用服务令牌 HMAC 签的 `{u: 用户, r: runner, o: 组织}`，bothost 据此认人。只有 bothost 让它退出（`engine.idle` 或 DELETE），进程退出后删沙盒、凭据和 socket。编排器重启时沙盒全部清掉，bothost 发现断线后按需再起。

## 测试

`sudo -E node e2e/c5.ts`（仓库根目录，需要 containerd、Go 与 Postgres）：拼一个最小 rootfs，跑派发 → 等待 → 暂停快照 → 沙盒内凭据自查 → 恢复 → 完成 → 取消，报告写到 `e2e/report/c5.md`。daily 回合进程：`sudo -E node e2e/daily.ts`，报告 `e2e/report/daily.md`。
