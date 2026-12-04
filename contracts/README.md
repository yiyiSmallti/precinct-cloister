# Cloister contracts v1

版本 1.0.0 · 2026-11-01 · 定义方：Cloister · 使用方：Dovetail（`cloister`、`gatehouse-cloister` 插件，`platform-core`、`org-tools`、`daily-tools` bundle）、Cloister 各服务。总索引见 Charter `docs/protocols.md`。

## 内容

| 文件 | 契约 | 出处 |
| --- | --- | --- |
| `v1/task-spec.schema.json` | TaskSpec：派给执行器的任务（bothost → orchestrator 内部） | 架构 6.1 |
| `v1/event.schema.json` | Event：离散任务事件 | 架构 6.1 |
| `v1/snapshot.schema.json` | Snapshot：暂停/结束时回写的快照 | 架构 6.1、SPEC 3.2 |
| `v1/policy.schema.json` | PolicySnapshot（合并后的用户策略）与 `$defs.layer`（单级策略） | 架构 6.4 |
| `v1/bot-instance.schema.json` | BotInstance | 架构 4.6 |
| `v1/lease.schema.json` | Lease：单写者租约，带 generation 防旧写者 | 架构 4.5、SPEC 3.2 |
| `v1/sync-object.schema.json` | SyncObject：blob、revision（文件清单）、segment（JSONL 分段）、sqlite_change（bot 工作区变更流） | 架构 4.5、SPEC 3.2 |
| `v1/trigger.schema.json` | Trigger：入站事件 | 与 Dovetail `daily-tools` 宿主接口 `$defs.Trigger` 逐字段一致 |
| `v1/outbox-message.schema.json` | OutboxMessage：出站消息 | 与 `daily-tools` 宿主接口 `$defs.OutboxMessage` 逐字段一致（含可选 `purpose`、`actions`、`settlement`） |
| `v1/audit-record.schema.json` | AuditRecord | PRD F6、架构 6.3 |
| `v1/gateway-context.schema.json` | GatewayContext：`/v1/gateway/resolve` 的响应，对应 Gatehouse `AuthPolicy.Resolve` | Gatehouse SPEC 3.3 |
| `v1/api.schema.json` | 其余 HTTP 请求/响应正文 | — |
| `v1/api.md` | Cloister API v1 端点表 | — |
| `v1/common.schema.json` | 共用定义（id、时间、sha256、data_class、tier、ActorRef/ThreadRef/ChannelRef） | — |

`v1/examples/valid/` 与 `v1/examples/invalid/` 是正反例，文件名 `<schema>[~<def>].<名>.json`。`generated/ts/` 是生成的 TS 类型。

## 约定

- JSON Schema draft 2020-12。`$id` 为 `https://github.com/yiyiSmallti/precinct-cloister/contracts/v1/<文件名>`，跨文件用相对 `$ref`。
- 每个 schema 带 `x-version`（SemVer）。v1 只增可选字段和枚举值。新对象须允许未知字段，开放对象的消费方须忽略未知字段。现有封闭对象见 [`contracts:check` 的例外清单](scripts/check.ts)，包括邀请码创建请求及部分项目控制消息。破坏性变更进 `v2/` 并先写 Charter ADR。
- 字段 snake_case。例外是 Trigger 与 OutboxMessage，它们跨进 `daily-tools` 引擎不改名，沿用 superagent 原型的字段（`ticketId`）。
- 时间一律 RFC 3339 UTC（`Date#toISOString` 形式）。

## 相对架构文档的补充

架构文档 6.x 只有字段初稿，v1 落定时做了这些补充，均已同步到 Charter `docs/protocols.md`：

- Lease 增加 `generation`（每次获取、转移、强制回收 +1），同步写入带 lease_token，旧 generation 一律 409，这是"单写者"的执行点。
- `TaskSpec.workspace_source` 从字符串 `sync:<id>@<rev> | snapshot:<id>` 改成带 `kind` 的对象；`executor.kind = cloud` 时 `tier` 必填；`business_tokens[].ttl_s ≤ 3600`（PRD F4）；新增 `session_id`、`ticket_id`。
- Event 的 `approval_request`、`question`、`paused`、`failed` 分别要求 `approval`、`question`、`snapshot_id`、`error`。
- Policy 增加 `daily_bot.accept_mode`（架构 5.2 的 off/observe/auto）与 `alcove_plugins.org_public_keys`（Dovetail SPEC 2 的组织公钥下发）。
- 新增 AuditRecord、GatewayContext 两份契约，供 `gatehouse-cloister`。
- 客户端不提交 TaskSpec，提交 `api#/$defs/task_request`，由 Cloister 补齐令牌引用与执行器。

## 使用

```sh
npm install                 # 仓库根目录
npm run contracts:check     # 检查契约约定和 bothost SQLite 引用，编译 schema 并校验正反例
npm run contracts:types     # 改 schema 后重新生成 generated/ts
```

TS：`import { loadContracts } from '@precinct/cloister-contracts'`，`loadContracts().validate('trigger', data)`；`$defs` 用 `'api#/$defs/join_request'`。Go：直接用任意 2020-12 校验器加载 `v1/*.schema.json`，或按 schema 手写结构体。

假端点见 [`../fake/`](../fake/README.md)。
