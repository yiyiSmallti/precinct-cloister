# cloister-fake

Cloister API v1（[`contracts/v1/api.md`](../contracts/v1/api.md)）的内存假实现，含假企业微信。给 Gatehouse 线（`gatehouse-cloister`）与 Dovetail 线（`cloister` 插件、`platform-core`、`org-tools`）在真后端出来之前联调用。

每个请求正文和响应正文都按 contracts v1 校验：请求不合规返回 400 `invalid_request`，响应不合规（假实现自身的 bug）返回 500，所以假端点不会和 schema 跑偏。

## 启动

```sh
npm install          # 仓库根目录，Node ≥ 22.18（直接跑 .ts）
npm run fake         # http://127.0.0.1:8787
npm run fake:smoke   # 跑一遍 C1/C3/C4/C8 的切片与 Gatehouse 两个端点，全绿即可用
```

环境变量：`PORT`（默认 8787）、`HOST`、`FAKE_REQUIRE_APPROVAL=1`（新设备先 pending，需要审批）、`FAKE_GW_SECRET`（`gatehouse-cloister` 调 `/v1/gateway/*` 的服务密钥，默认 `fake-gw-secret`）、`FAKE_GATEWAY_URL`（设了就在 `POST /v1/access/gateway-token` 与 `/v1/access/bot-gateway-token` 的结果里带 `gateway_url`，和真 access 的 `CLOISTER_GATEWAY_URL` 一样；不设时插件的启动钩子不给组织网关路由）。

也可以在测试里内嵌：`import { startFake } from '@precinct/cloister-fake/server.ts'`，`const f = await startFake({ requireApproval: true })`，用完 `await f.close()`。

## 与真实服务的差别

- 企微：`GET /v1/access/wecom/authorize?redirect_uri=...&fake_user=<userid>` 直接 302 回 `redirect_uri?code=fake:<userid>`；`/v1/access/join` 接受 `fake:<userid>` 形式的 code，用户按需自动建档（部门 `default`）。
- 令牌都是不透明随机串，不是 JWT；org_token 15 分钟，过期后用 refresh。
- 云端任务不跑容器：`POST /v1/tasks` 立即发出 `started`，之后的事件用 `/_fake/tasks/{id}/emit` 手动注入。暂停/恢复/取消/结束会按真实规则转移租约。
- 云端激活的日常 bot 是回声：收到消息就经 Outbox 回一条"（假云端 bot）收到：…"。本机激活时，Trigger 以 `bot.turn` 推到该设备的 `/v1/access/stream`。
- 按钮落账：`POST /v1/bot/actions/{action_id}` 直接落账不唤醒引擎；消息带 `ticketId` 时补发一条 Trigger（同 source 与会话，`human: true`，text 为按钮 label，`meta.action = {messageId, actionId, kind}`），与 `daily-tools` 宿主接口一致。
- 设备"在线"指它当前开着 `/v1/access/stream`；主力环境从离线设备切回云端需要 `force: true`。
- 状态全在内存，重启即清空。

## 假端点专用控制接口（`/_fake`，无鉴权）

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/_fake/state` | 用户、设备、策略版本、任务、租约总览 |
| POST | `/_fake/devices/{device_id}/approve\|reject\|revoke` | 模拟管理员审批；revoke 会推 `wipe` |
| PUT | `/_fake/policy` | 正文是 `rules` 的顶层段落（浅合并），策略版本 +1 并推 `policy.updated` |
| POST | `/_fake/gateway-tokens` | `{org_user_id, data_class?, ttl_s?, instance_id?, workspace_id?, department?}` → `{token}`，给 Gatehouse 测 resolve；给了 `department` 时 resolve 按它返回部门（默认 `default`）；`request_meta.model = "forbidden-model"` 会得到 403 |
| POST | `/_fake/business-tokens` | `{org_user_id, scope, ttl_s?}` → `{token}`，给 `org-tools` 测 `/v1/deliveries`、`/v1/tasks` |
| POST | `/_fake/tasks/{task_id}/emit` | 注入一条 Event（`type`、`summary` 等，seq/ts 自动补）；`finished`/`failed`/`dropped` 会结束任务并归还租约 |
| POST | `/_fake/triggers` | `{org_user_id, ...Trigger}`，模拟企微等 Source 来消息 |
| GET | `/_fake/audit` | 全部审计记录（含 Gatehouse 上报的） |
| GET | `/_fake/outbox` | 全部出站消息 |
| POST | `/_fake/outbox` | `{org_user_id, ...OutboxMessage}`，模拟引擎发一条消息（可带 `actions`、`ticketId`） |
| GET | `/_fake/triggers` | bot 宿主收到或生成的全部 Trigger（含按钮落账后补发的 Trigger） |
| POST | `/_fake/local-tasks` | `{org_user_id, task_id, title, prompt, ticket_id?, answer_s?}`，模拟云端引擎 `task.launch`：向该用户所有设备推 `local_task`（`op: launch`）确认卡；同 task_id 重复调用不再推 |
| GET | `/_fake/local-tasks` | 全部本机任务请求：状态（requested/accepted/declined/expired/ended）、接下任务的设备与工作区、设备回报的 worker 事件 `updates` |
| POST | `/_fake/local-tasks/{task_id}/input\|stop\|expire` | 模拟引擎 `task.input`（`{text, input_id?}`，只推给接下任务的设备）、`task.stop`（`{reason}`，未回答时推给所有设备关卡片）、请求超时（推 `settled expired`） |
| GET | `/_fake/task-specs` | Cloister 为每个任务生成的 TaskSpec |
