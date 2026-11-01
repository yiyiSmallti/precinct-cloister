# services/bothost

Cloister bot host（SPEC 3.3）。本 PR 只实现云端任务部分：对外的 `/v1/tasks`（contracts v1 api.md "云端任务"），以及把任务事件作为 `task.event` 推到用户设备的事件流。Sources、BotInstance、唤醒与交付、Outbox 补发、总 bot 后续再做。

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
| `HOST` / `PORT` | 默认 `0.0.0.0:8083` |

## 行为

- 派发：设备先同步 revision，再 `POST /v1/tasks`。带 `lease_token` 时把租约转给任务；不带时要求调用设备当前持有租约，以该设备身份回收给任务（审计里记为 reclaim，原因 `dispatch to <task>`）。revision 不存在返回 409 `revision_conflict`，租约不在手里返回 409 `lease_conflict`。TaskSpec 由本服务补齐（org、dsh 版本、执行器、business_tokens）后交给 orchestrator。
- 租约归还：暂停、结束、取消、启动失败时，orchestrator 用任务的令牌把租约转回派发时持有租约的设备；新令牌经该设备的事件流（`lease.changed`）送达。
- 恢复：租约须在原设备手里（或无人持有），本服务以设备身份回收给任务后调 orchestrator。若设备在任务暂停期间又提交了新 revision，返回 409 `revision_conflict`，租约留在设备。
- 审批、回答：作为一行 JSON（`{"type":"approval",...}` / `{"type":"answer",...}`）写到沙盒里 runner 的 stdin。
- 事件推送：orchestrator 每写一条事件发 `cloister_task_events` 通知；本服务按任务游标（`task_event_push`）把新事件写成 `task.event` 发给该用户所有已批准设备，游标与 `device_events` 同事务推进，启动和断线重连时补推落下的事件。

## 测试

`sudo -E node e2e/c3.ts`（仓库根目录，需要 containerd、Go 与 Postgres），报告写到 `e2e/report/c3.md`。
