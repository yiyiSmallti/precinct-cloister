# cloister 区域不变量清单

范围：`services/`（access、sync、orchestrator、bothost、watchdog、cloister-mcp；agent-channels、agent-inbox、gitea-mcp、project 只读未建测试，见报告第 5 节）、`contracts/`（v1 schema + generated）、各服务 `migrations/*.sql`。

状态取值：**已证明**（Z3 / 穷举有限域 / 有界模型检查且模型忠实于代码）、**反例**（真实代码上稳定复现）、**不变量不成立（设计如此）**、**仅测试未证伪**（随机/并发测试通过，不构成证明）。

## 运行方式

先准备 Postgres（超级用户，测试会建/删临时库）：`INV_DATABASE_URL=postgres://postgres@127.0.0.1:55437/postgres`（默认值）。没有 Postgres 时相关测试 skip。

| 内容 | 命令（仓库根目录） |
|---|---|
| 全部常规不变量测试（应全绿） | `node --test services/access/test/invariants/access.invariant.test.ts services/access/test/invariants/migrations.invariant.test.ts services/sync/test/invariants/leases.invariant.test.ts services/watchdog/test/invariants/watchdog.invariant.test.ts services/bothost/test/invariants/wecom.invariant.test.ts services/orchestrator/test/invariants/conformance.invariant.test.ts services/cloister-mcp/test/invariants/redirect.invariant.test.mjs` |
| Go 常规不变量测试（应全绿） | `cd services/orchestrator && go test -race -run Invariant -count=1 ./internal/...` |
| 反例（期望失败 = 复现） | `node --test services/access/test/invariants/gateway-runner.invariant-cex.test.ts`；`node --test services/access/test/invariants/identity-case.invariant-cex.test.ts`；`node --test services/sync/test/invariants/leases.invariant-cex.test.ts`；`node --test services/watchdog/test/invariants/watchdog.invariant-cex.test.ts`；`node --test services/bothost/test/invariants/wecom.invariant-cex.test.ts`；`cd services/orchestrator && go test -race -tags invariants_cex -run CEX -count=1 -v ./internal/orch/` |
| 形式化（TLC + Z3） | `bash invariants/proofs/cloister/run.sh`（每个配置标明期望 pass / violate） |

CI 只显式运行 `services/bothost/test/rrule.test.ts` 和 contracts 检查，不会自动收进这些文件；Go 反例文件带 `//go:build invariants_cex`，`go test ./...` 不编译它们。

## 清单

### access（成员、设备、令牌、邀请）

| 编号 | 陈述 | 出处 | 方法 | 状态 | 证据 | 反例摘要 |
|---|---|---|---|---|---|---|
| INV-A1 | 一次性邀请码在并发兑换下恰好被用一次：N 个并发 join（同一码的不同大小写/空格/连字符写法）恰一个 200，其余 401，且只建一个设备、`used_by_device` 指向它 | services/access/src/app.ts:226-236（事务内 `UPDATE org_invites … used_at IS NULL`） | 真实 buildApp + Postgres，8 并发 × 15 轮 | 仅测试未证伪 | access.invariant.test.ts「INV-A1」 | — |
| INV-A1b | 加入被拒（设备上限 403）时邀请码不算用过 | app.ts join 事务回滚；contracts/v1/api.md:21 | 真实代码 | 仅测试未证伪 | 「INV-A1b」 | — |
| INV-A2 | refresh_token 单次有效：并发用同一个 refresh_token 恰一次成功 | app.ts:281（`FOR UPDATE OF rt`） | 并发测试 | 仅测试未证伪 | 「INV-A2」 | — |
| INV-A3 | 生成的邀请码满足 invite 模式；normalizeInvite 幂等、对大小写/空格/连字符不敏感、长度 20 | services/access/src/invites.ts | fast-check | 仅测试未证伪 | 「INV-A3」 | — |
| INV-A4 | 退出组织后 org_token、refresh_token、设备 bot 网关令牌全部失效；工作区密钥 key_version 每次重新加入严格增大、不复用 | app.ts depart()；commit f8af864 | 真实代码 | 仅测试未证伪 | 「INV-A4」、gateway-runner.invariant-fixed.test.ts 的对照用例（通过） | — |
| INV-A5 | 成员退出前签发的云端 daily 回合 gateway.token，在成员退出、清理、再加入后不再被接受 | app.ts:399-415 `cloudRunnerToken` | 真实代码构造 | 已修复（反例测试转正） | gateway-runner.invariant-fixed.test.ts | 旧令牌再加入后 /v1/gateway/resolve 200 |
| INV-A6 | 设备审批状态机（pending→approved/rejected，approved→revoked）与显式模型一致；refresh 结果 200/403/401+wipe 与模型一致 | app.ts decideDevice、refresh | fast-check 随机操作序列 vs 模型 | 仅测试未证伪 | 「INV-A6」 | — |
| INV-A8 | 成员身份按 org_user_id 大小写不敏感唯一（同一企微账号不会成为两个成员） | invites.ts:28/38、app.ts:226/244、member-admission.ts:175 都用 lower()；但 app.ts:248 与 users 主键区分大小写 | 真实代码 | 已修复（反例测试转正） | identity-case.invariant-fixed.test.ts | zhang 与 ZHANG 成为两个独立成员，一个退出不影响另一个 |
| INV-C6 | access 对外应答符合契约（token_grant / device / invite / policy） | contracts/v1/api.schema.json | Ajv 校验真实应答 | 仅测试未证伪 | 「INV-C6」 | — |

### sync（单写者租约、修订、流）

| 编号 | 陈述 | 出处 | 方法 | 状态 | 证据 | 反例摘要 |
|---|---|---|---|---|---|---|
| INV-S1 | lease generation 只增（lease.schema：每次 acquire/transfer/reclaim 递增） | services/sync/src/app.ts:155-160 issueLease、:474 purge 删行 | TLA+（SyncLease_purge.cfg）+ 真实代码 | 已修复（反例测试转正） | leases.invariant-fixed.test.ts「CEX-S1」；TLC SyncLease_fixed.cfg（修复后 pass），SyncLease_purge.cfg 仍复现修复前 | DELETE /v1/sync/bot 后 generation 2→1 |
| INV-S2 | 同一代内续约不把 expires_at 往回拨 | app.ts:508（`now() + ttl`，now() 为事务开始时刻） | TLA+（SyncLease_renew.cfg）+ 真实代码（只延迟取锁的调度） | 已修复（反例测试转正） | leases.invariant-fixed.test.ts「CEX-S2」；TLC SyncLease_fixed.cfg | 后拿到锁的续约把到期时间回拨约 0.5 s |
| INV-S2b | 到期边界：TTL 到点即 expired（`<=`）；原持有者写入 409 lease_conflict、续约 409；他人取得下一代 | app.ts:133 effectiveState | 真实代码 | 仅测试未证伪 | 「INV-S2b」 | — |
| INV-S3 | 栅栏与单写者：任一时刻至多一个令牌能通过 requireHolder；旧令牌永远写不进；修订链连续；提交的 lease_generation = 令牌代数且沿修订单调；签发代数唯一 | app.ts leases 路由、revisions 提交 | TLA+ SyncLease_safe.cfg（Devices=2、TTL=2、MaxTime=4、6 步，219713 个状态穷举）+ 真实代码随机并发 25 轮 | 已证明（有界模型）；真实代码仅测试未证伪 | run.sh；「INV-S3」 | — |
| INV-S4 | bot 变更流：并发推送（持有者 + 非持有者并集插入）与并发分页读下 seq 恰为 1..N、页连续不丢不重；非持有者的 effect 记为冲突 | app.ts:375-376 bot_change_heads FOR UPDATE | 真实代码并发 | 仅测试未证伪 | 「INV-S4」 | — |
| INV-S5 | 会话流并发按 offset 追加：每轮恰一条成功，段首尾相接 | app.ts streams | 真实代码并发 | 仅测试未证伪 | 「INV-S5」 | — |
| INV-S6 | 服务令牌只能代用户写，不能 acquire | app.ts | 真实代码 | 仅测试未证伪 | 「INV-S6」 | — |
| INV-S7 | reclaim 之后租约可见 state=reclaimed / reclaimed_by（契约字段可达） | contracts/v1/api.md「state reclaimed 后新租约」；app.ts:160 `reclaimed_by = NULL`、:538 | 真实代码 | 已修复（反例测试转正） | leases.invariant-fixed.test.ts「CEX-S7」 | 契约字段从不出现（死字段） |

### orchestrator（沙箱任务生命周期，Go）

| 编号 | 陈述 | 出处 | 方法 | 状态 | 证据 | 反例摘要 |
|---|---|---|---|---|---|---|
| INV-O1 | 生命周期事件构成合法自动机：none→started→running；running→paused/finished/failed（带 snapshot_id）；paused/finished/failed→resumed；running/paused→dropped（终态）；seq 连续 | orch.go start/finish/Pause/Resume/Cancel | 真实 Manager + store + 假执行器/假 sync，4 任务 × 3 并发 goroutine 随机 Pause/Resume/Cancel/进程退出/输出，`-race`，15 轮；TLA+ OrchLifecycle_fixed | 仅测试未证伪 | lifecycle_invariant_test.go `TestInvariantLifecycleConcurrent` | — |
| INV-O2 | 库里 tasks.state / run / last_event_seq 与事件流自动机一致 | store.go PutTask/appendEvent | 同上 | 仅测试未证伪 | 同上 | — |
| INV-O3 | 每段运行至多一个快照、写回一次；快照数 = 结束事件数 | orch.go:524 finish | 同上 | 仅测试未证伪 | 同上 | — |
| INV-O4 | 没有泄漏的沙箱：每个起过的沙箱最终都停了，沙箱数 = 运行段数 | orch.go start defer、teardown | 同上 | 仅测试未证伪 | 同上 | — |
| INV-O5 | Pause 的 expected_run 栅栏：run 不符一律 409 run_changed 且不改状态；cancelled 为终态 | orch.go:619-628、:693 | 真实代码 | 仅测试未证伪 | `TestInvariantPauseFence` | — |
| INV-O6 | 沙箱令牌有效期 ≤ MaxTTL（ttl≤0 也按 MaxTTL）；Verify 往返；到期那一秒起拒绝 | tokens.go:70-106 | 20000 组随机 | 仅测试未证伪 | tokens_invariant_test.go | — |
| INV-O7 | 业务令牌文件名只含安全字符、都在 business/ 下 | tokens.go:114 FileName | 随机 | 仅测试未证伪 | tokens_invariant_test.go | — |
| INV-O8 | 沙箱停下（暂停/取消）后不再有它的进度事件入库；恢复后的事件只来自新运行 | orch.go:431-466 pump（只对 report 检查 `m.getRun(taskID) == r`，:451） | 真实代码 + TLA+（OrchLifecycle_orig.cfg 违反 QuietWhenStopped / ProgressBelongsToRun） | 已修复（反例测试转正） | lifecycle_invariant_fixed_test.go（3 个用例） | paused/dropped 之后仍入库数十条 progress；resumed 之后出现上一段运行的输出 |

### watchdog

| 编号 | 陈述 | 出处 | 方法 | 状态 | 证据 | 反例摘要 |
|---|---|---|---|---|---|---|
| INV-W1 | watchdog 认定某段运行停滞时，依据的事件属于这段运行 | services/watchdog/src/watchdog.ts:102-112；orch.go:336-367（markRunning 先于 emit） | TLA+（OrchLifecycle_wd.cfg）+ 真实 Watchdog.tasks() 在可达数据库状态上 | 已修复（反例测试转正） | watchdog.invariant-fixed.test.ts | 刚恢复的 run 2 被按 run 1 的“60 分钟没有进展”认定停滞并调用 pause(expected_run=2) |
| INV-W2 | stall 边界：最后一条事件后恰 stallS 秒判停滞（>=），差 1 ms 不判；等待人的事件永不判 | watchdog.ts:34-47 judge | fast-check 5000 | 仅测试未证伪 | watchdog.invariant.test.ts「INV-W2」 | — |
| INV-W2b | 事件不变时，stall 判定随时间单调 | 同上 | fast-check | 仅测试未证伪 | 「INV-W2b」 | — |
| INV-W2c | repeat 只看同名同参调用 | 同上 | fast-check | 仅测试未证伪 | 「INV-W2c」 | — |
| INV-W3 | 工单时间戳按文本比较 = 按时间比较（toISOString 定宽） | watchdog.ts 工单 SQL；precinct-dovetail daily-tools model.ts | fast-check 10000 | 仅测试未证伪 | 「INV-W3」 | — |
| INV-W4 | ticketView 只盯未结束、在跑、无人要回应、报告未落定的工单 | watchdog.ts ticketView | fast-check | 仅测试未证伪 | 「INV-W4」 | — |

### bothost（企微出站、bot 实例）

| 编号 | 陈述 | 出处 | 方法 | 状态 | 证据 | 反例摘要 |
|---|---|---|---|---|---|---|
| INV-B1 | 多副本并发发送、随机失败与应答丢失下：每条消息恰好送达一次（卡片应答丢失后重发得 42014 视为已发，不补发文本——precinct-cloister#30）；同一成员按入队顺序送达；全部落到 sent；卡片 prompt 为 card 模式；同一消息重复入队不重复 | services/bothost/src/wecom.ts:348-436 | 真实 WecomChannel × 3 副本 + 真实 Postgres + 假企微，fast-check 12 组 | 仅测试未证伪 | wecom.invariant.test.ts「INV-B1」 | — |
| INV-B2 | inHours：合法窗口（时<24、分<60、起止不同）恰在 [起,止) 分钟为真，跨午夜同理 | wecom.ts:190 | fast-check 20000 | 仅测试未证伪 | 「INV-B2」 | — |
| INV-B3 | 发送超时被别的副本接手后，原发送者迟到的结果不覆盖新一次领取的结果 | wecom.ts:351-353（放回队列）、:411/:426/:430（结果只按 seq 写、删 prompt） | 真实代码（两副本、假企微延迟） | 已修复（反例测试转正） | wecom.invariant-fixed.test.ts「CEX-B1」 | 已 sent 的行被改回 pending、已送达卡片的 prompt 被删、文本重发 |
| INV-B4 | 契约允许的推送时段都有能推送的时刻 | contracts/v1/policy.schema.json（proactive_push_hours 模式）、wecom.ts:190/:363 | 穷举一天 1440 分钟 | 已修复（反例测试转正） | wecom.invariant-fixed.test.ts「CEX-B4」 | `09:00-09:00`、`24:00-24:00` 一分钟也不开，主动推送永远 held |
| INV-B5 | 每个成员至多一个 active bot 实例 | services/bothost/migrations/301_bot.sql:17 部分唯一索引 | 约束论证 | 已证明（由数据库约束保证） | — | — |

### 契约、迁移、跨服务

| 编号 | 陈述 | 出处 | 方法 | 状态 | 证据 | 反例摘要 |
|---|---|---|---|---|---|---|
| INV-C1 | store.ValidID ≡ common.schema `id` 模式 | services/orchestrator/internal/store/store.go:255 | 穷举：首位/非首位全部 256 字节、所有 2/3 字节组合、多字节字符、长度边界 | 已证明（穷举；两者都是“长度+逐位字符类”结构） | validid_invariant_test.go | — |
| INV-C2 | contracts/generated 与 v1 schema 一致；示例全部按预期通过/拒绝 | contracts/scripts | `npm run contracts:types` 后 `git status` 无差异；`npm run contracts:check` 0 failures | 已证明（确定性重生成逐字节一致） | — | — |
| INV-C7 | 编排器的事件、快照、task_state 符合 event / snapshot / api#task_state | orch.go、store.go TaskState | 跑 Go 并发测试导出，再用 Ajv 校验 | 仅测试未证伪 | services/orchestrator/test/invariants/conformance.invariant.test.ts | — |
| INV-Z1 | 同一时刻 Go `tokens.Verify`（now.Unix() >= exp 拒绝）与 TS `verifyRunnerToken`/`verifyOrgToken`/bothost（exp*1000 <= ms 拒绝）判定一致 | tokens.go:104；access/src/crypto.ts:51/65；bothost/src/app.ts:411 | Z3（整数，取反 unsat） | 已证明 | z3_proofs.py | — |
| INV-Z1b | org_token 有效期落在 (TTL-1, TTL] 秒 | access/src/app.ts:118-119 | Z3 | 已证明 | z3_proofs.py | — |
| INV-Z2 | 卡片 task_id 的哈希输入 `${user}\|${messageId}` 对 (user, messageId) 单射（user 不含 `\|`） | wecom.ts:162 | Z3 字符串理论；对照组给出 user 含 `\|` 时的碰撞 | 已证明（哈希抗碰撞本身不在内） | z3_proofs.py | — |
| INV-Z3 | 两种 org_user_id 模式都不含 `\|`（INV-Z2 的前提） | common.schema id；api.schema.json:1655 | Z3 正则 | 已证明 | z3_proofs.py | — |
| INV-M1 | 迁移文件名跨服务唯一（共用 schema_migrations 按文件名记账） | access/src/db.ts migrate、store.go:35 Migrate | 穷举当前文件 | 已证明（对当前文件集） | migrations.invariant.test.ts | — |
| INV-M2 | 每个服务单独在空库上按自己 main 的顺序迁移都成功 | 各 services/*/src/main.ts | 6 个服务逐一 | 已证明（对当前文件集，全部情形） | 同上 | — |
| INV-M3 | 服务以任意顺序启动，最终 schema（列、约束、索引、函数、记账）相同 | 同上 | 720 种顺序中随机 8 种 | 仅测试未证伪 | 同上 | — |
| INV-M4 | 迁移重跑是空操作 | 同上 | 指纹比较 | 仅测试未证伪 | 同上 | — |
| INV-D1 | MCP 动态注册：loopbackRedirect 接受的回调一定是本机回环（http/https）、无凭据/查询/片段、端口合法、路径不被 URL 规范化改写 | services/cloister-mcp/auth.mjs loopbackRedirect（commit 0276b6b） | 从源码取出原函数，fast-check 200000 | 仅测试未证伪 | redirect.invariant.test.mjs | — |
| INV-D2 | 运维固定回调：canonicalCallback 接受的串与解析结果逐字相同、无凭据/片段/授权参数；nativeCallback 只接受非 web 来源的自定义协议、无 . / .. 段 | auth.mjs canonicalCallback / nativeCallback | 同上 100000 | 仅测试未证伪 | 同上 | — |

## 形式化模型

`invariants/proofs/cloister/`：

- `SyncLease.tla`：sync 租约（Begin/Commit 两步建模续约的事务开始时刻），配置 `SyncLease_safe.cfg`（pass）、`SyncLease_purge.cfg`（违反 GenStrictlyIncreasing → CEX-S1，修复前的代码）、`SyncLease_renew.cfg`（违反 RenewMonotone → CEX-S2，修复前）、`SyncLease_fixed.cfg`（FixPurge/FixRenew 为修复后的代码：打开清除与并发续约，全部 pass）。
- `OrchLifecycle.tla`：编排器 start/pump/Pause/Cancel 与 watchdog 判定，带 ghost 字段 `from`；`_orig`（违反 QuietWhenStopped → CEX-O1）、`_wd`（违反 WatchdogJudgesOwnRun → CEX-W1）、`_wdonly`（只修 watchdog 仍违反：旧运行的迟到进度）、`_fixed`（两处都修后三条全部成立）；`_impl`（代码里实际的修复：pump 栅栏 + watchdog 在最新事件是结束事件时不判，WdSkipEnded，全部成立）、`_implwd`（只有这个 watchdog 修复、pump 不修，仍违反：两处须一起上线）。
- `z3_proofs.py`：INV-Z1、Z1b、Z2、Z3。
- `run.sh`：一键运行，逐项核对期望。
