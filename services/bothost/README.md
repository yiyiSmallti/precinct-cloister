# services/bothost

Cloister bot host（SPEC 3.3）。已实现：云端任务（对外 `/v1/tasks`，任务事件作为 `task.event` 推到设备事件流）和日常 bot 的宿主部分（contracts v1 api.md "日常 bot"：BotInstance 注册与切换、客户端消息与成员间投递两个 Source、按激活实例串行交付回合、Outbox 分发、按钮落账）。还没做：云端 daily 回合进程（云端激活时回合在队列里等它）、日程到点、Outbox 补发、企微 Source、总 bot。

## 运行

```sh
npm install                      # 仓库根目录，Node ≥ 22.18
DATABASE_URL=postgres://... CLOISTER_SERVICE_TOKEN=... CLOISTER_SIGNING_PUBLIC_KEY="$(cat signing_pub.pem)" \
CLOISTER_ORCHESTRATOR_URL=http://orchestrator:8082 CLOISTER_SYNC_URL=http://sync:8081 npm run bothost
```

与 access、sync、orchestrator 共用一个 Postgres 库，迁移文件以 `300_` 开头。会读 orchestrator 的 `tasks`、`task_events`、`task_snapshots` 表（只读），写 access 的 `device_events` 和 `audit`。

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | Postgres（同库） |
| `CLOISTER_ORG_ID` | 组织 id，须与 org_token 一致 |
| `CLOISTER_SIGNING_PUBLIC_KEY` / `_FILE` | 校验 org_token 的 Ed25519 公钥；也可给 access 的私钥（`CLOISTER_SIGNING_KEY[_FILE]`） |
| `CLOISTER_BIZ_PUBLIC_KEY` / `_FILE` | 可选。orchestrator 签 business_token 的公钥；给了才接受 `biz:task.launch` 调用方（沙盒里派子任务） |
| `CLOISTER_SERVICE_TOKEN` | 调 orchestrator 内部 API 和代用户调 sync 的服务令牌 |
| `CLOISTER_ORCHESTRATOR_URL` / `CLOISTER_SYNC_URL` | 两个上游 |
| `DSH_VERSION` | 写进 TaskSpec 的 dsh 版本，默认 `0.2.1` |
| `CLOISTER_BIZ_TOKEN_TTL_S` | 任务申请的每个 business token 的时长，默认且最长 3600 |
| `CLOISTER_PRESENCE_WINDOW_S` | 设备事件流在线判定窗口，默认 60（access 每次 ping 刷新，ping 间隔 `CLOISTER_STREAM_PING_MS` 默认 25 s） |
| `HOST` / `PORT` | 默认 `0.0.0.0:8083` |

## 行为

- 派发：设备先同步 revision，再 `POST /v1/tasks`。带 `lease_token` 时把租约转给任务；不带时要求调用设备当前持有租约，以该设备身份回收给任务（审计里记为 reclaim，原因 `dispatch to <task>`）。revision 不存在返回 409 `revision_conflict`，租约不在手里返回 409 `lease_conflict`。TaskSpec 由本服务补齐（org、dsh 版本、执行器、business_tokens）后交给 orchestrator。
- 租约归还：暂停、结束、取消、启动失败时，orchestrator 用任务的令牌把租约转回派发时持有租约的设备；新令牌经该设备的事件流（`lease.changed`）送达。
- 恢复：租约须在原设备手里（或无人持有），本服务以设备身份回收给任务后调 orchestrator。若设备在任务暂停期间又提交了新 revision，返回 409 `revision_conflict`，租约留在设备。
- 审批、回答：作为一行 JSON（`{"type":"approval",...}` / `{"type":"answer",...}`）写到沙盒里 runner 的 stdin。
- 事件推送：orchestrator 每写一条事件发 `cloister_task_events` 通知；本服务按任务游标（`task_event_push`）把新事件写成 `task.event` 发给该用户所有已批准设备，游标与 `device_events` 同事务推进，启动和断线重连时补推落下的事件。

## 日常 bot

- 实例：每个用户第一次用到时自动有一个云端实例（`bi_cloud_<user>`，默认激活）；设备注册为 standby，同一设备重复注册返回同一实例。
- 切换（架构文档 4.6）：目标是设备时须为已批准且在线；当前激活的是另一台不在线的设备时须带 `force`。bot 工作区租约（`bot:<user>`）随之移动：云端持有时用云端保存的令牌转交，否则以调用设备身份回收（`force` 另记审计 `bot.force_switch`）。未完成回合的 Trigger 放回队列，交给新实例。
- 交付：每个 Trigger 只存一次（id 幂等），按到达顺序成批发出，每个用户同一时刻只有一个未完成回合（跨副本由 Postgres 按用户加锁）。设备激活时发 `bot.turn` 到该设备事件流，设备用 `POST /v1/bot/outbox`（带 `turn_id`）交回结果后关闭回合并发下一批。设备离线时回合照样写进它的事件流（回线后补收），并给用户其他设备发一条离线提示（每次离线只发一次，带切回云端的深链）。云端激活时 Trigger 在队列里等云端 daily 回合进程。
- Outbox：只接受当前激活设备的提交，按消息 id 幂等，发给该用户所有已批准设备（`outbox.message`）。
- 按钮：confirm / reject / later 由宿主直接落账，每条消息只落一次（同一按钮重复返回 204，另一按钮 409），写审计；带 `ticketId` 的消息补发一个同 source 同线程的 Trigger（`meta.action`）。
- 投递：`POST /v1/deliveries` 用 orchestrator 签的 `biz:inbox.post:<收件人>` 令牌，作为收件人的 `delivery` Trigger 进入队列。
- 在线判定：access 在设备事件流打开期间每次 ping 刷新 `device_presence`；流关闭后不清空，等它过期（多个 access 副本时另一个副本可能还连着）。

## 测试

`sudo -E node e2e/c3.ts`（仓库根目录，需要 containerd、Go 与 Postgres），报告写到 `e2e/report/c3.md`。日常 bot：`node e2e/bot.ts`（只要 Postgres），报告写到 `e2e/report/bot.md`。
