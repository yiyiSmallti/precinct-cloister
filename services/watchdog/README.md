# services/watchdog

Cloister watchdog（SPEC 3.5）：独立进程，不调模型。看着运行中的云端任务，把原地打转或长时间没动静的暂停掉，告诉任务主人的 Router 和本人；看着成员 bot 手上的 Ticket，没进展时只提醒；并探测各服务的健康状况。

## 运行

```sh
npm install                      # 仓库根目录，Node ≥ 22.18
DATABASE_URL=postgres://... CLOISTER_SERVICE_TOKEN=... \
CLOISTER_ORCHESTRATOR_URL=http://orchestrator:8082 CLOISTER_BOTHOST_URL=http://bothost:8083 npm run watchdog
```

单机部署见 [`deploy/compose`](../../deploy/compose/README.md)（不开云端沙盒时，对 orchestrator 的健康探测一直是 down）。与其它服务共用一个 Postgres 库，迁移文件以 `400_` 开头。只读 orchestrator 的 `tasks` 与 `task_events`、sync 的 `bot_changes`、bothost 的 `bot_instances` 与 `device_presence`，写 `audit` 和自己的表。可以起多个副本。

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | Postgres（同库） |
| `CLOISTER_SERVICE_TOKEN` | 调 orchestrator 与 bothost 内部 API 的服务令牌 |
| `CLOISTER_ORCHESTRATOR_URL` / `CLOISTER_BOTHOST_URL` | 暂停任务、通知 bot 宿主；也是健康探测的对象 |
| `CLOISTER_ACCESS_URL` / `CLOISTER_SYNC_URL` / `GATEHOUSE_HEALTH_URL` | 可选，给了就一并探测（前两个探 `/v1/health`，Gatehouse 给完整的健康检查地址） |
| `WATCHDOG_TICK_MS` | 多久看一遍运行中的任务，默认 15000 |
| `WATCHDOG_REPEAT_N` | 连续多少条相同的工具调用算打转，默认 5 |
| `WATCHDOG_STALL_S` | 多久没有任何事件算停滞，默认 900 |
| `WATCHDOG_TICKET_SILENT_S` | 成员 bot 的 Ticket 多久没有新 report 算没进展，默认 1800 |
| `WATCHDOG_TICKET_TURNS_N` | 连续多少个回合结束都没有新 report 算没进展，默认 8（至少 2） |
| `CLOISTER_PRESENCE_WINDOW_S` | 设备事件流多久没动静算断开，跟 bothost 取一样的值，默认 60 |
| `WATCHDOG_HEALTH_MS` / `WATCHDOG_HEALTH_FAILS` | 探测间隔（默认 30000）、连续失败几次记为 down（默认 3） |

## 行为

- 打转（`repeat`）：任务当前这次运行里，最近 N 条事件都是 progress 且是同一个工具调用（事件的 `tool.name` 与 `tool.args_hash` 都相同）；runner 没报 `tool`，或只报了工具名没给 `args_hash` 时，比较 `summary`。
- 停滞（`stall`）：这么久没有任何事件，而且不是在等人（最后一条不是 waiting、approval_request、question、blocked）。
- 处理：先在 `watchdog_actions` 占位（按任务和运行次数唯一，所以每次运行只处理一次，多副本也一样），再依次：调 orchestrator 暂停任务（生成快照，租约还给派发的设备）；写审计 `watchdog.pause`（origin `watchdog`，带 task_id、任务主人、规则和看到的情况）；调 bothost 的 `POST /internal/v1/bot/watchdog`，由它给任务主人的 Router 路由一条 `watchdog` Trigger 并直接通知本人。暂停请求带 `expected_run`：任务已经不在那次运行里（用户暂停又恢复过）就不暂停，记为 `skipped`；任务在暂停前自己结束的也是 `skipped`。哪一步失败就从做到的那一步接着做；暂停生效但应答丢了时，重试看到任务在同一次运行里已暂停，照常记审计并通知。恢复后的任务是新的一次运行，再打转会再处理。
- 成员 bot 的 Ticket：每轮先按游标（`watchdog_bot_cursor`）把各成员 bot 变更流（sync 的 `bot_changes`）里新的 `ticket` 行投影进 `watchdog_bot_tickets`（每个成员加事务锁，只有一个副本在投影），只看还开着、最新 Assignment 在跑、不在等人的 Ticket。没有 report（`silent`）：`WATCHDOG_TICKET_SILENT_S` 秒没有新 report，按本进程的时钟算（引擎的时钟可能是设备的），bot 的主力设备事件流断着时不计时；回合数（`turns`）：worker 连续 `WATCHDOG_TICKET_TURNS_N` 个回合结束（`idleAt` 前进）没有新 report。每段安静期（Assignment 加最近 report 的时间）在 `watchdog_ticket_actions` 占位一次，调 bothost 的 `POST /internal/v1/bot/watchdog`（带 `ticket_id` 和 `spell`），写审计 `watchdog.ticket`。bothost 暂时不可达时按退避重试，但每次发送前都核对投影：那段安静期已经结束（有了新 report 或新 Assignment，或那件事结束了、在等人、已不存在）就记为 `dropped`，不再发送。只提醒，不停工作；出了新 report 或新 Assignment 就是新的一段，再安静下来会再提醒。成员的 bot 工作区被清除（退出组织）时，sync 在同一事务里删掉这个成员的投影，重新加入后从新流的开头读。
- 健康：结果存 `watchdog_health`（每个目标一行，`watchdog` 一行是心跳），控制台经 access 的 `GET /v1/admin/health` 读。目标由 up 变 down 或反过来时写审计 `watchdog.health_down` / `watchdog.health_up`。

## 还没做

- "沙盒 CPU 长期打满无事件"：需要编排器上报 cgroup 用量，现在只按"没有事件"判断。

## 测试

`node e2e/c7.ts`（仓库根目录）。以 root 运行且有 containerd、Go 时，任务是编排器起的真实沙盒（`sudo -E node e2e/c7.ts`）；否则编排器用替身（任务和事件写在编排器自己的表里，脚本扮演 runner），只要 Postgres。报告写到 `e2e/report/c7.md`。
