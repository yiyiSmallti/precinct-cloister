# services/watchdog

Cloister watchdog（SPEC 3.5）：独立进程，不调模型。看着运行中的云端任务，把原地打转或长时间没动静的暂停掉，告诉任务主人的 Router 和本人；并探测各服务的健康状况。

## 运行

```sh
npm install                      # 仓库根目录，Node ≥ 22.18
DATABASE_URL=postgres://... CLOISTER_SERVICE_TOKEN=... \
CLOISTER_ORCHESTRATOR_URL=http://orchestrator:8082 CLOISTER_BOTHOST_URL=http://bothost:8083 npm run watchdog
```

与其它服务共用一个 Postgres 库，迁移文件以 `400_` 开头。只读 orchestrator 的 `tasks` 与 `task_events`，写 `audit` 和自己的两张表。可以起多个副本。

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | Postgres（同库） |
| `CLOISTER_SERVICE_TOKEN` | 调 orchestrator 与 bothost 内部 API 的服务令牌 |
| `CLOISTER_ORCHESTRATOR_URL` / `CLOISTER_BOTHOST_URL` | 暂停任务、通知 bot 宿主；也是健康探测的对象 |
| `CLOISTER_ACCESS_URL` / `CLOISTER_SYNC_URL` / `GATEHOUSE_HEALTH_URL` | 可选，给了就一并探测（前两个探 `/v1/health`，Gatehouse 给完整的健康检查地址） |
| `WATCHDOG_TICK_MS` | 多久看一遍运行中的任务，默认 15000 |
| `WATCHDOG_REPEAT_N` | 连续多少条相同的工具调用算打转，默认 5 |
| `WATCHDOG_STALL_S` | 多久没有任何事件算停滞，默认 900 |
| `WATCHDOG_HEALTH_MS` / `WATCHDOG_HEALTH_FAILS` | 探测间隔（默认 30000）、连续失败几次记为 down（默认 3） |

## 行为

- 打转（`repeat`）：任务当前这次运行里，最近 N 条事件都是 progress 且是同一个工具调用（事件的 `tool.name` 与 `tool.args_hash` 都相同）；runner 没报 `tool`，或只报了工具名没给 `args_hash` 时，比较 `summary`。
- 停滞（`stall`）：这么久没有任何事件，而且不是在等人（最后一条不是 waiting、approval_request、question、blocked）。
- 处理：先在 `watchdog_actions` 占位（按任务和运行次数唯一，所以每次运行只处理一次，多副本也一样），再依次：调 orchestrator 暂停任务（生成快照，租约还给派发的设备）；写审计 `watchdog.pause`（origin `watchdog`，带 task_id、任务主人、规则和看到的情况）；调 bothost 的 `POST /internal/v1/bot/watchdog`，由它给任务主人的 Router 路由一条 `watchdog` Trigger 并直接通知本人。暂停请求带 `expected_run`：任务已经不在那次运行里（用户暂停又恢复过）就不暂停，记为 `skipped`；任务在暂停前自己结束的也是 `skipped`。哪一步失败就从做到的那一步接着做；暂停生效但应答丢了时，重试看到任务在同一次运行里已暂停，照常记审计并通知。恢复后的任务是新的一次运行，再打转会再处理。
- 健康：结果存 `watchdog_health`（每个目标一行，`watchdog` 一行是心跳），控制台经 access 的 `GET /v1/admin/health` 读。目标由 up 变 down 或反过来时写审计 `watchdog.health_down` / `watchdog.health_up`。

## 还没做

- "Ticket 超过 N 分钟无 report""回合数超阈值无进展"：要读各成员 bot 工作区的 SQLite 只读副本，而 bot 工作区从云端回合进程到 sync 的复制还没做。
- "沙盒 CPU 长期打满无事件"：需要编排器上报 cgroup 用量，现在只按"没有事件"判断。

## 测试

`node e2e/c7.ts`（仓库根目录）。以 root 运行且有 containerd、Go 时，任务是编排器起的真实沙盒（`sudo -E node e2e/c7.ts`）；否则编排器用替身（任务和事件写在编排器自己的表里，脚本扮演 runner），只要 Postgres。报告写到 `e2e/report/c7.md`。
