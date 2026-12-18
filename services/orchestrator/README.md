# services/orchestrator

Cloister 云沙盒编排（SPEC 3.4，C5 凭据隔离）。Go 写，跑在 containerd 上。每个任务运行一个容器，工作区从 sync 物化。设备任务在暂停或结束时回写正式 revision 并交还租约。项目文件任务先创建待定 revision。

## 运行

```sh
cd services/orchestrator && go build -o orchestrator ./cmd/orchestrator
DATABASE_URL=postgres://... CLOISTER_SERVICE_TOKEN=... CLOISTER_BIZ_SIGNING_KEY_FILE=biz.pem \
SANDBOX_ROOTFS=/var/lib/cloister/rootfs CLOISTER_SYNC_URL=http://sync:8081 \
GATEHOUSE_URL=http://gatehouse:8787 CLOISTER_API_URL=http://access:8080 ./orchestrator
```

需要 root（创建容器、chown 工作区）和一个 containerd。与 access、sync 共用 Postgres，迁移文件以 `200_` 开头。单机部署里它是可选的，用 `docker compose --profile cloud` 启动，见 [`deploy/compose`](../../deploy/compose/README.md#云端沙盒可选)；没开它时，compose 也会先执行这些迁移，因为 bothost、project、watchdog 要读任务表。

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | Postgres |
| `ORCHESTRATOR_MIGRATIONS` | 迁移目录，默认 `migrations` |
| `CLOISTER_SERVICE_TOKEN` | 内部 API 的令牌，也是调 sync 用的服务令牌（sync 需配同一个值） |
| `CLOISTER_BIZ_SIGNING_KEY` / `_FILE` | 签 business_token 的 Ed25519 私钥（PKCS#8 PEM）；Gatehouse 与 Cloister API 用对应公钥校验 |
| `CONTAINERD_ADDRESS` / `CONTAINERD_NAMESPACE` | 默认 `/run/containerd/containerd.sock` / `cloister` |
| `SANDBOX_ROOTFS` | 沙盒根文件系统目录（Node + dsh + bundle + runner），只读挂载 |
| `SANDBOX_CMD` | 沙盒入口，默认 `/usr/local/bin/node /opt/cloister/project-worker/session-runner.mjs` |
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

## 项目 Worker 内部接口

项目任务沿用 `POST /internal/v1/tasks` 的 `{spec, return_to: null}`，由 bothost 按引擎 Assignment 启动。将实际执行成员身份放在 `spec.org_user_id`，实际引擎 Ticket 放在 `spec.ticket_id`，项目 UUID 放在 `workspace_id`。项目扩展为 `spec.project={project_id, issue_id, generation, assignment_id, kind, repo?}`，`generation` 是 Issue 派单代数，`kind` 为 `file | code | answer`。代码任务的 `repo` 使用项目绑定的 `owner/name`。项目任务挂载注册项目的正式工作区副本到 `/workspace`，不使用设备租约。Orchestrator 从 Sync 捕获实际 `base_revision`，初始请求的 `workspace_source.revision` 可以为 0。

Project 从当前 Issue 的 generation、Ticket、执行成员和 ready 对应 Assignment 精确关联 `tasks.spec.project` 和 `task_events`，将 `task_id`、`run`、`report_seq` 和分配的交付轮次持久化到 outbox。随后用服务 bearer 调用 `POST /internal/v1/tasks/:task_id/project/propose`，请求体为 `{project_id, issue_id, assignment_id, expected_run, round, report_seq}`。返回 HTTP 201、Sync proposal 元数据及 `report_capture_id`。重试相同关联返回同一个 `proposal_id`，同一 report 换交付轮次返回 409。旧运行号返回 409 `run_changed`。兼容早期未产生结构化 ready 的 worker，调用可以省略 `report_seq`；成功结束的旧 worker 使用它的 round 0 归档。

基线冲突时，`POST /internal/v1/tasks/:task_id/project/rebase` 接收同样的身份字段和 `expected_run`，返回 HTTP 200 及带新 `run`、`base_revision` 的 TaskState。Task、Ticket、Assignment 和 session 保持原标识。正式基线前移时在新基线上重启并恢复 session，基线相同时恢复草稿和 session。`/project/resume` 使用相同协议，只重启暂停或已正常结束的 worker。项目输入使用既有 `POST /internal/v1/tasks/:task_id/input`，载荷 `{type:"message", input_id, text}`。进程输出 `{type:"report",report:{state,summary,deliverable?,question?}}` 由内部 task events 转发并标记实际 run。

Orchestrator 为项目代码任务签发 `repo.push:<project>/<owner>/<repo>` 和 `repo.pr:<project>/<owner>/<repo>`，写入运行期只读 secrets，JWT 包含 Issue、派单代数、Assignment 和实际 run。Gitea 凭据由项目代理保管。`CLOISTER_PROJECT_URL` 可把沙盒 UDS 的 Git 和项目路由转发到 Project 服务。Dockerfile 安装包装器源文件，启动时复制到容器运行时可访问的 host task 路径，并只读挂载为 `/usr/local/bin/cloister-cli` 与 `/usr/local/bin/git-remote-cloister`。Standalone 部署可传 `CLOISTER_CODE_WRAPPER`，也可在 rootfs 预装上述两个可执行文件。rootfs 需有 Node.js、Git HTTP transport 和包装器 shebang 所用的 `/usr/bin/env`。

代码任务在暂停或正常退出时创建私有工作树快照。恢复保留原基线、Git 对象、索引、工作区文件、目录权限及工作区内的相对符号链接。普通暂停与 watchdog 都使用该路径。旧版只含 session 的代码快照恢复时返回 `409 code_workspace_unavailable`，任务仍处于原状态。

验证运行 `node services/orchestrator/e2e/project-workspace.ts`，需要 Linux root、containerd、Go、Git 和可创建临时数据库的 `DATABASE_URL`。可用 `CLOISTER_E2E_REPORT` 指定 JSON 结果输出路径。

项目任务默认使用 `/usr/local/bin/node /opt/cloister/project-worker/project-runner.mjs`。制作 rootfs 时安装[项目 Worker](../project/worker/README.md)，也可通过 `SANDBOX_PROJECT_CMD` 指定实现同一协议的入口。项目入口读取 `CLOISTER_TASK_FILE` 下的 `project`、`run`、`base_revision` 和已有任务字段，并在 `/workspace` 工作。

项目文件 worker 写完交付文件、停住该轮工作区写入后，向 stdout 发送 `{type:"report",capture_ack:true,report:{state:"ready",summary,deliverable:{kind:"file",paths}}}`。Go 固化 manifest 和 blob，原子写入包含服务端 `report_capture_id` 的事件及归档行，向 worker stdin 发送 `{type:"report_captured",report_seq,report_capture_id}`。runner 收到该确认后才能继续写工作区。自然退出会保留同一个报告归档。
